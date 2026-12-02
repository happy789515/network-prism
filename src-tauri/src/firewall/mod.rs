use crate::models::{subnet_group_16, BlockedIpDto, ProtocolKind};
use parking_lot::RwLock;
use std::collections::HashMap;
use std::net::Ipv4Addr;
use std::sync::Arc;

pub const FIREWALL_RULE_PREFIX: &str = "NetworkPrism_Block_";

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Debug, Clone)]
pub struct BlockedIpEntry {
    pub ip: Ipv4Addr,
    pub hostname: Option<String>,
    pub subnet_group: String,
    pub primary_protocol: ProtocolKind,
    pub blocked_at_ms: u64,
    pub simulated: bool,
    pub absorbed_packets: u64,
}

impl BlockedIpEntry {
    pub fn new(
        ip: Ipv4Addr,
        hostname: Option<String>,
        primary_protocol: ProtocolKind,
        blocked_at_ms: u64,
        simulated: bool,
    ) -> Self {
        Self {
            ip,
            hostname,
            subnet_group: subnet_group_16(ip),
            primary_protocol,
            blocked_at_ms,
            simulated,
            absorbed_packets: 0,
        }
    }

    pub fn to_dto(&self) -> BlockedIpDto {
        BlockedIpDto {
            ip: self.ip.to_string(),
            hostname: self.hostname.clone(),
            subnet_group: self.subnet_group.clone(),
            primary_protocol: self.primary_protocol,
            blocked_at_ms: self.blocked_at_ms,
            simulated: self.simulated,
            absorbed_packets: self.absorbed_packets,
        }
    }
}

pub type BlockedIpMap = Arc<RwLock<HashMap<Ipv4Addr, BlockedIpEntry>>>;

pub fn new_blocked_ip_map() -> BlockedIpMap {
    Arc::new(RwLock::new(HashMap::new()))
}

pub fn rule_name_in(ip: Ipv4Addr) -> String {
    let [a, b, c, d] = ip.octets();
    format!("{FIREWALL_RULE_PREFIX}{a}_{b}_{c}_{d}_In")
}

pub fn rule_name_out(ip: Ipv4Addr) -> String {
    let [a, b, c, d] = ip.octets();
    format!("{FIREWALL_RULE_PREFIX}{a}_{b}_{c}_{d}_Out")
}

pub fn rule_names(ip: Ipv4Addr) -> (String, String) {
    (rule_name_in(ip), rule_name_out(ip))
}

/// Validates whether an IPv4 address is safe to block.
/// Protects unspecified (0.0.0.0), loopback (127.0.0.0/8), multicast (224.0.0.0/4),
/// broadcast (255.255.255.255), link-local (169.254.0.0/16), and the active bound
/// local interface IP. Private RFC1918 IPs and public DNS resolvers are allowed
/// (the frontend displays a confirmation warning beforehand).
pub fn validate_blockable_ip(
    ip: Ipv4Addr,
    bound_interface_ip: Option<Ipv4Addr>,
) -> Result<(), String> {
    if ip.is_unspecified() {
        return Err("미지정 주소(0.0.0.0)는 시스템 보호를 위해 차단할 수 없습니다.".to_string());
    }
    if ip.is_loopback() {
        return Err(
            "루프백 대역(127.0.0.0/8)은 로컬 시스템 보호를 위해 차단할 수 없습니다.".to_string(),
        );
    }
    if ip.is_multicast() {
        return Err(
            "멀티캐스트 대역(224.0.0.0/4)은 네트워크 보호를 위해 차단할 수 없습니다.".to_string(),
        );
    }
    if ip.is_broadcast() {
        return Err(
            "브로드캐스트 주소(255.255.255.255)는 네트워크 보호를 위해 차단할 수 없습니다."
                .to_string(),
        );
    }
    if ip.is_link_local() {
        return Err(
            "링크 로컬 대역(169.254.0.0/16)은 시스템 보호를 위해 차단할 수 없습니다.".to_string(),
        );
    }
    if let Some(local) = bound_interface_ip {
        if ip == local {
            return Err(format!(
                "현재 PC의 활성 네트워크 인터페이스 주소({local})는 차단할 수 없습니다."
            ));
        }
    }
    Ok(())
}

