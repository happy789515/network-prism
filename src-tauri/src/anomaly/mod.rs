use crate::models::{
    AnomalyAlertDto, AnomalyKind, AnomalySeverity, PacketDirection, PacketTickBatch, ProtocolKind,
};
use std::collections::{HashMap, HashSet, VecDeque};

pub const MAX_ANOMALY_HISTORY: usize = 100;
pub const ANOMALY_COOLDOWN_MS: u64 = 30_000;

const EMA_ALPHA: f64 = 0.05;
const EMA_WARMUP_SAMPLES: u64 = 20;
const TRAFFIC_SPIKE_ABS_BPS: u64 = 4_000_000;
const TRAFFIC_SPIKE_ABS_PPS: u64 = 3_500;
const TRAFFIC_SPIKE_CRITICAL_BPS: u64 = 8_000_000;
const TRAFFIC_SPIKE_CRITICAL_PPS: u64 = 5_000;
const TRAFFIC_SPIKE_MIN_EMA_BPS: f64 = 10_000.0;
const TRAFFIC_SPIKE_MIN_RELATIVE_BPS: u64 = 250_000;
const TRAFFIC_SPIKE_MIN_EMA_PPS: f64 = 20.0;
const TRAFFIC_SPIKE_MIN_RELATIVE_PPS: u64 = 400;
const TRAFFIC_SPIKE_MULTIPLIER: f64 = 4.0;

const SCAN_WINDOW_MS: u64 = 3_000;
const SCAN_DISTINCT_IP_THRESHOLD: usize = 18;
const SCAN_PROBE_COUNT_THRESHOLD: usize = 25;
const SCAN_CRITICAL_IP_THRESHOLD: usize = 30;
const SCAN_MAX_BYTES_PER_PACKET: u32 = 128;

const NEW_HOST_WINDOW_MS: u64 = 15_000;
const NEW_HOST_OUTBOUND_TICK_BYTES: u64 = 20_000;
const NEW_HOST_OUTBOUND_TOTAL_BYTES: u64 = 100_000;
const NEW_HOST_CRITICAL_BYTES: u64 = 250_000;
const MAX_SEEN_IPS_PER_HOST: usize = 4096;

#[derive(Debug, Clone)]
struct ProbeEvent {
    timestamp_ms: u64,
    remote_ip: String,
    protocol: ProtocolKind,
    pid: u32,
    process_name: String,
    weight: u32,
}

#[derive(Debug, Clone)]
struct SeenIpRecord {
    first_seen_ms: u64,
    outbound_bytes_in_window: u64,
    established: bool,
}

#[derive(Debug, Default)]
struct HostAnomalyState {
    ema_bps: f64,
    ema_pps: f64,
    sample_count: u64,
    probe_events: VecDeque<ProbeEvent>,
    seen_ips: HashMap<String, SeenIpRecord>,
}

/// Header-only anomaly detector operating strictly on `PacketTickBatch` L3/L4 summaries and flows
/// (Rule 3: never inspects application payload bytes).
pub struct AnomalyDetector {
    hosts: HashMap<String, HostAnomalyState>,
    cooldowns: HashMap<(String, AnomalyKind, String), u64>,
    muted_targets: HashSet<String>,
    alerts: VecDeque<AnomalyAlertDto>,
    next_seq: u64,
}

impl Default for AnomalyDetector {
    fn default() -> Self {
        Self::new()
    }
}

impl AnomalyDetector {
    pub fn new() -> Self {
        Self {
            hosts: HashMap::new(),
            cooldowns: HashMap::new(),
            muted_targets: HashSet::new(),
            alerts: VecDeque::with_capacity(MAX_ANOMALY_HISTORY),
            next_seq: 1,
        }
    }

