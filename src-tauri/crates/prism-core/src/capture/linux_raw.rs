use crate::capture::raw_socket::parse_ipv4_packet_for_ips;
use crate::capture::{CancelSignal, CaptureStartError, CaptureStartInfo, PacketSource};
use crate::models::RawPacketMeta;
use std::net::Ipv4Addr;
use tokio::sync::mpsc;

const ETH_HEADER_LEN: usize = 14;
const ETH_P_IP_U16: u16 = 0x0800;
const ETH_P_8021Q_U16: u16 = 0x8100;

/// Header-only Ethernet (II / 802.1Q VLAN) + IPv4 frame parser.
/// Strictly inspects ONLY L2/L3/L4 headers (Rule 3).
pub fn parse_ethernet_ipv4_packet(
    frame: &[u8],
    local_ips: &[Ipv4Addr],
    timestamp_ms: u64,
) -> Option<RawPacketMeta> {
    if frame.len() < ETH_HEADER_LEN {
        return None;
    }

    let ethertype = u16::from_be_bytes([*frame.get(12)?, *frame.get(13)?]);
    let ip_offset = if ethertype == ETH_P_IP_U16 {
        ETH_HEADER_LEN
    } else if ethertype == ETH_P_8021Q_U16 {
        let inner_type = u16::from_be_bytes([*frame.get(16)?, *frame.get(17)?]);
        if inner_type != ETH_P_IP_U16 {
            return None;
        }
        ETH_HEADER_LEN + 4
    } else {
        return None;
    };

    let ip_slice = frame.get(ip_offset..)?;
    parse_ipv4_packet_for_ips(ip_slice, local_ips, timestamp_ms)
}

#[cfg(target_os = "linux")]
pub fn detect_linux_ipv4s() -> Vec<Ipv4Addr> {
    linux_impl::detect_ipv4s()
}

pub struct LinuxRawSocketSource;

impl LinuxRawSocketSource {
    pub fn new() -> Self {
        Self
    }
}

impl Default for LinuxRawSocketSource {
    fn default() -> Self {
        Self::new()
    }
}

impl PacketSource for LinuxRawSocketSource {
    fn name(&self) -> &'static str {
        "linux-af-packet"
    }

    fn start(
        &self,
        tx: mpsc::Sender<RawPacketMeta>,
        cancel: CancelSignal,
    ) -> Result<CaptureStartInfo, CaptureStartError> {
        #[cfg(target_os = "linux")]
        {
            linux_impl::start_af_packet(tx, cancel)
        }
        #[cfg(not(target_os = "linux"))]
        {
            let _ = (tx, cancel);
            Err(CaptureStartError::BackendFailure(
                "Linux AF_PACKET capture is only supported on Linux".to_string(),
            ))
        }
    }
}

#[cfg(target_os = "linux")]
mod linux_impl {
    use super::*;
    use crate::capture::raw_socket::detect_local_ipv4s;
    use crate::models::now_epoch_ms;
    use std::ffi::c_void;
    use std::mem::size_of;

    struct FdGuard(libc::c_int);
    impl Drop for FdGuard {
        fn drop(&mut self) {
            if self.0 >= 0 {
                unsafe {
                    libc::close(self.0);
                }
            }
        }
    }

    pub fn detect_ipv4s() -> Vec<Ipv4Addr> {
        let mut out = Vec::new();
        let mut ifap: *mut libc::ifaddrs = std::ptr::null_mut();
        if unsafe { libc::getifaddrs(&mut ifap) } != 0 || ifap.is_null() {
            return out;
        }

        let mut cur = ifap;
        while !cur.is_null() {
            unsafe {
                let ifa = &*cur;
                if !ifa.ifa_addr.is_null() && (*ifa.ifa_addr).sa_family as i32 == libc::AF_INET {
                    let sin = &*(ifa.ifa_addr as *const libc::sockaddr_in);
                    let ip = Ipv4Addr::from(u32::from_be(sin.sin_addr.s_addr));
                    if !ip.is_loopback() && !ip.is_unspecified() && !out.contains(&ip) {
                        out.push(ip);
                    }
                }
                cur = ifa.ifa_next;
            }
        }

        unsafe {
            libc::freeifaddrs(ifap);
        }
        out
    }

