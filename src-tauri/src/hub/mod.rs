use crate::aggregator::{spawn_aggregator_loop_with_sink, BatchSink};
use crate::capture::mock::lookup_mock_hostname;
use crate::capture::raw_socket::detect_local_ipv4s;
use crate::capture::CancelSignal;
use crate::control::is_protected_pid;
use crate::firewall::{new_blocked_ip_map, validate_blockable_ip, BlockedIpEntry, BlockedIpMap};
use crate::mapper::{HostResolver, ProcessMapper};
use crate::models::{
    now_epoch_ms, BlockIpResultDto, BlockedIpDto, DeployAgentResultDto, HostConnectionHealth,
    HostInfoDto, HostOs, HostTopologyMetaDto, HostTransportMode, KillProcessResultDto,
    PacketDirection, PacketTickBatch, ProtocolKind, RawPacketMeta, RegisterHostRequestDto,
    RemoteAgentStatus, SshAuthMode, SshTunnelConfigDto, UpdateHostRequestDto, LOCAL_HOST_ID,
};
use crate::transfer::agent::AgentTransferInbound;
use crate::transfer::demo_fs::DemoVirtualFs;
use futures_util::{SinkExt, StreamExt};
use parking_lot::{Mutex, RwLock};
use prism_core::protocol::{decode_file_chunk_frame, AgentClientMessage, AgentServerMessage};
use rand::rngs::StdRng;
use rand::{Rng, SeedableRng};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::net::Ipv4Addr;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tauri::ipc::Channel;
use tauri::{AppHandle, Emitter, Manager};
use tokio::net::TcpListener;
use tokio::sync::{mpsc, oneshot, Notify};
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::{HeaderValue, StatusCode};
use tokio_tungstenite::tungstenite::{Error as WsError, Message};

pub const GALAXY_RING_RADIUS: f32 = 290.0;
pub const DEMO_LINUX_HOST_ID: &str = "sim-linux-prod";
pub const DEMO_WIN_HOST_ID: &str = "sim-win-build";
const REMOTE_CONTROL_TIMEOUT: Duration = Duration::from_secs(10);
const EXPECTED_AGENT_VERSION: &str = "0.1.1";
static REMOTE_DEPLOY_SEQ: AtomicU64 = AtomicU64::new(1);

fn next_remote_deploy_tmp_path() -> String {
    let seq = REMOTE_DEPLOY_SEQ.fetch_add(1, Ordering::Relaxed);
    format!("/tmp/prism-agent.new.{}.{}", std::process::id(), seq)
}

const REMOTE_AGENT_PROBE_CMD: &str = r#"BIN="$HOME/.local/bin/prism-agent"
if [ ! -x "$BIN" ]; then
  if command -v prism-agent >/dev/null 2>&1; then
    BIN="$(command -v prism-agent)"
  else
    echo "AGENT_STATUS:NOT_INSTALLED"
    exit 0
  fi
fi
VER=$("$BIN" --version 2>/dev/null | head -n 1 || true)
echo "AGENT_STATUS:INSTALLED:$VER""#;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Deterministic galaxy origin on the outer universe ring (`r = 290`) in the XZ plane.
pub fn compute_galaxy_origin(slot: usize) -> [f32; 3] {
    let angle = (slot as f32) * 2.399_963_2 + 0.45;
    let x = GALAXY_RING_RADIUS * angle.cos();
    let z = GALAXY_RING_RADIUS * angle.sin();
    [x, 0.0, z]
}

fn current_local_os() -> HostOs {
    #[cfg(windows)]
    {
        HostOs::Windows
    }
    #[cfg(not(windows))]
    {
        HostOs::Linux
    }
}

fn ipv4_prefix_to_mask(prefix_len: u8) -> String {
    let clamped = prefix_len.min(32);
    let mask_bits: u32 = if clamped == 0 {
        0
    } else {
        u32::MAX << (32 - clamped)
    };
    Ipv4Addr::from(mask_bits).to_string()
}

fn ipv4_network_cidr(ip: Ipv4Addr, prefix_len: u8) -> String {
    let clamped = prefix_len.min(32);
    let mask_bits: u32 = if clamped == 0 {
        0
    } else {
        u32::MAX << (32 - clamped)
    };
    let net = Ipv4Addr::from(u32::from(ip) & mask_bits);
    format!("{net}/{clamped}")
}

fn fallback_gateway_for_ip(ip: Ipv4Addr) -> String {
    let [a, b, c, _] = ip.octets();
    format!("{a}.{b}.{c}.1")
}

#[cfg(windows)]
fn detect_windows_adapter_topology(preferred_ip: Option<Ipv4Addr>) -> Option<HostTopologyMetaDto> {
    use std::ffi::c_void;
    use windows::Win32::Foundation::{ERROR_BUFFER_OVERFLOW, NO_ERROR};
    use windows::Win32::NetworkManagement::IpHelper::{
        GetAdaptersAddresses, GAA_FLAG_INCLUDE_GATEWAYS, GAA_FLAG_INCLUDE_PREFIX,
        IP_ADAPTER_ADDRESSES_LH,
    };
    use windows::Win32::NetworkManagement::Ndis::IfOperStatusUp;
    use windows::Win32::Networking::WinSock::{AF_INET, SOCKADDR_IN};

    const IF_TYPE_SOFTWARE_LOOPBACK: u32 = 24;

    let flags = GAA_FLAG_INCLUDE_GATEWAYS | GAA_FLAG_INCLUDE_PREFIX;
    let mut size: u32 = 16 * 1024;
    let mut buf = vec![0u8; size as usize];

    for _ in 0..3 {
        let ptr = buf.as_mut_ptr().cast::<IP_ADAPTER_ADDRESSES_LH>();
        let res = unsafe { GetAdaptersAddresses(AF_INET.0 as u32, flags, None, Some(ptr), &mut size) };
        if res == NO_ERROR.0 {
            break;
        }
        if res == ERROR_BUFFER_OVERFLOW.0 && size > 0 {
            buf.resize(size as usize, 0);
            continue;
        }
        return None;
    }

    let mut best: Option<(bool, HostTopologyMetaDto)> = None;
    let mut cur = buf.as_ptr().cast::<IP_ADAPTER_ADDRESSES_LH>();
    while !cur.is_null() {
        let adapter = unsafe { &*cur };
        cur = adapter.Next;

        if adapter.IfType == IF_TYPE_SOFTWARE_LOOPBACK || adapter.OperStatus != IfOperStatusUp {
            continue;
        }

        let iface_name = if !adapter.FriendlyName.0.is_null() {
            unsafe { adapter.FriendlyName.to_string().ok() }
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
        } else {
            None
        };

        let mut unicast_match: Option<(Ipv4Addr, u8)> = None;
        let mut first_unicast: Option<(Ipv4Addr, u8)> = None;
        let mut u_cur = adapter.FirstUnicastAddress;
        while !u_cur.is_null() {
            let ua = unsafe { &*u_cur };
            u_cur = ua.Next;
            let sa = ua.Address.lpSockaddr;
            if sa.is_null() {
                continue;
            }
            let family = unsafe { (*sa).sa_family };
            if family == AF_INET {
                let sin = unsafe { &*(sa.cast::<SOCKADDR_IN>()) };
                let ip = Ipv4Addr::from(u32::from_be(unsafe { sin.sin_addr.S_un.S_addr }));
                if !ip.is_loopback() && !ip.is_link_local() && !ip.is_unspecified() {
                    let prefix = if ua.OnLinkPrefixLength <= 32 {
                        ua.OnLinkPrefixLength
                    } else {
                        24
                    };
                    if first_unicast.is_none() {
                        first_unicast = Some((ip, prefix));
                    }
                    if preferred_ip == Some(ip) {
                        unicast_match = Some((ip, prefix));
                        break;
                    }
                }
            }
        }

        let Some((ip, prefix)) = unicast_match.or(first_unicast) else {
            continue;
        };

        let mut gateway_ip: Option<String> = None;
        let mut g_cur = adapter.FirstGatewayAddress;
        while !g_cur.is_null() {
            let ga = unsafe { &*g_cur };
            g_cur = ga.Next;
            let sa = ga.Address.lpSockaddr;
            if sa.is_null() {
                continue;
            }
            let family = unsafe { (*sa).sa_family };
            if family == AF_INET {
                let sin = unsafe { &*(sa.cast::<SOCKADDR_IN>()) };
                let gw = Ipv4Addr::from(u32::from_be(unsafe { sin.sin_addr.S_un.S_addr }));
                if !gw.is_unspecified() {
                    gateway_ip = Some(gw.to_string());
                    break;
                }
            }
        }

        let is_preferred = preferred_ip == Some(ip);
        let meta = HostTopologyMetaDto {
            interface_name: iface_name.or_else(|| Some("Ethernet".to_string())),
            subnet_cidr: Some(ipv4_network_cidr(ip, prefix)),
            subnet_mask: Some(ipv4_prefix_to_mask(prefix)),
            gateway_ip: gateway_ip.or_else(|| Some(fallback_gateway_for_ip(ip))),
            parent_host_id: None,
            tunnel_via_host: None,
        };

        if is_preferred {
            return Some(meta);
        }
        if best.is_none() {
            best = Some((meta.gateway_ip.is_some(), meta));
        }
        let _ = core::mem::size_of::<*const c_void>();
    }

    best.map(|(_, m)| m)
}

fn detect_local_topology(preferred_ip: Option<Ipv4Addr>) -> HostTopologyMetaDto {
    #[cfg(windows)]
    if let Some(meta) = detect_windows_adapter_topology(preferred_ip) {
        return meta;
    }

    let ip = preferred_ip.unwrap_or(Ipv4Addr::new(192, 168, 1, 42));
    HostTopologyMetaDto {
        interface_name: Some("Primary IPv4".to_string()),
        subnet_cidr: Some(ipv4_network_cidr(ip, 24)),
        subnet_mask: Some(ipv4_prefix_to_mask(24)),
        gateway_ip: Some(fallback_gateway_for_ip(ip)),
        parent_host_id: None,
        tunnel_via_host: None,
    }
}

fn default_interface_name_for_os(os: HostOs) -> String {
    match os {
        HostOs::Windows => "Ethernet".to_string(),
        HostOs::Linux => "eth0".to_string(),
    }
}

fn first_ipv4_from_list(host_ips: &[String]) -> Option<Ipv4Addr> {
    host_ips
        .iter()
        .filter_map(|raw| raw.parse::<Ipv4Addr>().ok())
        .find(|ip| !ip.is_loopback() && !ip.is_unspecified())
}

fn extract_host_ip_from_endpoint(endpoint: Option<&str>) -> Option<Ipv4Addr> {
    let ep = endpoint?.trim();
    let without_scheme = ep
        .strip_prefix("ws://")
        .or_else(|| ep.strip_prefix("wss://"))
        .unwrap_or(ep);
    let host_part = without_scheme.split('/').next()?;
    let ip_part = host_part.split(':').next()?;
    ip_part.parse::<Ipv4Addr>().ok()
}

fn build_remote_topology(
    os: HostOs,
    transport: HostTransportMode,
    endpoint: Option<&str>,
    ssh_config: Option<&SshTunnelConfigDto>,
    host_ips: &[String],
) -> HostTopologyMetaDto {
    let primary_ip = first_ipv4_from_list(host_ips)
        .or_else(|| extract_host_ip_from_endpoint(endpoint))
        .or_else(|| {
            ssh_config
                .and_then(|c| c.ssh_host.trim().parse::<Ipv4Addr>().ok())
                .filter(|ip| !ip.is_loopback() && !ip.is_unspecified())
        });

    let (subnet_cidr, subnet_mask, gateway_ip) = match primary_ip {
        Some(ip) => (
            Some(ipv4_network_cidr(ip, 24)),
            Some(ipv4_prefix_to_mask(24)),
            Some(fallback_gateway_for_ip(ip)),
        ),
        None => (None, None, None),
    };

    let (parent_host_id, tunnel_via_host) = match transport {
        HostTransportMode::Direct => (None, None),
        HostTransportMode::SshTunnel => (
            Some(LOCAL_HOST_ID.to_string()),
            ssh_config.map(|c| format!("{}:{}", c.ssh_host.trim(), c.ssh_port)),
        ),
    };

    HostTopologyMetaDto {
        interface_name: Some(default_interface_name_for_os(os)),
        subnet_cidr,
        subnet_mask,
        gateway_ip,
        parent_host_id,
        tunnel_via_host,
    }
}

fn normalize_ws_endpoint(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("WebSocket endpoint cannot be empty".to_string());
    }
    if trimmed.starts_with("ws://") || trimmed.starts_with("wss://") {
        Ok(trimmed.to_string())
    } else if trimmed.starts_with("http://") {
        Ok(format!("ws://{}", &trimmed[7..]))
    } else if trimmed.starts_with("https://") {
        Ok(format!("wss://{}", &trimmed[8..]))
    } else {
        Ok(format!("ws://{trimmed}"))
    }
}

fn slugify_host_id(label: &str) -> String {
    let mut slug = String::with_capacity(label.len());
    let mut prev_dash = false;
    for ch in label.chars() {
        let lower = ch.to_ascii_lowercase();
        if lower.is_ascii_alphanumeric() {
            slug.push(lower);
            prev_dash = false;
        } else if !prev_dash && !slug.is_empty() {
            slug.push('-');
            prev_dash = true;
        }
    }
    while slug.ends_with('-') {
        slug.pop();
    }
    if slug.is_empty() {
        "remote-galaxy".to_string()
    } else {
        slug
    }
}

