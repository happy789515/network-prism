use crate::capture::CancelSignal;
use crate::models::{
    now_epoch_ms, FileConflictPolicy, RemoteDirListingDto, RemoteFileEntryDto, SshAuthMode,
    SshTunnelConfigDto, TransferJobDto, TransferStatus, TransferTransport,
};
use prism_core::transfer::{
    encode_hex_lower, finalize_part_file, format_unix_permissions, part_temp_path,
    resolve_conflict_name, resolve_conflict_target_path, sort_remote_entries,
    validate_single_entry_name, DEFAULT_TRANSFER_CHUNK_SIZE,
};
use russh::keys::PrivateKeyWithHashAlg;
use russh_sftp::client::SftpSession;
use russh_sftp::protocol::OpenFlags;
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

struct SftpSshHandler {
    host: String,
    port: u16,
}

impl russh::client::Handler for SftpSshHandler {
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

fn expand_tilde_path(raw: &str) -> PathBuf {
    let trimmed = raw.trim();
    if let Some(rest) = trimmed.strip_prefix("~/").or_else(|| trimmed.strip_prefix("~\\")) {
        if let Some(home) = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")) {
            return PathBuf::from(home).join(rest);
        }
    }
    PathBuf::from(trimmed)
}

fn collect_candidate_key_paths(cfg: &SshTunnelConfigDto) -> Vec<PathBuf> {
    if let Some(id_file) = cfg
        .identity_file
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return vec![expand_tilde_path(id_file)];
    }

    let mut candidates = Vec::new();
    if let Some(home) = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")) {
        let ssh_dir = PathBuf::from(home).join(".ssh");
        for name in ["id_ed25519", "id_ecdsa", "id_rsa"] {
            let p = ssh_dir.join(name);
            if p.is_file() {
                candidates.push(p);
            }
        }
    }
    candidates
}

async fn open_sftp_session(
    cfg: &SshTunnelConfigDto,
    password: Option<&str>,
) -> Result<(russh::client::Handle<SftpSshHandler>, SftpSession), String> {
    let ssh_host = cfg.ssh_host.trim().to_string();
    let ssh_user = cfg.ssh_user.trim().to_string();
    let ssh_port = cfg.ssh_port;

    let mut config = russh::client::Config::default();
    config.keepalive_interval = Some(Duration::from_secs(15));
    config.keepalive_max = 3;

    let handler = SftpSshHandler {
        host: ssh_host.clone(),
        port: ssh_port,
    };

    let mut session = tokio::time::timeout(
        Duration::from_secs(12),
        russh::client::connect(Arc::new(config), (ssh_host.as_str(), ssh_port), handler),
    )
    .await
    .map_err(|_| format!("SFTP SSH 연결 시간 초과 ({ssh_host}:{ssh_port})"))?
    .map_err(|e| format!("SFTP SSH 핸드셰이크 실패: {e}"))?;

    let mut authenticated = false;

    match cfg.auth_mode {
        SshAuthMode::Password => {
            let pw = password
                .filter(|p| !p.is_empty())
                .ok_or_else(|| "SFTP 연결에 SSH 비밀번호가 필요합니다. 호스트를 먼저 연결하세요.".to_string())?;
            authenticated = session
                .authenticate_password(&ssh_user, pw)
                .await
                .map_err(|e| format!("SFTP SSH 비밀번호 인증 오류: {e}"))?
                .success();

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
                                prompts,
                                ..
                            } => {
                                let answers = vec![pw.to_string(); prompts.len()];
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
        }
        SshAuthMode::Key => {
            let key_paths = collect_candidate_key_paths(cfg);
            if key_paths.is_empty() {
                return Err("사용 가능한 SSH 개인키(~/.ssh/id_ed25519 등)를 찾지 못했습니다.".to_string());
            }
            let rsa_hash = session
                .best_supported_rsa_hash()
                .await
                .ok()
                .flatten()
                .flatten();
            let mut last_err = String::new();
            for key_path in key_paths {
                match russh::keys::load_secret_key(&key_path, None) {
                    Ok(secret_key) => {
                        let hash_alg = if secret_key.algorithm().is_rsa() {
                            rsa_hash
                        } else {
                            None
                        };
                        let key_with_alg =
                            PrivateKeyWithHashAlg::new(Arc::new(secret_key), hash_alg);
                        match session.authenticate_publickey(&ssh_user, key_with_alg).await {
                            Ok(res) if res.success() => {
                                authenticated = true;
                                break;
                            }
                            Ok(_) => {
                                last_err = format!("키 인증 거부됨 ({})", key_path.display());
                            }
                            Err(e) => {
                                last_err = format!("키 인증 오류 ({}): {e}", key_path.display());
                            }
                        }
                    }
                    Err(e) => {
                        last_err = format!("SSH 키 로드 실패 ({}): {e}", key_path.display());
                    }
                }
            }
            if !authenticated {
                let _ = session
                    .disconnect(russh::Disconnect::ByApplication, "", "en")
                    .await;
                return Err(if last_err.is_empty() {
                    "SFTP SSH 키 인증에 실패했습니다.".to_string()
                } else {
                    last_err
                });
            }
        }
    }

    if !authenticated {
        let _ = session
            .disconnect(russh::Disconnect::ByApplication, "", "en")
            .await;
        return Err("SFTP SSH 인증에 실패했습니다.".to_string());
    }

    let channel = session
        .channel_open_session()
        .await
        .map_err(|e| format!("SFTP 채널 열기 실패: {e}"))?;
    channel
        .request_subsystem(true, "sftp")
        .await
        .map_err(|e| format!("SFTP 서브시스템 요청 실패: {e}"))?;

    let sftp = SftpSession::new(channel.into_stream())
        .await
        .map_err(|e| format!("SFTP 세션 초기화 실패: {e}"))?;
    sftp.set_timeout(20);
    Ok((session, sftp))
}