    pub fn inspect_batch(
        &mut self,
        host_label: &str,
        batch: &PacketTickBatch,
    ) -> Vec<AnomalyAlertDto> {
        let now_ms = batch.summary.timestamp_ms;
        let host_id = batch.host_id.clone();

        let mut candidates: Vec<(String, AnomalyAlertDto)> = Vec::new();
        let mut next_seq = self.next_seq;

        {
            let state = self.hosts.entry(host_id.clone()).or_default();

            // 1. TrafficSpike (BPS / PPS threshold or >= 4x EMA spike)
            let total_bps = batch
                .summary
                .bytes_in_per_sec
                .saturating_add(batch.summary.bytes_out_per_sec);
            let pps = batch.summary.packets_per_sec;

            let rel_bps_spike = state.sample_count >= EMA_WARMUP_SAMPLES
                && state.ema_bps >= TRAFFIC_SPIKE_MIN_EMA_BPS
                && total_bps >= TRAFFIC_SPIKE_MIN_RELATIVE_BPS
                && (total_bps as f64) >= state.ema_bps * TRAFFIC_SPIKE_MULTIPLIER;
            let rel_pps_spike = state.sample_count >= EMA_WARMUP_SAMPLES
                && state.ema_pps >= TRAFFIC_SPIKE_MIN_EMA_PPS
                && pps >= TRAFFIC_SPIKE_MIN_RELATIVE_PPS
                && (pps as f64) >= state.ema_pps * TRAFFIC_SPIKE_MULTIPLIER;
            let abs_spike = total_bps >= TRAFFIC_SPIKE_ABS_BPS || pps >= TRAFFIC_SPIKE_ABS_PPS;

            if abs_spike || rel_bps_spike || rel_pps_spike {
                let top_star = batch.remote_stars.iter().max_by_key(|s| s.bytes_per_sec);
                let top_proc = batch
                    .processes
                    .iter()
                    .max_by_key(|p| p.bytes_in_per_sec.saturating_add(p.bytes_out_per_sec));
                let critical = total_bps >= TRAFFIC_SPIKE_CRITICAL_BPS
                    || pps >= TRAFFIC_SPIKE_CRITICAL_PPS
                    || (state.sample_count >= EMA_WARMUP_SAMPLES
                        && state.ema_bps >= TRAFFIC_SPIKE_MIN_EMA_BPS
                        && (total_bps as f64) >= state.ema_bps * 8.0);
                let severity = if critical {
                    AnomalySeverity::Critical
                } else {
                    AnomalySeverity::Warning
                };

                let reason = if rel_bps_spike && state.ema_bps > 0.0 {
                    format!(
                        "트래픽이 기준 EMA 대비 {:.1}x 급증 ({} B/s, {} pkt/s)",
                        (total_bps as f64) / state.ema_bps,
                        total_bps,
                        pps
                    )
                } else {
                    format!("고대역폭 트래픽 급증 감지 ({} B/s, {} pkt/s)", total_bps, pps)
                };

                let alert = Self::build_alert(
                    &mut next_seq,
                    now_ms,
                    &host_id,
                    host_label,
                    AnomalyKind::TrafficSpike,
                    severity,
                    "트래픽 급증 (Traffic Spike)".to_string(),
                    reason,
                    top_star.map(|s| s.ip.clone()),
                    top_star.and_then(|s| s.hostname.clone()),
                    top_proc.map(|p| p.pid),
                    top_proc.map(|p| p.name.clone()),
                    total_bps.max(pps),
                );
                candidates.push(("traffic-spike".to_string(), alert));
            }

            // Update EMA baseline after spike evaluation so sudden bursts are not masked immediately.
            if state.sample_count == 0 {
                state.ema_bps = total_bps as f64;
                state.ema_pps = pps as f64;
            } else {
                let alpha = if abs_spike { EMA_ALPHA * 0.2 } else { EMA_ALPHA };
                state.ema_bps = state.ema_bps * (1.0 - alpha) + (total_bps as f64) * alpha;
                state.ema_pps = state.ema_pps * (1.0 - alpha) + (pps as f64) * alpha;
            }
            state.sample_count = state.sample_count.saturating_add(1);

            // 2. PortScanBurst (rapid burst of distinct remote endpoints / ICMP+TCP probes)
            while let Some(front) = state.probe_events.front() {
                if now_ms.saturating_sub(front.timestamp_ms) > SCAN_WINDOW_MS {
                    state.probe_events.pop_front();
                } else {
                    break;
                }
            }

            for photon in &batch.photons {
                if photon.absorbed {
                    continue;
                }
                let avg_bytes = photon.bytes / photon.weight.max(1);
                let is_probe_proto = matches!(
                    photon.protocol,
                    ProtocolKind::Icmp | ProtocolKind::Tcp | ProtocolKind::Udp
                );
                if is_probe_proto && avg_bytes <= SCAN_MAX_BYTES_PER_PACKET {
                    state.probe_events.push_back(ProbeEvent {
                        timestamp_ms: now_ms,
                        remote_ip: photon.remote_ip.clone(),
                        protocol: photon.protocol,
                        pid: photon.pid,
                        process_name: photon.process_name.clone(),
                        weight: photon.weight.max(1),
                    });
                }
            }

            if !state.probe_events.is_empty() {
                let mut distinct_ips: HashSet<&str> = HashSet::new();
                let mut total_probes: u64 = 0;
                let mut has_icmp = false;
                let mut has_l4_probe = false;
                let mut proc_counts: HashMap<(u32, &str), u64> = HashMap::new();
                let mut last_ip: Option<&str> = None;

                for ev in &state.probe_events {
                    distinct_ips.insert(ev.remote_ip.as_str());
                    total_probes = total_probes.saturating_add(u64::from(ev.weight));
                    match ev.protocol {
                        ProtocolKind::Icmp => has_icmp = true,
                        ProtocolKind::Tcp | ProtocolKind::Udp => has_l4_probe = true,
                        _ => {}
                    }
                    *proc_counts
                        .entry((ev.pid, ev.process_name.as_str()))
                        .or_insert(0) += u64::from(ev.weight);
                    last_ip = Some(ev.remote_ip.as_str());
                }

                let multi_ip_burst = distinct_ips.len() >= SCAN_DISTINCT_IP_THRESHOLD;
                let mixed_probe_burst =
                    has_icmp && has_l4_probe && total_probes >= SCAN_PROBE_COUNT_THRESHOLD as u64;

                if multi_ip_burst || mixed_probe_burst {
                    let top_scanner = proc_counts
                        .into_iter()
                        .max_by_key(|(_, count)| *count)
                        .map(|((pid, name), _)| (pid, name.to_string()));
                    let rep_ip = last_ip.map(str::to_string);
                    let rep_hostname = rep_ip.as_ref().and_then(|ip| {
                        batch
                            .remote_stars
                            .iter()
                            .find(|s| &s.ip == ip)
                            .and_then(|s| s.hostname.clone())
                    });
                    let severity = if distinct_ips.len() >= SCAN_CRITICAL_IP_THRESHOLD
                        || total_probes >= (SCAN_PROBE_COUNT_THRESHOLD as u64) * 3
                    {
                        AnomalySeverity::Critical
                    } else {
                        AnomalySeverity::Warning
                    };
                    let metric_val = (distinct_ips.len() as u64).max(total_probes);
                    let reason = format!(
                        "단시간 내 다수 대상 스캔/프로브 버스트 감지 (고유 대상 {}개, 프로브 {}건)",
                        distinct_ips.len(),
                        total_probes
                    );
                    let alert = Self::build_alert(
                        &mut next_seq,
                        now_ms,
                        &host_id,
                        host_label,
                        AnomalyKind::PortScanBurst,
                        severity,
                        "포트 스캔 / 프로브 버스트".to_string(),
                        reason,
                        rep_ip,
                        rep_hostname,
                        top_scanner.as_ref().map(|(pid, _)| *pid),
                        top_scanner.map(|(_, name)| name),
                        metric_val,
                    );
                    candidates.push(("port-scan-burst".to_string(), alert));
                }
            }

            // 3. NewHostOutbound (large outbound volume to newly seen remote IP)
            let mut tick_outbound: HashMap<String, (u64, u32, String)> = HashMap::new();
            for photon in &batch.photons {
                if photon.absorbed || photon.direction != PacketDirection::Outbound {
                    continue;
                }
                let entry = tick_outbound
                    .entry(photon.remote_ip.clone())
                    .or_insert_with(|| (0, photon.pid, photon.process_name.clone()));
                entry.0 = entry.0.saturating_add(u64::from(photon.bytes));
                entry.1 = photon.pid;
                entry.2 = photon.process_name.clone();
            }

            if state.seen_ips.len() >= MAX_SEEN_IPS_PER_HOST {
                state.seen_ips.retain(|_, rec| {
                    !rec.established && now_ms.saturating_sub(rec.first_seen_ms) <= NEW_HOST_WINDOW_MS
                });
            }

            for (remote_ip, (tick_bytes, pid, proc_name)) in tick_outbound {
                let rec = state
                    .seen_ips
                    .entry(remote_ip.clone())
                    .or_insert_with(|| SeenIpRecord {
                        first_seen_ms: now_ms,
                        outbound_bytes_in_window: 0,
                        established: false,
                    });

                let age_ms = now_ms.saturating_sub(rec.first_seen_ms);
                if age_ms > NEW_HOST_WINDOW_MS {
                    rec.established = true;
                    continue;
                }

                rec.outbound_bytes_in_window =
                    rec.outbound_bytes_in_window.saturating_add(tick_bytes);

                let is_large_new_outbound = !rec.established
                    && (tick_bytes >= NEW_HOST_OUTBOUND_TICK_BYTES
                        || rec.outbound_bytes_in_window >= NEW_HOST_OUTBOUND_TOTAL_BYTES);

                if is_large_new_outbound {
                    let hostname = batch
                        .remote_stars
                        .iter()
                        .find(|s| s.ip == remote_ip)
                        .and_then(|s| s.hostname.clone());
                    let metric_val = rec.outbound_bytes_in_window.max(tick_bytes);
                    let severity = if metric_val >= NEW_HOST_CRITICAL_BYTES {
                        AnomalySeverity::Critical
                    } else {
                        AnomalySeverity::Warning
                    };
                    let reason = format!(
                        "신규 원격지 {remote_ip} 방향으로 대량 아웃바운드 송신 감지 ({metric_val} B)"
                    );
                    let alert = Self::build_alert(
                        &mut next_seq,
                        now_ms,
                        &host_id,
                        host_label,
                        AnomalyKind::NewHostOutbound,
                        severity,
                        "신규 원격지 대량 송신".to_string(),
                        reason,
                        Some(remote_ip.clone()),
                        hostname,
                        Some(pid),
                        Some(proc_name),
                        metric_val,
                    );
                    candidates.push((remote_ip, alert));
                }
            }
        }
        self.next_seq = next_seq;

        let mut emitted = Vec::new();
        for (cooldown_target, alert) in candidates {
            if self.is_target_muted(
                &alert.host_id,
                alert.kind,
                alert.remote_ip.as_deref(),
                alert.process_name.as_deref(),
            ) {
                continue;
            }

            let key = (alert.host_id.clone(), alert.kind, cooldown_target);
            if let Some(&last_ms) = self.cooldowns.get(&key) {
                if now_ms.saturating_sub(last_ms) < ANOMALY_COOLDOWN_MS {
                    continue;
                }
            }

            self.cooldowns.insert(key, now_ms);
            if self.alerts.len() >= MAX_ANOMALY_HISTORY {
                self.alerts.pop_back();
            }
            self.alerts.push_front(alert.clone());
            emitted.push(alert);
        }

        emitted
    }

