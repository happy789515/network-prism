use crate::capture::CancelSignal;
use crate::hub::{ActiveRemoteConn, HostHub};
use crate::models::{
    now_epoch_ms, FileConflictPolicy, RemoteDirListingDto, RemoteFileEntryDto, TransferJobDto,
    TransferStatus, TransferTransport,
};
use prism_core::protocol::{encode_file_chunk_frame, AgentClientMessage, AgentServerMessage};
use prism_core::transfer::{
    encode_hex_lower, finalize_part_file, part_temp_path, resolve_conflict_target_path,
    DEFAULT_TRANSFER_CHUNK_SIZE, MAX_IN_FLIGHT_CHUNKS,
};
use sha2::{Digest, Sha256};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::mpsc;

#[derive(Debug)]
pub enum AgentTransferInbound {
    Ack {
        seq: u64,
        received_bytes: u64,
    },
    Chunk {
        seq: u64,
        data: Vec<u8>,
    },
    Done {
        ok: bool,
        remote_path: Option<String>,
        sha256: Option<String>,
        total_bytes: u64,
        error: Option<String>,
    },
}

pub async fn agent_list_dir(
    hub: &HostHub,
    conn: &Arc<ActiveRemoteConn>,
    host_id: &str,
    path: Option<String>,
) -> Result<RemoteDirListingDto, String> {
    let request_id = hub.next_request_id();
    let resp = hub
        .send_agent_request(
            conn,
            request_id.clone(),
            AgentClientMessage::ListDir { request_id, path },
        )
        .await?;
    match resp {
        AgentServerMessage::ListDirResult {
            ok: true,
            listing: Some(mut listing),
            ..
        } => {
            listing.host_id = host_id.to_string();
            listing.transport = TransferTransport::Agent;
            Ok(listing)
        }
        AgentServerMessage::ListDirResult { error, .. } => Err(error
            .unwrap_or_else(|| "원격 에이전트 디렉터리 목록 조회에 실패했습니다.".to_string())),
        _ => Err("원격 에이전트에서 예기치 않은 응답을 수신했습니다.".to_string()),
    }
}

pub async fn agent_create_dir(
    hub: &HostHub,
    conn: &Arc<ActiveRemoteConn>,
    parent_path: String,
    name: String,
) -> Result<RemoteFileEntryDto, String> {
    let request_id = hub.next_request_id();
    let resp = hub
        .send_agent_request(
            conn,
            request_id.clone(),
            AgentClientMessage::CreateDir {
                request_id,
                parent_path,
                name,
            },
        )
        .await?;
    match resp {
        AgentServerMessage::CreateDirResult {
            ok: true,
            entry: Some(entry),
            ..
        } => Ok(entry),
        AgentServerMessage::CreateDirResult { error, .. } => Err(error
            .unwrap_or_else(|| "원격 에이전트 폴더 생성에 실패했습니다.".to_string())),
        _ => Err("원격 에이전트에서 예기치 않은 응답을 수신했습니다.".to_string()),
    }
}

