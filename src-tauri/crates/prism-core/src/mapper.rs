use crate::capture::mock::lookup_mock_hostname;
use crate::models::{ProtocolKind, ResolvedHostPatchDto};
use dashmap::DashMap;
use parking_lot::Mutex;
use std::collections::VecDeque;
use std::net::Ipv4Addr;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::mpsc;

const MIN_TABLE_REFRESH_INTERVAL: Duration = Duration::from_millis(250);
const PID_NAME_TTL: Duration = Duration::from_secs(30);
const MAX_RDNS_CACHE: usize = 2048;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TransportProto {
    Tcp,
    Udp,
}

impl From<ProtocolKind> for Option<TransportProto> {
    fn from(proto: ProtocolKind) -> Self {
        match proto {
            ProtocolKind::Tcp | ProtocolKind::Https => Some(TransportProto::Tcp),
            ProtocolKind::Udp | ProtocolKind::Dns => Some(TransportProto::Udp),
            ProtocolKind::Icmp => None,
        }
    }
}

#[derive(Debug, Clone)]
pub struct ProcessIdentity {
    pub pid: u32,
    pub name: String,
}

#[derive(Debug, Clone)]
struct CachedExeName {
    name: String,
    fetched_at: Instant,
}

/// Parses a single `/proc/net/tcp` or `/proc/net/udp` line into `(local_port, socket_inode)`.
pub fn parse_proc_net_ipv4_line(line: &str) -> Option<(u16, u64)> {
    let mut parts = line.split_whitespace();
    let sl = parts.next()?;
    if !sl.ends_with(':') {
        return None;
    }
    let local_addr = parts.next()?;
    let (_, port_hex) = local_addr.split_once(':')?;
    let local_port = u16::from_str_radix(port_hex, 16).ok()?;
    // Fields: 0=sl, 1=local_address, 2=rem_address, 3=st, 4=tx_rx, 5=tr_tm, 6=retrnsmt, 7=uid, 8=timeout, 9=inode
    let inode_str = parts.nth(7)?;
    let inode = inode_str.parse::<u64>().ok()?;
    if local_port == 0 || inode == 0 {
        return None;
    }
    Some((local_port, inode))
}

/// Parses a `/proc/<pid>/fd/*` symlink target like `socket:[12345]` into its inode.
pub fn parse_socket_inode_link(target: &str) -> Option<u64> {
    let inner = target.strip_prefix("socket:[")?.strip_suffix(']')?;
    inner.parse::<u64>().ok()
}

/// 2-tier (proto, local_port) -> (pid, exe_name) cache with >= 250ms OS table refresh throttling.
pub struct ProcessMapper {
    port_table: DashMap<(TransportProto, u16), ProcessIdentity>,
    pid_names: DashMap<u32, CachedExeName>,
    last_refresh: Mutex<Option<Instant>>,
}

impl ProcessMapper {
    pub fn new() -> Self {
        Self {
            port_table: DashMap::new(),
            pid_names: DashMap::new(),
            last_refresh: Mutex::new(None),
        }
    }

    pub fn resolve(
        &self,
        protocol: ProtocolKind,
        local_port: u16,
        pid_hint: Option<u32>,
        name_hint: Option<&str>,
    ) -> ProcessIdentity {
        if let (Some(pid), Some(name)) = (pid_hint, name_hint) {
            return ProcessIdentity {
                pid,
                name: name.to_string(),
            };
        }

        if protocol == ProtocolKind::Icmp || local_port == 0 {
            return ProcessIdentity {
                pid: 4,
                name: "System".to_string(),
            };
        }

        let Some(transport) = Option::<TransportProto>::from(protocol) else {
            return ProcessIdentity {
                pid: 4,
                name: "System".to_string(),
            };
        };

        if let Some(entry) = self.port_table.get(&(transport, local_port)) {
            return entry.value().clone();
        }

        let alt_transport = match protocol {
            ProtocolKind::Https | ProtocolKind::Dns => Some(match transport {
                TransportProto::Tcp => TransportProto::Udp,
                TransportProto::Udp => TransportProto::Tcp,
            }),
            _ => None,
        };
        if let Some(alt) = alt_transport {
            if let Some(entry) = self.port_table.get(&(alt, local_port)) {
                return entry.value().clone();
            }
        }

        self.maybe_refresh_tables();

        if let Some(entry) = self.port_table.get(&(transport, local_port)) {
            return entry.value().clone();
        }
        if let Some(alt) = alt_transport {
            if let Some(entry) = self.port_table.get(&(alt, local_port)) {
                return entry.value().clone();
            }
        }

        ProcessIdentity {
            pid: 0,
            name: "System Idle / Unknown".to_string(),
        }
    }

