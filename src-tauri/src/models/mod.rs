use serde::{Deserialize, Serialize};
use std::net::Ipv4Addr;
use std::time::{SystemTime, UNIX_EPOCH};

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
}

impl SimulationPreset {
    pub fn to_u8(self) -> u8 {
        match self {
            Self::IdleOrbit => 0,
            Self::DailyBrowsing => 1,
            Self::WarpDownload => 2,
            Self::RadarSweep => 3,
            Self::SupernovaStress => 4,
        }
    }

    pub fn from_u8(v: u8) -> Self {
        match v {
            0 => Self::IdleOrbit,
            1 => Self::DailyBrowsing,
            2 => Self::WarpDownload,
            3 => Self::RadarSweep,
            4 => Self::SupernovaStress,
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
    pub pid: u32,
    pub process_name: Option<String>,
    pub success: bool,
    pub simulated: bool,
    pub message: String,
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

        assert_eq!(serde_json::to_string(&CaptureHealth::Running).unwrap(), "\"running\"");
        assert_eq!(serde_json::to_string(&CaptureHealth::ElevationRequired).unwrap(), "\"elevation-required\"");
        assert_eq!(serde_json::to_string(&CaptureHealth::FallbackSimulation).unwrap(), "\"fallback-simulation\"");
        assert_eq!(serde_json::to_string(&CaptureHealth::Stopped).unwrap(), "\"stopped\"");
        assert_eq!(serde_json::to_string(&CaptureHealth::Error).unwrap(), "\"error\"");
    }

    #[test]
    fn kill_process_result_dto_serializes_camel_case() {
        let ok = KillProcessResultDto {
            pid: 14280,
            process_name: Some("chrome.exe".to_string()),
            success: true,
            simulated: true,
            message: "terminated".to_string(),
        };
        let json: serde_json::Value = serde_json::to_value(&ok).unwrap();
        assert_eq!(json["pid"], 14280);
        assert_eq!(json["processName"], "chrome.exe");
        assert_eq!(json["success"], true);
        assert_eq!(json["simulated"], true);
        assert_eq!(json["message"], "terminated");
        assert!(json.get("process_name").is_none());

        let denied = KillProcessResultDto {
            pid: 4,
            process_name: None,
            success: false,
            simulated: false,
            message: "denied".to_string(),
        };
        let denied_json: serde_json::Value = serde_json::to_value(&denied).unwrap();
        assert_eq!(denied_json["processName"], serde_json::Value::Null);
    }
}