#[cfg(windows)]
fn encode_hex_lower(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

#[cfg(windows)]
fn decode_hex(hex: &str) -> Option<Vec<u8>> {
    let trimmed = hex.trim();
    if trimmed.is_empty() || trimmed.len() % 2 != 0 {
        return None;
    }
    let bytes = trimmed.as_bytes();
    let mut out = Vec::with_capacity(bytes.len() / 2);
    for chunk in bytes.chunks_exact(2) {
        let hi = match chunk[0] {
            b'0'..=b'9' => chunk[0] - b'0',
            b'a'..=b'f' => chunk[0] - b'a' + 10,
            b'A'..=b'F' => chunk[0] - b'A' + 10,
            _ => return None,
        };
        let lo = match chunk[1] {
            b'0'..=b'9' => chunk[1] - b'0',
            b'a'..=b'f' => chunk[1] - b'a' + 10,
            b'A'..=b'F' => chunk[1] - b'A' + 10,
            _ => return None,
        };
        out.push((hi << 4) | lo);
    }
    Some(out)
}

#[cfg(windows)]
fn protect_ssh_password(plaintext: &str) -> Option<String> {
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{LocalFree, HLOCAL};
    use windows::Win32::Security::Cryptography::{
        CryptProtectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };

    if plaintext.is_empty() {
        return None;
    }
    let mut input = plaintext.as_bytes().to_vec();
    let in_blob = CRYPT_INTEGER_BLOB {
        cbData: u32::try_from(input.len()).ok()?,
        pbData: input.as_mut_ptr(),
    };
    let mut out_blob = CRYPT_INTEGER_BLOB::default();

    // SAFETY: in_blob points to valid memory for input.len() bytes; out_blob is initialized by
    // CryptProtectData and its pbData buffer is freed via LocalFree before returning.
    let result = unsafe {
        CryptProtectData(
            &in_blob,
            PCWSTR::null(),
            None,
            None,
            None,
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut out_blob,
        )
    };
    if result.is_err() || out_blob.pbData.is_null() || out_blob.cbData == 0 {
        if !out_blob.pbData.is_null() {
            unsafe {
                let _ = LocalFree(HLOCAL(out_blob.pbData as *mut core::ffi::c_void));
            }
        }
        return None;
    }

    let encrypted = unsafe {
        let slice = std::slice::from_raw_parts(out_blob.pbData, out_blob.cbData as usize);
        let hex = encode_hex_lower(slice);
        let _ = LocalFree(HLOCAL(out_blob.pbData as *mut core::ffi::c_void));
        hex
    };
    Some(encrypted)
}

#[cfg(not(windows))]
fn protect_ssh_password(_plaintext: &str) -> Option<String> {
    None
}

#[cfg(windows)]
fn unprotect_ssh_password(encoded: &str) -> Option<String> {
    use windows::Win32::Foundation::{LocalFree, HLOCAL};
    use windows::Win32::Security::Cryptography::{
        CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };

    let mut cipher = decode_hex(encoded)?;
    if cipher.is_empty() {
        return None;
    }
    let in_blob = CRYPT_INTEGER_BLOB {
        cbData: u32::try_from(cipher.len()).ok()?,
        pbData: cipher.as_mut_ptr(),
    };
    let mut out_blob = CRYPT_INTEGER_BLOB::default();

    // SAFETY: in_blob points to valid memory for cipher.len() bytes; out_blob is initialized by
    // CryptUnprotectData and its pbData buffer is freed via LocalFree before returning.
    let result = unsafe {
        CryptUnprotectData(
            &in_blob,
            None,
            None,
            None,
            None,
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut out_blob,
        )
    };
    if result.is_err() || out_blob.pbData.is_null() || out_blob.cbData == 0 {
        if !out_blob.pbData.is_null() {
            unsafe {
                let _ = LocalFree(HLOCAL(out_blob.pbData as *mut core::ffi::c_void));
            }
        }
        return None;
    }

    let plaintext_bytes = unsafe {
        let slice = std::slice::from_raw_parts(out_blob.pbData, out_blob.cbData as usize);
        let vec = slice.to_vec();
        let _ = LocalFree(HLOCAL(out_blob.pbData as *mut core::ffi::c_void));
        vec
    };
    String::from_utf8(plaintext_bytes)
        .ok()
        .filter(|s| !s.is_empty())
}

#[cfg(not(windows))]
fn unprotect_ssh_password(_encoded: &str) -> Option<String> {
    None
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedHostRecord {
    host_id: String,
    label: String,
    os: HostOs,
    transport: HostTransportMode,
    endpoint: Option<String>,
    ssh_config: Option<SshTunnelConfigDto>,
    token: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    ssh_password_dpapi: Option<String>,
    slot: usize,
    auto_connect: bool,
}

#[derive(Debug, Clone)]
struct HostRecord {
    info: HostInfoDto,
    token: String,
    ssh_password: Option<String>,
    slot: Option<usize>,
    auto_connect: bool,
    is_demo: bool,
    cached_blocked_ips: HashMap<Ipv4Addr, BlockedIpDto>,
}

pub struct ActiveRemoteConn {
    generation: u64,
    cancel: CancelSignal,
    outbound_tx: mpsc::Sender<Message>,
    pending: Arc<Mutex<HashMap<String, oneshot::Sender<AgentServerMessage>>>>,
    allow_file_transfer: AtomicBool,
    transfer_streams: Arc<Mutex<HashMap<String, mpsc::UnboundedSender<AgentTransferInbound>>>>,
    ssh_child: Arc<tokio::sync::Mutex<Option<tokio::process::Child>>>,
    ssh_task: Arc<tokio::sync::Mutex<Option<tokio::task::JoinHandle<()>>>>,
    excluded_pids: Arc<RwLock<HashSet<u32>>>,
    ssh_pid: Mutex<Option<u32>>,
}

impl ActiveRemoteConn {
    pub fn supports_file_transfer(&self) -> bool {
        self.allow_file_transfer.load(Ordering::Acquire)
    }

    pub fn register_transfer_stream(
        &self,
        transfer_id: String,
        tx: mpsc::UnboundedSender<AgentTransferInbound>,
    ) {
        self.transfer_streams.lock().insert(transfer_id, tx);
    }

    pub fn unregister_transfer_stream(&self, transfer_id: &str) {
        self.transfer_streams.lock().remove(transfer_id);
    }
}

pub enum HostTransferTarget {
    Demo {
        host_label: String,
        fs: Arc<RwLock<DemoVirtualFs>>,
    },
    Agent {
        host_label: String,
        conn: Arc<ActiveRemoteConn>,
        sftp_fallback: Option<(SshTunnelConfigDto, Option<String>)>,
    },
    Sftp {
        host_label: String,
        cfg: SshTunnelConfigDto,
        password: Option<String>,
    },
}

struct DemoGalaxyState {
    own_ip: Ipv4Addr,
    processes: Vec<(u32, &'static str)>,
    killed_pids: Arc<RwLock<HashSet<u32>>>,
    blocked_ips: BlockedIpMap,
    evict_queue: Arc<Mutex<Vec<u32>>>,
    evict_ip_queue: Arc<Mutex<Vec<Ipv4Addr>>>,
    virtual_fs: Arc<RwLock<DemoVirtualFs>>,
    cancel: CancelSignal,
    agg_handle: tokio::task::JoinHandle<()>,
}

impl DemoGalaxyState {
    fn lookup_process_name(&self, pid: u32) -> Option<String> {
        self.processes
            .iter()
            .find(|(p, _)| *p == pid)
            .map(|(_, name)| (*name).to_string())
    }
}

pub type BatchObserver = Arc<dyn Fn(&str, &PacketTickBatch) + Send + Sync>;

pub struct HostHub {
    hosts: Arc<RwLock<HashMap<String, HostRecord>>>,
    host_order: Arc<RwLock<Vec<String>>>,
    active_conns: Arc<RwLock<HashMap<String, Arc<ActiveRemoteConn>>>>,
    deploy_locks: Arc<RwLock<HashMap<String, Arc<tokio::sync::Mutex<()>>>>>,
    demo_galaxies: Arc<RwLock<HashMap<String, Arc<DemoGalaxyState>>>>,
    channel_slot: Arc<RwLock<Option<Channel<PacketTickBatch>>>>,
    app_handle: Arc<RwLock<Option<AppHandle>>>,
    persistence_path: RwLock<Option<PathBuf>>,
    excluded_pids: Arc<RwLock<HashSet<u32>>>,
    monitoring_paused: Arc<AtomicBool>,
    batch_observer: Arc<RwLock<Option<BatchObserver>>>,
    next_seq: AtomicU64,
}

impl HostHub {
    pub fn new(channel_slot: Arc<RwLock<Option<Channel<PacketTickBatch>>>>) -> Self {
        let mut local_ips: Vec<String> = detect_local_ipv4s()
            .into_iter()
            .map(|ip| ip.to_string())
            .collect();
        if !local_ips.iter().any(|ip| ip == "192.168.1.42") {
            local_ips.push("192.168.1.42".to_string());
        }
        let primary_local_ip = first_ipv4_from_list(&local_ips);
        let local_topology = detect_local_topology(primary_local_ip);

        let local_record = HostRecord {
            info: HostInfoDto {
                host_id: LOCAL_HOST_ID.to_string(),
                label: "My PC".to_string(),
                os: current_local_os(),
                transport: HostTransportMode::Direct,
                endpoint: None,
                ssh_config: None,
                host_ips: local_ips,
                health: HostConnectionHealth::Connected,
                simulated: true,
                allow_control: true,
                galaxy_origin: [0.0, 0.0, 0.0],
                message: Some("Local host".to_string()),
                ssh_password_cached: false,
                is_demo: false,
                agent_status: RemoteAgentStatus::Unknown,
                remote_agent_version: None,
                expected_agent_version: None,
                auto_connect: false,
                topology: Some(local_topology),
            },
            token: String::new(),
            ssh_password: None,
            slot: None,
            auto_connect: false,
            is_demo: false,
            cached_blocked_ips: HashMap::new(),
        };

        let mut hosts = HashMap::new();
        hosts.insert(LOCAL_HOST_ID.to_string(), local_record);

        let mut initial_excluded = HashSet::new();
        initial_excluded.insert(std::process::id());

        Self {
            hosts: Arc::new(RwLock::new(hosts)),
            host_order: Arc::new(RwLock::new(vec![LOCAL_HOST_ID.to_string()])),
            active_conns: Arc::new(RwLock::new(HashMap::new())),
            deploy_locks: Arc::new(RwLock::new(HashMap::new())),
            demo_galaxies: Arc::new(RwLock::new(HashMap::new())),
            channel_slot,
            app_handle: Arc::new(RwLock::new(None)),
            persistence_path: RwLock::new(None),
            excluded_pids: Arc::new(RwLock::new(initial_excluded)),
            monitoring_paused: Arc::new(AtomicBool::new(false)),
            batch_observer: Arc::new(RwLock::new(None)),
            next_seq: AtomicU64::new(1),
        }
    }

    pub fn set_monitoring_paused(&self, paused: bool) {
        self.monitoring_paused.store(paused, Ordering::Release);
    }

    pub fn set_batch_observer(&self, observer: BatchObserver) {
        *self.batch_observer.write() = Some(observer);
    }

    pub fn excluded_pids(&self) -> Arc<RwLock<HashSet<u32>>> {
        Arc::clone(&self.excluded_pids)
    }

    pub fn set_app_handle(&self, handle: AppHandle) {
        *self.app_handle.write() = Some(handle);
    }

    fn emit_hosts_snapshot(&self) {
        emit_hosts_updated(&self.app_handle, &self.hosts, &self.host_order);
    }

    pub fn update_local_host_status(
        &self,
        simulated: bool,
        bound_interface_ip: Option<&str>,
        message: Option<String>,
    ) {
        {
            let mut hosts = self.hosts.write();
            if let Some(local) = hosts.get_mut(LOCAL_HOST_ID) {
                local.info.simulated = simulated;
                local.info.health = if simulated {
                    HostConnectionHealth::Simulated
                } else {
                    HostConnectionHealth::Connected
                };
                local.info.message = message;
                if let Some(ip) = bound_interface_ip {
                    if !local.info.host_ips.iter().any(|existing| existing == ip) {
                        local.info.host_ips.insert(0, ip.to_string());
                    }
                    let parsed_ip = ip.parse::<Ipv4Addr>().ok();
                    local.info.topology = Some(detect_local_topology(parsed_ip));
                }
            }
        }
        self.emit_hosts_snapshot();
    }

    pub fn init_persistence(&self, path: PathBuf) -> Vec<String> {
        *self.persistence_path.write() = Some(path.clone());
        let Ok(content) = std::fs::read_to_string(&path) else {
            return Vec::new();
        };
        let Ok(records) = serde_json::from_str::<Vec<PersistedHostRecord>>(&content) else {
            return Vec::new();
        };

        let mut auto_connect_ids = Vec::new();
        let mut hosts = self.hosts.write();
        let mut order = self.host_order.write();
        for rec in records {
            if rec.host_id == LOCAL_HOST_ID
                || rec.host_id == DEMO_LINUX_HOST_ID
                || rec.host_id == DEMO_WIN_HOST_ID
                || hosts.contains_key(&rec.host_id)
            {
                continue;
            }
            let origin = compute_galaxy_origin(rec.slot);
            let is_password_ssh = rec.transport == HostTransportMode::SshTunnel
                && rec
                    .ssh_config
                    .as_ref()
                    .is_some_and(|c| c.auth_mode == SshAuthMode::Password);
            let restored_password = if is_password_ssh {
                rec.ssh_password_dpapi
                    .as_deref()
                    .and_then(unprotect_ssh_password)
                    .filter(|pw| !pw.is_empty())
            } else {
                None
            };
            if rec.auto_connect && (!is_password_ssh || restored_password.is_some()) {
                auto_connect_ids.push(rec.host_id.clone());
            }
            let expected_agent_version = if rec.os == HostOs::Linux
                && rec.transport == HostTransportMode::SshTunnel
            {
                Some(EXPECTED_AGENT_VERSION.to_string())
            } else {
                None
            };
            let topology = build_remote_topology(
                rec.os,
                rec.transport,
                rec.endpoint.as_deref(),
                rec.ssh_config.as_ref(),
                &[],
            );
            let info = HostInfoDto {
                host_id: rec.host_id.clone(),
                label: rec.label,
                os: rec.os,
                transport: rec.transport,
                endpoint: rec.endpoint,
                ssh_config: rec.ssh_config,
                host_ips: Vec::new(),
                health: HostConnectionHealth::Disconnected,
                simulated: false,
                allow_control: true,
                galaxy_origin: origin,
                message: if is_password_ssh && restored_password.is_none() {
                    Some("세션 재시작됨 · SSH 비밀번호 입력 후 연결하세요.".to_string())
                } else {
                    None
                },
                ssh_password_cached: restored_password.is_some(),
                is_demo: false,
                agent_status: RemoteAgentStatus::Unknown,
                remote_agent_version: None,
                expected_agent_version,
                auto_connect: rec.auto_connect,
                topology: Some(topology),
            };
            order.push(rec.host_id.clone());
            hosts.insert(
                rec.host_id,
                HostRecord {
                    info,
                    token: rec.token,
                    ssh_password: restored_password,
                    slot: Some(rec.slot),
                    auto_connect: rec.auto_connect,
                    is_demo: false,
                    cached_blocked_ips: HashMap::new(),
                },
            );
        }
        auto_connect_ids
    }

    fn persist_hosts(&self) {
        let Some(path) = self.persistence_path.read().clone() else {
            return;
        };
        let records: Vec<PersistedHostRecord> = {
            let hosts = self.hosts.read();
            let order = self.host_order.read();
            order
                .iter()
                .filter_map(|id| hosts.get(id))
                .filter(|rec| rec.info.host_id != LOCAL_HOST_ID && !rec.is_demo)
                .map(|rec| {
                    let is_password_ssh = rec.info.transport == HostTransportMode::SshTunnel
                        && rec
                            .info
                            .ssh_config
                            .as_ref()
                            .is_some_and(|c| c.auth_mode == SshAuthMode::Password);
                    let ssh_password_dpapi = if is_password_ssh {
                        rec.ssh_password
                            .as_deref()
                            .filter(|pw| !pw.is_empty())
                            .and_then(protect_ssh_password)
                    } else {
                        None
                    };
                    PersistedHostRecord {
                        host_id: rec.info.host_id.clone(),
                        label: rec.info.label.clone(),
                        os: rec.info.os,
                        transport: rec.info.transport,
                        endpoint: rec.info.endpoint.clone(),
                        ssh_config: rec.info.ssh_config.clone(),
                        token: rec.token.clone(),
                        ssh_password_dpapi,
                        slot: rec.slot.unwrap_or(0),
                        auto_connect: rec.auto_connect,
                    }
                })
                .collect()
        };

        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        if let Ok(json) = serde_json::to_string_pretty(&records) {
            let _ = std::fs::write(&path, json);
        }
    }

    fn allocate_free_slot_locked(hosts: &HashMap<String, HostRecord>) -> usize {
        let used: HashSet<usize> = hosts.values().filter_map(|r| r.slot).collect();
        let mut slot = 0usize;
        while used.contains(&slot) {
            slot += 1;
        }
        slot
    }

    pub fn list_hosts(&self) -> Vec<HostInfoDto> {
        let hosts = self.hosts.read();
        let order = self.host_order.read();
        order
            .iter()
            .filter_map(|id| hosts.get(id).map(|r| r.info.clone()))
            .collect()
    }

    pub fn register_host(&self, req: RegisterHostRequestDto) -> Result<HostInfoDto, String> {
        let label = req.label.trim().to_string();
        if label.is_empty() {
            return Err("Host label cannot be empty".to_string());
        }
        let token = req.token.trim().to_string();
        if token.is_empty() {
            return Err("Bearer token cannot be empty".to_string());
        }

        let (endpoint, ssh_config, ssh_password) = match req.transport {
            HostTransportMode::Direct => {
                let raw_ep = req
                    .endpoint
                    .as_deref()
                    .ok_or_else(|| "Direct transport requires an endpoint URL".to_string())?;
                let normalized = normalize_ws_endpoint(raw_ep)?;
                (Some(normalized), None, None)
            }
            HostTransportMode::SshTunnel => {
                let cfg = req
                    .ssh_config
                    .ok_or_else(|| "SSH tunnel transport requires sshConfig".to_string())?;
                if cfg.ssh_host.trim().is_empty() || cfg.ssh_user.trim().is_empty() {
                    return Err("SSH host and SSH user are required".to_string());
                }
                if cfg.ssh_port == 0 || cfg.remote_agent_port == 0 {
                    return Err("SSH port and remote agent port must be > 0".to_string());
                }
                let pw = if cfg.auth_mode == SshAuthMode::Password {
                    let clean_pw = req
                        .ssh_password
                        .filter(|p| !p.is_empty())
                        .ok_or_else(|| "SSH 비밀번호 인증을 선택하면 비밀번호를 입력해야 합니다.".to_string())?;
                    Some(clean_pw)
                } else {
                    None
                };
                (None, Some(cfg), pw)
            }
        };

        let info = {
            let mut hosts = self.hosts.write();
            let mut order = self.host_order.write();
            let base = slugify_host_id(&label);
            let mut candidate = base.clone();
            let mut suffix = 2usize;
            while candidate == LOCAL_HOST_ID
                || candidate == DEMO_LINUX_HOST_ID
                || candidate == DEMO_WIN_HOST_ID
                || hosts.contains_key(&candidate)
            {
                candidate = format!("{base}-{suffix}");
                suffix += 1;
            }

            let slot = Self::allocate_free_slot_locked(&hosts);
            let origin = compute_galaxy_origin(slot);
            let expected_agent_version = if req.os == HostOs::Linux
                && req.transport == HostTransportMode::SshTunnel
            {
                Some(EXPECTED_AGENT_VERSION.to_string())
            } else {
                None
            };
            let topology = build_remote_topology(
                req.os,
                req.transport,
                endpoint.as_deref(),
                ssh_config.as_ref(),
                &[],
            );
            let info = HostInfoDto {
                host_id: candidate.clone(),
                label,
                os: req.os,
                transport: req.transport,
                endpoint,
                ssh_config,
                host_ips: Vec::new(),
                health: HostConnectionHealth::Disconnected,
                simulated: false,
                allow_control: true,
                galaxy_origin: origin,
                message: None,
                ssh_password_cached: ssh_password.is_some(),
                is_demo: false,
                agent_status: RemoteAgentStatus::Unknown,
                remote_agent_version: None,
                expected_agent_version,
                auto_connect: req.auto_connect,
                topology: Some(topology),
            };
            order.push(candidate.clone());
            hosts.insert(
                candidate,
                HostRecord {
                    info: info.clone(),
                    token,
                    ssh_password: ssh_password.clone(),
                    slot: Some(slot),
                    auto_connect: req.auto_connect,
                    is_demo: false,
                    cached_blocked_ips: HashMap::new(),
                },
            );
            (info, ssh_password)
        };

        let (info, ssh_password_for_probe) = info;
        self.persist_hosts();

        if !req.auto_connect {
            self.spawn_background_agent_probe(&info, ssh_password_for_probe);
        }

        Ok(info)
    }

    fn spawn_background_agent_probe(
        &self,
        info: &HostInfoDto,
        ssh_password_for_probe: Option<String>,
    ) {
        if info.os != HostOs::Linux || info.transport != HostTransportMode::SshTunnel {
            return;
        }
        let Some(ssh_cfg) = info.ssh_config.clone() else {
            return;
        };
        let has_creds =
            ssh_cfg.auth_mode == SshAuthMode::Key || ssh_password_for_probe.is_some();
        if !has_creds {
            return;
        }
        let Ok(rt) = tokio::runtime::Handle::try_current() else {
            return;
        };

        let hosts_ref = Arc::clone(&self.hosts);
        let order_ref = Arc::clone(&self.host_order);
        let app_handle = Arc::clone(&self.app_handle);
        let hid = info.host_id.clone();
        rt.spawn(async move {
            let probe_res = match ssh_cfg.auth_mode {
                SshAuthMode::Key => ssh_key_exec(&ssh_cfg, REMOTE_AGENT_PROBE_CMD).await,
                SshAuthMode::Password => {
                    let Some(pw) = ssh_password_for_probe.as_deref() else {
                        return;
                    };
                    match connect_russh_password_session(&ssh_cfg, pw).await {
                        Ok(session) => {
                            let res = russh_exec(&session, REMOTE_AGENT_PROBE_CMD).await;
                            let _ = session
                                .disconnect(russh::Disconnect::ByApplication, "", "en")
                                .await;
                            res
                        }
                        Err((_, msg)) => Err(msg),
                    }
                }
            };
            if let Ok(out) = probe_res {
                let (status, ver) = parse_remote_agent_probe(&out, EXPECTED_AGENT_VERSION);
                let updated = {
                    let mut guard = hosts_ref.write();
                    if let Some(rec) = guard.get_mut(&hid) {
                        if rec.info.health == HostConnectionHealth::Disconnected {
                            rec.info.agent_status = status;
                            rec.info.remote_agent_version = ver;
                            rec.info.expected_agent_version =
                                Some(EXPECTED_AGENT_VERSION.to_string());
                            true
                        } else {
                            false
                        }
                    } else {
                        false
                    }
                };
                if updated {
                    emit_hosts_updated(&app_handle, &hosts_ref, &order_ref);
                }
            }
        });
    }

    pub async fn update_host(
        &self,
        req: UpdateHostRequestDto,
    ) -> Result<(HostInfoDto, bool), String> {
        if req.host_id == LOCAL_HOST_ID {
            return Err("내장 로컬 호스트는 수정할 수 없습니다.".to_string());
        }

        let (old_info, old_token, old_ssh_password) = {
            let hosts = self.hosts.read();
            let rec = hosts
                .get(&req.host_id)
                .ok_or_else(|| format!("Unknown host '{}'", req.host_id))?;
            if rec.is_demo {
                return Err("데모 은하는 수정할 수 없습니다.".to_string());
            }
            (
                rec.info.clone(),
                rec.token.clone(),
                rec.ssh_password.clone(),
            )
        };

        let label = req.label.trim().to_string();
        if label.is_empty() {
            return Err("Host label cannot be empty".to_string());
        }

        let new_token = match req
            .token
            .as_deref()
            .map(str::trim)
            .filter(|t| !t.is_empty())
        {
            Some(t) => t.to_string(),
            None => old_token.clone(),
        };
        let token_changed = new_token != old_token;

        let (new_endpoint, new_ssh_config, new_ssh_password) = match req.transport {
            HostTransportMode::Direct => {
                let raw_ep = req
                    .endpoint
                    .as_deref()
                    .ok_or_else(|| "Direct transport requires an endpoint URL".to_string())?;
                let normalized = normalize_ws_endpoint(raw_ep)?;
                (Some(normalized), None, None)
            }
            HostTransportMode::SshTunnel => {
                let mut cfg = req
                    .ssh_config
                    .ok_or_else(|| "SSH tunnel transport requires sshConfig".to_string())?;
                cfg.ssh_host = cfg.ssh_host.trim().to_string();
                cfg.ssh_user = cfg.ssh_user.trim().to_string();
                if cfg.ssh_host.is_empty() || cfg.ssh_user.is_empty() {
                    return Err("SSH host and SSH user are required".to_string());
                }
                if cfg.ssh_port == 0 || cfg.remote_agent_port == 0 {
                    return Err("SSH port and remote agent port must be > 0".to_string());
                }
                cfg.identity_file = match cfg.auth_mode {
                    SshAuthMode::Key => cfg
                        .identity_file
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty()),
                    SshAuthMode::Password => None,
                };
                let pw = if cfg.auth_mode == SshAuthMode::Password {
                    match req.ssh_password.filter(|p| !p.is_empty()) {
                        Some(pw) => Some(pw),
                        None => old_ssh_password.clone(),
                    }
                } else {
                    None
                };
                (None, Some(cfg), pw)
            }
        };

        let connection_changed = old_info.os != req.os
            || old_info.transport != req.transport
            || old_info.endpoint != new_endpoint
            || old_info.ssh_config != new_ssh_config
            || token_changed
            || new_ssh_password != old_ssh_password;

        let was_active = self.active_conns.read().contains_key(&req.host_id)
            || matches!(
                old_info.health,
                HostConnectionHealth::Connected | HostConnectionHealth::Connecting
            );

        if connection_changed {
            self.disconnect_host_internal(&req.host_id).await;
        }

        let (updated_info, is_password_ssh, ssh_password_after) = {
            let mut hosts = self.hosts.write();
            let rec = hosts
                .get_mut(&req.host_id)
                .ok_or_else(|| format!("Unknown host '{}'", req.host_id))?;
            if rec.is_demo {
                return Err("데모 은하는 수정할 수 없습니다.".to_string());
            }

            rec.info.label = label;
            rec.auto_connect = req.auto_connect;
            rec.info.auto_connect = req.auto_connect;

            if connection_changed {
                rec.info.os = req.os;
                rec.info.transport = req.transport;
                rec.info.endpoint = new_endpoint;
                rec.info.ssh_config = new_ssh_config;
                rec.token = new_token;
                rec.ssh_password = new_ssh_password;
                rec.info.ssh_password_cached = rec.ssh_password.is_some();
                rec.info.host_ips.clear();
                rec.info.health = HostConnectionHealth::Disconnected;
                rec.info.simulated = false;
                rec.info.allow_control = true;
                rec.info.agent_status = RemoteAgentStatus::Unknown;
                rec.info.remote_agent_version = None;
                rec.info.expected_agent_version = if req.os == HostOs::Linux
                    && req.transport == HostTransportMode::SshTunnel
                {
                    Some(EXPECTED_AGENT_VERSION.to_string())
                } else {
                    None
                };
                rec.info.topology = Some(build_remote_topology(
                    rec.info.os,
                    rec.info.transport,
                    rec.info.endpoint.as_deref(),
                    rec.info.ssh_config.as_ref(),
                    &rec.info.host_ips,
                ));
                rec.cached_blocked_ips.clear();

                let is_pw_ssh = rec.info.transport == HostTransportMode::SshTunnel
                    && rec
                        .info
                        .ssh_config
                        .as_ref()
                        .is_some_and(|c| c.auth_mode == SshAuthMode::Password);
                rec.info.message = if is_pw_ssh && rec.ssh_password.is_none() {
                    Some("SSH 비밀번호 입력 후 연결하세요.".to_string())
                } else if was_active && !req.auto_connect {
                    Some("설정이 변경되어 연결이 해제되었습니다.".to_string())
                } else {
                    None
                };
            }

            let is_pw_ssh = rec.info.transport == HostTransportMode::SshTunnel
                && rec
                    .info
                    .ssh_config
                    .as_ref()
                    .is_some_and(|c| c.auth_mode == SshAuthMode::Password);
            (rec.info.clone(), is_pw_ssh, rec.ssh_password.clone())
        };

        self.persist_hosts();
        self.emit_hosts_snapshot();

        let can_connect_now = !(is_password_ssh && ssh_password_after.is_none());
        let should_connect =
            can_connect_now && req.auto_connect && (connection_changed || !was_active);

        if !should_connect && connection_changed {
            self.spawn_background_agent_probe(&updated_info, ssh_password_after);
        }

        Ok((updated_info, should_connect))
    }

    pub async fn remove_host(&self, host_id: &str) -> Result<Vec<HostInfoDto>, String> {
        if host_id == LOCAL_HOST_ID {
            return Err("Cannot remove built-in local host".to_string());
        }
        self.disconnect_host_internal(host_id).await;

        {
            let mut hosts = self.hosts.write();
            let mut order = self.host_order.write();
            if hosts.remove(host_id).is_none() {
                return Err(format!("Unknown host '{host_id}'"));
            }
            order.retain(|id| id != host_id);
        }
        if let Some(demo) = self.demo_galaxies.write().remove(host_id) {
            demo.cancel.cancel();
            demo.agg_handle.abort();
        }
        self.deploy_locks.write().remove(host_id);
        self.persist_hosts();
        Ok(self.list_hosts())
    }

    pub async fn connect_host(
        &self,
        host_id: &str,
        ssh_password: Option<String>,
    ) -> Result<HostInfoDto, String> {
        self.connect_host_internal(host_id, ssh_password, false).await
    }

    async fn connect_host_internal(
        &self,
        host_id: &str,
        ssh_password: Option<String>,
        skip_agent_probe: bool,
    ) -> Result<HostInfoDto, String> {
        if host_id == LOCAL_HOST_ID {
            return self
                .hosts
                .read()
                .get(LOCAL_HOST_ID)
                .map(|r| r.info.clone())
                .ok_or_else(|| "Local host missing".to_string());
        }

        let (record, password_updated) = {
            let mut hosts = self.hosts.write();
            let rec = hosts
                .get_mut(host_id)
                .ok_or_else(|| format!("Unknown host '{host_id}'"))?;

            let mut password_updated = false;
            if let Some(pw) = ssh_password.filter(|p| !p.is_empty()) {
                rec.ssh_password = Some(pw);
                rec.info.ssh_password_cached = true;
                password_updated = true;
            }

            if !rec.is_demo
                && rec.info.transport == HostTransportMode::SshTunnel
                && rec
                    .info
                    .ssh_config
                    .as_ref()
                    .is_some_and(|c| c.auth_mode == SshAuthMode::Password)
                && rec.ssh_password.is_none()
            {
                return Err("SSH 비밀번호를 입력해 연결하세요.".to_string());
            }
            (rec.clone(), password_updated)
        };

        if password_updated && !record.is_demo {
            self.persist_hosts();
        }

        if record.is_demo {
            return Ok(record.info);
        }

        self.disconnect_host_internal(host_id).await;

        let generation = self.next_seq.fetch_add(1, Ordering::SeqCst);
        let cancel = CancelSignal::new();
        let (outbound_tx, outbound_rx) = mpsc::channel::<Message>(128);
        let pending = Arc::new(Mutex::new(HashMap::new()));
        let transfer_streams = Arc::new(Mutex::new(HashMap::new()));
        let ssh_child = Arc::new(tokio::sync::Mutex::new(None));
        let ssh_task = Arc::new(tokio::sync::Mutex::new(None));

        let conn = Arc::new(ActiveRemoteConn {
            generation,
            cancel: cancel.clone(),
            outbound_tx,
            pending: Arc::clone(&pending),
            allow_file_transfer: AtomicBool::new(false),
            transfer_streams,
            ssh_child: Arc::clone(&ssh_child),
            ssh_task: Arc::clone(&ssh_task),
            excluded_pids: Arc::clone(&self.excluded_pids),
            ssh_pid: Mutex::new(None),
        });
        self.active_conns
            .write()
            .insert(host_id.to_string(), Arc::clone(&conn));

        {
            let mut hosts = self.hosts.write();
            if let Some(rec) = hosts.get_mut(host_id) {
                rec.info.health = HostConnectionHealth::Connecting;
                rec.info.message = Some(match rec.info.transport {
                    HostTransportMode::Direct => "Connecting WebSocket...".to_string(),
                    HostTransportMode::SshTunnel => "Opening SSH tunnel...".to_string(),
                });
            }
        }

        let hosts_ref = Arc::clone(&self.hosts);
        let order_ref = Arc::clone(&self.host_order);
        let conns_ref = Arc::clone(&self.active_conns);
        let deploy_locks_ref = Arc::clone(&self.deploy_locks);
        let channel_slot = Arc::clone(&self.channel_slot);
        let app_handle = Arc::clone(&self.app_handle);
        let monitoring_paused = Arc::clone(&self.monitoring_paused);
        let batch_observer = Arc::clone(&self.batch_observer);
        let hid = host_id.to_string();

        self.emit_hosts_snapshot();

        tokio::spawn(async move {
            run_remote_connection(
                hid,
                record,
                conn,
                outbound_rx,
                hosts_ref,
                order_ref,
                conns_ref,
                deploy_locks_ref,
                channel_slot,
                app_handle,
                monitoring_paused,
                batch_observer,
                skip_agent_probe,
            )
            .await;
        });

        self.hosts
            .read()
            .get(host_id)
            .map(|r| r.info.clone())
            .ok_or_else(|| format!("Unknown host '{host_id}'"))
    }

    pub async fn disconnect_host(&self, host_id: &str) -> Result<HostInfoDto, String> {
        if host_id == LOCAL_HOST_ID {
            return Err("Cannot disconnect local host".to_string());
        }
        self.disconnect_host_internal(host_id).await;

        let info = {
            let mut hosts = self.hosts.write();
            let rec = hosts
                .get_mut(host_id)
                .ok_or_else(|| format!("Unknown host '{host_id}'"))?;
            if !rec.is_demo {
                rec.info.health = HostConnectionHealth::Disconnected;
                rec.info.message = Some("Disconnected".to_string());
            }
            rec.info.clone()
        };
        self.emit_hosts_snapshot();
        Ok(info)
    }

    pub async fn deploy_remote_agent(
        &self,
        host_id: &str,
        ssh_password: Option<String>,
    ) -> Result<DeployAgentResultDto, String> {
        if host_id == LOCAL_HOST_ID {
            return Err("로컬 호스트에는 원격 에이전트를 배포할 수 없습니다.".to_string());
        }

        let (record, password_updated) = {
            let mut hosts = self.hosts.write();
            let rec = hosts
                .get_mut(host_id)
                .ok_or_else(|| format!("Unknown host '{host_id}'"))?;
            let mut password_updated = false;
            if let Some(pw) = ssh_password.filter(|p| !p.is_empty()) {
                rec.ssh_password = Some(pw);
                rec.info.ssh_password_cached = true;
                password_updated = true;
            }
            (rec.clone(), password_updated)
        };

        if password_updated && !record.is_demo {
            self.persist_hosts();
        }

        if record.is_demo {
            return Err("데모 은하에는 에이전트를 배포할 수 없습니다.".to_string());
        }
        if record.info.transport != HostTransportMode::SshTunnel {
            return Err("원클릭 원격 설치/업데이트는 SSH Tunnel 방식에서만 지원됩니다.".to_string());
        }
        if record.info.os != HostOs::Linux {
            return Err("원클릭 원격 설치/업데이트는 현재 Linux 대상 호스트만 지원합니다.".to_string());
        }

        let cfg = record
            .info
            .ssh_config
            .clone()
            .ok_or_else(|| "SSH 설정이 없습니다.".to_string())?;

        if cfg.auth_mode == SshAuthMode::Password && record.ssh_password.is_none() {
            return Err("SSH 비밀번호를 입력한 뒤 설치/업데이트를 진행하세요.".to_string());
        }

        let app_snapshot = self.app_handle.read().clone();

        // Disconnect any active tunnel on this host before replacing the remote agent.
        self.disconnect_host_internal(host_id).await;

        let deploy_lock = get_host_deploy_lock(&self.deploy_locks, host_id);
        let deploy_guard = deploy_lock.lock().await;

        update_host_health(
            &self.hosts,
            &self.host_order,
            &self.app_handle,
            host_id,
            HostConnectionHealth::Connecting,
            Some("원격 에이전트 설치/업데이트 중...".to_string()),
        );

        let deploy_res = perform_remote_linux_agent_deploy(
            &app_snapshot,
            &cfg,
            record.ssh_password.as_deref(),
            host_id,
            &record.info.label,
            &record.token,
        )
        .await;

        drop(deploy_guard);

        let (arch_raw, setcap_applied) = match deploy_res {
            Ok(res) => res,
            Err(err) => {
                update_host_health(
                    &self.hosts,
                    &self.host_order,
                    &self.app_handle,
                    host_id,
                    HostConnectionHealth::Error,
                    Some(format!("에이전트 설치/업데이트 실패: {err}")),
                );
                return Err(err);
            }
        };

        update_host_agent_status(
            &self.hosts,
            &self.host_order,
            &self.app_handle,
            host_id,
            RemoteAgentStatus::Ready,
            Some(EXPECTED_AGENT_VERSION.to_string()),
            Some(EXPECTED_AGENT_VERSION.to_string()),
            None,
        );
        let _ = self.connect_host_internal(host_id, None, true).await;

        Ok(DeployAgentResultDto {
            host_id: host_id.to_string(),
            ok: true,
            arch: Some(arch_raw.clone()),
            setcap_applied,
            message: if setcap_applied {
                format!(
                    "원격 에이전트({arch_raw}) 설치·실행 및 setcap 적용 완료 (자동 연결 중)"
                )
            } else if cfg.auth_mode == SshAuthMode::Password {
                format!(
                    "원격 에이전트({arch_raw}) 설치·실행 완료 (sudo/setcap 권한 부족 → 시뮬레이션/권한 제한 모드, 자동 연결 중)"
                )
            } else {
                format!(
                    "원격 에이전트({arch_raw}) 설치·실행 완료 (무비밀번호 sudo 없음 → 시뮬레이션/권한 제한 모드, 자동 연결 중)"
                )
            },
        })
    }

    async fn disconnect_host_internal(&self, host_id: &str) {
        let removed = self.active_conns.write().remove(host_id);
        if let Some(conn) = removed {
            conn.cancel.cancel();
            {
                let mut map = conn.pending.lock();
                map.clear();
            }
            cleanup_ssh_child(&conn).await;
        }
    }

    pub async fn shutdown(&self) {
        let ids: Vec<String> = self.active_conns.read().keys().cloned().collect();
        for id in ids {
            self.disconnect_host_internal(&id).await;
        }
        let demos: Vec<Arc<DemoGalaxyState>> =
            self.demo_galaxies.write().drain().map(|(_, v)| v).collect();
        for demo in demos {
            demo.cancel.cancel();
            demo.agg_handle.abort();
        }
    }

    pub fn shutdown_sync(&self) {
        let conns: Vec<Arc<ActiveRemoteConn>> =
            self.active_conns.write().drain().map(|(_, v)| v).collect();
        for conn in conns {
            conn.cancel.cancel();
            conn.pending.lock().clear();
            if let Ok(mut guard) = conn.ssh_task.try_lock() {
                if let Some(handle) = guard.take() {
                    handle.abort();
                }
            }
            if let Ok(mut guard) = conn.ssh_child.try_lock() {
                if let Some(mut child) = guard.take() {
                    let _ = child.start_kill();
                }
            }
        }
        let demos: Vec<Arc<DemoGalaxyState>> =
            self.demo_galaxies.write().drain().map(|(_, v)| v).collect();
        for demo in demos {
            demo.cancel.cancel();
            demo.agg_handle.abort();
        }
    }

    pub fn is_demo_host(&self, host_id: &str) -> bool {
        self.demo_galaxies.read().contains_key(host_id)
    }

    pub fn set_multi_galaxy_demo(&self, enabled: bool) -> Vec<HostInfoDto> {
        if !enabled {
            let demos: Vec<(String, Arc<DemoGalaxyState>)> =
                self.demo_galaxies.write().drain().collect();
            if !demos.is_empty() {
                let mut hosts = self.hosts.write();
                let mut order = self.host_order.write();
                for (id, demo) in demos {
                    demo.cancel.cancel();
                    demo.agg_handle.abort();
                    hosts.remove(&id);
                    order.retain(|x| x != &id);
                }
            }
            return self.list_hosts();
        }

        if self.demo_galaxies.read().contains_key(DEMO_LINUX_HOST_ID)
            && self.demo_galaxies.read().contains_key(DEMO_WIN_HOST_ID)
        {
            return self.list_hosts();
        }

        let local_ip = self
            .hosts
            .read()
            .get(LOCAL_HOST_ID)
            .and_then(|r| r.info.host_ips.first().cloned())
            .and_then(|s| s.parse::<Ipv4Addr>().ok())
            .unwrap_or(Ipv4Addr::new(192, 168, 1, 42));

        self.spawn_demo_galaxy(
            DEMO_LINUX_HOST_ID,
            "Prod Linux (Seoul)",
            HostOs::Linux,
            Ipv4Addr::new(10, 42, 0, 15),
            local_ip,
            vec![
                (1120, "nginx"),
                (2240, "postgres"),
                (890, "sshd"),
                (3310, "dockerd"),
            ],
        );

        self.spawn_demo_galaxy(
            DEMO_WIN_HOST_ID,
            "Win Build Runner",
            HostOs::Windows,
            Ipv4Addr::new(10, 42, 0, 22),
            local_ip,
            vec![
                (4120, "msbuild.exe"),
                (5230, "cargo.exe"),
                (6340, "git.exe"),
            ],
        );

        self.list_hosts()
    }

    fn spawn_demo_galaxy(
        &self,
        host_id: &str,
        label: &str,
        os: HostOs,
        own_ip: Ipv4Addr,
        local_pc_ip: Ipv4Addr,
        processes: Vec<(u32, &'static str)>,
    ) {
        if self.demo_galaxies.read().contains_key(host_id) {
            return;
        }

        let slot = {
            let mut hosts = self.hosts.write();
            let mut order = self.host_order.write();
            let slot = Self::allocate_free_slot_locked(&hosts);
            let origin = compute_galaxy_origin(slot);
            let demo_ips = vec![own_ip.to_string()];
            let topology = build_remote_topology(os, HostTransportMode::Direct, None, None, &demo_ips);
            let info = HostInfoDto {
                host_id: host_id.to_string(),
                label: label.to_string(),
                os,
                transport: HostTransportMode::Direct,
                endpoint: None,
                ssh_config: None,
                host_ips: demo_ips,
                health: HostConnectionHealth::Simulated,
                simulated: true,
                allow_control: true,
                galaxy_origin: origin,
                message: Some("Simulated remote galaxy active".to_string()),
                ssh_password_cached: false,
                is_demo: true,
                agent_status: RemoteAgentStatus::Unknown,
                remote_agent_version: None,
                expected_agent_version: None,
                auto_connect: false,
                topology: Some(topology),
            };
            order.push(host_id.to_string());
            hosts.insert(
                host_id.to_string(),
                HostRecord {
                    info,
                    token: String::new(),
                    ssh_password: None,
                    slot: Some(slot),
                    auto_connect: false,
                    is_demo: true,
                    cached_blocked_ips: HashMap::new(),
                },
            );
            slot
        };
        let _ = slot;

        let (pkt_tx, pkt_rx) = mpsc::channel::<RawPacketMeta>(2048);
        let killed_pids = Arc::new(RwLock::new(HashSet::new()));
        let blocked_ips = new_blocked_ip_map();
        let evict_queue = Arc::new(Mutex::new(Vec::new()));
        let evict_ip_queue = Arc::new(Mutex::new(Vec::new()));
        let reset_signal = Arc::new(Notify::new());
        let cancel = CancelSignal::new();

        let channel_slot = Arc::clone(&self.channel_slot);
        let monitoring_paused = Arc::clone(&self.monitoring_paused);
        let batch_observer = Arc::clone(&self.batch_observer);
        let demo_label = label.to_string();
        let sink: BatchSink = Arc::new(move |batch| {
            if monitoring_paused.load(Ordering::Acquire) {
                return;
            }
            let observer = batch_observer.read().clone();
            if let Some(obs) = observer {
                obs(&demo_label, &batch);
            }
            let maybe_ch = channel_slot.read().clone();
            if let Some(ch) = maybe_ch {
                let _ = ch.send(batch);
            }
        });

        let mapper = Arc::new(ProcessMapper::new());
        let resolver = Arc::new(HostResolver::new());
        let agg_handle = spawn_aggregator_loop_with_sink(
            host_id.to_string(),
            pkt_rx,
            sink,
            mapper,
            resolver,
            reset_signal,
            Arc::clone(&evict_queue),
            Arc::clone(&evict_ip_queue),
            Arc::clone(&blocked_ips),
        );

        let demo_state = Arc::new(DemoGalaxyState {
            own_ip,
            processes: processes.clone(),
            killed_pids: Arc::clone(&killed_pids),
            blocked_ips: Arc::clone(&blocked_ips),
            evict_queue,
            evict_ip_queue,
            virtual_fs: Arc::new(RwLock::new(DemoVirtualFs::new_for_host(host_id, os))),
            cancel: cancel.clone(),
            agg_handle,
        });
        self.demo_galaxies
            .write()
            .insert(host_id.to_string(), demo_state);

        let is_linux = os == HostOs::Linux;
        let peer_galaxy_ip = if is_linux {
            Ipv4Addr::new(10, 42, 0, 22)
        } else {
            Ipv4Addr::new(10, 42, 0, 15)
        };
        let mut cancel_rx = cancel.subscribe();

        tokio::spawn(async move {
            let mut rng = StdRng::from_entropy();
            let mut interval = tokio::time::interval(Duration::from_millis(25));
            let mut tick_idx: u64 = 0;

            let public_endpoints: &[(Ipv4Addr, ProtocolKind, u16)] = if is_linux {
                &[
                    (Ipv4Addr::new(104, 16, 132, 229), ProtocolKind::Https, 443),
                    (Ipv4Addr::new(142, 250, 196, 78), ProtocolKind::Https, 443),
                    (Ipv4Addr::new(52, 94, 236, 248), ProtocolKind::Https, 443),
                    (Ipv4Addr::new(1, 1, 1, 1), ProtocolKind::Dns, 53),
                ]
            } else {
                &[
                    (Ipv4Addr::new(140, 82, 121, 4), ProtocolKind::Https, 443),
                    (Ipv4Addr::new(151, 101, 65, 140), ProtocolKind::Https, 443),
                    (Ipv4Addr::new(20, 205, 243, 166), ProtocolKind::Https, 443),
                    (Ipv4Addr::new(8, 8, 8, 8), ProtocolKind::Dns, 53),
                ]
            };

            loop {
                tokio::select! {
                    _ = cancel_rx.changed() => {
                        if *cancel_rx.borrow() {
                            break;
                        }
                    }
                    _ = interval.tick() => {
                        if cancel.is_cancelled() {
                            break;
                        }
                        let ts = now_epoch_ms();
                        tick_idx = tick_idx.wrapping_add(1);

                        let blocked_snapshot: Vec<(Ipv4Addr, ProtocolKind)> = {
                            let guard = blocked_ips.read();
                            guard.values().map(|e| (e.ip, e.primary_protocol)).collect()
                        };
                        let killed = killed_pids.read();
                        let alive: Vec<(u32, &'static str)> = processes
                            .iter()
                            .copied()
                            .filter(|(pid, _)| !killed.contains(pid))
                            .collect();

                        if alive.is_empty() {
                            continue;
                        }

                        // Normal public endpoints
                        for _ in 0..rng.gen_range(2..=4) {
                            let (pid, name) = alive[rng.gen_range(0..alive.len())];
                            let (remote_ip, proto, port) =
                                public_endpoints[rng.gen_range(0..public_endpoints.len())];
                            if blocked_snapshot.iter().any(|(ip, _)| *ip == remote_ip) {
                                continue;
                            }
                            let dir = if rng.gen_bool(0.55) {
                                PacketDirection::Inbound
                            } else {
                                PacketDirection::Outbound
                            };
                            let (src_ip, dst_ip, src_port, dst_port) = match dir {
                                PacketDirection::Outbound => (own_ip, remote_ip, 45000 + (pid as u16 % 1000), port),
                                PacketDirection::Inbound => (remote_ip, own_ip, port, 45000 + (pid as u16 % 1000)),
                            };
                            let _ = pkt_tx.try_send(RawPacketMeta {
                                timestamp_ms: ts,
                                protocol: proto,
                                src_ip,
                                dst_ip,
                                src_port,
                                dst_port,
                                bytes: rng.gen_range(120..=1380),
                                direction: dir,
                                pid_hint: Some(pid),
                                process_name_hint: Some(name.to_string()),
                            });
                        }

                        // Inter-galactic cross-traffic to My PC and sibling galaxy
                        if tick_idx % 2 == 0 {
                            let (pid, name) = alive[0];
                            if !blocked_snapshot.iter().any(|(ip, _)| *ip == local_pc_ip) {
                                let dir = if tick_idx % 4 == 0 {
                                    PacketDirection::Inbound
                                } else {
                                    PacketDirection::Outbound
                                };
                                let (src_ip, dst_ip, src_port, dst_port) = match dir {
                                    PacketDirection::Outbound => (own_ip, local_pc_ip, 22, 51420),
                                    PacketDirection::Inbound => (local_pc_ip, own_ip, 51420, 443),
                                };
                                let _ = pkt_tx.try_send(RawPacketMeta {
                                    timestamp_ms: ts,
                                    protocol: ProtocolKind::Https,
                                    src_ip,
                                    dst_ip,
                                    src_port,
                                    dst_port,
                                    bytes: rng.gen_range(220..=880),
                                    direction: dir,
                                    pid_hint: Some(pid),
                                    process_name_hint: Some(name.to_string()),
                                });
                            }

                            if tick_idx % 4 == 0
                                && !blocked_snapshot.iter().any(|(ip, _)| *ip == peer_galaxy_ip)
                            {
                                let (pid2, name2) = alive[alive.len() - 1];
                                let _ = pkt_tx.try_send(RawPacketMeta {
                                    timestamp_ms: ts,
                                    protocol: ProtocolKind::Tcp,
                                    src_ip: own_ip,
                                    dst_ip: peer_galaxy_ip,
                                    src_port: 54320,
                                    dst_port: 5432,
                                    bytes: rng.gen_range(320..=1100),
                                    direction: PacketDirection::Outbound,
                                    pid_hint: Some(pid2),
                                    process_name_hint: Some(name2.to_string()),
                                });
                            }
                        }

                        // Occasional absorbed outbound attempts toward blocked IPs
                        for (blocked_ip, proto) in blocked_snapshot {
                            if rng.gen_bool(0.20) {
                                let (pid, name) = alive[rng.gen_range(0..alive.len())];
                                let _ = pkt_tx.try_send(RawPacketMeta {
                                    timestamp_ms: ts,
                                    protocol: proto,
                                    src_ip: own_ip,
                                    dst_ip: blocked_ip,
                                    src_port: 49200,
                                    dst_port: 443,
                                    bytes: rng.gen_range(64..=160),
                                    direction: PacketDirection::Outbound,
                                    pid_hint: Some(pid),
                                    process_name_hint: Some(name.to_string()),
                                });
                            }
                        }
                    }
                }
            }
        });
    }

    pub async fn kill_remote_process(&self, host_id: &str, pid: u32) -> KillProcessResultDto {
        if let Some(demo) = self.demo_galaxies.read().get(host_id).cloned() {
            if let Some(name) = is_protected_pid(pid) {
                return KillProcessResultDto {
                    host_id: host_id.to_string(),
                    pid,
                    process_name: Some(name),
                    success: false,
                    simulated: true,
                    message: "시스템 핵심 프로세스는 종료할 수 없습니다.".to_string(),
                };
            }
            demo.killed_pids.write().insert(pid);
            demo.evict_queue.lock().push(pid);
            return KillProcessResultDto {
                host_id: host_id.to_string(),
                pid,
                process_name: demo.lookup_process_name(pid),
                success: true,
                simulated: true,
                message: "원격 시뮬레이션 프로세스가 행성 충돌로 소멸되었습니다.".to_string(),
            };
        }

        let Some(conn) = self.active_conns.read().get(host_id).cloned() else {
            return KillProcessResultDto {
                host_id: host_id.to_string(),
                pid,
                process_name: None,
                success: false,
                simulated: false,
                message: format!("Host '{host_id}' is not connected."),
            };
        };

        let request_id = format!("req-{}", self.next_seq.fetch_add(1, Ordering::Relaxed));
        match self
            .send_control_request(
                &conn,
                request_id.clone(),
                AgentClientMessage::KillProcess { request_id, pid },
            )
            .await
        {
            Ok(AgentServerMessage::KillProcessResult { result, .. }) => result,
            Ok(_) => KillProcessResultDto {
                host_id: host_id.to_string(),
                pid,
                process_name: None,
                success: false,
                simulated: false,
                message: "Unexpected response from remote agent".to_string(),
            },
            Err(err) => KillProcessResultDto {
                host_id: host_id.to_string(),
                pid,
                process_name: None,
                success: false,
                simulated: false,
                message: err,
            },
        }
    }

    pub async fn block_remote_ip(
        &self,
        host_id: &str,
        ip: String,
        hostname: Option<String>,
        primary_protocol: Option<ProtocolKind>,
    ) -> BlockIpResultDto {
        let trimmed_ip = ip.trim().to_string();
        let clean_hostname = hostname
            .map(|h| h.trim().to_string())
            .filter(|h| !h.is_empty());

        if let Some(demo) = self.demo_galaxies.read().get(host_id).cloned() {
            let parsed_ip = match trimmed_ip.parse::<Ipv4Addr>() {
                Ok(addr) => addr,
                Err(_) => {
                    return BlockIpResultDto {
                        host_id: host_id.to_string(),
                        ip: trimmed_ip,
                        hostname: clean_hostname,
                        success: false,
                        simulated: true,
                        blocked: false,
                        message: "유효한 IPv4 주소가 아닙니다.".to_string(),
                    };
                }
            };
            if let Err(reason) = validate_blockable_ip(parsed_ip, Some(demo.own_ip)) {
                return BlockIpResultDto {
                    host_id: host_id.to_string(),
                    ip: parsed_ip.to_string(),
                    hostname: clean_hostname,
                    success: false,
                    simulated: true,
                    blocked: false,
                    message: reason,
                };
            }
            if let Some(existing) = demo.blocked_ips.read().get(&parsed_ip) {
                return BlockIpResultDto {
                    host_id: host_id.to_string(),
                    ip: parsed_ip.to_string(),
                    hostname: existing.hostname.clone().or(clean_hostname),
                    success: true,
                    simulated: true,
                    blocked: true,
                    message: "이미 블랙홀로 차단된 원격 IP입니다.".to_string(),
                };
            }
            let resolved_host = clean_hostname.or_else(|| lookup_mock_hostname(parsed_ip));
            let proto = primary_protocol.unwrap_or(ProtocolKind::Https);
            demo.blocked_ips.write().insert(
                parsed_ip,
                BlockedIpEntry::new_for_host(
                    host_id.to_string(),
                    parsed_ip,
                    resolved_host.clone(),
                    proto,
                    now_epoch_ms(),
                    true,
                ),
            );
            demo.evict_ip_queue.lock().push(parsed_ip);
            return BlockIpResultDto {
                host_id: host_id.to_string(),
                ip: parsed_ip.to_string(),
                hostname: resolved_host,
                success: true,
                simulated: true,
                blocked: true,
                message: "원격 시뮬레이션 블랙홀이 생성되었습니다.".to_string(),
            };
        }

        let Some(conn) = self.active_conns.read().get(host_id).cloned() else {
            return BlockIpResultDto {
                host_id: host_id.to_string(),
                ip: trimmed_ip,
                hostname: clean_hostname,
                success: false,
                simulated: false,
                blocked: false,
                message: format!("Host '{host_id}' is not connected."),
            };
        };

        let request_id = format!("req-{}", self.next_seq.fetch_add(1, Ordering::Relaxed));
        match self
            .send_control_request(
                &conn,
                request_id.clone(),
                AgentClientMessage::BlockIp {
                    request_id,
                    ip: trimmed_ip.clone(),
                    hostname: clean_hostname.clone(),
                    primary_protocol,
                },
            )
            .await
        {
            Ok(AgentServerMessage::BlockIpResult { result, .. }) => {
                if result.success && result.blocked {
                    if let Ok(parsed) = result.ip.parse::<Ipv4Addr>() {
                        let proto = primary_protocol.unwrap_or(ProtocolKind::Https);
                        if let Some(rec) = self.hosts.write().get_mut(host_id) {
                            rec.cached_blocked_ips.insert(
                                parsed,
                                BlockedIpEntry::new_for_host(
                                    host_id.to_string(),
                                    parsed,
                                    result.hostname.clone(),
                                    proto,
                                    now_epoch_ms(),
                                    result.simulated,
                                )
                                .to_dto(),
                            );
                        }
                    }
                }
                result
            }
            Ok(_) => BlockIpResultDto {
                host_id: host_id.to_string(),
                ip: trimmed_ip,
                hostname: clean_hostname,
                success: false,
                simulated: false,
                blocked: false,
                message: "Unexpected response from remote agent".to_string(),
            },
            Err(err) => BlockIpResultDto {
                host_id: host_id.to_string(),
                ip: trimmed_ip,
                hostname: clean_hostname,
                success: false,
                simulated: false,
                blocked: false,
                message: err,
            },
        }
    }

    pub async fn unblock_remote_ip(&self, host_id: &str, ip: String) -> BlockIpResultDto {
        let trimmed_ip = ip.trim().to_string();
        if let Some(demo) = self.demo_galaxies.read().get(host_id).cloned() {
            let parsed_ip = match trimmed_ip.parse::<Ipv4Addr>() {
                Ok(addr) => addr,
                Err(_) => {
                    return BlockIpResultDto {
                        host_id: host_id.to_string(),
                        ip: trimmed_ip,
                        hostname: None,
                        success: false,
                        simulated: true,
                        blocked: false,
                        message: "유효한 IPv4 주소가 아닙니다.".to_string(),
                    };
                }
            };
            let removed = demo.blocked_ips.write().remove(&parsed_ip);
            return BlockIpResultDto {
                host_id: host_id.to_string(),
                ip: parsed_ip.to_string(),
                hostname: removed.and_then(|e| e.hostname),
                success: true,
                simulated: true,
                blocked: false,
                message: "원격 시뮬레이션 블랙홀이 해제되었습니다.".to_string(),
            };
        }

        let Some(conn) = self.active_conns.read().get(host_id).cloned() else {
            return BlockIpResultDto {
                host_id: host_id.to_string(),
                ip: trimmed_ip,
                hostname: None,
                success: false,
                simulated: false,
                blocked: false,
                message: format!("Host '{host_id}' is not connected."),
            };
        };

        let request_id = format!("req-{}", self.next_seq.fetch_add(1, Ordering::Relaxed));
        match self
            .send_control_request(
                &conn,
                request_id.clone(),
                AgentClientMessage::UnblockIp {
                    request_id,
                    ip: trimmed_ip.clone(),
                },
            )
            .await
        {
            Ok(AgentServerMessage::UnblockIpResult { result, .. }) => {
                if result.success && !result.blocked {
                    if let Ok(parsed) = result.ip.parse::<Ipv4Addr>() {
                        if let Some(rec) = self.hosts.write().get_mut(host_id) {
                            rec.cached_blocked_ips.remove(&parsed);
                        }
                    }
                }
                result
            }
            Ok(_) => BlockIpResultDto {
                host_id: host_id.to_string(),
                ip: trimmed_ip,
                hostname: None,
                success: false,
                simulated: false,
                blocked: false,
                message: "Unexpected response from remote agent".to_string(),
            },
            Err(err) => BlockIpResultDto {
                host_id: host_id.to_string(),
                ip: trimmed_ip,
                hostname: None,
                success: false,
                simulated: false,
                blocked: false,
                message: err,
            },
        }
    }

    pub async fn clear_remote_blocked_ips(&self, host_id: &str) -> Vec<BlockIpResultDto> {
        if let Some(demo) = self.demo_galaxies.read().get(host_id).cloned() {
            let entries: Vec<BlockedIpEntry> = demo.blocked_ips.write().drain().map(|(_, v)| v).collect();
            return entries
                .into_iter()
                .map(|entry| BlockIpResultDto {
                    host_id: host_id.to_string(),
                    ip: entry.ip.to_string(),
                    hostname: entry.hostname,
                    success: true,
                    simulated: true,
                    blocked: false,
                    message: "원격 시뮬레이션 블랙홀이 해제되었습니다.".to_string(),
                })
                .collect();
        }

        let Some(conn) = self.active_conns.read().get(host_id).cloned() else {
            return Vec::new();
        };

        let request_id = format!("req-{}", self.next_seq.fetch_add(1, Ordering::Relaxed));
        match self
            .send_control_request(
                &conn,
                request_id.clone(),
                AgentClientMessage::ClearBlockedIps { request_id },
            )
            .await
        {
            Ok(AgentServerMessage::ClearBlockedIpsResult { results, .. }) => {
                if let Some(rec) = self.hosts.write().get_mut(host_id) {
                    for res in &results {
                        if res.success && !res.blocked {
                            if let Ok(parsed) = res.ip.parse::<Ipv4Addr>() {
                                rec.cached_blocked_ips.remove(&parsed);
                            }
                        }
                    }
                }
                results
            }
            _ => Vec::new(),
        }
    }

    pub fn get_remote_blocked_ips(&self, host_id: &str) -> Vec<BlockedIpDto> {
        if let Some(demo) = self.demo_galaxies.read().get(host_id) {
            return demo
                .blocked_ips
                .read()
                .values()
                .map(BlockedIpEntry::to_dto)
                .collect();
        }
        self.hosts
            .read()
            .get(host_id)
            .map(|r| r.cached_blocked_ips.values().cloned().collect())
            .unwrap_or_default()
    }

    pub fn next_request_id(&self) -> String {
        format!("req-{}", self.next_seq.fetch_add(1, Ordering::Relaxed))
    }

    pub fn host_label(&self, host_id: &str) -> Option<String> {
        self.hosts.read().get(host_id).map(|r| r.info.label.clone())
    }

    pub fn resolve_transfer_target(&self, host_id: &str) -> Result<HostTransferTarget, String> {
        let rec = self
            .hosts
            .read()
            .get(host_id)
            .cloned()
            .ok_or_else(|| format!("등록되지 않은 원격 호스트입니다: '{host_id}'"))?;

        if let Some(demo) = self.demo_galaxies.read().get(host_id).cloned() {
            return Ok(HostTransferTarget::Demo {
                host_label: rec.info.label,
                fs: Arc::clone(&demo.virtual_fs),
            });
        }

        let ssh_fallback = if rec.info.transport == HostTransportMode::SshTunnel {
            rec.info
                .ssh_config
                .clone()
                .map(|cfg| (cfg, rec.ssh_password.clone()))
        } else {
            None
        };

        if let Some(conn) = self.active_conns.read().get(host_id).cloned() {
            if conn.supports_file_transfer() {
                return Ok(HostTransferTarget::Agent {
                    host_label: rec.info.label,
                    conn,
                    sftp_fallback: ssh_fallback,
                });
            }
        }

        if let Some((cfg, password)) = ssh_fallback {
            return Ok(HostTransferTarget::Sftp {
                host_label: rec.info.label,
                cfg,
                password,
            });
        }

        if self.active_conns.read().contains_key(host_id) {
            return Err("연결된 원격 에이전트가 파일 전송을 지원하지 않거나 비활성화(--disable-file-transfer)되어 있습니다.".to_string());
        }

        Err(format!(
            "원격 호스트 '{}'에 연결되어 있지 않습니다. 먼저 호스트를 연결하세요.",
            rec.info.label
        ))
    }

    pub async fn send_agent_request(
        &self,
        conn: &Arc<ActiveRemoteConn>,
        request_id: String,
        msg: AgentClientMessage,
    ) -> Result<AgentServerMessage, String> {
        self.send_control_request(conn, request_id, msg).await
    }

    pub async fn send_agent_fire_and_forget(
        &self,
        conn: &Arc<ActiveRemoteConn>,
        msg: AgentClientMessage,
    ) -> Result<(), String> {
        let json = serde_json::to_string(&msg)
            .map_err(|e| format!("에이전트 메시지 직렬화 실패: {e}"))?;
        conn.outbound_tx
            .send(Message::Text(json))
            .await
            .map_err(|_| "원격 에이전트 연결이 종료되었습니다.".to_string())
    }

    pub async fn send_agent_binary(
        &self,
        conn: &Arc<ActiveRemoteConn>,
        frame: Vec<u8>,
    ) -> Result<(), String> {
        conn.outbound_tx
            .send(Message::Binary(frame))
            .await
            .map_err(|_| "원격 에이전트 연결이 종료되었습니다.".to_string())
    }

    async fn send_control_request(
        &self,
        conn: &Arc<ActiveRemoteConn>,
        request_id: String,
        msg: AgentClientMessage,
    ) -> Result<AgentServerMessage, String> {
        let json = serde_json::to_string(&msg)
            .map_err(|e| format!("Failed to serialize control message: {e}"))?;
        let (tx, rx) = oneshot::channel();
        conn.pending.lock().insert(request_id.clone(), tx);

        if conn.outbound_tx.send(Message::Text(json)).await.is_err() {
            conn.pending.lock().remove(&request_id);
            return Err("Remote agent connection closed".to_string());
        }

        match tokio::time::timeout(REMOTE_CONTROL_TIMEOUT, rx).await {
            Ok(Ok(resp)) => Ok(resp),
            Ok(Err(_)) => Err("Remote agent closed before replying".to_string()),
            Err(_) => {
                conn.pending.lock().remove(&request_id);
                Err("Remote agent control request timed out after 10s".to_string())
            }
        }
    }
}

fn emit_hosts_updated(
    app_handle: &Arc<RwLock<Option<AppHandle>>>,
    hosts: &Arc<RwLock<HashMap<String, HostRecord>>>,
    host_order: &Arc<RwLock<Vec<String>>>,
) {
    let maybe_app = app_handle.read().clone();
    let Some(app) = maybe_app else {
        return;
    };
    let snapshot: Vec<HostInfoDto> = {
        let hosts_guard = hosts.read();
        let order_guard = host_order.read();
        order_guard
            .iter()
            .filter_map(|id| hosts_guard.get(id).map(|r| r.info.clone()))
            .collect()
    };
    let _ = app.emit("hosts-updated", snapshot);
}

fn get_host_deploy_lock(
    deploy_locks: &Arc<RwLock<HashMap<String, Arc<tokio::sync::Mutex<()>>>>>,
    host_id: &str,
) -> Arc<tokio::sync::Mutex<()>> {
    if let Some(lock) = deploy_locks.read().get(host_id) {
        return Arc::clone(lock);
    }
    let mut map = deploy_locks.write();
    Arc::clone(
        map.entry(host_id.to_string())
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(()))),
    )
}

fn is_conn_current(
    active_conns: &Arc<RwLock<HashMap<String, Arc<ActiveRemoteConn>>>>,
    host_id: &str,
    conn: &Arc<ActiveRemoteConn>,
) -> bool {
    !conn.cancel.is_cancelled()
        && active_conns
            .read()
            .get(host_id)
            .is_some_and(|c| c.generation == conn.generation)
}

fn remove_conn_if_current(
    active_conns: &Arc<RwLock<HashMap<String, Arc<ActiveRemoteConn>>>>,
    host_id: &str,
    conn: &Arc<ActiveRemoteConn>,
) -> bool {
    let mut conns = active_conns.write();
    if conns
        .get(host_id)
        .is_some_and(|c| c.generation == conn.generation)
    {
        conns.remove(host_id);
        true
    } else {
        false
    }
}

fn update_host_health(
    hosts: &Arc<RwLock<HashMap<String, HostRecord>>>,
    host_order: &Arc<RwLock<Vec<String>>>,
    app_handle: &Arc<RwLock<Option<AppHandle>>>,
    host_id: &str,
    health: HostConnectionHealth,
    message: Option<String>,
) {
    let changed = {
        let mut guard = hosts.write();
        if let Some(rec) = guard.get_mut(host_id) {
            rec.info.health = health;
            rec.info.message = message;
            true
        } else {
            false
        }
    };
    if changed {
        emit_hosts_updated(app_handle, hosts, host_order);
    }
}

#[allow(clippy::too_many_arguments)]
fn update_host_health_if_current(
    active_conns: &Arc<RwLock<HashMap<String, Arc<ActiveRemoteConn>>>>,
    conn: &Arc<ActiveRemoteConn>,
    hosts: &Arc<RwLock<HashMap<String, HostRecord>>>,
    host_order: &Arc<RwLock<Vec<String>>>,
    app_handle: &Arc<RwLock<Option<AppHandle>>>,
    host_id: &str,
    health: HostConnectionHealth,
    message: Option<String>,
) {
    if !is_conn_current(active_conns, host_id, conn) {
        return;
    }
    update_host_health(hosts, host_order, app_handle, host_id, health, message);
}

fn update_host_agent_status(
    hosts: &Arc<RwLock<HashMap<String, HostRecord>>>,
    host_order: &Arc<RwLock<Vec<String>>>,
    app_handle: &Arc<RwLock<Option<AppHandle>>>,
    host_id: &str,
    agent_status: RemoteAgentStatus,
    remote_agent_version: Option<String>,
    expected_agent_version: Option<String>,
    health_and_message: Option<(HostConnectionHealth, Option<String>)>,
) {
    let changed = {
        let mut guard = hosts.write();
        if let Some(rec) = guard.get_mut(host_id) {
            rec.info.agent_status = agent_status;
            rec.info.remote_agent_version = remote_agent_version;
            rec.info.expected_agent_version = expected_agent_version;
            if let Some((health, message)) = health_and_message {
                rec.info.health = health;
                rec.info.message = message;
            }
            true
        } else {
            false
        }
    };
    if changed {
        emit_hosts_updated(app_handle, hosts, host_order);
    }
}

#[allow(clippy::too_many_arguments)]
fn update_host_agent_status_if_current(
    active_conns: &Arc<RwLock<HashMap<String, Arc<ActiveRemoteConn>>>>,
    conn: &Arc<ActiveRemoteConn>,
    hosts: &Arc<RwLock<HashMap<String, HostRecord>>>,
    host_order: &Arc<RwLock<Vec<String>>>,
    app_handle: &Arc<RwLock<Option<AppHandle>>>,
    host_id: &str,
    agent_status: RemoteAgentStatus,
    remote_agent_version: Option<String>,
    expected_agent_version: Option<String>,
    health_and_message: Option<(HostConnectionHealth, Option<String>)>,
) {
    if !is_conn_current(active_conns, host_id, conn) {
        return;
    }
    update_host_agent_status(
        hosts,
        host_order,
        app_handle,
        host_id,
        agent_status,
        remote_agent_version,
        expected_agent_version,
        health_and_message,
    );
}

fn parse_remote_agent_probe(
    output: &str,
    expected_version: &str,
) -> (RemoteAgentStatus, Option<String>) {
    for raw_line in output.lines() {
        let line = raw_line.trim();
        if line == "AGENT_STATUS:NOT_INSTALLED" {
            return (RemoteAgentStatus::NotInstalled, None);
        }
        if let Some(rest) = line.strip_prefix("AGENT_STATUS:INSTALLED:") {
            let version_opt = rest
                .split_whitespace()
                .last()
                .map(|tok| tok.trim_start_matches('v').trim().to_string())
                .filter(|v| !v.is_empty());
            return match version_opt {
                Some(ver) if ver == expected_version => (RemoteAgentStatus::Ready, Some(ver)),
                other => (RemoteAgentStatus::Outdated, other),
            };
        }
    }
    (RemoteAgentStatus::NotInstalled, None)
}

#[allow(clippy::too_many_arguments)]
async fn run_remote_connection(
    host_id: String,
    record: HostRecord,
    conn: Arc<ActiveRemoteConn>,
    mut outbound_rx: mpsc::Receiver<Message>,
    hosts: Arc<RwLock<HashMap<String, HostRecord>>>,
    host_order: Arc<RwLock<Vec<String>>>,
    active_conns: Arc<RwLock<HashMap<String, Arc<ActiveRemoteConn>>>>,
    deploy_locks: Arc<RwLock<HashMap<String, Arc<tokio::sync::Mutex<()>>>>>,
    channel_slot: Arc<RwLock<Option<Channel<PacketTickBatch>>>>,
    app_handle: Arc<RwLock<Option<AppHandle>>>,
    monitoring_paused: Arc<AtomicBool>,
    batch_observer: Arc<RwLock<Option<BatchObserver>>>,
    skip_agent_probe: bool,
) {
    let is_linux_ssh = record.info.transport == HostTransportMode::SshTunnel
        && record.info.os == HostOs::Linux
        && !record.is_demo;
    let mut attempted_401_overwrite = false;
    let mut attempted_sudo_setcap = skip_agent_probe;
    let mut skip_probe_this_iter = skip_agent_probe;

    let (ws_stream, initial_msg) = loop {
        if !is_conn_current(&active_conns, &host_id, &conn) {
            cleanup_ssh_child(&conn).await;
            return;
        }

        let ws_url = match record.info.transport {
            HostTransportMode::Direct => match record.info.endpoint.as_deref() {
                Some(ep) => match normalize_ws_endpoint(ep) {
                    Ok(url) => url,
                    Err(e) => {
                        update_host_health_if_current(&active_conns, &conn, &hosts, &host_order, &app_handle, &host_id, HostConnectionHealth::Error, Some(e));
                        remove_conn_if_current(&active_conns, &host_id, &conn);
                        return;
                    }
                },
                None => {
                    update_host_health_if_current(
                        &active_conns,
                        &conn,
                        &hosts,
                        &host_order,
                        &app_handle,
                        &host_id,
                        HostConnectionHealth::Error,
                        Some("Missing endpoint".to_string()),
                    );
                    remove_conn_if_current(&active_conns, &host_id, &conn);
                    return;
                }
            },
            HostTransportMode::SshTunnel => {
                let Some(ssh_cfg) = record.info.ssh_config.clone() else {
                    update_host_health_if_current(
                        &active_conns,
                        &conn,
                        &hosts,
                        &host_order,
                        &app_handle,
                        &host_id,
                        HostConnectionHealth::Error,
                        Some("Missing SSH config".to_string()),
                    );
                    remove_conn_if_current(&active_conns, &host_id, &conn);
                    return;
                };

                let mut reused_session: Option<russh::client::Handle<PrismSshHandler>> = None;

                if is_linux_ssh && !skip_probe_this_iter {
                    update_host_health_if_current(
                        &active_conns,
                        &conn,
                        &hosts,
                        &host_order,
                        &app_handle,
                        &host_id,
                        HostConnectionHealth::Connecting,
                        Some("원격 에이전트 설치/버전 확인 중...".to_string()),
                    );
                    let probe_out = match ssh_cfg.auth_mode {
                        SshAuthMode::Key => ssh_key_exec(&ssh_cfg, REMOTE_AGENT_PROBE_CMD)
                            .await
                            .map_err(|msg| {
                                let lower = msg.to_ascii_lowercase();
                                let health = if lower.contains("permission denied")
                                    || lower.contains("authentication failed")
                                {
                                    HostConnectionHealth::AuthFailed
                                } else {
                                    HostConnectionHealth::Error
                                };
                                (health, msg)
                            }),
                        SshAuthMode::Password => {
                            let Some(password) = record.ssh_password.as_deref() else {
                                update_host_health_if_current(
                                    &active_conns,
                                    &conn,
                                    &hosts,
                                    &host_order,
                                    &app_handle,
                                    &host_id,
                                    HostConnectionHealth::AuthFailed,
                                    Some("SSH 비밀번호가 필요합니다.".to_string()),
                                );
                                remove_conn_if_current(&active_conns, &host_id, &conn);
                                return;
                            };
                            match connect_russh_password_session(&ssh_cfg, password).await {
                                Ok(session) => match russh_exec(&session, REMOTE_AGENT_PROBE_CMD).await {
                                    Ok(out) => {
                                        reused_session = Some(session);
                                        Ok(out)
                                    }
                                    Err(msg) => {
                                        let _ = session
                                            .disconnect(russh::Disconnect::ByApplication, "", "en")
                                            .await;
                                        Err((HostConnectionHealth::Error, msg))
                                    }
                                },
                                Err(e) => Err(e),
                            }
                        }
                    };

                    let out = match probe_out {
                        Ok(out) => out,
                        Err((health, msg)) => {
                            update_host_health_if_current(
                                &active_conns,
                                &conn,
                                &hosts,
                                &host_order,
                                &app_handle,
                                &host_id,
                                health,
                                Some(msg),
                            );
                            cleanup_ssh_child(&conn).await;
                            remove_conn_if_current(&active_conns, &host_id, &conn);
                            return;
                        }
                    };

                    if !is_conn_current(&active_conns, &host_id, &conn) {
                        if let Some(session) = reused_session.take() {
                            let _ = session
                                .disconnect(russh::Disconnect::ByApplication, "", "en")
                                .await;
                        }
                        cleanup_ssh_child(&conn).await;
                        return;
                    }

                    let (agent_status, found_ver) =
                        parse_remote_agent_probe(&out, EXPECTED_AGENT_VERSION);
                    match agent_status {
                        RemoteAgentStatus::NotInstalled => {
                            if let Some(session) = reused_session.take() {
                                let _ = session
                                    .disconnect(russh::Disconnect::ByApplication, "", "en")
                                    .await;
                            }
                            update_host_agent_status_if_current(
                                &active_conns,
                                &conn,
                                &hosts,
                                &host_order,
                                &app_handle,
                                &host_id,
                                RemoteAgentStatus::NotInstalled,
                                None,
                                Some(EXPECTED_AGENT_VERSION.to_string()),
                                Some((
                                    HostConnectionHealth::Disconnected,
                                    Some("원격 서버에 prism-agent가 설치되어 있지 않습니다. '에이전트 설치/업데이트'를 먼저 실행하세요.".to_string()),
                                )),
                            );
                            cleanup_ssh_child(&conn).await;
                            remove_conn_if_current(&active_conns, &host_id, &conn);
                            return;
                        }
                        RemoteAgentStatus::Outdated => {
                            if let Some(session) = reused_session.take() {
                                let _ = session
                                    .disconnect(russh::Disconnect::ByApplication, "", "en")
                                    .await;
                            }
                            let found_label = found_ver
                                .as_deref()
                                .map(|v| format!("v{v}"))
                                .unwrap_or_else(|| "알 수 없음".to_string());
                            update_host_agent_status_if_current(
                                &active_conns,
                                &conn,
                                &hosts,
                                &host_order,
                                &app_handle,
                                &host_id,
                                RemoteAgentStatus::Outdated,
                                found_ver,
                                Some(EXPECTED_AGENT_VERSION.to_string()),
                                Some((
                                    HostConnectionHealth::Disconnected,
                                    Some(format!(
                                        "원격 에이전트 업데이트가 필요합니다 (원격: {found_label}, 필요: v{EXPECTED_AGENT_VERSION}). '에이전트 설치/업데이트'를 먼저 실행하세요."
                                    )),
                                )),
                            );
                            cleanup_ssh_child(&conn).await;
                            remove_conn_if_current(&active_conns, &host_id, &conn);
                            return;
                        }
                        RemoteAgentStatus::Ready | RemoteAgentStatus::Unknown => {
                            update_host_agent_status_if_current(
                                &active_conns,
                                &conn,
                                &hosts,
                                &host_order,
                                &app_handle,
                                &host_id,
                                RemoteAgentStatus::Ready,
                                found_ver,
                                Some(EXPECTED_AGENT_VERSION.to_string()),
                                None,
                            );
                        }
                    }
                }

                let tunnel_res = match ssh_cfg.auth_mode {
                    SshAuthMode::Key => start_ssh_tunnel(&ssh_cfg, &conn).await,
                    SshAuthMode::Password => {
                        if let Some(session) = reused_session.take() {
                            start_russh_tunnel_with_session(
                                session,
                                ssh_cfg.remote_agent_port,
                                &conn,
                            )
                            .await
                        } else {
                            let Some(password) = record.ssh_password.as_deref() else {
                                update_host_health_if_current(
                                    &active_conns,
                                    &conn,
                                    &hosts,
                                    &host_order,
                                    &app_handle,
                                    &host_id,
                                    HostConnectionHealth::AuthFailed,
                                    Some("SSH 비밀번호가 필요합니다.".to_string()),
                                );
                                remove_conn_if_current(&active_conns, &host_id, &conn);
                                return;
                            };
                            start_russh_password_tunnel(&ssh_cfg, password, &conn).await
                        }
                    }
                };

                match tunnel_res {
                    Ok(local_port) => format!("ws://127.0.0.1:{local_port}"),
                    Err((health, msg)) => {
                        update_host_health_if_current(
                            &active_conns,
                            &conn,
                            &hosts,
                            &host_order,
                            &app_handle,
                            &host_id,
                            health,
                            Some(msg),
                        );
                        cleanup_ssh_child(&conn).await;
                        remove_conn_if_current(&active_conns, &host_id, &conn);
                        return;
                    }
                }
            }
        };

        if !is_conn_current(&active_conns, &host_id, &conn) {
            cleanup_ssh_child(&conn).await;
            return;
        }

        let mut request = match ws_url.into_client_request() {
            Ok(r) => r,
            Err(e) => {
                update_host_health_if_current(
                    &active_conns,
                    &conn,
                    &hosts,
                    &host_order,
                    &app_handle,
                    &host_id,
                    HostConnectionHealth::Error,
                    Some(format!("Invalid WebSocket URL: {e}")),
                );
                cleanup_ssh_child(&conn).await;
                remove_conn_if_current(&active_conns, &host_id, &conn);
                return;
            }
        };
        if let Ok(auth_val) = HeaderValue::from_str(&format!("Bearer {}", record.token)) {
            request.headers_mut().insert("Authorization", auth_val);
        }

        let mut connect_cancel_rx = conn.cancel.subscribe();
        let ws_connect_res = tokio::select! {
            _ = async {
                while !*connect_cancel_rx.borrow() {
                    if connect_cancel_rx.changed().await.is_err() {
                        break;
                    }
                }
            } => {
                cleanup_ssh_child(&conn).await;
                return;
            }
            res = tokio::time::timeout(Duration::from_secs(15), connect_async(request)) => res,
        };

        let ws_connect_res = match ws_connect_res {
            Ok(inner) => inner,
            Err(_) => {
                update_host_health_if_current(
                    &active_conns,
                    &conn,
                    &hosts,
                    &host_order,
                    &app_handle,
                    &host_id,
                    HostConnectionHealth::Error,
                    Some("WebSocket 연결 시간 초과 (15s)".to_string()),
                );
                cleanup_ssh_child(&conn).await;
                remove_conn_if_current(&active_conns, &host_id, &conn);
                return;
            }
        };

        match ws_connect_res {
            Ok((mut ws, _)) => {
                let can_try_sudo_setcap = !attempted_sudo_setcap
                    && is_linux_ssh
                    && record
                        .info
                        .ssh_config
                        .as_ref()
                        .is_some_and(|cfg| cfg.auth_mode == SshAuthMode::Password)
                    && record.ssh_password.is_some();

                if can_try_sudo_setcap {
                    let mut hs_cancel_rx = conn.cancel.subscribe();
                    let first_frame = tokio::select! {
                        _ = async {
                            while !*hs_cancel_rx.borrow() {
                                if hs_cancel_rx.changed().await.is_err() {
                                    break;
                                }
                            }
                        } => {
                            let _ = ws.close(None).await;
                            cleanup_ssh_child(&conn).await;
                            return;
                        }
                        frame = tokio::time::timeout(Duration::from_secs(5), ws.next()) => frame,
                    };

                    if let Ok(Some(Ok(Message::Text(text)))) = first_frame {
                        if let Ok(msg) = serde_json::from_str::<AgentServerMessage>(&text) {
                            let is_simulated_handshake = matches!(
                                msg,
                                AgentServerMessage::Handshake { simulated: true, .. }
                            );
                            if is_simulated_handshake {
                                attempted_sudo_setcap = true;
                                if let (Some(ssh_cfg), Some(password)) = (
                                    record.info.ssh_config.as_ref(),
                                    record.ssh_password.as_deref(),
                                ) {
                                    let deploy_lock = get_host_deploy_lock(&deploy_locks, &host_id);
                                    let mut lock_cancel_rx = conn.cancel.subscribe();
                                    let deploy_guard = tokio::select! {
                                        _ = async {
                                            while !*lock_cancel_rx.borrow() {
                                                if lock_cancel_rx.changed().await.is_err() {
                                                    break;
                                                }
                                            }
                                        } => {
                                            let _ = ws.close(None).await;
                                            cleanup_ssh_child(&conn).await;
                                            return;
                                        }
                                        guard = deploy_lock.lock() => guard,
                                    };

                                    if !is_conn_current(&active_conns, &host_id, &conn) {
                                        drop(deploy_guard);
                                        let _ = ws.close(None).await;
                                        cleanup_ssh_child(&conn).await;
                                        return;
                                    }

                                    update_host_health_if_current(
                                        &active_conns,
                                        &conn,
                                        &hosts,
                                        &host_order,
                                        &app_handle,
                                        &host_id,
                                        HostConnectionHealth::Connecting,
                                        Some("원격 실캡처 권한(setcap) 자동 적용 중...".to_string()),
                                    );

                                    let elevated = try_elevate_remote_linux_agent_with_password(
                                        ssh_cfg,
                                        password,
                                        &host_id,
                                        &record.info.label,
                                        &record.token,
                                    )
                                    .await;
                                    drop(deploy_guard);

                                    if !is_conn_current(&active_conns, &host_id, &conn) {
                                        let _ = ws.close(None).await;
                                        cleanup_ssh_child(&conn).await;
                                        return;
                                    }

                                    if elevated {
                                        let _ = ws.close(None).await;
                                        cleanup_ssh_child(&conn).await;
                                        update_host_health_if_current(
                                            &active_conns,
                                            &conn,
                                            &hosts,
                                            &host_order,
                                            &app_handle,
                                            &host_id,
                                            HostConnectionHealth::Connecting,
                                            Some("원격 실캡처 권한 적용 완료 — 재연결 중...".to_string()),
                                        );
                                        skip_probe_this_iter = true;
                                        continue;
                                    }
                                }
                            }
                            break (ws, Some(msg));
                        }
                    }
                    break (ws, None);
                }

                break (ws, None);
            }
            Err(WsError::Http(resp)) if resp.status() == StatusCode::UNAUTHORIZED => {
                if !is_conn_current(&active_conns, &host_id, &conn) {
                    cleanup_ssh_child(&conn).await;
                    return;
                }
                let can_overwrite = !attempted_401_overwrite
                    && is_linux_ssh
                    && record.info.ssh_config.as_ref().is_some_and(|cfg| {
                        cfg.auth_mode == SshAuthMode::Key || record.ssh_password.is_some()
                    });
                if can_overwrite {
                    attempted_401_overwrite = true;
                    cleanup_ssh_child(&conn).await;

                    let deploy_lock = get_host_deploy_lock(&deploy_locks, &host_id);
                    let mut lock_cancel_rx = conn.cancel.subscribe();
                    let deploy_guard = tokio::select! {
                        _ = async {
                            while !*lock_cancel_rx.borrow() {
                                if lock_cancel_rx.changed().await.is_err() {
                                    break;
                                }
                            }
                        } => {
                            cleanup_ssh_child(&conn).await;
                            return;
                        }
                        guard = deploy_lock.lock() => guard,
                    };

                    if !is_conn_current(&active_conns, &host_id, &conn) {
                        drop(deploy_guard);
                        cleanup_ssh_child(&conn).await;
                        return;
                    }

                    update_host_health_if_current(
                        &active_conns,
                        &conn,
                        &hosts,
                        &host_order,
                        &app_handle,
                        &host_id,
                        HostConnectionHealth::Connecting,
                        Some("기존 Bearer 토큰 불일치(HTTP 401) 감지 — 원격 에이전트를 새 토큰으로 덮어쓰는 중...".to_string()),
                    );
                    let app_snapshot = app_handle.read().clone();
                    let ssh_cfg = record.info.ssh_config.as_ref().expect("checked above");
                    let deploy_res = perform_remote_linux_agent_deploy(
                        &app_snapshot,
                        ssh_cfg,
                        record.ssh_password.as_deref(),
                        &host_id,
                        &record.info.label,
                        &record.token,
                    )
                    .await;
                    drop(deploy_guard);

                    if !is_conn_current(&active_conns, &host_id, &conn) {
                        cleanup_ssh_child(&conn).await;
                        return;
                    }

                    match deploy_res {
                        Ok(_) => {
                            update_host_agent_status_if_current(
                                &active_conns,
                                &conn,
                                &hosts,
                                &host_order,
                                &app_handle,
                                &host_id,
                                RemoteAgentStatus::Ready,
                                Some(EXPECTED_AGENT_VERSION.to_string()),
                                Some(EXPECTED_AGENT_VERSION.to_string()),
                                Some((
                                    HostConnectionHealth::Connecting,
                                    Some("원격 에이전트 토큰 덮어쓰기 완료 — 재연결 중...".to_string()),
                                )),
                            );
                            skip_probe_this_iter = true;
                            attempted_sudo_setcap = true;
                            continue;
                        }
                        Err(deploy_err) => {
                            update_host_health_if_current(
                                &active_conns,
                                &conn,
                                &hosts,
                                &host_order,
                                &app_handle,
                                &host_id,
                                HostConnectionHealth::AuthFailed,
                                Some(format!(
                                    "Bearer 토큰 불일치(HTTP 401) 후 원격 에이전트 자동 덮어쓰기 실패: {deploy_err}"
                                )),
                            );
                            remove_conn_if_current(&active_conns, &host_id, &conn);
                            return;
                        }
                    }
                } else {
                    update_host_health_if_current(
                        &active_conns,
                        &conn,
                        &hosts,
                        &host_order,
                        &app_handle,
                        &host_id,
                        HostConnectionHealth::AuthFailed,
                        Some("Bearer token authentication failed (HTTP 401)".to_string()),
                    );
                    cleanup_ssh_child(&conn).await;
                    remove_conn_if_current(&active_conns, &host_id, &conn);
                    return;
                }
            }
            Err(err) => {
                let mut msg = format!("WebSocket connect failed: {err}");
                if is_linux_ssh {
                    let lower = msg.to_ascii_lowercase();
                    if lower.contains("10054")
                        || lower.contains("connection reset")
                        || lower.contains("refused")
                    {
                        msg.push_str(" (원격 에이전트가 미실행 상태일 수 있습니다 — '에이전트 설치/업데이트'를 실행하세요)");
                    }
                }
                update_host_health_if_current(
                    &active_conns,
                    &conn,
                    &hosts,
                    &host_order,
                    &app_handle,
                    &host_id,
                    HostConnectionHealth::Error,
                    Some(msg),
                );
                cleanup_ssh_child(&conn).await;
                remove_conn_if_current(&active_conns, &host_id, &conn);
                return;
            }
        }
    };

    let (mut ws_tx, mut ws_rx) = ws_stream.split();
    if let Some(msg) = initial_msg {
        handle_server_message(
            &host_id,
            msg,
            &hosts,
            &host_order,
            &active_conns,
            &conn,
            &channel_slot,
            &app_handle,
            &monitoring_paused,
            &batch_observer,
        );
    }
    let mut cancel_rx = conn.cancel.subscribe();
    let mut ping_interval = tokio::time::interval(Duration::from_secs(15));
    let mut disconnect_reason: Option<(HostConnectionHealth, String)> = None;

    loop {
        tokio::select! {
            _ = cancel_rx.changed() => {
                if *cancel_rx.borrow() {
                    let _ = ws_tx.send(Message::Close(None)).await;
                    break;
                }
            }
            _ = ping_interval.tick() => {
                let ping = AgentClientMessage::Ping { timestamp_ms: now_epoch_ms() };
                if let Ok(json) = serde_json::to_string(&ping) {
                    if ws_tx.send(Message::Text(json)).await.is_err() {
                        disconnect_reason = Some((HostConnectionHealth::Disconnected, "Connection closed".to_string()));
                        break;
                    }
                }
            }
            maybe_out = outbound_rx.recv() => {
                match maybe_out {
                    Some(msg) => {
                        if ws_tx.send(msg).await.is_err() {
                            disconnect_reason = Some((HostConnectionHealth::Disconnected, "Send failed".to_string()));
                            break;
                        }
                    }
                    None => break,
                }
            }
            maybe_in = ws_rx.next() => {
                match maybe_in {
                    Some(Ok(Message::Text(text))) => {
                        if let Ok(msg) = serde_json::from_str::<AgentServerMessage>(&text) {
                            handle_server_message(
                                &host_id,
                                msg,
                                &hosts,
                                &host_order,
                                &active_conns,
                                &conn,
                                &channel_slot,
                                &app_handle,
                                &monitoring_paused,
                                &batch_observer,
                            );
                        }
                    }
                    Some(Ok(Message::Binary(bin))) => {
                        if let Ok((transfer_id, seq, payload)) = decode_file_chunk_frame(&bin) {
                            let tx = conn.transfer_streams.lock().get(transfer_id).cloned();
                            if let Some(stream_tx) = tx {
                                let _ = stream_tx.send(AgentTransferInbound::Chunk {
                                    seq,
                                    data: payload.to_vec(),
                                });
                            }
                        }
                    }
                    Some(Ok(Message::Close(_))) | None => {
                        disconnect_reason = Some((HostConnectionHealth::Disconnected, "Remote agent disconnected".to_string()));
                        break;
                    }
                    Some(Err(err)) => {
                        disconnect_reason = Some((HostConnectionHealth::Error, format!("WebSocket error: {err}")));
                        break;
                    }
                    _ => {}
                }
            }
        }
    }

    conn.pending.lock().clear();
    conn.transfer_streams.lock().clear();
    cleanup_ssh_child(&conn).await;

    let is_still_current = remove_conn_if_current(&active_conns, &host_id, &conn);

    if is_still_current && !conn.cancel.is_cancelled() {
        if let Some((health, msg)) = disconnect_reason {
            update_host_health(&hosts, &host_order, &app_handle, &host_id, health, Some(msg));
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn handle_server_message(
    host_id: &str,
    msg: AgentServerMessage,
    hosts: &Arc<RwLock<HashMap<String, HostRecord>>>,
    host_order: &Arc<RwLock<Vec<String>>>,
    active_conns: &Arc<RwLock<HashMap<String, Arc<ActiveRemoteConn>>>>,
    conn: &Arc<ActiveRemoteConn>,
    channel_slot: &Arc<RwLock<Option<Channel<PacketTickBatch>>>>,
    app_handle: &Arc<RwLock<Option<AppHandle>>>,
    monitoring_paused: &Arc<AtomicBool>,
    batch_observer: &Arc<RwLock<Option<BatchObserver>>>,
) {
    match msg {
        AgentServerMessage::Handshake {
            os,
            host_ips,
            simulated,
            allow_control,
            allow_file_transfer,
            blocked_ips,
            ..
        } => {
            if !is_conn_current(active_conns, host_id, conn) {
                return;
            }
            conn.allow_file_transfer
                .store(allow_file_transfer, Ordering::Release);
            let updated = {
                let mut map = hosts.write();
                if let Some(rec) = map.get_mut(host_id) {
                    rec.info.os = os;
                    rec.info.host_ips = host_ips;
                    rec.info.simulated = simulated;
                    rec.info.allow_control = allow_control;
                    rec.info.health = HostConnectionHealth::Connected;
                    rec.info.message = None;
                    rec.info.topology = Some(build_remote_topology(
                        os,
                        rec.info.transport,
                        rec.info.endpoint.as_deref(),
                        rec.info.ssh_config.as_ref(),
                        &rec.info.host_ips,
                    ));
                    rec.cached_blocked_ips.clear();
                    for mut dto in blocked_ips {
                        dto.host_id = host_id.to_string();
                        if let Ok(ip) = dto.ip.parse::<Ipv4Addr>() {
                            rec.cached_blocked_ips.insert(ip, dto);
                        }
                    }
                    true
                } else {
                    false
                }
            };
            if updated {
                emit_hosts_updated(app_handle, hosts, host_order);
            }
        }
        AgentServerMessage::Tick { mut batch } => {
            if monitoring_paused.load(Ordering::Acquire) {
                return;
            }
            batch.host_id = host_id.to_string();
            let host_label = hosts
                .read()
                .get(host_id)
                .map(|r| r.info.label.clone())
                .unwrap_or_else(|| host_id.to_string());
            let observer = batch_observer.read().clone();
            if let Some(obs) = observer {
                obs(&host_label, &batch);
            }
            let maybe_ch = channel_slot.read().clone();
            if let Some(ch) = maybe_ch {
                let _ = ch.send(batch);
            }
        }
        AgentServerMessage::KillProcessResult { ref request_id, .. }
        | AgentServerMessage::BlockIpResult { ref request_id, .. }
        | AgentServerMessage::UnblockIpResult { ref request_id, .. }
        | AgentServerMessage::ClearBlockedIpsResult { ref request_id, .. }
        | AgentServerMessage::ListDirResult { ref request_id, .. }
        | AgentServerMessage::CreateDirResult { ref request_id, .. }
        | AgentServerMessage::UploadReady { ref request_id, .. }
        | AgentServerMessage::DownloadReady { ref request_id, .. } => {
            if let Some(tx) = conn.pending.lock().remove(request_id) {
                let _ = tx.send(msg);
            }
        }
        AgentServerMessage::TransferAck {
            transfer_id,
            seq,
            received_bytes,
        } => {
            let tx = conn.transfer_streams.lock().get(&transfer_id).cloned();
            if let Some(stream_tx) = tx {
                let _ = stream_tx.send(AgentTransferInbound::Ack {
                    seq,
                    received_bytes,
                });
            }
        }
        AgentServerMessage::TransferDone {
            ref request_id,
            ref transfer_id,
            ok,
            ref remote_path,
            ref sha256,
            total_bytes,
            ref error,
        } => {
            if let Some(rid) = request_id.as_ref() {
                if let Some(tx) = conn.pending.lock().remove(rid) {
                    let _ = tx.send(msg);
                    return;
                }
            }
            let tx = conn.transfer_streams.lock().get(transfer_id).cloned();
            if let Some(stream_tx) = tx {
                let _ = stream_tx.send(AgentTransferInbound::Done {
                    ok,
                    remote_path: remote_path.clone(),
                    sha256: sha256.clone(),
                    total_bytes,
                    error: error.clone(),
                });
            }
        }
        AgentServerMessage::Pong { .. } => {}
    }
}

async fn start_ssh_tunnel(
    cfg: &SshTunnelConfigDto,
    conn: &Arc<ActiveRemoteConn>,
) -> Result<u16, (HostConnectionHealth, String)> {
    let listener = TcpListener::bind("127.0.0.1:0").await.map_err(|e| {
        (
            HostConnectionHealth::Error,
            format!("Failed to allocate local tunnel port: {e}"),
        )
    })?;
    let local_port = listener
        .local_addr()
        .map_err(|e| {
            (
                HostConnectionHealth::Error,
                format!("Failed to read allocated local port: {e}"),
            )
        })?
        .port();
    drop(listener);

    let forward_spec = format!("127.0.0.1:{local_port}:127.0.0.1:{}", cfg.remote_agent_port);
    let port_str = cfg.ssh_port.to_string();
    let target = format!("{}@{}", cfg.ssh_user.trim(), cfg.ssh_host.trim());

    let mut cmd = tokio::process::Command::new("ssh");
    cmd.arg("-N")
        .arg("-L")
        .arg(&forward_spec)
        .arg("-p")
        .arg(&port_str);

    if let Some(id_file) = cfg.identity_file.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        cmd.arg("-i").arg(id_file);
    }

    cmd.args([
        "-o",
        "ExitOnForwardFailure=yes",
        "-o",
        "ServerAliveInterval=15",
        "-o",
        "ServerAliveCountMax=3",
        "-o",
        "BatchMode=yes",
    ])
    .arg(&target)
    .stdin(Stdio::null())
    .stdout(Stdio::null())
    .stderr(Stdio::piped())
    .kill_on_drop(true);

    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let child = cmd.spawn().map_err(|e| {
        (
            HostConnectionHealth::Error,
            format!("Failed to spawn built-in ssh client: {e}"),
        )
    })?;

    if let Some(pid) = child.id() {
        conn.excluded_pids.write().insert(pid);
        *conn.ssh_pid.lock() = Some(pid);
    }

    *conn.ssh_child.lock().await = Some(child);

    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    while tokio::time::Instant::now() < deadline {
        if conn.cancel.is_cancelled() {
            return Err((HostConnectionHealth::Disconnected, "Cancelled".to_string()));
        }

        if tokio::net::TcpStream::connect(("127.0.0.1", local_port))
            .await
            .is_ok()
        {
            return Ok(local_port);
        }

        {
            let mut guard = conn.ssh_child.lock().await;
            if let Some(child) = guard.as_mut() {
                if let Ok(Some(status)) = child.try_wait() {
                    let mut stderr_buf = String::new();
                    if let Some(mut stderr) = child.stderr.take() {
                        use tokio::io::AsyncReadExt;
                        let _ = stderr.read_to_string(&mut stderr_buf).await;
                    }
                    let msg = if stderr_buf.trim().is_empty() {
                        format!("SSH tunnel exited early ({status})")
                    } else {
                        stderr_buf.trim().to_string()
                    };
                    let health = if msg.to_ascii_lowercase().contains("permission denied")
                        || msg.to_ascii_lowercase().contains("authentication failed")
                    {
                        HostConnectionHealth::AuthFailed
                    } else {
                        HostConnectionHealth::Error
                    };
                    return Err((health, msg));
                }
            }
        }

        tokio::time::sleep(Duration::from_millis(100)).await;
    }

    Err((
        HostConnectionHealth::Error,
        "Timed out waiting for SSH tunnel port forwarding".to_string(),
    ))
}

struct PrismSshHandler {
    host: String,
    port: u16,
}

impl russh::client::Handler for PrismSshHandler {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        server_public_key: &russh::keys::PublicKeyOrCertificate,
    ) -> Result<bool, Self::Error> {
        let pubkey = server_public_key.public_key();
        match russh::keys::known_hosts::check_known_hosts(&self.host, self.port, &pubkey) {
            Ok(true) => Ok(true),
            Ok(false) => {
                if let Some(home) =
                    std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME"))
                {
                    let _ = std::fs::create_dir_all(PathBuf::from(home).join(".ssh"));
                }
                let _ = russh::keys::known_hosts::learn_known_hosts(&self.host, self.port, &pubkey);
                Ok(true)
            }
            Err(russh::keys::Error::KeyChanged { .. }) => Ok(false),
            Err(_) => {
                if let Some(home) =
                    std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME"))
                {
                    let _ = std::fs::create_dir_all(PathBuf::from(home).join(".ssh"));
                }
                let _ = russh::keys::known_hosts::learn_known_hosts(&self.host, self.port, &pubkey);
                Ok(true)
            }
        }
    }
}

async fn connect_russh_password_session(
    cfg: &SshTunnelConfigDto,
    password: &str,
) -> Result<russh::client::Handle<PrismSshHandler>, (HostConnectionHealth, String)> {
    let ssh_host = cfg.ssh_host.trim().to_string();
    let ssh_user = cfg.ssh_user.trim().to_string();
    let ssh_port = cfg.ssh_port;

    let mut config = russh::client::Config::default();
    config.keepalive_interval = Some(Duration::from_secs(15));
    config.keepalive_max = 3;

    let handler = PrismSshHandler {
        host: ssh_host.clone(),
        port: ssh_port,
    };

    let mut session = tokio::time::timeout(
        Duration::from_secs(10),
        russh::client::connect(Arc::new(config), (ssh_host.as_str(), ssh_port), handler),
    )
    .await
    .map_err(|_| {
        (
            HostConnectionHealth::Error,
            format!("SSH 연결 시간 초과 ({ssh_host}:{ssh_port})"),
        )
    })?
    .map_err(|e| {
        let lower = e.to_string().to_ascii_lowercase();
        let health = if lower.contains("key") || lower.contains("unknown") {
            HostConnectionHealth::AuthFailed
        } else {
            HostConnectionHealth::Error
        };
        (health, format!("SSH 핸드셰이크 실패: {e}"))
    })?;

    let mut authenticated = match session.authenticate_password(&ssh_user, password).await {
        Ok(res) => res.success(),
        Err(e) => {
            return Err((
                HostConnectionHealth::AuthFailed,
                format!("SSH 비밀번호 인증 오류: {e}"),
            ));
        }
    };

    if !authenticated {
        if let Ok(mut kb_res) = session
            .authenticate_keyboard_interactive_start(&ssh_user, None::<String>)
            .await
        {
            for _ in 0..4 {
                match kb_res {
                    russh::client::KeyboardInteractiveAuthResponse::Success => {
                        authenticated = true;
                        break;
                    }
                    russh::client::KeyboardInteractiveAuthResponse::InfoRequest {
                        prompts, ..
                    } => {
                        let answers = vec![password.to_string(); prompts.len()];
                        match session
                            .authenticate_keyboard_interactive_respond(answers)
                            .await
                        {
                            Ok(next) => kb_res = next,
                            Err(_) => break,
                        }
                    }
                    russh::client::KeyboardInteractiveAuthResponse::Failure { .. } => break,
                }
            }
        }
    }

    if !authenticated {
        let _ = session
            .disconnect(russh::Disconnect::ByApplication, "", "en")
            .await;
        return Err((
            HostConnectionHealth::AuthFailed,
            "SSH 사용자 이름 또는 비밀번호 인증에 실패했습니다.".to_string(),
        ));
    }

    Ok(session)
}

async fn start_russh_password_tunnel(
    cfg: &SshTunnelConfigDto,
    password: &str,
    conn: &Arc<ActiveRemoteConn>,
) -> Result<u16, (HostConnectionHealth, String)> {
    let session = connect_russh_password_session(cfg, password).await?;
    start_russh_tunnel_with_session(session, cfg.remote_agent_port, conn).await
}

async fn start_russh_tunnel_with_session(
    session: russh::client::Handle<PrismSshHandler>,
    remote_port: u16,
    conn: &Arc<ActiveRemoteConn>,
) -> Result<u16, (HostConnectionHealth, String)> {
    let listener = TcpListener::bind("127.0.0.1:0").await.map_err(|e| {
        (
            HostConnectionHealth::Error,
            format!("로컬 터널 포트 바인딩 실패: {e}"),
        )
    })?;
    let local_port = listener
        .local_addr()
        .map_err(|e| {
            (
                HostConnectionHealth::Error,
                format!("로컬 터널 포트 조회 실패: {e}"),
            )
        })?
        .port();

    let session = Arc::new(session);
    let mut cancel_rx = conn.cancel.subscribe();
    let cancel_flag = conn.cancel.clone();

    let task = tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = cancel_rx.changed() => {
                    if *cancel_rx.borrow() {
                        break;
                    }
                }
                accept_res = listener.accept() => {
                    let Ok((mut tcp_stream, peer_addr)) = accept_res else {
                        break;
                    };
                    if cancel_flag.is_cancelled() {
                        break;
                    }
                    let session_c = Arc::clone(&session);
                    tokio::spawn(async move {
                        let Ok(channel) = session_c
                            .channel_open_direct_tcpip(
                                "127.0.0.1",
                                remote_port as u32,
                                "127.0.0.1",
                                peer_addr.port() as u32,
                            )
                            .await
                        else {
                            return;
                        };
                        let mut ssh_stream = channel.into_stream();
                        let _ = tokio::io::copy_bidirectional(&mut tcp_stream, &mut ssh_stream).await;
                    });
                }
            }
        }
        let _ = session
            .disconnect(russh::Disconnect::ByApplication, "", "en")
            .await;
    });

    *conn.ssh_task.lock().await = Some(task);
    Ok(local_port)
}

