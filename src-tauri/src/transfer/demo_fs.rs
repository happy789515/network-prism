use crate::capture::CancelSignal;
use crate::models::{
    now_epoch_ms, FileConflictPolicy, HostOs, RemoteDirListingDto, RemoteFileEntryDto,
    TransferDirection, TransferJobDto, TransferStatus, TransferTransport,
};
use parking_lot::RwLock;
use prism_core::transfer::{
    encode_hex_lower, finalize_part_file, part_temp_path, resolve_conflict_name,
    resolve_conflict_target_path, sort_remote_entries, validate_single_entry_name,
};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

#[derive(Debug, Clone)]
struct DemoFsNode {
    name: String,
    is_dir: bool,
    size: u64,
    modified_ms: u64,
    readonly: bool,
    permissions: String,
    /// Optional synthetic or uploaded payload bytes (for small files or uploaded preview).
    content: Option<Vec<u8>>,
}

#[derive(Debug)]
pub struct DemoVirtualFs {
    host_id: String,
    os: HostOs,
    home_path: String,
    /// Map of normalized directory path -> map of child name -> DemoFsNode.
    dirs: HashMap<String, HashMap<String, DemoFsNode>>,
}

impl DemoVirtualFs {
    pub fn new_for_host(host_id: &str, os: HostOs) -> Self {
        let now = now_epoch_ms();
        let mut fs = Self {
            host_id: host_id.to_string(),
            os,
            home_path: match os {
                HostOs::Linux => "/home/ubuntu".to_string(),
                HostOs::Windows => r"C:\Builds".to_string(),
            },
            dirs: HashMap::new(),
        };

        match os {
            HostOs::Linux => {
                fs.ensure_dir("/", now - 86_400_000 * 30, "rwxr-xr-x", true);
                fs.ensure_dir("/home", now - 86_400_000 * 25, "rwxr-xr-x", true);
                fs.ensure_dir("/home/ubuntu", now - 86_400_000 * 2, "rwxr-xr-x", false);
                fs.ensure_dir("/home/ubuntu/backups", now - 3_600_000 * 12, "rwxr-xr-x", false);
                fs.ensure_dir("/home/ubuntu/releases", now - 3_600_000 * 4, "rwxr-xr-x", false);
                fs.ensure_dir("/var", now - 86_400_000 * 30, "rwxr-xr-x", true);
                fs.ensure_dir("/var/log", now - 86_400_000 * 10, "rwxr-xr-x", true);
                fs.ensure_dir("/var/log/nginx", now - 1_800_000, "rwxr-xr-x", false);
                fs.ensure_dir("/etc", now - 86_400_000 * 30, "rwxr-xr-x", true);
                fs.ensure_dir("/etc/prism", now - 7_200_000, "rwxr-xr-x", false);

                fs.add_file(
                    "/home/ubuntu",
                    "deploy.sh",
                    2_480,
                    now - 7_200_000,
                    "rwxr-xr-x",
                    false,
                    Some(b"#!/usr/bin/env bash\nset -euo pipefail\necho 'Deploying Network Prism Prod Linux...'\n".to_vec()),
                );
                fs.add_file(
                    "/home/ubuntu",
                    "docker-compose.yml",
                    4_120,
                    now - 86_400_000,
                    "rw-r--r--",
                    false,
                    Some(b"services:\n  api:\n    image: prism-api:2.4.1\n    ports:\n      - '443:443'\n".to_vec()),
                );
                fs.add_file(
                    "/home/ubuntu",
                    "README.md",
                    1_920,
                    now - 86_400_000 * 3,
                    "rw-r--r--",
                    false,
                    Some(b"# Prod Linux (Seoul)\nSimulated Network Prism Galaxy host filesystem.\n".to_vec()),
                );
                fs.add_file(
                    "/home/ubuntu/backups",
                    "db-snapshot-2026.sql.gz",
                    6_400_000,
                    now - 3_600_000 * 12,
                    "rw-r-----",
                    false,
                    None,
                );
                fs.add_file(
                    "/home/ubuntu/backups",
                    "nginx-conf.tar.gz",
                    420_000,
                    now - 86_400_000 * 2,
                    "rw-r--r--",
                    false,
                    None,
                );
                fs.add_file(
                    "/home/ubuntu/releases",
                    "api-server-v2.4.1.tar.gz",
                    8_600_000,
                    now - 3_600_000 * 4,
                    "rw-r--r--",
                    false,
                    None,
                );
                fs.add_file(
                    "/home/ubuntu/releases",
                    "checksums.sha256",
                    2_048,
                    now - 3_600_000 * 4,
                    "rw-r--r--",
                    false,
                    Some(b"e3b0c44298fc1c149afbf4c8996fb924  api-server-v2.4.1.tar.gz\n".to_vec()),
                );
                fs.add_file(
                    "/var/log/nginx",
                    "access.log",
                    3_200_000,
                    now - 60_000,
                    "rw-r-----",
                    true,
                    None,
                );
                fs.add_file(
                    "/var/log/nginx",
                    "error.log",
                    148_000,
                    now - 300_000,
                    "rw-r-----",
                    true,
                    None,
                );
                fs.add_file(
                    "/etc/prism",
                    "prism-agent.toml",
                    1_850,
                    now - 7_200_000,
                    "rw-r--r--",
                    false,
                    Some(b"[agent]\nlisten = \"127.0.0.1:7749\"\nallow_file_transfer = true\n".to_vec()),
                );
                fs.add_file(
                    "/etc/prism",
                    "tls-policy.yaml",
                    3_240,
                    now - 86_400_000 * 5,
                    "r--r--r--",
                    true,
                    Some(b"min_version: TLS1.3\nciphers:\n  - TLS_AES_256_GCM_SHA384\n".to_vec()),
                );
            }
            HostOs::Windows => {
                fs.ensure_dir(r"C:\", now - 86_400_000 * 30, "r--", true);
                fs.ensure_dir(r"C:\Builds", now - 3_600_000 * 3, "rw-", false);
                fs.ensure_dir(r"C:\Builds\artifacts", now - 1_800_000, "rw-", false);
                fs.ensure_dir(r"C:\Builds\logs", now - 600_000, "rw-", false);
                fs.ensure_dir(r"C:\Logs", now - 3_600_000, "rw-", false);

                fs.add_file(
                    r"C:\Builds",
                    "build-pipeline.ps1",
                    3_840,
                    now - 7_200_000,
                    "rw-",
                    false,
                    Some(b"$ErrorActionPreference = 'Stop'\nWrite-Host 'Running Win Build Runner pipeline...'\n".to_vec()),
                );
                fs.add_file(
                    r"C:\Builds\artifacts",
                    "network-prism-setup.exe",
                    7_800_000,
                    now - 1_800_000,
                    "rw-",
                    false,
                    None,
                );
                fs.add_file(
                    r"C:\Builds\artifacts",
                    "prism-agent-x64.zip",
                    4_500_000,
                    now - 1_800_000,
                    "rw-",
                    false,
                    None,
                );
                fs.add_file(
                    r"C:\Builds\artifacts",
                    "symbols.pdb",
                    5_200_000,
                    now - 3_600_000,
                    "rw-",
                    false,
                    None,
                );
                fs.add_file(
                    r"C:\Builds\logs",
                    "cargo-release.log",
                    1_650_000,
                    now - 600_000,
                    "rw-",
                    false,
                    None,
                );
                fs.add_file(
                    r"C:\Builds\logs",
                    "tsc-check.log",
                    48_200,
                    now - 600_000,
                    "rw-",
                    false,
                    Some(b"tsc --noEmit: 0 errors found.\r\n".to_vec()),
                );
                fs.add_file(
                    r"C:\Logs",
                    "runner-health.json",
                    4_096,
                    now - 120_000,
                    "rw-",
                    false,
                    Some(b"{\"status\":\"healthy\",\"activeJobs\":2}\r\n".to_vec()),
                );
            }
        }

        fs
    }

    pub fn separator(&self) -> &'static str {
        match self.os {
            HostOs::Linux => "/",
            HostOs::Windows => "\\",
        }
    }

