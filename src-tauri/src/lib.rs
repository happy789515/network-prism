pub mod aggregator;
pub mod capture;
pub mod commands;
pub mod control;
pub mod firewall;
pub mod hub;
pub mod mapper;
pub mod models;

use commands::AppState;
use tauri::window::Color;
use tauri::{Manager, Theme, WebviewUrl, WebviewWindowBuilder};

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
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
                .data_directory(webview_data_dir)
                .build()?;

            let handle = app.handle().clone();
            {
                let state = handle.state::<AppState>();
                state.hub.set_app_handle(handle.clone());
            }
            tauri::async_runtime::spawn(async move {
                let state = handle.state::<AppState>();
                state.init_hosts_and_start(hosts_json_path).await;
            });
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::Destroyed = event {
                let state = window.state::<AppState>();
                state.shutdown();
            }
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
        ])
        .run(tauri::generate_context!())
        .expect("error while running Network Prism Tauri application");
}
