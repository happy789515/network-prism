use crate::models::{
    BlockIpResultDto, BlockedIpDto, HostOs, KillProcessResultDto, PacketTickBatch, ProtocolKind,
};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum AgentServerMessage {
    #[serde(rename_all = "camelCase")]
    Handshake {
        host_id: String,
        label: String,
        os: HostOs,
        host_ips: Vec<String>,
        simulated: bool,
        allow_control: bool,
        blocked_ips: Vec<BlockedIpDto>,
    },
    #[serde(rename_all = "camelCase")]
    Tick { batch: PacketTickBatch },
    #[serde(rename_all = "camelCase")]
    KillProcessResult {
        request_id: String,
        result: KillProcessResultDto,
    },
    #[serde(rename_all = "camelCase")]
    BlockIpResult {
        request_id: String,
        result: BlockIpResultDto,
    },
    #[serde(rename_all = "camelCase")]
    UnblockIpResult {
        request_id: String,
        result: BlockIpResultDto,
    },
    #[serde(rename_all = "camelCase")]
    ClearBlockedIpsResult {
        request_id: String,
        results: Vec<BlockIpResultDto>,
    },
    #[serde(rename_all = "camelCase")]
    Pong { timestamp_ms: u64 },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum AgentClientMessage {
    #[serde(rename_all = "camelCase")]
    KillProcess { request_id: String, pid: u32 },
    #[serde(rename_all = "camelCase")]
    BlockIp {
        request_id: String,
        ip: String,
        hostname: Option<String>,
        primary_protocol: Option<ProtocolKind>,
    },
    #[serde(rename_all = "camelCase")]
    UnblockIp { request_id: String, ip: String },
    #[serde(rename_all = "camelCase")]
    ClearBlockedIps { request_id: String },
    #[serde(rename_all = "camelCase")]
    Ping { timestamp_ms: u64 },
}

/// Constant-time slice comparison to prevent timing side-channels on Bearer tokens.
pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{PacketDirection, TickSummaryDto};

    #[test]
    fn wire_messages_round_trip_camel_case() {
        let msg = AgentServerMessage::Handshake {
            host_id: "linux-1".to_string(),
            label: "Prod API".to_string(),
            os: HostOs::Linux,
            host_ips: vec!["10.0.1.5".to_string()],
            simulated: false,
            allow_control: true,
            blocked_ips: vec![],
        };
        let text = serde_json::to_string(&msg).unwrap();
        let val: serde_json::Value = serde_json::from_str(&text).unwrap();
        assert_eq!(val["type"], "handshake");
        assert_eq!(val["hostId"], "linux-1");
        assert_eq!(val["allowControl"], true);
        assert!(matches!(
            serde_json::from_str::<AgentServerMessage>(&text).unwrap(),
            AgentServerMessage::Handshake { .. }
        ));

        let cmd = AgentClientMessage::KillProcess {
            request_id: "req-42".to_string(),
            pid: 9001,
        };
        let cmd_text = serde_json::to_string(&cmd).unwrap();
        let cmd_val: serde_json::Value = serde_json::from_str(&cmd_text).unwrap();
        assert_eq!(cmd_val["type"], "killProcess");
        assert_eq!(cmd_val["requestId"], "req-42");
        assert_eq!(cmd_val["pid"], 9001);

        let tick = AgentServerMessage::Tick {
            batch: PacketTickBatch {
                host_id: "linux-1".to_string(),
                seq: 7,
                summary: TickSummaryDto {
                    timestamp_ms: 1234,
                    packets_per_sec: 1,
                    bytes_in_per_sec: 2,
                    bytes_out_per_sec: 3,
                    active_processes: 1,
                    active_remote_stars: 1,
                },
                processes: vec![],
                remote_stars: vec![],
                photons: vec![],
                resolved_hosts: vec![],
            },
        };
        let tick_text = serde_json::to_string(&tick).unwrap();
        assert!(tick_text.contains("\"type\":\"tick\""));
        assert!(!PacketDirection::Inbound.eq(&PacketDirection::Outbound));
    }

    #[test]
    fn constant_time_token_comparison_works() {
        assert!(constant_time_eq(b"secret123", b"secret123"));
        assert!(!constant_time_eq(b"secret123", b"secret124"));
        assert!(!constant_time_eq(b"secret123", b"secret12"));
    }
}