#[cfg(windows)]
fn run_hidden_command(program: &str, args: &[&str]) -> std::io::Result<std::process::Output> {
    use std::os::windows::process::CommandExt;
    use std::process::Command;

    Command::new(program)
        .args(args)
        .creation_flags(CREATE_NO_WINDOW)
        .output()
}

#[cfg(windows)]
fn format_output_error(output: &std::process::Output) -> String {
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if !stderr.is_empty() {
        stderr
    } else if !stdout.is_empty() {
        stdout
    } else {
        format!("exit code {:?}", output.status.code())
    }
}

#[cfg(windows)]
fn firewall_rule_exists(rule_name: &str) -> bool {
    let name_arg = format!("name={rule_name}");
    run_hidden_command(
        "netsh",
        &["advfirewall", "firewall", "show", "rule", &name_arg],
    )
    .map(|o| o.status.success())
    .unwrap_or(false)
}

/// Adds inbound and outbound Windows Defender Firewall block rules for `ip`.
/// Uses `CREATE_NO_WINDOW` so no console window flashes on Windows desktop.
pub fn add_windows_firewall_block(ip: Ipv4Addr) -> Result<(), String> {
    #[cfg(windows)]
    {
        let (in_name, out_name) = rule_names(ip);
        let ip_arg = format!("remoteip={ip}");
        let in_name_arg = format!("name={in_name}");
        let out_name_arg = format!("name={out_name}");

        let in_out = run_hidden_command(
            "netsh",
            &[
                "advfirewall",
                "firewall",
                "add",
                "rule",
                &in_name_arg,
                "dir=in",
                "action=block",
                &ip_arg,
            ],
        )
        .map_err(|e| format!("netsh 실행 실패: {e}"))?;

        if !in_out.status.success() {
            return Err(format!(
                "인바운드 방화벽 규칙 추가 실패: {}",
                format_output_error(&in_out)
            ));
        }

        let out_out = run_hidden_command(
            "netsh",
            &[
                "advfirewall",
                "firewall",
                "add",
                "rule",
                &out_name_arg,
                "dir=out",
                "action=block",
                &ip_arg,
            ],
        )
        .map_err(|e| {
            let _ = run_hidden_command(
                "netsh",
                &["advfirewall", "firewall", "delete", "rule", &in_name_arg],
            );
            format!("netsh 실행 실패: {e}")
        })?;

        if !out_out.status.success() {
            let _ = run_hidden_command(
                "netsh",
                &["advfirewall", "firewall", "delete", "rule", &in_name_arg],
            );
            return Err(format!(
                "아웃바운드 방화벽 규칙 추가 실패: {}",
                format_output_error(&out_out)
            ));
        }

        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = ip;
        Err("Windows Defender 방화벽 차단 기능은 Windows 환경에서만 지원됩니다.".to_string())
    }
}

/// Removes inbound and outbound Windows Defender Firewall block rules for `ip`.
pub fn remove_windows_firewall_block(ip: Ipv4Addr) -> Result<(), String> {
    #[cfg(windows)]
    {
        let (in_name, out_name) = rule_names(ip);
        let mut errors = Vec::new();

        for rule_name in [&in_name, &out_name] {
            let name_arg = format!("name={rule_name}");
            match run_hidden_command(
                "netsh",
                &["advfirewall", "firewall", "delete", "rule", &name_arg],
            ) {
                Ok(out) if out.status.success() => {}
                Ok(out) => {
                    // Locale-independent check: if the rule no longer exists, treat as already removed.
                    if firewall_rule_exists(rule_name) {
                        errors.push(format!("{rule_name}: {}", format_output_error(&out)));
                    }
                }
                Err(e) => {
                    errors.push(format!("{rule_name}: netsh 실행 실패 ({e})"));
                }
            }
        }

        if errors.is_empty() {
            Ok(())
        } else {
            Err(errors.join("; "))
        }
    }
    #[cfg(not(windows))]
    {
        let _ = ip;
        Err("Windows Defender 방화벽 차단 해제는 Windows 환경에서만 지원됩니다.".to_string())
    }
}

