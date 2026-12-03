use crate::aggregator::{spawn_aggregator_loop_with_sink, BatchSink};
use crate::capture::mock::lookup_mock_hostname;
use crate::capture::raw_socket::detect_local_ipv4s;
use crate::capture::CancelSignal;
use crate::control::is_protected_pid;
use crate::firewall::{new_blocked_ip_map, validate_blockable_ip, BlockedIpEntry, BlockedIpMap};
use crate::mapper::{HostResolver, ProcessMapper};
use crate::models::{
    now_epoch_ms, BlockIpResultDto, BlockedIpDto, DeployAgentResultDto, HostConnectionHealth,
    HostInfoDto, HostOs, HostTransportMode, KillProcessResultDto, PacketDirection, PacketTickBatch,
    ProtocolKind, RawPacketMeta, RegisterHostRequestDto, RemoteAgentStatus, SshAuthMode,
    SshTunnelConfigDto, LOCAL_HOST_ID,
};
use futures_util::{SinkExt, StreamExt};
use parking_lot::{Mutex, RwLock};
use prism_core::protocol::{AgentClientMessage, AgentServerMessage};
use rand::rngs::StdRng;
use rand::{Rng, SeedableRng};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::net::Ipv4Addr;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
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
const EXPECTED_AGENT_VERSION: &str = env!("CARGO_PKG_VERSION");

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

struct ActiveRemoteConn {
    generation: u64,
    cancel: CancelSignal,
    outbound_tx: mpsc::Sender<AgentClientMessage>,
    pending: Arc<Mutex<HashMap<String, oneshot::Sender<AgentServerMessage>>>>,
    ssh_child: Arc<tokio::sync::Mutex<Option<tokio::process::Child>>>,
    ssh_task: Arc<tokio::sync::Mutex<Option<tokio::task::JoinHandle<()>>>>,
}

