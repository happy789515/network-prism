use crate::capture::{CancelSignal, CaptureStartError, CaptureStartInfo, PacketSource};
use crate::firewall::{new_blocked_ip_map, BlockedIpMap};
use crate::models::{now_epoch_ms, PacketDirection, ProtocolKind, RawPacketMeta, SimulationPreset};
use parking_lot::RwLock;
use rand::rngs::StdRng;
use rand::{Rng, SeedableRng};
use std::collections::HashSet;
use std::net::Ipv4Addr;
use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::mpsc;

const LOCAL_IP: Ipv4Addr = Ipv4Addr::new(192, 168, 1, 42);

#[derive(Clone, Copy)]
pub struct MockProcess {
    pub pid: u32,
    pub name: &'static str,
}

const PROC_CHROME: MockProcess = MockProcess { pid: 14280, name: "chrome.exe" };
const PROC_DISCORD: MockProcess = MockProcess { pid: 8924, name: "discord.exe" };
const PROC_CODE: MockProcess = MockProcess { pid: 22104, name: "code.exe" };
const PROC_STEAM: MockProcess = MockProcess { pid: 19440, name: "steam.exe" };
const PROC_SVCHOST: MockProcess = MockProcess { pid: 1184, name: "svchost.exe" };

const MOCK_PROCESSES: &[MockProcess] = &[
    PROC_CHROME,
    PROC_DISCORD,
    PROC_CODE,
    PROC_STEAM,
    PROC_SVCHOST,
];

pub fn lookup_mock_process_name(pid: u32) -> Option<String> {
    MOCK_PROCESSES
        .iter()
        .find(|p| p.pid == pid)
        .map(|p| p.name.to_string())
}

#[derive(Clone, Copy)]
struct MockRemoteEndpoint {
    ip: Ipv4Addr,
    hostname: &'static str,
    protocol: ProtocolKind,
    port: u16,
}

const BROWSE_ENDPOINTS: &[MockRemoteEndpoint] = &[
    MockRemoteEndpoint { ip: Ipv4Addr::new(104, 16, 132, 229), hostname: "edge.cloudflare.net", protocol: ProtocolKind::Https, port: 443 },
    MockRemoteEndpoint { ip: Ipv4Addr::new(104, 16, 249, 249), hostname: "cdn.cloudflare.net", protocol: ProtocolKind::Https, port: 443 },
    MockRemoteEndpoint { ip: Ipv4Addr::new(142, 250, 196, 78), hostname: "nrt12s45-in-f14.1e100.net", protocol: ProtocolKind::Https, port: 443 },
    MockRemoteEndpoint { ip: Ipv4Addr::new(142, 250, 207, 14), hostname: "yt-edge.1e100.net", protocol: ProtocolKind::Udp, port: 443 },
    MockRemoteEndpoint { ip: Ipv4Addr::new(142, 250, 76, 110), hostname: "meet.1e100.net", protocol: ProtocolKind::Https, port: 443 },
    MockRemoteEndpoint { ip: Ipv4Addr::new(20, 205, 243, 166), hostname: "api.github.com", protocol: ProtocolKind::Https, port: 443 },
    MockRemoteEndpoint { ip: Ipv4Addr::new(20, 205, 112, 40), hostname: "vscode-sync.trafficmanager.net", protocol: ProtocolKind::Https, port: 443 },
    MockRemoteEndpoint { ip: Ipv4Addr::new(140, 82, 121, 4), hostname: "lb-140-82-121-4.github.com", protocol: ProtocolKind::Tcp, port: 22 },
    MockRemoteEndpoint { ip: Ipv4Addr::new(162, 159, 130, 234), hostname: "gateway.discord.gg", protocol: ProtocolKind::Https, port: 443 },
    MockRemoteEndpoint { ip: Ipv4Addr::new(162, 159, 135, 232), hostname: "voice-us-west.discord.gg", protocol: ProtocolKind::Udp, port: 50002 },
    MockRemoteEndpoint { ip: Ipv4Addr::new(52, 94, 236, 248), hostname: "s3.us-east-1.amazonaws.com", protocol: ProtocolKind::Https, port: 443 },
    MockRemoteEndpoint { ip: Ipv4Addr::new(52, 94, 198, 12), hostname: "telemetry.amazonaws.com", protocol: ProtocolKind::Tcp, port: 8443 },
    MockRemoteEndpoint { ip: Ipv4Addr::new(155, 133, 248, 39), hostname: "cm-sea.steampowered.com", protocol: ProtocolKind::Tcp, port: 27019 },
    MockRemoteEndpoint { ip: Ipv4Addr::new(155, 133, 252, 54), hostname: "cdn.steamcontent.com", protocol: ProtocolKind::Https, port: 443 },
    MockRemoteEndpoint { ip: Ipv4Addr::new(151, 101, 65, 140), hostname: "fastly-edge-01.fastly.net", protocol: ProtocolKind::Https, port: 443 },
    MockRemoteEndpoint { ip: Ipv4Addr::new(151, 101, 129, 69), hostname: "pypi.fastly.net", protocol: ProtocolKind::Https, port: 443 },
    MockRemoteEndpoint { ip: Ipv4Addr::new(1, 1, 1, 1), hostname: "one.one.one.one", protocol: ProtocolKind::Dns, port: 53 },
    MockRemoteEndpoint { ip: Ipv4Addr::new(8, 8, 8, 8), hostname: "dns.google", protocol: ProtocolKind::Dns, port: 53 },
];

