use crate::capture::{CancelSignal, CaptureStartError, CaptureStartInfo, PacketSource};
#[cfg(windows)]
use crate::models::now_epoch_ms;
use crate::models::{PacketDirection, ProtocolKind, RawPacketMeta};
use std::net::{IpAddr, Ipv4Addr, UdpSocket};
use tokio::sync::mpsc;

pub const SIO_RCVALL: u32 = 0x9800_0001;
pub const RCVALL_ON: u32 = 1;

/// Safe, zero-panic, header-only IPv4 + L4 (TCP/UDP/ICMP) parser for one or more local IPs.
/// Strictly inspects ONLY L3/L4 header fields and never reads application payload bytes (Rule 3).
pub fn parse_ipv4_packet_for_ips(
    buf: &[u8],
    local_ips: &[Ipv4Addr],
    timestamp_ms: u64,
) -> Option<RawPacketMeta> {
    let v_ihl = *buf.first()?;
    if (v_ihl >> 4) != 4 {
        return None;
    }

    let ihl = ((v_ihl & 0x0f) as usize) * 4;
    if ihl < 20 || buf.len() < ihl {
        return None;
    }

    let total_len = u16::from_be_bytes([*buf.get(2)?, *buf.get(3)?]);
    let proto_num = *buf.get(9)?;
    let src_ip = Ipv4Addr::new(
        *buf.get(12)?,
        *buf.get(13)?,
        *buf.get(14)?,
        *buf.get(15)?,
    );
    let dst_ip = Ipv4Addr::new(
        *buf.get(16)?,
        *buf.get(17)?,
        *buf.get(18)?,
        *buf.get(19)?,
    );

    let src_is_local = local_ips.contains(&src_ip);
    let dst_is_local = local_ips.contains(&dst_ip);

    let direction = if src_is_local && !dst_is_local {
        PacketDirection::Outbound
    } else if dst_is_local || dst_ip.is_multicast() || dst_ip.is_broadcast() {
        PacketDirection::Inbound
    } else if src_is_local {
        PacketDirection::Outbound
    } else {
        return None;
    };

    let l4 = buf.get(ihl..)?;
    let (protocol, src_port, dst_port) = match proto_num {
        6 => {
            // TCP minimum header: 20 bytes
            let tcp_hdr = l4.get(..20)?;
            let sport = u16::from_be_bytes([*tcp_hdr.first()?, *tcp_hdr.get(1)?]);
            let dport = u16::from_be_bytes([*tcp_hdr.get(2)?, *tcp_hdr.get(3)?]);
            (ProtocolKind::classify_tcp(sport, dport), sport, dport)
        }
        17 => {
            // UDP header: 8 bytes
            let udp_hdr = l4.get(..8)?;
            let sport = u16::from_be_bytes([*udp_hdr.first()?, *udp_hdr.get(1)?]);
            let dport = u16::from_be_bytes([*udp_hdr.get(2)?, *udp_hdr.get(3)?]);
            (ProtocolKind::classify_udp(sport, dport), sport, dport)
        }
        1 => {
            // ICMP header: 8 bytes
            let _icmp_hdr = l4.get(..8)?;
            (ProtocolKind::Icmp, 0, 0)
        }
        _ => return None,
    };

    let bytes = if (total_len as usize) >= ihl {
        total_len as u32
    } else {
        buf.len() as u32
    };

    Some(RawPacketMeta {
        timestamp_ms,
        protocol,
        src_ip,
        dst_ip,
        src_port,
        dst_port,
        bytes,
        direction,
        pid_hint: None,
        process_name_hint: None,
    })
}

/// Safe, zero-panic, header-only IPv4 + L4 (TCP/UDP/ICMP) parser for a single bound local IP.
pub fn parse_ipv4_packet(
    buf: &[u8],
    local_ip: Ipv4Addr,
    timestamp_ms: u64,
) -> Option<RawPacketMeta> {
    parse_ipv4_packet_for_ips(buf, &[local_ip], timestamp_ms)
}

pub fn detect_active_local_ipv4() -> Option<Ipv4Addr> {
    let sock = UdpSocket::bind("0.0.0.0:0").ok()?;
    sock.connect("1.1.1.1:80").ok()?;
    match sock.local_addr().ok()?.ip() {
        IpAddr::V4(ip) if !ip.is_loopback() && !ip.is_unspecified() => Some(ip),
        _ => None,
    }
}

