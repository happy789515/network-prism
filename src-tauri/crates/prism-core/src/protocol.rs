use crate::models::{
    BlockIpResultDto, BlockedIpDto, FileConflictPolicy, HostOs, KillProcessResultDto,
    PacketTickBatch, ProtocolKind, RemoteDirListingDto, RemoteFileEntryDto,
};
use serde::{Deserialize, Serialize};

pub const FILE_CHUNK_FRAME_MAGIC: &[u8; 4] = b"NPFT";
pub const FILE_CHUNK_FRAME_VERSION: u8 = 1;

/// Encodes a binary WebSocket chunk frame:
/// `[4B magic "NPFT"][1B version=1][2B BE transfer_id_len][8B BE seq][transfer_id UTF-8][payload]`
pub fn encode_file_chunk_frame(transfer_id: &str, seq: u64, payload: &[u8]) -> Result<Vec<u8>, String> {
    let id_bytes = transfer_id.as_bytes();
    let id_len = u16::try_from(id_bytes.len())
        .map_err(|_| "transfer_id exceeds maximum frame length".to_string())?;
    let mut buf = Vec::with_capacity(4 + 1 + 2 + 8 + id_bytes.len() + payload.len());
    buf.extend_from_slice(FILE_CHUNK_FRAME_MAGIC);
    buf.push(FILE_CHUNK_FRAME_VERSION);
    buf.extend_from_slice(&id_len.to_be_bytes());
    buf.extend_from_slice(&seq.to_be_bytes());
    buf.extend_from_slice(id_bytes);
    buf.extend_from_slice(payload);
    Ok(buf)
}

