use crate::firewall::{new_blocked_ip_map, BlockedIpMap};
use crate::mapper::{HostResolver, ProcessMapper};
use crate::models::{
    default_local_host_id, now_epoch_ms, subnet_group_16, PacketDirection, PacketTickBatch,
    PhotonSpawnDto, ProcessNodeDto, ProtocolKind, RawPacketMeta, RemoteStarDto, TickSummaryDto,
};
use parking_lot::{Mutex, RwLock};
use std::collections::{HashMap, HashSet, VecDeque};
use std::net::Ipv4Addr;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::mpsc;

pub const TICK_INTERVAL_MS: u64 = 25; // 40Hz
pub const MAX_PHOTONS_PER_TICK: usize = 250;
const WINDOW_BUCKETS: usize = 40; // 40 * 25ms = 1000ms sliding window
const STALE_NODE_TTL_MS: u64 = 25_000;
const ABSORBED_PHOTON_MIN_INTERVAL_MS: u64 = 100;

#[derive(Debug, Clone, Hash, PartialEq, Eq)]
struct FlowKey {
    pid: u32,
    remote_ip: Ipv4Addr,
    protocol: ProtocolKind,
    direction: PacketDirection,
}

struct FlowAccum {
    process_name: String,
    bytes: u32,
    weight: u32,
    absorbed: bool,
}

#[derive(Default, Clone)]
struct TickBucket {
    packets: u64,
    bytes_in: u64,
    bytes_out: u64,
    proc_in: HashMap<u32, u64>,
    proc_out: HashMap<u32, u64>,
    star_bytes: HashMap<Ipv4Addr, u64>,
}

struct ProcessStats {
    pid: u32,
    name: String,
    total_bytes: u64,
    last_seen_ms: u64,
    remote_peers: HashSet<Ipv4Addr>,
}

struct RemoteStarStats {
    ip: Ipv4Addr,
    subnet_group: String,
    total_bytes: u64,
    packet_count: u64,
    last_seen_ms: u64,
    proto_bytes: [u64; 5],
}

impl RemoteStarStats {
    fn record_proto(&mut self, proto: ProtocolKind, bytes: u64) {
        let idx = match proto {
            ProtocolKind::Https => 0,
            ProtocolKind::Tcp => 1,
            ProtocolKind::Udp => 2,
            ProtocolKind::Dns => 3,
            ProtocolKind::Icmp => 4,
        };
        self.proto_bytes[idx] = self.proto_bytes[idx].saturating_add(bytes);
    }

    fn primary_protocol(&self) -> ProtocolKind {
        const PROTOS: [ProtocolKind; 5] = [
            ProtocolKind::Https,
            ProtocolKind::Tcp,
            ProtocolKind::Udp,
            ProtocolKind::Dns,
            ProtocolKind::Icmp,
        ];
        let mut best_idx = 0;
        let mut best_val = self.proto_bytes[0];
        for (i, &val) in self.proto_bytes.iter().enumerate().skip(1) {
            if val > best_val {
                best_val = val;
                best_idx = i;
            }
        }
        PROTOS[best_idx]
    }
}

pub struct AggregatorCore {
    host_id: String,
    seq: u64,
    processes: HashMap<u32, ProcessStats>,
    remote_stars: HashMap<Ipv4Addr, RemoteStarStats>,
    blocked_ips: BlockedIpMap,
    excluded_pids: Option<Arc<RwLock<HashSet<u32>>>>,
    last_absorbed_photon_ms: HashMap<Ipv4Addr, u64>,
    window: VecDeque<TickBucket>,
    window_packets: u64,
    window_bytes_in: u64,
    window_bytes_out: u64,
    window_proc_in: HashMap<u32, u64>,
    window_proc_out: HashMap<u32, u64>,
    window_star_bytes: HashMap<Ipv4Addr, u64>,
}

impl AggregatorCore {
    pub fn new() -> Self {
        Self::with_host_and_blocked_ips(default_local_host_id(), new_blocked_ip_map())
    }

    pub fn with_blocked_ips(blocked_ips: BlockedIpMap) -> Self {
        Self::with_host_and_blocked_ips(default_local_host_id(), blocked_ips)
    }

