pub mod aggregator;
pub mod anomaly;
pub mod capture;
pub mod commands;
pub mod control;
pub mod firewall;
pub mod hub;
pub mod mapper;
pub mod models;
pub mod transfer;
pub mod tray;

use commands::AppState;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tauri::window::Color;
use tauri::{Emitter, Manager, Theme, WebviewUrl, WebviewWindowBuilder};

/// Chromium / WebView2 command-line switches that keep 60fps WebGL rendering
/// smooth when the Windows window loses focus or sits behind/beside other apps.
///
/// Note: `wry` replaces its default `additional_browser_args` completely when
/// custom arguments are supplied, and Chromium only honors a single
/// `--disable-features=...` flag. We therefore preserve `wry`'s defaults
/// (`msWebOOUI,msPdfOOUI,msSmartScreenProtection`) alongside the occlusion and
/// Windows 11 EcoQoS opt-outs in one combined feature list.
const WINDOWS_WEBVIEW_ARGS: &str = concat!(
    "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection,",
    "CalculateNativeWinOcclusion,UseEcoQoSForBackgroundProcess ",
    "--disable-background-timer-throttling ",
    "--disable-renderer-backgrounding ",
    "--disable-backgrounding-occluded-windows"
);

/// Opts the host process out of Windows 11 EcoQoS (Efficiency Mode) and
/// unfocused high-resolution timer coalescing so the 40Hz `TickAggregator`
/// pipeline does not jitter or stall when the window is unfocused.
#[cfg(windows)]
fn disable_windows_power_throttling() {
    use std::ffi::c_void;
    use windows::Win32::System::Threading::{
        GetCurrentProcess, ProcessPowerThrottling, SetProcessInformation,
        PROCESS_POWER_THROTTLING_CURRENT_VERSION, PROCESS_POWER_THROTTLING_EXECUTION_SPEED,
        PROCESS_POWER_THROTTLING_IGNORE_TIMER_RESOLUTION, PROCESS_POWER_THROTTLING_STATE,
    };

    let full_mask = PROCESS_POWER_THROTTLING_EXECUTION_SPEED
        | PROCESS_POWER_THROTTLING_IGNORE_TIMER_RESOLUTION;
    let state = PROCESS_POWER_THROTTLING_STATE {
        Version: PROCESS_POWER_THROTTLING_CURRENT_VERSION,
        ControlMask: full_mask,
        StateMask: 0,
    };

    // SAFETY: `state` is a valid, properly sized PROCESS_POWER_THROTTLING_STATE struct
    // passed to SetProcessInformation for the current process pseudo-handle.
    let res = unsafe {
        SetProcessInformation(
            GetCurrentProcess(),
            ProcessPowerThrottling,
            &state as *const PROCESS_POWER_THROTTLING_STATE as *const c_void,
            std::mem::size_of::<PROCESS_POWER_THROTTLING_STATE>() as u32,
        )
    };

    // Windows 10 builds prior to Windows 11 do not recognize IGNORE_TIMER_RESOLUTION;
    // fall back to opting out of EcoQoS execution-speed throttling alone.
    if res.is_err() {
        let fallback_state = PROCESS_POWER_THROTTLING_STATE {
            Version: PROCESS_POWER_THROTTLING_CURRENT_VERSION,
            ControlMask: PROCESS_POWER_THROTTLING_EXECUTION_SPEED,
            StateMask: 0,
        };
        unsafe {
            let _ = SetProcessInformation(
                GetCurrentProcess(),
                ProcessPowerThrottling,
                &fallback_state as *const PROCESS_POWER_THROTTLING_STATE as *const c_void,
                std::mem::size_of::<PROCESS_POWER_THROTTLING_STATE>() as u32,
            );
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(windows)]
    disable_windows_power_throttling();

    let main_minimized = Arc::new(AtomicBool::new(false));
    let main_minimized_for_events = Arc::clone(&main_minimized);

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .manage(AppState::new())
        .setup(|app| {
            let elevated = capture::raw_socket::is_process_elevated();
            let base_data_dir = app
                .path()
                .app_local_data_dir()
                .unwrap_or_else(|_| std::env::temp_dir().join("com.networkprism.desktop"));
            let webview_data_dir = if elevated {
                base_data_dir.join("webview-admin")
            } else {
                base_data_dir.join("webview-standard")
            };
            let _ = std::fs::create_dir_all(&webview_data_dir);
            let hosts_json_path = base_data_dir.join("hosts.json");

            let title = if elevated {
                "Network Prism (Administrator)"
            } else {
                "Network Prism"
            };

            WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                .title(title)
                .inner_size(1440.0, 900.0)
                .min_inner_size(1024.0, 700.0)
                .resizable(true)
                .theme(Some(Theme::Dark))
                .background_color(Color(3, 7, 18, 255))
                .additional_browser_args(WINDOWS_WEBVIEW_ARGS)
                .data_directory(webview_data_dir)
                .build()?;

            let handle = app.handle().clone();
            {
                let state = handle.state::<AppState>();
                state.set_app_handle(handle.clone());
                state.init_background_settings(base_data_dir.clone());
                state.hub.set_app_handle(handle.clone());
                state.transfer.set_app_handle(handle.clone());
                state.transfer.init_settings(base_data_dir.clone());
            }
            tray::setup_system_tray(&handle)?;
            tauri::async_runtime::spawn(async move {
                let state = handle.state::<AppState>();
                state.init_hosts_and_start(hosts_json_path).await;
            });
            Ok(())
        })
        .on_window_event(move |window, event| match event {
            tauri::WindowEvent::CloseRequested { api, .. } => {
                if window.label() == "main" {
                    let state = window.state::<AppState>();
                    if !state.is_exit_allowed() && state.should_minimize_to_tray_on_close() {
                        api.prevent_close();
                        let _ = window.hide();
                        if !main_minimized_for_events.swap(true, Ordering::AcqRel) {
                            let _ = window.emit("window-minimized-changed", true);
                        }
                    }
                }
            }
            tauri::WindowEvent::Destroyed => {
                if window.label() == "main" {
                    let state = window.state::<AppState>();
                    state.shutdown();
                }
            }
            tauri::WindowEvent::Resized(size) => {
                if window.label() == "main" {
                    let minimized = (size.width == 0 && size.height == 0)
                        || window.is_minimized().unwrap_or(false);
                    if main_minimized_for_events.swap(minimized, Ordering::AcqRel) != minimized {
                        let _ = window.emit("window-minimized-changed", minimized);
                    }
                }
            }
            tauri::WindowEvent::Focused(true) => {
                if window.label() == "main" && !window.is_minimized().unwrap_or(false) {
                    if main_minimized_for_events.swap(false, Ordering::AcqRel) {
                        let _ = window.emit("window-minimized-changed", false);
                    }
                    let state = window.state::<AppState>();
                    state.acknowledge_anomaly_alerts_with_app(window.app_handle());
                }
            }
            _ => {}
        })
        .invoke_handler(tauri::generate_handler![
            commands::subscribe_network_stream,
            commands::get_capture_status,
            commands::set_capture_mode,
            commands::set_simulation_preset,
            commands::request_elevation_restart,
            commands::kill_process,
            commands::restore_mock_processes,
            commands::block_remote_ip,
            commands::unblock_remote_ip,
            commands::clear_all_blocked_ips,
            commands::get_blocked_ips,
            commands::list_hosts,
            commands::register_host,
            commands::update_host,
            commands::remove_host,
            commands::connect_host,
            commands::disconnect_host,
            commands::deploy_remote_agent,
            commands::set_multi_galaxy_demo,
            commands::list_remote_dir,
            commands::create_remote_dir,
            commands::list_local_dir,
            commands::create_local_dir,
            commands::rename_local_entry,
            commands::delete_local_entry,
            commands::start_file_upload,
            commands::start_file_download,
            commands::cancel_file_transfer,
            commands::list_active_transfers,
            commands::get_default_download_dir,
            commands::set_default_download_dir,
            commands::open_local_folder,
            commands::get_background_settings,
            commands::set_background_settings,
            commands::set_monitoring_paused,
            commands::list_anomaly_alerts,
            commands::acknowledge_anomaly_alerts,
            commands::clear_anomaly_alerts,
            commands::mute_anomaly_target,
            commands::unmute_anomaly_target,
            commands::list_muted_anomaly_targets,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Network Prism Tauri application");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn webview_args_preserve_wry_defaults_and_disable_unfocused_throttling() {
        // Chromium only honors a single `--disable-features=` flag; ensure no duplicate overrides.
        assert_eq!(
            WINDOWS_WEBVIEW_ARGS.matches("--disable-features=").count(),
            1
        );
        for required in [
            "msWebOOUI",
            "msPdfOOUI",
            "msSmartScreenProtection",
            "CalculateNativeWinOcclusion",
            "UseEcoQoSForBackgroundProcess",
            "--disable-background-timer-throttling",
            "--disable-renderer-backgrounding",
            "--disable-backgrounding-occluded-windows",
        ] {
            assert!(
                WINDOWS_WEBVIEW_ARGS.contains(required),
                "missing expected WebView2 arg/feature: {required}"
            );
        }
    }

    #[cfg(windows)]
    #[test]
    fn power_throttling_opt_out_executes_without_panicking() {
        disable_windows_power_throttling();
    }
}