const CDN_ENDPOINTS: &[MockRemoteEndpoint] = &[
    MockRemoteEndpoint { ip: Ipv4Addr::new(155, 133, 252, 54), hostname: "cdn.steamcontent.com", protocol: ProtocolKind::Https, port: 443 },
    MockRemoteEndpoint { ip: Ipv4Addr::new(23, 215, 104, 12), hostname: "deploy.akamaitechnologies.com", protocol: ProtocolKind::Https, port: 443 },
    MockRemoteEndpoint { ip: Ipv4Addr::new(104, 16, 249, 249), hostname: "cdn.cloudflare.net", protocol: ProtocolKind::Https, port: 443 },
];

const ANOMALY_EXFIL_IP: Ipv4Addr = Ipv4Addr::new(198, 18, 99, 201);

const RADAR_SCANNERS: &[MockRemoteEndpoint] = &[
    MockRemoteEndpoint { ip: Ipv4Addr::new(185, 220, 101, 47), hostname: "scanner-node-185.example.net", protocol: ProtocolKind::Icmp, port: 0 },
    MockRemoteEndpoint { ip: Ipv4Addr::new(45, 155, 205, 91), hostname: "probe-45-155.example.net", protocol: ProtocolKind::Tcp, port: 22 },
];

pub fn lookup_mock_hostname(ip: Ipv4Addr) -> Option<String> {
    for ep in BROWSE_ENDPOINTS
        .iter()
        .chain(CDN_ENDPOINTS.iter())
        .chain(RADAR_SCANNERS.iter())
    {
        if ep.ip == ip {
            return Some(ep.hostname.to_string());
        }
    }
    if ip == Ipv4Addr::new(10, 42, 0, 15) {
        return Some("prod-linux.internal".to_string());
    }
    if ip == Ipv4Addr::new(10, 42, 0, 22) {
        return Some("win-build-01.internal".to_string());
    }
    None
}

pub struct MockTrafficSource {
    preset: Arc<AtomicU8>,
    killed_pids: Arc<RwLock<HashSet<u32>>>,
    blocked_ips: BlockedIpMap,
    demo_cross_traffic: Arc<AtomicBool>,
}

impl MockTrafficSource {
    pub fn new(initial_preset: SimulationPreset) -> Self {
        Self::new_with_blocked_ips(initial_preset, new_blocked_ip_map())
    }

    pub fn new_with_blocked_ips(initial_preset: SimulationPreset, blocked_ips: BlockedIpMap) -> Self {
        Self {
            preset: Arc::new(AtomicU8::new(initial_preset.to_u8())),
            killed_pids: Arc::new(RwLock::new(HashSet::new())),
            blocked_ips,
            demo_cross_traffic: Arc::new(AtomicBool::new(false)),
        }
    }

    pub fn set_demo_cross_traffic(&self, enabled: bool) {
        self.demo_cross_traffic.store(enabled, Ordering::SeqCst);
    }

    pub fn is_demo_cross_traffic_enabled(&self) -> bool {
        self.demo_cross_traffic.load(Ordering::Relaxed)
    }

    pub fn kill_pid(&self, pid: u32) {
        self.killed_pids.write().insert(pid);
    }