    pub fn with_host_and_blocked_ips(host_id: String, blocked_ips: BlockedIpMap) -> Self {
        Self {
            host_id,
            seq: 0,
            processes: HashMap::new(),
            remote_stars: HashMap::new(),
            blocked_ips,
            excluded_pids: None,
            last_absorbed_photon_ms: HashMap::new(),
            window: VecDeque::with_capacity(WINDOW_BUCKETS),
            window_packets: 0,
            window_bytes_in: 0,
            window_bytes_out: 0,
            window_proc_in: HashMap::new(),
            window_proc_out: HashMap::new(),
            window_star_bytes: HashMap::new(),
        }
    }

    /// Configures a shared set of PIDs (such as Network Prism itself and its
    /// managed SSH tunnel child processes) whose control-plane packets should be
    /// excluded from telemetry aggregation and photon rendering.
    pub fn set_excluded_pids(&mut self, excluded_pids: Arc<RwLock<HashSet<u32>>>) {
        self.excluded_pids = Some(excluded_pids);
    }

    fn is_pid_excluded(&self, pid: u32) -> bool {
        self.excluded_pids
            .as_ref()
            .map_or(false, |set| set.read().contains(&pid))
    }

    pub fn reset(&mut self) {
        self.processes.clear();
        self.remote_stars.clear();
        self.last_absorbed_photon_ms.clear();
        self.window.clear();
        self.window_packets = 0;
        self.window_bytes_in = 0;
        self.window_bytes_out = 0;
        self.window_proc_in.clear();
        self.window_proc_out.clear();
        self.window_star_bytes.clear();
    }

    pub fn evict_remote_ip(&mut self, ip: Ipv4Addr) {
        self.remote_stars.remove(&ip);
        self.window_star_bytes.remove(&ip);
        self.last_absorbed_photon_ms.remove(&ip);

        for bucket in &mut self.window {
            bucket.star_bytes.remove(&ip);
        }
        for proc_stats in self.processes.values_mut() {
            proc_stats.remote_peers.remove(&ip);
        }
    }

    pub fn evict_pid(&mut self, pid: u32) {
        self.processes.remove(&pid);
        self.window_proc_in.remove(&pid);
        self.window_proc_out.remove(&pid);

        for bucket in &mut self.window {
            if let Some(bytes_in) = bucket.proc_in.remove(&pid) {
                bucket.bytes_in = bucket.bytes_in.saturating_sub(bytes_in);
                self.window_bytes_in = self.window_bytes_in.saturating_sub(bytes_in);
            }
            if let Some(bytes_out) = bucket.proc_out.remove(&pid) {
                bucket.bytes_out = bucket.bytes_out.saturating_sub(bytes_out);
                self.window_bytes_out = self.window_bytes_out.saturating_sub(bytes_out);
            }
        }
    }

