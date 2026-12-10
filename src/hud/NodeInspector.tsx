import { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowDownLeft,
  ArrowUpRight,
  Compass,
  Cpu,
  Disc3,
  Flame,
  Globe,
  HardDriveUpload,
  History,
  Network,
  Pencil,
  RefreshCw,
  RotateCcw,
  Server,
  ShieldAlert,
  ShieldCheck,
  ShieldOff,
  Sparkles,
  Star,
  Trash2,
  Unplug,
  X,
} from 'lucide-react';
import { LOCAL_HOST_ID } from '../types/network';
import { satKey, sceneBuffer, starKey, type SelectedNodeRef } from '../store/ringBuffer';
import { buildTopologyGraph } from '../store/topologyIndex';
import { useFileTransferStore } from '../store/useFileTransferStore';
import { usePrismStore } from '../store/usePrismStore';
import { DeleteHostConfirmModal } from './DeleteHostConfirmModal';
import { TopologyTab } from './TopologyTab';
import {
  classifyIpProtection,
  formatBytesPerSec,
  formatElapsedDuration,
  formatPps,
  formatTotalBytes,
  isFavoriteProcessName,
  PROTOCOL_META,
} from './hudUtils';

export function NodeInspector(): JSX.Element | null {
  const selectedNode = usePrismStore((s) => s.selectedNode);
  const selectNode = usePrismStore((s) => s.selectNode);
  const hosts = usePrismStore((s) => s.hosts);
  const activeHostId = usePrismStore((s) => s.activeHostId);
  const status = usePrismStore((s) => s.status);
  const summary = usePrismStore((s) => s.summary);
  const processes = usePrismStore((s) => s.processes);
  const remoteStars = usePrismStore((s) => s.remoteStars);
  const killingPids = usePrismStore((s) => s.killingPids);
  const lastKillResult = usePrismStore((s) => s.lastKillResult);
  const killProcess = usePrismStore((s) => s.killProcess);
  const blockedIps = usePrismStore((s) => s.blockedIps);
  const blockingIps = usePrismStore((s) => s.blockingIps);
  const blockRemoteIp = usePrismStore((s) => s.blockRemoteIp);
  const unblockRemoteIp = usePrismStore((s) => s.unblockRemoteIp);
  const favoriteProcesses = usePrismStore((s) => s.favoriteProcesses);
  const favoriteRemotes = usePrismStore((s) => s.favoriteRemotes);
  const toggleFavoriteProcess = usePrismStore((s) => s.toggleFavoriteProcess);
  const toggleFavoriteRemote = usePrismStore((s) => s.toggleFavoriteRemote);
  const dvrMode = usePrismStore((s) => s.dvrMode);
  const returnToLive = usePrismStore((s) => s.returnToLive);
  const connectHost = usePrismStore((s) => s.connectHost);
  const disconnectHost = usePrismStore((s) => s.disconnectHost);
  const removeHost = usePrismStore((s) => s.removeHost);
  const openHostEdit = usePrismStore((s) => s.openHostEdit);
  const setHostRegisterOpen = usePrismStore((s) => s.setHostRegisterOpen);
  const focusGalaxy = usePrismStore((s) => s.focusGalaxy);
  const topologyFocusMode = usePrismStore((s) => s.topologyFocusMode);
  const toggleTopologyFocusMode = usePrismStore((s) => s.toggleTopologyFocusMode);
  const topologyViewMode = usePrismStore((s) => s.topologyViewMode);
  const setTopologyViewMode = usePrismStore((s) => s.setTopologyViewMode);
  const topologyFloatingOpen = usePrismStore((s) => s.topologyFloatingOpen);
  const setTopologyFloatingOpen = usePrismStore((s) => s.setTopologyFloatingOpen);
  const setProcessSearch = usePrismStore((s) => s.setProcessSearch);
  const setFilterPanelOpen = usePrismStore((s) => s.setFilterPanelOpen);
  const openFileTransferForHost = useFileTransferStore((s) => s.openDrawerForHost);

  const isReplay = dvrMode === 'replay';

  const [activeTab, setActiveTab] = useState<'overview' | 'topology'>('overview');
  const [entered, setEntered] = useState(false);
  const [armedPid, setArmedPid] = useState<number | null>(null);
  const [armedIp, setArmedIp] = useState<string | null>(null);
  const [nowTickMs, setNowTickMs] = useState(() => Date.now());
  const [hostActionBusy, setHostActionBusy] = useState<'disconnect' | 'reconnect' | 'delete' | null>(null);
  const [hostActionError, setHostActionError] = useState<string | null>(null);
  const [confirmDeleteHostOpen, setConfirmDeleteHostOpen] = useState(false);
  const [reconnectPwdOpen, setReconnectPwdOpen] = useState(false);
  const [reconnectPwdValue, setReconnectPwdValue] = useState('');

  const isOpen = selectedNode !== null;
  const targetHostId =
    selectedNode?.hostId ??
    (selectedNode?.kind === 'core' && selectedNode.id !== 'core'
      ? selectedNode.id
      : activeHostId || LOCAL_HOST_ID);
  const targetHost = hosts.find((h) => h.hostId === targetHostId);
  const isLocalHost = targetHostId === LOCAL_HOST_ID;

  const isSelectedBlockedRemote =
    selectedNode?.kind === 'remote' &&
    (Boolean(targetHostId === activeHostId && blockedIps[selectedNode.id]) ||
      sceneBuffer.blackHoles.has(starKey(targetHostId, selectedNode.id)));

  useEffect(() => {
    if (!isOpen) {
      setEntered(false);
      setActiveTab('overview');
      return;
    }
    const raf = requestAnimationFrame(() => setEntered(true));
    return () => cancelAnimationFrame(raf);
  }, [isOpen]);

  useEffect(() => {
    setArmedPid(null);
    setArmedIp(null);
    setHostActionError(null);
    setConfirmDeleteHostOpen(false);
    setReconnectPwdOpen(false);
    setReconnectPwdValue('');
  }, [selectedNode?.kind, selectedNode?.id, selectedNode?.hostId]);

  useEffect(() => {
    if (armedPid === null) return;
    const timerId = setTimeout(() => {
      setArmedPid(null);
    }, 4000);
    return () => clearTimeout(timerId);
  }, [armedPid]);

  useEffect(() => {
    if (armedIp === null) return;
    const timerId = setTimeout(() => {
      setArmedIp(null);
    }, 4000);
    return () => clearTimeout(timerId);
  }, [armedIp]);

  useEffect(() => {
    if (!isSelectedBlockedRemote) return;
    setNowTickMs(Date.now());
    const intervalId = setInterval(() => {
      setNowTickMs(Date.now());
    }, 1000);
    return () => clearInterval(intervalId);
  }, [isSelectedBlockedRemote]);

  const topologyGraph = useMemo(() => {
    if (activeTab !== 'topology' || !selectedNode) {
      return null;
    }
    return buildTopologyGraph({
      selectedNode,
      activeHostId,
      hosts,
      processes,
      remoteStars,
      satMap: sceneBuffer.satellites,
      starMap: sceneBuffer.remoteStars,
      blackHoleMap: sceneBuffer.blackHoles,
    });
  }, [activeTab, selectedNode, activeHostId, hosts, processes, remoteStars]);

  if (!selectedNode) {
    return null;
  }

  const handleTopologySelectNode = (node: SelectedNodeRef) => {
    if (node.kind === 'core') {
      const nextHostId = node.hostId ?? node.id;
      focusGalaxy(nextHostId, { preserveSelection: true });
      selectNode({ kind: 'core', id: nextHostId, hostId: nextHostId });
      return;
    }
    selectNode(node);
  };

  const handleTopologySelectSubnet = (subnetQuery: string) => {
    setProcessSearch(subnetQuery);
    setFilterPanelOpen(true);
  };

  const hostOsLabel = (targetHost?.os ?? 'windows') === 'linux' ? 'LINUX' : 'WIN';
  const hostOsBadgeClass =
    (targetHost?.os ?? 'windows') === 'linux'
      ? 'border-emerald-400/40 bg-emerald-500/15 text-emerald-300'
      : 'border-sky-400/40 bg-sky-500/15 text-sky-300';
  const canControlHost = isLocalHost || Boolean(targetHost?.allowControl);

  const renderReplaySafetyCard = () => (
    <div className="rounded-xl border border-violet-400/35 bg-violet-950/30 p-3 space-y-2.5">
      <div className="flex items-start gap-2 text-[11px] leading-relaxed text-violet-100/90">
        <History className="h-4 w-4 text-violet-300 shrink-0 mt-0.5" />
        <p>
          읽기 전용 리플레이 모드 — 과거 시점의 PID 재사용 및 오차단을 방지하기 위해 프로세스 종료·방화벽 차단이 비활성화되어 있습니다.
        </p>
      </div>
      <button
        type="button"
        onClick={returnToLive}
        className="w-full inline-flex items-center justify-center gap-1.5 rounded-lg border border-amber-400/55 bg-gradient-to-r from-violet-600/35 to-amber-500/35 px-3 py-2 text-xs font-semibold text-amber-100 transition hover:border-amber-300/80 hover:from-violet-600/50 hover:to-amber-500/50"
      >
        <RotateCcw className="h-3.5 w-3.5" />
        <span>LIVE로 복귀하여 대응</span>
      </button>
    </div>
  );

  const renderBody = () => {
    if (selectedNode.kind === 'core') {
      const coreSummary =
        sceneBuffer.hostSummaries.get(targetHostId) ??
        (isLocalHost
          ? summary
          : {
              timestampMs: 0,
              packetsPerSec: 0,
              bytesInPerSec: 0,
              bytesOutPerSec: 0,
              activeProcesses: 0,
              activeRemoteStars: 0,
            });
      const totalRate = coreSummary.bytesInPerSec + coreSummary.bytesOutPerSec;
      const origin = targetHost?.galaxyOrigin ?? [0, 0, 0];

      return (
        <div className="space-y-3">
          <div className="flex items-center gap-2.5">
            <span
              className={`flex h-9 w-9 items-center justify-center rounded-xl border ${
                !isLocalHost && targetHost?.os === 'linux'
                  ? 'border-emerald-400/50 bg-emerald-500/20 text-emerald-200 shadow-[0_0_16px_rgba(16,185,129,0.24)]'
                  : 'border-cyan-400/50 bg-cyan-500/20 text-cyan-200 shadow-[0_0_16px_rgba(0,240,255,0.24)]'
              }`}
            >
              <Sparkles className="h-4 w-4" />
            </span>
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <span className="truncate text-sm font-bold text-cyan-100">
                  {targetHost?.label ?? 'My PC'}
                </span>
                <span
                  className={`rounded border px-1.5 py-0 font-mono text-[9px] font-bold ${hostOsBadgeClass}`}
                >
                  {hostOsLabel}
                </span>
              </div>
              <div className="font-mono text-[11px] text-cyan-300/80">
                중심 항성 · ({origin[0].toFixed(0)}, {origin[1].toFixed(0)}, {origin[2].toFixed(0)})
              </div>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-2">
            <div className="rounded-lg border border-slate-800 bg-slate-900/60 p-2.5">
              <div className="text-[10px] uppercase tracking-wider text-slate-400">
                총 대역폭
              </div>
              <div className="font-mono text-sm font-semibold tabular-nums text-cyan-100 mt-0.5">
                {formatBytesPerSec(totalRate)}
              </div>
            </div>
            <div className="rounded-lg border border-slate-800 bg-slate-900/60 p-2.5">
              <div className="text-[10px] uppercase tracking-wider text-slate-400">
                초당 패킷
              </div>
              <div className="font-mono text-sm font-semibold tabular-nums text-cyan-100 mt-0.5">
                {formatPps(coreSummary.packetsPerSec)} PPS
              </div>
            </div>
            <div className="rounded-lg border border-slate-800 bg-slate-900/60 p-2.5">
              <div className="text-[10px] uppercase tracking-wider text-slate-400">
                Inbound
              </div>
              <div className="font-mono text-xs font-semibold tabular-nums text-emerald-300 mt-0.5">
                {formatBytesPerSec(coreSummary.bytesInPerSec)}
              </div>
            </div>
            <div className="rounded-lg border border-slate-800 bg-slate-900/60 p-2.5">
              <div className="text-[10px] uppercase tracking-wider text-slate-400">
                Outbound
              </div>
              <div className="font-mono text-xs font-semibold tabular-nums text-fuchsia-300 mt-0.5">
                {formatBytesPerSec(coreSummary.bytesOutPerSec)}
              </div>
            </div>
          </div>

          <div className="rounded-lg border border-slate-800/90 bg-slate-900/45 p-2.5 space-y-1.5 text-xs">
            {isLocalHost ? (
              <>
                <div className="flex items-center justify-between">
                  <span className="text-slate-400">캡처 엔진</span>
                  <span className="font-mono text-slate-200">
                    {status.mode === 'live'
                      ? 'Windows Raw Socket / ETW'
                      : `Mock (${status.preset})`}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-slate-400">바인딩 인터페이스</span>
                  <span className="font-mono text-slate-200">
                    {status.boundInterfaceIp ?? 'Virtual Loopback'}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-slate-400">실행 권한</span>
                  <span className="inline-flex items-center gap-1 font-mono text-slate-200">
                    {status.isAdmin ? (
                      <>
                        <ShieldCheck className="h-3.5 w-3.5 text-emerald-400" />
                        Administrator
                      </>
                    ) : (
                      'Standard User'
                    )}
                  </span>
                </div>
              </>
            ) : (
              <>
                <div className="flex items-center justify-between">
                  <span className="text-slate-400">전송 방식</span>
                  <span className="font-mono text-slate-200 uppercase">
                    {targetHost?.isDemo ? 'Demo Simulation' : targetHost?.transport}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-slate-400 shrink-0">호스트 IP</span>
                  <span className="font-mono text-slate-200 truncate">
                    {targetHost?.hostIps.join(', ') || '—'}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-slate-400">원격 제어</span>
                  <span className="font-mono text-slate-200">
                    {canControlHost ? 'Enabled' : 'Read-Only'}
                  </span>
                </div>
              </>
            )}
            <div className="flex items-center justify-between">
              <span className="text-slate-400">활성 궤도 노드</span>
              <span className="font-mono tabular-nums text-slate-200">
                {coreSummary.activeProcesses} 위성 / {coreSummary.activeRemoteStars} 별
              </span>
            </div>
          </div>

          {!isLocalHost && targetHost && (
            <>
              <button
                type="button"
                onClick={() => {
                  void openFileTransferForHost(targetHost.hostId);
                }}
                className="w-full inline-flex items-center justify-center gap-2 rounded-xl border border-cyan-400/55 bg-gradient-to-r from-cyan-500/20 via-sky-500/15 to-emerald-500/20 px-3 py-2.5 text-xs font-bold text-cyan-50 shadow-[0_0_18px_rgba(0,240,255,0.18)] transition hover:border-cyan-300/85 hover:from-cyan-500/30 hover:to-emerald-500/30"
              >
                <HardDriveUpload className="h-4 w-4 text-cyan-300 shrink-0" />
                <span>파일 탐색 & 전송</span>
              </button>

              <div className="rounded-xl border border-cyan-500/20 bg-slate-900/55 p-2.5 space-y-2">
              <div className="flex items-center justify-between">
                <span className="font-mono text-[10px] font-semibold uppercase tracking-wider text-cyan-200/80">
                  호스트 관리
                </span>
                <span className="font-mono text-[10px] text-slate-400 uppercase">
                  {targetHost.health}
                </span>
              </div>

              <div className="grid grid-cols-3 gap-1.5">
                {targetHost.health === 'connected' ||
                targetHost.health === 'connecting' ||
                targetHost.health === 'simulated' ? (
                  <button
                    type="button"
                    disabled={hostActionBusy !== null}
                    onClick={() => {
                      setHostActionError(null);
                      setHostActionBusy('disconnect');
                      void disconnectHost(targetHost.hostId)
                        .catch((err) => {
                          setHostActionError(err instanceof Error ? err.message : String(err));
                        })
                        .finally(() => {
                          setHostActionBusy(null);
                        });
                    }}
                    className="inline-flex items-center justify-center gap-1 rounded-lg border border-amber-500/35 bg-amber-500/10 px-2 py-1.5 text-[11px] font-semibold text-amber-100 hover:bg-amber-500/20 disabled:opacity-45 disabled:pointer-events-none transition"
                  >
                    <Unplug className="h-3.5 w-3.5 shrink-0" />
                    <span className="truncate">{hostActionBusy === 'disconnect' ? '해제 중...' : '연결 해제'}</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={hostActionBusy !== null}
                    onClick={() => {
                      setHostActionError(null);
                      if (
                        !targetHost.isDemo &&
                        targetHost.transport === 'ssh-tunnel' &&
                        targetHost.sshConfig?.authMode === 'password' &&
                        !targetHost.sshPasswordCached
                      ) {
                        setReconnectPwdOpen((prev) => !prev);
                        return;
                      }
                      setHostActionBusy('reconnect');
                      void connectHost(targetHost.hostId)
                        .catch((err) => {
                          setHostActionError(err instanceof Error ? err.message : String(err));
                        })
                        .finally(() => {
                          setHostActionBusy(null);
                        });
                    }}
                    className="inline-flex items-center justify-center gap-1 rounded-lg border border-emerald-500/35 bg-emerald-500/10 px-2 py-1.5 text-[11px] font-semibold text-emerald-100 hover:bg-emerald-500/20 disabled:opacity-45 disabled:pointer-events-none transition"
                  >
                    <RefreshCw className={`h-3.5 w-3.5 shrink-0 ${hostActionBusy === 'reconnect' ? 'animate-spin' : ''}`} />
                    <span className="truncate">{hostActionBusy === 'reconnect' ? '연결 중...' : '재연결'}</span>
                  </button>
                )}

                <button
                  type="button"
                  disabled={hostActionBusy !== null || Boolean(targetHost.isDemo)}
                  onClick={() => {
                    setHostActionError(null);
                    openHostEdit(targetHost.hostId);
                  }}
                  className="inline-flex items-center justify-center gap-1 rounded-lg border border-cyan-500/35 bg-cyan-500/10 px-2 py-1.5 text-[11px] font-semibold text-cyan-100 hover:bg-cyan-500/20 disabled:opacity-45 disabled:pointer-events-none transition"
                >
                  <Pencil className="h-3.5 w-3.5 shrink-0" />
                  <span>수정</span>
                </button>

                <button
                  type="button"
                  disabled={hostActionBusy !== null}
                  onClick={() => {
                    setHostActionError(null);
                    setConfirmDeleteHostOpen(true);
                  }}
                  className="inline-flex items-center justify-center gap-1 rounded-lg border border-rose-500/40 bg-rose-500/12 px-2 py-1.5 text-[11px] font-semibold text-rose-100 hover:bg-rose-500/25 disabled:opacity-45 disabled:pointer-events-none transition"
                >
                  <Trash2 className="h-3.5 w-3.5 shrink-0" />
                  <span>삭제</span>
                </button>
              </div>

              {reconnectPwdOpen && (
                <div className="rounded-lg border border-cyan-500/30 bg-slate-950/70 p-2 space-y-2">
                  <div className="text-[11px] text-cyan-200/90">
                    SSH 비밀번호를 입력해 재연결합니다.
                  </div>
                  <input
                    type="password"
                    value={reconnectPwdValue}
                    onChange={(e) => setReconnectPwdValue(e.target.value)}
                    placeholder="SSH 비밀번호"
                    className="w-full rounded-md border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs text-slate-100 focus:border-cyan-400 focus:outline-none"
                  />
                  <div className="flex items-center justify-end gap-1.5">
                    <button
                      type="button"
                      onClick={() => {
                        setReconnectPwdOpen(false);
                        setReconnectPwdValue('');
                      }}
                      className="rounded-md border border-slate-700 px-2 py-1 text-[11px] text-slate-300 hover:bg-slate-800 transition"
                    >
                      취소
                    </button>
                    <button
                      type="button"
                      disabled={!reconnectPwdValue.trim() || hostActionBusy !== null}
                      onClick={() => {
                        setHostActionError(null);
                        setHostActionBusy('reconnect');
                        void connectHost(targetHost.hostId, reconnectPwdValue)
                          .then(() => {
                            setReconnectPwdOpen(false);
                            setReconnectPwdValue('');
                          })
                          .catch((err) => {
                            setHostActionError(err instanceof Error ? err.message : String(err));
                          })
                          .finally(() => {
                            setHostActionBusy(null);
                          });
                      }}
                      className="rounded-md border border-emerald-400/50 bg-emerald-500/20 px-2.5 py-1 text-[11px] font-semibold text-emerald-100 hover:bg-emerald-500/30 disabled:opacity-45 transition"
                    >
                      연결
                    </button>
                  </div>
                </div>
              )}

              {hostActionError && (
                <div className="rounded-lg border border-rose-500/40 bg-rose-950/40 px-2.5 py-1.5 text-[11px] text-rose-200 break-words">
                  {hostActionError}
                </div>
              )}
            </div>
            </>
          )}
        </div>
      );
    }

    if (selectedNode.kind === 'process') {
      const pidNum = Number(selectedNode.id);
      const proc =
        (targetHostId === activeHostId
          ? processes.find((p) => String(p.pid) === selectedNode.id)
          : undefined) ?? sceneBuffer.satellites.get(satKey(targetHostId, pidNum));

      if (!proc) {
        if (lastKillResult && lastKillResult.pid === pidNum && lastKillResult.success) {
          return (
            <div className="rounded-xl border border-orange-500/40 bg-orange-950/35 p-3.5 text-xs text-orange-100 space-y-1.5">
              <div className="font-semibold text-orange-200">
                💥 {lastKillResult.processName ?? `PID ${pidNum}`} 위성 소멸 완료
              </div>
              <p className="text-[11px] text-orange-200/80 leading-relaxed">
                {lastKillResult.message}
              </p>
            </div>
          );
        }
        return (
          <div className="rounded-lg border border-slate-800 bg-slate-900/60 p-3 text-xs text-slate-300">
            프로세스 (PID {selectedNode.id})의 최근 패킷 활동이 만료되었거나 대기 중입니다.
          </div>
        );
      }

      const totalRate = Math.max(1, proc.bytesInPerSec + proc.bytesOutPerSec);
      const inboundPct = Math.round((proc.bytesInPerSec / totalRate) * 100);
      const killingPhase = targetHostId === activeHostId ? killingPids[proc.pid] : undefined;
      const isKilling = killingPhase === 'incoming' || killingPhase === 'impacting';
      const isProtectedPid =
        (targetHost?.os ?? 'windows') === 'windows'
          ? proc.pid === 0 || proc.pid === 4
          : proc.pid <= 1;
      const isArmed = armedPid === proc.pid && !isKilling && !isProtectedPid && canControlHost;
      const isFavProc = isFavoriteProcessName(favoriteProcesses, proc.name);

      return (
        <div className="space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2.5 min-w-0">
              <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-blue-400/50 bg-blue-500/20 text-blue-200 shadow-[0_0_16px_rgba(59,130,246,0.24)]">
                <Cpu className="h-4 w-4" />
              </span>
              <div className="min-w-0">
                <div className="truncate text-sm font-bold text-slate-100">
                  {proc.name}
                </div>
                <div className="flex items-center gap-1.5 font-mono text-[11px] text-blue-300/90 tabular-nums">
                  <span>PID {proc.pid}</span>
                  <span>·</span>
                  <span className="truncate">{targetHost?.label ?? targetHostId}</span>
                </div>
              </div>
            </div>
            <button
              type="button"
              onClick={() => toggleFavoriteProcess(proc.name)}
              aria-label={isFavProc ? '프로세스 즐겨찾기 해제' : '프로세스 즐겨찾기 추가'}
              title={isFavProc ? '즐겨찾기 해제' : '즐겨찾기 고정'}
              className={`shrink-0 rounded-lg border p-1.5 transition ${
                isFavProc
                  ? 'border-amber-400/60 bg-amber-500/20 text-amber-300 shadow-[0_0_12px_rgba(251,191,36,0.25)]'
                  : 'border-slate-700/80 bg-slate-900/70 text-slate-400 hover:border-amber-400/45 hover:text-amber-200'
              }`}
            >
              <Star className={`h-4 w-4 ${isFavProc ? 'fill-amber-400' : ''}`} />
            </button>
          </div>

          <div className="grid grid-cols-2 gap-2">
            <div className="rounded-lg border border-slate-800 bg-slate-900/60 p-2.5">
              <div className="flex items-center gap-1 text-[10px] uppercase tracking-wider text-slate-400">
                <ArrowDownLeft className="h-3 w-3 text-emerald-400" />
                Inbound
              </div>
              <div className="font-mono text-xs sm:text-sm font-semibold tabular-nums text-emerald-200 mt-0.5">
                {formatBytesPerSec(proc.bytesInPerSec)}
              </div>
            </div>
            <div className="rounded-lg border border-slate-800 bg-slate-900/60 p-2.5">
              <div className="flex items-center gap-1 text-[10px] uppercase tracking-wider text-slate-400">
                <ArrowUpRight className="h-3 w-3 text-fuchsia-400" />
                Outbound
              </div>
              <div className="font-mono text-xs sm:text-sm font-semibold tabular-nums text-fuchsia-200 mt-0.5">
                {formatBytesPerSec(proc.bytesOutPerSec)}
              </div>
            </div>
          </div>

          <div className="rounded-lg border border-slate-800/90 bg-slate-900/45 p-2.5 space-y-2">
            <div className="flex items-center justify-between text-[11px]">
              <span className="text-slate-400">In / Out 비율</span>
              <span className="font-mono tabular-nums text-slate-300">
                {inboundPct}% / {100 - inboundPct}%
              </span>
            </div>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-fuchsia-500/40">
              <div
                className="h-full bg-emerald-400 transition-all duration-300"
                style={{ width: `${inboundPct}%` }}
              />
            </div>
          </div>

          <div className="rounded-lg border border-slate-800/90 bg-slate-900/45 p-2.5 space-y-1.5 text-xs">
            <div className="flex items-center justify-between">
              <span className="text-slate-400">누적 전송량</span>
              <span className="font-mono tabular-nums text-slate-100">
                {formatTotalBytes(proc.totalBytes)}
              </span>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-slate-400">활성 연결 수</span>
              <span className="font-mono tabular-nums text-cyan-200">
                {proc.activeConnections} connections
              </span>
            </div>
          </div>

          {/* 2-Step Armed Planet Collision Termination */}
          {isReplay && isLocalHost ? (
            renderReplaySafetyCard()
          ) : (
            <div className="rounded-xl border border-rose-500/25 bg-rose-950/20 p-2.5 space-y-2">
              {!canControlHost ? (
                <button
                  type="button"
                  disabled
                  className="w-full inline-flex items-center justify-center gap-1.5 rounded-lg border border-slate-700/70 bg-slate-900/70 px-3 py-2 text-xs font-semibold text-slate-500 cursor-not-allowed"
                >
                  <ShieldAlert className="h-3.5 w-3.5" />
                  <span>원격 제어 비활성화됨 (--disable-control)</span>
                </button>
              ) : isProtectedPid ? (
                <button
                  type="button"
                  disabled
                  title="시스템 핵심 프로세스는 종료할 수 없습니다."
                  className="w-full inline-flex items-center justify-center gap-1.5 rounded-lg border border-slate-700/70 bg-slate-900/70 px-3 py-2 text-xs font-semibold text-slate-500 cursor-not-allowed"
                >
                  <ShieldAlert className="h-3.5 w-3.5" />
                  <span>시스템 보호 프로세스 (종료 불가)</span>
                </button>
              ) : isKilling ? (
                <button
                  type="button"
                  disabled
                  className="w-full inline-flex items-center justify-center gap-1.5 rounded-lg border border-orange-400/50 bg-orange-500/20 px-3 py-2 text-xs font-semibold text-orange-200 cursor-wait animate-pulse"
                >
                  <Flame className="h-3.5 w-3.5" />
                  <span>
                    {killingPhase === 'incoming'
                      ? '킬러 행성 충돌 궤도 접근 중...'
                      : '충돌 임팩트 및 프로세스 종료 중...'}
                  </span>
                </button>
              ) : isArmed ? (
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => {
                      setArmedPid(null);
                      void killProcess(proc.pid, proc.name, targetHostId);
                    }}
                    className="flex-1 inline-flex items-center justify-center gap-1.5 rounded-lg border border-rose-400/80 bg-rose-600/35 px-3 py-2 text-xs font-bold text-rose-50 shadow-[0_0_18px_rgba(244,63,94,0.45)] transition hover:bg-rose-600/55 animate-pulse"
                  >
                    <Flame className="h-3.5 w-3.5" />
                    <span>충돌 확인 — 행성 발사!</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setArmedPid(null)}
                    className="rounded-lg border border-slate-700/80 bg-slate-900/80 px-2.5 py-2 text-xs font-medium text-slate-300 transition hover:border-slate-500 hover:text-slate-100"
                  >
                    취소
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => setArmedPid(proc.pid)}
                  className="w-full inline-flex items-center justify-center gap-1.5 rounded-lg border border-rose-500/45 bg-rose-500/15 px-3 py-2 text-xs font-semibold text-rose-200 transition hover:border-rose-400/75 hover:bg-rose-500/25 hover:text-rose-100 hover:shadow-[0_0_14px_rgba(244,63,94,0.28)]"
                >
                  <Flame className="h-3.5 w-3.5" />
                  <span>행성 충돌로 종료</span>
                </button>
              )}

              <p className="text-[10px] leading-snug text-slate-400">
                {isProtectedPid
                  ? 'OS 커널/초기화 핵심 프로세스는 안전을 위해 비활성화됩니다.'
                  : !isLocalHost
                    ? targetHost?.simulated
                      ? `데모 은하(${targetHost.label}): 가상 위성만 소멸됩니다.`
                      : `원격 은하(${targetHost?.label ?? targetHostId}): 에이전트에 PID ${proc.pid} 종료를 요청합니다.`
                    : status.mode === 'live'
                      ? `실시간 모드: 실제 Windows 프로세스(PID ${proc.pid})에 종료 신호를 보냅니다.`
                      : '시뮬레이션 모드: 가상 위성만 행성 충돌로 소멸되며 실제 PC 프로세스에는 영향이 없습니다.'}
              </p>
            </div>
          )}
        </div>
      );
    }

    // Remote star / Black Hole inspector
    const remoteIp = selectedNode.id;
    const key = starKey(targetHostId, remoteIp);
    const blockedEntry = targetHostId === activeHostId ? blockedIps[remoteIp] : undefined;
    const bhRuntime = sceneBuffer.blackHoles.get(key);
    const star =
      (targetHostId === activeHostId
        ? remoteStars.find((s) => s.ip === remoteIp)
        : undefined) ?? sceneBuffer.remoteStars.get(key);
    const cachedHostname = sceneBuffer.hostnames.get(remoteIp) ?? null;
    const isFavRemote = favoriteRemotes.includes(remoteIp);

    const isActiveBlackHole =
      Boolean(blockedEntry) || Boolean(bhRuntime && bhRuntime.dissolvingAtSec === null);

    if (isActiveBlackHole) {
      const hostname =
        blockedEntry?.hostname ?? bhRuntime?.hostname ?? cachedHostname;
      const subnetGroup =
        blockedEntry?.subnetGroup ?? bhRuntime?.subnetGroup ?? '0.0.0.0/16';
      const primaryProtocol =
        blockedEntry?.primaryProtocol ?? bhRuntime?.primaryProtocol ?? 'TCP';
      const protoMeta = PROTOCOL_META[primaryProtocol];
      const absorbedPackets = Math.max(
        blockedEntry?.absorbedPackets ?? 0,
        bhRuntime?.absorbedPackets ?? 0,
      );
      const blockedAtMs =
        blockedEntry?.blockedAtMs ?? bhRuntime?.blockedAtMs ?? nowTickMs;
      const isSimulated =
        blockedEntry?.simulated ?? bhRuntime?.simulated ?? status.mode === 'simulation';
      const isDissolving =
        targetHostId === activeHostId && blockingIps[remoteIp] === 'dissolving';

      return (
        <div className="space-y-3">
          <div className="flex items-start justify-between gap-2">
            <div className="flex items-start gap-2.5 min-w-0">
              <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-amber-400/60 bg-gradient-to-br from-slate-950 via-violet-950/90 to-amber-950/80 text-amber-300 shadow-[0_0_18px_rgba(251,146,60,0.3)]">
                <Disc3
                  className="h-4 w-4 animate-spin"
                  style={{ animationDuration: '5s' }}
                />
              </span>
              <div className="min-w-0">
                <div className="truncate font-mono text-sm font-bold text-amber-100">
                  {remoteIp}
                </div>
                <div className="truncate text-[11px] text-amber-200/80">
                  {hostname ?? '블랙홀 격리 대상 · rDNS 미확인'}
                </div>
              </div>
            </div>
            <button
              type="button"
              onClick={() => toggleFavoriteRemote(remoteIp)}
              aria-label={isFavRemote ? '원격 별 즐겨찾기 해제' : '원격 별 즐겨찾기 추가'}
              title={isFavRemote ? '즐겨찾기 해제' : '즐겨찾기 고정'}
              className={`shrink-0 rounded-lg border p-1.5 transition ${
                isFavRemote
                  ? 'border-amber-400/60 bg-amber-500/20 text-amber-300 shadow-[0_0_12px_rgba(251,191,36,0.25)]'
                  : 'border-slate-700/80 bg-slate-900/70 text-slate-400 hover:border-amber-400/45 hover:text-amber-200'
              }`}
            >
              <Star className={`h-4 w-4 ${isFavRemote ? 'fill-amber-400' : ''}`} />
            </button>
          </div>

          {/* Active Black Hole Status Card */}
          <div className="rounded-xl border border-amber-500/45 bg-gradient-to-b from-violet-950/45 via-slate-950/80 to-amber-950/30 p-3 space-y-2.5 shadow-[0_0_20px_rgba(249,115,22,0.14)]">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 rounded-full border border-amber-400/50 bg-amber-500/20 px-2 py-0.5 text-[11px] font-semibold text-amber-100">
                <span className="h-2 w-2 rounded-full bg-amber-400 shadow-[0_0_8px_#fbbf24] animate-pulse" />
                블랙홀 차단 활성
              </span>
              <span
                className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${
                  isSimulated
                    ? 'border-cyan-400/40 bg-cyan-500/15 text-cyan-200'
                    : 'border-violet-400/45 bg-violet-500/20 text-violet-200'
                }`}
              >
                {isSimulated ? 'SIM 가상' : 'LIVE 방화벽'}
              </span>
            </div>

            <div className="grid grid-cols-2 gap-2">
              <div className="rounded-lg border border-amber-500/25 bg-slate-950/75 p-2">
                <div className="text-[10px] uppercase tracking-wider text-amber-200/70">
                  흡수된 패킷
                </div>
                <div className="font-mono text-sm font-bold tabular-nums text-amber-200 mt-0.5">
                  {absorbedPackets.toLocaleString()} pkts
                </div>
              </div>
              <div className="rounded-lg border border-violet-500/25 bg-slate-950/75 p-2">
                <div className="text-[10px] uppercase tracking-wider text-violet-200/70">
                  차단 경과
                </div>
                <div className="font-mono text-sm font-semibold tabular-nums text-violet-100 mt-0.5">
                  {formatElapsedDuration(blockedAtMs, nowTickMs)}
                </div>
              </div>
            </div>

            {isReplay && isLocalHost ? (
              renderReplaySafetyCard()
            ) : (
              <>
                <button
                  type="button"
                  disabled={isDissolving || !canControlHost}
                  onClick={() => {
                    void unblockRemoteIp(remoteIp, targetHostId);
                  }}
                  className={`w-full inline-flex items-center justify-center gap-1.5 rounded-lg border px-3 py-2 text-xs font-semibold transition ${
                    isDissolving
                      ? 'border-cyan-400/50 bg-cyan-500/20 text-cyan-200 cursor-wait animate-pulse'
                      : !canControlHost
                        ? 'border-slate-700/70 bg-slate-900/70 text-slate-500 cursor-not-allowed'
                        : 'border-cyan-400/55 bg-cyan-500/15 text-cyan-100 hover:border-cyan-300/85 hover:bg-cyan-500/25 hover:shadow-[0_0_16px_rgba(34,211,238,0.28)]'
                  }`}
                >
                  <ShieldOff className="h-3.5 w-3.5" />
                  <span>
                    {isDissolving
                      ? '블랙홀 소멸 및 복원 중...'
                      : '블랙홀 소멸 (차단 해제)'}
                  </span>
                </button>

                <p className="text-[10px] leading-snug text-slate-400">
                  {isSimulated
                    ? '시뮬레이션 모드: 해제 시 화이트홀 복원 펄스와 함께 정상 항성 궤도로 복귀합니다.'
                    : '실시간 모드: 해제 시 호스트 방화벽 차단 규칙이 즉시 제거됩니다.'}
                </p>
              </>
            )}
          </div>

          <div className="rounded-lg border border-slate-800/90 bg-slate-900/45 p-2.5 space-y-1.5 text-xs">
            <div className="flex items-center justify-between gap-2">
              <span className="text-slate-400 shrink-0">주요 프로토콜</span>
              <span
                className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 font-mono text-[10px] font-semibold ${protoMeta.badgeClass}`}
              >
                <span className={`h-1.5 w-1.5 rounded-full ${protoMeta.dotClass}`} />
                {protoMeta.label}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-slate-400 shrink-0">/16 서브넷 클러스터</span>
              <span className="font-mono text-cyan-200 truncate">
                {subnetGroup}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-slate-400 shrink-0">rDNS 호스트명</span>
              <span
                className="font-mono text-[11px] text-slate-200 truncate max-w-[170px]"
                title={hostname ?? '없음'}
              >
                {hostname ?? '—'}
              </span>
            </div>
          </div>
        </div>
      );
    }

    if (!star) {
      return (
        <div className="space-y-3">
          <div className="flex items-center justify-between gap-2 rounded-lg border border-slate-800 bg-slate-900/60 p-3 text-xs text-slate-300">
            <div className="min-w-0">
              <div className="font-mono font-semibold text-slate-100 truncate">
                {remoteIp}
              </div>
              <p className="text-[11px] text-slate-400 mt-1">
                원격 항성의 최근 트래픽 TTL이 만료되었거나 대기 중입니다.
              </p>
            </div>
            <button
              type="button"
              onClick={() => toggleFavoriteRemote(remoteIp)}
              aria-label={isFavRemote ? '원격 별 즐겨찾기 해제' : '원격 별 즐겨찾기 추가'}
              title={isFavRemote ? '즐겨찾기 해제' : '즐겨찾기 고정'}
              className={`shrink-0 rounded-lg border p-1.5 transition ${
                isFavRemote
                  ? 'border-amber-400/60 bg-amber-500/20 text-amber-300'
                  : 'border-slate-700/80 bg-slate-900/70 text-slate-400 hover:border-amber-400/45 hover:text-amber-200'
              }`}
            >
              <Star className={`h-4 w-4 ${isFavRemote ? 'fill-amber-400' : ''}`} />
            </button>
          </div>
        </div>
      );
    }

    const hostname = star.hostname ?? cachedHostname;
    const protoMeta = PROTOCOL_META[star.primaryProtocol];
    const ipProtection = classifyIpProtection(
      star.ip,
      isLocalHost ? status.boundInterfaceIp : targetHost?.hostIps[0],
    );
    const isProtectedIp = ipProtection.level === 'protected';
    const isWarningIp = ipProtection.level === 'warning';
    const isCollapsing =
      targetHostId === activeHostId && blockingIps[star.ip] === 'collapsing';
    const isBlockArmed =
      armedIp === star.ip && !isCollapsing && !isProtectedIp && canControlHost;

    return (
      <div className="space-y-3">
        <div className="flex items-start justify-between gap-2">
          <div className="flex items-start gap-2.5 min-w-0">
            <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-amber-400/45 bg-amber-500/15 text-amber-200 shadow-[0_0_16px_rgba(250,204,21,0.2)]">
              <Globe className="h-4 w-4" />
            </span>
            <div className="min-w-0">
              <div className="truncate font-mono text-sm font-bold text-slate-100">
                {star.ip}
              </div>
              <div className="truncate text-[11px] text-slate-300">
                {hostname ?? 'rDNS 역방향 호스트 미확인'}
              </div>
            </div>
          </div>
          <button
            type="button"
            onClick={() => toggleFavoriteRemote(star.ip)}
            aria-label={isFavRemote ? '원격 별 즐겨찾기 해제' : '원격 별 즐겨찾기 추가'}
            title={isFavRemote ? '즐겨찾기 해제' : '즐겨찾기 고정'}
            className={`shrink-0 rounded-lg border p-1.5 transition ${
              isFavRemote
                ? 'border-amber-400/60 bg-amber-500/20 text-amber-300 shadow-[0_0_12px_rgba(251,191,36,0.25)]'
                : 'border-slate-700/80 bg-slate-900/70 text-slate-400 hover:border-amber-400/45 hover:text-amber-200'
            }`}
          >
            <Star className={`h-4 w-4 ${isFavRemote ? 'fill-amber-400' : ''}`} />
          </button>
        </div>

        <div className="flex items-center justify-between rounded-lg border border-slate-800 bg-slate-900/60 px-2.5 py-2">
          <span className="text-[11px] text-slate-400">주요 프로토콜</span>
          <span
            className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 font-mono text-[11px] font-semibold ${protoMeta.badgeClass}`}
          >
            <span className={`h-2 w-2 rounded-full ${protoMeta.dotClass}`} />
            {protoMeta.label}
          </span>
        </div>

        <div className="grid grid-cols-2 gap-2">
          <div className="rounded-lg border border-slate-800 bg-slate-900/60 p-2.5">
            <div className="text-[10px] uppercase tracking-wider text-slate-400">
              현재 처리량
            </div>
            <div className="font-mono text-xs sm:text-sm font-semibold tabular-nums text-cyan-100 mt-0.5">
              {formatBytesPerSec(star.bytesPerSec)}
            </div>
          </div>
          <div className="rounded-lg border border-slate-800 bg-slate-900/60 p-2.5">
            <div className="text-[10px] uppercase tracking-wider text-slate-400">
              누적 패킷
            </div>
            <div className="font-mono text-xs sm:text-sm font-semibold tabular-nums text-slate-100 mt-0.5">
              {star.packetCount.toLocaleString()} pkts
            </div>
          </div>
        </div>

        <div className="rounded-lg border border-slate-800/90 bg-slate-900/45 p-2.5 space-y-1.5 text-xs">
          <div className="flex items-center justify-between gap-2">
            <span className="text-slate-400 shrink-0">/16 서브넷 클러스터</span>
            <span className="font-mono text-cyan-200 truncate">
              {star.subnetGroup}
            </span>
          </div>
          <div className="flex items-center justify-between gap-2">
            <span className="text-slate-400 shrink-0">누적 트래픽</span>
            <span className="font-mono tabular-nums text-slate-100">
              {formatTotalBytes(star.totalBytes)}
            </span>
          </div>
          <div className="flex items-center justify-between gap-2">
            <span className="text-slate-400 shrink-0">rDNS 호스트명</span>
            <span
              className="font-mono text-[11px] text-slate-200 truncate max-w-[170px]"
              title={hostname ?? '없음'}
            >
              {hostname ?? '—'}
            </span>
          </div>
        </div>

        {/* File Transfer Shortcut for Registered Host IP or Quick Register */}
        {(() => {
          const matchedHost = hosts.find(
            (h) => h.hostId !== LOCAL_HOST_ID && h.hostIps.includes(star.ip),
          );
          if (matchedHost) {
            return (
              <button
                type="button"
                onClick={() => {
                  void openFileTransferForHost(matchedHost.hostId);
                }}
                className="w-full inline-flex items-center justify-center gap-1.5 rounded-xl border border-cyan-400/55 bg-gradient-to-r from-cyan-500/20 to-emerald-500/20 px-3 py-2 text-xs font-semibold text-cyan-50 shadow-[0_0_16px_rgba(0,240,255,0.16)] transition hover:border-cyan-300/80 hover:from-cyan-500/30 hover:to-emerald-500/30"
              >
                <HardDriveUpload className="h-3.5 w-3.5 text-cyan-300 shrink-0" />
                <span className="truncate">파일 탐색 · {matchedHost.label}</span>
              </button>
            );
          }
          return (
            <button
              type="button"
              onClick={() => setHostRegisterOpen(true)}
              className="w-full inline-flex items-center justify-center gap-1.5 rounded-xl border border-slate-700/80 bg-slate-900/65 px-3 py-2 text-xs font-medium text-slate-200 transition hover:border-cyan-400/55 hover:bg-cyan-500/15 hover:text-cyan-100"
            >
              <Server className="h-3.5 w-3.5 text-cyan-300 shrink-0" />
              <span>원격 호스트로 등록하여 파일 전송</span>
            </button>
          );
        })()}

        {/* 2-Step Armed Black Hole IP Block */}
        {isReplay && isLocalHost ? (
          renderReplaySafetyCard()
        ) : (
          <div className="rounded-xl border border-amber-500/30 bg-violet-950/20 p-2.5 space-y-2">
            {isWarningIp && ipProtection.reason && (
              <div className="flex items-start gap-2 rounded-lg border border-amber-400/40 bg-amber-500/10 px-2.5 py-2 text-[11px] text-amber-100">
                <AlertTriangle className="h-3.5 w-3.5 text-amber-300 shrink-0 mt-0.5" />
                <span className="leading-snug">{ipProtection.reason}</span>
              </div>
            )}

            {!canControlHost ? (
              <button
                type="button"
                disabled
                className="w-full inline-flex items-center justify-center gap-1.5 rounded-lg border border-slate-700/70 bg-slate-900/70 px-3 py-2 text-xs font-semibold text-slate-500 cursor-not-allowed"
              >
                <ShieldAlert className="h-3.5 w-3.5" />
                <span>원격 제어 비활성화됨 (--disable-control)</span>
              </button>
            ) : isProtectedIp ? (
              <button
                type="button"
                disabled
                title={ipProtection.reason ?? '보호된 IP는 차단할 수 없습니다.'}
                className="w-full inline-flex items-center justify-center gap-1.5 rounded-lg border border-slate-700/70 bg-slate-900/70 px-3 py-2 text-xs font-semibold text-slate-500 cursor-not-allowed"
              >
                <ShieldAlert className="h-3.5 w-3.5" />
                <span>보호된 IP (차단 불가)</span>
              </button>
            ) : isCollapsing ? (
              <button
                type="button"
                disabled
                className="w-full inline-flex items-center justify-center gap-1.5 rounded-lg border border-amber-400/55 bg-amber-500/20 px-3 py-2 text-xs font-semibold text-amber-100 cursor-wait animate-pulse"
              >
                <Disc3 className="h-3.5 w-3.5 animate-spin" />
                <span>중력 붕괴 — 블랙홀 생성 중...</span>
              </button>
            ) : isBlockArmed ? (
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => {
                    setArmedIp(null);
                    void blockRemoteIp(star.ip, {
                      hostname,
                      subnetGroup: star.subnetGroup,
                      primaryProtocol: star.primaryProtocol,
                      hostId: targetHostId,
                    });
                  }}
                  className="flex-1 inline-flex items-center justify-center gap-1.5 rounded-lg border border-amber-400/80 bg-gradient-to-r from-violet-600/45 to-amber-600/45 px-3 py-2 text-xs font-bold text-amber-50 shadow-[0_0_18px_rgba(249,115,22,0.45)] transition hover:from-violet-600/65 hover:to-amber-600/65 animate-pulse"
                >
                  <Disc3 className="h-3.5 w-3.5" />
                  <span>차단 확인 — 블랙홀 생성!</span>
                </button>
                <button
                  type="button"
                  onClick={() => setArmedIp(null)}
                  className="rounded-lg border border-slate-700/80 bg-slate-900/80 px-2.5 py-2 text-xs font-medium text-slate-300 transition hover:border-slate-500 hover:text-slate-100"
                >
                  취소
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setArmedIp(star.ip)}
                className="w-full inline-flex items-center justify-center gap-1.5 rounded-lg border border-amber-500/45 bg-amber-500/15 px-3 py-2 text-xs font-semibold text-amber-100 transition hover:border-amber-400/80 hover:bg-amber-500/25 hover:text-amber-50 hover:shadow-[0_0_14px_rgba(249,115,22,0.28)]"
              >
                <Disc3 className="h-3.5 w-3.5" />
                <span>블랙홀로 IP 차단</span>
              </button>
            )}

            <p className="text-[10px] leading-snug text-slate-400">
              {isProtectedIp
                ? ipProtection.reason
                : !isLocalHost
                  ? targetHost?.simulated
                    ? `데모 은하(${targetHost.label}): 가상 블랙홀로 패킷 흡수를 시뮬레이션합니다.`
                    : `원격 은하(${targetHost?.label ?? targetHostId}): 에이전트에 방화벽 차단을 요청합니다.`
                  : status.mode === 'live'
                    ? status.isAdmin
                      ? '실시간 모드: Windows 방화벽 인/아웃바운드 규칙으로 차단하며 앱 종료 시 자동 원복됩니다.'
                      : '실시간 모드: Windows 방화벽 차단에는 관리자 권한이 필요합니다. (차단 규칙은 앱 종료 시 자동 원복)'
                    : '시뮬레이션 모드: 실제 Windows 방화벽은 변경하지 않으며, 가상 블랙홀을 생성해 패킷 흡수를 시뮬레이션합니다.'}
            </p>
          </div>
        )}
      </div>
    );
  };

  return (
    <aside
      className={`pointer-events-auto w-80 lg:w-[340px] max-h-full flex flex-col rounded-2xl bg-slate-950/75 backdrop-blur-md border border-cyan-500/25 shadow-[0_0_25px_rgba(0,240,255,0.12)] overflow-hidden transition-all duration-200 ${
        entered ? 'translate-x-0 opacity-100' : 'translate-x-6 opacity-0'
      }`}
    >
      <div className="flex items-center justify-between px-3.5 py-2.5 border-b border-cyan-500/15">
        <div className="flex items-center gap-2 min-w-0">
          <Compass className="h-3.5 w-3.5 text-cyan-300 shrink-0" />
          <span className="font-mono text-xs font-semibold tracking-wider uppercase text-cyan-100 truncate">
            노드 인스펙터
          </span>
          {targetHost && (
            <span
              className={`shrink-0 rounded border px-1.5 py-0.2 font-mono text-[9px] font-bold ${hostOsBadgeClass}`}
            >
              {targetHost.label} · {hostOsLabel}
            </span>
          )}
          {isReplay && isLocalHost && (
            <span className="shrink-0 rounded-full border border-violet-400/50 bg-violet-500/20 px-2 py-0.5 font-mono text-[10px] font-semibold text-violet-200">
              REPLAY 스냅샷
            </span>
          )}
        </div>
        <button
          type="button"
          onClick={() => selectNode(null)}
          aria-label="노드 인스펙터 닫기"
          className="rounded-md p-1 text-slate-400 hover:bg-slate-800/70 hover:text-cyan-200 transition"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="grid grid-cols-2 gap-1.5 px-3.5 py-2 border-b border-slate-800/80 bg-slate-950/60 shrink-0">
        <button
          type="button"
          onClick={() => setActiveTab('overview')}
          className={`flex items-center justify-center gap-1.5 rounded-lg border px-2 py-1.5 font-mono text-[11px] font-semibold transition ${
            activeTab === 'overview'
              ? 'border-cyan-400/60 bg-cyan-500/15 text-cyan-100 shadow-[0_0_10px_rgba(0,240,255,0.16)]'
              : 'border-transparent bg-slate-900/50 text-slate-400 hover:bg-slate-900 hover:text-slate-200'
          }`}
        >
          <Compass className="h-3.5 w-3.5 shrink-0" />
          <span>개요</span>
        </button>
        <button
          type="button"
          onClick={() => setActiveTab('topology')}
          className={`flex items-center justify-center gap-1.5 rounded-lg border px-2 py-1.5 font-mono text-[11px] font-semibold transition ${
            activeTab === 'topology'
              ? 'border-cyan-400/60 bg-cyan-500/15 text-cyan-100 shadow-[0_0_10px_rgba(0,240,255,0.16)]'
              : 'border-transparent bg-slate-900/50 text-slate-400 hover:bg-slate-900 hover:text-slate-200'
          }`}
        >
          <Network className="h-3.5 w-3.5 shrink-0" />
          <span>토폴로지</span>
        </button>
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto cosmos-scrollbar p-3.5">
        {activeTab === 'topology' && topologyGraph ? (
          <TopologyTab
            graph={topologyGraph}
            focusMode={topologyFocusMode}
            onToggleFocusMode={toggleTopologyFocusMode}
            onSelectNode={handleTopologySelectNode}
            onSelectSubnet={handleTopologySelectSubnet}
            viewMode={topologyViewMode}
            onChangeViewMode={setTopologyViewMode}
            floatingOpen={topologyFloatingOpen}
            onOpenFloating={() => setTopologyFloatingOpen(true)}
          />
        ) : (
          renderBody()
        )}
      </div>

      {confirmDeleteHostOpen && targetHost && !isLocalHost && (
        <DeleteHostConfirmModal
          hostLabel={targetHost.label}
          busy={hostActionBusy === 'delete'}
          onCancel={() => setConfirmDeleteHostOpen(false)}
          onConfirm={() => {
            setHostActionError(null);
            setHostActionBusy('delete');
            void removeHost(targetHost.hostId)
              .then(() => {
                setConfirmDeleteHostOpen(false);
                selectNode(null);
              })
              .catch((err) => {
                setConfirmDeleteHostOpen(false);
                setHostActionError(err instanceof Error ? err.message : String(err));
              })
              .finally(() => {
                setHostActionBusy(null);
              });
          }}
        />
      )}
    </aside>
  );
}
