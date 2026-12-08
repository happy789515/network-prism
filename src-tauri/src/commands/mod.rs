use crate::aggregator::{spawn_aggregator_loop, LocalBatchObserver};
use crate::anomaly::AnomalyDetector;
use crate::capture::mock::{lookup_mock_hostname, lookup_mock_process_name, MockTrafficSource};
use crate::capture::raw_socket::{is_process_elevated, RawSocketSource};
use crate::capture::{CancelSignal, CaptureStartError, PacketSource};
use crate::control::{is_protected_pid, kill_os_process};
use crate::firewall::{
    add_windows_firewall_block, cleanup_stale_network_prism_rules, new_blocked_ip_map,
    remove_windows_firewall_block, validate_blockable_ip, BlockedIpEntry, BlockedIpMap,
};
use crate::hub::{BatchObserver, HostHub};
use crate::mapper::{HostResolver, ProcessMapper};
use crate::models::{
    now_epoch_ms, AnomalyAlertDto, BackgroundSettingsDto, BlockIpResultDto, BlockedIpDto,
    CaptureHealth, CaptureMode, CaptureStatusDto, FileConflictPolicy, HostInfoDto,
    KillProcessResultDto, LocalDirListingDto, PacketTickBatch, ProtocolKind, RawPacketMeta,
    RegisterHostRequestDto, RemoteDirListingDto, RemoteFileEntryDto, SimulationPreset,
    TransferJobDto, UpdateHostRequestDto, LOCAL_HOST_ID,
};
use crate::transfer::TransferManager;
use parking_lot::{Mutex, RwLock};
use serde::{Deserialize, Serialize};
use std::net::Ipv4Addr;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tauri::ipc::Channel;
use tauri::{AppHandle, Emitter, State};
use tokio::sync::{mpsc, Notify};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BackgroundSettingsDisk {
    #[serde(default = "default_true")]
    minimize_to_tray_on_close: bool,
    #[serde(default = "default_true")]
    anomaly_notifications_enabled: bool,
}

fn default_true() -> bool {
    true
}

pub struct AppState {
    packet_tx: mpsc::Sender<RawPacketMeta>,
    packet_rx: Mutex<Option<mpsc::Receiver<RawPacketMeta>>>,
    channel_slot: Arc<RwLock<Option<Channel<PacketTickBatch>>>>,
    reset_signal: Arc<Notify>,
    evict_queue: Arc<Mutex<Vec<u32>>>,
    evict_ip_queue: Arc<Mutex<Vec<Ipv4Addr>>>,
    blocked_ips: BlockedIpMap,
    active_cancel: Mutex<Option<CancelSignal>>,
    mock_source: Arc<MockTrafficSource>,
    raw_source: Arc<RawSocketSource>,
    mapper: Arc<ProcessMapper>,
    status: RwLock<CaptureStatusDto>,
    started: AtomicBool,
    hosts_loaded: AtomicBool,
    app_handle: Arc<RwLock<Option<AppHandle>>>,
    anomaly_detector: Arc<Mutex<AnomalyDetector>>,
    minimize_to_tray_on_close: Arc<AtomicBool>,
    anomaly_notifications_enabled: Arc<AtomicBool>,
    monitoring_paused: Arc<AtomicBool>,
    allow_exit: Arc<AtomicBool>,
    bg_settings_path: RwLock<Option<PathBuf>>,
    pub hub: Arc<HostHub>,
    pub transfer: Arc<TransferManager>,
}

fn handle_batch_for_anomalies(
    detector: &Arc<Mutex<AnomalyDetector>>,
    app_handle: &Arc<RwLock<Option<AppHandle>>>,
    monitoring_paused: &Arc<AtomicBool>,
    anomaly_notifications_enabled: &Arc<AtomicBool>,
    host_label: &str,
    batch: &PacketTickBatch,
) {
    if monitoring_paused.load(Ordering::Acquire) {
        return;
    }
    let (emitted, unread, latest_title) = {
        let mut guard = detector.lock();
        let emitted = guard.inspect_batch(host_label, batch);
        if emitted.is_empty() {
            return;
        }
        (emitted, guard.unread_count(), guard.latest_unacked_title())
    };

    let maybe_app = app_handle.read().clone();
    if let Some(app) = maybe_app {
        let notify = anomaly_notifications_enabled.load(Ordering::Acquire);
        let paused = monitoring_paused.load(Ordering::Acquire);
        for alert in &emitted {
            let _ = app.emit("anomaly-detected", alert);
            if notify {
                crate::tray::send_anomaly_toast(&app, alert);
            }
        }
        crate::tray::update_tray_visuals(&app, unread, paused, latest_title.as_deref());
    }
}

fn resolve_target_host_id(host_id: Option<String>) -> String {
    host_id
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| LOCAL_HOST_ID.to_string())
}

impl AppState {
    pub fn new() -> Self {
        let (packet_tx, packet_rx) = mpsc::channel(8192);
        let initial_preset = SimulationPreset::DailyBrowsing;
        let is_admin = is_process_elevated();
        let blocked_ips = new_blocked_ip_map();
        let channel_slot = Arc::new(RwLock::new(None));
        let app_handle = Arc::new(RwLock::new(None));
        let anomaly_detector = Arc::new(Mutex::new(AnomalyDetector::new()));
        let minimize_to_tray_on_close = Arc::new(AtomicBool::new(true));
        let anomaly_notifications_enabled = Arc::new(AtomicBool::new(true));
        let monitoring_paused = Arc::new(AtomicBool::new(false));
        let allow_exit = Arc::new(AtomicBool::new(false));

        let hub = Arc::new(HostHub::new(Arc::clone(&channel_slot)));
        {
            let detector = Arc::clone(&anomaly_detector);
            let app_ref = Arc::clone(&app_handle);
            let paused_ref = Arc::clone(&monitoring_paused);
            let notify_ref = Arc::clone(&anomaly_notifications_enabled);
            let observer: BatchObserver = Arc::new(move |host_label, batch| {
                handle_batch_for_anomalies(
                    &detector,
                    &app_ref,
                    &paused_ref,
                    &notify_ref,
                    host_label,
                    batch,
                );
            });
            hub.set_batch_observer(observer);
        }

        let transfer = Arc::new(TransferManager::new());

        Self {
            packet_tx,
            packet_rx: Mutex::new(Some(packet_rx)),
            channel_slot,
            reset_signal: Arc::new(Notify::new()),
            evict_queue: Arc::new(Mutex::new(Vec::new())),
            evict_ip_queue: Arc::new(Mutex::new(Vec::new())),
            active_cancel: Mutex::new(None),
            mock_source: Arc::new(MockTrafficSource::new_with_blocked_ips(
                initial_preset,
                Arc::clone(&blocked_ips),
            )),
            blocked_ips,
            raw_source: Arc::new(RawSocketSource::new()),
            mapper: Arc::new(ProcessMapper::new()),
            status: RwLock::new(CaptureStatusDto {
                mode: CaptureMode::Simulation,
                health: CaptureHealth::Running,
                preset: initial_preset,
                is_admin,
                bound_interface_ip: Some("192.168.1.42".to_string()),
                message: Some("Simulation mode active".to_string()),
            }),
            started: AtomicBool::new(false),
            hosts_loaded: AtomicBool::new(false),
            app_handle,
            anomaly_detector,
            minimize_to_tray_on_close,
            anomaly_notifications_enabled,
            monitoring_paused,
            allow_exit,
            bg_settings_path: RwLock::new(None),
            hub,
            transfer,
        }
    }