#[allow(clippy::too_many_arguments)]
pub async fn run_agent_upload<F>(
    hub: Arc<HostHub>,
    conn: Arc<ActiveRemoteConn>,
    local_path: PathBuf,
    remote_dir: String,
    file_name: String,
    conflict_policy: FileConflictPolicy,
    mut job: TransferJobDto,
    cancel: CancelSignal,
    emit: F,
) where
    F: Fn(&TransferJobDto) + Send + Sync + 'static,
{
    job.status = TransferStatus::Transferring;
    job.updated_at_ms = now_epoch_ms();
    emit(&job);

    let (stream_tx, mut stream_rx) = mpsc::unbounded_channel::<AgentTransferInbound>();
    conn.register_transfer_stream(job.transfer_id.clone(), stream_tx);

    let outcome: Result<(String, String, u64), Option<String>> = async {
        let req_id = hub.next_request_id();
        let ready = hub
            .send_agent_request(
                &conn,
                req_id.clone(),
                AgentClientMessage::UploadStart {
                    request_id: req_id,
                    transfer_id: job.transfer_id.clone(),
                    remote_dir,
                    file_name,
                    total_bytes: job.total_bytes,
                    conflict_policy,
                },
            )
            .await
            .map_err(Some)?;

        let (resolved_remote_path, chunk_size) = match ready {
            AgentServerMessage::UploadReady {
                ok: true,
                resolved_remote_path,
                chunk_size,
                ..
            } => (
                resolved_remote_path.unwrap_or_else(|| job.remote_path.clone()),
                (chunk_size as usize).clamp(16 * 1024, 256 * 1024),
            ),
            AgentServerMessage::UploadReady { error, .. } => {
                return Err(Some(error.unwrap_or_else(|| {
                    "원격 에이전트가 업로드를 거부했습니다.".to_string()
                })));
            }
            _ => return Err(Some("원격 에이전트 UploadReady 응답 오류".to_string())),
        };

        job.remote_path = resolved_remote_path.clone();
        emit(&job);

        let mut file = tokio::fs::File::open(&local_path)
            .await
            .map_err(|e| Some(format!("로컬 파일 열기 실패: {e}")))?;

        let mut buf = vec![0u8; chunk_size];
        let mut hasher = Sha256::new();
        let mut seq: u64 = 0;
        let mut sent_bytes: u64 = 0;
        let mut last_acked: u64 = 0;
        let start_instant = Instant::now();
        let mut last_emit = Instant::now() - Duration::from_millis(100);
        let mut cancel_rx = cancel.subscribe();

        loop {
            if cancel.is_cancelled() {
                let _ = hub
                    .send_agent_fire_and_forget(
                        &conn,
                        AgentClientMessage::CancelTransfer {
                            transfer_id: job.transfer_id.clone(),
                        },
                    )
                    .await;
                return Err(None);
            }

            // Sliding-window flow control so telemetry ticks are never starved
            while seq.saturating_sub(last_acked) >= MAX_IN_FLIGHT_CHUNKS as u64 {
                tokio::select! {
                    _ = cancel_rx.changed() => {
                        if *cancel_rx.borrow() {
                            let _ = hub.send_agent_fire_and_forget(
                                &conn,
                                AgentClientMessage::CancelTransfer { transfer_id: job.transfer_id.clone() },
                            ).await;
                            return Err(None);
                        }
                    }
                    maybe_in = stream_rx.recv() => {
                        match maybe_in {
                            Some(AgentTransferInbound::Ack { seq: ack_seq, .. }) => {
                                if ack_seq > last_acked {
                                    last_acked = ack_seq;
                                }
                            }
                            Some(AgentTransferInbound::Done { ok: false, error, .. }) => {
                                return Err(Some(error.unwrap_or_else(|| "원격 업로드 실패".to_string())));
                            }
                            None => return Err(Some("원격 에이전트 연결이 종료되었습니다.".to_string())),
                            _ => {}
                        }
                    }
                }
            }

            // Drain any pending ACKs opportunistically
            while let Ok(msg) = stream_rx.try_recv() {
                match msg {
                    AgentTransferInbound::Ack { seq: ack_seq, .. } => {
                        if ack_seq > last_acked {
                            last_acked = ack_seq;
                        }
                    }
                    AgentTransferInbound::Done {
                        ok: false, error, ..
                    } => {
                        return Err(Some(
                            error.unwrap_or_else(|| "원격 업로드가 중단되었습니다.".to_string()),
                        ));
                    }
                    _ => {}
                }
            }

            let n = file
                .read(&mut buf)
                .await
                .map_err(|e| Some(format!("로컬 파일 읽기 오류: {e}")))?;
            if n == 0 {
                break;
            }

            seq += 1;
            hasher.update(&buf[..n]);
            let frame = encode_file_chunk_frame(&job.transfer_id, seq, &buf[..n]).map_err(Some)?;
            hub.send_agent_binary(&conn, frame).await.map_err(Some)?;

            sent_bytes = sent_bytes.saturating_add(n as u64);
            let elapsed_s = start_instant.elapsed().as_secs_f64().max(0.001);
            let bps = (sent_bytes as f64 / elapsed_s) as u64;
            let remaining = job.total_bytes.saturating_sub(sent_bytes);
            job.transferred_bytes = sent_bytes;
            job.bytes_per_sec = bps;
            job.eta_seconds = if bps > 0 {
                Some(remaining as f64 / bps as f64)
            } else {
                None
            };
            job.updated_at_ms = now_epoch_ms();

            if last_emit.elapsed() >= Duration::from_millis(32) {
                emit(&job);
                last_emit = Instant::now();
            }
        }

        if cancel.is_cancelled() {
            let _ = hub
                .send_agent_fire_and_forget(
                    &conn,
                    AgentClientMessage::CancelTransfer {
                        transfer_id: job.transfer_id.clone(),
                    },
                )
                .await;
            return Err(None);
        }

        job.status = TransferStatus::Verifying;
        job.transferred_bytes = sent_bytes;
        job.updated_at_ms = now_epoch_ms();
        emit(&job);

        let local_sha = encode_hex_lower(&hasher.finalize());
        let finish_req = hub.next_request_id();
        let finish_resp = hub
            .send_agent_request(
                &conn,
                finish_req.clone(),
                AgentClientMessage::UploadFinish {
                    request_id: finish_req,
                    transfer_id: job.transfer_id.clone(),
                    sha256: local_sha.clone(),
                },
            )
            .await
            .map_err(Some)?;

        match finish_resp {
            AgentServerMessage::TransferDone {
                ok: true,
                remote_path,
                sha256,
                ..
            } => Ok((
                remote_path.unwrap_or(resolved_remote_path),
                sha256.unwrap_or(local_sha),
                sent_bytes,
            )),
            AgentServerMessage::TransferDone { error, .. } => Err(Some(
                error.unwrap_or_else(|| "원격 업로드 무결성 검증 실패".to_string()),
            )),
            _ => Err(Some("원격 업로드 완료 응답 오류".to_string())),
        }
    }
    .await;

    conn.unregister_transfer_stream(&job.transfer_id);

    match outcome {
        Ok((final_remote, sha, transferred)) => {
            job.remote_path = final_remote;
            job.transferred_bytes = transferred;
            job.total_bytes = transferred;
            job.sha256 = Some(sha);
            job.eta_seconds = Some(0.0);
            job.status = TransferStatus::Completed;
            job.updated_at_ms = now_epoch_ms();
            emit(&job);
        }
        Err(None) => {
            job.status = TransferStatus::Cancelled;
            job.bytes_per_sec = 0;
            job.eta_seconds = None;
            job.updated_at_ms = now_epoch_ms();
            emit(&job);
        }
        Err(Some(err)) => {
            job.status = TransferStatus::Failed;
            job.error = Some(err);
            job.bytes_per_sec = 0;
            job.eta_seconds = None;
            job.updated_at_ms = now_epoch_ms();
            emit(&job);
        }
    }
}