    #[allow(clippy::too_many_arguments)]
    fn build_alert(
        next_seq: &mut u64,
        timestamp_ms: u64,
        host_id: &str,
        host_label: &str,
        kind: AnomalyKind,
        severity: AnomalySeverity,
        title: String,
        reason: String,
        remote_ip: Option<String>,
        hostname: Option<String>,
        pid: Option<u32>,
        process_name: Option<String>,
        metric_value: u64,
    ) -> AnomalyAlertDto {
        let seq = *next_seq;
        *next_seq = next_seq.wrapping_add(1);
        let kind_tag = match kind {
            AnomalyKind::TrafficSpike => "spike",
            AnomalyKind::PortScanBurst => "scan",
            AnomalyKind::NewHostOutbound => "outbound",
        };
        AnomalyAlertDto {
            id: format!("anom-{kind_tag}-{timestamp_ms}-{seq}"),
            timestamp_ms,
            host_id: host_id.to_string(),
            host_label: host_label.to_string(),
            kind,
            severity,
            title,
            reason,
            remote_ip,
            hostname,
            pid,
            process_name,
            metric_value,
            acknowledged: false,
        }
    }

    pub fn is_target_muted(
        &self,
        host_id: &str,
        kind: AnomalyKind,
        remote_ip: Option<&str>,
        process_name: Option<&str>,
    ) -> bool {
        if self.muted_targets.is_empty() {
            return false;
        }
        if self.muted_targets.contains(host_id) {
            return true;
        }
        let kind_str = match kind {
            AnomalyKind::TrafficSpike => "traffic-spike",
            AnomalyKind::PortScanBurst => "port-scan-burst",
            AnomalyKind::NewHostOutbound => "new-host-outbound",
        };
        if self.muted_targets.contains(kind_str) {
            return true;
        }
        if let Some(ip) = remote_ip {
            if self.muted_targets.contains(ip) {
                return true;
            }
        }
        if let Some(proc_name) = process_name {
            if self.muted_targets.contains(proc_name) {
                return true;
            }
        }
        false
    }