async fn perform_remote_linux_agent_deploy(
    app_handle: &Option<AppHandle>,
    cfg: &SshTunnelConfigDto,
    password: Option<&str>,
    host_id: &str,
    label: &str,
    token: &str,
) -> Result<(String, bool), String> {
    let remote_tmp = next_remote_deploy_tmp_path();
    match cfg.auth_mode {
        SshAuthMode::Key => {
            let uname = ssh_key_exec(cfg, "uname -m").await?;
            let (arch_raw, bin_name) = select_linux_agent_binary(&uname)?;
            let local_bin = resolve_agent_binary_path(app_handle, bin_name)?;
            scp_key_upload(cfg, &local_bin, &remote_tmp).await?;
            let cmd = build_remote_install_command(
                &remote_tmp,
                host_id,
                label,
                cfg.remote_agent_port,
                token,
                false,
            );
            let out = ssh_key_exec(cfg, &cmd).await?;
            if !out.contains("DEPLOY_OK:") {
                return Err(format!(
                    "원격 에이전트 설치 확인 실패 (출력: '{}')",
                    out.trim()
                ));
            }
            let setcap_applied = out.contains("DEPLOY_OK:SETCAP=1");
            Ok((arch_raw, setcap_applied))
        }
        SshAuthMode::Password => {
            let password = password.ok_or_else(|| "SSH 비밀번호가 필요합니다.".to_string())?;
            let session = connect_russh_password_session(cfg, password)
                .await
                .map_err(|(_, msg)| msg)?;
            let res: Result<(String, bool), String> = async {
                let uname = russh_exec(&session, "uname -m").await?;
                let (arch_raw, bin_name) = select_linux_agent_binary(&uname)?;
                let local_bin = resolve_agent_binary_path(app_handle, bin_name)?;
                russh_upload_file(&session, &local_bin, &remote_tmp).await?;
                let cmd = build_remote_install_command(
                    &remote_tmp,
                    host_id,
                    label,
                    cfg.remote_agent_port,
                    token,
                    true,
                );
                let stdin_pw = format!("{password}\n");
                let out = russh_exec_with_stdin(&session, &cmd, Some(stdin_pw.as_bytes())).await?;
                if !out.contains("DEPLOY_OK:") {
                    return Err(format!(
                        "원격 에이전트 설치 확인 실패 (출력: '{}')",
                        out.trim()
                    ));
                }
                let setcap_applied = out.contains("DEPLOY_OK:SETCAP=1");
                Ok((arch_raw, setcap_applied))
            }
            .await;
            let _ = session
                .disconnect(russh::Disconnect::ByApplication, "", "en")
                .await;
            res
        }
    }
}

