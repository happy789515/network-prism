use crate::models::{default_local_host_id, subnet_group_16, BlockedIpDto, ProtocolKind};
use parking_lot::RwLock;
use std::collections::HashMap;
use std::net::Ipv4Addr;
use std::sync::Arc;

pub const FIREWALL_RULE_PREFIX: &str = "NetworkPrism_Block_";

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Debug, Clone)]
pub struct BlockedIpEntry {
    pub host_id: String,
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
        Self::new_for_host(
            default_local_host_id(),
            ip,
            hostname,
            primary_protocol,
            blocked_at_ms,
            simulated,
        )
    }

    pub fn new_for_host(
        host_id: String,
        ip: Ipv4Addr,
        hostname: Option<String>,
        primary_protocol: ProtocolKind,
        blocked_at_ms: u64,
        simulated: bool,
    ) -> Self {
        Self {
            host_id,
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
            host_id: self.host_id.clone(),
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

pub fn iptables_add_args(ip: Ipv4Addr) -> ([String; 8], [String; 8]) {
    let ip_s = ip.to_string();
    let (in_name, out_name) = rule_names(ip);
    (
        [
            "-I".to_string(),
            "INPUT".to_string(),
            "-s".to_string(),
            ip_s.clone(),
            "-m".to_string(),
            "comment".to_string(),
            "--comment".to_string(),
            in_name,
        ],
        [
            "-I".to_string(),
            "OUTPUT".to_string(),
            "-d".to_string(),
            ip_s,
            "-m".to_string(),
            "comment".to_string(),
            "--comment".to_string(),
            out_name,
        ],
    )
}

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

#[cfg(any(windows, target_os = "linux"))]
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

/// Cross-platform OS firewall block (Windows Defender Firewall on Windows; nftables/iptables on Linux).
pub fn add_os_firewall_block(ip: Ipv4Addr) -> Result<(), String> {
    #[cfg(windows)]
    {
        add_windows_firewall_block(ip)
    }
    #[cfg(target_os = "linux")]
    {
        linux_fw::add_block(ip)
    }
    #[cfg(not(any(windows, target_os = "linux")))]
    {
        let _ = ip;
        Err("이 운영체제에서는 OS 방화벽 차단이 지원되지 않습니다.".to_string())
    }
}

/// Cross-platform OS firewall unblock.
pub fn remove_os_firewall_block(ip: Ipv4Addr) -> Result<(), String> {
    #[cfg(windows)]
    {
        remove_windows_firewall_block(ip)
    }
    #[cfg(target_os = "linux")]
    {
        linux_fw::remove_block(ip)
    }
    #[cfg(not(any(windows, target_os = "linux")))]
    {
        let _ = ip;
        Err("이 운영체제에서는 OS 방화벽 차단 해제가 지원되지 않습니다.".to_string())
    }
}

/// Cross-platform stale rule cleanup.
pub fn cleanup_stale_os_firewall_rules() -> Result<(), String> {
    #[cfg(windows)]
    {
        cleanup_stale_network_prism_rules()
    }
    #[cfg(target_os = "linux")]
    {
        linux_fw::cleanup_all()
    }
    #[cfg(not(any(windows, target_os = "linux")))]
    {
        Ok(())
    }
}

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

#[cfg(target_os = "linux")]
mod linux_fw {
    use super::*;
    use std::process::Command;

    const NFT_TABLE: &str = "network_prism";

    fn run_cmd(program: &str, args: &[&str]) -> Result<std::process::Output, String> {
        Command::new(program)
            .args(args)
            .output()
            .map_err(|e| format!("{program} 실행 실패: {e}"))
    }

    fn ensure_nft_table() -> Result<(), String> {
        let out = run_cmd("nft", &["add", "table", "inet", NFT_TABLE])?;
        if !out.status.success() {
            return Err(format_output_error(&out));
        }
        let in_chain = run_cmd(
            "nft",
            &[
                "add",
                "chain",
                "inet",
                NFT_TABLE,
                "input",
                "{",
                "type",
                "filter",
                "hook",
                "input",
                "priority",
                "0;",
                "policy",
                "accept;",
                "}",
            ],
        )?;
        if !in_chain.status.success() {
            return Err(format_output_error(&in_chain));
        }
        let out_chain = run_cmd(
            "nft",
            &[
                "add",
                "chain",
                "inet",
                NFT_TABLE,
                "output",
                "{",
                "type",
                "filter",
                "hook",
                "output",
                "priority",
                "0;",
                "policy",
                "accept;",
                "}",
            ],
        )?;
        if !out_chain.status.success() {
            return Err(format_output_error(&out_chain));
        }
        Ok(())
    }

    pub fn add_block(ip: Ipv4Addr) -> Result<(), String> {
        let (in_name, out_name) = rule_names(ip);
        let ip_s = ip.to_string();

        // Try nftables first; fall back to iptables if nft is unavailable
        if ensure_nft_table().is_ok() {
            let in_res = run_cmd(
                "nft",
                &[
                    "add",
                    "rule",
                    "inet",
                    NFT_TABLE,
                    "input",
                    "ip",
                    "saddr",
                    &ip_s,
                    "drop",
                    "comment",
                    &in_name,
                ],
            )?;
            if !in_res.status.success() {
                return Err(format!(
                    "nftables 인바운드 차단 실패: {}",
                    format_output_error(&in_res)
                ));
            }
            let out_res = run_cmd(
                "nft",
                &[
                    "add",
                    "rule",
                    "inet",
                    NFT_TABLE,
                    "output",
                    "ip",
                    "daddr",
                    &ip_s,
                    "drop",
                    "comment",
                    &out_name,
                ],
            )?;
            if !out_res.status.success() {
                return Err(format!(
                    "nftables 아웃바운드 차단 실패: {}",
                    format_output_error(&out_res)
                ));
            }
            return Ok(());
        }

        let (in_args, out_args) = iptables_add_args(ip);
        let in_refs: Vec<&str> = in_args.iter().map(String::as_str).chain(["-j", "DROP"]).collect();
        let out_refs: Vec<&str> = out_args.iter().map(String::as_str).chain(["-j", "DROP"]).collect();

        let in_out = run_cmd("iptables", &in_refs)?;
        if !in_out.status.success() {
            return Err(format!(
                "iptables 인바운드 차단 실패 (CAP_NET_ADMIN 필요): {}",
                format_output_error(&in_out)
            ));
        }
        let out_out = run_cmd("iptables", &out_refs)?;
        if !out_out.status.success() {
            let _ = remove_iptables_rule(ip);
            return Err(format!(
                "iptables 아웃바운드 차단 실패: {}",
                format_output_error(&out_out)
            ));
        }
        Ok(())
    }

    fn remove_iptables_rule(ip: Ipv4Addr) -> Result<(), String> {
        let (in_args, out_args) = iptables_add_args(ip);
        let mut del_in = in_args.clone();
        del_in[0] = "-D".to_string();
        let mut del_out = out_args.clone();
        del_out[0] = "-D".to_string();
        let in_refs: Vec<&str> = del_in.iter().map(String::as_str).chain(["-j", "DROP"]).collect();
        let out_refs: Vec<&str> = del_out.iter().map(String::as_str).chain(["-j", "DROP"]).collect();
        let _ = run_cmd("iptables", &in_refs);
        let _ = run_cmd("iptables", &out_refs);
        Ok(())
    }

    pub fn remove_block(ip: Ipv4Addr) -> Result<(), String> {
        let (in_name, out_name) = rule_names(ip);
        if let Ok(list) = run_cmd("nft", &["-a", "list", "table", "inet", NFT_TABLE]) {
            if list.status.success() {
                let text = String::from_utf8_lossy(&list.stdout);
                let mut chain = "";
                for line in text.lines() {
                    let trimmed = line.trim();
                    if trimmed.starts_with("chain input") {
                        chain = "input";
                    } else if trimmed.starts_with("chain output") {
                        chain = "output";
                    }
                    if (trimmed.contains(&in_name) || trimmed.contains(&out_name)) && !chain.is_empty() {
                        if let Some(handle) = trimmed
                            .rsplit("# handle ")
                            .next()
                            .and_then(|s| s.split_whitespace().next())
                        {
                            let _ = run_cmd(
                                "nft",
                                &["delete", "rule", "inet", NFT_TABLE, chain, "handle", handle],
                            );
                        }
                    }
                }
                return Ok(());
            }
        }
        remove_iptables_rule(ip)
    }

    pub fn cleanup_all() -> Result<(), String> {
        let _ = run_cmd("nft", &["delete", "table", "inet", NFT_TABLE]);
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
        assert!(validate_blockable_ip(Ipv4Addr::new(192, 168, 1, 42), None).is_ok());
    }

    #[test]
    fn formats_firewall_rule_names_and_iptables_args() {
        let ip = Ipv4Addr::new(104, 16, 132, 229);
        assert_eq!(rule_name_in(ip), "NetworkPrism_Block_104_16_132_229_In");
        assert_eq!(rule_name_out(ip), "NetworkPrism_Block_104_16_132_229_Out");
        let (in_args, out_args) = iptables_add_args(ip);
        assert_eq!(in_args[1], "INPUT");
        assert_eq!(in_args[3], "104.16.132.229");
        assert_eq!(in_args[7], "NetworkPrism_Block_104_16_132_229_In");
        assert_eq!(out_args[1], "OUTPUT");
        assert_eq!(out_args[7], "NetworkPrism_Block_104_16_132_229_Out");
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
        assert_eq!(dto.host_id, "local");
        assert_eq!(dto.ip, "142.250.196.78");
        assert_eq!(dto.hostname.as_deref(), Some("nrt12s45-in-f14.1e100.net"));
        assert_eq!(dto.subnet_group, "142.250.0.0/16");
        assert_eq!(dto.primary_protocol, ProtocolKind::Https);
        assert_eq!(dto.blocked_at_ms, 1_700_000_000_000);
        assert!(dto.simulated);
        assert_eq!(dto.absorbed_packets, 42);
    }
}