    fn maybe_refresh_tables(&self) {
        let mut guard = self.last_refresh.lock();
        let now = Instant::now();
        if let Some(prev) = *guard {
            if now.duration_since(prev) < MIN_TABLE_REFRESH_INTERVAL {
                return;
            }
        }
        *guard = Some(now);
        drop(guard);

        #[cfg(windows)]
        self.refresh_windows_tables(now);

        #[cfg(target_os = "linux")]
        self.refresh_linux_tables(now);
    }

    #[cfg(windows)]
    fn refresh_windows_tables(&self, now: Instant) {
        let tcp_rows = win_tables::query_tcp_port_pids();
        let udp_rows = win_tables::query_udp_port_pids();

        self.pid_names
            .retain(|_, v| now.duration_since(v.fetched_at) < PID_NAME_TTL);

        for (port, pid) in tcp_rows {
            let name = self.lookup_pid_name(pid, now);
            self.port_table
                .insert((TransportProto::Tcp, port), ProcessIdentity { pid, name });
        }
        for (port, pid) in udp_rows {
            let name = self.lookup_pid_name(pid, now);
            self.port_table
                .insert((TransportProto::Udp, port), ProcessIdentity { pid, name });
        }
    }

    #[cfg(windows)]
    fn lookup_pid_name(&self, pid: u32, now: Instant) -> String {
        if pid == 0 {
            return "System Idle".to_string();
        }
        if pid == 4 {
            return "System".to_string();
        }
        if let Some(cached) = self.pid_names.get(&pid) {
            if now.duration_since(cached.fetched_at) < PID_NAME_TTL {
                return cached.name.clone();
            }
        }
        let name = win_tables::query_process_name(pid).unwrap_or_else(|| format!("pid-{pid}"));
        self.pid_names.insert(
            pid,
            CachedExeName {
                name: name.clone(),
                fetched_at: now,
            },
        );
        name
    }

    #[cfg(target_os = "linux")]
    fn refresh_linux_tables(&self, now: Instant) {
        use std::collections::HashMap;
        use std::fs;

        self.pid_names
            .retain(|_, v| now.duration_since(v.fetched_at) < PID_NAME_TTL);

        let mut tcp_inodes = Vec::new();
        for path in ["/proc/net/tcp", "/proc/net/tcp6"] {
            if let Ok(content) = fs::read_to_string(path) {
                for line in content.lines().skip(1) {
                    if let Some((port, inode)) = parse_proc_net_ipv4_line(line) {
                        tcp_inodes.push((port, inode));
                    }
                }
            }
        }
        let mut udp_inodes = Vec::new();
        for path in ["/proc/net/udp", "/proc/net/udp6"] {
            if let Ok(content) = fs::read_to_string(path) {
                for line in content.lines().skip(1) {
                    if let Some((port, inode)) = parse_proc_net_ipv4_line(line) {
                        udp_inodes.push((port, inode));
                    }
                }
            }
        }
        if tcp_inodes.is_empty() && udp_inodes.is_empty() {
            return;
        }

        let mut inode_to_proc: HashMap<u64, ProcessIdentity> = HashMap::new();
        if let Ok(proc_entries) = fs::read_dir("/proc") {
            for entry in proc_entries.flatten() {
                let file_name = entry.file_name();
                let Some(pid_str) = file_name.to_str() else {
                    continue;
                };
                let Ok(pid) = pid_str.parse::<u32>() else {
                    continue;
                };
                let fd_dir = entry.path().join("fd");
                let Ok(fds) = fs::read_dir(&fd_dir) else {
                    continue;
                };

                let mut proc_name: Option<String> = None;
                for fd in fds.flatten() {
                    let Ok(link) = fs::read_link(fd.path()) else {
                        continue;
                    };
                    let Some(target) = link.to_str() else {
                        continue;
                    };
                    let Some(inode) = parse_socket_inode_link(target) else {
                        continue;
                    };
                    let name = proc_name
                        .get_or_insert_with(|| {
                            if let Some(cached) = self.pid_names.get(&pid) {
                                if now.duration_since(cached.fetched_at) < PID_NAME_TTL {
                                    return cached.name.clone();
                                }
                            }
                            let comm = fs::read_to_string(entry.path().join("comm"))
                                .ok()
                                .map(|s| s.trim().to_string())
                                .filter(|s| !s.is_empty())
                                .unwrap_or_else(|| format!("pid-{pid}"));
                            self.pid_names.insert(
                                pid,
                                CachedExeName {
                                    name: comm.clone(),
                                    fetched_at: now,
                                },
                            );
                            comm
                        })
                        .clone();
                    inode_to_proc.insert(inode, ProcessIdentity { pid, name });
                }
            }
        }

        for (port, inode) in tcp_inodes {
            if let Some(ident) = inode_to_proc.get(&inode) {
                self.port_table
                    .insert((TransportProto::Tcp, port), ident.clone());
            }
        }
        for (port, inode) in udp_inodes {
            if let Some(ident) = inode_to_proc.get(&inode) {
                self.port_table
                    .insert((TransportProto::Udp, port), ident.clone());
            }
        }
    }
}