fn posix_parent_path(path: &str) -> Option<String> {
    if path == "/" || path.is_empty() {
        return None;
    }
    let trimmed = path.trim_end_matches('/');
    let idx = trimmed.rfind('/')?;
    if idx == 0 {
        Some("/".to_string())
    } else {
        Some(trimmed[..idx].to_string())
    }
}

fn posix_join(dir: &str, name: &str) -> String {
    if dir == "/" {
        format!("/{name}")
    } else if dir.ends_with('/') {
        format!("{dir}{name}")
    } else {
        format!("{dir}/{name}")
    }
}

pub async fn sftp_list_dir(
    cfg: &SshTunnelConfigDto,
    password: Option<&str>,
    host_id: &str,
    path: Option<&str>,
) -> Result<RemoteDirListingDto, String> {
    let (session, sftp) = open_sftp_session(cfg, password).await?;

    let target_input = path
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "~")
        .unwrap_or(".");

    let res: Result<RemoteDirListingDto, String> = async {
        let resolved = sftp
            .canonicalize(target_input)
            .await
            .map_err(|e| format!("SFTP 경로 확인 실패 ('{target_input}'): {e}"))?;
        let read_dir = sftp
            .read_dir(&resolved)
            .await
            .map_err(|e| format!("SFTP 디렉터리 목록 조회 실패 ('{resolved}'): {e}"))?;

        let mut entries = Vec::new();
        for item in read_dir {
            let name = item.file_name();
            let meta = item.metadata();
            let is_dir = meta.is_dir();
            let size = if is_dir { 0 } else { meta.size.unwrap_or(0) };
            let modified_ms = meta.mtime.map(|sec| (sec as u64).saturating_mul(1000));
            let permissions = meta.permissions.map(format_unix_permissions);
            let readonly = meta.permissions.is_some_and(|m| (m & 0o222) == 0);

            entries.push(RemoteFileEntryDto {
                path: posix_join(&resolved, &name),
                name,
                is_dir,
                size,
                modified_ms,
                readonly,
                permissions,
            });
        }
        sort_remote_entries(&mut entries);

        Ok(RemoteDirListingDto {
            host_id: host_id.to_string(),
            transport: TransferTransport::Sftp,
            parent_path: posix_parent_path(&resolved),
            current_path: resolved,
            separator: "/".to_string(),
            entries,
        })
    }
    .await;

    let _ = sftp.close().await;
    let _ = session
        .disconnect(russh::Disconnect::ByApplication, "", "en")
        .await;
    res
}