    pub fn set_app_handle(&self, handle: AppHandle) {
        *self.app_handle.write() = Some(handle);
    }

    pub fn init_background_settings(&self, base_data_dir: PathBuf) {
        let path = base_data_dir.join("background_settings.json");
        *self.bg_settings_path.write() = Some(path.clone());
        if let Ok(raw) = std::fs::read_to_string(&path) {
            if let Ok(parsed) = serde_json::from_str::<BackgroundSettingsDisk>(&raw) {
                self.minimize_to_tray_on_close
                    .store(parsed.minimize_to_tray_on_close, Ordering::Release);
                self.anomaly_notifications_enabled
                    .store(parsed.anomaly_notifications_enabled, Ordering::Release);
            }
        }
    }

    fn persist_background_settings(&self) {
        let Some(path) = self.bg_settings_path.read().clone() else {
            return;
        };
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let payload = BackgroundSettingsDisk {
            minimize_to_tray_on_close: self.minimize_to_tray_on_close.load(Ordering::Acquire),
            anomaly_notifications_enabled: self
                .anomaly_notifications_enabled
                .load(Ordering::Acquire),
        };
        if let Ok(json) = serde_json::to_string_pretty(&payload) {
            let _ = std::fs::write(&path, json);
        }
    }

    pub fn should_minimize_to_tray_on_close(&self) -> bool {
        self.minimize_to_tray_on_close.load(Ordering::Acquire)
    }

    pub fn is_exit_allowed(&self) -> bool {
        self.allow_exit.load(Ordering::Acquire)
    }

    pub fn request_exit(&self) {
        self.allow_exit.store(true, Ordering::Release);
    }

    pub fn is_monitoring_paused(&self) -> bool {
        self.monitoring_paused.load(Ordering::Acquire)
    }

    pub fn get_background_settings(&self) -> BackgroundSettingsDto {
        let unread_alert_count = self.anomaly_detector.lock().unread_count();
        BackgroundSettingsDto {
            minimize_to_tray_on_close: self.minimize_to_tray_on_close.load(Ordering::Acquire),
            anomaly_notifications_enabled: self
                .anomaly_notifications_enabled
                .load(Ordering::Acquire),
            monitoring_paused: self.monitoring_paused.load(Ordering::Acquire),
            unread_alert_count,
        }
    }

    pub fn set_background_settings_values(
        &self,
        minimize_to_tray_on_close: Option<bool>,
        anomaly_notifications_enabled: Option<bool>,
        monitoring_paused: Option<bool>,
        app: Option<&AppHandle>,
    ) -> BackgroundSettingsDto {
        if let Some(val) = minimize_to_tray_on_close {
            self.minimize_to_tray_on_close.store(val, Ordering::Release);
        }
        if let Some(val) = anomaly_notifications_enabled {
            self.anomaly_notifications_enabled
                .store(val, Ordering::Release);
        }
        if minimize_to_tray_on_close.is_some() || anomaly_notifications_enabled.is_some() {
            self.persist_background_settings();
        }
        if let Some(paused) = monitoring_paused {
            self.set_monitoring_paused_internal(paused, app);
        }
        self.get_background_settings()
    }

    pub fn set_monitoring_paused_with_app(&self, app: &AppHandle, paused: bool) -> BackgroundSettingsDto {
        self.set_monitoring_paused_internal(paused, Some(app))
    }

    pub fn set_monitoring_paused_internal(
        &self,
        paused: bool,
        app: Option<&AppHandle>,
    ) -> BackgroundSettingsDto {
        let prev = self.monitoring_paused.swap(paused, Ordering::AcqRel);
        self.hub.set_monitoring_paused(paused);

        if paused {
            if let Some(cancel) = self.active_cancel.lock().take() {
                cancel.cancel();
            }
        } else if self.started.load(Ordering::Acquire) && self.active_cancel.lock().is_none() {
            self.resume_local_source_without_reset();
        }

        if prev != paused {
            if let Some(handle) = app {
                let _ = handle.emit("monitoring-paused-changed", paused);
            }
        }

        if let Some(handle) = app {
            let (unread, latest) = {
                let guard = self.anomaly_detector.lock();
                (guard.unread_count(), guard.latest_unacked_title())
            };
            crate::tray::update_tray_visuals(handle, unread, paused, latest.as_deref());
        }

        self.get_background_settings()
    }

    fn resume_local_source_without_reset(&self) {
        let mode = self.status.read().mode;
        let cancel = CancelSignal::new();
        match mode {
            CaptureMode::Simulation => {
                if self
                    .mock_source
                    .start(self.packet_tx.clone(), cancel.clone())
                    .is_ok()
                {
                    *self.active_cancel.lock() = Some(cancel);
                }
            }
            CaptureMode::Live => {
                match self.raw_source.start(self.packet_tx.clone(), cancel.clone()) {
                    Ok(_) => {
                        *self.active_cancel.lock() = Some(cancel);
                    }
                    Err(_) => {
                        let fallback_cancel = CancelSignal::new();
                        if self
                            .mock_source
                            .start(self.packet_tx.clone(), fallback_cancel.clone())
                            .is_ok()
                        {
                            *self.active_cancel.lock() = Some(fallback_cancel);
                        }
                    }
                }
            }
        }
    }

    pub fn list_anomaly_alerts(&self) -> Vec<AnomalyAlertDto> {
        self.anomaly_detector.lock().list_alerts()
    }

    pub fn latest_unacked_alert(&self) -> Option<AnomalyAlertDto> {
        self.anomaly_detector
            .lock()
            .list_alerts()
            .into_iter()
            .find(|a| !a.acknowledged)
    }

    pub fn acknowledge_anomaly_alerts_with_app(&self, app: &AppHandle) -> BackgroundSettingsDto {
        let changed = self.anomaly_detector.lock().acknowledge_all();
        if changed > 0 {
            let paused = self.monitoring_paused.load(Ordering::Acquire);
            crate::tray::update_tray_visuals(app, 0, paused, None);
        }
        self.get_background_settings()
    }

    pub fn clear_anomaly_alerts_with_app(&self, app: &AppHandle) -> BackgroundSettingsDto {
        self.anomaly_detector.lock().clear_alerts();
        let paused = self.monitoring_paused.load(Ordering::Acquire);
        crate::tray::update_tray_visuals(app, 0, paused, None);
        self.get_background_settings()
    }

    pub fn mute_anomaly_target(&self, target: &str) -> Vec<String> {
        let mut guard = self.anomaly_detector.lock();
        guard.mute_target(target);
        guard.list_muted_targets()
    }

