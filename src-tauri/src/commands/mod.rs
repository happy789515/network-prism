use crate::aggregator::spawn_aggregator_loop;
use crate::capture::mock::MockTrafficSource;
use crate::capture::raw_socket::{is_process_elevated, RawSocketSource};
use crate::capture::{CancelSignal, CaptureStartError, PacketSource};
use crate::mapper::{HostResolver, ProcessMapper};
use crate::models::{
    CaptureHealth, CaptureMode, CaptureStatusDto, PacketTickBatch, RawPacketMeta, SimulationPreset,
};
use parking_lot::{Mutex, RwLock};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tauri::ipc::Channel;
use tauri::{AppHandle, State};
use tokio::sync::{mpsc, Notify};

pub struct AppState {
    packet_tx: mpsc::Sender<RawPacketMeta>,
    packet_rx: Mutex<Option<mpsc::Receiver<RawPacketMeta>>>,
    channel_slot: Arc<RwLock<Option<Channel<PacketTickBatch>>>>,
    reset_signal: Arc<Notify>,
    active_cancel: Mutex<Option<CancelSignal>>,
    mock_source: Arc<MockTrafficSource>,
    raw_source: Arc<RawSocketSource>,
    mapper: Arc<ProcessMapper>,
    status: RwLock<CaptureStatusDto>,
    started: AtomicBool,
}

impl AppState {
    pub fn new() -> Self {
        let (packet_tx, packet_rx) = mpsc::channel(8192);
        let initial_preset = SimulationPreset::DailyBrowsing;
        let is_admin = is_process_elevated();

        Self {
            packet_tx,
            packet_rx: Mutex::new(Some(packet_rx)),
            channel_slot: Arc::new(RwLock::new(None)),
            reset_signal: Arc::new(Notify::new()),
            active_cancel: Mutex::new(None),
            mock_source: Arc::new(MockTrafficSource::new(initial_preset)),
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
        }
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
            spawn_aggregator_loop(
                rx,
                Arc::clone(&self.channel_slot),
                Arc::clone(&self.mapper),
                resolver,
                Arc::clone(&self.reset_signal),
            );
        }

        if is_process_elevated() {
            let _ = self.start_live_internal();
        } else {
            let _ = self.start_simulation_internal(
                CaptureHealth::Running,
                Some("Simulation mode active".to_string()),
            );
        }
    }

    pub fn shutdown(&self) {
        if let Some(cancel) = self.active_cancel.lock().take() {
            cancel.cancel();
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
        self.stop_active_source();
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
        st.bound_interface_ip = info.bound_interface_ip;
        st.message = message;
        Ok(st.clone())
    }

    fn start_live_internal(&self) -> Result<CaptureStatusDto, String> {
        self.stop_active_source();
        let cancel = CancelSignal::new();
        match self.raw_source.start(self.packet_tx.clone(), cancel.clone()) {
            Ok(info) => {
                *self.active_cancel.lock() = Some(cancel);
                let mut st = self.status.write();
                st.mode = CaptureMode::Live;
                st.health = CaptureHealth::Running;
                st.is_admin = is_process_elevated();
                st.bound_interface_ip = info.bound_interface_ip;
                st.message = info.detail;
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
        match mode {
            CaptureMode::Simulation => self.start_simulation_internal(
                CaptureHealth::Running,
                Some("Simulation mode active".to_string()),
            ),
            CaptureMode::Live => self.start_live_internal(),
        }
    }

    pub fn switch_preset(&self, preset: SimulationPreset) -> CaptureStatusDto {
        self.mock_source.set_preset(preset);
        let mut st = self.status.write();
        st.preset = preset;
        st.clone()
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