async fn try_elevate_remote_linux_agent_with_password(
    cfg: &SshTunnelConfigDto,
    password: &str,
    host_id: &str,
    label: &str,
    token: &str,
) -> bool {
    let Ok(session) = connect_russh_password_session(cfg, password).await else {
        return false;
    };
    let cmd = build_remote_setcap_restart_command(host_id, label, cfg.remote_agent_port, token);
    let stdin_pw = format!("{password}\n");
    let res = russh_exec_with_stdin(&session, &cmd, Some(stdin_pw.as_bytes())).await;
    let _ = session
        .disconnect(russh::Disconnect::ByApplication, "", "en")
        .await;
    matches!(res, Ok(out) if out.contains("ELEVATE_OK:"))
}

async fn cleanup_ssh_child(conn: &Arc<ActiveRemoteConn>) {
    let mut task_guard = conn.ssh_task.lock().await;
    if let Some(handle) = task_guard.take() {
        handle.abort();
    }
    drop(task_guard);

    let mut guard = conn.ssh_child.lock().await;
    if let Some(mut child) = guard.take() {
        let _ = child.kill().await;
        let _ = child.wait().await;
    }
    if let Some(pid) = conn.ssh_pid.lock().take() {
        conn.excluded_pids.write().remove(&pid);
    }
}

