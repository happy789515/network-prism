use clap::{Parser, ValueEnum};
use futures_util::{SinkExt, StreamExt};
use parking_lot::{Mutex, RwLock};
use prism_core::aggregator::spawn_aggregator_loop_with_sink;
#[cfg(target_os = "linux")]
use prism_core::capture::linux_raw::LinuxRawSocketSource;
use prism_core::capture::mock::{
    lookup_mock_hostname, lookup_mock_process_name, MockTrafficSource,
};
#[cfg(windows)]
use prism_core::capture::raw_socket::RawSocketSource;
use prism_core::capture::raw_socket::{detect_local_ipv4s, is_process_elevated};
use prism_core::capture::{CancelSignal, CaptureStartError, PacketSource};
use prism_core::control::{is_protected_pid, kill_os_process};
use prism_core::firewall::{
    add_os_firewall_block, cleanup_stale_os_firewall_rules, new_blocked_ip_map,
    remove_os_firewall_block, validate_blockable_ip, BlockedIpEntry, BlockedIpMap,
};
use prism_core::mapper::{HostResolver, ProcessMapper};
use prism_core::models::{
    now_epoch_ms, BlockIpResultDto, FileConflictPolicy, HostOs, KillProcessResultDto,
    PacketDirection, PacketTickBatch, ProtocolKind, RawPacketMeta, RemoteDirListingDto,
    RemoteFileEntryDto, SimulationPreset, TransferTransport,
};
use prism_core::protocol::{
    constant_time_eq, decode_file_chunk_frame, encode_file_chunk_frame, AgentClientMessage,
    AgentServerMessage,
};
use prism_core::transfer::{
    compute_fs_parent_path, display_clean_path, encode_hex_lower, finalize_part_file,
    metadata_to_entry_dto, part_temp_path, resolve_conflict_fs_path, resolve_sandboxed_path,
    sort_remote_entries, validate_single_entry_name, DEFAULT_TRANSFER_CHUNK_SIZE,
    MAX_IN_FLIGHT_CHUNKS, MAX_TRANSFER_CHUNK_SIZE,
};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::path::PathBuf;
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{broadcast, mpsc, Notify};
use tokio_tungstenite::accept_hdr_async;
use tokio_tungstenite::tungstenite::handshake::server::{ErrorResponse, Request, Response};
use tokio_tungstenite::tungstenite::http::{header, StatusCode};
use tokio_tungstenite::tungstenite::Message;

#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum)]
enum CliCaptureMode {
    Live,
    Simulation,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum)]
enum CliPreset {
    IdleOrbit,
    DailyBrowsing,
    WarpDownload,
    RadarSweep,
    SupernovaStress,
    AnomalyBurst,
}

impl From<CliPreset> for SimulationPreset {
    fn from(value: CliPreset) -> Self {
        match value {
            CliPreset::IdleOrbit => SimulationPreset::IdleOrbit,
            CliPreset::DailyBrowsing => SimulationPreset::DailyBrowsing,
            CliPreset::WarpDownload => SimulationPreset::WarpDownload,
            CliPreset::RadarSweep => SimulationPreset::RadarSweep,
            CliPreset::SupernovaStress => SimulationPreset::SupernovaStress,
            CliPreset::AnomalyBurst => SimulationPreset::AnomalyBurst,
        }
    }
}

#[derive(Debug, Parser)]
#[command(
    name = "prism-agent",
    version,
    about = "Network Prism remote host telemetry & control agent (no Docker required)"
)]
struct Cli {
    /// Unique host identifier reported in handshake and tick batches
    #[arg(long)]
    host_id: Option<String>,

    /// Human-readable galaxy label (defaults to host-id)
    #[arg(long)]
    label: Option<String>,

    /// WebSocket listen address
    #[arg(long, default_value = "127.0.0.1:7749")]
    listen: String,

    /// Bearer authentication token (prefer --token-env in production)
    #[arg(long)]
    token: Option<String>,

    /// Environment variable name holding the Bearer authentication token
    #[arg(long, default_value = "PRISM_AGENT_TOKEN")]
    token_env: String,

    /// Packet capture mode (falls back to simulation if live privileges are unavailable)
    #[arg(long, value_enum, default_value_t = CliCaptureMode::Live)]
    mode: CliCaptureMode,

    /// Simulation preset when running in simulation or fallback mode
    #[arg(long, value_enum, default_value_t = CliPreset::DailyBrowsing)]
    preset: CliPreset,

    /// Disable remote process kill and IP block control commands (read-only telemetry)
    #[arg(long, default_value_t = false)]
    disable_control: bool,

    /// Disable remote file listing, upload, and download commands
    #[arg(long, default_value_t = false)]
    disable_file_transfer: bool,

    /// Restrict remote file transfer operations strictly inside this root directory
    #[arg(long)]
    file_root: Option<PathBuf>,
}

fn default_host_id() -> String {
    std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .ok()
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "remote-host".to_string())
}

fn resolve_token(cli: &Cli) -> Result<String, String> {
    if let Some(tok) = cli.token.as_ref().map(|s| s.trim().to_string()) {
        if !tok.is_empty() {
            return Ok(tok);
        }
    }
    if let Ok(tok) = std::env::var(&cli.token_env) {
        let trimmed = tok.trim().to_string();
        if !trimmed.is_empty() {
            return Ok(trimmed);
        }
    }
    Err(format!(
        "Authentication token is required. Pass --token <SECRET> or set env var {}",
        cli.token_env
    ))
}