#[allow(clippy::too_many_arguments)]
pub async fn run_agent_download<F>(
    hub: Arc<HostHub>,
    conn: Arc<ActiveRemoteConn>,
    remote_path: String,
    local_save_path: PathBuf,
    conflict_policy: FileConflictPolicy,
    mut job: TransferJobDto,
    cancel: CancelSignal,
    emit: F,
) where
    F: Fn(&TransferJobDto) + Send + Sync + 'static,
{
    let final_path = resolve_conflict_target_path(&local_save_path, conflict_policy);
    if let Some(parent) = final_path.parent() {
        if !parent.as_os_str().is_empty() {
            if let Err(err) = tokio::fs::create_dir_all(parent).await {
                job.status = TransferStatus::Failed;
                job.error = Some(format!("로컬 저장 폴더 생성 실패: {err}"));
                job.updated_at_ms = now_epoch_ms();
                emit(&job);
                return;
            }
        }
    }

    job.local_path = final_path.to_string_lossy().into_owned();
    job.status = TransferStatus::Transferring;
    job.updated_at_ms = now_epoch_ms();
    emit(&job);

    let (stream_tx, mut stream_rx) = mpsc::unbounded_channel::<AgentTransferInbound>();
    conn.register_transfer_stream(job.transfer_id.clone(), stream_tx);
    let part_path = part_temp_path(&final_path, &job.transfer_id);

    let outcome: Result<(String, u64), Option<String>> = async {
        let req_id = hub.next_request_id();
        let ready = hub
            .send_agent_request(
                &conn,
                req_id.clone(),
                AgentClientMessage::DownloadStart {
                    request_id: req_id,
                    transfer_id: job.transfer_id.clone(),
                    remote_path: remote_path.clone(),
                    chunk_size: DEFAULT_TRANSFER_CHUNK_SIZE as u32,
                },
            )
            .await
            .map_err(Some)?;

        match ready {
            AgentServerMessage::DownloadReady {
                ok: true,
                file_name,
                resolved_remote_path,
                total_bytes,
                ..
            } => {
                if let Some(name) = file_name {
                    job.file_name = name;
                }
                if let Some(rp) = resolved_remote_path {
                    job.remote_path = rp;
                }
                job.total_bytes = total_bytes;
                emit(&job);
            }
            AgentServerMessage::DownloadReady { error, .. } => {
                return Err(Some(error.unwrap_or_else(|| {
                    "원격 에이전트가 다운로드를 거부했습니다.".to_string()
                })));
            }
            _ => return Err(Some("원격 에이전트 DownloadReady 응답 오류".to_string())),
        }

        let mut local_file = tokio::fs::OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .open(&part_path)
            .await
            .map_err(|e| Some(format!("로컬 임시 파일 생성 실패: {e}")))?;

        let mut hasher = Sha256::new();
        let mut received_bytes: u64 = 0;
        let start_instant = Instant::now();
        let mut last_emit = Instant::now() - Duration::from_millis(100);
        let mut cancel_rx = cancel.subscribe();
        let remote_sha: Option<String>;

        loop {
            tokio::select! {
                _ = cancel_rx.changed() => {
                    if *cancel_rx.borrow() {
                        drop(local_file);
                        let _ = tokio::fs::remove_file(&part_path).await;
                        let _ = hub.send_agent_fire_and_forget(
                            &conn,
                            AgentClientMessage::CancelTransfer { transfer_id: job.transfer_id.clone() },
                        ).await;
                        return Err(None);
                    }
                }
                maybe_msg = stream_rx.recv() => {
                    match maybe_msg {
                        Some(AgentTransferInbound::Chunk { seq, data }) => {
                            if let Err(err) = local_file.write_all(&data).await {
                                drop(local_file);
                                let _ = tokio::fs::remove_file(&part_path).await;
                                return Err(Some(format!("로컬 파일 쓰기 실패: {err}")));
                            }
                            hasher.update(&data);
                            received_bytes = received_bytes.saturating_add(data.len() as u64);

                            let _ = hub.send_agent_fire_and_forget(
                                &conn,
                                AgentClientMessage::TransferAck {
                                    transfer_id: job.transfer_id.clone(),
                                    seq,
                                    received_bytes,
                                },
                            ).await;

                            let elapsed_s = start_instant.elapsed().as_secs_f64().max(0.001);
                            let bps = (received_bytes as f64 / elapsed_s) as u64;
                            let remaining = job.total_bytes.saturating_sub(received_bytes);
                            job.transferred_bytes = received_bytes;
                            job.bytes_per_sec = bps;
                            job.eta_seconds = if bps > 0 {
                                Some(remaining as f64 / bps as f64)
                            } else {
                                None
                            };
                            job.updated_at_ms = now_epoch_ms();

                            if last_emit.elapsed() >= Duration::from_millis(32) {
                                emit(&job);
                                last_emit = Instant::now();
                            }
                        }
                        Some(AgentTransferInbound::Done { ok: true, sha256, .. }) => {
                            remote_sha = sha256;
                            break;
                        }
                        Some(AgentTransferInbound::Done { ok: false, error, .. }) => {
                            drop(local_file);
                            let _ = tokio::fs::remove_file(&part_path).await;
                            if error.as_deref() == Some("cancelled") {
                                return Err(None);
                            }
                            return Err(Some(error.unwrap_or_else(|| "원격 다운로드 실패".to_string())));
                        }
                        Some(AgentTransferInbound::Ack { .. }) => {}
                        None => {
                            drop(local_file);
                            let _ = tokio::fs::remove_file(&part_path).await;
                            return Err(Some("다운로드 도중 원격 에이전트 연결이 끊겼습니다.".to_string()));
                        }
                    }
                }
            }
        }

        local_file
            .flush()
            .await
            .map_err(|e| Some(format!("로컬 파일 플러시 실패: {e}")))?;
        drop(local_file);

        job.status = TransferStatus::Verifying;
        job.transferred_bytes = received_bytes;
        job.updated_at_ms = now_epoch_ms();
        emit(&job);

        let local_sha = encode_hex_lower(&hasher.finalize());
        if let Some(expected_sha) = remote_sha {
            if !expected_sha.is_empty() && !local_sha.eq_ignore_ascii_case(expected_sha.trim()) {
                let _ = tokio::fs::remove_file(&part_path).await;
                return Err(Some("다운로드 SHA-256 무결성 검증에 실패했습니다.".to_string()));
            }
        }

        let overwrite = conflict_policy == FileConflictPolicy::Overwrite;
        finalize_part_file(&part_path, &final_path, overwrite)
            .await
            .map_err(Some)?;

        Ok((local_sha, received_bytes))
    }
    .await;

    conn.unregister_transfer_stream(&job.transfer_id);

    match outcome {
        Ok((sha, transferred)) => {
            job.transferred_bytes = transferred;
            job.total_bytes = transferred;
            job.sha256 = Some(sha);
            job.eta_seconds = Some(0.0);
            job.status = TransferStatus::Completed;
            job.updated_at_ms = now_epoch_ms();
            emit(&job);
        }
        Err(None) => {
            let _ = tokio::fs::remove_file(&part_path).await;
            job.status = TransferStatus::Cancelled;
            job.bytes_per_sec = 0;
            job.eta_seconds = None;
            job.updated_at_ms = now_epoch_ms();
            emit(&job);
        }
        Err(Some(err)) => {
            let _ = tokio::fs::remove_file(&part_path).await;
            job.status = TransferStatus::Failed;
            job.error = Some(err);
            job.bytes_per_sec = 0;
            job.eta_seconds = None;
            job.updated_at_ms = now_epoch_ms();
            emit(&job);
        }
    }
}