fn select_linux_agent_binary(uname_out: &str) -> Result<(String, &'static str), String> {
    let arch = uname_out.trim().to_ascii_lowercase();
    match arch.as_str() {
        "x86_64" | "amd64" => Ok((arch, "prism-agent-linux-x86_64-musl")),
        "aarch64" | "arm64" => Ok((arch, "prism-agent-linux-aarch64-musl")),
        _ => Err(format!(
            "지원하지 않는 원격 Linux 아키텍처입니다: '{}'",
            uname_out.trim()
        )),
    }
}

fn resolve_agent_binary_path(
    app: &Option<AppHandle>,
    binary_name: &str,
) -> Result<PathBuf, String> {
    let mut candidates = Vec::new();
    if let Some(handle) = app {
        if let Ok(res_dir) = handle.path().resource_dir() {
            candidates.push(res_dir.join("agents").join(binary_name));
            candidates.push(res_dir.join(binary_name));
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join("agents").join(binary_name));
        }
    }
    if let Some(repo_root) = PathBuf::from(env!("CARGO_MANIFEST_DIR")).parent() {
        candidates.push(repo_root.join("src-tauri").join("resources").join("agents").join(binary_name));
        candidates.push(repo_root.join("dist").join("agents").join(binary_name));
    }
    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(cwd.join("dist").join("agents").join(binary_name));
    }

    for path in &candidates {
        if path.is_file() {
            return Ok(path.clone());
        }
    }

    Err(format!(
        "로컬에서 '{binary_name}' 바이너리를 찾지 못했습니다. (scripts/build-agents.ps1 실행 필요)"
    ))
}