    pub fn start_af_packet(
        tx: mpsc::Sender<RawPacketMeta>,
        cancel: CancelSignal,
    ) -> Result<CaptureStartInfo, CaptureStartError> {
        let local_ips = detect_local_ipv4s();
        if local_ips.is_empty() {
            return Err(CaptureStartError::NoActiveInterface(
                "No active non-loopback IPv4 interface detected on Linux".to_string(),
            ));
        }

        let protocol = (libc::ETH_P_IP as u16).to_be() as libc::c_int;
        let fd = unsafe { libc::socket(libc::AF_PACKET, libc::SOCK_RAW, protocol) };
        if fd < 0 {
            let err = std::io::Error::last_os_error();
            let code = err.raw_os_error().unwrap_or_default();
            if code == libc::EPERM || code == libc::EACCES {
                return Err(CaptureStartError::ElevationRequired(
                    "AF_PACKET raw socket requires CAP_NET_RAW or root privileges".to_string(),
                ));
            }
            return Err(CaptureStartError::BackendFailure(format!(
                "socket(AF_PACKET, SOCK_RAW) failed: {err}"
            )));
        }
        let guard = FdGuard(fd);

        let tv = libc::timeval {
            tv_sec: 0,
            tv_usec: 100_000,
        };
        unsafe {
            libc::setsockopt(
                guard.0,
                libc::SOL_SOCKET,
                libc::SO_RCVTIMEO,
                (&tv as *const libc::timeval).cast::<c_void>(),
                size_of::<libc::timeval>() as libc::socklen_t,
            );
        }

        let rcv_buf: libc::c_int = 1024 * 1024;
        unsafe {
            libc::setsockopt(
                guard.0,
                libc::SOL_SOCKET,
                libc::SO_RCVBUF,
                (&rcv_buf as *const libc::c_int).cast::<c_void>(),
                size_of::<libc::c_int>() as libc::socklen_t,
            );
        }

        let primary_ip = local_ips[0].to_string();
        std::thread::Builder::new()
            .name("np-linux-af-packet".to_string())
            .spawn(move || {
                let _guard = guard;
                // Read at most L2+L3+L4 headers (128 bytes covers Ethernet+VLAN+60B IPv4+20B TCP)
                let mut buf = [0u8; 160];
                while !cancel.is_cancelled() {
                    let n = unsafe {
                        libc::recv(
                            _guard.0,
                            buf.as_mut_ptr().cast::<c_void>(),
                            buf.len(),
                            libc::MSG_TRUNC,
                        )
                    };
                    if n < 0 {
                        let err = std::io::Error::last_os_error();
                        let code = err.raw_os_error().unwrap_or_default();
                        if code == libc::EAGAIN || code == libc::EWOULDBLOCK || code == libc::EINTR
                        {
                            continue;
                        }
                        break;
                    }
                    if n == 0 {
                        continue;
                    }
                    let slice_len = (n as usize).min(buf.len());
                    if let Some(meta) =
                        parse_ethernet_ipv4_packet(&buf[..slice_len], &local_ips, now_epoch_ms())
                    {
                        let _ = tx.try_send(meta);
                    }
                }
            })
            .map_err(|e| {
                CaptureStartError::BackendFailure(format!(
                    "Failed to spawn Linux capture thread: {e}"
                ))
            })?;

        Ok(CaptureStartInfo {
            bound_interface_ip: Some(primary_ip.clone()),
            detail: Some(format!("Capturing Linux AF_PACKET IPv4 headers on {primary_ip}")),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{PacketDirection, ProtocolKind};

    #[test]
    fn parses_ethernet_ii_and_vlan_ipv4_frames() {
        let local = [Ipv4Addr::new(10, 0, 1, 15)];

        // Ethernet II (14B) + IPv4 (20B) + TCP (20B)
        let mut frame = vec![0u8; 14 + 20 + 20];
        frame[12..14].copy_from_slice(&0x0800u16.to_be_bytes());
        frame[14] = 0x45;
        frame[14 + 2..14 + 4].copy_from_slice(&128u16.to_be_bytes());
        frame[14 + 9] = 6; // TCP
        frame[14 + 12..14 + 16].copy_from_slice(&[10, 0, 1, 15]);
        frame[14 + 16..14 + 20].copy_from_slice(&[140, 82, 121, 4]);
        frame[34..36].copy_from_slice(&45678u16.to_be_bytes());
        frame[36..38].copy_from_slice(&443u16.to_be_bytes());

        let meta = parse_ethernet_ipv4_packet(&frame, &local, 1000).expect("valid eth+ipv4");
        assert_eq!(meta.protocol, ProtocolKind::Https);
        assert_eq!(meta.direction, PacketDirection::Outbound);
        assert_eq!(meta.bytes, 128);
        assert_eq!(meta.remote_ip(), Ipv4Addr::new(140, 82, 121, 4));

        // 802.1Q VLAN tagged (18B) + IPv4 (20B) + UDP (8B)
        let mut vlan = vec![0u8; 18 + 20 + 8];
        vlan[12..14].copy_from_slice(&0x8100u16.to_be_bytes());
        vlan[16..18].copy_from_slice(&0x0800u16.to_be_bytes());
        vlan[18] = 0x45;
        vlan[18 + 2..18 + 4].copy_from_slice(&72u16.to_be_bytes());
        vlan[18 + 9] = 17; // UDP
        vlan[18 + 12..18 + 16].copy_from_slice(&[1, 1, 1, 1]);
        vlan[18 + 16..18 + 20].copy_from_slice(&[10, 0, 1, 15]);
        vlan[38..40].copy_from_slice(&53u16.to_be_bytes());
        vlan[40..42].copy_from_slice(&53535u16.to_be_bytes());

        let vlan_meta = parse_ethernet_ipv4_packet(&vlan, &local, 2000).expect("valid vlan frame");
        assert_eq!(vlan_meta.protocol, ProtocolKind::Dns);
        assert_eq!(vlan_meta.direction, PacketDirection::Inbound);

        // Non-IPv4 ARP frame (0x0806) ignored cleanly
        let mut arp = vec![0u8; 42];
        arp[12..14].copy_from_slice(&0x0806u16.to_be_bytes());
        assert!(parse_ethernet_ipv4_packet(&arp, &local, 3000).is_none());
    }
}