/// Decodes a binary WebSocket chunk frame back into `(transfer_id, seq, payload)`.
pub fn decode_file_chunk_frame(frame: &[u8]) -> Result<(&str, u64, &[u8]), String> {
    const HEADER_LEN: usize = 4 + 1 + 2 + 8;
    if frame.len() < HEADER_LEN {
        return Err("file chunk frame too short".to_string());
    }
    if &frame[0..4] != FILE_CHUNK_FRAME_MAGIC {
        return Err("invalid file chunk frame magic".to_string());
    }
    if frame[4] != FILE_CHUNK_FRAME_VERSION {
        return Err(format!("unsupported file chunk frame version {}", frame[4]));
    }
    let id_len = u16::from_be_bytes([frame[5], frame[6]]) as usize;
    let seq = u64::from_be_bytes([
        frame[7], frame[8], frame[9], frame[10], frame[11], frame[12], frame[13], frame[14],
    ]);
    let payload_offset = HEADER_LEN + id_len;
    if frame.len() < payload_offset {
        return Err("file chunk frame truncated before transfer_id end".to_string());
    }
    let transfer_id = std::str::from_utf8(&frame[HEADER_LEN..payload_offset])
        .map_err(|_| "file chunk frame transfer_id is not valid UTF-8".to_string())?;
    Ok((transfer_id, seq, &frame[payload_offset..]))
}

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
        #[serde(default)]
        allow_file_transfer: bool,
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
    ListDirResult {
        request_id: String,
        ok: bool,
        listing: Option<RemoteDirListingDto>,
        error: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    CreateDirResult {
        request_id: String,
        ok: bool,
        entry: Option<RemoteFileEntryDto>,
        error: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    UploadReady {
        request_id: String,
        transfer_id: String,
        ok: bool,
        resolved_remote_path: Option<String>,
        chunk_size: u32,
        error: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    DownloadReady {
        request_id: String,
        transfer_id: String,
        ok: bool,
        file_name: Option<String>,
        resolved_remote_path: Option<String>,
        total_bytes: u64,
        error: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    TransferAck {
        transfer_id: String,
        seq: u64,
        received_bytes: u64,
    },
    #[serde(rename_all = "camelCase")]
    TransferDone {
        request_id: Option<String>,
        transfer_id: String,
        ok: bool,
        remote_path: Option<String>,
        sha256: Option<String>,
        total_bytes: u64,
        error: Option<String>,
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
    ListDir {
        request_id: String,
        path: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    CreateDir {
        request_id: String,
        parent_path: String,
        name: String,
    },
    #[serde(rename_all = "camelCase")]
    UploadStart {
        request_id: String,
        transfer_id: String,
        remote_dir: String,
        file_name: String,
        total_bytes: u64,
        conflict_policy: FileConflictPolicy,
    },
    #[serde(rename_all = "camelCase")]
    UploadFinish {
        request_id: String,
        transfer_id: String,
        sha256: String,
    },
    #[serde(rename_all = "camelCase")]
    DownloadStart {
        request_id: String,
        transfer_id: String,
        remote_path: String,
        chunk_size: u32,
    },
    #[serde(rename_all = "camelCase")]
    TransferAck {
        transfer_id: String,
        seq: u64,
        received_bytes: u64,
    },
    #[serde(rename_all = "camelCase")]
    CancelTransfer { transfer_id: String },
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
            allow_file_transfer: true,
            blocked_ips: vec![],
        };
        let text = serde_json::to_string(&msg).unwrap();
        let val: serde_json::Value = serde_json::from_str(&text).unwrap();
        assert_eq!(val["type"], "handshake");
        assert_eq!(val["hostId"], "linux-1");
        assert_eq!(val["allowControl"], true);
        assert_eq!(val["allowFileTransfer"], true);
        assert!(matches!(
            serde_json::from_str::<AgentServerMessage>(&text).unwrap(),
            AgentServerMessage::Handshake { allow_file_transfer: true, .. }
        ));

        // Legacy agent handshake without allowFileTransfer must default to false
        let legacy_hs = r#"{"type":"handshake","hostId":"old","label":"Old","os":"linux","hostIps":[],"simulated":false,"allowControl":true,"blockedIps":[]}"#;
        let parsed_legacy: AgentServerMessage = serde_json::from_str(legacy_hs).unwrap();
        assert!(matches!(
            parsed_legacy,
            AgentServerMessage::Handshake { allow_file_transfer: false, .. }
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

    #[test]
    fn file_chunk_binary_frame_round_trips_and_rejects_corrupt_frames() {
        let payload = b"hello network prism binary chunk payload!";
        let encoded = encode_file_chunk_frame("tx-1001", 42, payload).unwrap();
        let (tid, seq, decoded) = decode_file_chunk_frame(&encoded).unwrap();
        assert_eq!(tid, "tx-1001");
        assert_eq!(seq, 42);
        assert_eq!(decoded, payload);

        // Empty payload (EOF/zero-byte file chunk) works cleanly
        let empty = encode_file_chunk_frame("tx-empty", 0, &[]).unwrap();
        let (tid2, seq2, decoded2) = decode_file_chunk_frame(&empty).unwrap();
        assert_eq!(tid2, "tx-empty");
        assert_eq!(seq2, 0);
        assert!(decoded2.is_empty());

        // Corrupt magic / truncated frame rejected
        assert!(decode_file_chunk_frame(b"BAD!").is_err());
        let mut bad_magic = encoded.clone();
        bad_magic[0] = b'X';
        assert!(decode_file_chunk_frame(&bad_magic).is_err());
        let mut bad_ver = encoded.clone();
        bad_ver[4] = 99;
        assert!(decode_file_chunk_frame(&bad_ver).is_err());
    }

    #[test]
    fn file_transfer_control_messages_serialize_camel_case() {
        let upload_start = AgentClientMessage::UploadStart {
            request_id: "req-9".to_string(),
            transfer_id: "tx-9".to_string(),
            remote_dir: "/home/ubuntu".to_string(),
            file_name: "release.tar.gz".to_string(),
            total_bytes: 1024,
            conflict_policy: FileConflictPolicy::Rename,
        };
        let val: serde_json::Value = serde_json::to_value(&upload_start).unwrap();
        assert_eq!(val["type"], "uploadStart");
        assert_eq!(val["requestId"], "req-9");
        assert_eq!(val["transferId"], "tx-9");
        assert_eq!(val["remoteDir"], "/home/ubuntu");
        assert_eq!(val["fileName"], "release.tar.gz");
        assert_eq!(val["totalBytes"], 1024);
        assert_eq!(val["conflictPolicy"], "rename");
    }
}