    pub fn clear_killed_pids(&self) {
        self.killed_pids.write().clear();
    }

    pub fn is_killed(&self, pid: u32) -> bool {
        self.killed_pids.read().contains(&pid)
    }

    pub fn preset_handle(&self) -> Arc<AtomicU8> {
        Arc::clone(&self.preset)
    }

    pub fn set_preset(&self, preset: SimulationPreset) {
        self.preset.store(preset.to_u8(), Ordering::SeqCst);
    }

    pub fn current_preset(&self) -> SimulationPreset {
        SimulationPreset::from_u8(self.preset.load(Ordering::Relaxed))
    }

    pub fn generate_tick_packets(
        preset: SimulationPreset,
        tick_index: u64,
        rng: &mut impl Rng,
        timestamp_ms: u64,
        out: &mut Vec<RawPacketMeta>,
    ) {
        out.clear();
        match preset {
            SimulationPreset::IdleOrbit => {
                if tick_index % 4 == 0 {
                    let ep = if tick_index % 12 == 0 {
                        &BROWSE_ENDPOINTS[16]
                    } else {
                        &BROWSE_ENDPOINTS[8]
                    };
                    let proc = if ep.protocol == ProtocolKind::Dns {
                        PROC_SVCHOST
                    } else {
                        PROC_DISCORD
                    };
                    let dir = if rng.gen_bool(0.55) {
                        PacketDirection::Inbound
                    } else {
                        PacketDirection::Outbound
                    };
                    let bytes = rng.gen_range(52..=148);
                    out.push(make_meta(proc, ep.ip, ep.protocol, ep.port, dir, bytes, timestamp_ms, rng));
                }
            }
            SimulationPreset::DailyBrowsing => {
                let count = rng.gen_range(3..=7);
                for _ in 0..count {
                    let ep = &BROWSE_ENDPOINTS[rng.gen_range(0..BROWSE_ENDPOINTS.len())];
                    let proc = match ep.ip.octets()[0] {
                        20 | 140 => PROC_CODE,
                        162 => PROC_DISCORD,
                        155 => PROC_STEAM,
                        1 | 8 => PROC_SVCHOST,
                        _ => PROC_CHROME,
                    };
                    let dir = if ep.protocol == ProtocolKind::Dns {
                        if rng.gen_bool(0.5) {
                            PacketDirection::Outbound
                        } else {
                            PacketDirection::Inbound
                        }
                    } else if rng.gen_bool(0.62) {
                        PacketDirection::Inbound
                    } else {
                        PacketDirection::Outbound
                    };
                    let bytes = match (ep.protocol, dir) {
                        (ProtocolKind::Dns, _) => rng.gen_range(64..=192),
                        (_, PacketDirection::Inbound) => rng.gen_range(240..=1460),
                        (_, PacketDirection::Outbound) => rng.gen_range(64..=520),
                    };
                    out.push(make_meta(proc, ep.ip, ep.protocol, ep.port, dir, bytes, timestamp_ms, rng));
                }
            }
            SimulationPreset::WarpDownload => {
                let count = rng.gen_range(32..=48);
                for i in 0..count {
                    let ep = &CDN_ENDPOINTS[i % CDN_ENDPOINTS.len()];
                    let proc = if i % 4 == 0 { PROC_CHROME } else { PROC_STEAM };
                    let is_ack = i % 6 == 0;
                    let (dir, bytes) = if is_ack {
                        (PacketDirection::Outbound, rng.gen_range(40..=64))
                    } else {
                        (PacketDirection::Inbound, rng.gen_range(1400..=1500))
                    };
                    out.push(make_meta(proc, ep.ip, ep.protocol, ep.port, dir, bytes, timestamp_ms, rng));
                }
            }
            SimulationPreset::RadarSweep => {
                let sweep_count = if tick_index % 3 == 0 { 8 } else { 3 };
                let procs = [PROC_SVCHOST, PROC_CHROME, PROC_CODE, PROC_DISCORD, PROC_STEAM];
                for i in 0..sweep_count {
                    let scanner = &RADAR_SCANNERS[i % RADAR_SCANNERS.len()];
                    let proc = procs[(tick_index as usize + i) % procs.len()];
                    let proto = match (tick_index as usize + i) % 3 {
                        0 => ProtocolKind::Icmp,
                        1 => ProtocolKind::Tcp,
                        _ => ProtocolKind::Udp,
                    };
                    let remote_port = match proto {
                        ProtocolKind::Icmp => 0,
                        _ => 1024 + (((tick_index as u16).wrapping_mul(17) + (i as u16) * 131) % 30000),
                    };
                    out.push(make_meta(
                        proc,
                        scanner.ip,
                        proto,
                        remote_port,
                        PacketDirection::Inbound,
                        rng.gen_range(48..=96),
                        timestamp_ms,
                        rng,
                    ));
                }
                if tick_index % 2 == 0 {
                    out.push(make_meta(
                        PROC_SVCHOST,
                        RADAR_SCANNERS[0].ip,
                        ProtocolKind::Tcp,
                        443,
                        PacketDirection::Outbound,
                        54,
                        timestamp_ms,
                        rng,
                    ));
                }
            }
            SimulationPreset::SupernovaStress => {
                const CLUSTERS: &[(u8, u8)] = &[
                    (104, 16),
                    (142, 250),
                    (20, 205),
                    (52, 94),
                    (155, 133),
                    (151, 101),
                    (172, 64),
                    (13, 107),
                    (34, 117),
                    (99, 84),
                    (198, 41),
                    (162, 159),
                ];
                let procs = [PROC_CHROME, PROC_STEAM, PROC_CODE, PROC_DISCORD, PROC_SVCHOST];
                let protos = [
                    ProtocolKind::Https,
                    ProtocolKind::Tcp,
                    ProtocolKind::Udp,
                    ProtocolKind::Dns,
                    ProtocolKind::Icmp,
                ];
                for i in 0..280usize {
                    let star_idx = ((tick_index as usize).wrapping_mul(37) + i) % 240;
                    let (a, b) = CLUSTERS[star_idx % CLUSTERS.len()];
                    let c = ((star_idx / CLUSTERS.len()) % 20 + 1) as u8;
                    let d = ((star_idx * 13) % 240 + 10) as u8;
                    let remote_ip = Ipv4Addr::new(a, b, c, d);
                    let proc = procs[star_idx % procs.len()];
                    let proto = protos[i % protos.len()];
                    let dir = if i % 3 == 0 {
                        PacketDirection::Outbound
                    } else {
                        PacketDirection::Inbound
                    };
                    let remote_port = match proto {
                        ProtocolKind::Https => 443,
                        ProtocolKind::Dns => 53,
                        ProtocolKind::Icmp => 0,
                        ProtocolKind::Tcp => 8080,
                        ProtocolKind::Udp => 3478,
                    };
                    let bytes = match proto {
                        ProtocolKind::Dns | ProtocolKind::Icmp => rng.gen_range(56..=140),
                        _ => rng.gen_range(128..=1480),
                    };
                    out.push(make_meta(proc, remote_ip, proto, remote_port, dir, bytes, timestamp_ms, rng));
                }
            }
            SimulationPreset::AnomalyBurst => {
                // Header-only synthetic anomaly pattern (Rule 3: no payload bytes):
                // 1) High BPS/PPS traffic spike to CDN endpoints
                for i in 0..90usize {
                    let ep = &CDN_ENDPOINTS[i % CDN_ENDPOINTS.len()];
                    let proc = if i % 3 == 0 { PROC_CHROME } else { PROC_STEAM };
                    let bytes = rng.gen_range(1380..=1500);
                    out.push(make_meta(
                        proc,
                        ep.ip,
                        ep.protocol,
                        ep.port,
                        PacketDirection::Inbound,
                        bytes,
                        timestamp_ms,
                        rng,
                    ));
                }

                // 2) Multi-IP / multi-port scan burst (ICMP + TCP probes across 24 distinct endpoints)
                for i in 0..24u8 {
                    let scan_ip = Ipv4Addr::new(198, 18, 20 + (i / 12), 10 + (i % 12) * 7);
                    let proto = if i % 3 == 0 {
                        ProtocolKind::Icmp
                    } else {
                        ProtocolKind::Tcp
                    };
                    let port = if proto == ProtocolKind::Icmp {
                        0
                    } else {
                        20 + u16::from(i) * 137
                    };
                    out.push(make_meta(
                        PROC_SVCHOST,
                        scan_ip,
                        proto,
                        port,
                        PacketDirection::Outbound,
                        rng.gen_range(48..=96),
                        timestamp_ms,
                        rng,
                    ));
                }

                // 3) Large outbound volume spike to newly appearing remote IP 198.18.99.201
                for i in 0..20usize {
                    let port = if i % 2 == 0 { 443 } else { 8443 };
                    out.push(make_meta(
                        PROC_CODE,
                        ANOMALY_EXFIL_IP,
                        ProtocolKind::Https,
                        port,
                        PacketDirection::Outbound,
                        rng.gen_range(1400..=1480),
                        timestamp_ms,
                        rng,
                    ));
                }
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn make_meta(
    proc: MockProcess,
    remote_ip: Ipv4Addr,
    protocol: ProtocolKind,
    remote_port: u16,
    direction: PacketDirection,
    bytes: u32,
    timestamp_ms: u64,
    rng: &mut impl Rng,
) -> RawPacketMeta {
    let local_port = if protocol == ProtocolKind::Icmp {
        0
    } else {
        49152 + (proc.pid as u16 % 1000) + rng.gen_range(0..16)
    };
    let (src_ip, dst_ip, src_port, dst_port) = match direction {
        PacketDirection::Outbound => (LOCAL_IP, remote_ip, local_port, remote_port),
        PacketDirection::Inbound => (remote_ip, LOCAL_IP, remote_port, local_port),
    };
    RawPacketMeta {
        timestamp_ms,
        protocol,
        src_ip,
        dst_ip,
        src_port,
        dst_port,
        bytes,
        direction,
        pid_hint: Some(proc.pid),
        process_name_hint: Some(proc.name.to_string()),
    }
}

fn pick_mock_process_for_ip(
    ip: Ipv4Addr,
    killed: &HashSet<u32>,
    rng: &mut impl Rng,
) -> Option<MockProcess> {
    let preferred = match ip.octets()[0] {
        20 | 140 => PROC_CODE,
        162 => PROC_DISCORD,
        155 => PROC_STEAM,
        1 | 8 => PROC_SVCHOST,
        _ => PROC_CHROME,
    };
    if !killed.contains(&preferred.pid) {
        return Some(preferred);
    }
    let alive: Vec<MockProcess> = MOCK_PROCESSES
        .iter()
        .copied()
        .filter(|p| !killed.contains(&p.pid))
        .collect();
    if alive.is_empty() {
        None
    } else {
        Some(alive[rng.gen_range(0..alive.len())])
    }
}

fn remote_port_for_protocol(proto: ProtocolKind) -> u16 {
    match proto {
        ProtocolKind::Https => 443,
        ProtocolKind::Dns => 53,
        ProtocolKind::Icmp => 0,
        ProtocolKind::Tcp => 443,
        ProtocolKind::Udp => 50002,
    }
}

impl PacketSource for MockTrafficSource {
    fn name(&self) -> &'static str {
        "mock-traffic-simulator"
    }

    fn start(
        &self,
        tx: mpsc::Sender<RawPacketMeta>,
        cancel: CancelSignal,
    ) -> Result<CaptureStartInfo, CaptureStartError> {
        let preset_atomic = Arc::clone(&self.preset);
        let killed_pids = Arc::clone(&self.killed_pids);
        let blocked_ips = Arc::clone(&self.blocked_ips);
        let demo_cross = Arc::clone(&self.demo_cross_traffic);
        let mut cancel_rx = cancel.subscribe();

        tokio::spawn(async move {
            let mut rng = StdRng::from_entropy();
            let mut interval = tokio::time::interval(Duration::from_millis(25));
            let mut tick_index: u64 = 0;
            let mut batch = Vec::with_capacity(300);

            loop {
                tokio::select! {
                    _ = cancel_rx.changed() => {
                        if *cancel_rx.borrow() {
                            break;
                        }
                    }
                    _ = interval.tick() => {
                        if cancel.is_cancelled() {
                            break;
                        }
                        let preset = SimulationPreset::from_u8(preset_atomic.load(Ordering::Relaxed));
                        let ts = now_epoch_ms();
                        Self::generate_tick_packets(preset, tick_index, &mut rng, ts, &mut batch);
                        if demo_cross.load(Ordering::Relaxed) && tick_index % 2 == 0 {
                            let dir_linux = if rng.gen_bool(0.5) {
                                PacketDirection::Outbound
                            } else {
                                PacketDirection::Inbound
                            };
                            batch.push(make_meta(
                                PROC_CODE,
                                Ipv4Addr::new(10, 42, 0, 15),
                                ProtocolKind::Https,
                                443,
                                dir_linux,
                                rng.gen_range(180..=920),
                                ts,
                                &mut rng,
                            ));
                            if tick_index % 4 == 0 {
                                batch.push(make_meta(
                                    PROC_CHROME,
                                    Ipv4Addr::new(10, 42, 0, 22),
                                    ProtocolKind::Tcp,
                                    8080,
                                    PacketDirection::Outbound,
                                    rng.gen_range(120..=480),
                                    ts,
                                    &mut rng,
                                ));
                            }
                        }
                        tick_index = tick_index.wrapping_add(1);

                        let blocked_snapshot: Vec<(Ipv4Addr, ProtocolKind)> = {
                            let guard = blocked_ips.read();
                            if guard.is_empty() {
                                Vec::new()
                            } else {
                                guard
                                    .values()
                                    .map(|e| (e.ip, e.primary_protocol))
                                    .collect()
                            }
                        };

                        {
                            let killed = killed_pids.read();
                            for pkt in batch.drain(..) {
                                if let Some(pid) = pkt.pid_hint {
                                    if killed.contains(&pid) {
                                        continue;
                                    }
                                }
                                if !blocked_snapshot.is_empty() {
                                    let remote = pkt.remote_ip();
                                    if blocked_snapshot.iter().any(|(ip, _)| *ip == remote) {
                                        continue;
                                    }
                                }
                                if tx.try_send(pkt).is_err() {
                                    break;
                                }
                            }

                            for (blocked_ip, proto) in blocked_snapshot {
                                if rng.gen_bool(0.20) {
                                    if let Some(proc) = pick_mock_process_for_ip(blocked_ip, &killed, &mut rng) {
                                        let bytes = rng.gen_range(54..=128);
                                        let pkt = make_meta(
                                            proc,
                                            blocked_ip,
                                            proto,
                                            remote_port_for_protocol(proto),
                                            PacketDirection::Outbound,
                                            bytes,
                                            ts,
                                            &mut rng,
                                        );
                                        if tx.try_send(pkt).is_err() {
                                            break;
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        });

        Ok(CaptureStartInfo {
            bound_interface_ip: Some(LOCAL_IP.to_string()),
            detail: Some("MockTrafficSource active (25ms tick generator)".to_string()),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    #[test]
    fn all_five_presets_produce_expected_traffic_profiles() {
        let mut rng = StdRng::seed_from_u64(42);
        let mut buf = Vec::new();

        MockTrafficSource::generate_tick_packets(SimulationPreset::IdleOrbit, 0, &mut rng, 1000, &mut buf);
        assert!(!buf.is_empty());
        assert!(buf.iter().all(|p| p.bytes <= 200));

        MockTrafficSource::generate_tick_packets(SimulationPreset::DailyBrowsing, 1, &mut rng, 1000, &mut buf);
        assert!((3..=7).contains(&buf.len()));

        MockTrafficSource::generate_tick_packets(SimulationPreset::WarpDownload, 2, &mut rng, 1000, &mut buf);
        assert!(buf.len() >= 32);
        assert!(buf.iter().any(|p| p.direction == PacketDirection::Inbound && p.bytes >= 1400));
        assert!(buf.iter().any(|p| p.direction == PacketDirection::Outbound && p.bytes <= 64));

        MockTrafficSource::generate_tick_packets(SimulationPreset::RadarSweep, 3, &mut rng, 1000, &mut buf);
        assert!(buf.len() >= 8);

        let mut unique_ips = HashSet::new();
        for tick in 0..5 {
            MockTrafficSource::generate_tick_packets(SimulationPreset::SupernovaStress, tick, &mut rng, 1000 + tick * 25, &mut buf);
            assert_eq!(buf.len(), 280);
            for p in &buf {
                unique_ips.insert(p.remote_ip());
            }
        }
        assert!(unique_ips.len() >= 200, "expected >= 200 unique stars, got {}", unique_ips.len());

        MockTrafficSource::generate_tick_packets(SimulationPreset::AnomalyBurst, 6, &mut rng, 1500, &mut buf);
        assert!(buf.len() >= 130, "expected high PPS burst, got {}", buf.len());
        let exfil_out_bytes: u32 = buf
            .iter()
            .filter(|p| p.remote_ip() == Ipv4Addr::new(198, 18, 99, 201) && p.direction == PacketDirection::Outbound)
            .map(|p| p.bytes)
            .sum();
        assert!(
            exfil_out_bytes >= 25_000,
            "expected large outbound transfer to 198.18.99.201, got {exfil_out_bytes}"
        );
        let scan_ips: HashSet<Ipv4Addr> = buf
            .iter()
            .filter(|p| p.remote_ip().octets()[0] == 198 && p.remote_ip().octets()[1] == 18 && p.remote_ip() != Ipv4Addr::new(198, 18, 99, 201))
            .map(|p| p.remote_ip())
            .collect();
        assert!(scan_ips.len() >= 20, "expected multi-IP scan burst, got {}", scan_ips.len());
        assert!(buf.iter().any(|p| p.protocol == ProtocolKind::Icmp));
    }

    #[test]
    fn mock_kill_pid_and_clear_killed_pids() {
        let src = MockTrafficSource::new(SimulationPreset::DailyBrowsing);
        assert_eq!(lookup_mock_process_name(14280).as_deref(), Some("chrome.exe"));
        assert_eq!(lookup_mock_process_name(999999), None);

        assert!(!src.is_killed(14280));
        src.kill_pid(14280);
        src.kill_pid(8924);
        assert!(src.is_killed(14280));
        assert!(src.is_killed(8924));
        assert!(!src.is_killed(22104));

        src.clear_killed_pids();
        assert!(!src.is_killed(14280));
        assert!(!src.is_killed(8924));
    }

    #[tokio::test]
    async fn mock_start_skips_killed_pids() {
        let src = MockTrafficSource::new(SimulationPreset::DailyBrowsing);
        src.kill_pid(PROC_CHROME.pid);
        src.kill_pid(PROC_DISCORD.pid);

        let (tx, mut rx) = mpsc::channel(512);
        let cancel = CancelSignal::new();
        src.start(tx, cancel.clone()).unwrap();

        let mut received = Vec::new();
        let deadline = tokio::time::Instant::now() + Duration::from_millis(120);
        while tokio::time::Instant::now() < deadline && received.len() < 20 {
            if let Ok(Some(pkt)) = tokio::time::timeout(Duration::from_millis(40), rx.recv()).await {
                received.push(pkt);
            }
        }
        cancel.cancel();

        assert!(!received.is_empty());
        assert!(received.iter().all(|p| p.pid_hint != Some(PROC_CHROME.pid)));
        assert!(received.iter().all(|p| p.pid_hint != Some(PROC_DISCORD.pid)));
    }

    #[tokio::test]
    async fn mock_start_emits_only_occasional_outbound_attempts_to_blocked_ip() {
        use crate::firewall::BlockedIpEntry;

        let blocked_ip = Ipv4Addr::new(104, 16, 132, 229);
        let blocked_map = new_blocked_ip_map();
        blocked_map.write().insert(
            blocked_ip,
            BlockedIpEntry::new(
                blocked_ip,
                Some("edge.cloudflare.net".to_string()),
                ProtocolKind::Https,
                1000,
                true,
            ),
        );

        let src = MockTrafficSource::new_with_blocked_ips(
            SimulationPreset::DailyBrowsing,
            Arc::clone(&blocked_map),
        );
        let (tx, mut rx) = mpsc::channel(1024);
        let cancel = CancelSignal::new();
        src.start(tx, cancel.clone()).unwrap();

        let mut blocked_packets = Vec::new();
        let deadline = tokio::time::Instant::now() + Duration::from_millis(450);
        while tokio::time::Instant::now() < deadline {
            if let Ok(Some(pkt)) = tokio::time::timeout(Duration::from_millis(30), rx.recv()).await {
                if pkt.remote_ip() == blocked_ip {
                    blocked_packets.push(pkt);
                }
            }
        }
        cancel.cancel();

        assert!(
            blocked_packets
                .iter()
                .all(|p| p.direction == PacketDirection::Outbound),
            "blocked IP should never produce inbound packets"
        );
        assert!(
            !blocked_packets.is_empty(),
            "expected occasional outbound attempt packets toward blocked IP"
        );
    }
}
