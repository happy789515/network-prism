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
    now_epoch_ms, BlockIpResultDto, HostOs, KillProcessResultDto, PacketDirection, PacketTickBatch,
    ProtocolKind, RawPacketMeta, SimulationPreset,
};
use prism_core::protocol::{constant_time_eq, AgentClientMessage, AgentServerMessage};
use std::collections::{HashMap, HashSet};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::Arc;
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
}

impl From<CliPreset> for SimulationPreset {
    fn from(value: CliPreset) -> Self {
        match value {
            CliPreset::IdleOrbit => SimulationPreset::IdleOrbit,
            CliPreset::DailyBrowsing => SimulationPreset::DailyBrowsing,
            CliPreset::WarpDownload => SimulationPreset::WarpDownload,
            CliPreset::RadarSweep => SimulationPreset::RadarSweep,
            CliPreset::SupernovaStress => SimulationPreset::SupernovaStress,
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
    simulated: bool,
    host_ips: Vec<String>,
    bound_interface_ip: Option<Ipv4Addr>,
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
            blocked_ips,
        }
    }

    async fn handle_client_message(&self, msg: AgentClientMessage) -> AgentServerMessage {
        match msg {
            AgentClientMessage::Ping { timestamp_ms } => AgentServerMessage::Pong { timestamp_ms },
            AgentClientMessage::KillProcess { request_id, pid } => {
                let result = self.dispatch_kill_process(pid).await;
                AgentServerMessage::KillProcessResult { request_id, result }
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
                AgentServerMessage::BlockIpResult { request_id, result }
            }
            AgentClientMessage::UnblockIp { request_id, ip } => {
                let result = self.dispatch_unblock_ip(ip).await;
                AgentServerMessage::UnblockIpResult { request_id, result }
            }
            AgentClientMessage::ClearBlockedIps { request_id } => {
                let results = self.dispatch_clear_blocked_ips().await;
                AgentServerMessage::ClearBlockedIpsResult {
                    request_id,
                    results,
                }
            }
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
    let (reply_tx, mut reply_rx) = mpsc::channel::<AgentServerMessage>(64);

    let state_reader = Arc::clone(&state);
    let reader_task = tokio::spawn(async move {
        while let Some(msg_res) = ws_rx.next().await {
            match msg_res {
                Ok(Message::Text(text)) => {
                    if let Ok(client_msg) = serde_json::from_str::<AgentClientMessage>(&text) {
                        let reply = state_reader.handle_client_message(client_msg).await;
                        if reply_tx.send(reply).await.is_err() {
                            break;
                        }
                    }
                }
                Ok(Message::Close(_)) | Err(_) => break,
                _ => {}
            }
        }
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
                    Some(reply) => {
                        if let Ok(json) = serde_json::to_string(&reply) {
                            if ws_tx.send(Message::Text(json)).await.is_err() {
                                break;
                            }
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
    let state = AgentState::start(
        host_id.clone(),
        label.clone(),
        token,
        cli.mode,
        cli.preset.into(),
        allow_control,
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
        let state = AgentState::start(
            "test-agent".to_string(),
            "Test Agent".to_string(),
            token.to_string(),
            CliCaptureMode::Simulation,
            SimulationPreset::DailyBrowsing,
            allow_control,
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
}