impl Default for ProcessMapper {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(windows)]
mod win_tables {
    use std::ffi::c_void;
    use windows::core::PWSTR;
    use windows::Win32::Foundation::{CloseHandle, ERROR_INSUFFICIENT_BUFFER, NO_ERROR};
    use windows::Win32::NetworkManagement::IpHelper::{
        GetExtendedTcpTable, GetExtendedUdpTable, MIB_TCPTABLE_OWNER_PID, MIB_UDPTABLE_OWNER_PID,
        TCP_TABLE_OWNER_PID_ALL, UDP_TABLE_OWNER_PID,
    };
    use windows::Win32::Networking::WinSock::AF_INET;
    use windows::Win32::System::Threading::{
        OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_FORMAT,
        PROCESS_QUERY_LIMITED_INFORMATION,
    };

    pub fn query_tcp_port_pids() -> Vec<(u16, u32)> {
        let mut size: u32 = 0;
        let first = unsafe {
            GetExtendedTcpTable(
                None,
                &mut size,
                false,
                AF_INET.0 as u32,
                TCP_TABLE_OWNER_PID_ALL,
                0,
            )
        };
        if first != ERROR_INSUFFICIENT_BUFFER.0 && first != NO_ERROR.0 {
            return Vec::new();
        }
        if size == 0 {
            return Vec::new();
        }

        let mut buf = vec![0u8; size as usize];
        let res = unsafe {
            GetExtendedTcpTable(
                Some(buf.as_mut_ptr().cast::<c_void>()),
                &mut size,
                false,
                AF_INET.0 as u32,
                TCP_TABLE_OWNER_PID_ALL,
                0,
            )
        };
        if res != NO_ERROR.0 {
            return Vec::new();
        }

        let table = unsafe { &*(buf.as_ptr().cast::<MIB_TCPTABLE_OWNER_PID>()) };
        let count = table.dwNumEntries as usize;
        let rows_ptr = table.table.as_ptr();
        let mut out = Vec::with_capacity(count);
        for i in 0..count {
            let row = unsafe { &*rows_ptr.add(i) };
            let local_port = u16::from_be(row.dwLocalPort as u16);
            out.push((local_port, row.dwOwningPid));
        }
        out
    }

    pub fn query_udp_port_pids() -> Vec<(u16, u32)> {
        let mut size: u32 = 0;
        let first = unsafe {
            GetExtendedUdpTable(
                None,
                &mut size,
                false,
                AF_INET.0 as u32,
                UDP_TABLE_OWNER_PID,
                0,
            )
        };
        if first != ERROR_INSUFFICIENT_BUFFER.0 && first != NO_ERROR.0 {
            return Vec::new();
        }
        if size == 0 {
            return Vec::new();
        }

        let mut buf = vec![0u8; size as usize];
        let res = unsafe {
            GetExtendedUdpTable(
                Some(buf.as_mut_ptr().cast::<c_void>()),
                &mut size,
                false,
                AF_INET.0 as u32,
                UDP_TABLE_OWNER_PID,
                0,
            )
        };
        if res != NO_ERROR.0 {
            return Vec::new();
        }

        let table = unsafe { &*(buf.as_ptr().cast::<MIB_UDPTABLE_OWNER_PID>()) };
        let count = table.dwNumEntries as usize;
        let rows_ptr = table.table.as_ptr();
        let mut out = Vec::with_capacity(count);
        for i in 0..count {
            let row = unsafe { &*rows_ptr.add(i) };
            let local_port = u16::from_be(row.dwLocalPort as u16);
            out.push((local_port, row.dwOwningPid));
        }
        out
    }