    pub fn list_alerts(&self) -> Vec<AnomalyAlertDto> {
        self.alerts.iter().cloned().collect()
    }

    pub fn unread_count(&self) -> u32 {
        self.alerts.iter().filter(|a| !a.acknowledged).count() as u32
    }

    pub fn latest_unacked_title(&self) -> Option<String> {
        self.alerts
            .iter()
            .find(|a| !a.acknowledged)
            .map(|a| a.title.clone())
    }

    pub fn acknowledge_all(&mut self) -> usize {
        let mut changed = 0usize;
        for alert in &mut self.alerts {
            if !alert.acknowledged {
                alert.acknowledged = true;
                changed += 1;
            }
        }
        changed
    }

    pub fn clear_alerts(&mut self) {
        self.alerts.clear();
    }

    pub fn mute_target(&mut self, target: &str) -> bool {
        let clean = target.trim();
        if clean.is_empty() {
            return false;
        }
        self.muted_targets.insert(clean.to_string())
    }

    pub fn unmute_target(&mut self, target: &str) -> bool {
        let clean = target.trim();
        if clean.is_empty() {
            return false;
        }
        self.muted_targets.remove(clean)
    }

    pub fn list_muted_targets(&self) -> Vec<String> {
        let mut list: Vec<String> = self.muted_targets.iter().cloned().collect();
        list.sort_unstable();
        list
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{
        PhotonSpawnDto, ProcessNodeDto, RemoteStarDto, TickSummaryDto, LOCAL_HOST_ID,
    };

    fn make_batch(
        host_id: &str,
        timestamp_ms: u64,
        pps: u64,
        bytes_in: u64,
        bytes_out: u64,
        photons: Vec<PhotonSpawnDto>,
        remote_stars: Vec<RemoteStarDto>,
    ) -> PacketTickBatch {
        PacketTickBatch {
            host_id: host_id.to_string(),
            seq: 1,
            summary: TickSummaryDto {
                timestamp_ms,
                packets_per_sec: pps,
                bytes_in_per_sec: bytes_in,
                bytes_out_per_sec: bytes_out,
                active_processes: 1,
                active_remote_stars: remote_stars.len() as u32,
            },
            processes: vec![ProcessNodeDto {
                pid: 14280,
                name: "chrome.exe".to_string(),
                bytes_in_per_sec: bytes_in,
                bytes_out_per_sec: bytes_out,
                total_bytes: bytes_in + bytes_out,
                active_connections: 1,
            }],
            remote_stars,
            photons,
            resolved_hosts: Vec::new(),
        }
    }

    #[test]
    fn detects_traffic_spike_via_ema_and_absolute_threshold() {
        let mut detector = AnomalyDetector::new();

        // Warm up 25 baseline ticks at ~100 KB/s, 100 pps
        for i in 0..25u64 {
            let batch = make_batch(LOCAL_HOST_ID, 1_000 + i * 25, 100, 80_000, 20_000, vec![], vec![]);
            let emitted = detector.inspect_batch("My PC", &batch);
            assert!(emitted.is_empty(), "baseline should not trigger spike");
        }

        // 5x jump over EMA (>= 4x EMA & >= 250KB/s)
        let spike_batch = make_batch(
            LOCAL_HOST_ID,
            2_000,
            600,
            520_000,
            100_000,
            vec![],
            vec![RemoteStarDto {
                ip: "104.16.132.229".to_string(),
                hostname: Some("edge.cloudflare.net".to_string()),
                subnet_group: "104.16.0.0/16".to_string(),
                primary_protocol: ProtocolKind::Https,
                bytes_per_sec: 520_000,
                total_bytes: 520_000,
                packet_count: 400,
            }],
        );
        let emitted = detector.inspect_batch("My PC", &spike_batch);
        assert_eq!(emitted.len(), 1);
        assert_eq!(emitted[0].kind, AnomalyKind::TrafficSpike);
        assert_eq!(emitted[0].remote_ip.as_deref(), Some("104.16.132.229"));
        assert_eq!(detector.unread_count(), 1);
    }

    #[test]
    fn detects_port_scan_burst_and_respects_30s_cooldown() {
        let mut detector = AnomalyDetector::new();

        let mut scan_photons = Vec::new();
        for i in 0..22u8 {
            scan_photons.push(PhotonSpawnDto {
                pid: 1184,
                process_name: "svchost.exe".to_string(),
                remote_ip: format!("198.18.20.{}", 10 + i),
                protocol: if i % 3 == 0 {
                    ProtocolKind::Icmp
                } else {
                    ProtocolKind::Tcp
                },
                direction: PacketDirection::Outbound,
                bytes: 64,
                weight: 1,
                absorbed: false,
            });
        }

        let b1 = make_batch(LOCAL_HOST_ID, 10_000, 100, 0, 1_408, scan_photons.clone(), vec![]);
        let e1 = detector.inspect_batch("My PC", &b1);
        assert!(e1.iter().any(|a| a.kind == AnomalyKind::PortScanBurst));
        assert_eq!(detector.unread_count(), 1);

        // Within 30s cooldown -> suppressed
        let b2 = make_batch(LOCAL_HOST_ID, 25_000, 100, 0, 1_408, scan_photons.clone(), vec![]);
        let e2 = detector.inspect_batch("My PC", &b2);
        assert!(e2.is_empty(), "cooldown should suppress duplicate alert within 30s");

        // After 30s cooldown -> triggers again
        let b3 = make_batch(LOCAL_HOST_ID, 40_500, 100, 0, 1_408, scan_photons, vec![]);
        let e3 = detector.inspect_batch("My PC", &b3);
        assert!(e3.iter().any(|a| a.kind == AnomalyKind::PortScanBurst));
        assert_eq!(detector.unread_count(), 2);
    }

    #[test]
    fn detects_new_host_outbound_and_supports_mute_ack_clear_and_history_cap() {
        let mut detector = AnomalyDetector::new();

        let exfil = PhotonSpawnDto {
            pid: 22104,
            process_name: "code.exe".to_string(),
            remote_ip: "198.18.99.201".to_string(),
            protocol: ProtocolKind::Https,
            direction: PacketDirection::Outbound,
            bytes: 32_000,
            weight: 22,
            absorbed: false,
        };
        let b1 = make_batch(LOCAL_HOST_ID, 5_000, 50, 0, 32_000, vec![exfil.clone()], vec![]);
        let e1 = detector.inspect_batch("My PC", &b1);
        assert_eq!(e1.len(), 1);
        assert_eq!(e1[0].kind, AnomalyKind::NewHostOutbound);
        assert_eq!(e1[0].remote_ip.as_deref(), Some("198.18.99.201"));
        assert_eq!(e1[0].process_name.as_deref(), Some("code.exe"));

        // Muting target suppresses future alerts for it
        assert!(detector.mute_target("198.18.99.202"));
        assert_eq!(detector.list_muted_targets(), vec!["198.18.99.202".to_string()]);
        let muted_exfil = PhotonSpawnDto {
            remote_ip: "198.18.99.202".to_string(),
            ..exfil.clone()
        };
        let b2 = make_batch(LOCAL_HOST_ID, 6_000, 50, 0, 32_000, vec![muted_exfil], vec![]);
        assert!(detector.inspect_batch("My PC", &b2).is_empty());

        // Unmute restores detection
        assert!(detector.unmute_target("198.18.99.202"));
        assert!(detector.list_muted_targets().is_empty());

        // Acknowledge and clear
        assert_eq!(detector.unread_count(), 1);
        assert_eq!(detector.acknowledge_all(), 1);
        assert_eq!(detector.unread_count(), 0);
        assert!(detector.list_alerts()[0].acknowledged);

        detector.clear_alerts();
        assert!(detector.list_alerts().is_empty());

        // Bounded history (max 100)
        for i in 0..120u64 {
            let ip = format!("198.18.{}.{}", (i / 200) + 50, (i % 200) + 1);
            let p = PhotonSpawnDto {
                remote_ip: ip,
                ..exfil.clone()
            };
            let batch = make_batch(LOCAL_HOST_ID, 50_000 + i * 100, 50, 0, 32_000, vec![p], vec![]);
            detector.inspect_batch("My PC", &batch);
        }
        assert_eq!(detector.list_alerts().len(), MAX_ANOMALY_HISTORY);
    }

    #[test]
    fn mock_anomaly_burst_triggers_all_three_anomaly_kinds() {
        use prism_core::aggregator::AggregatorCore;
        use prism_core::capture::mock::MockTrafficSource;
        use prism_core::mapper::ProcessMapper;
        use prism_core::models::SimulationPreset;
        use rand::rngs::StdRng;
        use rand::SeedableRng;

        let mut rng = StdRng::seed_from_u64(77);
        let mapper = ProcessMapper::new();
        let mut agg = AggregatorCore::new();
        let mut detector = AnomalyDetector::new();
        let mut pkt_buf = Vec::new();
        let mut seen_kinds = HashSet::new();

        for tick in 0..45u64 {
            let ts = 10_000 + tick * 25;
            MockTrafficSource::generate_tick_packets(
                SimulationPreset::AnomalyBurst,
                tick,
                &mut rng,
                ts,
                &mut pkt_buf,
            );
            let batch = agg.build_tick(&pkt_buf, &mapper, None, ts);
            for alert in detector.inspect_batch("My PC", &batch) {
                seen_kinds.insert(alert.kind);
            }
        }

        assert!(seen_kinds.contains(&AnomalyKind::TrafficSpike));
        assert!(seen_kinds.contains(&AnomalyKind::PortScanBurst));
        assert!(seen_kinds.contains(&AnomalyKind::NewHostOutbound));
    }
}