    pub fn unmute_anomaly_target(&self, target: &str) -> Vec<String> {
        let mut guard = self.anomaly_detector.lock();
        guard.unmute_target(target);
        guard.list_muted_targets()
    }

    pub fn list_muted_anomaly_targets(&self) -> Vec<String> {
        self.anomaly_detector.lock().list_muted_targets()
    }

    pub async fn init_hosts_and_start(&self, hosts_path: PathBuf) {
        if self
            .hosts_loaded
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_ok()
        {
            let auto_connect_ids = self.hub.init_persistence(hosts_path);
            for id in auto_connect_ids {
                let _ = self.hub.connect_host(&id, None).await;
            }
        }
        self.ensure_started();
    }

    pub fn ensure_started(&self) {
        if self
            .started
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return;
        }

        if let Some(rx) = self.packet_rx.lock().take() {
            let resolver = Arc::new(HostResolver::new());
            let detector = Arc::clone(&self.anomaly_detector);
            let app_ref = Arc::clone(&self.app_handle);
            let paused_ref = Arc::clone(&self.monitoring_paused);
            let notify_ref = Arc::clone(&self.anomaly_notifications_enabled);
            let observer: LocalBatchObserver = Arc::new(move |host_label, batch| {
                handle_batch_for_anomalies(
                    &detector,
                    &app_ref,
                    &paused_ref,
                    &notify_ref,
                    host_label,
                    batch,
                );
            });
            spawn_aggregator_loop(
                rx,
                Arc::clone(&self.channel_slot),
                Arc::clone(&self.mapper),
                resolver,
                Arc::clone(&self.reset_signal),
                Arc::clone(&self.evict_queue),
                Arc::clone(&self.evict_ip_queue),
                Arc::clone(&self.blocked_ips),
                self.hub.excluded_pids(),
                Arc::clone(&self.monitoring_paused),
                Some(observer),
            );
        }

        if self.monitoring_paused.load(Ordering::Acquire) {
            return;
        }