    pub fn normalize_path(&self, raw: Option<&str>) -> String {
        let trimmed = raw.map(str::trim).unwrap_or("");
        if trimmed.is_empty() || trimmed == "~" {
            return self.home_path.clone();
        }
        match self.os {
            HostOs::Linux => {
                let replaced = trimmed.replace('\\', "/");
                let mut parts: Vec<&str> = Vec::new();
                for seg in replaced.split('/') {
                    match seg {
                        "" | "." => {}
                        ".." => {
                            parts.pop();
                        }
                        other => parts.push(other),
                    }
                }
                if parts.is_empty() {
                    "/".to_string()
                } else {
                    format!("/{}", parts.join("/"))
                }
            }
            HostOs::Windows => {
                let replaced = trimmed.replace('/', "\\");
                let (drive, rest) = if replaced.len() >= 2 && replaced.as_bytes()[1] == b':' {
                    (
                        format!("{}:", replaced.chars().next().unwrap().to_ascii_uppercase()),
                        &replaced[2..],
                    )
                } else {
                    ("C:".to_string(), replaced.as_str())
                };
                let mut parts: Vec<&str> = Vec::new();
                for seg in rest.split('\\') {
                    match seg {
                        "" | "." => {}
                        ".." => {
                            parts.pop();
                        }
                        other => parts.push(other),
                    }
                }
                if parts.is_empty() {
                    format!("{drive}\\")
                } else {
                    format!("{drive}\\{}", parts.join("\\"))
                }
            }
        }
    }