    pub fn build_tick(
        &mut self,
        packets: &[RawPacketMeta],
        mapper: &ProcessMapper,
        resolver: Option<&HostResolver>,
        now_ms: u64,
    ) -> PacketTickBatch {
        self.seq = self.seq.wrapping_add(1);
        let mut bucket = TickBucket::default();
        let mut flow_map: HashMap<FlowKey, FlowAccum> = HashMap::new();

        let blocked_set: HashSet<Ipv4Addr> = {
            let guard = self.blocked_ips.read();
            if guard.is_empty() {
                HashSet::new()
            } else {
                guard.keys().copied().collect()
            }
        };

        if !blocked_set.is_empty() {
            let to_evict: Vec<Ipv4Addr> = self
                .remote_stars
                .keys()
                .copied()
                .filter(|ip| blocked_set.contains(ip))
                .collect();
            for ip in to_evict {
                self.evict_remote_ip(ip);
            }
        }
        if !self.last_absorbed_photon_ms.is_empty() {
            self.last_absorbed_photon_ms
                .retain(|ip, _| blocked_set.contains(ip));
        }

        let mut absorbed_counts: HashMap<Ipv4Addr, u64> = HashMap::new();
        let mut tick_absorbed_allowed: HashSet<Ipv4Addr> = HashSet::new();

        for pkt in packets {
            let proc_id = mapper.resolve(
                pkt.protocol,
                pkt.local_port(),
                pkt.pid_hint,
                pkt.process_name_hint.as_deref(),
            );
            if self.is_pid_excluded(proc_id.pid) {
                continue;
            }
            let remote_ip = pkt.remote_ip();

            if blocked_set.contains(&remote_ip) {
                *absorbed_counts.entry(remote_ip).or_insert(0) += 1;

                let proc_stats = self.processes.entry(proc_id.pid).or_insert_with(|| ProcessStats {
                    pid: proc_id.pid,
                    name: proc_id.name.clone(),
                    total_bytes: 0,
                    last_seen_ms: now_ms,
                    remote_peers: HashSet::new(),
                });
                proc_stats.name = proc_id.name.clone();
                proc_stats.last_seen_ms = now_ms;

                let allow_emit = if tick_absorbed_allowed.contains(&remote_ip) {
                    true
                } else {
                    let ready = self
                        .last_absorbed_photon_ms
                        .get(&remote_ip)
                        .map_or(true, |&prev| {
                            now_ms.saturating_sub(prev) >= ABSORBED_PHOTON_MIN_INTERVAL_MS
                        });
                    if ready {
                        self.last_absorbed_photon_ms.insert(remote_ip, now_ms);
                        tick_absorbed_allowed.insert(remote_ip);
                        true
                    } else {
                        false
                    }
                };

                if allow_emit {
                    let key = FlowKey {
                        pid: proc_id.pid,
                        remote_ip,
                        protocol: pkt.protocol,
                        direction: PacketDirection::Outbound,
                    };
                    flow_map
                        .entry(key)
                        .and_modify(|acc| {
                            acc.bytes = acc.bytes.saturating_add(pkt.bytes);
                            acc.weight = acc.weight.saturating_add(1);
                            acc.absorbed = true;
                        })
                        .or_insert(FlowAccum {
                            process_name: proc_id.name,
                            bytes: pkt.bytes,
                            weight: 1,
                            absorbed: true,
                        });
                }
                continue;
            }

            let bytes_u64 = pkt.bytes as u64;

            bucket.packets += 1;
            match pkt.direction {
                PacketDirection::Inbound => {
                    bucket.bytes_in += bytes_u64;
                    *bucket.proc_in.entry(proc_id.pid).or_insert(0) += bytes_u64;
                }
                PacketDirection::Outbound => {
                    bucket.bytes_out += bytes_u64;
                    *bucket.proc_out.entry(proc_id.pid).or_insert(0) += bytes_u64;
                }
            }
            *bucket.star_bytes.entry(remote_ip).or_insert(0) += bytes_u64;

            let proc_stats = self.processes.entry(proc_id.pid).or_insert_with(|| ProcessStats {
                pid: proc_id.pid,
                name: proc_id.name.clone(),
                total_bytes: 0,
                last_seen_ms: now_ms,
                remote_peers: HashSet::new(),
            });
            proc_stats.name = proc_id.name.clone();
            proc_stats.total_bytes = proc_stats.total_bytes.saturating_add(bytes_u64);
            proc_stats.last_seen_ms = now_ms;
            if proc_stats.remote_peers.len() < 512 {
                proc_stats.remote_peers.insert(remote_ip);
            }

            let star_stats = self
                .remote_stars
                .entry(remote_ip)
                .or_insert_with(|| RemoteStarStats {
                    ip: remote_ip,
                    subnet_group: subnet_group_16(remote_ip),
                    total_bytes: 0,
                    packet_count: 0,
                    last_seen_ms: now_ms,
                    proto_bytes: [0; 5],
                });
            star_stats.total_bytes = star_stats.total_bytes.saturating_add(bytes_u64);
            star_stats.packet_count = star_stats.packet_count.saturating_add(1);
            star_stats.last_seen_ms = now_ms;
            star_stats.record_proto(pkt.protocol, bytes_u64);

            let key = FlowKey {
                pid: proc_id.pid,
                remote_ip,
                protocol: pkt.protocol,
                direction: pkt.direction,
            };
            flow_map
                .entry(key)
                .and_modify(|acc| {
                    acc.bytes = acc.bytes.saturating_add(pkt.bytes);
                    acc.weight = acc.weight.saturating_add(1);
                })
                .or_insert(FlowAccum {
                    process_name: proc_id.name,
                    bytes: pkt.bytes,
                    weight: 1,
                    absorbed: false,
                });
        }

        if !absorbed_counts.is_empty() {
            let mut guard = self.blocked_ips.write();
            for (ip, count) in absorbed_counts {
                if let Some(entry) = guard.get_mut(&ip) {
                    entry.absorbed_packets = entry.absorbed_packets.saturating_add(count);
                }
            }
        }

        if self.window.len() >= WINDOW_BUCKETS {
            if let Some(old) = self.window.pop_front() {
                self.window_packets = self.window_packets.saturating_sub(old.packets);
                self.window_bytes_in = self.window_bytes_in.saturating_sub(old.bytes_in);
                self.window_bytes_out = self.window_bytes_out.saturating_sub(old.bytes_out);
                for (pid, b) in old.proc_in {
                    if let Some(v) = self.window_proc_in.get_mut(&pid) {
                        *v = v.saturating_sub(b);
                        if *v == 0 {
                            self.window_proc_in.remove(&pid);
                        }
                    }
                }
                for (pid, b) in old.proc_out {
                    if let Some(v) = self.window_proc_out.get_mut(&pid) {
                        *v = v.saturating_sub(b);
                        if *v == 0 {
                            self.window_proc_out.remove(&pid);
                        }
                    }
                }
                for (ip, b) in old.star_bytes {
                    if let Some(v) = self.window_star_bytes.get_mut(&ip) {
                        *v = v.saturating_sub(b);
                        if *v == 0 {
                            self.window_star_bytes.remove(&ip);
                        }
                    }
                }
            }
        }

        self.window_packets += bucket.packets;
        self.window_bytes_in += bucket.bytes_in;
        self.window_bytes_out += bucket.bytes_out;
        for (&pid, &b) in &bucket.proc_in {
            *self.window_proc_in.entry(pid).or_insert(0) += b;
        }
        for (&pid, &b) in &bucket.proc_out {
            *self.window_proc_out.entry(pid).or_insert(0) += b;
        }
        for (&ip, &b) in &bucket.star_bytes {
            *self.window_star_bytes.entry(ip).or_insert(0) += b;
        }
        self.window.push_back(bucket);

        self.processes
            .retain(|_, p| now_ms.saturating_sub(p.last_seen_ms) <= STALE_NODE_TTL_MS);
        self.remote_stars
            .retain(|_, s| now_ms.saturating_sub(s.last_seen_ms) <= STALE_NODE_TTL_MS);

        let mut photons: Vec<PhotonSpawnDto> = flow_map
            .into_iter()
            .map(|(k, acc)| PhotonSpawnDto {
                pid: k.pid,
                process_name: acc.process_name,
                remote_ip: k.remote_ip.to_string(),
                protocol: k.protocol,
                direction: k.direction,
                bytes: acc.bytes,
                weight: acc.weight,
                absorbed: acc.absorbed,
            })
            .collect();

        if photons.len() > MAX_PHOTONS_PER_TICK {
            photons.sort_unstable_by(|a, b| {
                b.absorbed
                    .cmp(&a.absorbed)
                    .then_with(|| b.bytes.cmp(&a.bytes))
            });
            photons.truncate(MAX_PHOTONS_PER_TICK);
        }

        let mut processes: Vec<ProcessNodeDto> = self
            .processes
            .values()
            .map(|p| ProcessNodeDto {
                pid: p.pid,
                name: p.name.clone(),
                bytes_in_per_sec: self.window_proc_in.get(&p.pid).copied().unwrap_or(0),
                bytes_out_per_sec: self.window_proc_out.get(&p.pid).copied().unwrap_or(0),
                total_bytes: p.total_bytes,
                active_connections: p.remote_peers.len() as u32,
            })
            .collect();
        processes.sort_unstable_by(|a, b| {
            (b.bytes_in_per_sec + b.bytes_out_per_sec)
                .cmp(&(a.bytes_in_per_sec + a.bytes_out_per_sec))
                .then_with(|| b.total_bytes.cmp(&a.total_bytes))
        });

        let mut remote_stars: Vec<RemoteStarDto> = self
            .remote_stars
            .values()
            .map(|s| RemoteStarDto {
                ip: s.ip.to_string(),
                hostname: resolver.and_then(|r| r.get_or_enqueue(s.ip)),
                subnet_group: s.subnet_group.clone(),
                primary_protocol: s.primary_protocol(),
                bytes_per_sec: self.window_star_bytes.get(&s.ip).copied().unwrap_or(0),
                total_bytes: s.total_bytes,
                packet_count: s.packet_count,
            })
            .collect();
        remote_stars.sort_unstable_by(|a, b| {
            b.bytes_per_sec
                .cmp(&a.bytes_per_sec)
                .then_with(|| b.total_bytes.cmp(&a.total_bytes))
        });

        let resolved_hosts = resolver.map(|r| r.drain_patches()).unwrap_or_default();

        let summary = TickSummaryDto {
            timestamp_ms: now_ms,
            packets_per_sec: self.window_packets,
            bytes_in_per_sec: self.window_bytes_in,
            bytes_out_per_sec: self.window_bytes_out,
            active_processes: processes.len() as u32,
            active_remote_stars: remote_stars.len() as u32,
        };

        PacketTickBatch {
            host_id: self.host_id.clone(),
            seq: self.seq,
            summary,
            processes,
            remote_stars,
            photons,
            resolved_hosts,
        }
    }
}

