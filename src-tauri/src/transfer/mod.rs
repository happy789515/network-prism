pub mod agent;
pub mod demo_fs;
pub mod local_fs;
pub mod sftp;

use crate::capture::CancelSignal;
use crate::hub::{HostHub, HostTransferTarget};
use crate::models::{
    now_epoch_ms, FileConflictPolicy, RemoteDirListingDto, RemoteFileEntryDto, TransferDirection,
    TransferJobDto, TransferStatus, TransferTransport, LOCAL_HOST_ID,
};
use parking_lot::RwLock;
use prism_core::transfer::sanitize_host_folder_name;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use tauri::{AppHandle, Emitter};

pub const FILE_TRANSFER_PROGRESS_EVENT: &str = "file-transfer-progress";

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TransferSettingsDisk {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    default_download_dir: Option<String>,
}

pub struct TransferManager {
    jobs: Arc<RwLock<HashMap<String, TransferJobDto>>>,
    cancels: Arc<RwLock<HashMap<String, CancelSignal>>>,
    app_handle: Arc<RwLock<Option<AppHandle>>>,
    settings_path: RwLock<Option<PathBuf>>,
    custom_download_dir: RwLock<Option<String>>,
    next_transfer_seq: AtomicU64,
}

impl TransferManager {
    pub fn new() -> Self {
        Self {
            jobs: Arc::new(RwLock::new(HashMap::new())),
            cancels: Arc::new(RwLock::new(HashMap::new())),
            app_handle: Arc::new(RwLock::new(None)),
            settings_path: RwLock::new(None),
            custom_download_dir: RwLock::new(None),
            next_transfer_seq: AtomicU64::new(1),
        }
    }

    pub fn set_app_handle(&self, handle: AppHandle) {
        *self.app_handle.write() = Some(handle);
    }