fn shell_single_quote(raw: &str) -> String {
    format!("'{}'", raw.replace('\'', "'\\''"))
}

fn build_remote_install_command(
    remote_tmp: &str,
    host_id: &str,
    label: &str,
    remote_port: u16,
    token: &str,
    allow_sudo_stdin: bool,
) -> String {
    let q_tmp = shell_single_quote(remote_tmp);
    let q_host_id = shell_single_quote(host_id);
    let q_label = shell_single_quote(label);
    let q_listen = shell_single_quote(&format!("127.0.0.1:{remote_port}"));
    let q_token = shell_single_quote(token);
    let q_log = shell_single_quote(&format!("/tmp/prism-agent-{host_id}.log"));

    let mut lines = vec![
        "set -e".to_string(),
        "PATH=\"$PATH:/usr/sbin:/sbin\"".to_string(),
        format!("trap 'rm -f {q_tmp}' EXIT"),
        "mkdir -p \"$HOME/.local/bin\"".to_string(),
        "STOPPED=0".to_string(),
        "for d in /proc/[0-9]*; do".to_string(),
        "  if [ ! -r \"$d/comm\" ]; then continue; fi".to_string(),
        "  p=\"${d#/proc/}\"".to_string(),
        "  if [ \"$p\" = \"$$\" ]; then continue; fi".to_string(),
        "  c=$(cat \"$d/comm\" 2>/dev/null || true)".to_string(),
        "  if [ \"$c\" != \"prism-agent\" ]; then continue; fi".to_string(),
        format!("  if tr '\\0' ' ' < \"$d/cmdline\" 2>/dev/null | grep -Fq {q_listen}; then"),
        "    kill \"$p\" >/dev/null 2>&1 || true".to_string(),
        "    STOPPED=1".to_string(),
        "  fi".to_string(),
        "done".to_string(),
        "if [ \"$STOPPED\" -eq 1 ]; then".to_string(),
        "  sleep 1".to_string(),
        "fi".to_string(),
        format!("mv -f {q_tmp} \"$HOME/.local/bin/prism-agent\""),
        "chmod +x \"$HOME/.local/bin/prism-agent\"".to_string(),
        "SETCAP_BIN=$(command -v setcap 2>/dev/null || true)".to_string(),
        "SETCAP_BIN=\"${SETCAP_BIN:-setcap}\"".to_string(),
        "SETCAP_OK=0".to_string(),
        "if [ \"$(id -u)\" -eq 0 ]; then".to_string(),
        "  if \"$SETCAP_BIN\" cap_net_raw,cap_net_admin,cap_dac_read_search,cap_sys_ptrace=eip \"$HOME/.local/bin/prism-agent\" >/dev/null 2>&1; then SETCAP_OK=1; fi".to_string(),
        "elif sudo -n \"$SETCAP_BIN\" cap_net_raw,cap_net_admin,cap_dac_read_search,cap_sys_ptrace=eip \"$HOME/.local/bin/prism-agent\" >/dev/null 2>&1; then".to_string(),
        "  SETCAP_OK=1".to_string(),
    ];

    if allow_sudo_stdin {
        lines.push("elif command -v sudo >/dev/null 2>&1; then".to_string());
        lines.push(
            "  if sudo -S -p '' \"$SETCAP_BIN\" cap_net_raw,cap_net_admin,cap_dac_read_search,cap_sys_ptrace=eip \"$HOME/.local/bin/prism-agent\" >/dev/null 2>&1; then SETCAP_OK=1; fi"
                .to_string(),
        );
    }

    lines.extend([
        "fi".to_string(),
        format!("nohup \"$HOME/.local/bin/prism-agent\" --host-id {q_host_id} --label {q_label} --listen {q_listen} --token {q_token} > {q_log} 2>&1 < /dev/null &"),
        "AGENT_PID=$!".to_string(),
        "sleep 1".to_string(),
        "if kill -0 \"$AGENT_PID\" 2>/dev/null; then".to_string(),
        "  echo \"DEPLOY_OK:SETCAP=$SETCAP_OK:PID=$AGENT_PID\"".to_string(),
        "else".to_string(),
        "  echo \"DEPLOY_FAIL:AGENT_EXITED\"".to_string(),
        format!("  tail -n 20 {q_log} 2>/dev/null || true"),
        "  exit 1".to_string(),
        "fi".to_string(),
    ]);

    lines.join("\n")
}