pub async fn sftp_create_dir(
    cfg: &SshTunnelConfigDto,
    password: Option<&str>,
    parent_path: &str,
    name: &str,
) -> Result<RemoteFileEntryDto, String> {
    let safe_name = validate_single_entry_name(name)?;
    let (session, sftp) = open_sftp_session(cfg, password).await?;

    let res: Result<RemoteFileEntryDto, String> = async {
        let resolved_parent = sftp
            .canonicalize(parent_path.trim())
            .await
            .map_err(|e| format!("SFTP 상위 경로 확인 실패: {e}"))?;
        let target = posix_join(&resolved_parent, &safe_name);
        sftp.create_dir(&target)
            .await
            .map_err(|e| format!("SFTP 폴더 생성 실패 ('{safe_name}'): {e}"))?;
        let meta = sftp.metadata(&target).await.ok();
        let modified_ms = meta
            .as_ref()
            .and_then(|m| m.mtime)
            .map(|sec| (sec as u64).saturating_mul(1000))
            .or_else(|| Some(now_epoch_ms()));
        let permissions = meta
            .as_ref()
            .and_then(|m| m.permissions)
            .map(format_unix_permissions)
            .or_else(|| Some("rwxr-xr-x".to_string()));

        Ok(RemoteFileEntryDto {
            name: safe_name,
            path: target,
            is_dir: true,
            size: 0,
            modified_ms,
            readonly: false,
            permissions,
        })
    }
    .await;

    let _ = sftp.close().await;
    let _ = session
        .disconnect(russh::Disconnect::ByApplication, "", "en")
        .await;
    res
}