        if is_process_elevated() {
            tokio::task::spawn_blocking(|| {
                let _ = cleanup_stale_network_prism_rules();
            });
            let _ = self.start_live_internal();
        } else {
            let _ = self.start_simulation_internal(
                CaptureHealth::Running,
                Some("Simulation mode active".to_string()),
            );
        }
    }

    pub fn shutdown(&self) {
        self.transfer.shutdown_all();
        self.hub.shutdown_sync();
        if let Some(cancel) = self.active_cancel.lock().take() {
            cancel.cancel();
        }
        let _ = self.clear_all_blocked_ips_sync();
        if is_process_elevated() {
            let _ = cleanup_stale_network_prism_rules();
        }
    }

    pub fn get_status(&self) -> CaptureStatusDto {
        self.status.read().clone()
    }

    fn stop_active_source(&self) {
        if let Some(prev) = self.active_cancel.lock().take() {
            prev.cancel();
        }
        self.reset_signal.notify_one();
    }

    fn start_simulation_internal(
        &self,
        health: CaptureHealth,
        message: Option<String>,
    ) -> Result<CaptureStatusDto, String> {
        let _ = self.clear_all_blocked_ips_sync();
        self.stop_active_source();
        self.mock_source.clear_killed_pids();
        let cancel = CancelSignal::new();
        let info = self
            .mock_source
            .start(self.packet_tx.clone(), cancel.clone())
            .map_err(|e| format!("{e:?}"))?;
        *self.active_cancel.lock() = Some(cancel);

        let mut st = self.status.write();
        st.mode = CaptureMode::Simulation;
        st.health = health;
        st.preset = self.mock_source.current_preset();
        st.is_admin = is_process_elevated();
        st.bound_interface_ip = info.bound_interface_ip.clone();
        st.message = message.clone();
        self.hub
            .update_local_host_status(true, st.bound_interface_ip.as_deref(), message);
        Ok(st.clone())
    }

    fn start_live_internal(&self) -> Result<CaptureStatusDto, String> {
        let _ = self.clear_all_blocked_ips_sync();
        self.stop_active_source();
        let cancel = CancelSignal::new();
        match self.raw_source.start(self.packet_tx.clone(), cancel.clone()) {
            Ok(info) => {
                *self.active_cancel.lock() = Some(cancel);
                let mut st = self.status.write();
                st.mode = CaptureMode::Live;
                st.health = CaptureHealth::Running;
                st.is_admin = is_process_elevated();
                st.bound_interface_ip = info.bound_interface_ip.clone();
                st.message = info.detail.clone();
                self.hub.update_local_host_status(
                    false,
                    st.bound_interface_ip.as_deref(),
                    info.detail,
                );
                Ok(st.clone())
            }
            Err(CaptureStartError::ElevationRequired(msg)) => self.start_simulation_internal(
                CaptureHealth::ElevationRequired,
                Some(msg),
            ),
            Err(CaptureStartError::NoActiveInterface(msg))
            | Err(CaptureStartError::BackendFailure(msg)) => self.start_simulation_internal(
                CaptureHealth::FallbackSimulation,
                Some(msg),
            ),
        }
    }

    pub fn switch_mode(&self, mode: CaptureMode) -> Result<CaptureStatusDto, String> {
        self.ensure_started();
        if self.monitoring_paused.swap(false, Ordering::AcqRel) {
            self.hub.set_monitoring_paused(false);
            if let Some(app) = self.app_handle.read().clone() {
                let _ = app.emit("monitoring-paused-changed", false);
                let (unread, latest) = {
                    let guard = self.anomaly_detector.lock();
                    (guard.unread_count(), guard.latest_unacked_title())
                };
                crate::tray::update_tray_visuals(&app, unread, false, latest.as_deref());
            }
        }
        match mode {
            CaptureMode::Simulation => self.start_simulation_internal(
                CaptureHealth::Running,
                Some("Simulation mode active".to_string()),
            ),
            CaptureMode::Live => self.start_live_internal(),
        }
    }

    pub fn switch_preset(&self, preset: SimulationPreset) -> CaptureStatusDto {
        let _ = self.clear_all_blocked_ips_sync();
        self.mock_source.clear_killed_pids();
        self.mock_source.set_preset(preset);
        let mut st = self.status.write();
        st.preset = preset;
        st.clone()
    }

    pub fn get_blocked_ips(&self) -> Vec<BlockedIpDto> {
        let mut items: Vec<BlockedIpDto> = self
            .blocked_ips
            .read()
            .values()
            .map(BlockedIpEntry::to_dto)
            .collect();
        items.sort_unstable_by(|a, b| {
            b.blocked_at_ms
                .cmp(&a.blocked_at_ms)
                .then_with(|| a.ip.cmp(&b.ip))
        });
        items
    }

    pub fn block_remote_ip_sync(
        &self,
        ip: String,
        hostname: Option<String>,
        primary_protocol: Option<ProtocolKind>,
    ) -> BlockIpResultDto {
        let (mode, bound_ip_str) = {
            let st = self.status.read();
            (st.mode, st.bound_interface_ip.clone())
        };
        let simulated = mode == CaptureMode::Simulation;
        let trimmed_ip = ip.trim().to_string();
        let clean_hostname = hostname
            .map(|h| h.trim().to_string())
            .filter(|h| !h.is_empty());

        let parsed_ip = match trimmed_ip.parse::<Ipv4Addr>() {
            Ok(addr) => addr,
            Err(_) => {
                return BlockIpResultDto {
                    host_id: LOCAL_HOST_ID.to_string(),
                    ip: trimmed_ip,
                    hostname: clean_hostname,
                    success: false,
                    simulated,
                    blocked: false,
                    message: "유효한 IPv4 주소가 아닙니다.".to_string(),
                };
            }
        };

        let bound_ip = bound_ip_str
            .as_deref()
            .and_then(|s| s.parse::<Ipv4Addr>().ok());
        if let Err(reason) = validate_blockable_ip(parsed_ip, bound_ip) {
            return BlockIpResultDto {
                host_id: LOCAL_HOST_ID.to_string(),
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
                host_id: LOCAL_HOST_ID.to_string(),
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
                BlockedIpEntry::new(
                    parsed_ip,
                    resolved_hostname.clone(),
                    proto,
                    now_epoch_ms(),
                    true,
                ),
            );
            self.evict_ip_queue.lock().push(parsed_ip);
            return BlockIpResultDto {
                host_id: LOCAL_HOST_ID.to_string(),
                ip: parsed_ip.to_string(),
                hostname: resolved_hostname,
                success: true,
                simulated: true,
                blocked: true,
                message: "시뮬레이션 블랙홀이 생성되어 원격 IP 트래픽을 흡수합니다.".to_string(),
            };
        }

        if !is_process_elevated() {
            return BlockIpResultDto {
                host_id: LOCAL_HOST_ID.to_string(),
                ip: parsed_ip.to_string(),
                hostname: resolved_hostname,
                success: false,
                simulated: false,
                blocked: false,
                message: "실제 Windows 방화벽 차단을 적용하려면 관리자 권한으로 실행해야 합니다."
                    .to_string(),
            };
        }

        match add_windows_firewall_block(parsed_ip) {
            Ok(()) => {
                self.blocked_ips.write().insert(
                    parsed_ip,
                    BlockedIpEntry::new(
                        parsed_ip,
                        resolved_hostname.clone(),
                        proto,
                        now_epoch_ms(),
                        false,
                    ),
                );
                self.evict_ip_queue.lock().push(parsed_ip);
                BlockIpResultDto {
                    host_id: LOCAL_HOST_ID.to_string(),
                    ip: parsed_ip.to_string(),
                    hostname: resolved_hostname,
                    success: true,
                    simulated: false,
                    blocked: true,
                    message: "Windows Defender 방화벽 인바운드/아웃바운드 차단 규칙이 적용되었습니다."
                        .to_string(),
                }
            }
            Err(err) => BlockIpResultDto {
                host_id: LOCAL_HOST_ID.to_string(),
                ip: parsed_ip.to_string(),
                hostname: resolved_hostname,
                success: false,
                simulated: false,
                blocked: false,
                message: format!("Windows 방화벽 차단 규칙 추가에 실패했습니다: {err}"),
            },
        }
    }

    pub fn unblock_remote_ip_sync(&self, ip: String) -> BlockIpResultDto {
        let mode = self.status.read().mode;
        let trimmed_ip = ip.trim().to_string();
        let parsed_ip = match trimmed_ip.parse::<Ipv4Addr>() {
            Ok(addr) => addr,
            Err(_) => {
                return BlockIpResultDto {
                    host_id: LOCAL_HOST_ID.to_string(),
                    ip: trimmed_ip,
                    hostname: None,
                    success: false,
                    simulated: mode == CaptureMode::Simulation,
                    blocked: false,
                    message: "유효한 IPv4 주소가 아닙니다.".to_string(),
                };
            }
        };

        let existing = self.blocked_ips.read().get(&parsed_ip).cloned();
        let Some(entry) = existing else {
            return BlockIpResultDto {
                host_id: LOCAL_HOST_ID.to_string(),
                ip: parsed_ip.to_string(),
                hostname: None,
                success: true,
                simulated: mode == CaptureMode::Simulation,
                blocked: false,
                message: "이미 차단 해제된 IP입니다.".to_string(),
            };
        };

        if entry.simulated {
            self.blocked_ips.write().remove(&parsed_ip);
            return BlockIpResultDto {
                host_id: LOCAL_HOST_ID.to_string(),
                ip: parsed_ip.to_string(),
                hostname: entry.hostname,
                success: true,
                simulated: true,
                blocked: false,
                message: "시뮬레이션 블랙홀이 소멸되고 연결이 복원되었습니다.".to_string(),
            };
        }

        if !is_process_elevated() {
            return BlockIpResultDto {
                host_id: LOCAL_HOST_ID.to_string(),
                ip: parsed_ip.to_string(),
                hostname: entry.hostname,
                success: false,
                simulated: false,
                blocked: true,
                message: "Windows 방화벽 차단 규칙을 해제하려면 관리자 권한이 필요합니다."
                    .to_string(),
            };
        }

        match remove_windows_firewall_block(parsed_ip) {
            Ok(()) => {
                self.blocked_ips.write().remove(&parsed_ip);
                BlockIpResultDto {
                    host_id: LOCAL_HOST_ID.to_string(),
                    ip: parsed_ip.to_string(),
                    hostname: entry.hostname,
                    success: true,
                    simulated: false,
                    blocked: false,
                    message: "Windows Defender 방화벽 차단 규칙이 해제되었습니다.".to_string(),
                }
            }
            Err(err) => BlockIpResultDto {
                host_id: LOCAL_HOST_ID.to_string(),
                ip: parsed_ip.to_string(),
                hostname: entry.hostname,
                success: false,
                simulated: false,
                blocked: true,
                message: format!("Windows 방화벽 차단 규칙 해제에 실패했습니다: {err}"),
            },
        }
    }

    pub fn clear_all_blocked_ips_sync(&self) -> Vec<BlockIpResultDto> {
        let entries: Vec<BlockedIpEntry> = self.blocked_ips.read().values().cloned().collect();
        if entries.is_empty() {
            return Vec::new();
        }

        let mut results = Vec::with_capacity(entries.len());
        for entry in entries {
            if entry.simulated {
                self.blocked_ips.write().remove(&entry.ip);
                results.push(BlockIpResultDto {
                    host_id: LOCAL_HOST_ID.to_string(),
                    ip: entry.ip.to_string(),
                    hostname: entry.hostname,
                    success: true,
                    simulated: true,
                    blocked: false,
                    message: "시뮬레이션 블랙홀이 해제되었습니다.".to_string(),
                });
            } else if !is_process_elevated() {
                results.push(BlockIpResultDto {
                    host_id: LOCAL_HOST_ID.to_string(),
                    ip: entry.ip.to_string(),
                    hostname: entry.hostname,
                    success: false,
                    simulated: false,
                    blocked: true,
                    message: "Windows 방화벽 차단 규칙을 해제하려면 관리자 권한이 필요합니다."
                        .to_string(),
                });
            } else {
                match remove_windows_firewall_block(entry.ip) {
                    Ok(()) => {
                        self.blocked_ips.write().remove(&entry.ip);
                        results.push(BlockIpResultDto {
                            host_id: LOCAL_HOST_ID.to_string(),
                            ip: entry.ip.to_string(),
                            hostname: entry.hostname,
                            success: true,
                            simulated: false,
                            blocked: false,
                            message: "Windows Defender 방화벽 차단 규칙이 해제되었습니다."
                                .to_string(),
                        });
                    }
                    Err(err) => {
                        results.push(BlockIpResultDto {
                            host_id: LOCAL_HOST_ID.to_string(),
                            ip: entry.ip.to_string(),
                            hostname: entry.hostname,
                            success: false,
                            simulated: false,
                            blocked: true,
                            message: format!("Windows 방화벽 차단 규칙 해제에 실패했습니다: {err}"),
                        });
                    }
                }
            }
        }
        results
    }

    pub fn kill_process(&self, pid: u32) -> KillProcessResultDto {
        let mode = self.status.read().mode;
        if let Some(name) = is_protected_pid(pid) {
            return KillProcessResultDto {
                host_id: LOCAL_HOST_ID.to_string(),
                pid,
                process_name: Some(name),
                success: false,
                simulated: mode == CaptureMode::Simulation,
                message: "시스템 핵심 프로세스 또는 Network Prism 자체는 종료할 수 없습니다."
                    .to_string(),
            };
        }

        match mode {
            CaptureMode::Simulation => {
                self.mock_source.kill_pid(pid);
                self.evict_queue.lock().push(pid);
                KillProcessResultDto {
                    host_id: LOCAL_HOST_ID.to_string(),
                    pid,
                    process_name: lookup_mock_process_name(pid),
                    success: true,
                    simulated: true,
                    message: "시뮬레이션 프로세스가 행성 충돌로 소멸되었습니다.".to_string(),
                }
            }
            CaptureMode::Live => kill_os_process(LOCAL_HOST_ID, pid, &self.evict_queue),
        }
    }
}