fn build_remote_setcap_restart_command(
    host_id: &str,
    label: &str,
    remote_port: u16,
    token: &str,
) -> String {
    let q_host_id = shell_single_quote(host_id);
    let q_label = shell_single_quote(label);
    let q_listen = shell_single_quote(&format!("127.0.0.1:{remote_port}"));
    let q_token = shell_single_quote(token);
    let q_log = shell_single_quote(&format!("/tmp/prism-agent-{host_id}.log"));

    [
        "set -e".to_string(),
        "PATH=\"$PATH:/usr/sbin:/sbin\"".to_string(),
        "BIN=\"$HOME/.local/bin/prism-agent\"".to_string(),
        "if [ ! -x \"$BIN\" ]; then".to_string(),
        "  if command -v prism-agent >/dev/null 2>&1; then".to_string(),
        "    BIN=\"$(command -v prism-agent)\"".to_string(),
        "  else".to_string(),
        "    echo \"ELEVATE_SKIP:NO_BIN\"".to_string(),
        "    exit 0".to_string(),
        "  fi".to_string(),
        "fi".to_string(),
        "SETCAP_BIN=$(command -v setcap 2>/dev/null || true)".to_string(),
        "SETCAP_BIN=\"${SETCAP_BIN:-setcap}\"".to_string(),
        "SETCAP_OK=0".to_string(),
        "if [ \"$(id -u)\" -eq 0 ]; then".to_string(),
        "  if \"$SETCAP_BIN\" cap_net_raw,cap_net_admin,cap_dac_read_search,cap_sys_ptrace=eip \"$BIN\" >/dev/null 2>&1; then SETCAP_OK=1; fi".to_string(),
        "elif sudo -n \"$SETCAP_BIN\" cap_net_raw,cap_net_admin,cap_dac_read_search,cap_sys_ptrace=eip \"$BIN\" >/dev/null 2>&1; then".to_string(),
        "  SETCAP_OK=1".to_string(),
        "elif command -v sudo >/dev/null 2>&1; then".to_string(),
        "  if sudo -S -p '' \"$SETCAP_BIN\" cap_net_raw,cap_net_admin,cap_dac_read_search,cap_sys_ptrace=eip \"$BIN\" >/dev/null 2>&1; then SETCAP_OK=1; fi".to_string(),
        "fi".to_string(),
        "if [ \"$SETCAP_OK\" -ne 1 ]; then".to_string(),
        "  echo \"ELEVATE_SKIP:NO_SUDO\"".to_string(),
        "  exit 0".to_string(),
        "fi".to_string(),
        "STOPPED=0".to_string(),
        "for d in /proc/[0-9]*; do".to_string(),
        "  if [ ! -r \"$d/comm\" ]; then continue; fi".to_string(),
        "  p=\"${d#/proc/}\"".to_string(),
        "  if [ \"$p\" = \"$$\" ]; then continue; fi".to_string(),
        "  c=$(cat \"$d/comm\" 2>/dev/null || true)".to_string(),
        "  if [ \"$c\" != \"prism-agent\" ]; then continue; fi".to_string(),
        format!("  if tr '\\0' ' ' < \"$d/cmdline\" 2>/dev/null | grep -Fq {q_listen}; then"),
        "    kill \"$p\" >/dev/null 2>&1 || true".to_string(),
        "    STOPPED=1".to_string(),
        "  fi".to_string(),
        "done".to_string(),
        "if [ \"$STOPPED\" -eq 1 ]; then".to_string(),
        "  sleep 1".to_string(),
        "fi".to_string(),
        format!("nohup \"$BIN\" --host-id {q_host_id} --label {q_label} --listen {q_listen} --token {q_token} > {q_log} 2>&1 < /dev/null &"),
        "AGENT_PID=$!".to_string(),
        "sleep 1".to_string(),
        "if kill -0 \"$AGENT_PID\" 2>/dev/null; then".to_string(),
        "  echo \"ELEVATE_OK:PID=$AGENT_PID\"".to_string(),
        "else".to_string(),
        "  echo \"ELEVATE_FAIL:AGENT_EXITED\"".to_string(),
        "  exit 1".to_string(),
        "fi".to_string(),
    ]
    .join("\n")
}

async fn ssh_key_exec(cfg: &SshTunnelConfigDto, remote_cmd: &str) -> Result<String, String> {
    let port_str = cfg.ssh_port.to_string();
    let target = format!("{}@{}", cfg.ssh_user.trim(), cfg.ssh_host.trim());
    let mut cmd = tokio::process::Command::new("ssh");
    cmd.arg("-p").arg(&port_str);
    if let Some(id_file) = cfg.identity_file.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        cmd.arg("-i").arg(id_file);
    }
    cmd.args(["-o", "BatchMode=yes", "-o", "ConnectTimeout=10"])
        .arg(&target)
        .arg(remote_cmd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let out = tokio::time::timeout(Duration::from_secs(20), cmd.output())
        .await
        .map_err(|_| "SSH 명령 실행 시간 초과 (20s)".to_string())?
        .map_err(|e| format!("ssh 실행 실패: {e}"))?;

    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
        let detail = if !stderr.is_empty() { stderr } else { stdout };
        return Err(if detail.is_empty() {
            format!("SSH 명령 실패 ({})", out.status)
        } else {
            format!("SSH 명령 실패: {detail}")
        });
    }
    Ok(String::from_utf8_lossy(&out.stdout).to_string())
}

async fn scp_key_upload(
    cfg: &SshTunnelConfigDto,
    local_path: &std::path::Path,
    remote_path: &str,
) -> Result<(), String> {
    let port_str = cfg.ssh_port.to_string();
    let target = format!("{}@{}:{remote_path}", cfg.ssh_user.trim(), cfg.ssh_host.trim());
    let mut cmd = tokio::process::Command::new("scp");
    cmd.arg("-P").arg(&port_str);
    if let Some(id_file) = cfg.identity_file.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        cmd.arg("-i").arg(id_file);
    }
    cmd.args(["-o", "BatchMode=yes", "-o", "ConnectTimeout=10"])
        .arg(local_path)
        .arg(&target)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let out = tokio::time::timeout(Duration::from_secs(60), cmd.output())
        .await
        .map_err(|_| "SCP 바이너리 업로드 시간 초과 (60s)".to_string())?
        .map_err(|e| format!("scp 실행 실패: {e}"))?;

    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(if stderr.is_empty() {
            format!("SCP 업로드 실패 ({})", out.status)
        } else {
            format!("SCP 업로드 실패: {stderr}")
        });
    }
    Ok(())
}

async fn russh_exec(
    session: &russh::client::Handle<PrismSshHandler>,
    remote_cmd: &str,
) -> Result<String, String> {
    russh_exec_with_stdin(session, remote_cmd, None).await
}

async fn russh_exec_with_stdin(
    session: &russh::client::Handle<PrismSshHandler>,
    remote_cmd: &str,
    stdin_data: Option<&[u8]>,
) -> Result<String, String> {
    let mut channel = session
        .channel_open_session()
        .await
        .map_err(|e| format!("SSH 세션 채널 열기 실패: {e}"))?;
    channel
        .exec(true, remote_cmd)
        .await
        .map_err(|e| format!("원격 명령 실행 실패: {e}"))?;

    if let Some(input) = stdin_data {
        let _ = channel.data(input).await;
        let _ = channel.eof().await;
    }

    let mut stdout = Vec::new();
    let mut stderr = Vec::new();
    let mut exit_code: Option<u32> = None;
    let mut exit_signal: Option<String> = None;

    tokio::time::timeout(Duration::from_secs(30), async {
        while let Some(msg) = channel.wait().await {
            match msg {
                russh::ChannelMsg::Data { data } => stdout.extend_from_slice(&data),
                russh::ChannelMsg::ExtendedData { data, ext } if ext == 1 => {
                    stderr.extend_from_slice(&data)
                }
                russh::ChannelMsg::ExitStatus { exit_status } => exit_code = Some(exit_status),
                russh::ChannelMsg::ExitSignal {
                    signal_name,
                    error_message,
                    ..
                } => {
                    let sig = if error_message.trim().is_empty() {
                        format!("{signal_name:?}")
                    } else {
                        format!("{signal_name:?}: {}", error_message.trim())
                    };
                    exit_signal = Some(sig);
                }
                russh::ChannelMsg::Eof => {}
                _ => {}
            }
        }
    })
    .await
    .map_err(|_| "원격 명령 실행 시간 초과 (30s)".to_string())?;

    let err_str = String::from_utf8_lossy(&stderr).trim().to_string();
    let out_str = String::from_utf8_lossy(&stdout).trim().to_string();
    let detail = if !err_str.is_empty() {
        err_str
    } else {
        out_str
    };

    if let Some(sig) = exit_signal {
        return Err(if detail.is_empty() {
            format!("원격 명령이 시그널({sig})로 종료되었습니다")
        } else {
            format!("원격 명령이 시그널({sig})로 종료되었습니다: {detail}")
        });
    }

    if exit_code.unwrap_or(0) != 0 {
        return Err(if detail.is_empty() {
            format!("원격 명령 실패 (exit {})", exit_code.unwrap_or(1))
        } else {
            format!("원격 명령 실패: {detail}")
        });
    }
    Ok(String::from_utf8_lossy(&stdout).to_string())
}