    pub fn query_process_name(pid: u32) -> Option<String> {
        let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()? };
        let mut buf = vec![0u16; 512];
        let mut len = buf.len() as u32;
        let ok = unsafe {
            QueryFullProcessImageNameW(
                handle,
                PROCESS_NAME_FORMAT(0),
                PWSTR(buf.as_mut_ptr()),
                &mut len,
            )
        };
        unsafe {
            let _ = CloseHandle(handle);
        }
        ok.ok()?;
        let full = String::from_utf16_lossy(&buf[..len as usize]);
        let basename = full.rsplit(['\\', '/']).next().unwrap_or(&full);
        if basename.is_empty() {
            None
        } else {
            Some(basename.to_string())
        }
    }
}

/// Non-blocking reverse DNS resolver with bounded cache and asynchronous worker queue.
pub struct HostResolver {
    cache: Arc<DashMap<Ipv4Addr, Option<String>>>,
    lru_order: Arc<Mutex<VecDeque<Ipv4Addr>>>,
    pending_patches: Arc<Mutex<Vec<ResolvedHostPatchDto>>>,
    tx: mpsc::Sender<Ipv4Addr>,
}

impl HostResolver {
    pub fn new() -> Self {
        let cache = Arc::new(DashMap::new());
        let lru_order = Arc::new(Mutex::new(VecDeque::with_capacity(MAX_RDNS_CACHE)));
        let pending_patches = Arc::new(Mutex::new(Vec::new()));
        let (tx, mut rx) = mpsc::channel::<Ipv4Addr>(256);

        let cache_w = Arc::clone(&cache);
        let lru_w = Arc::clone(&lru_order);
        let patches_w = Arc::clone(&pending_patches);

        tokio::spawn(async move {
            let semaphore = Arc::new(tokio::sync::Semaphore::new(4));
            while let Some(ip) = rx.recv().await {
                if cache_w.contains_key(&ip) {
                    continue;
                }
                let permit = match semaphore.clone().acquire_owned().await {
                    Ok(p) => p,
                    Err(_) => break,
                };
                let cache_c = Arc::clone(&cache_w);
                let lru_c = Arc::clone(&lru_w);
                let patches_c = Arc::clone(&patches_w);

                tokio::spawn(async move {
                    let _permit = permit;
                    let resolved = if let Some(mock_host) = lookup_mock_hostname(ip) {
                        Some(mock_host)
                    } else if ip.is_private() || ip.is_loopback() || ip.is_link_local() {
                        None
                    } else {
                        tokio::task::spawn_blocking(move || reverse_lookup_ipv4(ip))
                            .await
                            .ok()
                            .flatten()
                    };

                    {
                        let mut lru = lru_c.lock();
                        if !cache_c.contains_key(&ip) {
                            if lru.len() >= MAX_RDNS_CACHE {
                                if let Some(evicted) = lru.pop_front() {
                                    cache_c.remove(&evicted);
                                }
                            }
                            lru.push_back(ip);
                        }
                    }
                    cache_c.insert(ip, resolved.clone());

                    if let Some(hostname) = resolved {
                        patches_c.lock().push(ResolvedHostPatchDto {
                            ip: ip.to_string(),
                            hostname,
                        });
                    }
                });
            }
        });

        Self {
            cache,
            lru_order,
            pending_patches,
            tx,
        }
    }

    pub fn get_or_enqueue(&self, ip: Ipv4Addr) -> Option<String> {
        if let Some(entry) = self.cache.get(&ip) {
            return entry.value().clone();
        }
        let _ = self.tx.try_send(ip);
        let _ = &self.lru_order;
        None
    }

