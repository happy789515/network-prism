pub mod linux_raw;
pub mod mock;
pub mod raw_socket;

use crate::models::RawPacketMeta;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tokio::sync::{mpsc, watch};

#[derive(Debug, Clone)]
pub struct CancelSignal {
    flag: Arc<AtomicBool>,
    tx: Arc<watch::Sender<bool>>,
    rx: watch::Receiver<bool>,
}

impl CancelSignal {
    pub fn new() -> Self {
        let (tx, rx) = watch::channel(false);
        Self {
            flag: Arc::new(AtomicBool::new(false)),
            tx: Arc::new(tx),
            rx,
        }
    }

    pub fn cancel(&self) {
        self.flag.store(true, Ordering::SeqCst);
        let _ = self.tx.send(true);
    }

    pub fn is_cancelled(&self) -> bool {
        self.flag.load(Ordering::Relaxed)
    }

    pub fn subscribe(&self) -> watch::Receiver<bool> {
        self.rx.clone()
    }
}

impl Default for CancelSignal {
    fn default() -> Self {
        Self::new()
    }
}

#[derive(Debug, Clone)]
pub struct CaptureStartInfo {
    pub bound_interface_ip: Option<String>,
    pub detail: Option<String>,
}

#[derive(Debug, Clone)]
pub enum CaptureStartError {
    ElevationRequired(String),
    NoActiveInterface(String),
    BackendFailure(String),
}

pub trait PacketSource: Send + Sync {
    fn name(&self) -> &'static str;
    fn start(
        &self,
        tx: mpsc::Sender<RawPacketMeta>,
        cancel: CancelSignal,
    ) -> Result<CaptureStartInfo, CaptureStartError>;
}