#[allow(clippy::too_many_arguments)]
pub async fn run_sftp_upload<F>(
    cfg: SshTunnelConfigDto,
    password: Option<String>,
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

    let (session, sftp) = match open_sftp_session(&cfg, password.as_deref()).await {
        Ok(pair) => pair,
        Err(err) => {
            job.status = TransferStatus::Failed;
            job.error = Some(err);
            job.updated_at_ms = now_epoch_ms();
            emit(&job);
            return;
        }
    };

    let result: Result<(String, String, u64), Option<String>> = async {
        let safe_name = validate_single_entry_name(&file_name).map_err(Some)?;
        let resolved_dir = sftp
            .canonicalize(remote_dir.trim())
            .await
            .map_err(|e| Some(format!("SFTP 업로드 디렉터리 확인 실패: {e}")))?;

        let existing_names: Vec<String> = match sftp.read_dir(&resolved_dir).await {
            Ok(rd) => rd.map(|e| e.file_name()).collect(),
            Err(_) => Vec::new(),
        };
        let final_name = resolve_conflict_name(&safe_name, conflict_policy, |cand| {
            existing_names.iter().any(|e| e == cand)
        });
        let final_remote_path = posix_join(&resolved_dir, &final_name);
        let short_id: String = job
            .transfer_id
            .chars()
            .filter(|c| c.is_ascii_alphanumeric())
            .take(12)
            .collect();
        let part_remote_path = posix_join(&resolved_dir, &format!(".{final_name}.prism-part.{short_id}"));

        job.file_name = final_name;
        job.remote_path = final_remote_path.clone();
        emit(&job);

        let mut local_file = tokio::fs::File::open(&local_path)
            .await
            .map_err(|e| Some(format!("로컬 파일 열기 실패: {e}")))?;
        let mut remote_file = sftp
            .open_with_flags(
                &part_remote_path,
                OpenFlags::CREATE | OpenFlags::TRUNCATE | OpenFlags::WRITE,
            )
            .await
            .map_err(|e| Some(format!("원격 임시 파일 생성 실패: {e}")))?;

        let mut buf = vec![0u8; DEFAULT_TRANSFER_CHUNK_SIZE];
        let mut hasher = Sha256::new();
        let mut transferred: u64 = 0;
        let start_instant = Instant::now();
        let mut last_emit = Instant::now() - Duration::from_millis(100);

        loop {
            if cancel.is_cancelled() {
                let _ = remote_file.shutdown().await;
                let _ = sftp.remove_file(&part_remote_path).await;
                return Err(None);
            }

            let n = local_file
                .read(&mut buf)
                .await
                .map_err(|e| Some(format!("로컬 파일 읽기 실패: {e}")))?;
            if n == 0 {
                break;
            }

            if let Err(err) = remote_file.write_all(&buf[..n]).await {
                let _ = remote_file.shutdown().await;
                let _ = sftp.remove_file(&part_remote_path).await;
                return Err(Some(format!("SFTP 원격 쓰기 실패: {err}")));
            }
            hasher.update(&buf[..n]);
            transferred = transferred.saturating_add(n as u64);

            let elapsed_s = start_instant.elapsed().as_secs_f64().max(0.001);
            let bps = (transferred as f64 / elapsed_s) as u64;
            let remaining = job.total_bytes.saturating_sub(transferred);
            job.transferred_bytes = transferred;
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

        remote_file
            .flush()
            .await
            .map_err(|e| Some(format!("SFTP 플러시 실패: {e}")))?;
        let _ = remote_file.shutdown().await;

        if cancel.is_cancelled() {
            let _ = sftp.remove_file(&part_remote_path).await;
            return Err(None);
        }

        job.status = TransferStatus::Verifying;
        job.transferred_bytes = transferred;
        job.updated_at_ms = now_epoch_ms();
        emit(&job);

        if conflict_policy == FileConflictPolicy::Overwrite
            && sftp.try_exists(&final_remote_path).await.unwrap_or(false)
        {
            let _ = sftp.remove_file(&final_remote_path).await;
        }
        if let Err(err) = sftp.rename(&part_remote_path, &final_remote_path).await {
            let _ = sftp.remove_file(&part_remote_path).await;
            return Err(Some(format!("SFTP 파일 최종 이름 변경 실패: {err}")));
        }

        let sha = encode_hex_lower(&hasher.finalize());
        Ok((final_remote_path, sha, transferred))
    }
    .await;

    let _ = sftp.close().await;
    let _ = session
        .disconnect(russh::Disconnect::ByApplication, "", "en")
        .await;

    match result {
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
pub async fn run_sftp_download<F>(
    cfg: SshTunnelConfigDto,
    password: Option<String>,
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

    let (session, sftp) = match open_sftp_session(&cfg, password.as_deref()).await {
        Ok(pair) => pair,
        Err(err) => {
            job.status = TransferStatus::Failed;
            job.error = Some(err);
            job.updated_at_ms = now_epoch_ms();
            emit(&job);
            return;
        }
    };

    let part_path = part_temp_path(&final_path, &job.transfer_id);
    let result: Result<(String, u64), Option<String>> = async {
        let meta = sftp
            .metadata(&remote_path)
            .await
            .map_err(|e| Some(format!("원격 파일 메타데이터 조회 실패: {e}")))?;
        if meta.is_dir() {
            return Err(Some("디렉터리는 직접 다운로드할 수 없습니다.".to_string()));
        }
        job.total_bytes = meta.size.unwrap_or(0);
        emit(&job);

        let mut remote_file = sftp
            .open(&remote_path)
            .await
            .map_err(|e| Some(format!("SFTP 원격 파일 열기 실패: {e}")))?;
        let mut local_file = tokio::fs::OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .open(&part_path)
            .await
            .map_err(|e| Some(format!("로컬 임시 파일 생성 실패: {e}")))?;

        let mut buf = vec![0u8; DEFAULT_TRANSFER_CHUNK_SIZE];
        let mut hasher = Sha256::new();
        let mut transferred: u64 = 0;
        let start_instant = Instant::now();
        let mut last_emit = Instant::now() - Duration::from_millis(100);

        loop {
            if cancel.is_cancelled() {
                drop(local_file);
                let _ = tokio::fs::remove_file(&part_path).await;
                return Err(None);
            }

            let n = remote_file
                .read(&mut buf)
                .await
                .map_err(|e| Some(format!("SFTP 원격 파일 읽기 실패: {e}")))?;
            if n == 0 {
                break;
            }

            if let Err(err) = local_file.write_all(&buf[..n]).await {
                drop(local_file);
                let _ = tokio::fs::remove_file(&part_path).await;
                return Err(Some(format!("로컬 파일 쓰기 실패: {err}")));
            }
            hasher.update(&buf[..n]);
            transferred = transferred.saturating_add(n as u64);

            let elapsed_s = start_instant.elapsed().as_secs_f64().max(0.001);
            let bps = (transferred as f64 / elapsed_s) as u64;
            let remaining = job.total_bytes.saturating_sub(transferred);
            job.transferred_bytes = transferred;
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

        local_file
            .flush()
            .await
            .map_err(|e| Some(format!("로컬 파일 플러시 실패: {e}")))?;
        drop(local_file);

        if cancel.is_cancelled() {
            let _ = tokio::fs::remove_file(&part_path).await;
            return Err(None);
        }

        job.status = TransferStatus::Verifying;
        job.transferred_bytes = transferred;
        job.updated_at_ms = now_epoch_ms();
        emit(&job);

        let overwrite = conflict_policy == FileConflictPolicy::Overwrite;
        finalize_part_file(&part_path, &final_path, overwrite)
            .await
            .map_err(Some)?;

        let sha = encode_hex_lower(&hasher.finalize());
        Ok((sha, transferred))
    }
    .await;

    let _ = sftp.close().await;
    let _ = session
        .disconnect(russh::Disconnect::ByApplication, "", "en")
        .await;

    match result {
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

#[allow(dead_code)]
pub fn sftp_path_exists_helper(_p: &Path) {}