async fn russh_upload_file(
    session: &russh::client::Handle<PrismSshHandler>,
    local_path: &std::path::Path,
    remote_path: &str,
) -> Result<(), String> {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let bytes = tokio::fs::read(local_path)
        .await
        .map_err(|e| format!("로컬 에이전트 파일 읽기 실패: {e}"))?;
    let channel = session
        .channel_open_session()
        .await
        .map_err(|e| format!("SSH 업로드 채널 열기 실패: {e}"))?;
    let q_remote = shell_single_quote(remote_path);
    channel
        .exec(true, format!("cat > {q_remote} && echo UPLOAD_OK"))
        .await
        .map_err(|e| format!("원격 파일 수신 시작 실패: {e}"))?;

    let mut stream = channel.into_stream();
    tokio::time::timeout(Duration::from_secs(60), stream.write_all(&bytes))
        .await
        .map_err(|_| "원격 파일 전송 시간 초과 (60s)".to_string())?
        .map_err(|e| format!("바이너리 전송 중 오류: {e}"))?;
    stream
        .shutdown()
        .await
        .map_err(|e| format!("전송 종료(EOF) 실패: {e}"))?;

    let mut reply = String::new();
    let _ = tokio::time::timeout(Duration::from_secs(15), stream.read_to_string(&mut reply)).await;
    if !reply.contains("UPLOAD_OK") {
        return Err(format!("원격 파일 저장 확인 실패: {}", reply.trim()));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn select_linux_agent_binary_and_install_cmd_work() {
        assert_eq!(
            select_linux_agent_binary("x86_64\n").unwrap().1,
            "prism-agent-linux-x86_64-musl"
        );
        assert_eq!(
            select_linux_agent_binary("aarch64").unwrap().1,
            "prism-agent-linux-aarch64-musl"
        );
        assert!(select_linux_agent_binary("armv7l").is_err());

        let cmd = build_remote_install_command(
            "/tmp/prism-agent.new.1",
            "prod-1",
            "Prod'Node",
            7749,
            "tok'en",
            false,
        );
        assert!(cmd.contains("'Prod'\\''Node'"));
        assert!(cmd.contains("'tok'\\''en'"));
        assert!(cmd.contains("127.0.0.1:7749"));
        assert!(!cmd.contains("pkill -f"));
        assert!(!cmd.contains("pgrep -f"));
        assert!(!cmd.contains("sudo -S"));
        assert!(cmd.contains("/proc/[0-9]*"));
        assert!(cmd.contains("prism-agent"));
        assert!(cmd.contains("AGENT_PID=$!"));
        assert!(cmd.contains("kill -0 \"$AGENT_PID\""));
        assert!(cmd.contains("DEPLOY_OK:SETCAP=$SETCAP_OK"));

        let pw_cmd = build_remote_install_command(
            "/tmp/prism-agent.new.2",
            "prod-1",
            "Prod'Node",
            7749,
            "tok'en",
            true,
        );
        assert!(pw_cmd.contains("sudo -S -p ''"));
        assert!(pw_cmd.contains("PATH=\"$PATH:/usr/sbin:/sbin\""));
        assert!(pw_cmd.contains("DEPLOY_OK:SETCAP=$SETCAP_OK"));

        let elevate_cmd = build_remote_setcap_restart_command(
            "prod-1",
            "Prod'Node",
            7749,
            "tok'en",
        );
        assert!(elevate_cmd.contains("sudo -S -p ''"));
        assert!(elevate_cmd.contains("ELEVATE_SKIP:NO_SUDO"));
        assert!(elevate_cmd.contains("ELEVATE_OK:PID=$AGENT_PID"));
        assert!(elevate_cmd.contains("'Prod'\\''Node'"));
        assert!(elevate_cmd.contains("127.0.0.1:7749"));
        assert!(!elevate_cmd.contains("pkill -f"));
    }

    #[test]
    fn parse_remote_agent_probe_handles_all_cases() {
        assert_eq!(
            parse_remote_agent_probe("AGENT_STATUS:NOT_INSTALLED\n", "0.1.1"),
            (RemoteAgentStatus::NotInstalled, None)
        );
        assert_eq!(
            parse_remote_agent_probe("AGENT_STATUS:INSTALLED:prism-agent 0.1.1\n", "0.1.1"),
            (RemoteAgentStatus::Ready, Some("0.1.1".to_string()))
        );
        assert_eq!(
            parse_remote_agent_probe(
                "AGENT_STATUS:INSTALLED:prism-agent 0.1.0\n",
                EXPECTED_AGENT_VERSION
            ),
            (RemoteAgentStatus::Outdated, Some("0.1.0".to_string()))
        );
        assert_eq!(
            parse_remote_agent_probe("AGENT_STATUS:INSTALLED:prism-agent 0.0.9\n", "0.1.1"),
            (RemoteAgentStatus::Outdated, Some("0.0.9".to_string()))
        );
        assert_eq!(
            parse_remote_agent_probe("AGENT_STATUS:INSTALLED:\n", "0.1.1"),
            (RemoteAgentStatus::Outdated, None)
        );
    }

    #[test]
    fn galaxy_origin_places_remote_slots_on_r290_ring() {
        let slot0 = compute_galaxy_origin(0);
        let slot1 = compute_galaxy_origin(1);
        let slot2 = compute_galaxy_origin(2);

        for pos in [slot0, slot1, slot2] {
            let r = (pos[0] * pos[0] + pos[2] * pos[2]).sqrt();
            assert!((r - GALAXY_RING_RADIUS).abs() < 0.01, "expected r=290, got {r}");
            assert_eq!(pos[1], 0.0);
        }

        let dist_01 = ((slot0[0] - slot1[0]).powi(2) + (slot0[2] - slot1[2]).powi(2)).sqrt();
        assert!(dist_01 > 200.0, "expected well-separated galaxies, got {dist_01}");
    }

    #[tokio::test]
    async fn register_persist_and_remove_hosts_round_trip() {
        let dir = std::env::temp_dir().join(format!("np-hub-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let json_path = dir.join("hosts.json");

        let slot = Arc::new(RwLock::new(None));
        let hub = HostHub::new(Arc::clone(&slot));
        hub.init_persistence(json_path.clone());

        let initial = hub.list_hosts();
        assert_eq!(initial.len(), 1);
        assert_eq!(initial[0].host_id, LOCAL_HOST_ID);
        assert_eq!(initial[0].galaxy_origin, [0.0, 0.0, 0.0]);

        let h1 = hub
            .register_host(RegisterHostRequestDto {
                label: "Edge Linux".to_string(),
                os: HostOs::Linux,
                transport: HostTransportMode::Direct,
                endpoint: Some("10.0.1.5:7749".to_string()),
                ssh_config: None,
                token: "super-secret".to_string(),
                ssh_password: None,
                auto_connect: true,
            })
            .unwrap();
        assert_eq!(h1.host_id, "edge-linux");
        assert_eq!(h1.endpoint.as_deref(), Some("ws://10.0.1.5:7749"));
        assert!(json_path.exists());

        // Reload into a fresh HostHub
        let hub2 = HostHub::new(Arc::clone(&slot));
        let auto_ids = hub2.init_persistence(json_path.clone());
        assert_eq!(auto_ids, vec!["edge-linux".to_string()]);
        let loaded = hub2.list_hosts();
        assert_eq!(loaded.len(), 2);
        assert_eq!(loaded[1].host_id, "edge-linux");

        hub2.remove_host("edge-linux").await.unwrap();
        assert_eq!(hub2.list_hosts().len(), 1);
        assert!(hub2.remove_host(LOCAL_HOST_ID).await.is_err());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn multi_galaxy_demo_spawns_two_galaxies_with_kill_and_block() {
        let slot = Arc::new(RwLock::new(None));
        let hub = HostHub::new(slot);

        let hosts = hub.set_multi_galaxy_demo(true);
        assert_eq!(hosts.len(), 3);
        assert!(hosts.iter().any(|h| h.host_id == DEMO_LINUX_HOST_ID));
        assert!(hosts.iter().any(|h| h.host_id == DEMO_WIN_HOST_ID));

        let kill_res = hub.kill_remote_process(DEMO_LINUX_HOST_ID, 1120).await;
        assert!(kill_res.success);
        assert!(kill_res.simulated);
        assert_eq!(kill_res.process_name.as_deref(), Some("nginx"));

        let block_res = hub
            .block_remote_ip(
                DEMO_WIN_HOST_ID,
                "140.82.121.4".to_string(),
                None,
                Some(ProtocolKind::Https),
            )
            .await;
        assert!(block_res.success);
        assert!(block_res.blocked);
        assert_eq!(hub.get_remote_blocked_ips(DEMO_WIN_HOST_ID).len(), 1);

        let cleared = hub.clear_remote_blocked_ips(DEMO_WIN_HOST_ID).await;
        assert_eq!(cleared.len(), 1);
        assert!(hub.get_remote_blocked_ips(DEMO_WIN_HOST_ID).is_empty());

        let after_off = hub.set_multi_galaxy_demo(false);
        assert_eq!(after_off.len(), 1);
        assert_eq!(after_off[0].host_id, LOCAL_HOST_ID);
    }

    #[tokio::test]
    async fn direct_websocket_connect_auth_failed_and_control_round_trip() {
        use prism_core::protocol::constant_time_eq;
        use tokio_tungstenite::accept_hdr_async;
        use tokio_tungstenite::tungstenite::handshake::server::{
            ErrorResponse, Request, Response,
        };

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server_task = tokio::spawn(async move {
            for _ in 0..2 {
                let Ok((stream, _)) = listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let ws = accept_hdr_async(stream, |req: &Request, resp: Response| {
                        let ok = req
                            .headers()
                            .get("authorization")
                            .and_then(|v| v.to_str().ok())
                            .and_then(|s| s.strip_prefix("Bearer "))
                            .is_some_and(|tok| constant_time_eq(tok.as_bytes(), b"good-token"));
                        if ok {
                            Ok(resp)
                        } else {
                            let err: ErrorResponse =
                                tokio_tungstenite::tungstenite::http::Response::builder()
                                    .status(StatusCode::UNAUTHORIZED)
                                    .body(Some("Unauthorized".to_string()))
                                    .unwrap();
                            Err(err)
                        }
                    })
                    .await;

                    let Ok(mut ws) = ws else { return };
                    let hs = AgentServerMessage::Handshake {
                        host_id: "remote-1".to_string(),
                        label: "Remote One".to_string(),
                        os: HostOs::Linux,
                        host_ips: vec!["10.99.0.5".to_string()],
                        simulated: true,
                        allow_control: true,
                        allow_file_transfer: true,
                        blocked_ips: vec![],
                    };
                    let _ = ws
                        .send(Message::Text(serde_json::to_string(&hs).unwrap()))
                        .await;

                    while let Some(Ok(Message::Text(txt))) = ws.next().await {
                        if let Ok(cmd) = serde_json::from_str::<AgentClientMessage>(&txt) {
                            let reply = match cmd {
                                AgentClientMessage::KillProcess { request_id, pid } => {
                                    AgentServerMessage::KillProcessResult {
                                        request_id,
                                        result: KillProcessResultDto {
                                            host_id: "remote-1".to_string(),
                                            pid,
                                            process_name: Some("nginx".to_string()),
                                            success: true,
                                            simulated: true,
                                            message: "killed".to_string(),
                                        },
                                    }
                                }
                                AgentClientMessage::BlockIp { request_id, ip, .. } => {
                                    AgentServerMessage::BlockIpResult {
                                        request_id,
                                        result: BlockIpResultDto {
                                            host_id: "remote-1".to_string(),
                                            ip,
                                            hostname: None,
                                            success: true,
                                            simulated: true,
                                            blocked: true,
                                            message: "blocked".to_string(),
                                        },
                                    }
                                }
                                AgentClientMessage::Ping { timestamp_ms } => {
                                    AgentServerMessage::Pong { timestamp_ms }
                                }
                                _ => continue,
                            };
                            let _ = ws
                                .send(Message::Text(serde_json::to_string(&reply).unwrap()))
                                .await;
                        }
                    }
                });
            }
        });

        let slot = Arc::new(RwLock::new(None));
        let hub = HostHub::new(slot);

        // 1. Bad token -> AuthFailed
        let bad = hub
            .register_host(RegisterHostRequestDto {
                label: "Bad Auth".to_string(),
                os: HostOs::Linux,
                transport: HostTransportMode::Direct,
                endpoint: Some(format!("ws://{addr}")),
                ssh_config: None,
                token: "wrong-token".to_string(),
                ssh_password: None,
                auto_connect: false,
            })
            .unwrap();
        let _ = hub.connect_host(&bad.host_id, None).await.unwrap();
        for _ in 0..30 {
            if hub
                .list_hosts()
                .iter()
                .find(|h| h.host_id == bad.host_id)
                .is_some_and(|h| h.health == HostConnectionHealth::AuthFailed)
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        let bad_state = hub
            .list_hosts()
            .into_iter()
            .find(|h| h.host_id == bad.host_id)
            .unwrap();
        assert_eq!(bad_state.health, HostConnectionHealth::AuthFailed);

        // 2. Good token -> Connected + control round-trip
        let good = hub
            .register_host(RegisterHostRequestDto {
                label: "Good Host".to_string(),
                os: HostOs::Linux,
                transport: HostTransportMode::Direct,
                endpoint: Some(format!("ws://{addr}")),
                ssh_config: None,
                token: "good-token".to_string(),
                ssh_password: None,
                auto_connect: false,
            })
            .unwrap();
        let _ = hub.connect_host(&good.host_id, None).await.unwrap();
        for _ in 0..30 {
            if hub
                .list_hosts()
                .iter()
                .find(|h| h.host_id == good.host_id)
                .is_some_and(|h| h.health == HostConnectionHealth::Connected)
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        let good_state = hub
            .list_hosts()
            .into_iter()
            .find(|h| h.host_id == good.host_id)
            .unwrap();
        assert_eq!(good_state.health, HostConnectionHealth::Connected);
        assert_eq!(good_state.host_ips, vec!["10.99.0.5".to_string()]);

        let kill_res = hub.kill_remote_process(&good.host_id, 1234).await;
        assert!(kill_res.success);
        assert_eq!(kill_res.process_name.as_deref(), Some("nginx"));

        let block_res = hub
            .block_remote_ip(&good.host_id, "1.1.1.1".to_string(), None, None)
            .await;
        assert!(block_res.success && block_res.blocked);
        assert_eq!(hub.get_remote_blocked_ips(&good.host_id).len(), 1);

        hub.shutdown().await;
        server_task.abort();
    }

    #[test]
    fn dpapi_round_trip_protects_and_unprotects_ssh_password() {
        assert_eq!(protect_ssh_password(""), None);
        assert_eq!(unprotect_ssh_password(""), None);
        assert_eq!(unprotect_ssh_password("not-valid-hex!!"), None);
        assert_eq!(unprotect_ssh_password("deadbeef"), None);

        #[cfg(windows)]
        {
            for sample in ["ultra-secret-ssh-pass", "P@ssw0rd! #한글🚀"] {
                let encrypted = protect_ssh_password(sample)
                    .expect("Windows DPAPI should encrypt non-empty password");
                assert!(!encrypted.is_empty());
                assert!(
                    encrypted
                        .bytes()
                        .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')),
                    "encrypted DPAPI blob should be lowercase hex"
                );
                assert!(!encrypted.contains(sample));
                let decrypted = unprotect_ssh_password(&encrypted)
                    .expect("Windows DPAPI should decrypt protected password");
                assert_eq!(decrypted, sample);
            }
        }

        #[cfg(not(windows))]
        {
            assert_eq!(protect_ssh_password("ultra-secret-ssh-pass"), None);
        }
    }

    #[tokio::test]
    async fn ssh_password_mode_caches_in_memory_and_never_persists_to_disk() {
        let dir = std::env::temp_dir().join(format!("np-hub-pw-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let json_path = dir.join("hosts.json");

        let slot = Arc::new(RwLock::new(None));
        let hub = HostHub::new(Arc::clone(&slot));
        hub.init_persistence(json_path.clone());

        // Missing password rejected on registration
        let err = hub.register_host(RegisterHostRequestDto {
            label: "Missing PW".to_string(),
            os: HostOs::Linux,
            transport: HostTransportMode::SshTunnel,
            endpoint: None,
            ssh_config: Some(SshTunnelConfigDto {
                ssh_host: "10.0.1.80".to_string(),
                ssh_port: 22,
                ssh_user: "ubuntu".to_string(),
                auth_mode: SshAuthMode::Password,
                identity_file: None,
                remote_agent_port: 7749,
            }),
            token: "agent-token".to_string(),
            ssh_password: Some(String::new()),
            auto_connect: false,
        });
        assert!(err.is_err());

        // Valid password registration never writes plaintext to disk
        let reg = hub
            .register_host(RegisterHostRequestDto {
                label: "PW Linux".to_string(),
                os: HostOs::Linux,
                transport: HostTransportMode::SshTunnel,
                endpoint: None,
                ssh_config: Some(SshTunnelConfigDto {
                    ssh_host: "10.0.1.80".to_string(),
                    ssh_port: 22,
                    ssh_user: "ubuntu".to_string(),
                    auth_mode: SshAuthMode::Password,
                    identity_file: None,
                    remote_agent_port: 7749,
                }),
                token: "agent-token".to_string(),
                ssh_password: Some("ultra-secret-ssh-pass".to_string()),
                auto_connect: true,
            })
            .unwrap();
        assert!(reg.ssh_password_cached);

        let persisted = std::fs::read_to_string(&json_path).unwrap();
        assert!(
            !persisted.contains("ultra-secret-ssh-pass"),
            "Raw plaintext SSH password must never be written to hosts.json"
        );

        #[cfg(windows)]
        {
            assert!(
                persisted.contains("sshPasswordDpapi"),
                "Windows should persist DPAPI-encrypted sshPasswordDpapi field"
            );

            // Reload in fresh HostHub -> password restored via DPAPI, auto_connect enabled
            let hub2 = HostHub::new(Arc::clone(&slot));
            let auto_ids = hub2.init_persistence(json_path.clone());
            assert_eq!(auto_ids, vec![reg.host_id.clone()]);
            let reloaded = hub2
                .list_hosts()
                .into_iter()
                .find(|h| h.host_id == reg.host_id)
                .unwrap();
            assert!(reloaded.ssh_password_cached);
            assert_eq!(reloaded.message, None);
            assert_eq!(
                hub2.hosts.read().get(&reg.host_id).unwrap().ssh_password.as_deref(),
                Some("ultra-secret-ssh-pass")
            );

            // Corrupted DPAPI payload falls back safely without panicking and disables auto_connect
            let mut parsed: Vec<PersistedHostRecord> = serde_json::from_str(&persisted).unwrap();
            parsed[0].ssh_password_dpapi = Some("deadbeef".to_string());
            std::fs::write(&json_path, serde_json::to_string_pretty(&parsed).unwrap()).unwrap();

            let hub3 = HostHub::new(Arc::clone(&slot));
            let auto_ids_corrupt = hub3.init_persistence(json_path.clone());
            assert!(auto_ids_corrupt.is_empty());
            let reloaded_corrupt = hub3
                .list_hosts()
                .into_iter()
                .find(|h| h.host_id == reg.host_id)
                .unwrap();
            assert!(!reloaded_corrupt.ssh_password_cached);
            assert_eq!(
                reloaded_corrupt.message.as_deref(),
                Some("세션 재시작됨 · SSH 비밀번호 입력 후 연결하세요.")
            );
            assert!(hub3.connect_host(&reg.host_id, None).await.is_err());
        }

        #[cfg(not(windows))]
        {
            assert!(!persisted.contains("sshPasswordDpapi"));
            let hub2 = HostHub::new(Arc::clone(&slot));
            let auto_ids = hub2.init_persistence(json_path.clone());
            assert!(auto_ids.is_empty());
            let reloaded = hub2
                .list_hosts()
                .into_iter()
                .find(|h| h.host_id == reg.host_id)
                .unwrap();
            assert!(!reloaded.ssh_password_cached);
            assert!(hub2.connect_host(&reg.host_id, None).await.is_err());
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn update_host_preserves_slot_secrets_and_persists() {
        let dir = std::env::temp_dir().join(format!("np-hub-update-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let json_path = dir.join("hosts.json");

        let slot = Arc::new(RwLock::new(None));
        let hub = HostHub::new(Arc::clone(&slot));
        hub.init_persistence(json_path.clone());

        let reg = hub
            .register_host(RegisterHostRequestDto {
                label: "Edge Node".to_string(),
                os: HostOs::Linux,
                transport: HostTransportMode::Direct,
                endpoint: Some("10.0.1.5:7749".to_string()),
                ssh_config: None,
                token: "initial-token".to_string(),
                ssh_password: None,
                auto_connect: false,
            })
            .unwrap();
        let original_id = reg.host_id.clone();
        let original_origin = reg.galaxy_origin;
        assert!(!reg.auto_connect);

        // 1. Label-only edit with token: None keeps host_id, galaxy_origin, and token
        let (renamed, should_connect) = hub
            .update_host(UpdateHostRequestDto {
                host_id: original_id.clone(),
                label: "Edge Node Renamed".to_string(),
                os: HostOs::Linux,
                transport: HostTransportMode::Direct,
                endpoint: Some("ws://10.0.1.5:7749".to_string()),
                ssh_config: None,
                token: None,
                ssh_password: None,
                auto_connect: false,
            })
            .await
            .unwrap();
        assert_eq!(renamed.host_id, original_id);
        assert_eq!(renamed.galaxy_origin, original_origin);
        assert_eq!(renamed.label, "Edge Node Renamed");
        assert!(!should_connect);
        assert_eq!(hub.hosts.read().get(&original_id).unwrap().token, "initial-token");

        // 2. Transport/connection edit: Direct -> SshTunnel (Password) with new token & password
        let (switched, should_connect_pw) = hub
            .update_host(UpdateHostRequestDto {
                host_id: original_id.clone(),
                label: "Edge SSH".to_string(),
                os: HostOs::Linux,
                transport: HostTransportMode::SshTunnel,
                endpoint: None,
                ssh_config: Some(SshTunnelConfigDto {
                    ssh_host: " 10.0.1.55 ".to_string(),
                    ssh_port: 2222,
                    ssh_user: " ops ".to_string(),
                    auth_mode: SshAuthMode::Password,
                    identity_file: Some("~/.ssh/unused".to_string()),
                    remote_agent_port: 7750,
                }),
                token: Some("rotated-token".to_string()),
                ssh_password: Some("ssh-secret-pw".to_string()),
                auto_connect: true,
            })
            .await
            .unwrap();
        assert_eq!(switched.host_id, original_id);
        assert_eq!(switched.galaxy_origin, original_origin);
        assert_eq!(switched.transport, HostTransportMode::SshTunnel);
        assert!(switched.ssh_password_cached);
        assert!(switched.auto_connect);
        assert!(should_connect_pw);
        assert_eq!(
            switched.expected_agent_version.as_deref(),
            Some(EXPECTED_AGENT_VERSION)
        );
        let cfg = switched.ssh_config.as_ref().unwrap();
        assert_eq!(cfg.ssh_host, "10.0.1.55");
        assert_eq!(cfg.ssh_user, "ops");
        assert_eq!(cfg.identity_file, None);

        let persisted = std::fs::read_to_string(&json_path).unwrap();
        assert!(!persisted.contains("ssh-secret-pw"));
        assert!(persisted.contains("rotated-token"));

        // 3. Edit SSH port while leaving token & ssh_password None preserves cached password & token
        let (port_edited, _) = hub
            .update_host(UpdateHostRequestDto {
                host_id: original_id.clone(),
                label: "Edge SSH".to_string(),
                os: HostOs::Linux,
                transport: HostTransportMode::SshTunnel,
                endpoint: None,
                ssh_config: Some(SshTunnelConfigDto {
                    ssh_host: "10.0.1.55".to_string(),
                    ssh_port: 2223,
                    ssh_user: "ops".to_string(),
                    auth_mode: SshAuthMode::Password,
                    identity_file: None,
                    remote_agent_port: 7750,
                }),
                token: None,
                ssh_password: None,
                auto_connect: false,
            })
            .await
            .unwrap();
        assert!(port_edited.ssh_password_cached);
        assert_eq!(
            hub.hosts.read().get(&original_id).unwrap().token,
            "rotated-token"
        );
        assert_eq!(
            hub.hosts.read().get(&original_id).unwrap().ssh_password.as_deref(),
            Some("ssh-secret-pw")
        );

        // 4. Switching to Key auth clears cached ssh_password
        let (key_switched, _) = hub
            .update_host(UpdateHostRequestDto {
                host_id: original_id.clone(),
                label: "Edge SSH Key".to_string(),
                os: HostOs::Linux,
                transport: HostTransportMode::SshTunnel,
                endpoint: None,
                ssh_config: Some(SshTunnelConfigDto {
                    ssh_host: "10.0.1.55".to_string(),
                    ssh_port: 2223,
                    ssh_user: "ops".to_string(),
                    auth_mode: SshAuthMode::Key,
                    identity_file: Some("~/.ssh/id_ed25519".to_string()),
                    remote_agent_port: 7750,
                }),
                token: None,
                ssh_password: None,
                auto_connect: true,
            })
            .await
            .unwrap();
        assert!(!key_switched.ssh_password_cached);
        assert!(hub.hosts.read().get(&original_id).unwrap().ssh_password.is_none());
        let persisted_after_key = std::fs::read_to_string(&json_path).unwrap();
        assert!(!persisted_after_key.contains("sshPasswordDpapi"));

        // 5. Reload into fresh HostHub verifies persistence
        let hub2 = HostHub::new(Arc::clone(&slot));
        let auto_ids = hub2.init_persistence(json_path.clone());
        assert_eq!(auto_ids, vec![original_id.clone()]);
        let reloaded = hub2
            .list_hosts()
            .into_iter()
            .find(|h| h.host_id == original_id)
            .unwrap();
        assert_eq!(reloaded.label, "Edge SSH Key");
        assert!(reloaded.auto_connect);
        assert_eq!(reloaded.ssh_config.unwrap().ssh_port, 2223);
        assert_eq!(hub2.hosts.read().get(&original_id).unwrap().token, "rotated-token");

        // 6. Reject local and demo hosts
        assert!(hub
            .update_host(UpdateHostRequestDto {
                host_id: LOCAL_HOST_ID.to_string(),
                label: "Local".to_string(),
                os: HostOs::Windows,
                transport: HostTransportMode::Direct,
                endpoint: Some("ws://127.0.0.1:7749".to_string()),
                ssh_config: None,
                token: None,
                ssh_password: None,
                auto_connect: false,
            })
            .await
            .is_err());

        hub.set_multi_galaxy_demo(true);
        assert!(hub
            .update_host(UpdateHostRequestDto {
                host_id: DEMO_LINUX_HOST_ID.to_string(),
                label: "Demo".to_string(),
                os: HostOs::Linux,
                transport: HostTransportMode::Direct,
                endpoint: Some("ws://10.0.0.1:7749".to_string()),
                ssh_config: None,
                token: None,
                ssh_password: None,
                auto_connect: false,
            })
            .await
            .is_err());
        hub.shutdown().await;

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn next_remote_deploy_tmp_path_is_unique() {
        let p1 = next_remote_deploy_tmp_path();
        let p2 = next_remote_deploy_tmp_path();
        assert!(p1.starts_with("/tmp/prism-agent.new."));
        assert!(p2.starts_with("/tmp/prism-agent.new."));
        assert_ne!(p1, p2);
    }

    #[tokio::test]
    async fn cancelled_connection_cannot_overwrite_host_health() {
        let slot = Arc::new(RwLock::new(None));
        let hub = HostHub::new(slot);

        let reg = hub
            .register_host(RegisterHostRequestDto {
                label: "Race Node".to_string(),
                os: HostOs::Linux,
                transport: HostTransportMode::Direct,
                endpoint: Some("ws://10.0.1.99:7749".to_string()),
                ssh_config: None,
                token: "tok".to_string(),
                ssh_password: None,
                auto_connect: false,
            })
            .unwrap();

        let (tx1, _rx1) = mpsc::channel(4);
        let stale_conn = Arc::new(ActiveRemoteConn {
            generation: 1,
            cancel: CancelSignal::new(),
            outbound_tx: tx1,
            pending: Arc::new(Mutex::new(HashMap::new())),
            allow_file_transfer: AtomicBool::new(false),
            transfer_streams: Arc::new(Mutex::new(HashMap::new())),
            ssh_child: Arc::new(tokio::sync::Mutex::new(None)),
            ssh_task: Arc::new(tokio::sync::Mutex::new(None)),
            excluded_pids: hub.excluded_pids(),
            ssh_pid: Mutex::new(None),
        });

        let (tx2, _rx2) = mpsc::channel(4);
        let newer_conn = Arc::new(ActiveRemoteConn {
            generation: 2,
            cancel: CancelSignal::new(),
            outbound_tx: tx2,
            pending: Arc::new(Mutex::new(HashMap::new())),
            allow_file_transfer: AtomicBool::new(false),
            transfer_streams: Arc::new(Mutex::new(HashMap::new())),
            ssh_child: Arc::new(tokio::sync::Mutex::new(None)),
            ssh_task: Arc::new(tokio::sync::Mutex::new(None)),
            excluded_pids: hub.excluded_pids(),
            ssh_pid: Mutex::new(None),
        });

        // Case 1: active_conns points to newer_conn, stale_conn tries to overwrite -> ignored
        hub.active_conns
            .write()
            .insert(reg.host_id.clone(), Arc::clone(&newer_conn));
        update_host_health(
            &hub.hosts,
            &hub.host_order,
            &hub.app_handle,
            &reg.host_id,
            HostConnectionHealth::Connected,
            Some("fresh connection".to_string()),
        );
        update_host_health_if_current(
            &hub.active_conns,
            &stale_conn,
            &hub.hosts,
            &hub.host_order,
            &hub.app_handle,
            &reg.host_id,
            HostConnectionHealth::Connecting,
            Some("stale overwrite".to_string()),
        );
        update_host_agent_status_if_current(
            &hub.active_conns,
            &stale_conn,
            &hub.hosts,
            &hub.host_order,
            &hub.app_handle,
            &reg.host_id,
            RemoteAgentStatus::NotInstalled,
            None,
            None,
            Some((
                HostConnectionHealth::Error,
                Some("stale error".to_string()),
            )),
        );

        let after_superseded = hub
            .list_hosts()
            .into_iter()
            .find(|h| h.host_id == reg.host_id)
            .unwrap();
        assert_eq!(after_superseded.health, HostConnectionHealth::Connected);
        assert_eq!(after_superseded.message.as_deref(), Some("fresh connection"));
        assert_eq!(after_superseded.agent_status, RemoteAgentStatus::Unknown);

        // Case 2: newer_conn is cancelled -> its guarded update is also ignored
        newer_conn.cancel.cancel();
        update_host_health_if_current(
            &hub.active_conns,
            &newer_conn,
            &hub.hosts,
            &hub.host_order,
            &hub.app_handle,
            &reg.host_id,
            HostConnectionHealth::Disconnected,
            Some("cancelled update".to_string()),
        );
        let after_cancel = hub
            .list_hosts()
            .into_iter()
            .find(|h| h.host_id == reg.host_id)
            .unwrap();
        assert_eq!(after_cancel.health, HostConnectionHealth::Connected);
        assert_eq!(after_cancel.message.as_deref(), Some("fresh connection"));
    }

    #[test]
    fn host_topology_is_populated_for_local_demo_direct_and_ssh_tunnel_hosts() {
        let slot = Arc::new(RwLock::new(None));
        let hub = HostHub::new(slot);

        let local = hub.list_hosts().into_iter().find(|h| h.host_id == LOCAL_HOST_ID).unwrap();
        let local_topo = local.topology.expect("local host should have topology");
        assert!(local_topo.interface_name.is_some());
        assert!(local_topo.subnet_cidr.is_some());
        assert!(local_topo.subnet_mask.is_some());
        assert!(local_topo.gateway_ip.is_some());
        assert_eq!(local_topo.parent_host_id, None);
        assert_eq!(local_topo.tunnel_via_host, None);

        let direct = hub
            .register_host(RegisterHostRequestDto {
                label: "Direct Edge".to_string(),
                os: HostOs::Linux,
                transport: HostTransportMode::Direct,
                endpoint: Some("ws://10.55.2.9:7749".to_string()),
                ssh_config: None,
                token: "tok".to_string(),
                ssh_password: None,
                auto_connect: false,
            })
            .unwrap();
        let direct_topo = direct.topology.expect("direct host should have topology");
        assert_eq!(direct_topo.interface_name.as_deref(), Some("eth0"));
        assert_eq!(direct_topo.subnet_cidr.as_deref(), Some("10.55.2.0/24"));
        assert_eq!(direct_topo.subnet_mask.as_deref(), Some("255.255.255.0"));
        assert_eq!(direct_topo.gateway_ip.as_deref(), Some("10.55.2.1"));
        assert_eq!(direct_topo.parent_host_id, None);
        assert_eq!(direct_topo.tunnel_via_host, None);

        let ssh = hub
            .register_host(RegisterHostRequestDto {
                label: "SSH Core".to_string(),
                os: HostOs::Linux,
                transport: HostTransportMode::SshTunnel,
                endpoint: None,
                ssh_config: Some(SshTunnelConfigDto {
                    ssh_host: "10.66.7.14".to_string(),
                    ssh_port: 2222,
                    ssh_user: "ubuntu".to_string(),
                    auth_mode: SshAuthMode::Key,
                    identity_file: None,
                    remote_agent_port: 7749,
                }),
                token: "tok".to_string(),
                ssh_password: None,
                auto_connect: false,
            })
            .unwrap();
        let ssh_topo = ssh.topology.expect("ssh-tunnel host should have topology");
        assert_eq!(ssh_topo.parent_host_id.as_deref(), Some(LOCAL_HOST_ID));
        assert_eq!(ssh_topo.tunnel_via_host.as_deref(), Some("10.66.7.14:2222"));
        assert_eq!(ssh_topo.subnet_cidr.as_deref(), Some("10.66.7.0/24"));
    }

    #[tokio::test]
    async fn demo_hosts_populate_topology_and_feed_batch_observer_when_unpaused() {
        use std::sync::atomic::AtomicUsize;

        let slot = Arc::new(RwLock::new(None));
        let hub = HostHub::new(slot);
        let observed = Arc::new(AtomicUsize::new(0));
        let observed_c = Arc::clone(&observed);
        hub.set_batch_observer(Arc::new(move |_label, batch| {
            assert!(
                batch.host_id == DEMO_LINUX_HOST_ID || batch.host_id == DEMO_WIN_HOST_ID,
                "unexpected host_id {}",
                batch.host_id
            );
            observed_c.fetch_add(1, Ordering::Relaxed);
        }));

        let hosts = hub.set_multi_galaxy_demo(true);
        let demo_linux = hosts.iter().find(|h| h.host_id == DEMO_LINUX_HOST_ID).unwrap();
        let topo = demo_linux.topology.as_ref().expect("demo host topology");
        assert_eq!(topo.subnet_cidr.as_deref(), Some("10.42.0.0/24"));
        assert_eq!(topo.gateway_ip.as_deref(), Some("10.42.0.1"));

        for _ in 0..20 {
            if observed.load(Ordering::Relaxed) > 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        assert!(observed.load(Ordering::Relaxed) > 0, "expected demo batches to feed observer");

        hub.set_monitoring_paused(true);
        let paused_count = observed.load(Ordering::Relaxed);
        tokio::time::sleep(Duration::from_millis(80)).await;
        let after_pause = observed.load(Ordering::Relaxed);
        assert!(
            after_pause <= paused_count + 1,
            "expected observer to stop advancing when paused ({paused_count} -> {after_pause})"
        );

        hub.set_multi_galaxy_demo(false);
    }
}
