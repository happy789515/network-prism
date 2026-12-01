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

/// 2-tier (proto, local_port) -> (pid, exe_name) cache with >= 250ms Win32 table refresh throttling.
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

        // Fast path: O(1) concurrent map hit
        if let Some(entry) = self.port_table.get(&(transport, local_port)) {
            return entry.value().clone();
        }

        // Also check UDP <-> TCP fallback for port 443 (QUIC) or 53 (DNS)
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

        // Slow path: throttled snapshot refresh (>= 250ms)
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
    }

    #[cfg(windows)]
    fn refresh_windows_tables(&self, now: Instant) {
        let tcp_rows = win_tables::query_tcp_port_pids();
        let udp_rows = win_tables::query_udp_port_pids();

        // Prune expired pid_names entries periodically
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
}

impl Default for ProcessMapper {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(windows)]
mod win_tables {
    use std::ffi::c_void;
    use windows::Win32::Foundation::{
        CloseHandle, ERROR_INSUFFICIENT_BUFFER, NO_ERROR,
    };
    use windows::Win32::NetworkManagement::IpHelper::{
        GetExtendedTcpTable, GetExtendedUdpTable, MIB_TCPTABLE_OWNER_PID, MIB_UDPTABLE_OWNER_PID,
        TCP_TABLE_OWNER_PID_ALL, UDP_TABLE_OWNER_PID,
    };
    use windows::Win32::Networking::WinSock::AF_INET;
    use windows::Win32::System::Threading::{
        OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_FORMAT,
        PROCESS_QUERY_LIMITED_INFORMATION,
    };
    use windows::core::PWSTR;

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

    /// Returns cached hostname if known; otherwise enqueues async lookup without blocking.
    pub fn get_or_enqueue(&self, ip: Ipv4Addr) -> Option<String> {
        if let Some(entry) = self.cache.get(&ip) {
            return entry.value().clone();
        }
        // Check fast synthetic mock map immediately on miss, or enqueue to worker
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
    #[cfg(not(windows))]
    {
        let _ = ip;
        None
    }
}