impl Default for AppState {
    fn default() -> Self {
        Self::new()
    }
}

#[tauri::command]
pub async fn subscribe_network_stream(
    on_tick: Channel<PacketTickBatch>,
    state: State<'_, AppState>,
) -> Result<CaptureStatusDto, String> {
    state.ensure_started();
    *state.channel_slot.write() = Some(on_tick);
    Ok(state.get_status())
}

#[tauri::command]
pub fn get_capture_status(state: State<'_, AppState>) -> CaptureStatusDto {
    state.get_status()
}

#[tauri::command]
pub async fn set_capture_mode(
    mode: CaptureMode,
    state: State<'_, AppState>,
) -> Result<CaptureStatusDto, String> {
    state.switch_mode(mode)
}

#[tauri::command]
pub async fn set_simulation_preset(
    preset: SimulationPreset,
    state: State<'_, AppState>,
) -> Result<CaptureStatusDto, String> {
    state.ensure_started();
    Ok(state.switch_preset(preset))
}

#[tauri::command]
pub async fn kill_process(
    pid: u32,
    host_id: Option<String>,
    state: State<'_, AppState>,
) -> Result<KillProcessResultDto, String> {
    let target = resolve_target_host_id(host_id);
    if target == LOCAL_HOST_ID {
        Ok(state.kill_process(pid))
    } else {
        Ok(state.hub.kill_remote_process(&target, pid).await)
    }
}

#[tauri::command]
pub async fn restore_mock_processes(state: State<'_, AppState>) -> Result<(), String> {
    state.mock_source.clear_killed_pids();
    Ok(())
}

#[tauri::command]
pub async fn block_remote_ip(
    ip: String,
    hostname: Option<String>,
    primary_protocol: Option<ProtocolKind>,
    host_id: Option<String>,
    state: State<'_, AppState>,
) -> Result<BlockIpResultDto, String> {
    let target = resolve_target_host_id(host_id);
    if target != LOCAL_HOST_ID {
        return Ok(state
            .hub
            .block_remote_ip(&target, ip, hostname, primary_protocol)
            .await);
    }

    let mode = state.status.read().mode;
    if mode == CaptureMode::Simulation {
        return Ok(state.block_remote_ip_sync(ip, hostname, primary_protocol));
    }

    let bound_ip_str = state.status.read().bound_interface_ip.clone();
    let trimmed_ip = ip.trim().to_string();
    let clean_hostname = hostname
        .map(|h| h.trim().to_string())
        .filter(|h| !h.is_empty());

    let parsed_ip = match trimmed_ip.parse::<Ipv4Addr>() {
        Ok(addr) => addr,
        Err(_) => {
            return Ok(BlockIpResultDto {
                host_id: LOCAL_HOST_ID.to_string(),
                ip: trimmed_ip,
                hostname: clean_hostname,
                success: false,
                simulated: false,
                blocked: false,
                message: "유효한 IPv4 주소가 아닙니다.".to_string(),
            });
        }
    };

    let bound_ip = bound_ip_str
        .as_deref()
        .and_then(|s| s.parse::<Ipv4Addr>().ok());
    if let Err(reason) = validate_blockable_ip(parsed_ip, bound_ip) {
        return Ok(BlockIpResultDto {
            host_id: LOCAL_HOST_ID.to_string(),
            ip: parsed_ip.to_string(),
            hostname: clean_hostname,
            success: false,
            simulated: false,
            blocked: false,
            message: reason,
        });
    }

    if let Some(existing) = state.blocked_ips.read().get(&parsed_ip) {
        return Ok(BlockIpResultDto {
            host_id: LOCAL_HOST_ID.to_string(),
            ip: parsed_ip.to_string(),
            hostname: existing.hostname.clone().or(clean_hostname),
            success: true,
            simulated: existing.simulated,
            blocked: true,
            message: "이미 블랙홀로 차단된 원격 IP입니다.".to_string(),
        });
    }

    if !is_process_elevated() {
        return Ok(BlockIpResultDto {
            host_id: LOCAL_HOST_ID.to_string(),
            ip: parsed_ip.to_string(),
            hostname: clean_hostname,
            success: false,
            simulated: false,
            blocked: false,
            message: "실제 Windows 방화벽 차단을 적용하려면 관리자 권한으로 실행해야 합니다."
                .to_string(),
        });
    }

    let add_res = tokio::task::spawn_blocking(move || add_windows_firewall_block(parsed_ip))
        .await
        .map_err(|e| format!("방화벽 작업 실행 실패: {e}"))?;

    let proto = primary_protocol.unwrap_or(ProtocolKind::Https);
    match add_res {
        Ok(()) => {
            state.blocked_ips.write().insert(
                parsed_ip,
                BlockedIpEntry::new(
                    parsed_ip,
                    clean_hostname.clone(),
                    proto,
                    now_epoch_ms(),
                    false,
                ),
            );
            state.evict_ip_queue.lock().push(parsed_ip);
            Ok(BlockIpResultDto {
                host_id: LOCAL_HOST_ID.to_string(),
                ip: parsed_ip.to_string(),
                hostname: clean_hostname,
                success: true,
                simulated: false,
                blocked: true,
                message: "Windows Defender 방화벽 인바운드/아웃바운드 차단 규칙이 적용되었습니다."
                    .to_string(),
            })
        }
        Err(err) => Ok(BlockIpResultDto {
            host_id: LOCAL_HOST_ID.to_string(),
            ip: parsed_ip.to_string(),
            hostname: clean_hostname,
            success: false,
            simulated: false,
            blocked: false,
            message: format!("Windows 방화벽 차단 규칙 추가에 실패했습니다: {err}"),
        }),
    }
}

