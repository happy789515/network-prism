use crate::models::KillProcessResultDto;
use parking_lot::Mutex;

/// Checks if a PID is a protected OS or self PID that must never be terminated.
pub fn is_protected_pid(pid: u32) -> Option<String> {
    if pid == 0 {
        return Some("System Idle Process".to_string());
    }
    #[cfg(windows)]
    if pid == 4 {
        return Some("System".to_string());
    }
    #[cfg(target_os = "linux")]
    if pid == 1 {
        return Some("init / systemd".to_string());
    }
    if pid == std::process::id() {
        return Some("network-prism".to_string());
    }
    None
}

/// Terminates a live OS process by PID (Windows TerminateProcess or Linux SIGTERM->SIGKILL).
pub fn kill_os_process(
    host_id: &str,
    pid: u32,
    evict_queue: &Mutex<Vec<u32>>,
) -> KillProcessResultDto {
    if let Some(name) = is_protected_pid(pid) {
        return KillProcessResultDto {
            host_id: host_id.to_string(),
            pid,
            process_name: Some(name),
            success: false,
            simulated: false,
            message: "시스템 핵심 프로세스 또는 Network Prism 자체는 종료할 수 없습니다."
                .to_string(),
        };
    }

    #[cfg(windows)]
    {
        terminate_windows_process(host_id, pid, evict_queue)
    }
    #[cfg(target_os = "linux")]
    {
        terminate_linux_process(host_id, pid, evict_queue)
    }
    #[cfg(not(any(windows, target_os = "linux")))]
    {
        let _ = evict_queue;
        KillProcessResultDto {
            host_id: host_id.to_string(),
            pid,
            process_name: None,
            success: false,
            simulated: false,
            message: "이 운영체제에서는 실제 프로세스 종료가 지원되지 않습니다.".to_string(),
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
fn terminate_windows_process(
    host_id: &str,
    pid: u32,
    evict_queue: &Mutex<Vec<u32>>,
) -> KillProcessResultDto {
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
                        host_id: host_id.to_string(),
                        pid,
                        process_name,
                        success: true,
                        simulated: false,
                        message: "실제 프로세스가 종료되었습니다.".to_string(),
                    }
                }
                Err(err) if err.code() == ERROR_ACCESS_DENIED.to_hresult() => KillProcessResultDto {
                    host_id: host_id.to_string(),
                    pid,
                    process_name,
                    success: false,
                    simulated: false,
                    message: "접근이 거부되었습니다. 관리자 권한으로 실행하거나 보호된 시스템 프로세스인지 확인하세요.".to_string(),
                },
                Err(err) => KillProcessResultDto {
                    host_id: host_id.to_string(),
                    pid,
                    process_name,
                    success: false,
                    simulated: false,
                    message: format!("프로세스 종료에 실패했습니다: {}", err.message()),
                },
            }
        }
        Err(err) if err.code() == ERROR_ACCESS_DENIED.to_hresult() => KillProcessResultDto {
            host_id: host_id.to_string(),
            pid,
            process_name,
            success: false,
            simulated: false,
            message: "접근이 거부되었습니다. 관리자 권한으로 실행하거나 보호된 시스템 프로세스인지 확인하세요.".to_string(),
        },
        Err(err) if err.code() == ERROR_INVALID_PARAMETER.to_hresult() => KillProcessResultDto {
            host_id: host_id.to_string(),
            pid,
            process_name,
            success: false,
            simulated: false,
            message: "해당 프로세스를 찾을 수 없거나 이미 종료되었습니다.".to_string(),
        },
        Err(err) => KillProcessResultDto {
            host_id: host_id.to_string(),
            pid,
            process_name,
            success: false,
            simulated: false,
            message: format!("프로세스를 열 수 없습니다: {}", err.message()),
        },
    }
}

#[cfg(target_os = "linux")]
fn terminate_linux_process(
    host_id: &str,
    pid: u32,
    evict_queue: &Mutex<Vec<u32>>,
) -> KillProcessResultDto {
    use std::fs;
    use std::path::Path;

    let proc_dir = format!("/proc/{pid}");
    if !Path::new(&proc_dir).exists() {
        return KillProcessResultDto {
            host_id: host_id.to_string(),
            pid,
            process_name: None,
            success: false,
            simulated: false,
            message: "해당 프로세스를 찾을 수 없거나 이미 종료되었습니다.".to_string(),
        };
    }

    let process_name = fs::read_to_string(format!("{proc_dir}/comm"))
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    // Refuse kernel threads (empty cmdline)
    if let Ok(cmdline) = fs::read(format!("{proc_dir}/cmdline")) {
        if cmdline.is_empty() {
            return KillProcessResultDto {
                host_id: host_id.to_string(),
                pid,
                process_name,
                success: false,
                simulated: false,
                message: "커널 스레드는 종료할 수 없습니다.".to_string(),
            };
        }
    }

    let rc = unsafe { libc::kill(pid as libc::pid_t, libc::SIGTERM) };
    if rc != 0 {
        let err = std::io::Error::last_os_error();
        let code = err.raw_os_error().unwrap_or_default();
        let msg = if code == libc::EPERM {
            "접근이 거부되었습니다. root 또는 동일 사용자 권한이 필요합니다.".to_string()
        } else if code == libc::ESRCH {
            "해당 프로세스를 찾을 수 없거나 이미 종료되었습니다.".to_string()
        } else {
            format!("SIGTERM 전송 실패: {err}")
        };
        return KillProcessResultDto {
            host_id: host_id.to_string(),
            pid,
            process_name,
            success: false,
            simulated: false,
            message: msg,
        };
    }

    // Brief grace window, then SIGKILL if still alive
    for _ in 0..3 {
        std::thread::sleep(std::time::Duration::from_millis(50));
        if unsafe { libc::kill(pid as libc::pid_t, 0) } != 0 {
            evict_queue.lock().push(pid);
            return KillProcessResultDto {
                host_id: host_id.to_string(),
                pid,
                process_name,
                success: true,
                simulated: false,
                message: "Linux 프로세스(SIGTERM)가 종료되었습니다.".to_string(),
            };
        }
    }

    let _ = unsafe { libc::kill(pid as libc::pid_t, libc::SIGKILL) };
    evict_queue.lock().push(pid);
    KillProcessResultDto {
        host_id: host_id.to_string(),
        pid,
        process_name,
        success: true,
        simulated: false,
        message: "Linux 프로세스가 SIGKILL로 강제 종료되었습니다.".to_string(),
    }
}