impl Default for AggregatorCore {
    fn default() -> Self {
        Self::new()
    }
}

pub type BatchSink = Arc<dyn Fn(PacketTickBatch) + Send + Sync>;

#[allow(clippy::too_many_arguments)]
pub fn spawn_aggregator_loop_with_sink(
    host_id: String,
    rx: mpsc::Receiver<RawPacketMeta>,
    sink: BatchSink,
    mapper: Arc<ProcessMapper>,
    resolver: Arc<HostResolver>,
    reset_signal: Arc<tokio::sync::Notify>,
    evict_queue: Arc<Mutex<Vec<u32>>>,
    evict_ip_queue: Arc<Mutex<Vec<Ipv4Addr>>>,
    blocked_ips: BlockedIpMap,
) -> tokio::task::JoinHandle<()> {
    let mut initial = HashSet::new();
    initial.insert(std::process::id());
    let excluded_pids = Arc::new(RwLock::new(initial));
    spawn_aggregator_loop_with_exclusions(
        host_id,
        rx,
        sink,
        mapper,
        resolver,
        reset_signal,
        evict_queue,
        evict_ip_queue,
        blocked_ips,
        excluded_pids,
    )
}

#[allow(clippy::too_many_arguments)]
pub fn spawn_aggregator_loop_with_exclusions(
    host_id: String,
    mut rx: mpsc::Receiver<RawPacketMeta>,
    sink: BatchSink,
    mapper: Arc<ProcessMapper>,
    resolver: Arc<HostResolver>,
    reset_signal: Arc<tokio::sync::Notify>,
    evict_queue: Arc<Mutex<Vec<u32>>>,
    evict_ip_queue: Arc<Mutex<Vec<Ipv4Addr>>>,
    blocked_ips: BlockedIpMap,
    excluded_pids: Arc<RwLock<HashSet<u32>>>,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut core = AggregatorCore::with_host_and_blocked_ips(host_id, blocked_ips);
        core.set_excluded_pids(excluded_pids);
        let mut interval = tokio::time::interval(Duration::from_millis(TICK_INTERVAL_MS));
        let mut drained = Vec::with_capacity(512);

        loop {
            tokio::select! {
                _ = reset_signal.notified() => {
                    while rx.try_recv().is_ok() {}
                    evict_queue.lock().clear();
                    evict_ip_queue.lock().clear();
                    core.reset();
                }
                _ = interval.tick() => {
                    drained.clear();
                    while let Ok(pkt) = rx.try_recv() {
                        drained.push(pkt);
                        if drained.len() >= 4096 {
                            break;
                        }
                    }

                    let evicted: Vec<u32> = {
                        let mut queue = evict_queue.lock();
                        std::mem::take(&mut *queue)
                    };
                    if !evicted.is_empty() {
                        for &pid in &evicted {
                            core.evict_pid(pid);
                        }
                        drained.retain(|pkt| pkt.pid_hint.map_or(true, |pid| !evicted.contains(&pid)));
                    }

                    let evicted_ips: Vec<Ipv4Addr> = {
                        let mut queue = evict_ip_queue.lock();
                        std::mem::take(&mut *queue)
                    };
                    if !evicted_ips.is_empty() {
                        for ip in evicted_ips {
                            core.evict_remote_ip(ip);
                        }
                    }

                    let batch = core.build_tick(&drained, &mapper, Some(&resolver), now_epoch_ms());
                    sink(batch);
                }
            }
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_test_packet(pid: u32, remote_ip: Ipv4Addr, bytes: u32) -> RawPacketMeta {
        RawPacketMeta {
            timestamp_ms: 1000,
            protocol: ProtocolKind::Https,
            src_ip: Ipv4Addr::new(192, 168, 1, 10),
            dst_ip: remote_ip,
            src_port: 50000,
            dst_port: 443,
            bytes,
            direction: PacketDirection::Outbound,
            pid_hint: Some(pid),
            process_name_hint: Some("chrome.exe".to_string()),
        }
    }

    #[test]
    fn merges_same_flow_and_caps_photons_at_250_preserving_exact_totals() {
        let mapper = ProcessMapper::new();
        let mut core = AggregatorCore::new();

        let mut pkts = Vec::new();
        for i in 0..500usize {
            let ip = Ipv4Addr::new(104, 16, 1, (i % 50) as u8 + 1);
            pkts.push(make_test_packet(14280, ip, 100));
        }

        let batch1 = core.build_tick(&pkts, &mapper, None, 1000);
        assert_eq!(batch1.host_id, "local");
        assert_eq!(batch1.photons.len(), 50);
        assert!(batch1.photons.iter().all(|p| p.weight == 10 && p.bytes == 1000));
        assert_eq!(batch1.summary.packets_per_sec, 500);
        assert_eq!(batch1.summary.bytes_out_per_sec, 50_000);

        let mut many_flows = Vec::new();
        for i in 0..400u16 {
            let ip = Ipv4Addr::new(142, 250, (i / 200) as u8 + 1, (i % 200) as u8 + 1);
            many_flows.push(make_test_packet(14280, ip, 200));
        }

        let batch2 = core.build_tick(&many_flows, &mapper, None, 1025);
        assert_eq!(batch2.photons.len(), MAX_PHOTONS_PER_TICK);
        assert_eq!(batch2.summary.packets_per_sec, 500 + 400);
        assert_eq!(batch2.summary.bytes_out_per_sec, 50_000 + 80_000);
        assert_eq!(batch2.summary.active_remote_stars, 450);
    }

    #[test]
    fn evict_pid_removes_process_and_adjusts_window_totals() {
        let mapper = ProcessMapper::new();
        let mut core = AggregatorCore::new();

        let ip = Ipv4Addr::new(104, 16, 1, 1);
        let mut pkts = vec![
            make_test_packet(14280, ip, 300),
            RawPacketMeta {
                direction: PacketDirection::Inbound,
                src_ip: ip,
                dst_ip: Ipv4Addr::new(192, 168, 1, 10),
                src_port: 443,
                dst_port: 50000,
                ..make_test_packet(14280, ip, 700)
            },
            RawPacketMeta {
                process_name_hint: Some("discord.exe".to_string()),
                ..make_test_packet(8924, ip, 500)
            },
        ];

        let batch1 = core.build_tick(&pkts, &mapper, None, 1000);
        assert_eq!(batch1.processes.len(), 2);
        assert_eq!(batch1.summary.bytes_in_per_sec, 700);
        assert_eq!(batch1.summary.bytes_out_per_sec, 800);

        core.evict_pid(14280);

        pkts.clear();
        let batch2 = core.build_tick(&pkts, &mapper, None, 1025);
        assert_eq!(batch2.processes.len(), 1);
        assert_eq!(batch2.processes[0].pid, 8924);
        assert_eq!(batch2.summary.bytes_in_per_sec, 0);
        assert_eq!(batch2.summary.bytes_out_per_sec, 500);

        for step in 2..=45u64 {
            let batch_n = core.build_tick(&[], &mapper, None, 1000 + step * 25);
            if step >= 41 {
                assert_eq!(batch_n.summary.bytes_in_per_sec, 0);
                assert_eq!(batch_n.summary.bytes_out_per_sec, 0);
            }
        }
    }

    #[test]
    fn blocked_ip_evicts_remote_star_counts_absorbed_and_rate_limits_photons() {
        use crate::firewall::BlockedIpEntry;

        let mapper = ProcessMapper::new();
        let blocked_ips = new_blocked_ip_map();
        let mut core = AggregatorCore::with_blocked_ips(Arc::clone(&blocked_ips));

        let blocked_ip = Ipv4Addr::new(104, 16, 132, 229);
        let normal_ip = Ipv4Addr::new(142, 250, 196, 78);

        let initial_pkts = vec![
            make_test_packet(14280, blocked_ip, 500),
            make_test_packet(14280, normal_ip, 400),
        ];
        let b1 = core.build_tick(&initial_pkts, &mapper, None, 1000);
        assert_eq!(b1.remote_stars.len(), 2);
        assert!(b1.photons.iter().all(|p| !p.absorbed));

        blocked_ips.write().insert(
            blocked_ip,
            BlockedIpEntry::new(
                blocked_ip,
                Some("edge.cloudflare.net".to_string()),
                ProtocolKind::Https,
                1020,
                true,
            ),
        );

        let pkts_t2 = vec![
            make_test_packet(14280, blocked_ip, 64),
            make_test_packet(14280, blocked_ip, 64),
            make_test_packet(14280, blocked_ip, 64),
            make_test_packet(14280, normal_ip, 200),
        ];
        let b2 = core.build_tick(&pkts_t2, &mapper, None, 1025);
        assert_eq!(b2.remote_stars.len(), 1);
        assert_eq!(b2.remote_stars[0].ip, normal_ip.to_string());
        assert_eq!(blocked_ips.read().get(&blocked_ip).unwrap().absorbed_packets, 3);
        let absorbed_t2: Vec<_> = b2.photons.iter().filter(|p| p.absorbed).collect();
        assert_eq!(absorbed_t2.len(), 1);
        assert_eq!(absorbed_t2[0].remote_ip, blocked_ip.to_string());
        assert_eq!(absorbed_t2[0].weight, 3);

        let pkts_t3 = vec![make_test_packet(14280, blocked_ip, 64)];
        let b3 = core.build_tick(&pkts_t3, &mapper, None, 1050);
        assert_eq!(blocked_ips.read().get(&blocked_ip).unwrap().absorbed_packets, 4);
        assert!(b3.photons.iter().all(|p| !p.absorbed));

        let pkts_t4 = vec![make_test_packet(14280, blocked_ip, 64)];
        let b4 = core.build_tick(&pkts_t4, &mapper, None, 1150);
        assert_eq!(blocked_ips.read().get(&blocked_ip).unwrap().absorbed_packets, 5);
        assert_eq!(b4.photons.iter().filter(|p| p.absorbed).count(), 1);
        assert!(b4.remote_stars.iter().all(|s| s.ip != blocked_ip.to_string()));
    }

    #[test]
    fn excluded_pids_filters_control_plane_traffic() {
        let mapper = ProcessMapper::new();
        let mut core = AggregatorCore::new();
        let excluded = Arc::new(RwLock::new(HashSet::from([9999])));
        core.set_excluded_pids(Arc::clone(&excluded));

        let control_ip = Ipv4Addr::new(10, 42, 0, 15);
        let app_ip = Ipv4Addr::new(104, 16, 1, 1);

        let pkts = vec![
            make_test_packet(9999, control_ip, 512),
            make_test_packet(14280, app_ip, 256),
        ];

        let batch = core.build_tick(&pkts, &mapper, None, 1000);
        assert_eq!(batch.processes.len(), 1);
        assert_eq!(batch.processes[0].pid, 14280);
        assert_eq!(batch.remote_stars.len(), 1);
        assert_eq!(batch.remote_stars[0].ip, app_ip.to_string());
        assert_eq!(batch.photons.len(), 1);
        assert_eq!(batch.summary.packets_per_sec, 1);
    }
}