#[tauri::command]
pub async fn unblock_remote_ip(
    ip: String,
    host_id: Option<String>,
    state: State<'_, AppState>,
) -> Result<BlockIpResultDto, String> {
    let target = resolve_target_host_id(host_id);
    if target != LOCAL_HOST_ID {
        return Ok(state.hub.unblock_remote_ip(&target, ip).await);
    }

    let trimmed_ip = ip.trim().to_string();
    let parsed_ip = match trimmed_ip.parse::<Ipv4Addr>() {
        Ok(addr) => addr,
        Err(_) => {
            let simulated = state.status.read().mode == CaptureMode::Simulation;
            return Ok(BlockIpResultDto {
                host_id: LOCAL_HOST_ID.to_string(),
                ip: trimmed_ip,
                hostname: None,
                success: false,
                simulated,
                blocked: false,
                message: "유효한 IPv4 주소가 아닙니다.".to_string(),
            });
        }
    };

    let existing = state.blocked_ips.read().get(&parsed_ip).cloned();
    let Some(entry) = existing else {
        let simulated = state.status.read().mode == CaptureMode::Simulation;
        return Ok(BlockIpResultDto {
            host_id: LOCAL_HOST_ID.to_string(),
            ip: parsed_ip.to_string(),
            hostname: None,
            success: true,
            simulated,
            blocked: false,
            message: "이미 차단 해제된 IP입니다.".to_string(),
        });
    };

    if entry.simulated {
        state.blocked_ips.write().remove(&parsed_ip);
        return Ok(BlockIpResultDto {
            host_id: LOCAL_HOST_ID.to_string(),
            ip: parsed_ip.to_string(),
            hostname: entry.hostname,
            success: true,
            simulated: true,
            blocked: false,
            message: "시뮬레이션 블랙홀이 소멸되고 연결이 복원되었습니다.".to_string(),
        });
    }

    if !is_process_elevated() {
        return Ok(BlockIpResultDto {
            host_id: LOCAL_HOST_ID.to_string(),
            ip: parsed_ip.to_string(),
            hostname: entry.hostname,
            success: false,
            simulated: false,
            blocked: true,
            message: "Windows 방화벽 차단 규칙을 해제하려면 관리자 권한이 필요합니다.".to_string(),
        });
    }

    let rem_res = tokio::task::spawn_blocking(move || remove_windows_firewall_block(parsed_ip))
        .await
        .map_err(|e| format!("방화벽 해제 작업 실행 실패: {e}"))?;

    match rem_res {
        Ok(()) => {
            state.blocked_ips.write().remove(&parsed_ip);
            Ok(BlockIpResultDto {
                host_id: LOCAL_HOST_ID.to_string(),
                ip: parsed_ip.to_string(),
                hostname: entry.hostname,
                success: true,
                simulated: false,
                blocked: false,
                message: "Windows Defender 방화벽 차단 규칙이 해제되었습니다.".to_string(),
            })
        }
        Err(err) => Ok(BlockIpResultDto {
            host_id: LOCAL_HOST_ID.to_string(),
            ip: parsed_ip.to_string(),
            hostname: entry.hostname,
            success: false,
            simulated: false,
            blocked: true,
            message: format!("Windows 방화벽 차단 규칙 해제에 실패했습니다: {err}"),
        }),
    }
}

#[tauri::command]
pub async fn clear_all_blocked_ips(
    host_id: Option<String>,
    state: State<'_, AppState>,
) -> Result<Vec<BlockIpResultDto>, String> {
    let target = resolve_target_host_id(host_id);
    if target != LOCAL_HOST_ID {
        return Ok(state.hub.clear_remote_blocked_ips(&target).await);
    }

    let entries: Vec<BlockedIpEntry> = state.blocked_ips.read().values().cloned().collect();
    if entries.is_empty() {
        return Ok(Vec::new());
    }

    let mut results = Vec::with_capacity(entries.len());
    let mut live_entries = Vec::new();
    for entry in entries {
        if entry.simulated {
            state.blocked_ips.write().remove(&entry.ip);
            results.push(BlockIpResultDto {
                host_id: LOCAL_HOST_ID.to_string(),
                ip: entry.ip.to_string(),
                hostname: entry.hostname,
                success: true,
                simulated: true,
                blocked: false,
                message: "시뮬레이션 블랙홀이 해제되었습니다.".to_string(),
            });
        } else {
            live_entries.push(entry);
        }
    }

    if !live_entries.is_empty() {
        if !is_process_elevated() {
            for entry in live_entries {
                results.push(BlockIpResultDto {
                    host_id: LOCAL_HOST_ID.to_string(),
                    ip: entry.ip.to_string(),
                    hostname: entry.hostname,
                    success: false,
                    simulated: false,
                    blocked: true,
                    message: "Windows 방화벽 차단 규칙을 해제하려면 관리자 권한이 필요합니다."
                        .to_string(),
                });
            }
        } else {
            let blocked_ips = Arc::clone(&state.blocked_ips);
            let live_results = tokio::task::spawn_blocking(move || {
                let mut out = Vec::with_capacity(live_entries.len());
                for entry in live_entries {
                    match remove_windows_firewall_block(entry.ip) {
                        Ok(()) => {
                            blocked_ips.write().remove(&entry.ip);
                            out.push(BlockIpResultDto {
                                host_id: LOCAL_HOST_ID.to_string(),
                                ip: entry.ip.to_string(),
                                hostname: entry.hostname,
                                success: true,
                                simulated: false,
                                blocked: false,
                                message: "Windows Defender 방화벽 차단 규칙이 해제되었습니다."
                                    .to_string(),
                            });
                        }
                        Err(err) => {
                            out.push(BlockIpResultDto {
                                host_id: LOCAL_HOST_ID.to_string(),
                                ip: entry.ip.to_string(),
                                hostname: entry.hostname,
                                success: false,
                                simulated: false,
                                blocked: true,
                                message: format!(
                                    "Windows 방화벽 차단 규칙 해제에 실패했습니다: {err}"
                                ),
                            });
                        }
                    }
                }
                out
            })
            .await
            .map_err(|e| format!("방화벽 일괄 해제 실행 실패: {e}"))?;
            results.extend(live_results);
        }
    }

    Ok(results)
}

