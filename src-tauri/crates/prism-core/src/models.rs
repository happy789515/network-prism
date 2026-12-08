use serde::{Deserialize, Serialize};
use std::net::Ipv4Addr;
use std::time::{SystemTime, UNIX_EPOCH};

pub const LOCAL_HOST_ID: &str = "local";

pub fn default_local_host_id() -> String {
    LOCAL_HOST_ID.to_string()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "UPPERCASE")]
pub enum ProtocolKind {
    Https,
    Tcp,
    Udp,
    Dns,
    Icmp,
}

impl ProtocolKind {
    pub fn classify_tcp(src_port: u16, dst_port: u16) -> Self {
        if src_port == 443 || dst_port == 443 {
            Self::Https
        } else if src_port == 53 || dst_port == 53 {
            Self::Dns
        } else {
            Self::Tcp
        }
    }

    pub fn classify_udp(src_port: u16, dst_port: u16) -> Self {
        if src_port == 443 || dst_port == 443 {
            Self::Https
        } else if src_port == 53 || dst_port == 53 {
            Self::Dns
        } else {
            Self::Udp
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PacketDirection {
    Inbound,
    Outbound,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CaptureMode {
    Simulation,
    Live,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SimulationPreset {
    IdleOrbit,
    DailyBrowsing,
    WarpDownload,
    RadarSweep,
    SupernovaStress,
    AnomalyBurst,
}

impl SimulationPreset {
    pub fn to_u8(self) -> u8 {
        match self {
            Self::IdleOrbit => 0,
            Self::DailyBrowsing => 1,
            Self::WarpDownload => 2,
            Self::RadarSweep => 3,
            Self::SupernovaStress => 4,
            Self::AnomalyBurst => 5,
        }
    }

    pub fn from_u8(v: u8) -> Self {
        match v {
            0 => Self::IdleOrbit,
            1 => Self::DailyBrowsing,
            2 => Self::WarpDownload,
            3 => Self::RadarSweep,
            4 => Self::SupernovaStress,
            5 => Self::AnomalyBurst,
            _ => Self::DailyBrowsing,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum CaptureHealth {
    Running,
    ElevationRequired,
    FallbackSimulation,
    Stopped,
    Error,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum HostOs {
    Windows,
    Linux,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum HostTransportMode {
    Direct,
    SshTunnel,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum HostConnectionHealth {
    Connected,
    Connecting,
    Disconnected,
    AuthFailed,
    Error,
    Simulated,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "kebab-case")]
pub enum SshAuthMode {
    #[default]
    Key,
    Password,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SshTunnelConfigDto {
    pub ssh_host: String,
    pub ssh_port: u16,
    pub ssh_user: String,
    #[serde(default)]
    pub auth_mode: SshAuthMode,
    pub identity_file: Option<String>,
    pub remote_agent_port: u16,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "kebab-case")]
pub enum RemoteAgentStatus {
    #[default]
    Unknown,
    NotInstalled,
    Outdated,
    Ready,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HostTopologyMetaDto {
    pub interface_name: Option<String>,
    pub subnet_cidr: Option<String>,
    pub subnet_mask: Option<String>,
    pub gateway_ip: Option<String>,
    pub parent_host_id: Option<String>,
    pub tunnel_via_host: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostInfoDto {
    pub host_id: String,
    pub label: String,
    pub os: HostOs,
    pub transport: HostTransportMode,
    pub endpoint: Option<String>,
    pub ssh_config: Option<SshTunnelConfigDto>,
    pub host_ips: Vec<String>,
    pub health: HostConnectionHealth,
    pub simulated: bool,
    pub allow_control: bool,
    pub galaxy_origin: [f32; 3],
    pub message: Option<String>,
    #[serde(default)]
    pub ssh_password_cached: bool,
    #[serde(default)]
    pub is_demo: bool,
    #[serde(default)]
    pub agent_status: RemoteAgentStatus,
    #[serde(default)]
    pub remote_agent_version: Option<String>,
    #[serde(default)]
    pub expected_agent_version: Option<String>,
    #[serde(default = "default_true")]
    pub auto_connect: bool,
    #[serde(default)]
    pub topology: Option<HostTopologyMetaDto>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum AnomalyKind {
    TrafficSpike,
    PortScanBurst,
    NewHostOutbound,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum AnomalySeverity {
    Warning,
    Critical,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AnomalyAlertDto {
    pub id: String,
    pub timestamp_ms: u64,
    pub host_id: String,
    pub host_label: String,
    pub kind: AnomalyKind,
    pub severity: AnomalySeverity,
    pub title: String,
    pub reason: String,
    pub remote_ip: Option<String>,
    pub hostname: Option<String>,
    pub pid: Option<u32>,
    pub process_name: Option<String>,
    pub metric_value: u64,
    pub acknowledged: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BackgroundSettingsDto {
    pub minimize_to_tray_on_close: bool,
    pub anomaly_notifications_enabled: bool,
    pub monitoring_paused: bool,
    pub unread_alert_count: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegisterHostRequestDto {
    pub label: String,
    pub os: HostOs,
    pub transport: HostTransportMode,
    pub endpoint: Option<String>,
    pub ssh_config: Option<SshTunnelConfigDto>,
    pub token: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ssh_password: Option<String>,
    #[serde(default = "default_true")]
    pub auto_connect: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateHostRequestDto {
    pub host_id: String,
    pub label: String,
    pub os: HostOs,
    pub transport: HostTransportMode,
    pub endpoint: Option<String>,
    pub ssh_config: Option<SshTunnelConfigDto>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub token: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ssh_password: Option<String>,
    #[serde(default = "default_true")]
    pub auto_connect: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessNodeDto {
    pub pid: u32,
    pub name: String,
    pub bytes_in_per_sec: u64,
    pub bytes_out_per_sec: u64,
    pub total_bytes: u64,
    pub active_connections: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteStarDto {
    pub ip: String,
    pub hostname: Option<String>,
    pub subnet_group: String,
    pub primary_protocol: ProtocolKind,
    pub bytes_per_sec: u64,
    pub total_bytes: u64,
    pub packet_count: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PhotonSpawnDto {
    pub pid: u32,
    pub process_name: String,
    pub remote_ip: String,
    pub protocol: ProtocolKind,
    pub direction: PacketDirection,
    pub bytes: u32,
    pub weight: u32,
    #[serde(default)]
    pub absorbed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedHostPatchDto {
    pub ip: String,
    pub hostname: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TickSummaryDto {
    pub timestamp_ms: u64,
    pub packets_per_sec: u64,
    pub bytes_in_per_sec: u64,
    pub bytes_out_per_sec: u64,
    pub active_processes: u32,
    pub active_remote_stars: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PacketTickBatch {
    #[serde(default = "default_local_host_id")]
    pub host_id: String,
    pub seq: u64,
    pub summary: TickSummaryDto,
    pub processes: Vec<ProcessNodeDto>,
    pub remote_stars: Vec<RemoteStarDto>,
    pub photons: Vec<PhotonSpawnDto>,
    pub resolved_hosts: Vec<ResolvedHostPatchDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureStatusDto {
    pub mode: CaptureMode,
    pub health: CaptureHealth,
    pub preset: SimulationPreset,
    pub is_admin: bool,
    pub bound_interface_ip: Option<String>,
    pub message: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KillProcessResultDto {
    #[serde(default = "default_local_host_id")]
    pub host_id: String,
    pub pid: u32,
    pub process_name: Option<String>,
    pub success: bool,
    pub simulated: bool,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BlockedIpDto {
    #[serde(default = "default_local_host_id")]
    pub host_id: String,
    pub ip: String,
    pub hostname: Option<String>,
    pub subnet_group: String,
    pub primary_protocol: ProtocolKind,
    pub blocked_at_ms: u64,
    pub simulated: bool,
    pub absorbed_packets: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BlockIpResultDto {
    #[serde(default = "default_local_host_id")]
    pub host_id: String,
    pub ip: String,
    pub hostname: Option<String>,
    pub success: bool,
    pub simulated: bool,
    pub blocked: bool,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeployAgentResultDto {
    pub host_id: String,
    pub ok: bool,
    pub arch: Option<String>,
    pub setcap_applied: bool,
    pub message: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TransferTransport {
    Agent,
    Sftp,
    Demo,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TransferDirection {
    Upload,
    Download,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TransferStatus {
    Queued,
    Transferring,
    Verifying,
    Completed,
    Failed,
    Cancelled,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum FileConflictPolicy {
    #[default]
    Overwrite,
    Rename,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RemoteFileEntryDto {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub size: u64,
    pub modified_ms: Option<u64>,
    pub readonly: bool,
    pub permissions: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RemoteDirListingDto {
    pub host_id: String,
    pub transport: TransferTransport,
    pub current_path: String,
    pub parent_path: Option<String>,
    pub separator: String,
    pub entries: Vec<RemoteFileEntryDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalDriveDto {
    pub label: String,
    pub path: String,
    pub kind: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalDirListingDto {
    pub current_path: String,
    pub parent_path: Option<String>,
    pub separator: String,
    pub drives: Vec<LocalDriveDto>,
    pub entries: Vec<RemoteFileEntryDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferJobDto {
    pub transfer_id: String,
    pub host_id: String,
    pub host_label: String,
    pub transport: TransferTransport,
    pub direction: TransferDirection,
    pub file_name: String,
    pub local_path: String,
    pub remote_path: String,
    pub total_bytes: u64,
    pub transferred_bytes: u64,
    pub bytes_per_sec: u64,
    pub eta_seconds: Option<f64>,
    pub status: TransferStatus,
    pub error: Option<String>,
    pub sha256: Option<String>,
    pub started_at_ms: u64,
    pub updated_at_ms: u64,
}

/// Header-only packet metadata emitted by any PacketSource implementation.
/// Strictly excludes all L5+ application payload bytes (Rule 3).
#[derive(Debug, Clone)]
pub struct RawPacketMeta {
    pub timestamp_ms: u64,
    pub protocol: ProtocolKind,
    pub src_ip: Ipv4Addr,
    pub dst_ip: Ipv4Addr,
    pub src_port: u16,
    pub dst_port: u16,
    pub bytes: u32,
    pub direction: PacketDirection,
    pub pid_hint: Option<u32>,
    pub process_name_hint: Option<String>,
}

impl RawPacketMeta {
    pub fn remote_ip(&self) -> Ipv4Addr {
        match self.direction {
            PacketDirection::Outbound => self.dst_ip,
            PacketDirection::Inbound => self.src_ip,
        }
    }

    pub fn local_port(&self) -> u16 {
        match self.direction {
            PacketDirection::Outbound => self.src_port,
            PacketDirection::Inbound => self.dst_port,
        }
    }
}

pub fn subnet_group_16(ip: Ipv4Addr) -> String {
    let [a, b, _, _] = ip.octets();
    format!("{a}.{b}.0.0/16")
}

pub fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn serde_enums_match_typescript_contract() {
        assert_eq!(serde_json::to_string(&ProtocolKind::Https).unwrap(), "\"HTTPS\"");
        assert_eq!(serde_json::to_string(&ProtocolKind::Tcp).unwrap(), "\"TCP\"");
        assert_eq!(serde_json::to_string(&ProtocolKind::Udp).unwrap(), "\"UDP\"");
        assert_eq!(serde_json::to_string(&ProtocolKind::Dns).unwrap(), "\"DNS\"");
        assert_eq!(serde_json::to_string(&ProtocolKind::Icmp).unwrap(), "\"ICMP\"");

        assert_eq!(serde_json::to_string(&PacketDirection::Inbound).unwrap(), "\"inbound\"");
        assert_eq!(serde_json::to_string(&PacketDirection::Outbound).unwrap(), "\"outbound\"");

        assert_eq!(serde_json::to_string(&CaptureMode::Simulation).unwrap(), "\"simulation\"");
        assert_eq!(serde_json::to_string(&CaptureMode::Live).unwrap(), "\"live\"");

        assert_eq!(serde_json::to_string(&SimulationPreset::IdleOrbit).unwrap(), "\"idle-orbit\"");
        assert_eq!(serde_json::to_string(&SimulationPreset::DailyBrowsing).unwrap(), "\"daily-browsing\"");
        assert_eq!(serde_json::to_string(&SimulationPreset::WarpDownload).unwrap(), "\"warp-download\"");
        assert_eq!(serde_json::to_string(&SimulationPreset::RadarSweep).unwrap(), "\"radar-sweep\"");
        assert_eq!(serde_json::to_string(&SimulationPreset::SupernovaStress).unwrap(), "\"supernova-stress\"");
        assert_eq!(serde_json::to_string(&SimulationPreset::AnomalyBurst).unwrap(), "\"anomaly-burst\"");
        assert_eq!(SimulationPreset::AnomalyBurst.to_u8(), 5);
        assert_eq!(SimulationPreset::from_u8(5), SimulationPreset::AnomalyBurst);

        assert_eq!(serde_json::to_string(&CaptureHealth::Running).unwrap(), "\"running\"");
        assert_eq!(serde_json::to_string(&CaptureHealth::ElevationRequired).unwrap(), "\"elevation-required\"");
        assert_eq!(serde_json::to_string(&CaptureHealth::FallbackSimulation).unwrap(), "\"fallback-simulation\"");
        assert_eq!(serde_json::to_string(&CaptureHealth::Stopped).unwrap(), "\"stopped\"");
        assert_eq!(serde_json::to_string(&CaptureHealth::Error).unwrap(), "\"error\"");

        assert_eq!(serde_json::to_string(&HostOs::Linux).unwrap(), "\"linux\"");
        assert_eq!(serde_json::to_string(&HostOs::Windows).unwrap(), "\"windows\"");
        assert_eq!(serde_json::to_string(&HostTransportMode::Direct).unwrap(), "\"direct\"");
        assert_eq!(serde_json::to_string(&HostTransportMode::SshTunnel).unwrap(), "\"ssh-tunnel\"");
        assert_eq!(serde_json::to_string(&HostConnectionHealth::AuthFailed).unwrap(), "\"auth-failed\"");
    }

    #[test]
    fn packet_tick_batch_host_id_defaults_to_local() {
        let legacy = serde_json::json!({
            "seq": 1,
            "summary": {
                "timestampMs": 1000,
                "packetsPerSec": 10,
                "bytesInPerSec": 100,
                "bytesOutPerSec": 200,
                "activeProcesses": 1,
                "activeRemoteStars": 1
            },
            "processes": [],
            "remoteStars": [],
            "photons": [],
            "resolvedHosts": []
        });
        let batch: PacketTickBatch = serde_json::from_value(legacy).unwrap();
        assert_eq!(batch.host_id, LOCAL_HOST_ID);
    }

    #[test]
    fn kill_process_result_dto_serializes_camel_case() {
        let ok = KillProcessResultDto {
            host_id: "local".to_string(),
            pid: 14280,
            process_name: Some("chrome.exe".to_string()),
            success: true,
            simulated: true,
            message: "terminated".to_string(),
        };
        let json: serde_json::Value = serde_json::to_value(&ok).unwrap();
        assert_eq!(json["hostId"], "local");
        assert_eq!(json["pid"], 14280);
        assert_eq!(json["processName"], "chrome.exe");
        assert_eq!(json["success"], true);
        assert_eq!(json["simulated"], true);
        assert_eq!(json["message"], "terminated");
        assert!(json.get("process_name").is_none());

        let denied = KillProcessResultDto {
            host_id: "prod-linux".to_string(),
            pid: 4,
            process_name: None,
            success: false,
            simulated: false,
            message: "denied".to_string(),
        };
        let denied_json: serde_json::Value = serde_json::to_value(&denied).unwrap();
        assert_eq!(denied_json["processName"], serde_json::Value::Null);
        assert_eq!(denied_json["hostId"], "prod-linux");
    }

    #[test]
    fn blocked_ip_and_block_result_dtos_serialize_camel_case() {
        let blocked = BlockedIpDto {
            host_id: "local".to_string(),
            ip: "104.16.132.229".to_string(),
            hostname: Some("edge.cloudflare.net".to_string()),
            subnet_group: "104.16.0.0/16".to_string(),
            primary_protocol: ProtocolKind::Https,
            blocked_at_ms: 1_700_000_000_123,
            simulated: true,
            absorbed_packets: 19,
        };
        let blocked_json: serde_json::Value = serde_json::to_value(&blocked).unwrap();
        assert_eq!(blocked_json["hostId"], "local");
        assert_eq!(blocked_json["ip"], "104.16.132.229");
        assert_eq!(blocked_json["hostname"], "edge.cloudflare.net");
        assert_eq!(blocked_json["subnetGroup"], "104.16.0.0/16");
        assert_eq!(blocked_json["primaryProtocol"], "HTTPS");
        assert_eq!(blocked_json["blockedAtMs"], 1_700_000_000_123u64);
        assert_eq!(blocked_json["simulated"], true);
        assert_eq!(blocked_json["absorbedPackets"], 19);
        assert!(blocked_json.get("subnet_group").is_none());
        assert!(blocked_json.get("primary_protocol").is_none());
        assert!(blocked_json.get("blocked_at_ms").is_none());
        assert!(blocked_json.get("absorbed_packets").is_none());

        let result = BlockIpResultDto {
            host_id: "local".to_string(),
            ip: "104.16.132.229".to_string(),
            hostname: None,
            success: true,
            simulated: false,
            blocked: true,
            message: "blocked".to_string(),
        };
        let result_json: serde_json::Value = serde_json::to_value(&result).unwrap();
        assert_eq!(result_json["ip"], "104.16.132.229");
        assert_eq!(result_json["hostname"], serde_json::Value::Null);
        assert_eq!(result_json["success"], true);
        assert_eq!(result_json["simulated"], false);
        assert_eq!(result_json["blocked"], true);
        assert_eq!(result_json["message"], "blocked");
    }

    #[test]
    fn photon_spawn_dto_absorbed_serializes_and_defaults_false() {
        let absorbed_photon = PhotonSpawnDto {
            pid: 14280,
            process_name: "chrome.exe".to_string(),
            remote_ip: "104.16.132.229".to_string(),
            protocol: ProtocolKind::Https,
            direction: PacketDirection::Outbound,
            bytes: 64,
            weight: 1,
            absorbed: true,
        };
        let json: serde_json::Value = serde_json::to_value(&absorbed_photon).unwrap();
        assert_eq!(json["absorbed"], true);
        assert_eq!(json["remoteIp"], "104.16.132.229");

        let legacy_json = serde_json::json!({
            "pid": 14280,
            "processName": "chrome.exe",
            "remoteIp": "104.16.132.229",
            "protocol": "HTTPS",
            "direction": "outbound",
            "bytes": 128,
            "weight": 2
        });
        let parsed: PhotonSpawnDto = serde_json::from_value(legacy_json).unwrap();
        assert!(!parsed.absorbed);
    }

    #[test]
    fn ssh_auth_mode_serde_and_defaults() {
        assert_eq!(serde_json::to_string(&SshAuthMode::Key).unwrap(), "\"key\"");
        assert_eq!(serde_json::to_string(&SshAuthMode::Password).unwrap(), "\"password\"");

        let legacy_cfg = serde_json::json!({
            "sshHost": "10.0.0.2",
            "sshPort": 22,
            "sshUser": "ubuntu",
            "identityFile": null,
            "remoteAgentPort": 7749
        });
        let parsed: SshTunnelConfigDto = serde_json::from_value(legacy_cfg).unwrap();
        assert_eq!(parsed.auth_mode, SshAuthMode::Key);
    }

    #[test]
    fn host_info_dto_agent_status_serde_and_defaults() {
        let dto = HostInfoDto {
            host_id: "prod-1".to_string(),
            label: "Prod 1".to_string(),
            os: HostOs::Linux,
            transport: HostTransportMode::SshTunnel,
            endpoint: None,
            ssh_config: None,
            host_ips: vec![],
            health: HostConnectionHealth::Disconnected,
            simulated: false,
            allow_control: true,
            galaxy_origin: [290.0, 0.0, 0.0],
            message: None,
            ssh_password_cached: false,
            is_demo: false,
            agent_status: RemoteAgentStatus::NotInstalled,
            remote_agent_version: None,
            expected_agent_version: Some("0.1.0".to_string()),
            auto_connect: true,
            topology: Some(HostTopologyMetaDto {
                interface_name: Some("eth0".to_string()),
                subnet_cidr: Some("10.0.0.0/24".to_string()),
                subnet_mask: Some("255.255.255.0".to_string()),
                gateway_ip: Some("10.0.0.1".to_string()),
                parent_host_id: Some("local".to_string()),
                tunnel_via_host: Some("10.0.0.5:22".to_string()),
            }),
        };
        let json: serde_json::Value = serde_json::to_value(&dto).unwrap();
        assert_eq!(json["agentStatus"], "not-installed");
        assert_eq!(json["remoteAgentVersion"], serde_json::Value::Null);
        assert_eq!(json["expectedAgentVersion"], "0.1.0");
        assert_eq!(json["autoConnect"], true);
        assert_eq!(json["topology"]["interfaceName"], "eth0");
        assert_eq!(json["topology"]["subnetCidr"], "10.0.0.0/24");
        assert_eq!(json["topology"]["subnetMask"], "255.255.255.0");
        assert_eq!(json["topology"]["gatewayIp"], "10.0.0.1");
        assert_eq!(json["topology"]["parentHostId"], "local");
        assert_eq!(json["topology"]["tunnelViaHost"], "10.0.0.5:22");

        let legacy = serde_json::json!({
            "hostId": "legacy-1",
            "label": "Legacy",
            "os": "linux",
            "transport": "ssh-tunnel",
            "endpoint": null,
            "sshConfig": null,
            "hostIps": [],
            "health": "disconnected",
            "simulated": false,
            "allowControl": true,
            "galaxyOrigin": [0.0, 0.0, 0.0],
            "message": null
        });
        let parsed: HostInfoDto = serde_json::from_value(legacy).unwrap();
        assert_eq!(parsed.agent_status, RemoteAgentStatus::Unknown);
        assert_eq!(parsed.remote_agent_version, None);
        assert_eq!(parsed.expected_agent_version, None);
        assert!(parsed.auto_connect);
        assert_eq!(parsed.topology, None);
    }

    #[test]
    fn update_host_request_dto_serializes_camel_case() {
        let req = UpdateHostRequestDto {
            host_id: "prod-1".to_string(),
            label: "Prod 1".to_string(),
            os: HostOs::Linux,
            transport: HostTransportMode::SshTunnel,
            endpoint: None,
            ssh_config: Some(SshTunnelConfigDto {
                ssh_host: "10.0.0.5".to_string(),
                ssh_port: 22,
                ssh_user: "ubuntu".to_string(),
                auth_mode: SshAuthMode::Password,
                identity_file: None,
                remote_agent_port: 7749,
            }),
            token: Some("new-tok".to_string()),
            ssh_password: Some("pw".to_string()),
            auto_connect: false,
        };
        let json: serde_json::Value = serde_json::to_value(&req).unwrap();
        assert_eq!(json["hostId"], "prod-1");
        assert_eq!(json["sshConfig"]["sshHost"], "10.0.0.5");
        assert_eq!(json["token"], "new-tok");
        assert_eq!(json["sshPassword"], "pw");
        assert_eq!(json["autoConnect"], false);

        let minimal = serde_json::json!({
            "hostId": "prod-1",
            "label": "Prod 1 Renamed",
            "os": "linux",
            "transport": "direct",
            "endpoint": "ws://10.0.0.5:7749",
            "sshConfig": null
        });
        let parsed: UpdateHostRequestDto = serde_json::from_value(minimal).unwrap();
        assert_eq!(parsed.token, None);
        assert_eq!(parsed.ssh_password, None);
        assert!(parsed.auto_connect);
    }

    #[test]
    fn file_transfer_dtos_serialize_exact_camel_case_contract() {
        assert_eq!(serde_json::to_string(&TransferTransport::Agent).unwrap(), "\"agent\"");
        assert_eq!(serde_json::to_string(&TransferTransport::Sftp).unwrap(), "\"sftp\"");
        assert_eq!(serde_json::to_string(&TransferTransport::Demo).unwrap(), "\"demo\"");
        assert_eq!(serde_json::to_string(&TransferDirection::Upload).unwrap(), "\"upload\"");
        assert_eq!(serde_json::to_string(&TransferDirection::Download).unwrap(), "\"download\"");
        assert_eq!(serde_json::to_string(&TransferStatus::Queued).unwrap(), "\"queued\"");
        assert_eq!(serde_json::to_string(&TransferStatus::Transferring).unwrap(), "\"transferring\"");
        assert_eq!(serde_json::to_string(&TransferStatus::Verifying).unwrap(), "\"verifying\"");
        assert_eq!(serde_json::to_string(&TransferStatus::Completed).unwrap(), "\"completed\"");
        assert_eq!(serde_json::to_string(&TransferStatus::Failed).unwrap(), "\"failed\"");
        assert_eq!(serde_json::to_string(&TransferStatus::Cancelled).unwrap(), "\"cancelled\"");
        assert_eq!(serde_json::to_string(&FileConflictPolicy::Overwrite).unwrap(), "\"overwrite\"");
        assert_eq!(serde_json::to_string(&FileConflictPolicy::Rename).unwrap(), "\"rename\"");

        let entry = RemoteFileEntryDto {
            name: "access.log".to_string(),
            path: "/var/log/access.log".to_string(),
            is_dir: false,
            size: 4096,
            modified_ms: Some(1_700_000_000_000),
            readonly: false,
            permissions: Some("rw-r--r--".to_string()),
        };
        let listing = RemoteDirListingDto {
            host_id: "prod-1".to_string(),
            transport: TransferTransport::Agent,
            current_path: "/var/log".to_string(),
            parent_path: Some("/var".to_string()),
            separator: "/".to_string(),
            entries: vec![entry],
        };
        let lval = serde_json::to_value(&listing).unwrap();
        assert_eq!(lval["hostId"], "prod-1");
        assert_eq!(lval["transport"], "agent");
        assert_eq!(lval["currentPath"], "/var/log");
        assert_eq!(lval["parentPath"], "/var");
        assert_eq!(lval["separator"], "/");
        assert_eq!(lval["entries"][0]["isDir"], false);
        assert_eq!(lval["entries"][0]["modifiedMs"], 1_700_000_000_000u64);

        let job = TransferJobDto {
            transfer_id: "tx-1".to_string(),
            host_id: "prod-1".to_string(),
            host_label: "Prod Linux".to_string(),
            transport: TransferTransport::Sftp,
            direction: TransferDirection::Download,
            file_name: "app.tar.gz".to_string(),
            local_path: "C:\\Downloads\\app.tar.gz".to_string(),
            remote_path: "/home/ubuntu/app.tar.gz".to_string(),
            total_bytes: 1000,
            transferred_bytes: 500,
            bytes_per_sec: 250,
            eta_seconds: Some(2.0),
            status: TransferStatus::Transferring,
            error: None,
            sha256: None,
            started_at_ms: 100,
            updated_at_ms: 200,
        };
        let jval = serde_json::to_value(&job).unwrap();
        for key in [
            "transferId",
            "hostId",
            "hostLabel",
            "transport",
            "direction",
            "fileName",
            "localPath",
            "remotePath",
            "totalBytes",
            "transferredBytes",
            "bytesPerSec",
            "etaSeconds",
            "status",
            "error",
            "sha256",
            "startedAtMs",
            "updatedAtMs",
        ] {
            assert!(jval.get(key).is_some(), "missing camelCase key {key}");
        }
    }

    #[test]
    fn local_drive_and_dir_listing_dtos_serialize_camel_case() {
        let drive = LocalDriveDto {
            label: "C:\\".to_string(),
            path: "C:\\".to_string(),
            kind: "drive".to_string(),
        };
        let dval = serde_json::to_value(&drive).unwrap();
        assert_eq!(dval["label"], "C:\\");
        assert_eq!(dval["path"], "C:\\");
        assert_eq!(dval["kind"], "drive");

        let listing = LocalDirListingDto {
            current_path: "C:\\Users\\Demo".to_string(),
            parent_path: Some("C:\\Users".to_string()),
            separator: "\\".to_string(),
            drives: vec![drive],
            entries: vec![RemoteFileEntryDto {
                name: "notes.txt".to_string(),
                path: "C:\\Users\\Demo\\notes.txt".to_string(),
                is_dir: false,
                size: 128,
                modified_ms: Some(1_700_000_000_000),
                readonly: false,
                permissions: Some("rw-".to_string()),
            }],
        };
        let lval = serde_json::to_value(&listing).unwrap();
        assert_eq!(lval["currentPath"], "C:\\Users\\Demo");
        assert_eq!(lval["parentPath"], "C:\\Users");
        assert_eq!(lval["separator"], "\\");
        assert!(lval.get("current_path").is_none());
        assert!(lval.get("parent_path").is_none());
        assert_eq!(lval["drives"][0]["kind"], "drive");
        assert_eq!(lval["entries"][0]["isDir"], false);
        assert_eq!(lval["entries"][0]["modifiedMs"], 1_700_000_000_000u64);
    }

    #[test]
    fn anomaly_and_background_settings_dtos_serialize_camel_case_contract() {
        assert_eq!(serde_json::to_string(&AnomalyKind::TrafficSpike).unwrap(), "\"traffic-spike\"");
        assert_eq!(serde_json::to_string(&AnomalyKind::PortScanBurst).unwrap(), "\"port-scan-burst\"");
        assert_eq!(serde_json::to_string(&AnomalyKind::NewHostOutbound).unwrap(), "\"new-host-outbound\"");
        assert_eq!(serde_json::to_string(&AnomalySeverity::Warning).unwrap(), "\"warning\"");
        assert_eq!(serde_json::to_string(&AnomalySeverity::Critical).unwrap(), "\"critical\"");

        let alert = AnomalyAlertDto {
            id: "anom-1".to_string(),
            timestamp_ms: 1_700_000_000_500,
            host_id: "local".to_string(),
            host_label: "My PC".to_string(),
            kind: AnomalyKind::NewHostOutbound,
            severity: AnomalySeverity::Critical,
            title: "신규 원격지 대량 송신".to_string(),
            reason: "198.18.99.201 outbound spike".to_string(),
            remote_ip: Some("198.18.99.201".to_string()),
            hostname: None,
            pid: Some(14280),
            process_name: Some("chrome.exe".to_string()),
            metric_value: 2_500_000,
            acknowledged: false,
        };
        let aval = serde_json::to_value(&alert).unwrap();
        for key in [
            "id",
            "timestampMs",
            "hostId",
            "hostLabel",
            "kind",
            "severity",
            "title",
            "reason",
            "remoteIp",
            "hostname",
            "pid",
            "processName",
            "metricValue",
            "acknowledged",
        ] {
            assert!(aval.get(key).is_some(), "missing camelCase key {key}");
        }
        assert_eq!(aval["kind"], "new-host-outbound");
        assert_eq!(aval["severity"], "critical");

        let bg = BackgroundSettingsDto {
            minimize_to_tray_on_close: true,
            anomaly_notifications_enabled: true,
            monitoring_paused: false,
            unread_alert_count: 3,
        };
        let bval = serde_json::to_value(&bg).unwrap();
        assert_eq!(bval["minimizeToTrayOnClose"], true);
        assert_eq!(bval["anomalyNotificationsEnabled"], true);
        assert_eq!(bval["monitoringPaused"], false);
        assert_eq!(bval["unreadAlertCount"], 3);
    }
}