pub fn detect_local_ipv4s() -> Vec<Ipv4Addr> {
    let mut ips = Vec::new();
    #[cfg(target_os = "linux")]
    {
        ips.extend(crate::capture::linux_raw::detect_linux_ipv4s());
    }
    if let Some(primary) = detect_active_local_ipv4() {
        if !ips.contains(&primary) {
            ips.insert(0, primary);
        }
    }
    ips
}

pub fn is_process_elevated() -> bool {
    #[cfg(windows)]
    {
        unsafe { windows::Win32::UI::Shell::IsUserAnAdmin().as_bool() }
    }
    #[cfg(target_os = "linux")]
    {
        unsafe { libc::geteuid() == 0 }
    }
    #[cfg(not(any(windows, target_os = "linux")))]
    {
        false
    }
}

pub struct RawSocketSource;

impl RawSocketSource {
    pub fn new() -> Self {
        Self
    }
}

impl Default for RawSocketSource {
    fn default() -> Self {
        Self::new()
    }
}

impl PacketSource for RawSocketSource {
    fn name(&self) -> &'static str {
        "windows-raw-socket"
    }

    fn start(
        &self,
        tx: mpsc::Sender<RawPacketMeta>,
        cancel: CancelSignal,
    ) -> Result<CaptureStartInfo, CaptureStartError> {
        #[cfg(windows)]
        {
            win_impl::start_raw_socket(tx, cancel)
        }
        #[cfg(not(windows))]
        {
            let _ = (tx, cancel);
            Err(CaptureStartError::BackendFailure(
                "Windows Raw Socket capture is only supported on Windows".to_string(),
            ))
        }
    }
}

#[cfg(windows)]
mod win_impl {
    use super::*;
    use std::ffi::c_void;
    use std::mem::size_of;
    use std::sync::Once;
    use windows::Win32::Networking::WinSock::{
        bind, closesocket, recv, setsockopt, socket, WSAGetLastError, WSAIoctl, WSAStartup,
        AF_INET, INVALID_SOCKET, IN_ADDR, IN_ADDR_0, IPPROTO_IP, SEND_RECV_FLAGS, SOCKADDR,
        SOCKADDR_IN, SOCKET, SOCKET_ERROR, SOCK_RAW, SOL_SOCKET, SO_RCVBUF, SO_RCVTIMEO,
        WSAEACCES, WSAETIMEDOUT, WSADATA,
    };

    static WSA_INIT: Once = Once::new();

    fn ensure_wsa() {
        WSA_INIT.call_once(|| unsafe {
            let mut wsa = WSADATA::default();
            let _ = WSAStartup(0x0202, &mut wsa);
        });
    }

    fn is_access_denied(err_code: i32) -> bool {
        err_code == WSAEACCES.0 || err_code == 5 /* ERROR_ACCESS_DENIED */
    }

    struct SocketGuard(SOCKET);
    impl Drop for SocketGuard {
        fn drop(&mut self) {
            if self.0 != INVALID_SOCKET {
                unsafe {
                    let _ = closesocket(self.0);
                }
            }
        }
    }