    pub fn init_settings(&self, base_data_dir: PathBuf) {
        let path = base_data_dir.join("transfer_settings.json");
        *self.settings_path.write() = Some(path.clone());
        if let Ok(raw) = std::fs::read_to_string(&path) {
            if let Ok(parsed) = serde_json::from_str::<TransferSettingsDisk>(&raw) {
                let clean = parsed
                    .default_download_dir
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty());
                *self.custom_download_dir.write() = clean;
            }
        }
    }

    pub fn get_default_download_dir(
        &self,
        host_id: &str,
        host_label: Option<&str>,
    ) -> Result<String, String> {
        if let Some(custom) = self.custom_download_dir.read().clone() {
            let p = PathBuf::from(&custom);
            let _ = std::fs::create_dir_all(&p);
            return Ok(custom);
        }

        let downloads = resolve_user_downloads_dir();
        let host_segment = sanitize_host_folder_name(host_label.unwrap_or(host_id));
        let target = downloads.join("NetworkPrism").join(host_segment);
        std::fs::create_dir_all(&target)
            .map_err(|e| format!("기본 다운로드 폴더 생성 실패 ('{}'): {e}", target.display()))?;
        Ok(target.to_string_lossy().into_owned())
    }

    pub fn set_default_download_dir(&self, dir_path: String) -> Result<(), String> {
        let trimmed = dir_path.trim().to_string();
        let next_custom = if trimmed.is_empty() {
            None
        } else {
            let target = PathBuf::from(&trimmed);
            std::fs::create_dir_all(&target)
                .map_err(|e| format!("다운로드 폴더 생성 실패 ('{}'): {e}", target.display()))?;
            Some(trimmed)
        };

        *self.custom_download_dir.write() = next_custom.clone();

        if let Some(settings_path) = self.settings_path.read().clone() {
            if let Some(parent) = settings_path.parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            let payload = TransferSettingsDisk {
                default_download_dir: next_custom,
            };
            let json = serde_json::to_string_pretty(&payload)
                .map_err(|e| format!("설정 직렬화 실패: {e}"))?;
            std::fs::write(&settings_path, json)
                .map_err(|e| format!("다운로드 폴더 설정 저장 실패: {e}"))?;
        }
        Ok(())
    }

    pub fn open_local_folder(path: String) -> Result<(), String> {
        let trimmed = path.trim();
        if trimmed.is_empty() {
            return Err("열 경로가 비어 있습니다.".to_string());
        }
        let target = PathBuf::from(trimmed);
        if !target.exists() {
            if let Some(parent) = target.parent() {
                if parent.exists() {
                    return open_path_in_os_explorer(parent, false);
                }
            }
            return Err(format!("로컬 경로를 찾을 수 없습니다: {trimmed}"));
        }
        open_path_in_os_explorer(&target, target.is_file())
    }

    pub fn list_active_transfers(&self) -> Vec<TransferJobDto> {
        let mut items: Vec<TransferJobDto> = self.jobs.read().values().cloned().collect();
        items.sort_by(|a, b| {
            b.started_at_ms
                .cmp(&a.started_at_ms)
                .then_with(|| b.transfer_id.cmp(&a.transfer_id))
        });
        items
    }

    pub fn cancel_transfer(&self, transfer_id: &str) -> Result<(), String> {
        let trimmed = transfer_id.trim();
        if trimmed.is_empty() {
            return Err("취소할 transferId가 비어 있습니다.".to_string());
        }
        if let Some(cancel) = self.cancels.read().get(trimmed).cloned() {
            cancel.cancel();
            return Ok(());
        }
        if let Some(job) = self.jobs.read().get(trimmed) {
            if matches!(
                job.status,
                TransferStatus::Completed | TransferStatus::Failed | TransferStatus::Cancelled
            ) {
                return Ok(());
            }
        }
        Err(format!("진행 중인 전송 작업을 찾을 수 없습니다: {trimmed}"))
    }

    pub fn shutdown_all(&self) {
        let signals: Vec<CancelSignal> = self.cancels.write().drain().map(|(_, v)| v).collect();
        for sig in signals {
            sig.cancel();
        }
    }

    fn next_transfer_id(&self) -> String {
        let seq = self.next_transfer_seq.fetch_add(1, Ordering::Relaxed);
        format!("tx-{}-{seq}", now_epoch_ms())
    }

    fn make_emitter(&self) -> impl Fn(&TransferJobDto) + Send + Sync + 'static {
        let jobs = Arc::clone(&self.jobs);
        let cancels = Arc::clone(&self.cancels);
        let app_handle = Arc::clone(&self.app_handle);
        move |job: &TransferJobDto| {
            jobs.write().insert(job.transfer_id.clone(), job.clone());
            if matches!(
                job.status,
                TransferStatus::Completed | TransferStatus::Failed | TransferStatus::Cancelled
            ) {
                cancels.write().remove(&job.transfer_id);
            }
            if let Some(app) = app_handle.read().clone() {
                let _ = app.emit(FILE_TRANSFER_PROGRESS_EVENT, job);
            }
        }
    }

    pub async fn list_remote_dir(
        &self,
        hub: &Arc<HostHub>,
        host_id: &str,
        path: Option<String>,
    ) -> Result<RemoteDirListingDto, String> {
        if host_id == LOCAL_HOST_ID {
            return Err("로컬 호스트가 아닌 원격 호스트를 선택하세요.".to_string());
        }
        let target = hub.resolve_transfer_target(host_id)?;
        match target {
            HostTransferTarget::Demo { fs, .. } => fs.read().list_dir(path.as_deref()),
            HostTransferTarget::Agent {
                conn,
                sftp_fallback,
                ..
            } => match agent::agent_list_dir(hub, &conn, host_id, path.clone()).await {
                Ok(listing) => Ok(listing),
                Err(agent_err) => {
                    if let Some((cfg, password)) = sftp_fallback {
                        sftp::sftp_list_dir(&cfg, password.as_deref(), host_id, path.as_deref())
                            .await
                            .map_err(|sftp_err| {
                                format!("에이전트 조회 실패({agent_err}) · SFTP 폴백 실패({sftp_err})")
                            })
                    } else {
                        Err(agent_err)
                    }
                }
            },
            HostTransferTarget::Sftp { cfg, password, .. } => {
                sftp::sftp_list_dir(&cfg, password.as_deref(), host_id, path.as_deref()).await
            }
        }
    }

    pub async fn create_remote_dir(
        &self,
        hub: &Arc<HostHub>,
        host_id: &str,
        parent_path: String,
        name: String,
    ) -> Result<RemoteFileEntryDto, String> {
        if host_id == LOCAL_HOST_ID {
            return Err("로컬 호스트가 아닌 원격 호스트를 선택하세요.".to_string());
        }
        let target = hub.resolve_transfer_target(host_id)?;
        match target {
            HostTransferTarget::Demo { fs, .. } => fs.write().create_dir(&parent_path, &name),
            HostTransferTarget::Agent {
                conn,
                sftp_fallback,
                ..
            } => match agent::agent_create_dir(hub, &conn, parent_path.clone(), name.clone()).await
            {
                Ok(entry) => Ok(entry),
                Err(agent_err) => {
                    if let Some((cfg, password)) = sftp_fallback {
                        sftp::sftp_create_dir(&cfg, password.as_deref(), &parent_path, &name)
                            .await
                            .map_err(|sftp_err| {
                                format!("에이전트 폴더 생성 실패({agent_err}) · SFTP 폴백 실패({sftp_err})")
                            })
                    } else {
                        Err(agent_err)
                    }
                }
            },
            HostTransferTarget::Sftp { cfg, password, .. } => {
                sftp::sftp_create_dir(&cfg, password.as_deref(), &parent_path, &name).await
            }
        }
    }

    pub async fn start_file_upload(
        &self,
        hub: Arc<HostHub>,
        host_id: String,
        local_path: String,
        remote_dir: String,
        conflict_policy: FileConflictPolicy,
    ) -> Result<TransferJobDto, String> {
        if host_id == LOCAL_HOST_ID {
            return Err("로컬 호스트가 아닌 원격 호스트를 선택하세요.".to_string());
        }

        let local_pb = PathBuf::from(local_path.trim());
        let meta = tokio::fs::metadata(&local_pb)
            .await
            .map_err(|e| format!("업로드할 로컬 파일을 찾을 수 없습니다: {e}"))?;
        if !meta.is_file() {
            return Err("폴더가 아닌 일반 파일만 업로드할 수 있습니다.".to_string());
        }
        let total_bytes = meta.len();
        let file_name = local_pb
            .file_name()
            .and_then(|s| s.to_str())
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "로컬 파일 이름을 확인할 수 없습니다.".to_string())?
            .to_string();

        let target = hub.resolve_transfer_target(&host_id)?;
        let now = now_epoch_ms();
        let transfer_id = self.next_transfer_id();
        let cancel = CancelSignal::new();

        let (host_label, transport, initial_remote_path) = match &target {
            HostTransferTarget::Demo { host_label, fs } => {
                let (_, final_name, full_path) =
                    fs.read()
                        .resolve_upload_target(&remote_dir, &file_name, conflict_policy)?;
                (host_label.clone(), TransferTransport::Demo, (final_name, full_path))
            }
            HostTransferTarget::Agent { host_label, .. } => {
                let sep = if remote_dir.contains('\\') { "\\" } else { "/" };
                let full = if remote_dir.ends_with(sep) {
                    format!("{remote_dir}{file_name}")
                } else {
                    format!("{remote_dir}{sep}{file_name}")
                };
                (host_label.clone(), TransferTransport::Agent, (file_name.clone(), full))
            }
            HostTransferTarget::Sftp { host_label, .. } => {
                let full = if remote_dir.ends_with('/') {
                    format!("{remote_dir}{file_name}")
                } else {
                    format!("{remote_dir}/{file_name}")
                };
                (host_label.clone(), TransferTransport::Sftp, (file_name.clone(), full))
            }
        };

        let job = TransferJobDto {
            transfer_id: transfer_id.clone(),
            host_id: host_id.clone(),
            host_label,
            transport,
            direction: TransferDirection::Upload,
            file_name: initial_remote_path.0.clone(),
            local_path: local_pb.to_string_lossy().into_owned(),
            remote_path: initial_remote_path.1,
            total_bytes,
            transferred_bytes: 0,
            bytes_per_sec: 0,
            eta_seconds: None,
            status: TransferStatus::Queued,
            error: None,
            sha256: None,
            started_at_ms: now,
            updated_at_ms: now,
        };

        self.cancels.write().insert(transfer_id.clone(), cancel.clone());
        let emitter = self.make_emitter();
        emitter(&job);

        let job_for_task = job.clone();
        match target {
            HostTransferTarget::Demo { fs, .. } => {
                let (norm_dir, final_name, _) =
                    fs.read()
                        .resolve_upload_target(&remote_dir, &file_name, conflict_policy)?;
                tokio::spawn(async move {
                    demo_fs::run_demo_upload(
                        fs,
                        norm_dir,
                        final_name,
                        local_pb,
                        job_for_task,
                        cancel,
                        emitter,
                    )
                    .await;
                });
            }
            HostTransferTarget::Agent { conn, .. } => {
                tokio::spawn(async move {
                    agent::run_agent_upload(
                        hub,
                        conn,
                        local_pb,
                        remote_dir,
                        file_name,
                        conflict_policy,
                        job_for_task,
                        cancel,
                        emitter,
                    )
                    .await;
                });
            }
            HostTransferTarget::Sftp { cfg, password, .. } => {
                tokio::spawn(async move {
                    sftp::run_sftp_upload(
                        cfg,
                        password,
                        local_pb,
                        remote_dir,
                        file_name,
                        conflict_policy,
                        job_for_task,
                        cancel,
                        emitter,
                    )
                    .await;
                });
            }
        }

        Ok(job)
    }

    pub async fn start_file_download(
        &self,
        hub: Arc<HostHub>,
        host_id: String,
        remote_path: String,
        local_save_path: String,
        conflict_policy: FileConflictPolicy,
    ) -> Result<TransferJobDto, String> {
        if host_id == LOCAL_HOST_ID {
            return Err("로컬 호스트가 아닌 원격 호스트를 선택하세요.".to_string());
        }
        let remote_trimmed = remote_path.trim().to_string();
        if remote_trimmed.is_empty() {
            return Err("다운로드할 원격 파일 경로가 비어 있습니다.".to_string());
        }
        let local_trimmed = local_save_path.trim();
        if local_trimmed.is_empty() {
            return Err("로컬 저장 경로가 비어 있습니다.".to_string());
        }
        let local_pb = PathBuf::from(local_trimmed);

        let target = hub.resolve_transfer_target(&host_id)?;
        let now = now_epoch_ms();
        let transfer_id = self.next_transfer_id();
        let cancel = CancelSignal::new();

        let fallback_name = remote_trimmed
            .rsplit(['/', '\\'])
            .next()
            .filter(|s| !s.is_empty())
            .unwrap_or("download.bin")
            .to_string();

        let (host_label, transport, file_name, total_bytes, demo_payload) = match &target {
            HostTransferTarget::Demo { host_label, fs } => {
                let (name, size, content) = fs.read().lookup_file_for_download(&remote_trimmed)?;
                (
                    host_label.clone(),
                    TransferTransport::Demo,
                    name,
                    size,
                    Some((size, content)),
                )
            }
            HostTransferTarget::Agent { host_label, .. } => (
                host_label.clone(),
                TransferTransport::Agent,
                fallback_name,
                0,
                None,
            ),
            HostTransferTarget::Sftp { host_label, .. } => (
                host_label.clone(),
                TransferTransport::Sftp,
                fallback_name,
                0,
                None,
            ),
        };

        let job = TransferJobDto {
            transfer_id: transfer_id.clone(),
            host_id: host_id.clone(),
            host_label,
            transport,
            direction: TransferDirection::Download,
            file_name,
            local_path: local_pb.to_string_lossy().into_owned(),
            remote_path: remote_trimmed.clone(),
            total_bytes,
            transferred_bytes: 0,
            bytes_per_sec: 0,
            eta_seconds: None,
            status: TransferStatus::Queued,
            error: None,
            sha256: None,
            started_at_ms: now,
            updated_at_ms: now,
        };

        self.cancels.write().insert(transfer_id.clone(), cancel.clone());
        let emitter = self.make_emitter();
        emitter(&job);

        let job_for_task = job.clone();
        match target {
            HostTransferTarget::Demo { .. } => {
                let (size, content) = demo_payload.expect("demo payload checked above");
                tokio::spawn(async move {
                    demo_fs::run_demo_download(
                        size,
                        content,
                        local_pb,
                        conflict_policy,
                        job_for_task,
                        cancel,
                        emitter,
                    )
                    .await;
                });
            }
            HostTransferTarget::Agent { conn, .. } => {
                tokio::spawn(async move {
                    agent::run_agent_download(
                        hub,
                        conn,
                        remote_trimmed,
                        local_pb,
                        conflict_policy,
                        job_for_task,
                        cancel,
                        emitter,
                    )
                    .await;
                });
            }
            HostTransferTarget::Sftp { cfg, password, .. } => {
                tokio::spawn(async move {
                    sftp::run_sftp_download(
                        cfg,
                        password,
                        remote_trimmed,
                        local_pb,
                        conflict_policy,
                        job_for_task,
                        cancel,
                        emitter,
                    )
                    .await;
                });
            }
        }

        Ok(job)
    }
}

