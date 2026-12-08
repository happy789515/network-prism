use crate::commands::AppState;
use crate::models::AnomalyAlertDto;
use tauri::image::Image;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_notification::NotificationExt;

pub const TRAY_ID: &str = "network-prism-tray";
const MENU_TOGGLE_WINDOW: &str = "tray-toggle-window";
const MENU_TOGGLE_PAUSE: &str = "tray-toggle-pause";
const MENU_ACK_ALERTS: &str = "tray-ack-alerts";
const MENU_QUIT: &str = "tray-quit";

const NORMAL_ICON_BYTES: &[u8] = include_bytes!("../../icons/32x32.png");
const ALERT_ICON_BYTES: &[u8] = include_bytes!("../../icons/tray-alert.png");

fn load_normal_icon() -> tauri::Result<Image<'static>> {
    Image::from_bytes(NORMAL_ICON_BYTES)
}

fn load_alert_icon() -> tauri::Result<Image<'static>> {
    Image::from_bytes(ALERT_ICON_BYTES)
}

pub fn build_tray_tooltip(unread_count: u32, paused: bool, latest_title: Option<&str>) -> String {
    if paused {
        if unread_count > 0 {
            match latest_title {
                Some(title) => {
                    format!("Network Prism (일시정지됨) · 미확인 이상 알림 {unread_count}건: {title}")
                }
                None => format!("Network Prism (일시정지됨) · 미확인 이상 알림 {unread_count}건"),
            }
        } else {
            "Network Prism (모니터링 일시정지됨)".to_string()
        }
    } else if unread_count > 0 {
        match latest_title {
            Some(title) => format!("Network Prism · 이상 알림 {unread_count}건: {title}"),
            None => format!("Network Prism · 미확인 이상 알림 {unread_count}건"),
        }
    } else {
        "Network Prism · 실시간 네트워크 모니터링 중".to_string()
    }
}

pub fn setup_system_tray(app: &AppHandle) -> tauri::Result<()> {
    let toggle_window_item =
        MenuItem::with_id(app, MENU_TOGGLE_WINDOW, "창 열기 / 숨기기", true, None::<&str>)?;
    let toggle_pause_item =
        MenuItem::with_id(app, MENU_TOGGLE_PAUSE, "모니터링 일시정지 / 재개", true, None::<&str>)?;
    let ack_alerts_item =
        MenuItem::with_id(app, MENU_ACK_ALERTS, "이상 알림 확인", true, None::<&str>)?;
    let separator = PredefinedMenuItem::separator(app)?;
    let quit_item = MenuItem::with_id(app, MENU_QUIT, "완전 종료", true, None::<&str>)?;

    let menu = Menu::with_items(
        app,
        &[
            &toggle_window_item,
            &toggle_pause_item,
            &ack_alerts_item,
            &separator,
            &quit_item,
        ],
    )?;

    let icon = load_normal_icon()?;

    TrayIconBuilder::with_id(TRAY_ID)
        .icon(icon)
        .tooltip(build_tray_tooltip(0, false, None))
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            MENU_TOGGLE_WINDOW => {
                toggle_main_window_visibility(app);
            }
            MENU_TOGGLE_PAUSE => {
                let state = app.state::<AppState>();
                let next_paused = !state.is_monitoring_paused();
                state.set_monitoring_paused_with_app(app, next_paused);
            }
            MENU_ACK_ALERTS => {
                let state = app.state::<AppState>();
                let latest = state.latest_unacked_alert();
                restore_main_window(app);
                if let Some(alert) = latest {
                    let _ = app.emit("focus-anomaly-node", alert);
                }
            }
            MENU_QUIT => {
                let state = app.state::<AppState>();
                state.request_exit();
                state.shutdown();
                app.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| match event {
            TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            }
            | TrayIconEvent::DoubleClick {
                button: MouseButton::Left,
                ..
            } => {
                restore_main_window(tray.app_handle());
            }
            _ => {}
        })
        .build(app)?;

    Ok(())
}

pub fn restore_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
    let _ = app.emit("window-minimized-changed", false);
    let state = app.state::<AppState>();
    state.acknowledge_anomaly_alerts_with_app(app);
}

pub fn toggle_main_window_visibility(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let visible = window.is_visible().unwrap_or(false);
        let minimized = window.is_minimized().unwrap_or(false);
        if visible && !minimized {
            let _ = window.hide();
            let _ = app.emit("window-minimized-changed", true);
            return;
        }
    }
    restore_main_window(app);
}

pub fn update_tray_visuals(
    app: &AppHandle,
    unread_count: u32,
    paused: bool,
    latest_title: Option<&str>,
) {
    let Some(tray) = app.tray_by_id(TRAY_ID) else {
        return;
    };

    let icon_res = if unread_count > 0 {
        load_alert_icon()
    } else {
        load_normal_icon()
    };
    if let Ok(icon) = icon_res {
        let _ = tray.set_icon(Some(icon));
    }
    let tooltip = build_tray_tooltip(unread_count, paused, latest_title);
    let _ = tray.set_tooltip(Some(tooltip));
}

pub fn send_anomaly_toast(app: &AppHandle, alert: &AnomalyAlertDto) {
    let body = match alert.remote_ip.as_deref() {
        Some(ip) => format!("[{}] {} ({})", alert.host_label, alert.reason, ip),
        None => format!("[{}] {}", alert.host_label, alert.reason),
    };
    let title = format!("Network Prism · {}", alert.title);
    let _ = app
        .notification()
        .builder()
        .title(title)
        .body(body)
        .show();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tray_icons_decode_as_32x32_rgba() {
        let normal = load_normal_icon().expect("normal tray icon should decode");
        assert_eq!(normal.width(), 32);
        assert_eq!(normal.height(), 32);

        let alert = load_alert_icon().expect("alert tray icon should decode");
        assert_eq!(alert.width(), 32);
        assert_eq!(alert.height(), 32);
        assert_ne!(normal.rgba(), alert.rgba());
    }

    #[test]
    fn tray_tooltip_reflects_pause_and_alert_state() {
        assert_eq!(
            build_tray_tooltip(0, false, None),
            "Network Prism · 실시간 네트워크 모니터링 중"
        );
        assert_eq!(
            build_tray_tooltip(0, true, None),
            "Network Prism (모니터링 일시정지됨)"
        );
        let alert_tip = build_tray_tooltip(2, false, Some("트래픽 급증"));
        assert!(alert_tip.contains("2건"));
        assert!(alert_tip.contains("트래픽 급증"));
    }
}
