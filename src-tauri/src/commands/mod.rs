use crate::aggregator::spawn_aggregator_loop;
use crate::capture::mock::{lookup_mock_process_name, MockTrafficSource};
use crate::capture::raw_socket::{is_process_elevated, RawSocketSource};
use crate::capture::{CancelSignal, CaptureStartError, PacketSource};
use crate::mapper::{HostResolver, ProcessMapper};
use crate::models::{
    CaptureHealth, CaptureMode, CaptureStatusDto, KillProcessResultDto, PacketTickBatch,
    RawPacketMeta, SimulationPreset,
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
    evict_queue: Arc<Mutex<Vec<u32>>>,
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
            evict_queue: Arc::new(Mutex::new(Vec::new())),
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
                Arc::clone(&self.evict_queue),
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
        self.mock_source.clear_killed_pids();
        self.mock_source.set_preset(preset);
        let mut st = self.status.write();
        st.preset = preset;
        st.clone()
    }

    pub fn kill_process(&self, pid: u32) -> KillProcessResultDto {
        let mode = self.status.read().mode;
        if pid == 0 || pid == 4 || pid == std::process::id() {
            let process_name = match pid {
                0 => Some("System Idle Process".to_string()),
                4 => Some("System".to_string()),
                _ => Some("network-prism".to_string()),
            };
            return KillProcessResultDto {
                pid,
                process_name,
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
                    pid,
                    process_name: lookup_mock_process_name(pid),
                    success: true,
                    simulated: true,
                    message: "시뮬레이션 프로세스가 행성 충돌로 소멸되었습니다.".to_string(),
                }
            }
            CaptureMode::Live => {
                #[cfg(windows)]
                {
                    terminate_windows_process(pid, &self.evict_queue)
                }
                #[cfg(not(windows))]
                {
                    KillProcessResultDto {
                        pid,
                        process_name: None,
                        success: false,
                        simulated: false,
                        message: "실제 프로세스 종료는 Windows 환경에서만 지원됩니다."
                            .to_string(),
                    }
                }
            }
        }
    }
}

#[cfg(windows)]
fn query_windows_process_name(pid: u32) -> Option<String> {
    use windows::core::PWSTR;
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Threading::{
        OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_FORMAT,
        PROCESS_QUERY_LIMITED_INFORMATION,
    };

    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()? };
    let mut buf = vec![0u16; 512];
    let mut len = buf.len() as u32;
    let ok = unsafe {
        QueryFullProcessImageNameW(
            handle,
            PROCESS_NAME_FORMAT(0),
            PWSTR(buf.as_mut_ptr()),
            &mut len,
        )
    };
    unsafe {
        let _ = CloseHandle(handle);
    }
    ok.ok()?;
    let full = String::from_utf16_lossy(&buf[..len as usize]);
    let basename = full.rsplit(['\\', '/']).next().unwrap_or(&full);
    if basename.is_empty() {
        None
    } else {
        Some(basename.to_string())
    }
}

#[cfg(windows)]
fn terminate_windows_process(pid: u32, evict_queue: &Mutex<Vec<u32>>) -> KillProcessResultDto {
    use windows::Win32::Foundation::{CloseHandle, ERROR_ACCESS_DENIED, ERROR_INVALID_PARAMETER};
    use windows::Win32::System::Threading::{OpenProcess, TerminateProcess, PROCESS_TERMINATE};

    let process_name = query_windows_process_name(pid);
    match unsafe { OpenProcess(PROCESS_TERMINATE, false, pid) } {
        Ok(handle) => {
            let term_res = unsafe { TerminateProcess(handle, 1) };
            unsafe {
                let _ = CloseHandle(handle);
            }
            match term_res {
                Ok(()) => {
                    evict_queue.lock().push(pid);
                    KillProcessResultDto {
                        pid,
                        process_name,
                        success: true,
                        simulated: false,
                        message: "실제 프로세스가 종료되었습니다.".to_string(),
                    }
                }
                Err(err) if err.code() == ERROR_ACCESS_DENIED.to_hresult() => KillProcessResultDto {
                    pid,
                    process_name,
                    success: false,
                    simulated: false,
                    message: "접근이 거부되었습니다. 관리자 권한으로 실행하거나 보호된 시스템 프로세스인지 확인하세요.".to_string(),
                },
                Err(err) => KillProcessResultDto {
                    pid,
                    process_name,
                    success: false,
                    simulated: false,
                    message: format!("프로세스 종료에 실패했습니다: {}", err.message()),
                },
            }
        }
        Err(err) if err.code() == ERROR_ACCESS_DENIED.to_hresult() => KillProcessResultDto {
            pid,
            process_name,
            success: false,
            simulated: false,
            message: "접근이 거부되었습니다. 관리자 권한으로 실행하거나 보호된 시스템 프로세스인지 확인하세요.".to_string(),
        },
        Err(err) if err.code() == ERROR_INVALID_PARAMETER.to_hresult() => KillProcessResultDto {
            pid,
            process_name,
            success: false,
            simulated: false,
            message: "해당 프로세스를 찾을 수 없거나 이미 종료되었습니다.".to_string(),
        },
        Err(err) => KillProcessResultDto {
            pid,
            process_name,
            success: false,
            simulated: false,
            message: format!("프로세스를 열 수 없습니다: {}", err.message()),
        },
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
    state: State<'_, AppState>,
) -> Result<KillProcessResultDto, String> {
    Ok(state.kill_process(pid))
}

#[tauri::command]
pub async fn restore_mock_processes(state: State<'_, AppState>) -> Result<(), String> {
    state.mock_source.clear_killed_pids();
    Ok(())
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
        assert_eq!(res.process_name.as_deref(), Some("chrome.exe"));
        assert_eq!(res.message, "시뮬레이션 프로세스가 행성 충돌로 소멸되었습니다.");
        assert!(state.mock_source.is_killed(14280));
        assert!(state.evict_queue.lock().contains(&14280));

        state.switch_preset(SimulationPreset::WarpDownload);
        assert!(!state.mock_source.is_killed(14280));
    }
}