#[tauri::command]
pub fn get_blocked_ips(
    host_id: Option<String>,
    state: State<'_, AppState>,
) -> Vec<BlockedIpDto> {
    let target = resolve_target_host_id(host_id);
    if target == LOCAL_HOST_ID {
        state.get_blocked_ips()
    } else {
        state.hub.get_remote_blocked_ips(&target)
    }
}

#[tauri::command]
pub fn list_hosts(state: State<'_, AppState>) -> Vec<HostInfoDto> {
    state.hub.list_hosts()
}

#[tauri::command]
pub async fn register_host(
    req: RegisterHostRequestDto,
    state: State<'_, AppState>,
) -> Result<HostInfoDto, String> {
    let auto_connect = req.auto_connect;
    let info = state.hub.register_host(req)?;
    if auto_connect {
        return state.hub.connect_host(&info.host_id, None).await;
    }
    Ok(info)
}

#[tauri::command]
pub async fn update_host(
    req: UpdateHostRequestDto,
    state: State<'_, AppState>,
) -> Result<HostInfoDto, String> {
    let (info, should_connect) = state.hub.update_host(req).await?;
    if should_connect {
        return state.hub.connect_host(&info.host_id, None).await;
    }
    Ok(info)
}

#[tauri::command]
pub async fn remove_host(
    host_id: String,
    state: State<'_, AppState>,
) -> Result<Vec<HostInfoDto>, String> {
    state.hub.remove_host(&host_id).await
}

#[tauri::command]
pub async fn connect_host(
    host_id: String,
    ssh_password: Option<String>,
    state: State<'_, AppState>,
) -> Result<HostInfoDto, String> {
    state.hub.connect_host(&host_id, ssh_password).await
}

#[tauri::command]
pub async fn disconnect_host(
    host_id: String,
    state: State<'_, AppState>,
) -> Result<HostInfoDto, String> {
    state.hub.disconnect_host(&host_id).await
}

#[tauri::command]
pub async fn deploy_remote_agent(
    host_id: String,
    ssh_password: Option<String>,
    state: State<'_, AppState>,
) -> Result<crate::models::DeployAgentResultDto, String> {
    state.hub.deploy_remote_agent(&host_id, ssh_password).await
}

#[tauri::command]
pub async fn set_multi_galaxy_demo(
    enabled: bool,
    state: State<'_, AppState>,
) -> Result<Vec<HostInfoDto>, String> {
    state.ensure_started();
    state.mock_source.set_demo_cross_traffic(enabled);
    Ok(state.hub.set_multi_galaxy_demo(enabled))
}

#[tauri::command]
pub async fn list_remote_dir(
    host_id: String,
    path: Option<String>,
    state: State<'_, AppState>,
) -> Result<RemoteDirListingDto, String> {
    state.transfer.list_remote_dir(&state.hub, &host_id, path).await
}

#[tauri::command]
pub async fn create_remote_dir(
    host_id: String,
    parent_path: String,
    name: String,
    state: State<'_, AppState>,
) -> Result<RemoteFileEntryDto, String> {
    state
        .transfer
        .create_remote_dir(&state.hub, &host_id, parent_path, name)
        .await
}

#[tauri::command]
pub async fn list_local_dir(path: Option<String>) -> Result<LocalDirListingDto, String> {
    tokio::task::spawn_blocking(move || crate::transfer::local_fs::list_local_dir(path.as_deref()))
        .await
        .map_err(|e| format!("로컬 디렉터리 조회 실행 실패: {e}"))?
}

#[tauri::command]
pub async fn create_local_dir(
    parent_path: String,
    name: String,
) -> Result<RemoteFileEntryDto, String> {
    tokio::task::spawn_blocking(move || {
        crate::transfer::local_fs::create_local_dir(&parent_path, &name)
    })
    .await
    .map_err(|e| format!("로컬 폴더 생성 실행 실패: {e}"))?
}

#[tauri::command]
pub async fn rename_local_entry(
    path: String,
    new_name: String,
) -> Result<RemoteFileEntryDto, String> {
    tokio::task::spawn_blocking(move || {
        crate::transfer::local_fs::rename_local_entry(&path, &new_name)
    })
    .await
    .map_err(|e| format!("로컬 항목 이름 변경 실행 실패: {e}"))?
}

#[tauri::command]
pub async fn delete_local_entry(path: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || crate::transfer::local_fs::delete_local_entry(&path))
        .await
        .map_err(|e| format!("로컬 항목 삭제 실행 실패: {e}"))?
}

#[tauri::command]
pub async fn start_file_upload(
    host_id: String,
    local_path: String,
    remote_dir: String,
    conflict_policy: FileConflictPolicy,
    state: State<'_, AppState>,
) -> Result<TransferJobDto, String> {
    state
        .transfer
        .start_file_upload(
            Arc::clone(&state.hub),
            host_id,
            local_path,
            remote_dir,
            conflict_policy,
        )
        .await
}

#[tauri::command]
pub async fn start_file_download(
    host_id: String,
    remote_path: String,
    local_save_path: String,
    conflict_policy: FileConflictPolicy,
    state: State<'_, AppState>,
) -> Result<TransferJobDto, String> {
    state
        .transfer
        .start_file_download(
            Arc::clone(&state.hub),
            host_id,
            remote_path,
            local_save_path,
            conflict_policy,
        )
        .await
}

#[tauri::command]
pub async fn cancel_file_transfer(
    transfer_id: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    state.transfer.cancel_transfer(&transfer_id)
}

#[tauri::command]
pub async fn list_active_transfers(
    state: State<'_, AppState>,
) -> Result<Vec<TransferJobDto>, String> {
    Ok(state.transfer.list_active_transfers())
}

#[tauri::command]
pub async fn get_default_download_dir(
    host_id: String,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let label = state.hub.host_label(&host_id);
    state
        .transfer
        .get_default_download_dir(&host_id, label.as_deref())
}

#[tauri::command]
pub async fn set_default_download_dir(
    dir_path: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    state.transfer.set_default_download_dir(dir_path)
}

#[tauri::command]
pub async fn open_local_folder(path: String) -> Result<(), String> {
    TransferManager::open_local_folder(path)
}

#[tauri::command]
pub fn get_background_settings(state: State<'_, AppState>) -> BackgroundSettingsDto {
    state.get_background_settings()
}

#[tauri::command]
pub fn set_background_settings(
    minimize_to_tray_on_close: Option<bool>,
    anomaly_notifications_enabled: Option<bool>,
    monitoring_paused: Option<bool>,
    app: AppHandle,
    state: State<'_, AppState>,
) -> BackgroundSettingsDto {
    state.set_background_settings_values(
        minimize_to_tray_on_close,
        anomaly_notifications_enabled,
        monitoring_paused,
        Some(&app),
    )
}

#[tauri::command]
pub fn set_monitoring_paused(
    paused: bool,
    app: AppHandle,
    state: State<'_, AppState>,
) -> BackgroundSettingsDto {
    state.set_monitoring_paused_with_app(&app, paused)
}

#[tauri::command]
pub fn list_anomaly_alerts(state: State<'_, AppState>) -> Vec<AnomalyAlertDto> {
    state.list_anomaly_alerts()
}