    pub fn start_raw_socket(
        tx: mpsc::Sender<RawPacketMeta>,
        cancel: CancelSignal,
    ) -> Result<CaptureStartInfo, CaptureStartError> {
        ensure_wsa();

        let local_ip = detect_active_local_ipv4().ok_or_else(|| {
            CaptureStartError::NoActiveInterface(
                "No active non-loopback IPv4 interface detected".to_string(),
            )
        })?;

        let raw_sock = match unsafe { socket(AF_INET.0 as i32, SOCK_RAW, IPPROTO_IP.0) } {
            Ok(sock) if sock != INVALID_SOCKET => sock,
            Ok(_) => {
                let err = unsafe { WSAGetLastError().0 };
                if is_access_denied(err) {
                    return Err(CaptureStartError::ElevationRequired(format!(
                        "Raw socket creation denied (WSAEACCES / {err})"
                    )));
                }
                return Err(CaptureStartError::BackendFailure(format!(
                    "socket(AF_INET, SOCK_RAW) returned INVALID_SOCKET (WSA {err})"
                )));
            }
            Err(e) => {
                let wsa_err = unsafe { WSAGetLastError().0 };
                let code = if wsa_err != 0 { wsa_err } else { e.code().0 };
                if is_access_denied(code) {
                    return Err(CaptureStartError::ElevationRequired(format!(
                        "Raw socket creation denied (WSAEACCES / {code})"
                    )));
                }
                return Err(CaptureStartError::BackendFailure(format!(
                    "socket(AF_INET, SOCK_RAW) failed: {e} (WSA {code})"
                )));
            }
        };
        let sock_guard = SocketGuard(raw_sock);

        let octets = local_ip.octets();
        let addr_u32 = u32::from_ne_bytes(octets);
        let sockaddr_in = SOCKADDR_IN {
            sin_family: AF_INET,
            sin_port: 0,
            sin_addr: IN_ADDR {
                S_un: IN_ADDR_0 { S_addr: addr_u32 },
            },
            sin_zero: [0; 8],
        };

        let bind_res = unsafe {
            bind(
                sock_guard.0,
                (&sockaddr_in as *const SOCKADDR_IN).cast::<SOCKADDR>(),
                size_of::<SOCKADDR_IN>() as i32,
            )
        };
        if bind_res == SOCKET_ERROR {
            let err = unsafe { WSAGetLastError().0 };
            if is_access_denied(err) {
                return Err(CaptureStartError::ElevationRequired(format!(
                    "Raw socket bind denied (WSA {err})"
                )));
            }
            return Err(CaptureStartError::BackendFailure(format!(
                "bind({local_ip}) failed with WSA error {err}"
            )));
        }

        let timeout_ms: u32 = 100;
        let _ = unsafe {
            setsockopt(
                sock_guard.0,
                SOL_SOCKET,
                SO_RCVTIMEO,
                Some(&timeout_ms.to_ne_bytes()),
            )
        };

        let rcv_buf_size: i32 = 1024 * 1024;
        let _ = unsafe {
            setsockopt(
                sock_guard.0,
                SOL_SOCKET,
                SO_RCVBUF,
                Some(&rcv_buf_size.to_ne_bytes()),
            )
        };

        let mut rcvall_mode: u32 = RCVALL_ON;
        let mut bytes_returned: u32 = 0;
        let ioctl_res = unsafe {
            WSAIoctl(
                sock_guard.0,
                SIO_RCVALL,
                Some((&mut rcvall_mode as *mut u32).cast::<c_void>()),
                size_of::<u32>() as u32,
                None,
                0,
                &mut bytes_returned,
                None,
                None,
            )
        };
        if ioctl_res == SOCKET_ERROR {
            let err = unsafe { WSAGetLastError().0 };
            if is_access_denied(err) {
                return Err(CaptureStartError::ElevationRequired(format!(
                    "SIO_RCVALL requires Administrator privileges (WSA {err})"
                )));
            }
            return Err(CaptureStartError::BackendFailure(format!(
                "WSAIoctl(SIO_RCVALL) failed with WSA error {err}"
            )));
        }

        let ip_str = local_ip.to_string();
        std::thread::Builder::new()
            .name("np-raw-socket".to_string())
            .spawn(move || {
                let _guard = sock_guard;
                let mut buf = vec![0u8; 2048];
                while !cancel.is_cancelled() {
                    let n = unsafe { recv(_guard.0, &mut buf, SEND_RECV_FLAGS(0)) };
                    if n == SOCKET_ERROR {
                        let err = unsafe { WSAGetLastError().0 };
                        if err == WSAETIMEDOUT.0 {
                            continue;
                        }
                        break;
                    }
                    if n <= 0 {
                        continue;
                    }
                    let slice = match buf.get(..(n as usize)) {
                        Some(s) => s,
                        None => continue,
                    };
                    if let Some(meta) = parse_ipv4_packet(slice, local_ip, now_epoch_ms()) {
                        let _ = tx.try_send(meta);
                    }
                }
            })
            .map_err(|e| {
                CaptureStartError::BackendFailure(format!("Failed to spawn capture thread: {e}"))
            })?;

        Ok(CaptureStartInfo {
            bound_interface_ip: Some(ip_str.clone()),
            detail: Some(format!("Capturing IPv4 headers on {ip_str}")),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn build_ipv4_header(
        ihl_words: u8,
        total_len: u16,
        proto: u8,
        src: [u8; 4],
        dst: [u8; 4],
    ) -> Vec<u8> {
        let mut hdr = vec![0u8; (ihl_words as usize) * 4];
        hdr[0] = (4 << 4) | (ihl_words & 0x0f);
        hdr[2..4].copy_from_slice(&total_len.to_be_bytes());
        hdr[8] = 64;
        hdr[9] = proto;
        hdr[12..16].copy_from_slice(&src);
        hdr[16..20].copy_from_slice(&dst);
        hdr
    }

    #[test]
    fn parses_tcp_https_outbound_and_ignores_payload() {
        let local = Ipv4Addr::new(192, 168, 1, 50);
        let mut pkt = build_ipv4_header(5, 120, 6, [192, 168, 1, 50], [104, 16, 132, 229]);
        let mut tcp = vec![0u8; 20];
        tcp[0..2].copy_from_slice(&54321u16.to_be_bytes());
        tcp[2..4].copy_from_slice(&443u16.to_be_bytes());
        pkt.extend_from_slice(&tcp);
        pkt.extend_from_slice(b"SECRET_PAYLOAD_SHOULD_NEVER_BE_PARSED");

        let meta = parse_ipv4_packet(&pkt, local, 1000).expect("valid tcp packet");
        assert_eq!(meta.protocol, ProtocolKind::Https);
        assert_eq!(meta.direction, PacketDirection::Outbound);
        assert_eq!(meta.src_port, 54321);
        assert_eq!(meta.dst_port, 443);
        assert_eq!(meta.bytes, 120);
        assert_eq!(meta.remote_ip(), Ipv4Addr::new(104, 16, 132, 229));
    }

    #[test]
    fn parses_udp_dns_inbound() {
        let local = Ipv4Addr::new(10, 0, 0, 12);
        let mut pkt = build_ipv4_header(5, 96, 17, [1, 1, 1, 1], [10, 0, 0, 12]);
        let mut udp = vec![0u8; 8];
        udp[0..2].copy_from_slice(&53u16.to_be_bytes());
        udp[2..4].copy_from_slice(&60123u16.to_be_bytes());
        pkt.extend_from_slice(&udp);

        let meta = parse_ipv4_packet(&pkt, local, 2000).expect("valid dns packet");
        assert_eq!(meta.protocol, ProtocolKind::Dns);
        assert_eq!(meta.direction, PacketDirection::Inbound);
        assert_eq!(meta.src_port, 53);
        assert_eq!(meta.dst_port, 60123);
        assert_eq!(meta.bytes, 96);
    }

    #[test]
    fn parses_icmp_with_ipv4_options() {
        let local = Ipv4Addr::new(172, 16, 0, 5);
        let mut pkt = build_ipv4_header(6, 64, 1, [8, 8, 8, 8], [172, 16, 0, 5]);
        pkt.extend_from_slice(&[8, 0, 0, 0, 0, 1, 0, 1]);

        let meta = parse_ipv4_packet(&pkt, local, 3000).expect("valid icmp packet");
        assert_eq!(meta.protocol, ProtocolKind::Icmp);
        assert_eq!(meta.direction, PacketDirection::Inbound);
        assert_eq!(meta.src_port, 0);
        assert_eq!(meta.dst_port, 0);
    }

    #[test]
    fn malformed_or_truncated_packets_never_panic() {
        let local = Ipv4Addr::new(192, 168, 1, 10);
        assert!(parse_ipv4_packet(&[], local, 0).is_none());
        assert!(parse_ipv4_packet(&[0x45; 10], local, 0).is_none());

        let mut v6 = vec![0u8; 40];
        v6[0] = 0x60;
        assert!(parse_ipv4_packet(&v6, local, 0).is_none());

        let mut bad_ihl = vec![0u8; 40];
        bad_ihl[0] = 0x42;
        assert!(parse_ipv4_packet(&bad_ihl, local, 0).is_none());

        let mut trunc_tcp = build_ipv4_header(5, 30, 6, [192, 168, 1, 10], [1, 1, 1, 1]);
        trunc_tcp.extend_from_slice(&[0u8; 10]);
        assert!(parse_ipv4_packet(&trunc_tcp, local, 0).is_none());

        let mut trunc_udp = build_ipv4_header(5, 24, 17, [192, 168, 1, 10], [1, 1, 1, 1]);
        trunc_udp.extend_from_slice(&[0u8; 4]);
        assert!(parse_ipv4_packet(&trunc_udp, local, 0).is_none());
    }
}