/// Cleans up any leftover `NetworkPrism_Block_*` Windows Defender Firewall rules
/// from previous sessions or unexpected crashes. Runs silently with `CREATE_NO_WINDOW`.
pub fn cleanup_stale_network_prism_rules() -> Result<(), String> {
    #[cfg(windows)]
    {
        let ps_script = format!(
            "Remove-NetFirewallRule -DisplayName '{FIREWALL_RULE_PREFIX}*' -ErrorAction SilentlyContinue"
        );
        let out = run_hidden_command(
            "powershell.exe",
            &["-NoProfile", "-NonInteractive", "-Command", &ps_script],
        )
        .map_err(|e| format!("PowerShell 정리 실행 실패: {e}"))?;

        if out.status.success() {
            Ok(())
        } else {
            Err(format!(
                "잔여 방화벽 규칙 정리 실패: {}",
                format_output_error(&out)
            ))
        }
    }
    #[cfg(not(windows))]
    {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn protects_dangerous_and_local_bound_ips() {
        let bound = Some(Ipv4Addr::new(192, 168, 1, 42));

        let protected = [
            Ipv4Addr::new(0, 0, 0, 0),
            Ipv4Addr::new(127, 0, 0, 1),
            Ipv4Addr::new(127, 255, 255, 254),
            Ipv4Addr::new(224, 0, 0, 1),
            Ipv4Addr::new(239, 255, 255, 250),
            Ipv4Addr::new(255, 255, 255, 255),
            Ipv4Addr::new(169, 254, 0, 1),
            Ipv4Addr::new(169, 254, 169, 254),
            Ipv4Addr::new(192, 168, 1, 42),
        ];

        for ip in protected {
            assert!(
                validate_blockable_ip(ip, bound).is_err(),
                "expected {ip} to be protected from blocking"
            );
        }
    }

    #[test]
    fn allows_private_lan_public_dns_and_normal_remote_ips() {
        let bound = Some(Ipv4Addr::new(192, 168, 1, 42));

        let allowed = [
            Ipv4Addr::new(10, 0, 0, 1),
            Ipv4Addr::new(172, 16, 0, 5),
            Ipv4Addr::new(172, 31, 255, 1),
            Ipv4Addr::new(192, 168, 1, 1),
            Ipv4Addr::new(1, 1, 1, 1),
            Ipv4Addr::new(8, 8, 8, 8),
            Ipv4Addr::new(8, 8, 4, 4),
            Ipv4Addr::new(104, 16, 132, 229),
            Ipv4Addr::new(142, 250, 196, 78),
        ];

        for ip in allowed {
            assert!(
                validate_blockable_ip(ip, bound).is_ok(),
                "expected {ip} to be blockable"
            );
        }

        // Bound IP is allowed when no bound interface IP is provided
        assert!(validate_blockable_ip(Ipv4Addr::new(192, 168, 1, 42), None).is_ok());
    }

    #[test]
    fn formats_windows_firewall_rule_names_consistently() {
        let ip = Ipv4Addr::new(104, 16, 132, 229);
        assert_eq!(rule_name_in(ip), "NetworkPrism_Block_104_16_132_229_In");
        assert_eq!(rule_name_out(ip), "NetworkPrism_Block_104_16_132_229_Out");
        assert_eq!(
            rule_names(Ipv4Addr::new(1, 1, 1, 1)),
            (
                "NetworkPrism_Block_1_1_1_1_In".to_string(),
                "NetworkPrism_Block_1_1_1_1_Out".to_string()
            )
        );
    }

    #[test]
    fn blocked_ip_entry_converts_to_dto() {
        let mut entry = BlockedIpEntry::new(
            Ipv4Addr::new(142, 250, 196, 78),
            Some("nrt12s45-in-f14.1e100.net".to_string()),
            ProtocolKind::Https,
            1_700_000_000_000,
            true,
        );
        entry.absorbed_packets = 42;

        let dto = entry.to_dto();
        assert_eq!(dto.ip, "142.250.196.78");
        assert_eq!(dto.hostname.as_deref(), Some("nrt12s45-in-f14.1e100.net"));
        assert_eq!(dto.subnet_group, "142.250.0.0/16");
        assert_eq!(dto.primary_protocol, ProtocolKind::Https);
        assert_eq!(dto.blocked_at_ms, 1_700_000_000_000);
        assert!(dto.simulated);
        assert_eq!(dto.absorbed_packets, 42);
    }
}
