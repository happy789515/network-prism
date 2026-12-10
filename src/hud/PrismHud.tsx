import { useEffect, useRef } from 'react';
import {
  AlertTriangle,
  ArrowDownLeft,
  ArrowUpRight,
  Crosshair,
  Disc3,
  FolderOpen,
  History,
  RotateCcw,
  ShieldAlert,
  ShieldOff,
  X,
} from 'lucide-react';
import { LOCAL_HOST_ID } from '../types/network';
import { useFileTransferStore } from '../store/useFileTransferStore';
import { usePrismStore } from '../store/usePrismStore';
import { useSettingsStore } from '../store/useSettingsStore';
import { AnomalyAlertCenter } from './AnomalyAlertCenter';
import { ControlDock } from './ControlDock';
import { ElevationBanner } from './ElevationBanner';
import { FavoritesBar } from './FavoritesBar';
import { FileTransferDrawer } from './FileTransferDrawer';
import { FilterPanel } from './FilterPanel';
import { GalaxySwitcherBar } from './GalaxySwitcherBar';
import { HostRegisterModal } from './HostRegisterModal';
import { formatReplayOffset, formatTotalBytes } from './hudUtils';
import { NodeInspector } from './NodeInspector';
import { SettingsModal } from './SettingsModal';
import { TimelineScrubberBar } from './TimelineScrubberBar';
import { TopologyFloatingWindow } from './TopologyFloatingWindow';
import { TopTelemetryBar } from './TopTelemetryBar';
import { TransferQueueDock } from './TransferQueueDock';