fn detect_os() -> HostOs {
    #[cfg(windows)]
    {
        HostOs::Windows
    }
    #[cfg(not(windows))]
    {
        HostOs::Linux
    }
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(h), Some(l)) = (
                (bytes[i + 1] as char).to_digit(16),
                (bytes[i + 2] as char).to_digit(16),
            ) {
                out.push(((h << 4) | l) as u8);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

pub fn extract_request_token(req: &Request) -> Option<String> {
    if let Some(auth_val) = req.headers().get(header::AUTHORIZATION) {
        if let Ok(auth_str) = auth_val.to_str() {
            let trimmed = auth_str.trim();
            if trimmed.len() >= 7 && trimmed[..7].eq_ignore_ascii_case("bearer ") {
                let tok = trimmed[7..].trim();
                if !tok.is_empty() {
                    return Some(tok.to_string());
                }
            }
        }
    }

    if let Some(query) = req.uri().query() {
        for pair in query.split('&') {
            if let Some((k, v)) = pair.split_once('=') {
                if k == "token" && !v.is_empty() {
                    return Some(percent_decode(v));
                }
            }
        }
    }

    None
}

pub fn verify_request_token(req: &Request, expected_token: &str) -> bool {
    match extract_request_token(req) {
        Some(provided) => constant_time_eq(provided.as_bytes(), expected_token.as_bytes()),
        None => false,
    }
}

/// Ref-counted excluded TCP 3-tuple `(local_port, remote_ipv4, remote_port)` from the agent host's
/// perspective so Network Prism's own Direct WS or SSH tunnel telemetry stream never creates an
/// observer feedback loop.
type ExcludedFlowKey = (u16, Ipv4Addr, u16);
type ExcludedFlows = Arc<RwLock<HashMap<ExcludedFlowKey, usize>>>;

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
const TCP_ESTABLISHED_STATE: u8 = 0x01;

fn packet_remote_port(pkt: &RawPacketMeta) -> u16 {
    match pkt.direction {
        PacketDirection::Outbound => pkt.dst_port,
        PacketDirection::Inbound => pkt.src_port,
    }
}

/// Pure, zero-allocation filter predicate that excludes ONLY TCP observer flows matching an exact
/// `(local_port, remote_ip, remote_port)` entry in `excluded`.
fn should_exclude_packet(pkt: &RawPacketMeta, excluded: &HashMap<ExcludedFlowKey, usize>) -> bool {
    if excluded.is_empty() {
        return false;
    }
    if !matches!(pkt.protocol, ProtocolKind::Tcp | ProtocolKind::Https) {
        return false;
    }
    let key = (pkt.local_port(), pkt.remote_ip(), packet_remote_port(pkt));
    excluded.get(&key).is_some_and(|&count| count > 0)
}

/// RAII guard that registers one or more observer flows into `ExcludedFlows` on construction and
/// decrements/removes them when the WebSocket client disconnects.
struct ExcludedFlowGuard {
    flows: ExcludedFlows,
    keys: Vec<ExcludedFlowKey>,
}

impl ExcludedFlowGuard {
    fn register(flows: ExcludedFlows, keys: Vec<ExcludedFlowKey>) -> Self {
        let mut unique_keys = Vec::with_capacity(keys.len());
        if !keys.is_empty() {
            let mut guard = flows.write();
            for key in keys {
                if !unique_keys.contains(&key) {
                    *guard.entry(key).or_insert(0) += 1;
                    unique_keys.push(key);
                }
            }
        }
        Self {
            flows,
            keys: unique_keys,
        }
    }

    fn keys(&self) -> &[ExcludedFlowKey] {
        &self.keys
    }
}

impl Drop for ExcludedFlowGuard {
    fn drop(&mut self) {
        if self.keys.is_empty() {
            return;
        }
        let mut guard = self.flows.write();
        for key in &self.keys {
            if let Some(count) = guard.get_mut(key) {
                if *count <= 1 {
                    guard.remove(key);
                } else {
                    *count -= 1;
                }
            }
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
struct ProcTcpEntry {
    local_ip: IpAddr,
    local_port: u16,
    remote_ip: IpAddr,
    remote_port: u16,
    state: u8,
    inode: u64,
}

fn ip_to_ipv4(ip: IpAddr) -> Option<Ipv4Addr> {
    match ip {
        IpAddr::V4(v4) => Some(v4),
        IpAddr::V6(v6) => v6.to_ipv4_mapped(),
    }
}

fn is_loopback_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => v4.is_loopback(),
        IpAddr::V6(v6) => {
            v6.is_loopback() || v6.to_ipv4_mapped().is_some_and(|v4| v4.is_loopback())
        }
    }
}

/// Parses an 8-hex-digit Linux `/proc/net/tcp` IPv4 address (host little-endian representation of
/// network-order `__be32`, e.g. `0100007F` -> `127.0.0.1`).
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn parse_proc_net_ipv4_hex(hex: &str) -> Option<Ipv4Addr> {
    if hex.len() != 8 {
        return None;
    }
    let raw = u32::from_str_radix(hex, 16).ok()?;
    let [a, b, c, d] = raw.to_le_bytes();
    Some(Ipv4Addr::new(a, b, c, d))
}

/// Parses a 32-hex-digit Linux `/proc/net/tcp6` IPv6 address (four little-endian 32-bit words,
/// e.g. `0000000000000000FFFF00002A01A8C0` -> `::ffff:192.168.1.42`).
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn parse_proc_net_ipv6_hex(hex: &str) -> Option<Ipv6Addr> {
    if hex.len() != 32 {
        return None;
    }
    let mut octets = [0u8; 16];
    for i in 0..4 {
        let word = u32::from_str_radix(&hex[i * 8..(i + 1) * 8], 16).ok()?;
        octets[i * 4..(i + 1) * 4].copy_from_slice(&word.to_le_bytes());
    }
    Some(Ipv6Addr::from(octets))
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn parse_proc_net_tcp_addr(addr: &str, is_v6: bool) -> Option<(IpAddr, u16)> {
    let (ip_hex, port_hex) = addr.split_once(':')?;
    let port = u16::from_str_radix(port_hex, 16).ok()?;
    let ip = if is_v6 {
        IpAddr::V6(parse_proc_net_ipv6_hex(ip_hex)?)
    } else {
        IpAddr::V4(parse_proc_net_ipv4_hex(ip_hex)?)
    };
    Some((ip, port))
}

/// Parses a single data line from `/proc/net/tcp` (`is_v6 = false`) or `/proc/net/tcp6`
/// (`is_v6 = true`).
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn parse_proc_net_tcp_line(line: &str, is_v6: bool) -> Option<ProcTcpEntry> {
    let mut parts = line.split_whitespace();
    let sl = parts.next()?;
    if !sl.ends_with(':') {
        return None;
    }
    let local_str = parts.next()?;
    let remote_str = parts.next()?;
    let state_str = parts.next()?;
    // Fields: 0=sl, 1=local_address, 2=rem_address, 3=st, 4=tx_rx, 5=tr_tm, 6=retrnsmt, 7=uid, 8=timeout, 9=inode
    let inode_str = parts.nth(5)?;

    let (local_ip, local_port) = parse_proc_net_tcp_addr(local_str, is_v6)?;
    let (remote_ip, remote_port) = parse_proc_net_tcp_addr(remote_str, is_v6)?;
    let state = u8::from_str_radix(state_str, 16).ok()?;
    let inode = inode_str.parse::<u64>().ok()?;

    Some(ProcTcpEntry {
        local_ip,
        local_port,
        remote_ip,
        remote_port,
        state,
        inode,
    })
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn parse_proc_net_tcp_table(content: &str, is_v6: bool) -> Vec<ProcTcpEntry> {
    content
        .lines()
        .filter_map(|line| parse_proc_net_tcp_line(line, is_v6))
        .collect()
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn find_loopback_client_inode(
    entries: &[ProcTcpEntry],
    listen_port: u16,
    peer_port: u16,
) -> Option<u64> {
    entries.iter().find_map(|entry| {
        if entry.state == TCP_ESTABLISHED_STATE
            && entry.inode != 0
            && entry.local_port == peer_port
            && entry.remote_port == listen_port
            && is_loopback_ip(entry.local_ip)
            && is_loopback_ip(entry.remote_ip)
        {
            Some(entry.inode)
        } else {
            None
        }
    })
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn extract_external_ipv4_flows_for_inodes(
    entries: &[ProcTcpEntry],
    inodes: &HashSet<u64>,
) -> Vec<ExcludedFlowKey> {
    let mut out = Vec::new();
    for entry in entries {
        if entry.state != TCP_ESTABLISHED_STATE || entry.inode == 0 || !inodes.contains(&entry.inode)
        {
            continue;
        }
        if entry.local_port == 0 || entry.remote_port == 0 {
            continue;
        }
        if let Some(remote_v4) = ip_to_ipv4(entry.remote_ip) {
            if !remote_v4.is_loopback() && !remote_v4.is_unspecified() {
                let key = (entry.local_port, remote_v4, entry.remote_port);
                if !out.contains(&key) {
                    out.push(key);
                }
            }
        }
    }
    out
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn parse_socket_inode_link(target: &str) -> Option<u64> {
    let inner = target.strip_prefix("socket:[")?.strip_suffix(']')?;
    inner.parse::<u64>().ok()
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn parse_ppid_from_proc_status(status: &str) -> Option<u32> {
    for line in status.lines() {
        if let Some(rest) = line.strip_prefix("PPid:") {
            return rest.trim().parse::<u32>().ok().filter(|&ppid| ppid > 1);
        }
    }
    None
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn is_sshd_comm(comm: &str) -> bool {
    let trimmed = comm.trim();
    trimmed == "sshd" || trimmed.starts_with("sshd-")
}

#[cfg(target_os = "linux")]
fn collect_pid_socket_inodes(pid: u32, out: &mut HashSet<u64>) {
    let fd_dir = format!("/proc/{pid}/fd");
    let Ok(entries) = std::fs::read_dir(&fd_dir) else {
        return;
    };
    for fd in entries.flatten() {
        let Ok(link) = std::fs::read_link(fd.path()) else {
            continue;
        };
        let Some(target) = link.to_str() else {
            continue;
        };
        if let Some(inode) = parse_socket_inode_link(target) {
            out.insert(inode);
        }
    }
}

#[cfg(target_os = "linux")]
fn resolve_linux_loopback_observer_flows(listen_port: u16, peer_port: u16) -> Vec<ExcludedFlowKey> {
    let mut entries = Vec::new();
    if let Ok(content) = std::fs::read_to_string("/proc/net/tcp") {
        entries.extend(parse_proc_net_tcp_table(&content, false));
    }
    if let Ok(content) = std::fs::read_to_string("/proc/net/tcp6") {
        entries.extend(parse_proc_net_tcp_table(&content, true));
    }

    let Some(loopback_inode) = find_loopback_client_inode(&entries, listen_port, peer_port) else {
        return Vec::new();
    };

    let self_pid = std::process::id();
    let mut owner_pid: Option<u32> = None;
    let mut inodes: HashSet<u64> = HashSet::new();

    if let Ok(proc_entries) = std::fs::read_dir("/proc") {
        for entry in proc_entries.flatten() {
            let file_name = entry.file_name();
            let Some(pid_str) = file_name.to_str() else {
                continue;
            };
            let Ok(pid) = pid_str.parse::<u32>() else {
                continue;
            };
            if pid == self_pid {
                continue;
            }
            let Ok(fds) = std::fs::read_dir(entry.path().join("fd")) else {
                continue;
            };
            let mut pid_inodes = HashSet::new();
            let mut matched = false;
            for fd in fds.flatten() {
                let Ok(link) = std::fs::read_link(fd.path()) else {
                    continue;
                };
                let Some(target) = link.to_str() else {
                    continue;
                };
                if let Some(inode) = parse_socket_inode_link(target) {
                    if inode == loopback_inode {
                        matched = true;
                    }
                    pid_inodes.insert(inode);
                }
            }
            if matched {
                owner_pid = Some(pid);
                inodes = pid_inodes;
                break;
            }
        }
    }

    let Some(pid) = owner_pid else {
        return Vec::new();
    };

    // Cover OpenSSH privilege separation: check PPID's socket inodes too when parent is sshd / sshd-session.
    if let Ok(status) = std::fs::read_to_string(format!("/proc/{pid}/status")) {
        if let Some(ppid) = parse_ppid_from_proc_status(&status) {
            if let Ok(parent_comm) = std::fs::read_to_string(format!("/proc/{ppid}/comm")) {
                if is_sshd_comm(&parent_comm) {
                    collect_pid_socket_inodes(ppid, &mut inodes);
                }
            }
        }
    }

    extract_external_ipv4_flows_for_inodes(&entries, &inodes)
}

fn resolve_observer_flows(listen_port: Option<u16>, peer: SocketAddr) -> Vec<ExcludedFlowKey> {
    let Some(local_port) = listen_port else {
        return Vec::new();
    };
    if local_port == 0 || peer.port() == 0 {
        return Vec::new();
    }

    if is_loopback_ip(peer.ip()) {
        #[cfg(target_os = "linux")]
        {
            return resolve_linux_loopback_observer_flows(local_port, peer.port());
        }
        #[cfg(not(target_os = "linux"))]
        {
            return Vec::new();
        }
    }

    if let Some(peer_v4) = ip_to_ipv4(peer.ip()) {
        if !peer_v4.is_loopback() && !peer_v4.is_unspecified() {
            return vec![(local_port, peer_v4, peer.port())];
        }
    }

    Vec::new()
}

struct AgentConfig {
    host_id: String,
    label: String,
    os: HostOs,
    token: String,
    allow_control: bool,
    allow_file_transfer: bool,
    file_root: Option<PathBuf>,
    simulated: bool,
    host_ips: Vec<String>,
    bound_interface_ip: Option<Ipv4Addr>,
}

struct ActiveAgentUpload {
    part_path: PathBuf,
    final_path: PathBuf,
    overwrite: bool,
    file: Option<tokio::fs::File>,
    hasher: Sha256,
    received_bytes: u64,
    expected_bytes: u64,
    finalized: bool,
}

impl Drop for ActiveAgentUpload {
    fn drop(&mut self) {
        self.file.take();
        if !self.finalized {
            let _ = std::fs::remove_file(&self.part_path);
        }
    }
}

struct ActiveAgentDownload {
    cancel: CancelSignal,
    ack_tx: mpsc::UnboundedSender<u64>,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for ActiveAgentDownload {
    fn drop(&mut self) {
        self.cancel.cancel();
        self.task.abort();
    }
}

struct ConnectionTransferState {
    uploads: HashMap<String, ActiveAgentUpload>,
    downloads: HashMap<String, ActiveAgentDownload>,
}

impl ConnectionTransferState {
    fn new() -> Self {
        Self {
            uploads: HashMap::new(),
            downloads: HashMap::new(),
        }
    }

    async fn cleanup_all(&mut self) {
        self.uploads.clear();
        self.downloads.clear();
    }
}

struct AgentState {
    config: AgentConfig,
    mock_source: Arc<MockTrafficSource>,
    blocked_ips: BlockedIpMap,
    excluded_flows: ExcludedFlows,
    evict_queue: Arc<Mutex<Vec<u32>>>,
    evict_ip_queue: Arc<Mutex<Vec<Ipv4Addr>>>,
    tick_tx: broadcast::Sender<PacketTickBatch>,
    cancel: CancelSignal,
    _filter_handle: tokio::task::JoinHandle<()>,
    _aggregator_handle: tokio::task::JoinHandle<()>,
}

impl AgentState {
    fn start(
        host_id: String,
        label: String,
        token: String,
        mode: CliCaptureMode,
        preset: SimulationPreset,
        allow_control: bool,
        allow_file_transfer: bool,
        file_root: Option<PathBuf>,
    ) -> Result<Arc<Self>, String> {
        let (packet_tx, mut raw_packet_rx) = mpsc::channel::<RawPacketMeta>(8192);
        let (filtered_packet_tx, packet_rx) = mpsc::channel::<RawPacketMeta>(8192);
        let blocked_ips = new_blocked_ip_map();
        let excluded_flows: ExcludedFlows = Arc::new(RwLock::new(HashMap::new()));
        let evict_queue = Arc::new(Mutex::new(Vec::new()));
        let evict_ip_queue = Arc::new(Mutex::new(Vec::new()));
        let reset_signal = Arc::new(Notify::new());
        let cancel = CancelSignal::new();

        let filter_excluded = Arc::clone(&excluded_flows);
        let filter_handle = tokio::spawn(async move {
            while let Some(pkt) = raw_packet_rx.recv().await {
                let excluded = {
                    let guard = filter_excluded.read();
                    should_exclude_packet(&pkt, &guard)
                };
                if !excluded && filtered_packet_tx.send(pkt).await.is_err() {
                    break;
                }
            }
        });

        let mock_source = Arc::new(MockTrafficSource::new_with_blocked_ips(
            preset,
            Arc::clone(&blocked_ips),
        ));

        let mut detected_ips = detect_local_ipv4s();
        let mut simulated = mode == CliCaptureMode::Simulation;
        let mut bound_ip: Option<Ipv4Addr> = detected_ips.first().copied();

        if mode == CliCaptureMode::Live {
            #[cfg(windows)]
            let live_res = RawSocketSource::new().start(packet_tx.clone(), cancel.clone());
            #[cfg(target_os = "linux")]
            let live_res = LinuxRawSocketSource::new().start(packet_tx.clone(), cancel.clone());
            #[cfg(not(any(windows, target_os = "linux")))]
            let live_res: Result<prism_core::capture::CaptureStartInfo, CaptureStartError> =
                Err(CaptureStartError::BackendFailure(
                    "Live capture not supported on this OS".to_string(),
                ));

            match live_res {
                Ok(info) => {
                    if let Some(ip_str) = info.bound_interface_ip {
                        if let Ok(ip) = ip_str.parse::<Ipv4Addr>() {
                            bound_ip = Some(ip);
                            if !detected_ips.contains(&ip) {
                                detected_ips.insert(0, ip);
                            }
                        }
                    }
                    eprintln!(
                        "[prism-agent] Live capture active ({})",
                        info.detail.unwrap_or_else(|| "raw socket".to_string())
                    );
                }
                Err(err) => {
                    simulated = true;
                    let reason = match err {
                        CaptureStartError::ElevationRequired(m)
                        | CaptureStartError::NoActiveInterface(m)
                        | CaptureStartError::BackendFailure(m) => m,
                    };
                    eprintln!(
                        "[prism-agent] Live capture unavailable ({reason}); safely falling back to simulation mode"
                    );
                }
            }
        }

        if simulated {
            let info = mock_source
                .start(packet_tx, cancel.clone())
                .map_err(|e| format!("Failed to start MockTrafficSource: {e:?}"))?;
            if bound_ip.is_none() {
                bound_ip = info
                    .bound_interface_ip
                    .as_deref()
                    .and_then(|s| s.parse::<Ipv4Addr>().ok());
            }
            if detected_ips.is_empty() {
                if let Some(ip) = bound_ip {
                    detected_ips.push(ip);
                }
            }
            eprintln!("[prism-agent] Simulation mode active (25ms tick stream)");
        }

        let host_ips: Vec<String> = detected_ips.into_iter().map(|ip| ip.to_string()).collect();

        let (tick_tx, _) = broadcast::channel::<PacketTickBatch>(64);
        let tick_tx_sink = tick_tx.clone();
        let sink = Arc::new(move |batch: PacketTickBatch| {
            let _ = tick_tx_sink.send(batch);
        });

        let mapper = Arc::new(ProcessMapper::new());
        let resolver = Arc::new(HostResolver::new());

        let aggregator_handle = spawn_aggregator_loop_with_sink(
            host_id.clone(),
            packet_rx,
            sink,
            mapper,
            resolver,
            reset_signal,
            Arc::clone(&evict_queue),
            Arc::clone(&evict_ip_queue),
            Arc::clone(&blocked_ips),
        );

        Ok(Arc::new(Self {
            config: AgentConfig {
                host_id,
                label,
                os: detect_os(),
                token,
                allow_control,
                allow_file_transfer,
                file_root,
                simulated,
                host_ips,
                bound_interface_ip: bound_ip,
            },
            mock_source,
            blocked_ips,
            excluded_flows,
            evict_queue,
            evict_ip_queue,
            tick_tx,
            cancel,
            _filter_handle: filter_handle,
            _aggregator_handle: aggregator_handle,
        }))
    }

    fn handshake_message(&self) -> AgentServerMessage {
        let blocked_ips = self
            .blocked_ips
            .read()
            .values()
            .map(BlockedIpEntry::to_dto)
            .collect();
        AgentServerMessage::Handshake {
            host_id: self.config.host_id.clone(),
            label: self.config.label.clone(),
            os: self.config.os,
            host_ips: self.config.host_ips.clone(),
            simulated: self.config.simulated,
            allow_control: self.config.allow_control,
            allow_file_transfer: self.config.allow_file_transfer,
            blocked_ips,
        }
    }

    async fn handle_client_message(
        &self,
        msg: AgentClientMessage,
        transfers: &mut ConnectionTransferState,
        outbound_tx: &mpsc::Sender<Message>,
    ) -> Option<AgentServerMessage> {
        match msg {
            AgentClientMessage::Ping { timestamp_ms } => {
                Some(AgentServerMessage::Pong { timestamp_ms })
            }
            AgentClientMessage::KillProcess { request_id, pid } => {
                let result = self.dispatch_kill_process(pid).await;
                Some(AgentServerMessage::KillProcessResult { request_id, result })
            }
            AgentClientMessage::BlockIp {
                request_id,
                ip,
                hostname,
                primary_protocol,
            } => {
                let result = self
                    .dispatch_block_ip(ip, hostname, primary_protocol)
                    .await;
                Some(AgentServerMessage::BlockIpResult { request_id, result })
            }
            AgentClientMessage::UnblockIp { request_id, ip } => {
                let result = self.dispatch_unblock_ip(ip).await;
                Some(AgentServerMessage::UnblockIpResult { request_id, result })
            }
            AgentClientMessage::ClearBlockedIps { request_id } => {
                let results = self.dispatch_clear_blocked_ips().await;
                Some(AgentServerMessage::ClearBlockedIpsResult {
                    request_id,
                    results,
                })
            }
            AgentClientMessage::ListDir { request_id, path } => {
                Some(self.dispatch_list_dir(request_id, path).await)
            }
            AgentClientMessage::CreateDir {
                request_id,
                parent_path,
                name,
            } => Some(self.dispatch_create_dir(request_id, parent_path, name).await),
            AgentClientMessage::UploadStart {
                request_id,
                transfer_id,
                remote_dir,
                file_name,
                total_bytes,
                conflict_policy,
            } => Some(
                self.dispatch_upload_start(
                    request_id,
                    transfer_id,
                    remote_dir,
                    file_name,
                    total_bytes,
                    conflict_policy,
                    transfers,
                )
                .await,
            ),
            AgentClientMessage::UploadFinish {
                request_id,
                transfer_id,
                sha256,
            } => Some(
                self.dispatch_upload_finish(request_id, transfer_id, sha256, transfers)
                    .await,
            ),
            AgentClientMessage::DownloadStart {
                request_id,
                transfer_id,
                remote_path,
                chunk_size,
            } => Some(
                self.dispatch_download_start(
                    request_id,
                    transfer_id,
                    remote_path,
                    chunk_size,
                    transfers,
                    outbound_tx.clone(),
                )
                .await,
            ),
            AgentClientMessage::TransferAck {
                transfer_id, seq, ..
            } => {
                if let Some(dl) = transfers.downloads.get(&transfer_id) {
                    let _ = dl.ack_tx.send(seq);
                }
                None
            }
            AgentClientMessage::CancelTransfer { transfer_id } => {
                if let Some(upload) = transfers.uploads.remove(&transfer_id) {
                    let received = upload.received_bytes;
                    drop(upload);
                    return Some(AgentServerMessage::TransferDone {
                        request_id: None,
                        transfer_id,
                        ok: false,
                        remote_path: None,
                        sha256: None,
                        total_bytes: received,
                        error: Some("cancelled".to_string()),
                    });
                }
                if let Some(dl) = transfers.downloads.remove(&transfer_id) {
                    dl.cancel.cancel();
                }
                None
            }
        }
    }

    async fn handle_binary_chunk(
        &self,
        raw: &[u8],
        transfers: &mut ConnectionTransferState,
    ) -> Option<AgentServerMessage> {
        let (transfer_id, seq, payload) = match decode_file_chunk_frame(raw) {
            Ok(parts) => parts,
            Err(_) => return None,
        };
        let Some(upload) = transfers.uploads.get_mut(transfer_id) else {
            return None;
        };
        let write_res = match upload.file.as_mut() {
            Some(f) => f.write_all(payload).await,
            None => Err(std::io::Error::other("upload file handle closed")),
        };
        if let Err(err) = write_res {
            let tid = transfer_id.to_string();
            let _ = transfers.uploads.remove(&tid);
            return Some(AgentServerMessage::TransferDone {
                request_id: None,
                transfer_id: tid,
                ok: false,
                remote_path: None,
                sha256: None,
                total_bytes: 0,
                error: Some(format!("원격 파일 쓰기 실패: {err}")),
            });
        }
        upload.hasher.update(payload);
        upload.received_bytes = upload.received_bytes.saturating_add(payload.len() as u64);
        Some(AgentServerMessage::TransferAck {
            transfer_id: transfer_id.to_string(),
            seq,
            received_bytes: upload.received_bytes,
        })
    }

    async fn dispatch_list_dir(
        &self,
        request_id: String,
        path: Option<String>,
    ) -> AgentServerMessage {
        if !self.config.allow_file_transfer {
            return AgentServerMessage::ListDirResult {
                request_id,
                ok: false,
                listing: None,
                error: Some("이 에이전트는 파일 전송 기능이 비활성화되어 있습니다 (--disable-file-transfer).".to_string()),
            };
        }

        let host_id = self.config.host_id.clone();
        let file_root = self.config.file_root.clone();
        let res = tokio::task::spawn_blocking(move || -> Result<RemoteDirListingDto, String> {
            let dir_path = resolve_sandboxed_path(path.as_deref(), file_root.as_deref())?;
            if !dir_path.is_dir() {
                return Err(format!("디렉터리가 아닙니다: {}", display_clean_path(&dir_path)));
            }
            let read_dir = std::fs::read_dir(&dir_path)
                .map_err(|e| format!("디렉터리 읽기 실패 ('{}'): {e}", display_clean_path(&dir_path)))?;
            let mut entries = Vec::new();
            for item in read_dir.flatten() {
                let name = item.file_name().to_string_lossy().into_owned();
                let entry_path = item.path();
                if let Ok(meta) = std::fs::metadata(&entry_path) {
                    entries.push(metadata_to_entry_dto(&entry_path, name, &meta));
                }
            }
            sort_remote_entries(&mut entries);
            let parent_path = compute_fs_parent_path(&dir_path, file_root.as_deref());
            let separator = std::path::MAIN_SEPARATOR.to_string();
            Ok(RemoteDirListingDto {
                host_id,
                transport: TransferTransport::Agent,
                current_path: display_clean_path(&dir_path),
                parent_path,
                separator,
                entries,
            })
        })
        .await
        .map_err(|e| format!("디렉터리 목록 작업 실패: {e}"))
        .and_then(|r| r);

        match res {
            Ok(listing) => AgentServerMessage::ListDirResult {
                request_id,
                ok: true,
                listing: Some(listing),
                error: None,
            },
            Err(err) => AgentServerMessage::ListDirResult {
                request_id,
                ok: false,
                listing: None,
                error: Some(err),
            },
        }
    }

    async fn dispatch_create_dir(
        &self,
        request_id: String,
        parent_path: String,
        name: String,
    ) -> AgentServerMessage {
        if !self.config.allow_file_transfer {
            return AgentServerMessage::CreateDirResult {
                request_id,
                ok: false,
                entry: None,
                error: Some("이 에이전트는 파일 전송 기능이 비활성화되어 있습니다 (--disable-file-transfer).".to_string()),
            };
        }

        let file_root = self.config.file_root.clone();
        let res = tokio::task::spawn_blocking(move || -> Result<RemoteFileEntryDto, String> {
            let safe_name = validate_single_entry_name(&name)?;
            let parent = resolve_sandboxed_path(Some(&parent_path), file_root.as_deref())?;
            if !parent.is_dir() {
                return Err(format!("상위 디렉터리가 존재하지 않습니다: {}", display_clean_path(&parent)));
            }
            let target = parent.join(&safe_name);
            let verified = resolve_sandboxed_path(
                target.to_str(),
                file_root.as_deref(),
            )?;
            if verified.exists() {
                return Err(format!("이미 존재하는 경로입니다: {safe_name}"));
            }
            std::fs::create_dir(&verified)
                .map_err(|e| format!("폴더 생성 실패 ('{safe_name}'): {e}"))?;
            let meta = std::fs::metadata(&verified)
                .map_err(|e| format!("생성된 폴더 메타데이터 조회 실패: {e}"))?;
            Ok(metadata_to_entry_dto(&verified, safe_name, &meta))
        })
        .await
        .map_err(|e| format!("폴더 생성 작업 실패: {e}"))
        .and_then(|r| r);

        match res {
            Ok(entry) => AgentServerMessage::CreateDirResult {
                request_id,
                ok: true,
                entry: Some(entry),
                error: None,
            },
            Err(err) => AgentServerMessage::CreateDirResult {
                request_id,
                ok: false,
                entry: None,
                error: Some(err),
            },
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn dispatch_upload_start(
        &self,
        request_id: String,
        transfer_id: String,
        remote_dir: String,
        file_name: String,
        total_bytes: u64,
        conflict_policy: FileConflictPolicy,
        transfers: &mut ConnectionTransferState,
    ) -> AgentServerMessage {
        if !self.config.allow_file_transfer {
            return AgentServerMessage::UploadReady {
                request_id,
                transfer_id,
                ok: false,
                resolved_remote_path: None,
                chunk_size: DEFAULT_TRANSFER_CHUNK_SIZE as u32,
                error: Some("이 에이전트는 파일 전송 기능이 비활성화되어 있습니다 (--disable-file-transfer).".to_string()),
            };
        }

        let safe_name = match validate_single_entry_name(&file_name) {
            Ok(n) => n,
            Err(err) => {
                return AgentServerMessage::UploadReady {
                    request_id,
                    transfer_id,
                    ok: false,
                    resolved_remote_path: None,
                    chunk_size: DEFAULT_TRANSFER_CHUNK_SIZE as u32,
                    error: Some(err),
                };
            }
        };

        let dir_path = match resolve_sandboxed_path(Some(&remote_dir), self.config.file_root.as_deref()) {
            Ok(p) if p.is_dir() => p,
            Ok(p) => {
                return AgentServerMessage::UploadReady {
                    request_id,
                    transfer_id,
                    ok: false,
                    resolved_remote_path: None,
                    chunk_size: DEFAULT_TRANSFER_CHUNK_SIZE as u32,
                    error: Some(format!("대상 경로가 디렉터리가 아닙니다: {}", display_clean_path(&p))),
                };
            }
            Err(err) => {
                return AgentServerMessage::UploadReady {
                    request_id,
                    transfer_id,
                    ok: false,
                    resolved_remote_path: None,
                    chunk_size: DEFAULT_TRANSFER_CHUNK_SIZE as u32,
                    error: Some(err),
                };
            }
        };

        let final_path = resolve_conflict_fs_path(&dir_path, &safe_name, conflict_policy);
        if let Some(root) = self.config.file_root.as_deref() {
            if let Err(err) = resolve_sandboxed_path(final_path.to_str(), Some(root)) {
                return AgentServerMessage::UploadReady {
                    request_id,
                    transfer_id,
                    ok: false,
                    resolved_remote_path: None,
                    chunk_size: DEFAULT_TRANSFER_CHUNK_SIZE as u32,
                    error: Some(err),
                };
            }
        }

        let part_path = part_temp_path(&final_path, &transfer_id);
        let file = match tokio::fs::OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .open(&part_path)
            .await
        {
            Ok(f) => f,
            Err(err) => {
                return AgentServerMessage::UploadReady {
                    request_id,
                    transfer_id,
                    ok: false,
                    resolved_remote_path: None,
                    chunk_size: DEFAULT_TRANSFER_CHUNK_SIZE as u32,
                    error: Some(format!("임시 파일 생성 실패: {err}")),
                };
            }
        };

        let resolved_display = display_clean_path(&final_path);
        transfers.uploads.insert(
            transfer_id.clone(),
            ActiveAgentUpload {
                part_path,
                final_path,
                overwrite: conflict_policy == FileConflictPolicy::Overwrite,
                file: Some(file),
                hasher: Sha256::new(),
                received_bytes: 0,
                expected_bytes: total_bytes,
                finalized: false,
            },
        );

        AgentServerMessage::UploadReady {
            request_id,
            transfer_id,
            ok: true,
            resolved_remote_path: Some(resolved_display),
            chunk_size: DEFAULT_TRANSFER_CHUNK_SIZE as u32,
            error: None,
        }
    }

    async fn dispatch_upload_finish(
        &self,
        request_id: String,
        transfer_id: String,
        expected_sha256: String,
        transfers: &mut ConnectionTransferState,
    ) -> AgentServerMessage {
        let Some(mut upload) = transfers.uploads.remove(&transfer_id) else {
            return AgentServerMessage::TransferDone {
                request_id: Some(request_id),
                transfer_id,
                ok: false,
                remote_path: None,
                sha256: None,
                total_bytes: 0,
                error: Some("진행 중인 업로드 세션을 찾을 수 없습니다.".to_string()),
            };
        };

        if let Some(mut f) = upload.file.take() {
            if let Err(err) = f.flush().await {
                return AgentServerMessage::TransferDone {
                    request_id: Some(request_id),
                    transfer_id,
                    ok: false,
                    remote_path: None,
                    sha256: None,
                    total_bytes: upload.received_bytes,
                    error: Some(format!("원격 파일 플러시 실패: {err}")),
                };
            }
        }

        let actual_sha = encode_hex_lower(&upload.hasher.clone().finalize());
        if upload.received_bytes != upload.expected_bytes {
            return AgentServerMessage::TransferDone {
                request_id: Some(request_id),
                transfer_id,
                ok: false,
                remote_path: None,
                sha256: Some(actual_sha),
                total_bytes: upload.received_bytes,
                error: Some(format!(
                    "전송 바이트 수 불일치 (예상 {}B, 수신 {}B)",
                    upload.expected_bytes, upload.received_bytes
                )),
            };
        }
        if !expected_sha256.is_empty() && !actual_sha.eq_ignore_ascii_case(expected_sha256.trim()) {
            return AgentServerMessage::TransferDone {
                request_id: Some(request_id),
                transfer_id,
                ok: false,
                remote_path: None,
                sha256: Some(actual_sha),
                total_bytes: upload.received_bytes,
                error: Some("SHA-256 무결성 검증에 실패했습니다.".to_string()),
            };
        }

        if let Err(err) = finalize_part_file(&upload.part_path, &upload.final_path, upload.overwrite).await {
            return AgentServerMessage::TransferDone {
                request_id: Some(request_id),
                transfer_id,
                ok: false,
                remote_path: None,
                sha256: Some(actual_sha),
                total_bytes: upload.received_bytes,
                error: Some(err),
            };
        }
        upload.finalized = true;

        AgentServerMessage::TransferDone {
            request_id: Some(request_id),
            transfer_id,
            ok: true,
            remote_path: Some(display_clean_path(&upload.final_path)),
            sha256: Some(actual_sha),
            total_bytes: upload.received_bytes,
            error: None,
        }
    }

    async fn dispatch_download_start(
        &self,
        request_id: String,
        transfer_id: String,
        remote_path: String,
        chunk_size: u32,
        transfers: &mut ConnectionTransferState,
        outbound_tx: mpsc::Sender<Message>,
    ) -> AgentServerMessage {
        if !self.config.allow_file_transfer {
            return AgentServerMessage::DownloadReady {
                request_id,
                transfer_id,
                ok: false,
                file_name: None,
                resolved_remote_path: None,
                total_bytes: 0,
                error: Some("이 에이전트는 파일 전송 기능이 비활성화되어 있습니다 (--disable-file-transfer).".to_string()),
            };
        }

        let resolved = match resolve_sandboxed_path(Some(&remote_path), self.config.file_root.as_deref()) {
            Ok(p) => p,
            Err(err) => {
                return AgentServerMessage::DownloadReady {
                    request_id,
                    transfer_id,
                    ok: false,
                    file_name: None,
                    resolved_remote_path: None,
                    total_bytes: 0,
                    error: Some(err),
                };
            }
        };

        let meta = match tokio::fs::metadata(&resolved).await {
            Ok(m) if m.is_file() => m,
            Ok(_) => {
                return AgentServerMessage::DownloadReady {
                    request_id,
                    transfer_id,
                    ok: false,
                    file_name: None,
                    resolved_remote_path: None,
                    total_bytes: 0,
                    error: Some("디렉터리는 직접 다운로드할 수 없습니다. 파일을 선택하세요.".to_string()),
                };
            }
            Err(err) => {
                return AgentServerMessage::DownloadReady {
                    request_id,
                    transfer_id,
                    ok: false,
                    file_name: None,
                    resolved_remote_path: None,
                    total_bytes: 0,
                    error: Some(format!("원격 파일 열기 실패: {err}")),
                };
            }
        };

        let mut file = match tokio::fs::File::open(&resolved).await {
            Ok(f) => f,
            Err(err) => {
                return AgentServerMessage::DownloadReady {
                    request_id,
                    transfer_id,
                    ok: false,
                    file_name: None,
                    resolved_remote_path: None,
                    total_bytes: 0,
                    error: Some(format!("원격 파일 읽기 권한 없음: {err}")),
                };
            }
        };

        let total_bytes = meta.len();
        let file_name = resolved
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("download.bin")
            .to_string();
        let resolved_display = display_clean_path(&resolved);
        let eff_chunk = (chunk_size as usize).clamp(16 * 1024, MAX_TRANSFER_CHUNK_SIZE);

        let cancel = CancelSignal::new();
        let cancel_c = cancel.clone();
        let (ack_tx, mut ack_rx) = mpsc::unbounded_channel::<u64>();
        let tid_task = transfer_id.clone();
        let resolved_display_task = resolved_display.clone();

        let task = tokio::spawn(async move {
            let mut buf = vec![0u8; eff_chunk];
            let mut hasher = Sha256::new();
            let mut seq: u64 = 0;
            let mut sent_bytes: u64 = 0;
            let mut last_acked: u64 = 0;
            let mut cancel_rx = cancel_c.subscribe();

            // Yield briefly so DownloadReady Text frame is guaranteed to reach the client first.
            tokio::task::yield_now().await;

            loop {
                if cancel_c.is_cancelled() {
                    let done = AgentServerMessage::TransferDone {
                        request_id: None,
                        transfer_id: tid_task,
                        ok: false,
                        remote_path: Some(resolved_display_task),
                        sha256: None,
                        total_bytes: sent_bytes,
                        error: Some("cancelled".to_string()),
                    };
                    if let Ok(json) = serde_json::to_string(&done) {
                        let _ = outbound_tx.send(Message::Text(json)).await;
                    }
                    return;
                }

                // Sliding-window flow control: wait until in-flight chunks < MAX_IN_FLIGHT_CHUNKS
                while seq.saturating_sub(last_acked) >= MAX_IN_FLIGHT_CHUNKS as u64 {
                    tokio::select! {
                        _ = cancel_rx.changed() => {
                            if *cancel_rx.borrow() {
                                let done = AgentServerMessage::TransferDone {
                                    request_id: None,
                                    transfer_id: tid_task,
                                    ok: false,
                                    remote_path: Some(resolved_display_task),
                                    sha256: None,
                                    total_bytes: sent_bytes,
                                    error: Some("cancelled".to_string()),
                                };
                                if let Ok(json) = serde_json::to_string(&done) {
                                    let _ = outbound_tx.send(Message::Text(json)).await;
                                }
                                return;
                            }
                        }
                        maybe_ack = ack_rx.recv() => {
                            match maybe_ack {
                                Some(ack_seq) => {
                                    if ack_seq > last_acked {
                                        last_acked = ack_seq;
                                    }
                                }
                                None => return,
                            }
                        }
                    }
                }

                let read_res = file.read(&mut buf).await;
                match read_res {
                    Ok(0) => break,
                    Ok(n) => {
                        seq += 1;
                        hasher.update(&buf[..n]);
                        sent_bytes = sent_bytes.saturating_add(n as u64);
                        if let Ok(frame) = encode_file_chunk_frame(&tid_task, seq, &buf[..n]) {
                            if outbound_tx.send(Message::Binary(frame)).await.is_err() {
                                return;
                            }
                        }
                    }
                    Err(err) => {
                        let done = AgentServerMessage::TransferDone {
                            request_id: None,
                            transfer_id: tid_task,
                            ok: false,
                            remote_path: Some(resolved_display_task),
                            sha256: None,
                            total_bytes: sent_bytes,
                            error: Some(format!("원격 파일 읽기 오류: {err}")),
                        };
                        if let Ok(json) = serde_json::to_string(&done) {
                            let _ = outbound_tx.send(Message::Text(json)).await;
                        }
                        return;
                    }
                }
            }

            let sha = encode_hex_lower(&hasher.finalize());
            let done = AgentServerMessage::TransferDone {
                request_id: None,
                transfer_id: tid_task,
                ok: true,
                remote_path: Some(resolved_display_task),
                sha256: Some(sha),
                total_bytes: sent_bytes,
                error: None,
            };
            if let Ok(json) = serde_json::to_string(&done) {
                let _ = outbound_tx.send(Message::Text(json)).await;
            }
        });

        transfers.downloads.insert(
            transfer_id.clone(),
            ActiveAgentDownload {
                cancel,
                ack_tx,
                task,
            },
        );

        AgentServerMessage::DownloadReady {
            request_id,
            transfer_id,
            ok: true,
            file_name: Some(file_name),
            resolved_remote_path: Some(resolved_display),
            total_bytes,
            error: None,
        }
    }

    async fn dispatch_kill_process(&self, pid: u32) -> KillProcessResultDto {
        if !self.config.allow_control {
            return KillProcessResultDto {
                host_id: self.config.host_id.clone(),
                pid,
                process_name: None,
                success: false,
                simulated: self.config.simulated,
                message: "Control commands are disabled on this agent (--disable-control)."
                    .to_string(),
            };
        }

        if let Some(name) = is_protected_pid(pid) {
            return KillProcessResultDto {
                host_id: self.config.host_id.clone(),
                pid,
                process_name: Some(name),
                success: false,
                simulated: self.config.simulated,
                message: "시스템 핵심 프로세스 또는 에이전트 자체는 종료할 수 없습니다.".to_string(),
            };
        }

        if self.config.simulated {
            self.mock_source.kill_pid(pid);
            self.evict_queue.lock().push(pid);
            return KillProcessResultDto {
                host_id: self.config.host_id.clone(),
                pid,
                process_name: lookup_mock_process_name(pid),
                success: true,
                simulated: true,
                message: "원격 시뮬레이션 프로세스가 종료되었습니다.".to_string(),
            };
        }

        let host_id = self.config.host_id.clone();
        let evict_queue = Arc::clone(&self.evict_queue);
        tokio::task::spawn_blocking(move || kill_os_process(&host_id, pid, &evict_queue))
            .await
            .unwrap_or_else(|e| KillProcessResultDto {
                host_id: self.config.host_id.clone(),
                pid,
                process_name: None,
                success: false,
                simulated: false,
                message: format!("프로세스 종료 실행 오류: {e}"),
            })
    }

    async fn dispatch_block_ip(
        &self,
        ip: String,
        hostname: Option<String>,
        primary_protocol: Option<ProtocolKind>,
    ) -> BlockIpResultDto {
        let simulated = self.config.simulated;
        let trimmed_ip = ip.trim().to_string();
        let clean_hostname = hostname
            .map(|h| h.trim().to_string())
            .filter(|h| !h.is_empty());

        if !self.config.allow_control {
            return BlockIpResultDto {
                host_id: self.config.host_id.clone(),
                ip: trimmed_ip,
                hostname: clean_hostname,
                success: false,
                simulated,
                blocked: false,
                message: "Control commands are disabled on this agent (--disable-control)."
                    .to_string(),
            };
        }

        let parsed_ip = match trimmed_ip.parse::<Ipv4Addr>() {
            Ok(addr) => addr,
            Err(_) => {
                return BlockIpResultDto {
                    host_id: self.config.host_id.clone(),
                    ip: trimmed_ip,
                    hostname: clean_hostname,
                    success: false,
                    simulated,
                    blocked: false,
                    message: "유효한 IPv4 주소가 아닙니다.".to_string(),
                };
            }
        };

        if let Err(reason) = validate_blockable_ip(parsed_ip, self.config.bound_interface_ip) {
            return BlockIpResultDto {
                host_id: self.config.host_id.clone(),
                ip: parsed_ip.to_string(),
                hostname: clean_hostname,
                success: false,
                simulated,
                blocked: false,
                message: reason,
            };
        }

        if let Some(existing) = self.blocked_ips.read().get(&parsed_ip) {
            return BlockIpResultDto {
                host_id: self.config.host_id.clone(),
                ip: parsed_ip.to_string(),
                hostname: existing.hostname.clone().or(clean_hostname),
                success: true,
                simulated: existing.simulated,
                blocked: true,
                message: "이미 블랙홀로 차단된 원격 IP입니다.".to_string(),
            };
        }

        let resolved_hostname = clean_hostname.or_else(|| {
            if simulated {
                lookup_mock_hostname(parsed_ip)
            } else {
                None
            }
        });
        let proto = primary_protocol.unwrap_or(ProtocolKind::Https);

        if simulated {
            self.blocked_ips.write().insert(
                parsed_ip,
                BlockedIpEntry::new_for_host(
                    self.config.host_id.clone(),
                    parsed_ip,
                    resolved_hostname.clone(),
                    proto,
                    now_epoch_ms(),
                    true,
                ),
            );
            self.evict_ip_queue.lock().push(parsed_ip);
            return BlockIpResultDto {
                host_id: self.config.host_id.clone(),
                ip: parsed_ip.to_string(),
                hostname: resolved_hostname,
                success: true,
                simulated: true,
                blocked: true,
                message: "원격 시뮬레이션 블랙홀이 생성되었습니다.".to_string(),
            };
        }

        let add_res = tokio::task::spawn_blocking(move || add_os_firewall_block(parsed_ip))
            .await
            .map_err(|e| format!("방화벽 작업 실행 실패: {e}"))
            .and_then(|r| r);

        match add_res {
            Ok(()) => {
                self.blocked_ips.write().insert(
                    parsed_ip,
                    BlockedIpEntry::new_for_host(
                        self.config.host_id.clone(),
                        parsed_ip,
                        resolved_hostname.clone(),
                        proto,
                        now_epoch_ms(),
                        false,
                    ),
                );
                self.evict_ip_queue.lock().push(parsed_ip);
                BlockIpResultDto {
                    host_id: self.config.host_id.clone(),
                    ip: parsed_ip.to_string(),
                    hostname: resolved_hostname,
                    success: true,
                    simulated: false,
                    blocked: true,
                    message: "원격 호스트 OS 방화벽 차단 규칙이 적용되었습니다.".to_string(),
                }
            }
            Err(err) => BlockIpResultDto {
                host_id: self.config.host_id.clone(),
                ip: parsed_ip.to_string(),
                hostname: resolved_hostname,
                success: false,
                simulated: false,
                blocked: false,
                message: format!("원격 OS 방화벽 차단 실패: {err}"),
            },
        }
    }

    async fn dispatch_unblock_ip(&self, ip: String) -> BlockIpResultDto {
        let simulated = self.config.simulated;
        let trimmed_ip = ip.trim().to_string();

        if !self.config.allow_control {
            return BlockIpResultDto {
                host_id: self.config.host_id.clone(),
                ip: trimmed_ip,
                hostname: None,
                success: false,
                simulated,
                blocked: false,
                message: "Control commands are disabled on this agent (--disable-control)."
                    .to_string(),
            };
        }

        let parsed_ip = match trimmed_ip.parse::<Ipv4Addr>() {
            Ok(addr) => addr,
            Err(_) => {
                return BlockIpResultDto {
                    host_id: self.config.host_id.clone(),
                    ip: trimmed_ip,
                    hostname: None,
                    success: false,
                    simulated,
                    blocked: false,
                    message: "유효한 IPv4 주소가 아닙니다.".to_string(),
                };
            }
        };

        let existing = self.blocked_ips.read().get(&parsed_ip).cloned();
        let Some(entry) = existing else {
            return BlockIpResultDto {
                host_id: self.config.host_id.clone(),
                ip: parsed_ip.to_string(),
                hostname: None,
                success: true,
                simulated,
                blocked: false,
                message: "이미 차단 해제된 IP입니다.".to_string(),
            };
        };

        if entry.simulated {
            self.blocked_ips.write().remove(&parsed_ip);
            return BlockIpResultDto {
                host_id: self.config.host_id.clone(),
                ip: parsed_ip.to_string(),
                hostname: entry.hostname,
                success: true,
                simulated: true,
                blocked: false,
                message: "원격 시뮬레이션 블랙홀이 해제되었습니다.".to_string(),
            };
        }

        let rem_res = tokio::task::spawn_blocking(move || remove_os_firewall_block(parsed_ip))
            .await
            .map_err(|e| format!("방화벽 해제 작업 실행 실패: {e}"))
            .and_then(|r| r);

        match rem_res {
            Ok(()) => {
                self.blocked_ips.write().remove(&parsed_ip);
                BlockIpResultDto {
                    host_id: self.config.host_id.clone(),
                    ip: parsed_ip.to_string(),
                    hostname: entry.hostname,
                    success: true,
                    simulated: false,
                    blocked: false,
                    message: "원격 호스트 OS 방화벽 차단 규칙이 해제되었습니다.".to_string(),
                }
            }
            Err(err) => BlockIpResultDto {
                host_id: self.config.host_id.clone(),
                ip: parsed_ip.to_string(),
                hostname: entry.hostname,
                success: false,
                simulated: false,
                blocked: true,
                message: format!("원격 OS 방화벽 해제 실패: {err}"),
            },
        }
    }

    async fn dispatch_clear_blocked_ips(&self) -> Vec<BlockIpResultDto> {
        if !self.config.allow_control {
            return vec![BlockIpResultDto {
                host_id: self.config.host_id.clone(),
                ip: String::new(),
                hostname: None,
                success: false,
                simulated: self.config.simulated,
                blocked: false,
                message: "Control commands are disabled on this agent (--disable-control)."
                    .to_string(),
            }];
        }

        let entries: Vec<BlockedIpEntry> = self.blocked_ips.read().values().cloned().collect();
        let mut results = Vec::with_capacity(entries.len());
        for entry in entries {
            if entry.simulated {
                self.blocked_ips.write().remove(&entry.ip);
                results.push(BlockIpResultDto {
                    host_id: self.config.host_id.clone(),
                    ip: entry.ip.to_string(),
                    hostname: entry.hostname,
                    success: true,
                    simulated: true,
                    blocked: false,
                    message: "원격 시뮬레이션 블랙홀이 해제되었습니다.".to_string(),
                });
            } else {
                let ip = entry.ip;
                let rem_res = tokio::task::spawn_blocking(move || remove_os_firewall_block(ip))
                    .await
                    .map_err(|e| format!("방화벽 해제 작업 실행 실패: {e}"))
                    .and_then(|r| r);
                match rem_res {
                    Ok(()) => {
                        self.blocked_ips.write().remove(&entry.ip);
                        results.push(BlockIpResultDto {
                            host_id: self.config.host_id.clone(),
                            ip: entry.ip.to_string(),
                            hostname: entry.hostname,
                            success: true,
                            simulated: false,
                            blocked: false,
                            message: "원격 호스트 OS 방화벽 차단 규칙이 해제되었습니다."
                                .to_string(),
                        });
                    }
                    Err(err) => {
                        results.push(BlockIpResultDto {
                            host_id: self.config.host_id.clone(),
                            ip: entry.ip.to_string(),
                            hostname: entry.hostname,
                            success: false,
                            simulated: false,
                            blocked: true,
                            message: format!("원격 OS 방화벽 해제 실패: {err}"),
                        });
                    }
                }
            }
        }
        results
    }

    fn shutdown_cleanup(&self) {
        self.cancel.cancel();
        let entries: Vec<BlockedIpEntry> = self.blocked_ips.read().values().cloned().collect();
        let mut had_live = false;
        for entry in entries {
            if !entry.simulated {
                had_live = true;
                let _ = remove_os_firewall_block(entry.ip);
            }
        }
        self.blocked_ips.write().clear();
        if had_live || (!self.config.simulated && is_process_elevated()) {
            let _ = cleanup_stale_os_firewall_rules();
        }
    }
}

async fn serve_connection(stream: TcpStream, peer: SocketAddr, state: Arc<AgentState>) {
    let listen_port = stream.local_addr().ok().map(|addr| addr.port());
    let expected_token = state.config.token.clone();
    let ws_stream = match accept_hdr_async(stream, move |req: &Request, resp: Response| {
        if verify_request_token(req, &expected_token) {
            Ok(resp)
        } else {
            let err_resp: ErrorResponse = tokio_tungstenite::tungstenite::http::Response::builder()
                .status(StatusCode::UNAUTHORIZED)
                .body(Some("Unauthorized".to_string()))
                .expect("valid 401 response");
            Err(err_resp)
        }
    })
    .await
    {
        Ok(ws) => ws,
        Err(err) => {
            eprintln!("[prism-agent] Rejected/failed connection from {peer}: {err}");
            return;
        }
    };

    eprintln!("[prism-agent] Client connected from {peer}");
    let excluded_keys =
        tokio::task::spawn_blocking(move || resolve_observer_flows(listen_port, peer))
            .await
            .unwrap_or_default();
    let excluded_guard = ExcludedFlowGuard::register(Arc::clone(&state.excluded_flows), excluded_keys);
    if !excluded_guard.keys().is_empty() {
        let summary: Vec<String> = excluded_guard
            .keys()
            .iter()
            .map(|(lport, rip, rport)| format!("local:{lport} <-> {rip}:{rport}"))
            .collect();
        eprintln!(
            "[prism-agent] Excluding observer control flow(s): {}",
            summary.join(", ")
        );
    }

    let (mut ws_tx, mut ws_rx) = ws_stream.split();

    let handshake = state.handshake_message();
    if let Ok(json) = serde_json::to_string(&handshake) {
        if ws_tx.send(Message::Text(json)).await.is_err() {
            return;
        }
    }

    let mut tick_rx = state.tick_tx.subscribe();
    let (reply_tx, mut reply_rx) = mpsc::channel::<Message>(64);

    let state_reader = Arc::clone(&state);
    let reply_tx_reader = reply_tx.clone();
    let reader_task = tokio::spawn(async move {
        let mut transfers = ConnectionTransferState::new();
        while let Some(msg_res) = ws_rx.next().await {
            match msg_res {
                Ok(Message::Text(text)) => {
                    if let Ok(client_msg) = serde_json::from_str::<AgentClientMessage>(&text) {
                        if let Some(reply) = state_reader
                            .handle_client_message(client_msg, &mut transfers, &reply_tx_reader)
                            .await
                        {
                            if let Ok(json) = serde_json::to_string(&reply) {
                                if reply_tx_reader.send(Message::Text(json)).await.is_err() {
                                    break;
                                }
                            }
                        }
                    }
                }
                Ok(Message::Binary(bin)) => {
                    if let Some(reply) = state_reader.handle_binary_chunk(&bin, &mut transfers).await {
                        if let Ok(json) = serde_json::to_string(&reply) {
                            if reply_tx_reader.send(Message::Text(json)).await.is_err() {
                                break;
                            }
                        }
                    }
                }
                Ok(Message::Close(_)) | Err(_) => break,
                _ => {}
            }
        }
        transfers.cleanup_all().await;
    });

    let mut cancel_rx = state.cancel.subscribe();
    loop {
        tokio::select! {
            _ = cancel_rx.changed() => {
                if *cancel_rx.borrow() {
                    let _ = ws_tx.send(Message::Close(None)).await;
                    break;
                }
            }
            maybe_reply = reply_rx.recv() => {
                match maybe_reply {
                    Some(msg) => {
                        if ws_tx.send(msg).await.is_err() {
                            break;
                        }
                    }
                    None => break,
                }
            }
            tick_res = tick_rx.recv() => {
                match tick_res {
                    Ok(batch) => {
                        let msg = AgentServerMessage::Tick { batch };
                        if let Ok(json) = serde_json::to_string(&msg) {
                            if ws_tx.send(Message::Text(json)).await.is_err() {
                                break;
                            }
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(broadcast::error::RecvError::Closed) => break,
                }
            }
        }
    }

    reader_task.abort();
    drop(excluded_guard);
    eprintln!("[prism-agent] Client disconnected from {peer}");
}

async fn wait_for_shutdown_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        let mut sigterm =
            signal(SignalKind::terminate()).expect("failed to register SIGTERM handler");
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = sigterm.recv() => {}
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let cli = Cli::parse();
    let token = resolve_token(&cli).map_err(|e| {
        eprintln!("[prism-agent] Error: {e}");
        e
    })?;

    let host_id = cli
        .host_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(default_host_id);
    let label = cli
        .label
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| host_id.clone());

    let allow_control = !cli.disable_control;
    let allow_file_transfer = !cli.disable_file_transfer;
    let file_root = cli.file_root.clone();
    let state = AgentState::start(
        host_id.clone(),
        label.clone(),
        token,
        cli.mode,
        cli.preset.into(),
        allow_control,
        allow_file_transfer,
        file_root,
    )?;

    let listener = TcpListener::bind(&cli.listen).await?;
    let local_addr = listener.local_addr()?;
    eprintln!(
        "[prism-agent] Listening on ws://{local_addr} (hostId={host_id}, label={label}, allowControl={allow_control}, simulated={})",
        state.config.simulated
    );

    let shutdown = wait_for_shutdown_signal();
    tokio::pin!(shutdown);

    loop {
        tokio::select! {
            _ = &mut shutdown => {
                eprintln!("[prism-agent] Shutdown signal received; cleaning up firewall rules...");
                break;
            }
            accept_res = listener.accept() => {
                match accept_res {
                    Ok((stream, peer)) => {
                        let st = Arc::clone(&state);
                        tokio::spawn(serve_connection(stream, peer, st));
                    }
                    Err(err) => {
                        eprintln!("[prism-agent] Accept error: {err}");
                    }
                }
            }
        }
    }

    state.shutdown_cleanup();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio_tungstenite::connect_async;
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;
    use tokio_tungstenite::tungstenite::http::HeaderValue;
    use tokio_tungstenite::tungstenite::Error as WsError;

    fn make_test_request(uri: &str, auth_header: Option<&str>) -> Request {
        let mut builder = tokio_tungstenite::tungstenite::http::Request::builder()
            .uri(uri)
            .header("Host", "127.0.0.1:7749")
            .header("Upgrade", "websocket")
            .header("Connection", "Upgrade")
            .header("Sec-WebSocket-Key", "dGhlIHNhbXBsZSBub25jZQ==")
            .header("Sec-WebSocket-Version", "13");
        if let Some(auth) = auth_header {
            builder = builder.header("Authorization", auth);
        }
        builder.body(()).unwrap()
    }

    #[test]
    fn auth_extracts_bearer_header_and_query_token_and_rejects_bad_tokens() {
        let req_bearer = make_test_request("ws://127.0.0.1:7749/", Some("Bearer secret-xyz"));
        assert!(verify_request_token(&req_bearer, "secret-xyz"));
        assert!(!verify_request_token(&req_bearer, "wrong-secret"));

        let req_query = make_test_request("ws://127.0.0.1:7749/?foo=1&token=secret%2Dxyz", None);
        assert!(verify_request_token(&req_query, "secret-xyz"));
        assert!(!verify_request_token(&req_query, "other"));

        let req_none = make_test_request("ws://127.0.0.1:7749/", None);
        assert!(!verify_request_token(&req_none, "secret-xyz"));
    }

    async fn spawn_test_agent(
        allow_control: bool,
        token: &str,
    ) -> (SocketAddr, Arc<AgentState>) {
        spawn_test_agent_with_fs(allow_control, true, None, token).await
    }

    async fn spawn_test_agent_with_fs(
        allow_control: bool,
        allow_file_transfer: bool,
        file_root: Option<PathBuf>,
        token: &str,
    ) -> (SocketAddr, Arc<AgentState>) {
        let state = AgentState::start(
            "test-agent".to_string(),
            "Test Agent".to_string(),
            token.to_string(),
            CliCaptureMode::Simulation,
            SimulationPreset::DailyBrowsing,
            allow_control,
            allow_file_transfer,
            file_root,
        )
        .expect("agent starts in simulation");

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let st = Arc::clone(&state);
        tokio::spawn(async move {
            loop {
                match listener.accept().await {
                    Ok((stream, peer)) => {
                        let s = Arc::clone(&st);
                        tokio::spawn(serve_connection(stream, peer, s));
                    }
                    Err(_) => break,
                }
            }
        });
        (addr, state)
    }

    #[tokio::test]
    async fn websocket_rejects_missing_and_invalid_token_with_401() {
        let (addr, state) = spawn_test_agent(true, "top-secret-token").await;

        let bad_req = format!("ws://{addr}/");
        let err = connect_async(&bad_req).await.unwrap_err();
        match err {
            WsError::Http(resp) => assert_eq!(resp.status(), StatusCode::UNAUTHORIZED),
            other => panic!("expected HTTP 401 rejection, got {other:?}"),
        }

        let mut wrong_req = format!("ws://{addr}/").into_client_request().unwrap();
        wrong_req
            .headers_mut()
            .insert("Authorization", HeaderValue::from_static("Bearer nope"));
        let err2 = connect_async(wrong_req).await.unwrap_err();
        match err2 {
            WsError::Http(resp) => assert_eq!(resp.status(), StatusCode::UNAUTHORIZED),
            other => panic!("expected HTTP 401 rejection, got {other:?}"),
        }

        state.shutdown_cleanup();
    }

    #[tokio::test]
    async fn websocket_handshake_ticks_and_simulated_control_dispatch() {
        let (addr, state) = spawn_test_agent(true, "valid-token-123").await;

        let mut req = format!("ws://{addr}/").into_client_request().unwrap();
        req.headers_mut().insert(
            "Authorization",
            HeaderValue::from_static("Bearer valid-token-123"),
        );
        let (mut ws, _) = connect_async(req).await.expect("WS connect succeeds");

        // 1. Handshake must arrive first
        let first = ws.next().await.unwrap().unwrap();
        let Message::Text(first_txt) = first else {
            panic!("expected text handshake");
        };
        let hs: AgentServerMessage = serde_json::from_str(&first_txt).unwrap();
        match hs {
            AgentServerMessage::Handshake {
                host_id,
                label,
                simulated,
                allow_control,
                ..
            } => {
                assert_eq!(host_id, "test-agent");
                assert_eq!(label, "Test Agent");
                assert!(simulated);
                assert!(allow_control);
            }
            other => panic!("expected Handshake, got {other:?}"),
        }

        // 2. Ping -> Pong
        let ping_json =
            serde_json::to_string(&AgentClientMessage::Ping { timestamp_ms: 4242 }).unwrap();
        ws.send(Message::Text(ping_json)).await.unwrap();

        let mut got_pong = false;
        let mut got_tick = false;
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(2);
        while tokio::time::Instant::now() < deadline && (!got_pong || !got_tick) {
            if let Ok(Some(Ok(Message::Text(txt)))) =
                tokio::time::timeout(std::time::Duration::from_millis(200), ws.next()).await
            {
                match serde_json::from_str::<AgentServerMessage>(&txt).unwrap() {
                    AgentServerMessage::Pong { timestamp_ms } => {
                        assert_eq!(timestamp_ms, 4242);
                        got_pong = true;
                    }
                    AgentServerMessage::Tick { batch } => {
                        assert_eq!(batch.host_id, "test-agent");
                        got_tick = true;
                    }
                    _ => {}
                }
            }
        }
        assert!(got_pong, "expected Pong reply");
        assert!(got_tick, "expected Tick batch");

        // 3. Simulated KillProcess
        let kill_json = serde_json::to_string(&AgentClientMessage::KillProcess {
            request_id: "k-1".to_string(),
            pid: 14280,
        })
        .unwrap();
        ws.send(Message::Text(kill_json)).await.unwrap();

        let mut kill_ok = false;
        for _ in 0..20 {
            if let Ok(Some(Ok(Message::Text(txt)))) =
                tokio::time::timeout(std::time::Duration::from_millis(200), ws.next()).await
            {
                if let AgentServerMessage::KillProcessResult { request_id, result } =
                    serde_json::from_str::<AgentServerMessage>(&txt).unwrap()
                {
                    assert_eq!(request_id, "k-1");
                    assert!(result.success);
                    assert!(result.simulated);
                    assert_eq!(result.host_id, "test-agent");
                    assert_eq!(result.process_name.as_deref(), Some("chrome.exe"));
                    kill_ok = true;
                    break;
                }
            }
        }
        assert!(kill_ok, "expected KillProcessResult");

        // 4. Simulated BlockIp -> UnblockIp -> ClearBlockedIps
        let block_json = serde_json::to_string(&AgentClientMessage::BlockIp {
            request_id: "b-1".to_string(),
            ip: "104.16.132.229".to_string(),
            hostname: None,
            primary_protocol: Some(ProtocolKind::Https),
        })
        .unwrap();
        ws.send(Message::Text(block_json)).await.unwrap();

        let mut block_ok = false;
        for _ in 0..20 {
            if let Ok(Some(Ok(Message::Text(txt)))) =
                tokio::time::timeout(std::time::Duration::from_millis(200), ws.next()).await
            {
                if let AgentServerMessage::BlockIpResult { request_id, result } =
                    serde_json::from_str::<AgentServerMessage>(&txt).unwrap()
                {
                    assert_eq!(request_id, "b-1");
                    assert!(result.success);
                    assert!(result.blocked);
                    assert!(result.simulated);
                    block_ok = true;
                    break;
                }
            }
        }
        assert!(block_ok, "expected BlockIpResult");

        let clear_json = serde_json::to_string(&AgentClientMessage::ClearBlockedIps {
            request_id: "c-1".to_string(),
        })
        .unwrap();
        ws.send(Message::Text(clear_json)).await.unwrap();
        let mut clear_ok = false;
        for _ in 0..20 {
            if let Ok(Some(Ok(Message::Text(txt)))) =
                tokio::time::timeout(std::time::Duration::from_millis(200), ws.next()).await
            {
                if let AgentServerMessage::ClearBlockedIpsResult {
                    request_id,
                    results,
                } = serde_json::from_str::<AgentServerMessage>(&txt).unwrap()
                {
                    assert_eq!(request_id, "c-1");
                    assert_eq!(results.len(), 1);
                    assert!(results[0].success && !results[0].blocked);
                    clear_ok = true;
                    break;
                }
            }
        }
        assert!(clear_ok, "expected ClearBlockedIpsResult");

        state.shutdown_cleanup();
    }

    #[tokio::test]
    async fn disable_control_rejects_kill_and_block_commands() {
        let (addr, state) = spawn_test_agent(false, "ro-token").await;
        let url = format!("ws://{addr}/?token=ro-token");
        let (mut ws, _) = connect_async(url).await.expect("query token auth succeeds");

        // Consume handshake
        let _ = ws.next().await;

        let kill_json = serde_json::to_string(&AgentClientMessage::KillProcess {
            request_id: "k-ro".to_string(),
            pid: 14280,
        })
        .unwrap();
        ws.send(Message::Text(kill_json)).await.unwrap();

        let mut refused = false;
        for _ in 0..20 {
            if let Ok(Some(Ok(Message::Text(txt)))) =
                tokio::time::timeout(std::time::Duration::from_millis(200), ws.next()).await
            {
                if let AgentServerMessage::KillProcessResult { request_id, result } =
                    serde_json::from_str::<AgentServerMessage>(&txt).unwrap()
                {
                    assert_eq!(request_id, "k-ro");
                    assert!(!result.success);
                    assert!(result.message.contains("disabled"));
                    refused = true;
                    break;
                }
            }
        }
        assert!(refused);
        state.shutdown_cleanup();
    }

    fn make_raw_packet(
        protocol: ProtocolKind,
        direction: PacketDirection,
        local_ip: Ipv4Addr,
        local_port: u16,
        remote_ip: Ipv4Addr,
        remote_port: u16,
    ) -> RawPacketMeta {
        let (src_ip, src_port, dst_ip, dst_port) = match direction {
            PacketDirection::Outbound => (local_ip, local_port, remote_ip, remote_port),
            PacketDirection::Inbound => (remote_ip, remote_port, local_ip, local_port),
        };
        RawPacketMeta {
            timestamp_ms: 1_000,
            protocol,
            src_ip,
            dst_ip,
            src_port,
            dst_port,
            bytes: 128,
            direction,
            pid_hint: None,
            process_name_hint: None,
        }
    }

    #[test]
    fn parses_proc_net_tcp_and_tcp6_ipv4_mapped_lines() {
        let proc_tcp = "\
  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 0100007F:C350 0100007F:1E45 01 00000000:00000000 00:00000000 00000000  1000        0 234567 1 0000000000000000 20 4 30 10 -1
   1: 3201000A:0016 2A7100CB:D431 01 00000000:00000000 00:00000000 00000000     0        0 345678 1 0000000000000000 20 4 30 10 -1
   2: 00000000:0016 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 111111 1 0000000000000000 100 0 0 10 0
";
        let v4_entries = parse_proc_net_tcp_table(proc_tcp, false);
        assert_eq!(v4_entries.len(), 3);
        assert_eq!(
            v4_entries[0],
            ProcTcpEntry {
                local_ip: IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1)),
                local_port: 50000, // 0xC350
                remote_ip: IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1)),
                remote_port: 7749, // 0x1E45
                state: TCP_ESTABLISHED_STATE,
                inode: 234567,
            }
        );
        assert_eq!(
            v4_entries[1],
            ProcTcpEntry {
                local_ip: IpAddr::V4(Ipv4Addr::new(10, 0, 1, 50)), // 3201000A LE
                local_port: 22,                                    // 0x0016
                remote_ip: IpAddr::V4(Ipv4Addr::new(203, 0, 113, 42)), // 2A7100CB LE
                remote_port: 54321,                                // 0xD431
                state: TCP_ESTABLISHED_STATE,
                inode: 345678,
            }
        );
        assert_eq!(v4_entries[2].state, 0x0A);

        // /proc/net/tcp6: IPv4-mapped IPv6 ::ffff:10.0.1.50:22 <-> ::ffff:203.0.113.42:54321
        // and ::1 loopback
        let proc_tcp6 = "\
  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 0000000000000000FFFF00003201000A:0016 0000000000000000FFFF00002A7100CB:D431 01 00000000:00000000 00:00000000 00000000     0        0 999001 1 0000000000000000 20 4 30 10 -1
   1: 00000000000000000000000001000000:C351 00000000000000000000000001000000:1E45 01 00000000:00000000 00:00000000 00000000  1000        0 999002 1 0000000000000000 20 4 30 10 -1
   2: 00000000000000000000000000000000:0016 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 999003 1 0000000000000000 100 0 0 10 0
";
        let v6_entries = parse_proc_net_tcp_table(proc_tcp6, true);
        assert_eq!(v6_entries.len(), 3);
        assert_eq!(
            ip_to_ipv4(v6_entries[0].local_ip),
            Some(Ipv4Addr::new(10, 0, 1, 50))
        );
        assert_eq!(
            ip_to_ipv4(v6_entries[0].remote_ip),
            Some(Ipv4Addr::new(203, 0, 113, 42))
        );
        assert_eq!(v6_entries[0].local_port, 22);
        assert_eq!(v6_entries[0].remote_port, 54321);
        assert_eq!(v6_entries[0].inode, 999001);
        assert!(is_loopback_ip(v6_entries[1].local_ip));
        assert!(is_loopback_ip(v6_entries[1].remote_ip));

        // Combined loopback inode lookup + external IPv4 flow extraction
        let mut all_entries = v4_entries;
        all_entries.extend(v6_entries);
        assert_eq!(find_loopback_client_inode(&all_entries, 7749, 50000), Some(234567));
        assert_eq!(find_loopback_client_inode(&all_entries, 7749, 50001), Some(999002));
        assert_eq!(find_loopback_client_inode(&all_entries, 7749, 60000), None);

        let owned_inodes: HashSet<u64> = [234567, 999001, 999002, 999003, 111111].into_iter().collect();
        let flows = extract_external_ipv4_flows_for_inodes(&all_entries, &owned_inodes);
        // Only the ESTABLISHED non-loopback IPv4-mapped socket (999001) should be returned;
        // loopback sockets (234567, 999002) and LISTEN sockets (111111, 999003) are ignored.
        assert_eq!(flows, vec![(22, Ipv4Addr::new(203, 0, 113, 42), 54321)]);
    }

    #[test]
    fn parses_proc_status_ppid_and_socket_links_and_sshd_comm() {
        let status = "Name:\tsshd-session\nState:\tS (sleeping)\nPid:\t2002\nPPid:\t2001\n";
        assert_eq!(parse_ppid_from_proc_status(status), Some(2001));
        assert_eq!(parse_ppid_from_proc_status("PPid:\t1\n"), None);
        assert_eq!(parse_socket_inode_link("socket:[999001]"), Some(999001));
        assert_eq!(parse_socket_inode_link("pipe:[12345]"), None);
        assert!(is_sshd_comm("sshd\n"));
        assert!(is_sshd_comm("sshd-session\n"));
        assert!(!is_sshd_comm("systemd\n"));
    }

    #[test]
    fn should_exclude_packet_matches_only_exact_observer_tcp_flow() {
        let server_ip = Ipv4Addr::new(10, 0, 1, 50);
        let company_ip = Ipv4Addr::new(203, 0, 113, 42);
        let other_ip = Ipv4Addr::new(198, 51, 100, 9);

        let mut excluded: HashMap<ExcludedFlowKey, usize> = HashMap::new();
        excluded.insert((22, company_ip, 54321), 1);

        // Exact tunnel SSH flow (Outbound and Inbound) MUST be excluded
        let tunnel_out = make_raw_packet(
            ProtocolKind::Tcp,
            PacketDirection::Outbound,
            server_ip,
            22,
            company_ip,
            54321,
        );
        let tunnel_in = make_raw_packet(
            ProtocolKind::Tcp,
            PacketDirection::Inbound,
            server_ip,
            22,
            company_ip,
            54321,
        );
        assert!(should_exclude_packet(&tunnel_out, &excluded));
        assert!(should_exclude_packet(&tunnel_in, &excluded));

        // HTTPS (443) and HTTP (80) from the SAME company IP MUST NOT be excluded
        let https_same_ip = make_raw_packet(
            ProtocolKind::Https,
            PacketDirection::Inbound,
            server_ip,
            443,
            company_ip,
            54321,
        );
        let http_same_ip = make_raw_packet(
            ProtocolKind::Tcp,
            PacketDirection::Inbound,
            server_ip,
            80,
            company_ip,
            54321,
        );
        assert!(!should_exclude_packet(&https_same_ip, &excluded));
        assert!(!should_exclude_packet(&http_same_ip, &excluded));

        // Another separate SSH session from the SAME company IP (different remote_port) MUST NOT be excluded
        let other_ssh = make_raw_packet(
            ProtocolKind::Tcp,
            PacketDirection::Inbound,
            server_ip,
            22,
            company_ip,
            60000,
        );
        assert!(!should_exclude_packet(&other_ssh, &excluded));

        // Same ports from a different remote IP MUST NOT be excluded
        let other_client = make_raw_packet(
            ProtocolKind::Tcp,
            PacketDirection::Inbound,
            server_ip,
            22,
            other_ip,
            54321,
        );
        assert!(!should_exclude_packet(&other_client, &excluded));

        // Non-TCP protocols (UDP / DNS / ICMP) with matching tuple MUST NOT be excluded
        let udp_pkt = make_raw_packet(
            ProtocolKind::Udp,
            PacketDirection::Outbound,
            server_ip,
            22,
            company_ip,
            54321,
        );
        let icmp_pkt = make_raw_packet(
            ProtocolKind::Icmp,
            PacketDirection::Outbound,
            server_ip,
            22,
            company_ip,
            54321,
        );
        assert!(!should_exclude_packet(&udp_pkt, &excluded));
        assert!(!should_exclude_packet(&icmp_pkt, &excluded));

        // If a Direct WS/SSH tunnel runs on TCP port 443 (classified as ProtocolKind::Https),
        // registering that exact 4-tuple excludes ONLY that flow.
        excluded.insert((443, company_ip, 55555), 1);
        let tunnel_443 = make_raw_packet(
            ProtocolKind::Https,
            PacketDirection::Outbound,
            server_ip,
            443,
            company_ip,
            55555,
        );
        assert!(should_exclude_packet(&tunnel_443, &excluded));
        assert!(!should_exclude_packet(&https_same_ip, &excluded));
    }

    #[test]
    fn excluded_flow_guard_ref_counts_and_cleans_up_on_drop() {
        let flows: ExcludedFlows = Arc::new(RwLock::new(HashMap::new()));
        let key_a: ExcludedFlowKey = (22, Ipv4Addr::new(203, 0, 113, 42), 54321);
        let key_b: ExcludedFlowKey = (7749, Ipv4Addr::new(198, 51, 100, 7), 41234);

        // Duplicate keys in a single guard are deduplicated to ref-count 1
        let guard1 = ExcludedFlowGuard::register(Arc::clone(&flows), vec![key_a, key_a, key_b]);
        assert_eq!(flows.read().get(&key_a).copied(), Some(1));
        assert_eq!(flows.read().get(&key_b).copied(), Some(1));

        // Overlapping connection increments ref-count for shared flow key_a
        let guard2 = ExcludedFlowGuard::register(Arc::clone(&flows), vec![key_a]);
        assert_eq!(flows.read().get(&key_a).copied(), Some(2));
        assert_eq!(flows.read().get(&key_b).copied(), Some(1));

        // Dropping guard1 removes key_b and decrements key_a back to 1
        drop(guard1);
        assert_eq!(flows.read().get(&key_a).copied(), Some(1));
        assert!(!flows.read().contains_key(&key_b));

        // Dropping guard2 removes key_a completely
        drop(guard2);
        assert!(flows.read().is_empty());
    }

    #[test]
    fn resolve_observer_flows_handles_direct_ws_ipv4_and_v4_mapped_v6() {
        let direct_v4 = SocketAddr::new(IpAddr::V4(Ipv4Addr::new(203, 0, 113, 42)), 51234);
        assert_eq!(
            resolve_observer_flows(Some(7749), direct_v4),
            vec![(7749, Ipv4Addr::new(203, 0, 113, 42), 51234)]
        );

        let mapped_v6 = SocketAddr::new(
            IpAddr::V6(Ipv4Addr::new(203, 0, 113, 42).to_ipv6_mapped()),
            51235,
        );
        assert_eq!(
            resolve_observer_flows(Some(7749), mapped_v6),
            vec![(7749, Ipv4Addr::new(203, 0, 113, 42), 51235)]
        );

        assert!(resolve_observer_flows(None, direct_v4).is_empty());
    }

    #[tokio::test]
    async fn websocket_agent_file_transfer_end_to_end_and_sandbox() {
        let root = std::env::temp_dir().join(format!(
            "prism-agent-ft-test-{}-{}",
            std::process::id(),
            now_epoch_ms()
        ));
        std::fs::create_dir_all(&root).unwrap();

        let (addr, state) =
            spawn_test_agent_with_fs(true, true, Some(root.clone()), "ft-secret").await;

        let mut req = format!("ws://{addr}/").into_client_request().unwrap();
        req.headers_mut()
            .insert("Authorization", HeaderValue::from_static("Bearer ft-secret"));
        let (mut ws, _) = connect_async(req).await.expect("WS connect succeeds");

        // 1. Handshake advertises allow_file_transfer = true
        let Message::Text(hs_txt) = ws.next().await.unwrap().unwrap() else {
            panic!("expected handshake");
        };
        assert!(matches!(
            serde_json::from_str::<AgentServerMessage>(&hs_txt).unwrap(),
            AgentServerMessage::Handshake {
                allow_file_transfer: true,
                ..
            }
        ));

        async fn next_non_tick(
            ws: &mut tokio_tungstenite::WebSocketStream<
                tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
            >,
        ) -> Message {
            loop {
                let msg = ws.next().await.unwrap().unwrap();
                if let Message::Text(ref t) = msg {
                    if let Ok(AgentServerMessage::Tick { .. }) = serde_json::from_str(t) {
                        continue;
                    }
                }
                return msg;
            }
        }

        // 2. CreateDir inside sandbox succeeds
        let mkdir = AgentClientMessage::CreateDir {
            request_id: "r1".to_string(),
            parent_path: root.to_string_lossy().into_owned(),
            name: "inbox".to_string(),
        };
        ws.send(Message::Text(serde_json::to_string(&mkdir).unwrap()))
            .await
            .unwrap();
        let Message::Text(mk_txt) = next_non_tick(&mut ws).await else {
            panic!("expected CreateDirResult");
        };
        let AgentServerMessage::CreateDirResult { ok, entry, .. } =
            serde_json::from_str(&mk_txt).unwrap()
        else {
            panic!("unexpected msg: {mk_txt}");
        };
        assert!(ok);
        let inbox_path = entry.unwrap().path;

        // 3. Traversal outside --file-root is rejected
        let bad_ls = AgentClientMessage::ListDir {
            request_id: "r2".to_string(),
            path: Some("../../..".to_string()),
        };
        ws.send(Message::Text(serde_json::to_string(&bad_ls).unwrap()))
            .await
            .unwrap();
        let Message::Text(bad_txt) = next_non_tick(&mut ws).await else {
            panic!("expected ListDirResult");
        };
        assert!(matches!(
            serde_json::from_str::<AgentServerMessage>(&bad_txt).unwrap(),
            AgentServerMessage::ListDirResult { ok: false, .. }
        ));

        // 4. Chunked binary upload + SHA-256 verification
        let payload = b"0123456789abcdef-network-prism-upload-chunk! ".repeat(512);
        let expected_sha = prism_core::transfer::sha256_hex(&payload);
        let up_start = AgentClientMessage::UploadStart {
            request_id: "r3".to_string(),
            transfer_id: "tx-up-1".to_string(),
            remote_dir: inbox_path.clone(),
            file_name: "bundle.bin".to_string(),
            total_bytes: payload.len() as u64,
            conflict_policy: FileConflictPolicy::Overwrite,
        };
        ws.send(Message::Text(serde_json::to_string(&up_start).unwrap()))
            .await
            .unwrap();
        let Message::Text(ready_txt) = next_non_tick(&mut ws).await else {
            panic!("expected UploadReady");
        };
        let AgentServerMessage::UploadReady {
            ok,
            resolved_remote_path,
            ..
        } = serde_json::from_str(&ready_txt).unwrap()
        else {
            panic!("unexpected msg: {ready_txt}");
        };
        assert!(ok);
        let remote_file_path = resolved_remote_path.unwrap();

        let frame = encode_file_chunk_frame("tx-up-1", 1, &payload).unwrap();
        ws.send(Message::Binary(frame)).await.unwrap();
        let Message::Text(ack_txt) = next_non_tick(&mut ws).await else {
            panic!("expected TransferAck");
        };
        assert!(matches!(
            serde_json::from_str::<AgentServerMessage>(&ack_txt).unwrap(),
            AgentServerMessage::TransferAck { seq: 1, .. }
        ));

        let finish = AgentClientMessage::UploadFinish {
            request_id: "r4".to_string(),
            transfer_id: "tx-up-1".to_string(),
            sha256: expected_sha.clone(),
        };
        ws.send(Message::Text(serde_json::to_string(&finish).unwrap()))
            .await
            .unwrap();
        let Message::Text(done_txt) = next_non_tick(&mut ws).await else {
            panic!("expected TransferDone");
        };
        assert!(matches!(
            serde_json::from_str::<AgentServerMessage>(&done_txt).unwrap(),
            AgentServerMessage::TransferDone { ok: true, .. }
        ));
        assert_eq!(std::fs::read(&remote_file_path).unwrap(), payload);

        // 5. Chunked binary download back from agent
        let dl_start = AgentClientMessage::DownloadStart {
            request_id: "r5".to_string(),
            transfer_id: "tx-dl-1".to_string(),
            remote_path: remote_file_path,
            chunk_size: 16 * 1024,
        };
        ws.send(Message::Text(serde_json::to_string(&dl_start).unwrap()))
            .await
            .unwrap();
        let mut downloaded = Vec::new();
        let got_done_sha;
        loop {
            match next_non_tick(&mut ws).await {
                Message::Text(txt) => match serde_json::from_str::<AgentServerMessage>(&txt).unwrap() {
                    AgentServerMessage::DownloadReady { ok, .. } => assert!(ok),
                    AgentServerMessage::TransferDone { ok, sha256, .. } => {
                        assert!(ok);
                        got_done_sha = sha256;
                        break;
                    }
                    _ => {}
                },
                Message::Binary(bin) => {
                    let (tid, seq, data) = decode_file_chunk_frame(&bin).unwrap();
                    assert_eq!(tid, "tx-dl-1");
                    downloaded.extend_from_slice(data);
                    let ack = AgentClientMessage::TransferAck {
                        transfer_id: "tx-dl-1".to_string(),
                        seq,
                        received_bytes: downloaded.len() as u64,
                    };
                    ws.send(Message::Text(serde_json::to_string(&ack).unwrap()))
                        .await
                        .unwrap();
                }
                _ => {}
            }
        }
        assert_eq!(downloaded, payload);
        assert_eq!(got_done_sha.as_deref(), Some(expected_sha.as_str()));

        // 6. Agent started with --disable-file-transfer refuses ListDir
        let (addr2, state2) = spawn_test_agent_with_fs(true, false, None, "no-ft").await;
        let mut req2 = format!("ws://{addr2}/").into_client_request().unwrap();
        req2.headers_mut()
            .insert("Authorization", HeaderValue::from_static("Bearer no-ft"));
        let (mut ws2, _) = connect_async(req2).await.unwrap();
        let Message::Text(hs2) = ws2.next().await.unwrap().unwrap() else {
            panic!("expected handshake");
        };
        assert!(matches!(
            serde_json::from_str::<AgentServerMessage>(&hs2).unwrap(),
            AgentServerMessage::Handshake {
                allow_file_transfer: false,
                ..
            }
        ));
        let ls2 = AgentClientMessage::ListDir {
            request_id: "r6".to_string(),
            path: None,
        };
        ws2.send(Message::Text(serde_json::to_string(&ls2).unwrap()))
            .await
            .unwrap();
        let Message::Text(ls2_txt) = next_non_tick(&mut ws2).await else {
            panic!("expected ListDirResult");
        };
        assert!(matches!(
            serde_json::from_str::<AgentServerMessage>(&ls2_txt).unwrap(),
            AgentServerMessage::ListDirResult { ok: false, .. }
        ));

        state.shutdown_cleanup();
        state2.shutdown_cleanup();
        let _ = std::fs::remove_dir_all(&root);
    }
}