#[tauri::command]
pub fn acknowledge_anomaly_alerts(
    app: AppHandle,
    state: State<'_, AppState>,
) -> BackgroundSettingsDto {
    state.acknowledge_anomaly_alerts_with_app(&app)
}

#[tauri::command]
pub fn clear_anomaly_alerts(
    app: AppHandle,
    state: State<'_, AppState>,
) -> BackgroundSettingsDto {
    state.clear_anomaly_alerts_with_app(&app)
}

#[tauri::command]
pub fn mute_anomaly_target(target: String, state: State<'_, AppState>) -> Vec<String> {
    state.mute_anomaly_target(&target)
}

#[tauri::command]
pub fn unmute_anomaly_target(target: String, state: State<'_, AppState>) -> Vec<String> {
    state.unmute_anomaly_target(&target)
}

#[tauri::command]
pub fn list_muted_anomaly_targets(state: State<'_, AppState>) -> Vec<String> {
    state.list_muted_anomaly_targets()
}

#[tauri::command]
pub fn request_elevation_restart(app: AppHandle) -> Result<(), String> {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows::core::{w, PCWSTR};
        use windows::Win32::UI::Shell::ShellExecuteW;
        use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

        let exe_path = std::env::current_exe()
            .map_err(|e| format!("Failed to locate current executable: {e}"))?;
        let mut exe_wide: Vec<u16> = exe_path.as_os_str().encode_wide().collect();
        exe_wide.push(0);

        let result = unsafe {
            ShellExecuteW(
                None,
                w!("runas"),
                PCWSTR(exe_wide.as_ptr()),
                None,
                None,
                SW_SHOWNORMAL,
            )
        };

        if (result.0 as isize) <= 32 {
            return Err(format!(
                "UAC elevation cancelled or failed (ShellExecuteW code {})",
                result.0 as isize
            ));
        }

        app.exit(0);
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = app;
        Err("Elevation restart is only supported on Windows".to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn kill_process_refuses_system_and_self_pids() {
        let state = AppState::new();
        for protected_pid in [0, 4, std::process::id()] {
            let res = state.kill_process(protected_pid);
            assert!(!res.success, "expected refusal for pid {protected_pid}");
            assert_eq!(
                res.message,
                "시스템 핵심 프로세스 또는 Network Prism 자체는 종료할 수 없습니다."
            );
        }
    }

    #[test]
    fn kill_process_in_simulation_marks_killed_and_clears_on_preset_switch() {
        let state = AppState::new();
        let res = state.kill_process(14280);
        assert!(res.success);
        assert!(res.simulated);
        assert_eq!(res.host_id, LOCAL_HOST_ID);
        assert_eq!(res.process_name.as_deref(), Some("chrome.exe"));
        assert_eq!(res.message, "시뮬레이션 프로세스가 행성 충돌로 소멸되었습니다.");
        assert!(state.mock_source.is_killed(14280));
        assert!(state.evict_queue.lock().contains(&14280));

        state.switch_preset(SimulationPreset::WarpDownload);
        assert!(!state.mock_source.is_killed(14280));
    }

    #[test]
    fn block_remote_ip_refuses_protected_and_invalid_ips() {
        let state = AppState::new();
        for bad_ip in [
            "not-an-ip",
            "0.0.0.0",
            "127.0.0.1",
            "224.0.0.1",
            "255.255.255.255",
            "169.254.1.10",
            "192.168.1.42",
        ] {
            let res = state.block_remote_ip_sync(bad_ip.to_string(), None, None);
            assert!(!res.success, "expected refusal for {bad_ip}");
            assert!(!res.blocked, "expected blocked=false for {bad_ip}");
        }
        assert!(state.get_blocked_ips().is_empty());
    }

    #[test]
    fn block_unblock_and_clear_all_in_simulation_mode() {
        let state = AppState::new();

        let r1 = state.block_remote_ip_sync(
            "104.16.132.229".to_string(),
            Some("edge.cloudflare.net".to_string()),
            Some(ProtocolKind::Https),
        );
        assert!(r1.success);
        assert!(r1.simulated);
        assert!(r1.blocked);
        assert_eq!(r1.host_id, LOCAL_HOST_ID);
        assert_eq!(r1.hostname.as_deref(), Some("edge.cloudflare.net"));
        assert!(state
            .evict_ip_queue
            .lock()
            .contains(&Ipv4Addr::new(104, 16, 132, 229)));

        let r2 = state.block_remote_ip_sync("1.1.1.1".to_string(), None, Some(ProtocolKind::Dns));
        assert!(r2.success);
        assert!(r2.blocked);
        assert_eq!(r2.hostname.as_deref(), Some("one.one.one.one"));

        assert_eq!(state.get_blocked_ips().len(), 2);

        let u1 = state.unblock_remote_ip_sync("104.16.132.229".to_string());
        assert!(u1.success);
        assert!(!u1.blocked);
        assert_eq!(state.get_blocked_ips().len(), 1);

        state.switch_preset(SimulationPreset::WarpDownload);
        assert!(state.get_blocked_ips().is_empty());

        let r3 = state.block_remote_ip_sync("8.8.8.8".to_string(), None, None);
        assert!(r3.success && r3.blocked);
        let cleared = state.clear_all_blocked_ips_sync();
        assert_eq!(cleared.len(), 1);
        assert!(cleared[0].success && !cleared[0].blocked);
        assert!(state.get_blocked_ips().is_empty());
    }

    #[test]
    fn background_settings_pause_and_anomaly_controls_preserve_app_state() {
        let state = AppState::new();
        let initial = state.get_background_settings();
        assert!(initial.minimize_to_tray_on_close);
        assert!(initial.anomaly_notifications_enabled);
        assert!(!initial.monitoring_paused);
        assert_eq!(initial.unread_alert_count, 0);

        let updated = state.set_background_settings_values(Some(false), Some(false), None, None);
        assert!(!updated.minimize_to_tray_on_close);
        assert!(!updated.anomaly_notifications_enabled);
        assert!(!state.should_minimize_to_tray_on_close());

        // Block an IP and kill a mock PID, then pause & resume -> state is preserved
        let block = state.block_remote_ip_sync("1.1.1.1".to_string(), None, Some(ProtocolKind::Dns));
        assert!(block.success && block.blocked);
        let kill = state.kill_process(14280);
        assert!(kill.success);

        let paused = state.set_monitoring_paused_internal(true, None);
        assert!(paused.monitoring_paused);
        assert!(state.is_monitoring_paused());

        let resumed = state.set_monitoring_paused_internal(false, None);
        assert!(!resumed.monitoring_paused);
        assert_eq!(state.get_blocked_ips().len(), 1);
        assert!(state.mock_source.is_killed(14280));

        // Mute / unmute round-trip
        assert_eq!(
            state.mute_anomaly_target("198.18.99.201"),
            vec!["198.18.99.201".to_string()]
        );
        assert_eq!(
            state.list_muted_anomaly_targets(),
            vec!["198.18.99.201".to_string()]
        );
        assert!(state.unmute_anomaly_target("198.18.99.201").is_empty());
    }
}