    fn parent_of(&self, normalized: &str) -> Option<String> {
        match self.os {
            HostOs::Linux => {
                if normalized == "/" {
                    return None;
                }
                let trimmed = normalized.trim_end_matches('/');
                let idx = trimmed.rfind('/')?;
                if idx == 0 {
                    Some("/".to_string())
                } else {
                    Some(trimmed[..idx].to_string())
                }
            }
            HostOs::Windows => {
                if normalized.len() <= 3 && normalized.ends_with('\\') {
                    return None;
                }
                let trimmed = normalized.trim_end_matches('\\');
                let idx = trimmed.rfind('\\')?;
                if idx <= 2 {
                    Some(format!("{}\\", &trimmed[..idx]))
                } else {
                    Some(trimmed[..idx].to_string())
                }
            }
        }
    }

    fn join_path(&self, dir: &str, name: &str) -> String {
        let sep = self.separator();
        if dir.ends_with(sep) {
            format!("{dir}{name}")
        } else {
            format!("{dir}{sep}{name}")
        }
    }

    fn ensure_dir(&mut self, path: &str, modified_ms: u64, perms: &str, readonly: bool) {
        let norm = self.normalize_path(Some(path));
        self.dirs.entry(norm.clone()).or_default();
        if let Some(parent) = self.parent_of(&norm) {
            let name = norm
                .rsplit(self.separator())
                .next()
                .unwrap_or(&norm)
                .to_string();
            if !name.is_empty() {
                self.dirs.entry(parent).or_default().insert(
                    name.clone(),
                    DemoFsNode {
                        name,
                        is_dir: true,
                        size: 0,
                        modified_ms,
                        readonly,
                        permissions: perms.to_string(),
                        content: None,
                    },
                );
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn add_file(
        &mut self,
        dir: &str,
        name: &str,
        size: u64,
        modified_ms: u64,
        perms: &str,
        readonly: bool,
        content: Option<Vec<u8>>,
    ) {
        let norm_dir = self.normalize_path(Some(dir));
        self.dirs.entry(norm_dir).or_default().insert(
            name.to_string(),
            DemoFsNode {
                name: name.to_string(),
                is_dir: false,
                size,
                modified_ms,
                readonly,
                permissions: perms.to_string(),
                content,
            },
        );
    }

    pub fn list_dir(&self, path: Option<&str>) -> Result<RemoteDirListingDto, String> {
        let norm = self.normalize_path(path);
        let children = self
            .dirs
            .get(&norm)
            .ok_or_else(|| format!("데모 원격 경로를 찾을 수 없습니다: {norm}"))?;

        let mut entries: Vec<RemoteFileEntryDto> = children
            .values()
            .map(|node| RemoteFileEntryDto {
                name: node.name.clone(),
                path: self.join_path(&norm, &node.name),
                is_dir: node.is_dir,
                size: node.size,
                modified_ms: Some(node.modified_ms),
                readonly: node.readonly,
                permissions: Some(node.permissions.clone()),
            })
            .collect();
        sort_remote_entries(&mut entries);

        Ok(RemoteDirListingDto {
            host_id: self.host_id.clone(),
            transport: TransferTransport::Demo,
            parent_path: self.parent_of(&norm),
            current_path: norm,
            separator: self.separator().to_string(),
            entries,
        })
    }

    pub fn create_dir(
        &mut self,
        parent_path: &str,
        name: &str,
    ) -> Result<RemoteFileEntryDto, String> {
        let safe_name = validate_single_entry_name(name)?;
        let norm_parent = self.normalize_path(Some(parent_path));
        let Some(children) = self.dirs.get(&norm_parent) else {
            return Err(format!("상위 디렉터리를 찾을 수 없습니다: {norm_parent}"));
        };
        if children.contains_key(&safe_name) {
            return Err(format!("이미 존재하는 항목입니다: {safe_name}"));
        }

        let new_path = self.join_path(&norm_parent, &safe_name);
        let now = now_epoch_ms();
        let perms = match self.os {
            HostOs::Linux => "rwxr-xr-x",
            HostOs::Windows => "rw-",
        };
        self.ensure_dir(&new_path, now, perms, false);

        Ok(RemoteFileEntryDto {
            name: safe_name,
            path: new_path,
            is_dir: true,
            size: 0,
            modified_ms: Some(now),
            readonly: false,
            permissions: Some(perms.to_string()),
        })
    }

    pub fn resolve_upload_target(
        &self,
        remote_dir: &str,
        file_name: &str,
        policy: FileConflictPolicy,
    ) -> Result<(String, String, String), String> {
        let safe_name = validate_single_entry_name(file_name)?;
        let norm_dir = self.normalize_path(Some(remote_dir));
        let children = self
            .dirs
            .get(&norm_dir)
            .ok_or_else(|| format!("업로드 대상 디렉터리를 찾을 수 없습니다: {norm_dir}"))?;

        let final_name = resolve_conflict_name(&safe_name, policy, |cand| children.contains_key(cand));
        let full_path = self.join_path(&norm_dir, &final_name);
        Ok((norm_dir, final_name, full_path))
    }

    pub fn register_uploaded_file(&mut self, norm_dir: &str, file_name: &str, size: u64, content: Option<Vec<u8>>) {
        let perms = match self.os {
            HostOs::Linux => "rw-r--r--",
            HostOs::Windows => "rw-",
        };
        self.add_file(norm_dir, file_name, size, now_epoch_ms(), perms, false, content);
    }

    pub fn lookup_file_for_download(&self, remote_path: &str) -> Result<(String, u64, Option<Vec<u8>>), String> {
        let norm = self.normalize_path(Some(remote_path));
        let parent = self
            .parent_of(&norm)
            .ok_or_else(|| format!("파일 경로가 올바르지 않습니다: {norm}"))?;
        let name = norm
            .rsplit(self.separator())
            .next()
            .filter(|s| !s.is_empty())
            .ok_or_else(|| format!("파일 이름을 확인할 수 없습니다: {norm}"))?;
        let node = self
            .dirs
            .get(&parent)
            .and_then(|c| c.get(name))
            .ok_or_else(|| format!("원격 파일을 찾을 수 없습니다: {norm}"))?;
        if node.is_dir {
            return Err("디렉터리는 직접 다운로드할 수 없습니다. 파일을 선택하세요.".to_string());
        }
        Ok((node.name.clone(), node.size, node.content.clone()))
    }
}

/// Runs a simulated chunked upload from a real local file into the Demo virtual FS,
/// computing a real SHA-256 hash and emitting ~30Hz progress updates.
#[allow(clippy::too_many_arguments)]
pub async fn run_demo_upload<F>(
    fs: Arc<RwLock<DemoVirtualFs>>,
    norm_dir: String,
    final_name: String,
    local_path: PathBuf,
    mut job: TransferJobDto,
    cancel: CancelSignal,
    emit: F,
) where
    F: Fn(&TransferJobDto) + Send + Sync + 'static,
{
    job.status = TransferStatus::Transferring;
    job.updated_at_ms = now_epoch_ms();
    emit(&job);

    let mut file = match tokio::fs::File::open(&local_path).await {
        Ok(f) => f,
        Err(err) => {
            job.status = TransferStatus::Failed;
            job.error = Some(format!("로컬 파일 열기 실패: {err}"));
            job.updated_at_ms = now_epoch_ms();
            emit(&job);
            return;
        }
    };

    let total = job.total_bytes;
    let chunk_size: usize = 64 * 1024;
    // Pace demo transfers so even small/medium files animate smoothly (~1.2–3.0s) for 3D VFX
    let target_chunks = ((total.max(1) + chunk_size as u64 - 1) / chunk_size as u64).max(1);
    let per_chunk_delay_ms = (1800 / target_chunks).clamp(18, 95);

    let mut buf = vec![0u8; chunk_size];
    let mut hasher = Sha256::new();
    let mut preview_bytes: Option<Vec<u8>> = if total <= 256 * 1024 {
        Some(Vec::with_capacity(total as usize))
    } else {
        None
    };
    let start_instant = Instant::now();
    let mut last_emit = Instant::now() - Duration::from_millis(100);
    let mut transferred: u64 = 0;

    loop {
        if cancel.is_cancelled() {
            job.status = TransferStatus::Cancelled;
            job.bytes_per_sec = 0;
            job.eta_seconds = None;
            job.updated_at_ms = now_epoch_ms();
            emit(&job);
            return;
        }

        let n = match file.read(&mut buf).await {
            Ok(0) => break,
            Ok(n) => n,
            Err(err) => {
                job.status = TransferStatus::Failed;
                job.error = Some(format!("로컬 파일 읽기 오류: {err}"));
                job.bytes_per_sec = 0;
                job.eta_seconds = None;
                job.updated_at_ms = now_epoch_ms();
                emit(&job);
                return;
            }
        };

        hasher.update(&buf[..n]);
        if let Some(ref mut preview) = preview_bytes {
            preview.extend_from_slice(&buf[..n]);
        }
        transferred = transferred.saturating_add(n as u64);

        tokio::time::sleep(Duration::from_millis(per_chunk_delay_ms)).await;

        let elapsed_s = start_instant.elapsed().as_secs_f64().max(0.001);
        let bps = (transferred as f64 / elapsed_s) as u64;
        let remaining = total.saturating_sub(transferred);
        let eta = if bps > 0 {
            Some(remaining as f64 / bps as f64)
        } else {
            None
        };

        job.transferred_bytes = transferred;
        job.bytes_per_sec = bps;
        job.eta_seconds = eta;
        job.updated_at_ms = now_epoch_ms();

        if last_emit.elapsed() >= Duration::from_millis(32) {
            emit(&job);
            last_emit = Instant::now();
        }
    }

    if cancel.is_cancelled() {
        job.status = TransferStatus::Cancelled;
        job.bytes_per_sec = 0;
        job.eta_seconds = None;
        job.updated_at_ms = now_epoch_ms();
        emit(&job);
        return;
    }

    job.status = TransferStatus::Verifying;
    job.transferred_bytes = transferred;
    job.updated_at_ms = now_epoch_ms();
    emit(&job);
    tokio::time::sleep(Duration::from_millis(120)).await;

    let sha = encode_hex_lower(&hasher.finalize());
    fs.write()
        .register_uploaded_file(&norm_dir, &final_name, transferred, preview_bytes);

    job.status = TransferStatus::Completed;
    job.transferred_bytes = transferred;
    job.total_bytes = transferred;
    job.sha256 = Some(sha);
    job.eta_seconds = Some(0.0);
    job.updated_at_ms = now_epoch_ms();
    emit(&job);
}

/// Runs a simulated chunked download from the Demo virtual FS, writing real bytes to a local
/// `.part` file, verifying SHA-256, and atomically renaming into `local_save_path`.
#[allow(clippy::too_many_arguments)]
pub async fn run_demo_download<F>(
    file_size: u64,
    file_content: Option<Vec<u8>>,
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

    let part_path = part_temp_path(&final_path, &job.transfer_id);
    let mut out_file = match tokio::fs::OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(true)
        .open(&part_path)
        .await
    {
        Ok(f) => f,
        Err(err) => {
            job.status = TransferStatus::Failed;
            job.error = Some(format!("로컬 임시 파일 생성 실패: {err}"));
            job.updated_at_ms = now_epoch_ms();
            emit(&job);
            return;
        }
    };

    let chunk_size: usize = 64 * 1024;
    let total = file_content
        .as_ref()
        .map(|c| c.len() as u64)
        .unwrap_or(file_size);
    job.total_bytes = total;

    let target_chunks = ((total.max(1) + chunk_size as u64 - 1) / chunk_size as u64).max(1);
    let per_chunk_delay_ms = (2000 / target_chunks).clamp(18, 90);

    let mut hasher = Sha256::new();
    let mut transferred: u64 = 0;
    let start_instant = Instant::now();
    let mut last_emit = Instant::now() - Duration::from_millis(100);
    let mut pattern_buf = vec![0u8; chunk_size];
    for (idx, byte) in pattern_buf.iter_mut().enumerate() {
        *byte = b'A' + (idx % 26) as u8;
    }

    while transferred < total {
        if cancel.is_cancelled() {
            drop(out_file);
            let _ = tokio::fs::remove_file(&part_path).await;
            job.status = TransferStatus::Cancelled;
            job.bytes_per_sec = 0;
            job.eta_seconds = None;
            job.updated_at_ms = now_epoch_ms();
            emit(&job);
            return;
        }

        let to_write = ((total - transferred) as usize).min(chunk_size);
        let slice: &[u8] = if let Some(ref content) = file_content {
            let start = transferred as usize;
            &content[start..start + to_write]
        } else {
            &pattern_buf[..to_write]
        };

        if let Err(err) = out_file.write_all(slice).await {
            drop(out_file);
            let _ = tokio::fs::remove_file(&part_path).await;
            job.status = TransferStatus::Failed;
            job.error = Some(format!("로컬 파일 쓰기 실패: {err}"));
            job.bytes_per_sec = 0;
            job.eta_seconds = None;
            job.updated_at_ms = now_epoch_ms();
            emit(&job);
            return;
        }

        hasher.update(slice);
        transferred = transferred.saturating_add(to_write as u64);

        tokio::time::sleep(Duration::from_millis(per_chunk_delay_ms)).await;

        let elapsed_s = start_instant.elapsed().as_secs_f64().max(0.001);
        let bps = (transferred as f64 / elapsed_s) as u64;
        let remaining = total.saturating_sub(transferred);
        let eta = if bps > 0 {
            Some(remaining as f64 / bps as f64)
        } else {
            None
        };

        job.transferred_bytes = transferred;
        job.bytes_per_sec = bps;
        job.eta_seconds = eta;
        job.updated_at_ms = now_epoch_ms();

        if last_emit.elapsed() >= Duration::from_millis(32) {
            emit(&job);
            last_emit = Instant::now();
        }
    }

    if let Err(err) = out_file.flush().await {
        drop(out_file);
        let _ = tokio::fs::remove_file(&part_path).await;
        job.status = TransferStatus::Failed;
        job.error = Some(format!("로컬 파일 플러시 실패: {err}"));
        job.updated_at_ms = now_epoch_ms();
        emit(&job);
        return;
    }
    drop(out_file);

    if cancel.is_cancelled() {
        let _ = tokio::fs::remove_file(&part_path).await;
        job.status = TransferStatus::Cancelled;
        job.bytes_per_sec = 0;
        job.eta_seconds = None;
        job.updated_at_ms = now_epoch_ms();
        emit(&job);
        return;
    }

    job.status = TransferStatus::Verifying;
    job.transferred_bytes = transferred;
    job.updated_at_ms = now_epoch_ms();
    emit(&job);
    tokio::time::sleep(Duration::from_millis(100)).await;

    let overwrite = conflict_policy == FileConflictPolicy::Overwrite;
    if let Err(err) = finalize_part_file(&part_path, &final_path, overwrite).await {
        let _ = tokio::fs::remove_file(&part_path).await;
        job.status = TransferStatus::Failed;
        job.error = Some(err);
        job.updated_at_ms = now_epoch_ms();
        emit(&job);
        return;
    }

    let sha = encode_hex_lower(&hasher.finalize());
    job.status = TransferStatus::Completed;
    job.transferred_bytes = transferred;
    job.sha256 = Some(sha);
    job.eta_seconds = Some(0.0);
    job.updated_at_ms = now_epoch_ms();
    emit(&job);
}

#[allow(dead_code)]
pub fn demo_direction_placeholder(_dir: TransferDirection) {}