struct DemoGalaxyState {
    own_ip: Ipv4Addr,
    processes: Vec<(u32, &'static str)>,
    killed_pids: Arc<RwLock<HashSet<u32>>>,
    blocked_ips: BlockedIpMap,
    evict_queue: Arc<Mutex<Vec<u32>>>,
    evict_ip_queue: Arc<Mutex<Vec<Ipv4Addr>>>,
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

pub struct HostHub {
    hosts: Arc<RwLock<HashMap<String, HostRecord>>>,
    host_order: Arc<RwLock<Vec<String>>>,
    active_conns: Arc<RwLock<HashMap<String, Arc<ActiveRemoteConn>>>>,
    demo_galaxies: Arc<RwLock<HashMap<String, Arc<DemoGalaxyState>>>>,
    channel_slot: Arc<RwLock<Option<Channel<PacketTickBatch>>>>,
    app_handle: Arc<RwLock<Option<AppHandle>>>,
    persistence_path: RwLock<Option<PathBuf>>,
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

        Self {
            hosts: Arc::new(RwLock::new(hosts)),
            host_order: Arc::new(RwLock::new(vec![LOCAL_HOST_ID.to_string()])),
            active_conns: Arc::new(RwLock::new(HashMap::new())),
            demo_galaxies: Arc::new(RwLock::new(HashMap::new())),
            channel_slot,
            app_handle: Arc::new(RwLock::new(None)),
            persistence_path: RwLock::new(None),
            next_seq: AtomicU64::new(1),
        }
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
            if rec.auto_connect && !is_password_ssh {
                auto_connect_ids.push(rec.host_id.clone());
            }
            let expected_agent_version = if rec.os == HostOs::Linux
                && rec.transport == HostTransportMode::SshTunnel
            {
                Some(EXPECTED_AGENT_VERSION.to_string())
            } else {
                None
            };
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
                message: if is_password_ssh {
                    Some("세션 재시작됨 · SSH 비밀번호 입력 후 연결하세요.".to_string())
                } else {
                    None
                },
                ssh_password_cached: false,
                is_demo: false,
                agent_status: RemoteAgentStatus::Unknown,
                remote_agent_version: None,
                expected_agent_version,
            };
            order.push(rec.host_id.clone());
            hosts.insert(
                rec.host_id,
                HostRecord {
                    info,
                    token: rec.token,
                    ssh_password: None,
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
                .map(|rec| PersistedHostRecord {
                    host_id: rec.info.host_id.clone(),
                    label: rec.info.label.clone(),
                    os: rec.info.os,
                    transport: rec.info.transport,
                    endpoint: rec.info.endpoint.clone(),
                    ssh_config: rec.info.ssh_config.clone(),
                    token: rec.token.clone(),
                    slot: rec.slot.unwrap_or(0),
                    auto_connect: rec.auto_connect,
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

        if info.os == HostOs::Linux
            && info.transport == HostTransportMode::SshTunnel
            && !req.auto_connect
        {
            if let Some(ssh_cfg) = info.ssh_config.clone() {
                let has_creds =
                    ssh_cfg.auth_mode == SshAuthMode::Key || ssh_password_for_probe.is_some();
                if has_creds {
                    if let Ok(rt) = tokio::runtime::Handle::try_current() {
                        let hosts_ref = Arc::clone(&self.hosts);
                        let order_ref = Arc::clone(&self.host_order);
                        let app_handle = Arc::clone(&self.app_handle);
                        let hid = info.host_id.clone();
                        rt.spawn(async move {
                            let probe_res = match ssh_cfg.auth_mode {
                                SshAuthMode::Key => {
                                    ssh_key_exec(&ssh_cfg, REMOTE_AGENT_PROBE_CMD).await
                                }
                                SshAuthMode::Password => {
                                    let Some(pw) = ssh_password_for_probe.as_deref() else {
                                        return;
                                    };
                                    match connect_russh_password_session(&ssh_cfg, pw).await {
                                        Ok(session) => {
                                            let res =
                                                russh_exec(&session, REMOTE_AGENT_PROBE_CMD).await;
                                            let _ = session
                                                .disconnect(
                                                    russh::Disconnect::ByApplication,
                                                    "",
                                                    "en",
                                                )
                                                .await;
                                            res
                                        }
                                        Err((_, msg)) => Err(msg),
                                    }
                                }
                            };
                            if let Ok(out) = probe_res {
                                let (status, ver) =
                                    parse_remote_agent_probe(&out, EXPECTED_AGENT_VERSION);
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
                }
            }
        }

        Ok(info)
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

        let record = {
            let mut hosts = self.hosts.write();
            let rec = hosts
                .get_mut(host_id)
                .ok_or_else(|| format!("Unknown host '{host_id}'"))?;

            if let Some(pw) = ssh_password.filter(|p| !p.is_empty()) {
                rec.ssh_password = Some(pw);
                rec.info.ssh_password_cached = true;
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
            rec.clone()
        };

        if record.is_demo {
            return Ok(record.info);
        }

        self.disconnect_host_internal(host_id).await;

        let generation = self.next_seq.fetch_add(1, Ordering::SeqCst);
        let cancel = CancelSignal::new();
        let (outbound_tx, outbound_rx) = mpsc::channel::<AgentClientMessage>(64);
        let pending = Arc::new(Mutex::new(HashMap::new()));
        let ssh_child = Arc::new(tokio::sync::Mutex::new(None));
        let ssh_task = Arc::new(tokio::sync::Mutex::new(None));

        let conn = Arc::new(ActiveRemoteConn {
            generation,
            cancel: cancel.clone(),
            outbound_tx,
            pending: Arc::clone(&pending),
            ssh_child: Arc::clone(&ssh_child),
            ssh_task: Arc::clone(&ssh_task),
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
        let channel_slot = Arc::clone(&self.channel_slot);
        let app_handle = Arc::clone(&self.app_handle);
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
                channel_slot,
                app_handle,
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

        let record = {
            let mut hosts = self.hosts.write();
            let rec = hosts
                .get_mut(host_id)
                .ok_or_else(|| format!("Unknown host '{host_id}'"))?;
            if let Some(pw) = ssh_password.filter(|p| !p.is_empty()) {
                rec.ssh_password = Some(pw);
                rec.info.ssh_password_cached = true;
            }
            rec.clone()
        };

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
        self.emit_hosts_snapshot();

        let (arch_raw, setcap_applied) = perform_remote_linux_agent_deploy(
            &app_snapshot,
            &cfg,
            record.ssh_password.as_deref(),
            host_id,
            &record.info.label,
            &record.token,
        )
        .await?;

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
            let info = HostInfoDto {
                host_id: host_id.to_string(),
                label: label.to_string(),
                os,
                transport: HostTransportMode::Direct,
                endpoint: None,
                ssh_config: None,
                host_ips: vec![own_ip.to_string()],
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
        let sink: BatchSink = Arc::new(move |batch| {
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

    async fn send_control_request(
        &self,
        conn: &Arc<ActiveRemoteConn>,
        request_id: String,
        msg: AgentClientMessage,
    ) -> Result<AgentServerMessage, String> {
        let (tx, rx) = oneshot::channel();
        conn.pending.lock().insert(request_id.clone(), tx);

        if conn.outbound_tx.send(msg).await.is_err() {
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
    mut outbound_rx: mpsc::Receiver<AgentClientMessage>,
    hosts: Arc<RwLock<HashMap<String, HostRecord>>>,
    host_order: Arc<RwLock<Vec<String>>>,
    active_conns: Arc<RwLock<HashMap<String, Arc<ActiveRemoteConn>>>>,
    channel_slot: Arc<RwLock<Option<Channel<PacketTickBatch>>>>,
    app_handle: Arc<RwLock<Option<AppHandle>>>,
    skip_agent_probe: bool,
) {
    let is_linux_ssh = record.info.transport == HostTransportMode::SshTunnel
        && record.info.os == HostOs::Linux
        && !record.is_demo;
    let mut attempted_401_overwrite = false;
    let mut skip_probe_this_iter = skip_agent_probe;

    let ws_stream = loop {
        let ws_url = match record.info.transport {
            HostTransportMode::Direct => match record.info.endpoint.as_deref() {
                Some(ep) => match normalize_ws_endpoint(ep) {
                    Ok(url) => url,
                    Err(e) => {
                        update_host_health(&hosts, &host_order, &app_handle, &host_id, HostConnectionHealth::Error, Some(e));
                        return;
                    }
                },
                None => {
                    update_host_health(
                        &hosts,
                        &host_order,
                        &app_handle,
                        &host_id,
                        HostConnectionHealth::Error,
                        Some("Missing endpoint".to_string()),
                    );
                    return;
                }
            },
            HostTransportMode::SshTunnel => {
                let Some(ssh_cfg) = record.info.ssh_config.clone() else {
                    update_host_health(
                        &hosts,
                        &host_order,
                        &app_handle,
                        &host_id,
                        HostConnectionHealth::Error,
                        Some("Missing SSH config".to_string()),
                    );
                    return;
                };

                let mut reused_session: Option<russh::client::Handle<PrismSshHandler>> = None;

                if is_linux_ssh && !skip_probe_this_iter {
                    update_host_health(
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
                                update_host_health(
                                    &hosts,
                                    &host_order,
                                    &app_handle,
                                    &host_id,
                                    HostConnectionHealth::AuthFailed,
                                    Some("SSH 비밀번호가 필요합니다.".to_string()),
                                );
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
                            update_host_health(
                                &hosts,
                                &host_order,
                                &app_handle,
                                &host_id,
                                health,
                                Some(msg),
                            );
                            cleanup_ssh_child(&conn).await;
                            return;
                        }
                    };

                    if conn.cancel.is_cancelled() {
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
                            update_host_agent_status(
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
                            update_host_agent_status(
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
                            return;
                        }
                        RemoteAgentStatus::Ready | RemoteAgentStatus::Unknown => {
                            update_host_agent_status(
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
                                update_host_health(
                                    &hosts,
                                    &host_order,
                                    &app_handle,
                                    &host_id,
                                    HostConnectionHealth::AuthFailed,
                                    Some("SSH 비밀번호가 필요합니다.".to_string()),
                                );
                                return;
                            };
                            start_russh_password_tunnel(&ssh_cfg, password, &conn).await
                        }
                    }
                };

                match tunnel_res {
                    Ok(local_port) => format!("ws://127.0.0.1:{local_port}"),
                    Err((health, msg)) => {
                        update_host_health(&hosts, &host_order, &app_handle, &host_id, health, Some(msg));
                        cleanup_ssh_child(&conn).await;
                        return;
                    }
                }
            }
        };

        if conn.cancel.is_cancelled() {
            cleanup_ssh_child(&conn).await;
            return;
        }

        let mut request = match ws_url.into_client_request() {
            Ok(r) => r,
            Err(e) => {
                update_host_health(
                    &hosts,
                    &host_order,
                    &app_handle,
                    &host_id,
                    HostConnectionHealth::Error,
                    Some(format!("Invalid WebSocket URL: {e}")),
                );
                cleanup_ssh_child(&conn).await;
                return;
            }
        };
        if let Ok(auth_val) = HeaderValue::from_str(&format!("Bearer {}", record.token)) {
            request.headers_mut().insert("Authorization", auth_val);
        }

        match connect_async(request).await {
            Ok((ws, _)) => break ws,
            Err(WsError::Http(resp)) if resp.status() == StatusCode::UNAUTHORIZED => {
                let can_overwrite = !attempted_401_overwrite
                    && is_linux_ssh
                    && record.info.ssh_config.as_ref().is_some_and(|cfg| {
                        cfg.auth_mode == SshAuthMode::Key || record.ssh_password.is_some()
                    });
                if can_overwrite {
                    attempted_401_overwrite = true;
                    cleanup_ssh_child(&conn).await;
                    update_host_health(
                        &hosts,
                        &host_order,
                        &app_handle,
                        &host_id,
                        HostConnectionHealth::Connecting,
                        Some("기존 Bearer 토큰 불일치(HTTP 401) 감지 — 원격 에이전트를 새 토큰으로 덮어쓰는 중...".to_string()),
                    );
                    let app_snapshot = app_handle.read().clone();
                    let ssh_cfg = record.info.ssh_config.as_ref().expect("checked above");
                    match perform_remote_linux_agent_deploy(
                        &app_snapshot,
                        ssh_cfg,
                        record.ssh_password.as_deref(),
                        &host_id,
                        &record.info.label,
                        &record.token,
                    )
                    .await
                    {
                        Ok(_) => {
                            update_host_agent_status(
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
                            continue;
                        }
                        Err(deploy_err) => {
                            update_host_health(
                                &hosts,
                                &host_order,
                                &app_handle,
                                &host_id,
                                HostConnectionHealth::AuthFailed,
                                Some(format!(
                                    "Bearer 토큰 불일치(HTTP 401) 후 원격 에이전트 자동 덮어쓰기 실패: {deploy_err}"
                                )),
                            );
                            return;
                        }
                    }
                } else {
                    update_host_health(
                        &hosts,
                        &host_order,
                        &app_handle,
                        &host_id,
                        HostConnectionHealth::AuthFailed,
                        Some("Bearer token authentication failed (HTTP 401)".to_string()),
                    );
                    cleanup_ssh_child(&conn).await;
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
                update_host_health(
                    &hosts,
                    &host_order,
                    &app_handle,
                    &host_id,
                    HostConnectionHealth::Error,
                    Some(msg),
                );
                cleanup_ssh_child(&conn).await;
                return;
            }
        }
    };

    let (mut ws_tx, mut ws_rx) = ws_stream.split();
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
                    Some(cmd) => {
                        if let Ok(json) = serde_json::to_string(&cmd) {
                            if ws_tx.send(Message::Text(json)).await.is_err() {
                                disconnect_reason = Some((HostConnectionHealth::Disconnected, "Send failed".to_string()));
                                break;
                            }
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
                                &conn,
                                &channel_slot,
                                &app_handle,
                            );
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
    cleanup_ssh_child(&conn).await;

    let is_still_current = {
        let mut conns = active_conns.write();
        if conns
            .get(&host_id)
            .is_some_and(|c| c.generation == conn.generation)
        {
            conns.remove(&host_id);
            true
        } else {
            false
        }
    };

    if is_still_current && !conn.cancel.is_cancelled() {
        if let Some((health, msg)) = disconnect_reason {
            update_host_health(&hosts, &host_order, &app_handle, &host_id, health, Some(msg));
        }
    }
}

fn handle_server_message(
    host_id: &str,
    msg: AgentServerMessage,
    hosts: &Arc<RwLock<HashMap<String, HostRecord>>>,
    host_order: &Arc<RwLock<Vec<String>>>,
    conn: &Arc<ActiveRemoteConn>,
    channel_slot: &Arc<RwLock<Option<Channel<PacketTickBatch>>>>,
    app_handle: &Arc<RwLock<Option<AppHandle>>>,
) {
    match msg {
        AgentServerMessage::Handshake {
            os,
            host_ips,
            simulated,
            allow_control,
            blocked_ips,
            ..
        } => {
            let updated = {
                let mut map = hosts.write();
                if let Some(rec) = map.get_mut(host_id) {
                    rec.info.os = os;
                    rec.info.host_ips = host_ips;
                    rec.info.simulated = simulated;
                    rec.info.allow_control = allow_control;
                    rec.info.health = HostConnectionHealth::Connected;
                    rec.info.message = None;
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
            batch.host_id = host_id.to_string();
            let maybe_ch = channel_slot.read().clone();
            if let Some(ch) = maybe_ch {
                let _ = ch.send(batch);
            }
        }
        AgentServerMessage::KillProcessResult { ref request_id, .. }
        | AgentServerMessage::BlockIpResult { ref request_id, .. }
        | AgentServerMessage::UnblockIpResult { ref request_id, .. }
        | AgentServerMessage::ClearBlockedIpsResult { ref request_id, .. } => {
            if let Some(tx) = conn.pending.lock().remove(request_id) {
                let _ = tx.send(msg);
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
    let remote_tmp = format!("/tmp/prism-agent.new.{}", std::process::id());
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
                );
                let out = russh_exec(&session, &cmd).await?;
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
) -> String {
    let q_tmp = shell_single_quote(remote_tmp);
    let q_host_id = shell_single_quote(host_id);
    let q_label = shell_single_quote(label);
    let q_listen = shell_single_quote(&format!("127.0.0.1:{remote_port}"));
    let q_token = shell_single_quote(token);
    let q_log = shell_single_quote(&format!("/tmp/prism-agent-{host_id}.log"));

    [
        "set -e".to_string(),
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
        "SETCAP_OK=0".to_string(),
        "if [ \"$(id -u)\" -eq 0 ]; then".to_string(),
        "  if setcap cap_net_raw,cap_net_admin,cap_dac_read_search,cap_sys_ptrace=eip \"$HOME/.local/bin/prism-agent\" >/dev/null 2>&1; then SETCAP_OK=1; fi".to_string(),
        "elif sudo -n true >/dev/null 2>&1; then".to_string(),
        "  if sudo -n setcap cap_net_raw,cap_net_admin,cap_dac_read_search,cap_sys_ptrace=eip \"$HOME/.local/bin/prism-agent\" >/dev/null 2>&1; then SETCAP_OK=1; fi".to_string(),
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
    let mut channel = session
        .channel_open_session()
        .await
        .map_err(|e| format!("SSH 세션 채널 열기 실패: {e}"))?;
    channel
        .exec(true, remote_cmd)
        .await
        .map_err(|e| format!("원격 명령 실행 실패: {e}"))?;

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
        );
        assert!(cmd.contains("'Prod'\\''Node'"));
        assert!(cmd.contains("'tok'\\''en'"));
        assert!(cmd.contains("127.0.0.1:7749"));
        assert!(!cmd.contains("pkill -f"));
        assert!(!cmd.contains("pgrep -f"));
        assert!(cmd.contains("/proc/[0-9]*"));
        assert!(cmd.contains("prism-agent"));
        assert!(cmd.contains("AGENT_PID=$!"));
        assert!(cmd.contains("kill -0 \"$AGENT_PID\""));
        assert!(cmd.contains("DEPLOY_OK:SETCAP=$SETCAP_OK"));
    }

    #[test]
    fn parse_remote_agent_probe_handles_all_cases() {
        assert_eq!(
            parse_remote_agent_probe("AGENT_STATUS:NOT_INSTALLED\n", "0.1.0"),
            (RemoteAgentStatus::NotInstalled, None)
        );
        assert_eq!(
            parse_remote_agent_probe("AGENT_STATUS:INSTALLED:prism-agent 0.1.0\n", "0.1.0"),
            (RemoteAgentStatus::Ready, Some("0.1.0".to_string()))
        );
        assert_eq!(
            parse_remote_agent_probe("AGENT_STATUS:INSTALLED:prism-agent 0.0.9\n", "0.1.0"),
            (RemoteAgentStatus::Outdated, Some("0.0.9".to_string()))
        );
        assert_eq!(
            parse_remote_agent_probe("AGENT_STATUS:INSTALLED:\n", "0.1.0"),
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

        // Valid password registration caches in memory only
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
            "SSH password must never be written to hosts.json"
        );

        // Reload in fresh HostHub -> password not cached, auto_connect skipped, connect without pw rejected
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

        let _ = std::fs::remove_dir_all(&dir);
    }
}