    pub fn drain_patches(&self) -> Vec<ResolvedHostPatchDto> {
        let mut guard = self.pending_patches.lock();
        std::mem::take(&mut *guard)
    }
}

impl Default for HostResolver {
    fn default() -> Self {
        Self::new()
    }
}

fn reverse_lookup_ipv4(ip: Ipv4Addr) -> Option<String> {
    #[cfg(windows)]
    {
        use std::mem::size_of;
        use windows::Win32::Networking::WinSock::{
            getnameinfo, socklen_t, AF_INET, IN_ADDR, IN_ADDR_0, NI_NAMEREQD, SOCKADDR,
            SOCKADDR_IN,
        };

        let addr_u32 = u32::from_ne_bytes(ip.octets());
        let sa = SOCKADDR_IN {
            sin_family: AF_INET,
            sin_port: 0,
            sin_addr: IN_ADDR {
                S_un: IN_ADDR_0 { S_addr: addr_u32 },
            },
            sin_zero: [0; 8],
        };
        let mut host_buf = [0u8; 256];
        let res = unsafe {
            getnameinfo(
                (&sa as *const SOCKADDR_IN).cast::<SOCKADDR>(),
                socklen_t(size_of::<SOCKADDR_IN>() as i32),
                Some(&mut host_buf),
                None,
                NI_NAMEREQD as i32,
            )
        };
        if res == 0 {
            let end = host_buf.iter().position(|&b| b == 0).unwrap_or(host_buf.len());
            let s = String::from_utf8_lossy(&host_buf[..end]).trim().to_string();
            if !s.is_empty() && s != ip.to_string() {
                return Some(s);
            }
        }
        None
    }
    #[cfg(target_os = "linux")]
    {
        use std::mem::{size_of, zeroed};

        let mut sa: libc::sockaddr_in = unsafe { zeroed() };
        sa.sin_family = libc::AF_INET as libc::sa_family_t;
        sa.sin_port = 0;
        sa.sin_addr.s_addr = u32::from_ne_bytes(ip.octets());
        let mut host_buf = [0 as libc::c_char; 256];
        let res = unsafe {
            libc::getnameinfo(
                (&sa as *const libc::sockaddr_in).cast::<libc::sockaddr>(),
                size_of::<libc::sockaddr_in>() as libc::socklen_t,
                host_buf.as_mut_ptr(),
                host_buf.len() as libc::socklen_t,
                std::ptr::null_mut(),
                0,
                libc::NI_NAMEREQD,
            )
        };
        if res == 0 {
            let cstr = unsafe { std::ffi::CStr::from_ptr(host_buf.as_ptr()) };
            if let Ok(s) = cstr.to_str() {
                let trimmed = s.trim();
                if !trimmed.is_empty() && trimmed != ip.to_string() {
                    return Some(trimmed.to_string());
                }
            }
        }
        None
    }
    #[cfg(not(any(windows, target_os = "linux")))]
    {
        let _ = ip;
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_proc_net_tcp_and_socket_inode_links() {
        let tcp_line = "   0: 0F01000A:01BB 0479528C:C350 01 00000000:00000000 00:00000000 00000000  1000        0 987654 1 00000000 20 4 30 10 -1";
        let (port, inode) = parse_proc_net_ipv4_line(tcp_line).expect("valid proc net line");
        assert_eq!(port, 443);
        assert_eq!(inode, 987654);

        let tcp6_dual_stack_line = "   2: 0000000000000000FFFF00000F01000A:0016 0000000000000000FFFF000001010101:D431 01 00000000:00000000 00:00000000 00000000     0        0 123456 1 00000000 20 4 30 10 -1";
        let (port6, inode6) =
            parse_proc_net_ipv4_line(tcp6_dual_stack_line).expect("valid proc net tcp6 line");
        assert_eq!(port6, 22);
        assert_eq!(inode6, 123456);

        let listen_zero = "   1: 00000000:0000 00000000:0000 07 00000000:00000000 00:00000000 00000000     0        0 0 2";
        assert!(parse_proc_net_ipv4_line(listen_zero).is_none());

        assert_eq!(parse_socket_inode_link("socket:[987654]"), Some(987654));
        assert_eq!(parse_socket_inode_link("pipe:[1234]"), None);
    }
}
