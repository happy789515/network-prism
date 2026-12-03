use parking_lot::{Mutex, RwLock};
use std::collections::HashSet;
use std::net::Ipv4Addr;
use std::sync::Arc;
use tauri::ipc::Channel;
use tokio::sync::mpsc;

pub use prism_core::aggregator::*;

#[allow(clippy::too_many_arguments)]
pub fn spawn_aggregator_loop(
    rx: mpsc::Receiver<crate::models::RawPacketMeta>,
    channel_slot: Arc<RwLock<Option<Channel<crate::models::PacketTickBatch>>>>,
    mapper: Arc<crate::mapper::ProcessMapper>,
    resolver: Arc<crate::mapper::HostResolver>,
    reset_signal: Arc<tokio::sync::Notify>,
    evict_queue: Arc<Mutex<Vec<u32>>>,
    evict_ip_queue: Arc<Mutex<Vec<Ipv4Addr>>>,
    blocked_ips: crate::firewall::BlockedIpMap,
    excluded_pids: Arc<RwLock<HashSet<u32>>>,
) {
    let sink: BatchSink = Arc::new(move |batch| {
        let maybe_channel = channel_slot.read().clone();
        if let Some(ch) = maybe_channel {
            let _ = ch.send(batch);
        }
    });

    let _ = spawn_aggregator_loop_with_exclusions(
        crate::models::default_local_host_id(),
        rx,
        sink,
        mapper,
        resolver,
        reset_signal,
        evict_queue,
        evict_ip_queue,
        blocked_ips,
        excluded_pids,
    );
}