impl Default for TransferManager {
    fn default() -> Self {
        Self::new()
    }
}

fn resolve_user_downloads_dir() -> PathBuf {
    #[cfg(windows)]
    {
        if let Some(profile) = std::env::var_os("USERPROFILE") {
            return PathBuf::from(profile).join("Downloads");
        }
    }
    if let Some(home) = std::env::var_os("HOME") {
        return PathBuf::from(home).join("Downloads");
    }
    std::env::temp_dir()
}

fn open_path_in_os_explorer(target: &Path, select_file: bool) -> Result<(), String> {
    #[cfg(windows)]
    {
        let mut cmd = std::process::Command::new("explorer.exe");
        if select_file {
            cmd.arg(format!("/select,{}", target.display()));
        } else {
            cmd.arg(target);
        }
        cmd.spawn()
            .map_err(|e| format!("Windows 탐색기 실행 실패: {e}"))?;
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let open_dir = if select_file {
            target.parent().unwrap_or(target)
        } else {
            target
        };
        std::process::Command::new("xdg-open")
            .arg(open_dir)
            .spawn()
            .map_err(|e| format!("폴더 열기 실패: {e}"))?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::HostOs;
    use std::sync::Mutex;

    fn make_temp_test_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "network-prism-transfer-test-{}-{}-{}",
            tag,
            std::process::id(),
            now_epoch_ms()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn default_download_dir_persists_across_restarts() {
        let base = make_temp_test_dir("settings");
        let custom_dir = base.join("CustomDrops");

        let mgr1 = TransferManager::new();
        mgr1.init_settings(base.clone());

        let initial = mgr1
            .get_default_download_dir("sim-linux-prod", Some("Prod Linux (Seoul)"))
            .unwrap();
        assert!(initial.contains("NetworkPrism"));
        assert!(initial.contains("Prod Linux (Seoul)"));

        mgr1.set_default_download_dir(custom_dir.to_string_lossy().into_owned())
            .unwrap();
        assert!(custom_dir.is_dir());

        // Reload in a brand-new manager instance to verify disk persistence
        let mgr2 = TransferManager::new();
        mgr2.init_settings(base.clone());
        let persisted = mgr2
            .get_default_download_dir("any-host", Some("Any"))
            .unwrap();
        assert_eq!(persisted, custom_dir.to_string_lossy());

        // Passing an empty/whitespace string clears custom dir and reverts to default
        mgr2.set_default_download_dir("   ".to_string()).unwrap();
        let reverted_mem = mgr2
            .get_default_download_dir("sim-linux-prod", Some("Prod Linux (Seoul)"))
            .unwrap();
        assert!(reverted_mem.contains("NetworkPrism"));
        assert!(reverted_mem.contains("Prod Linux (Seoul)"));

        // Verify cleared state persists across restarts as well
        let mgr3 = TransferManager::new();
        mgr3.init_settings(base.clone());
        let reverted_disk = mgr3
            .get_default_download_dir("sim-linux-prod", Some("Prod Linux (Seoul)"))
            .unwrap();
        assert!(reverted_disk.contains("NetworkPrism"));
        assert!(reverted_disk.contains("Prod Linux (Seoul)"));

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn demo_virtual_fs_lists_creates_and_resolves_conflicts() {
        let mut fs = demo_fs::DemoVirtualFs::new_for_host("sim-linux-prod", HostOs::Linux);
        let root_listing = fs.list_dir(None).unwrap();
        assert_eq!(root_listing.current_path, "/home/ubuntu");
        assert_eq!(root_listing.parent_path.as_deref(), Some("/home"));
        assert_eq!(root_listing.separator, "/");
        assert!(root_listing.entries.iter().any(|e| e.name == "deploy.sh"));
        assert!(root_listing.entries.iter().any(|e| e.name == "releases" && e.is_dir));

        let created = fs.create_dir("/home/ubuntu", "uploads").unwrap();
        assert!(created.is_dir);
        assert_eq!(created.path, "/home/ubuntu/uploads");

        // Duplicate dir rejected
        assert!(fs.create_dir("/home/ubuntu", "uploads").is_err());
        // Path traversal rejected
        assert!(fs.create_dir("/home/ubuntu", "../evil").is_err());

        // Conflict rename policy on existing file
        let (_, renamed, full) = fs
            .resolve_upload_target("/home/ubuntu", "deploy.sh", FileConflictPolicy::Rename)
            .unwrap();
        assert_eq!(renamed, "deploy (1).sh");
        assert_eq!(full, "/home/ubuntu/deploy (1).sh");
    }

    #[tokio::test]
    async fn demo_upload_and_download_verify_sha256_and_cancel_cleanly() {
        let temp = make_temp_test_dir("demo-io");
        let src_file = temp.join("sample.txt");
        let payload = b"Network Prism Quantum File Transfer Payload 2026!\n".repeat(64);
        std::fs::write(&src_file, &payload).unwrap();

        let fs = Arc::new(RwLock::new(demo_fs::DemoVirtualFs::new_for_host(
            "sim-linux-prod",
            HostOs::Linux,
        )));

        let events = Arc::new(Mutex::new(Vec::<TransferStatus>::new()));
        let events_c = Arc::clone(&events);
        let job = TransferJobDto {
            transfer_id: "tx-test-up".to_string(),
            host_id: "sim-linux-prod".to_string(),
            host_label: "Prod Linux (Seoul)".to_string(),
            transport: TransferTransport::Demo,
            direction: TransferDirection::Upload,
            file_name: "sample.txt".to_string(),
            local_path: src_file.to_string_lossy().into_owned(),
            remote_path: "/home/ubuntu/sample.txt".to_string(),
            total_bytes: payload.len() as u64,
            transferred_bytes: 0,
            bytes_per_sec: 0,
            eta_seconds: None,
            status: TransferStatus::Queued,
            error: None,
            sha256: None,
            started_at_ms: now_epoch_ms(),
            updated_at_ms: now_epoch_ms(),
        };

        demo_fs::run_demo_upload(
            Arc::clone(&fs),
            "/home/ubuntu".to_string(),
            "sample.txt".to_string(),
            src_file.clone(),
            job,
            CancelSignal::new(),
            move |j| {
                events_c.lock().unwrap().push(j.status);
            },
        )
        .await;

        assert_eq!(
            events.lock().unwrap().last().copied(),
            Some(TransferStatus::Completed)
        );
        let listing = fs.read().list_dir(Some("/home/ubuntu")).unwrap();
        assert!(listing.entries.iter().any(|e| e.name == "sample.txt"));

        // Download the uploaded file back and verify bytes + rename conflict policy
        let (name, size, content) = fs
            .read()
            .lookup_file_for_download("/home/ubuntu/sample.txt")
            .unwrap();
        assert_eq!(name, "sample.txt");
        assert_eq!(size, payload.len() as u64);

        let dl_target = temp.join("sample.txt"); // already exists -> Rename should create `sample (1).txt`
        let dl_job = TransferJobDto {
            transfer_id: "tx-test-dl".to_string(),
            host_id: "sim-linux-prod".to_string(),
            host_label: "Prod Linux (Seoul)".to_string(),
            transport: TransferTransport::Demo,
            direction: TransferDirection::Download,
            file_name: name,
            local_path: dl_target.to_string_lossy().into_owned(),
            remote_path: "/home/ubuntu/sample.txt".to_string(),
            total_bytes: size,
            transferred_bytes: 0,
            bytes_per_sec: 0,
            eta_seconds: None,
            status: TransferStatus::Queued,
            error: None,
            sha256: None,
            started_at_ms: now_epoch_ms(),
            updated_at_ms: now_epoch_ms(),
        };

        let final_path_holder = Arc::new(Mutex::new(String::new()));
        let fph_c = Arc::clone(&final_path_holder);
        demo_fs::run_demo_download(
            size,
            content,
            dl_target,
            FileConflictPolicy::Rename,
            dl_job,
            CancelSignal::new(),
            move |j| {
                if j.status == TransferStatus::Completed {
                    *fph_c.lock().unwrap() = j.local_path.clone();
                }
            },
        )
        .await;

        let saved_path = PathBuf::from(final_path_holder.lock().unwrap().clone());
        assert!(saved_path.ends_with("sample (1).txt"));
        assert_eq!(std::fs::read(&saved_path).unwrap(), payload);

        // Cancelled download leaves no final file or .part file
        let cancel_sig = CancelSignal::new();
        cancel_sig.cancel();
        let cancelled_target = temp.join("never-created.bin");
        let cancel_status = Arc::new(Mutex::new(TransferStatus::Queued));
        let cs_c = Arc::clone(&cancel_status);
        let cancel_job = TransferJobDto {
            transfer_id: "tx-test-cancel".to_string(),
            host_id: "sim-linux-prod".to_string(),
            host_label: "Prod Linux (Seoul)".to_string(),
            transport: TransferTransport::Demo,
            direction: TransferDirection::Download,
            file_name: "never-created.bin".to_string(),
            local_path: cancelled_target.to_string_lossy().into_owned(),
            remote_path: "/home/ubuntu/backups/db-snapshot-2026.sql.gz".to_string(),
            total_bytes: 1_000_000,
            transferred_bytes: 0,
            bytes_per_sec: 0,
            eta_seconds: None,
            status: TransferStatus::Queued,
            error: None,
            sha256: None,
            started_at_ms: now_epoch_ms(),
            updated_at_ms: now_epoch_ms(),
        };
        demo_fs::run_demo_download(
            1_000_000,
            None,
            cancelled_target.clone(),
            FileConflictPolicy::Overwrite,
            cancel_job,
            cancel_sig,
            move |j| {
                *cs_c.lock().unwrap() = j.status;
            },
        )
        .await;
        assert_eq!(*cancel_status.lock().unwrap(), TransferStatus::Cancelled);
        assert!(!cancelled_target.exists());

        let _ = std::fs::remove_dir_all(&temp);
    }
}