export function PrismHud(): JSX.Element {
  const hudRef = useRef<HTMLDivElement>(null);
  const status = usePrismStore((s) => s.status);
  const hosts = usePrismStore((s) => s.hosts);
  const activeHostId = usePrismStore((s) => s.activeHostId);
  const hostRegisterOpen = usePrismStore((s) => s.hostRegisterOpen);
  const cinematicMode = usePrismStore((s) => s.cinematicMode);
  const cinematicHidden = usePrismStore((s) => s.cinematicHidden);
  const setCinematicHidden = usePrismStore((s) => s.setCinematicHidden);
  const lastKillResult = usePrismStore((s) => s.lastKillResult);
  const clearKillResult = usePrismStore((s) => s.clearKillResult);
  const killedMockCount = usePrismStore((s) => s.killedMockCount);
  const restoreMockProcesses = usePrismStore((s) => s.restoreMockProcesses);
  const blockedIps = usePrismStore((s) => s.blockedIps);
  const lastBlockResult = usePrismStore((s) => s.lastBlockResult);
  const clearBlockResult = usePrismStore((s) => s.clearBlockResult);
  const clearAllBlockedIps = usePrismStore((s) => s.clearAllBlockedIps);
  const dvrMode = usePrismStore((s) => s.dvrMode);
  const paused = usePrismStore((s) => s.paused);
  const dvrSpeed = usePrismStore((s) => s.dvrSpeed);
  const dvrSnapshot = usePrismStore((s) => s.dvrSnapshot);
  const anomalyAlerts = usePrismStore((s) => s.anomalyAlerts);
  const mutedAnomalyTargets = usePrismStore((s) => s.mutedAnomalyTargets);
  const anomalyPanelOpen = usePrismStore((s) => s.anomalyPanelOpen);
  const topologyFloatingOpen = usePrismStore((s) => s.topologyFloatingOpen);
  const toggleTopologyFloatingOpen = usePrismStore((s) => s.toggleTopologyFloatingOpen);
  const monitoringPaused = usePrismStore((s) => s.monitoringPaused);
  const lastAnomalyAlert = usePrismStore((s) => s.lastAnomalyAlert);
  const setAnomalyPanelOpen = usePrismStore((s) => s.setAnomalyPanelOpen);
  const acknowledgeAnomalyAlert = usePrismStore((s) => s.acknowledgeAnomalyAlert);
  const acknowledgeAnomalyAlerts = usePrismStore((s) => s.acknowledgeAnomalyAlerts);
  const clearAnomalyAlerts = usePrismStore((s) => s.clearAnomalyAlerts);
  const muteAnomalyTarget = usePrismStore((s) => s.muteAnomalyTarget);
  const unmuteAnomalyTarget = usePrismStore((s) => s.unmuteAnomalyTarget);
  const focusAnomalyAlert = usePrismStore((s) => s.focusAnomalyAlert);
  const dismissLastAnomalyToast = usePrismStore((s) => s.dismissLastAnomalyToast);
  const setMonitoringPaused = usePrismStore((s) => s.setMonitoringPaused);
  const syncBackgroundSettings = usePrismStore((s) => s.syncBackgroundSettings);

  const drawerOpen = useFileTransferStore((s) => s.drawerOpen);
  const drawerMinimized = useFileTransferStore((s) => s.drawerMinimized);
  const lastCompletedTransfer = useFileTransferStore((s) => s.lastCompletedTransfer);
  const initTransferListener = useFileTransferStore((s) => s.initTransferListener);
  const clearCompletedToast = useFileTransferStore((s) => s.clearCompletedToast);
  const openLocalFolder = useFileTransferStore((s) => s.openLocalFolder);

  const cinematicAutoHide = useSettingsStore((s) => s.cinematicAutoHide);
  const cinematicIdleSec = useSettingsStore((s) => s.cinematicIdleSec);
  const settingsOpen = useSettingsStore((s) => s.settingsOpen);
  const minimizeToTrayOnClose = useSettingsStore((s) => s.minimizeToTrayOnClose);
  const anomalyNotificationsEnabled = useSettingsStore((s) => s.anomalyNotificationsEnabled);

  const fileDrawerExpanded = drawerOpen && !drawerMinimized;

  const blockedCount = Object.keys(blockedIps).length;
  const isReplay = dvrMode === 'replay';
  const replayOffsetMs =
    dvrSnapshot.frameCount > 0
      ? Math.max(0, dvrSnapshot.newestMs - dvrSnapshot.playheadMs)
      : 0;
  const replayOffsetLabel = formatReplayOffset(replayOffsetMs);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.code !== 'KeyT' || e.ctrlKey || e.metaKey || e.altKey || e.repeat) {
        return;
      }
      if (
        e.target instanceof HTMLElement &&
        (['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target.tagName) ||
          e.target.isContentEditable)
      ) {
        return;
      }
      if (settingsOpen || hostRegisterOpen) {
        return;
      }
      e.preventDefault();
      toggleTopologyFloatingOpen();
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [settingsOpen, hostRegisterOpen, toggleTopologyFloatingOpen]);

  useEffect(() => {
    if (!lastKillResult) return;
    const timerId = setTimeout(() => {
      clearKillResult();
    }, 6500);
    return () => clearTimeout(timerId);
  }, [lastKillResult, clearKillResult]);

  useEffect(() => {
    if (!lastBlockResult) return;
    const timerId = setTimeout(() => {
      clearBlockResult();
    }, 6500);
    return () => clearTimeout(timerId);
  }, [lastBlockResult, clearBlockResult]);

  useEffect(() => {
    void initTransferListener();
  }, [initTransferListener]);

  useEffect(() => {
    if (!lastCompletedTransfer) return;
    const timerId = setTimeout(() => {
      clearCompletedToast();
    }, 7500);
    return () => clearTimeout(timerId);
  }, [lastCompletedTransfer, clearCompletedToast]);

  useEffect(() => {
    if (!lastAnomalyAlert) return;
    const timerId = setTimeout(() => {
      dismissLastAnomalyToast();
    }, 9000);
    return () => clearTimeout(timerId);
  }, [lastAnomalyAlert, dismissLastAnomalyToast]);

  useEffect(() => {
    if (
      !cinematicMode ||
      !cinematicAutoHide ||
      hostRegisterOpen ||
      settingsOpen ||
      fileDrawerExpanded ||
      anomalyPanelOpen ||
      topologyFloatingOpen
    ) {
      setCinematicHidden(false);
      return;
    }

    const idleTimeoutMs = Math.max(1000, cinematicIdleSec * 1000);
    let timerId: ReturnType<typeof setTimeout> | null = null;

    const armIdleTimer = () => {
      if (timerId !== null) {
        clearTimeout(timerId);
      }
      timerId = setTimeout(() => {
        if (
          hudRef.current &&
          document.activeElement instanceof HTMLElement &&
          hudRef.current.contains(document.activeElement)
        ) {
          document.activeElement.blur();
        }
        setCinematicHidden(true);
      }, idleTimeoutMs);
    };

    const handleWakeAndReset = () => {
      if (usePrismStore.getState().cinematicHidden) {
        setCinematicHidden(false);
      }
      armIdleTimer();
    };

    const handleWheel = () => {
      if (!usePrismStore.getState().cinematicHidden) {
        armIdleTimer();
      }
    };

    armIdleTimer();

    window.addEventListener('pointerdown', handleWakeAndReset, { capture: true, passive: true });
    window.addEventListener('keydown', handleWakeAndReset, { capture: true });
    window.addEventListener('wheel', handleWheel, { capture: true, passive: true });

    return () => {
      if (timerId !== null) {
        clearTimeout(timerId);
      }
      window.removeEventListener('pointerdown', handleWakeAndReset, { capture: true });
      window.removeEventListener('keydown', handleWakeAndReset, { capture: true });
      window.removeEventListener('wheel', handleWheel, { capture: true });
    };
  }, [
    cinematicMode,
    cinematicAutoHide,
    cinematicIdleSec,
    hostRegisterOpen,
    settingsOpen,
    fileDrawerExpanded,
    anomalyPanelOpen,
    topologyFloatingOpen,
    setCinematicHidden,
  ]);

  const killHostLabel =
    lastKillResult?.hostId && lastKillResult.hostId !== LOCAL_HOST_ID
      ? hosts.find((h) => h.hostId === lastKillResult.hostId)?.label ?? lastKillResult.hostId
      : null;

  const blockHostLabel =
    lastBlockResult?.hostId && lastBlockResult.hostId !== LOCAL_HOST_ID
      ? hosts.find((h) => h.hostId === lastBlockResult.hostId)?.label ?? lastBlockResult.hostId
      : null;

  return (
    <>
      {isReplay && (
        <div
          aria-hidden="true"
          className={`pointer-events-none fixed inset-0 z-20 transition-all duration-500 ${
            cinematicHidden ? 'opacity-0' : 'opacity-100'
          } ${
            paused
              ? 'ring-1 ring-inset ring-amber-400/40 shadow-[inset_0_0_70px_rgba(245,158,11,0.14)]'
              : 'ring-1 ring-inset ring-violet-400/40 shadow-[inset_0_0_70px_rgba(139,92,246,0.16)]'
          }`}
          style={{
            background: paused
              ? 'radial-gradient(circle at 50% 50%, transparent 62%, rgba(245, 158, 11, 0.08) 100%)'
              : 'radial-gradient(circle at 50% 50%, transparent 62%, rgba(139, 92, 246, 0.1) 100%)',
          }}
        />
      )}

      <div
        ref={hudRef}
        aria-hidden={cinematicHidden}
        className={`pointer-events-none fixed inset-0 z-30 flex flex-col justify-between p-3 sm:p-4 transition-opacity duration-500 ${
          cinematicHidden
            ? 'opacity-0 select-none [&_*]:!pointer-events-none'
            : 'opacity-100'
        }`}
      >
        {/* Top Telemetry + Galaxy Switcher + Pinned Favorites Bar + Elevation Fallback Notice + Temporal Chip + Result Toasts */}
        <div className="shrink-0 flex flex-col">
          <TopTelemetryBar />
          <GalaxySwitcherBar />
          <FavoritesBar />
          <ElevationBanner />

          {isReplay && (
            <div className="pointer-events-none mx-auto mt-2 flex justify-center">
              <div
                className={`inline-flex items-center gap-2 rounded-full border backdrop-blur-md px-3 py-1 font-mono text-[11px] font-semibold tracking-wider tabular-nums shadow-lg ${
                  paused
                    ? 'border-amber-400/50 bg-slate-950/75 text-amber-200 shadow-[0_0_18px_rgba(245,158,11,0.22)]'
                    : 'border-violet-400/50 bg-slate-950/75 text-violet-100 shadow-[0_0_18px_rgba(139,92,246,0.25)]'
                }`}
              >
                <History
                  className={`h-3.5 w-3.5 ${
                    paused ? 'text-amber-300' : 'text-violet-300'
                  }`}
                />
                <span>
                  {paused
                    ? `FROZEN IN TIME · ${replayOffsetLabel}`
                    : `TIME TRAVEL · ${replayOffsetLabel} · ${dvrSpeed}x`}
                </span>
              </div>
            </div>
          )}

          {lastKillResult && (
            <div
              role="status"
              className={`pointer-events-auto mx-auto mt-2 w-full max-w-xl rounded-xl backdrop-blur-md border px-3.5 py-2.5 flex items-center justify-between gap-3 transition-all ${
                lastKillResult.success
                  ? 'bg-slate-950/85 border-orange-400/45 shadow-[0_0_22px_rgba(251,146,60,0.2)]'
                  : 'bg-slate-950/85 border-amber-400/50 shadow-[0_0_22px_rgba(245,158,11,0.2)]'
              }`}
            >
              <div className="flex items-center gap-2.5 min-w-0">
                <span className="text-base shrink-0" aria-hidden="true">
                  {lastKillResult.success ? '💥' : '⚠️'}
                </span>
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-100">
                    <span className="truncate">
                      {lastKillResult.processName ?? `PID ${lastKillResult.pid}`}
                    </span>
                    <span className="font-mono text-[10px] text-slate-400 tabular-nums">
                      #{lastKillResult.pid}
                    </span>
                    {killHostLabel && (
                      <span className="rounded border border-emerald-500/35 bg-emerald-500/15 px-1.5 py-0.2 font-mono text-[10px] text-emerald-200">
                        {killHostLabel}
                      </span>
                    )}
                    {lastKillResult.simulated && (
                      <span className="rounded border border-cyan-500/35 bg-cyan-500/15 px-1.5 py-0.2 font-mono text-[10px] text-cyan-200">
                        SIM
                      </span>
                    )}
                  </div>
                  <p className="text-[11px] text-slate-300 leading-snug mt-0.5">
                    {lastKillResult.message}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={clearKillResult}
                aria-label="알림 닫기"
                className="rounded-md p-1 text-slate-400 hover:bg-slate-800/70 hover:text-slate-100 transition shrink-0"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}

          {lastBlockResult && (
            <div
              role="status"
              className={`pointer-events-auto mx-auto mt-2 w-full max-w-xl rounded-xl backdrop-blur-md border px-3.5 py-2.5 flex items-center justify-between gap-3 transition-all ${
                lastBlockResult.success
                  ? lastBlockResult.blocked
                    ? 'bg-gradient-to-r from-slate-950/90 via-violet-950/80 to-amber-950/75 border-amber-400/55 shadow-[0_0_24px_rgba(249,115,22,0.26)]'
                    : 'bg-slate-950/88 border-cyan-400/50 shadow-[0_0_22px_rgba(34,211,238,0.2)]'
                  : 'bg-slate-950/88 border-amber-400/55 shadow-[0_0_22px_rgba(245,158,11,0.24)]'
              }`}
            >
              <div className="flex items-center gap-2.5 min-w-0">
                <span
                  className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border ${
                    lastBlockResult.success && lastBlockResult.blocked
                      ? 'border-amber-400/55 bg-amber-500/20 text-amber-200'
                      : lastBlockResult.success
                        ? 'border-cyan-400/50 bg-cyan-500/15 text-cyan-200'
                        : 'border-amber-400/50 bg-amber-500/15 text-amber-200'
                  }`}
                >
                  {lastBlockResult.success && lastBlockResult.blocked ? (
                    <Disc3 className="h-4 w-4" />
                  ) : (
                    <ShieldOff className="h-4 w-4" />
                  )}
                </span>
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-100">
                    <span className="truncate font-mono">
                      {lastBlockResult.ip === 'ALL'
                        ? '전체 블랙홀'
                        : lastBlockResult.hostname ?? lastBlockResult.ip}
                    </span>
                    {lastBlockResult.hostname && lastBlockResult.ip !== 'ALL' && (
                      <span className="font-mono text-[10px] text-slate-400 truncate">
                        {lastBlockResult.ip}
                      </span>
                    )}
                    {blockHostLabel && (
                      <span className="rounded border border-emerald-500/35 bg-emerald-500/15 px-1.5 py-0.2 font-mono text-[10px] text-emerald-200 shrink-0">
                        {blockHostLabel}
                      </span>
                    )}
                    {lastBlockResult.simulated && (
                      <span className="rounded border border-cyan-500/35 bg-cyan-500/15 px-1.5 py-0.2 font-mono text-[10px] text-cyan-200 shrink-0">
                        SIM
                      </span>
                    )}
                  </div>
                  <p className="text-[11px] text-slate-300 leading-snug mt-0.5">
                    {lastBlockResult.message}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={clearBlockResult}
                aria-label="블랙홀 알림 닫기"
                className="rounded-md p-1 text-slate-400 hover:bg-slate-800/70 hover:text-slate-100 transition shrink-0"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}

          {lastAnomalyAlert && (
            <div
              role="alert"
              className={`pointer-events-auto mx-auto mt-2 w-full max-w-xl rounded-xl backdrop-blur-md border px-3.5 py-2.5 flex items-center justify-between gap-3 transition-all ${
                lastAnomalyAlert.severity === 'critical'
                  ? 'bg-rose-950/88 border-rose-400/65 shadow-[0_0_26px_rgba(244,63,94,0.3)]'
                  : 'bg-amber-950/85 border-amber-400/55 shadow-[0_0_24px_rgba(251,191,36,0.24)]'
              }`}
            >
              <div className="flex items-center gap-2.5 min-w-0">
                <span
                  className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border ${
                    lastAnomalyAlert.severity === 'critical'
                      ? 'border-rose-400/60 bg-rose-500/25 text-rose-200'
                      : 'border-amber-400/55 bg-amber-500/20 text-amber-200'
                  }`}
                >
                  {lastAnomalyAlert.severity === 'critical' ? (
                    <ShieldAlert className="h-4 w-4" />
                  ) : (
                    <AlertTriangle className="h-4 w-4" />
                  )}
                </span>
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-1.5 text-xs font-semibold text-slate-100">
                    <span
                      className={`rounded border px-1.5 py-0 font-mono text-[9px] font-bold uppercase ${
                        lastAnomalyAlert.severity === 'critical'
                          ? 'border-rose-400/65 bg-rose-500/30 text-rose-100'
                          : 'border-amber-400/60 bg-amber-500/25 text-amber-100'
                      }`}
                    >
                      {lastAnomalyAlert.severity}
                    </span>
                    <span className="truncate">{lastAnomalyAlert.title}</span>
                    <span className="rounded border border-slate-700/80 bg-slate-900/75 px-1.5 py-0 font-mono text-[10px] text-slate-300 shrink-0">
                      {lastAnomalyAlert.hostLabel}
                    </span>
                  </div>
                  <p className="text-[11px] text-slate-200/90 leading-snug mt-0.5 truncate">
                    {lastAnomalyAlert.reason}
                  </p>
                </div>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  onClick={() => focusAnomalyAlert(lastAnomalyAlert)}
                  className="inline-flex items-center gap-1 rounded-lg border border-cyan-400/55 bg-cyan-500/20 px-2.5 py-1 text-[11px] font-semibold text-cyan-100 hover:bg-cyan-500/30 transition"
                >
                  <Crosshair className="h-3.5 w-3.5 text-cyan-300" />
                  <span>노드 추적</span>
                </button>
                <button
                  type="button"
                  onClick={dismissLastAnomalyToast}
                  aria-label="이상 징후 알림 닫기"
                  className="rounded-md p-1 text-slate-300 hover:bg-slate-800/70 hover:text-slate-100 transition"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          )}

          {lastCompletedTransfer && (
            <div
              role="status"
              className={`pointer-events-auto mx-auto mt-2 w-full max-w-xl rounded-xl backdrop-blur-md border px-3.5 py-2.5 flex items-center justify-between gap-3 transition-all ${
                lastCompletedTransfer.direction === 'upload'
                  ? 'bg-slate-950/88 border-emerald-400/50 shadow-[0_0_24px_rgba(52,211,153,0.24)]'
                  : 'bg-slate-950/88 border-amber-400/50 shadow-[0_0_24px_rgba(250,204,21,0.22)]'
              }`}
            >
              <div className="flex items-center gap-2.5 min-w-0">
                <span
                  className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border ${
                    lastCompletedTransfer.direction === 'upload'
                      ? 'border-emerald-400/50 bg-emerald-500/15 text-emerald-200'
                      : 'border-amber-400/50 bg-amber-500/15 text-amber-200'
                  }`}
                >
                  {lastCompletedTransfer.direction === 'upload' ? (
                    <ArrowUpRight className="h-4 w-4" />
                  ) : (
                    <ArrowDownLeft className="h-4 w-4" />
                  )}
                </span>
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-100">
                    <span className="truncate">{lastCompletedTransfer.fileName}</span>
                    <span className="rounded border border-cyan-500/35 bg-cyan-500/15 px-1.5 py-0 font-mono text-[10px] text-cyan-200 shrink-0">
                      {lastCompletedTransfer.hostLabel}
                    </span>
                    <span className="font-mono text-[10px] text-slate-400 tabular-nums shrink-0">
                      {formatTotalBytes(lastCompletedTransfer.totalBytes)}
                    </span>
                  </div>
                  <p className="text-[11px] text-slate-300 leading-snug mt-0.5 truncate">
                    {lastCompletedTransfer.direction === 'upload'
                      ? `업로드 완료 → ${lastCompletedTransfer.remotePath}`
                      : `다운로드 완료 → ${lastCompletedTransfer.localPath}`}
                  </p>
                </div>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                {lastCompletedTransfer.direction === 'download' && (
                  <button
                    type="button"
                    onClick={() => {
                      void openLocalFolder(lastCompletedTransfer.localPath);
                    }}
                    className="inline-flex items-center gap-1 rounded-lg border border-cyan-400/50 bg-cyan-500/15 px-2.5 py-1 text-[11px] font-semibold text-cyan-100 hover:bg-cyan-500/25 transition"
                  >
                    <FolderOpen className="h-3.5 w-3.5" />
                    <span>로컬 폴더 열기</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={clearCompletedToast}
                  aria-label="전송 완료 알림 닫기"
                  className="rounded-md p-1 text-slate-400 hover:bg-slate-800/70 hover:text-slate-100 transition"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          )}
        </div>

        {/* Anomaly Alert Center Floating Drawer */}
        {anomalyPanelOpen && (
          <div className="pointer-events-none fixed top-[76px] right-3 sm:right-4 z-40">
            <AnomalyAlertCenter
              open={anomalyPanelOpen}
              alerts={anomalyAlerts}
              mutedTargets={mutedAnomalyTargets}
              monitoringPaused={monitoringPaused}
              notificationsEnabled={anomalyNotificationsEnabled}
              onClose={() => setAnomalyPanelOpen(false)}
              onAcknowledgeAlert={acknowledgeAnomalyAlert}
              onAcknowledgeAll={() => {
                void acknowledgeAnomalyAlerts();
              }}
              onClearAlerts={() => {
                void clearAnomalyAlerts();
              }}
              onMuteTarget={(target, alert) => {
                void muteAnomalyTarget(target, alert);
              }}
              onUnmuteTarget={(target) => {
                void unmuteAnomalyTarget(target);
              }}
              onTrackNode={(_node, alert) => {
                focusAnomalyAlert(alert);
              }}
              onToggleMonitoringPaused={() => {
                void setMonitoringPaused(!monitoringPaused);
              }}
              onToggleNotifications={() => {
                void syncBackgroundSettings(minimizeToTrayOnClose, !anomalyNotificationsEnabled);
              }}
            />
          </div>
        )}

        {/* Middle Floating Panels: Left Filter & Warp, Right Node Inspector or File Transfer Drawer */}
        <div className="flex-1 min-h-0 flex items-start justify-between gap-3 py-3">
          <div className="h-full min-h-0 flex items-start">
            <FilterPanel />
          </div>
          <div className="h-full min-h-0 flex items-start justify-end gap-2.5">
            {!fileDrawerExpanded && <NodeInspector />}
            <FileTransferDrawer />
          </div>
        </div>

        {/* Bottom Capture Mode & Simulation Preset Dock + Action Pills + Transfer Queue Dock */}
        <div className="shrink-0 flex flex-col items-center gap-2">
          <TransferQueueDock />
          {((status.mode === 'simulation' && killedMockCount > 0) ||
            blockedCount > 0) && (
            <div className="flex flex-wrap items-center justify-center gap-2">
              {status.mode === 'simulation' && killedMockCount > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    void restoreMockProcesses();
                  }}
                  className="pointer-events-auto inline-flex items-center gap-1.5 rounded-full border border-cyan-400/45 bg-slate-950/80 backdrop-blur-md px-3 py-1.5 text-xs font-semibold text-cyan-100 shadow-[0_0_18px_rgba(0,240,255,0.2)] transition hover:border-cyan-300/75 hover:bg-cyan-500/20"
                >
                  <RotateCcw className="h-3.5 w-3.5 text-cyan-300" />
                  <span>소멸된 위성 복구</span>
                  <span className="rounded-full bg-cyan-500/25 px-1.5 py-0.2 font-mono text-[10px] text-cyan-200 tabular-nums">
                    {killedMockCount}
                  </span>
                </button>
              )}

              {blockedCount > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    void clearAllBlockedIps(activeHostId);
                  }}
                  className="pointer-events-auto inline-flex items-center gap-1.5 rounded-full border border-amber-400/55 bg-gradient-to-r from-violet-950/85 to-amber-950/80 backdrop-blur-md px-3 py-1.5 text-xs font-semibold text-amber-100 shadow-[0_0_18px_rgba(249,115,22,0.25)] transition hover:border-amber-300/85 hover:from-violet-900/90 hover:to-amber-900/85"
                >
                  <ShieldOff className="h-3.5 w-3.5 text-amber-300" />
                  <span>전체 블랙홀 해제 ({blockedCount})</span>
                </button>
              )}
            </div>
          )}
          <TimelineScrubberBar />
          <ControlDock />
        </div>
      </div>

      <TopologyFloatingWindow />
      <HostRegisterModal />
      <SettingsModal />
    </>
  );
}
