import { useMemo, useState } from 'react';
import {
  ChevronDown,
  ChevronUp,
  Cpu,
  Disc3,
  Filter,
  Globe,
  GripVertical,
  Search,
  Server,
  ShieldOff,
  Sparkles,
  Star,
  X,
} from 'lucide-react';
import {
  LOCAL_HOST_ID,
  type HostConnectionHealth,
  type HostInfoDto,
} from '../types/network';
import { sceneBuffer, starKey } from '../store/ringBuffer';
import { usePrismStore } from '../store/usePrismStore';
import {
  formatBytesPerSec,
  isFavoriteProcessName,
  PROTOCOL_META,
  PROTOCOL_ORDER,
} from './hudUtils';
import { RESIZE_EDGE_CURSOR, useDraggablePanel } from './useDraggablePanel';

function getHostHealthDotClass(health: HostConnectionHealth): string {
  switch (health) {
    case 'connected':
      return 'bg-emerald-400 shadow-[0_0_8px_#34d399]';
    case 'simulated':
      return 'bg-cyan-400 shadow-[0_0_8px_#22d3ee]';
    case 'connecting':
      return 'bg-amber-400 shadow-[0_0_8px_#fbbf24] animate-pulse';
    case 'auth-failed':
    case 'error':
      return 'bg-rose-400 shadow-[0_0_8px_#fb7185]';
    case 'disconnected':
    default:
      return 'bg-slate-500';
  }
}

function getHostHealthBadge(host: HostInfoDto): { text: string; className: string } {
  switch (host.health) {
    case 'connected':
      return {
        text: '연결됨',
        className: 'border-emerald-400/40 bg-emerald-500/15 text-emerald-200',
      };
    case 'simulated':
      return {
        text: '시뮬레이션',
        className: 'border-cyan-400/40 bg-cyan-500/15 text-cyan-200',
      };
    case 'connecting':
      return {
        text: '연결 중',
        className: 'border-amber-400/45 bg-amber-500/15 text-amber-200',
      };
    case 'auth-failed':
      return {
        text: '인증 실패',
        className: 'border-rose-400/45 bg-rose-500/15 text-rose-200',
      };
    case 'error':
      return {
        text: '오류',
        className: 'border-rose-400/45 bg-rose-500/15 text-rose-200',
      };
    case 'disconnected':
    default:
      return {
        text: '연결 끊김',
        className: 'border-slate-600/60 bg-slate-800/70 text-slate-300',
      };
  }
}

function getHostOsBadge(os: HostInfoDto['os']): { text: string; className: string } {
  if (os === 'linux') {
    return {
      text: 'LINUX',
      className: 'border-emerald-400/40 bg-emerald-500/15 text-emerald-300',
    };
  }
  return {
    text: 'WIN',
    className: 'border-sky-400/40 bg-sky-500/15 text-sky-300',
  };
}

function formatOriginCoords(origin: [number, number, number]): string {
  const x = Math.round(origin[0]) || 0;
  const y = Math.round(origin[1]) || 0;
  const z = Math.round(origin[2]) || 0;
  return `(${x}, ${y}, ${z})`;
}

export function FilterPanel(): JSX.Element | null {
  const hosts = usePrismStore((s) => s.hosts);
  const activeHostId = usePrismStore((s) => s.activeHostId);
  const viewMode = usePrismStore((s) => s.viewMode);
  const filterPanelOpen = usePrismStore((s) => s.filterPanelOpen);
  const setFilterPanelOpen = usePrismStore((s) => s.setFilterPanelOpen);
  const protocolFilter = usePrismStore((s) => s.protocolFilter);
  const toggleProtocol = usePrismStore((s) => s.toggleProtocol);
  const processSearch = usePrismStore((s) => s.processSearch);
  const setProcessSearch = usePrismStore((s) => s.setProcessSearch);
  const processes = usePrismStore((s) => s.processes);
  const remoteStars = usePrismStore((s) => s.remoteStars);
  const blockedIps = usePrismStore((s) => s.blockedIps);
  const blockingIps = usePrismStore((s) => s.blockingIps);
  const unblockRemoteIp = usePrismStore((s) => s.unblockRemoteIp);
  const favoriteProcesses = usePrismStore((s) => s.favoriteProcesses);
  const favoriteRemotes = usePrismStore((s) => s.favoriteRemotes);
  const toggleFavoriteProcess = usePrismStore((s) => s.toggleFavoriteProcess);
  const toggleFavoriteRemote = usePrismStore((s) => s.toggleFavoriteRemote);
  const selectedNode = usePrismStore((s) => s.selectedNode);
  const selectNode = usePrismStore((s) => s.selectNode);

  const [collapsed, setCollapsed] = useState(false);

  const {
    panelRef,
    isFloating,
    isDragging,
    isResizing,
    activeResizeEdge,
    panelStyle,
    dragHandleProps,
    getResizeHandleProps,
    bringToFront,
  } = useDraggablePanel('filterPanel', {
    minExpandedHeight: collapsed ? 0 : 220,
    isCollapsed: collapsed,
    resizeBounds: {
      minWidth: 260,
      maxWidth: 520,
      minHeight: 220,
    },
  });

  const activeHost = hosts.find((h) => h.hostId === activeHostId) ?? hosts[0];
  const resolvedHostId = activeHost?.hostId ?? activeHostId ?? LOCAL_HOST_ID;
  const isLocalHost = resolvedHostId === LOCAL_HOST_ID;
  const activeHostLabel = activeHost?.label ?? 'My PC';
  const activeHostOs = activeHost?.os ?? 'windows';
  const activeHostHealth: HostConnectionHealth = activeHost?.health ?? 'connected';
  const activeOrigin: [number, number, number] = activeHost?.galaxyOrigin ?? [0, 0, 0];
  const isRemoteOffline =
    !isLocalHost &&
    (activeHostHealth === 'disconnected' ||
      activeHostHealth === 'error' ||
      activeHostHealth === 'auth-failed');
  const osBadge = getHostOsBadge(activeHostOs);
  const healthBadge = activeHost ? getHostHealthBadge(activeHost) : null;
  const isCoreSelected =
    selectedNode?.kind === 'core' &&
    (selectedNode.hostId ?? activeHostId) === resolvedHostId;

  const normalizedQuery = processSearch.trim().toLowerCase();
  const hasDisabledProtocol = PROTOCOL_ORDER.some((p) => !protocolFilter[p]);
  const hasFavorites = favoriteProcesses.length > 0 || favoriteRemotes.length > 0;

  const blockedList = useMemo(() => {
    return Object.values(blockedIps).sort((a, b) => b.blockedAtMs - a.blockedAtMs);
  }, [blockedIps]);

  const enableAllProtocols = () => {
    for (const proto of PROTOCOL_ORDER) {
      if (!protocolFilter[proto]) {
        toggleProtocol(proto);
      }
    }
  };

  const filteredProcesses = useMemo(() => {
    return [...processes]
      .filter((proc) => {
        if (!normalizedQuery) {
          return true;
        }
        return (
          proc.name.toLowerCase().includes(normalizedQuery) ||
          String(proc.pid).includes(normalizedQuery)
        );
      })
      .sort((a, b) => {
        const favA = isFavoriteProcessName(favoriteProcesses, a.name) ? 1 : 0;
        const favB = isFavoriteProcessName(favoriteProcesses, b.name) ? 1 : 0;
        if (favA !== favB) return favB - favA;
        return (
          b.bytesInPerSec + b.bytesOutPerSec - (a.bytesInPerSec + a.bytesOutPerSec)
        );
      })
      .slice(0, 8);
  }, [processes, normalizedQuery, favoriteProcesses]);

  const filteredStars = useMemo(() => {
    return [...remoteStars]
      .filter((star) => protocolFilter[star.primaryProtocol])
      .filter((star) => {
        if (!normalizedQuery) {
          return true;
        }
        return (
          star.ip.toLowerCase().includes(normalizedQuery) ||
          (star.hostname?.toLowerCase().includes(normalizedQuery) ?? false) ||
          star.subnetGroup.toLowerCase().includes(normalizedQuery)
        );
      })
      .sort((a, b) => {
        const favA = favoriteRemotes.includes(a.ip) ? 1 : 0;
        const favB = favoriteRemotes.includes(b.ip) ? 1 : 0;
        if (favA !== favB) return favB - favA;
        return b.bytesPerSec - a.bytesPerSec;
      })
      .slice(0, 8);
  }, [remoteStars, protocolFilter, normalizedQuery, favoriteRemotes]);

  const processEmptyMessage = useMemo(() => {
    if (!isLocalHost && processes.length === 0) {
      if (activeHostHealth === 'connecting') {
        return `${activeHostLabel} 은하에 연결 중입니다. 에이전트 스트림을 대기하고 있습니다...`;
      }
      if (activeHostHealth === 'auth-failed') {
        return `${activeHostLabel} 인증에 실패했습니다. Manage Galaxies에서 연결 정보를 확인하세요.`;
      }
      if (activeHostHealth === 'error') {
        return `${activeHostLabel} 연결 오류가 발생했습니다.${activeHost?.message ? ` (${activeHost.message})` : ''}`;
      }
      if (activeHostHealth === 'disconnected') {
        return `${activeHostLabel} 은하가 오프라인 상태입니다. Manage Galaxies에서 연결을 시작하세요.`;
      }
      return `${activeHostLabel}에서 수신된 활성 프로세스가 아직 없습니다.`;
    }
    return '일치하는 활성 프로세스가 없습니다.';
  }, [isLocalHost, processes.length, activeHostHealth, activeHostLabel, activeHost?.message]);

  const starEmptyMessage = useMemo(() => {
    if (!isLocalHost && remoteStars.length === 0) {
      if (activeHostHealth === 'connecting') {
        return `${activeHostLabel} 은하에 연결 중입니다. 원격 항성 데이터를 대기하고 있습니다...`;
      }
      if (activeHostHealth === 'auth-failed') {
        return `${activeHostLabel} 인증 실패로 원격 항성을 수신할 수 없습니다.`;
      }
      if (activeHostHealth === 'error') {
        return `${activeHostLabel} 연결 오류로 원격 항성을 불러올 수 없습니다.`;
      }
      if (activeHostHealth === 'disconnected') {
        return `${activeHostLabel} 은하가 오프라인 상태입니다. 연결 후 원격 항성이 표시됩니다.`;
      }
      return `${activeHostLabel}에서 관측된 원격 항성이 아직 없습니다.`;
    }
    return '표시할 원격 항성이 없습니다.';
  }, [isLocalHost, remoteStars.length, activeHostHealth, activeHostLabel]);

  if (!filterPanelOpen) {
    return null;
  }

  const hasCustomWidth = panelStyle?.width !== undefined;
  const hasCustomHeight = panelStyle?.height !== undefined;

  return (
    <aside
      ref={panelRef}
      style={panelStyle}
      onWheel={(e) => e.stopPropagation()}
      onPointerDown={bringToFront}
      aria-label="프리즘 필터 및 워프"
      className={`${isFloating ? '' : 'relative '}pointer-events-auto ${
        hasCustomWidth ? '' : 'w-72 lg:w-80 '
      }${
        isFloating || hasCustomHeight ? '' : 'max-h-full '
      }flex flex-col rounded-2xl bg-slate-950/70 backdrop-blur-md border ${
        isDragging || isResizing
          ? 'border-cyan-300/70 shadow-[0_0_34px_rgba(0,240,255,0.22)]'
          : 'border-cyan-500/20 shadow-[0_0_25px_rgba(0,240,255,0.08)]'
      }`}
    >
      <div className="flex-1 min-h-0 flex flex-col overflow-hidden rounded-[15px]">
        {/* Header */}
      <div className="shrink-0 px-3.5 py-2.5 border-b border-cyan-500/15 space-y-1.5">
        <div
          {...dragHandleProps}
          className={`flex items-center justify-between gap-2 select-none touch-none ${
            isDragging ? 'cursor-grabbing' : 'cursor-grab'
          }`}
        >
          <div className="flex items-center gap-2 min-w-0">
            <GripVertical
              className="h-3.5 w-3.5 text-slate-500 shrink-0 -ml-1"
              aria-hidden="true"
            />
            <Filter className="h-3.5 w-3.5 text-cyan-300 shrink-0" />
            <span className="font-mono text-xs font-semibold tracking-wider uppercase text-cyan-100 truncate">
              프리즘 필터 & 워프
            </span>
          </div>
          <div data-no-drag className="flex items-center gap-0.5 shrink-0">
            <button
              type="button"
              onClick={() => setCollapsed((v) => !v)}
              title={collapsed ? '필터 패널 펼치기' : '필터 패널 접기'}
              aria-label={collapsed ? '필터 패널 펼치기' : '필터 패널 접기'}
              className="rounded-md p-1 text-slate-400 hover:bg-slate-800/70 hover:text-cyan-200 transition shrink-0"
            >
              {collapsed ? (
                <ChevronDown className="h-4 w-4" />
              ) : (
                <ChevronUp className="h-4 w-4" />
              )}
            </button>
            <button
              type="button"
              onClick={() => setFilterPanelOpen(false)}
              title="필터 패널 닫기"
              aria-label="필터 패널 닫기"
              className="rounded-md p-1 text-slate-400 hover:bg-slate-800/70 hover:text-cyan-200 transition shrink-0"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Active Galaxy Host Banner */}
        <div
          className={`flex items-center justify-between gap-1.5 rounded-lg border px-2 py-1 text-[11px] ${
            isLocalHost
              ? 'border-cyan-500/25 bg-cyan-950/25 text-cyan-100'
              : isRemoteOffline
                ? 'border-slate-700/70 bg-slate-900/60 text-slate-300'
                : activeHostOs === 'linux'
                  ? 'border-emerald-500/30 bg-emerald-950/25 text-emerald-100'
                  : 'border-sky-500/30 bg-sky-950/25 text-sky-100'
          }`}
          title={
            activeHost?.message
              ? `${activeHostLabel} — ${activeHost.message}`
              : `${activeHostLabel} 은하 데이터 표시 중`
          }
        >
          <div className="flex items-center gap-1.5 min-w-0">
            <span
              className={`h-2 w-2 rounded-full shrink-0 ${getHostHealthDotClass(activeHostHealth)}`}
            />
            {!isLocalHost && (
              <Server className="h-3 w-3 text-slate-400 shrink-0" />
            )}
            <span className="font-semibold truncate">{activeHostLabel}</span>
            <span
              className={`rounded border px-1 py-0 font-mono text-[9px] font-bold tracking-wider shrink-0 ${osBadge.className}`}
            >
              {osBadge.text}
            </span>
          </div>

          <div className="flex items-center gap-1 shrink-0">
            {viewMode === 'universe' && (
              <span className="rounded border border-violet-400/40 bg-violet-500/15 px-1 py-0 font-mono text-[9px] font-semibold text-violet-200">
                UNIVERSE
              </span>
            )}
            {!isLocalHost && healthBadge && (
              <span
                className={`rounded border px-1.5 py-0 font-mono text-[9px] font-semibold ${healthBadge.className}`}
              >
                {healthBadge.text}
              </span>
            )}
            {!isLocalHost &&
              activeHost?.simulated &&
              activeHostHealth !== 'simulated' && (
                <span className="rounded border border-cyan-500/35 bg-cyan-500/10 px-1 py-0 font-mono text-[9px] text-cyan-300">
                  SIM
                </span>
              )}
          </div>
        </div>
      </div>

      {!collapsed && (
        <div
          onWheel={(e) => e.stopPropagation()}
          className="flex-1 flex flex-col min-h-0 overflow-y-auto overscroll-contain cosmos-scrollbar"
        >
          {/* Protocol Prism Toggles */}
          <div className="shrink-0 px-3.5 pt-3 pb-2.5 border-b border-slate-800/80">
            <div className="flex items-center justify-between mb-2">
              <span className="text-[10px] uppercase tracking-wider text-slate-400">
                프로토콜 프리즘 스펙트럼
              </span>
              {hasDisabledProtocol && (
                <button
                  type="button"
                  onClick={enableAllProtocols}
                  className="text-[10px] font-medium text-cyan-300 hover:text-cyan-200 transition"
                >
                  전체 켜기
                </button>
              )}
            </div>
            <div className="flex flex-wrap gap-1.5">
              {PROTOCOL_ORDER.map((proto) => {
                const meta = PROTOCOL_META[proto];
                const enabled = protocolFilter[proto];
                return (
                  <button
                    key={proto}
                    type="button"
                    onClick={() => toggleProtocol(proto)}
                    className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 font-mono text-[11px] font-medium transition ${
                      enabled
                        ? meta.badgeClass
                        : 'border-slate-800 bg-slate-900/50 text-slate-500 opacity-60 hover:opacity-90'
                    }`}
                  >
                    <span
                      className={`h-2 w-2 rounded-full ${
                        enabled ? meta.dotClass : 'bg-slate-600'
                      }`}
                    />
                    <span>{meta.label}</span>
                  </button>
                );
              })}
            </div>

            {/* Process / Star Search */}
            <div className="relative mt-2.5">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-slate-400" />
              <input
                type="text"
                value={processSearch}
                onChange={(e) => setProcessSearch(e.target.value)}
                placeholder="프로세스명, PID, IP, 도메인 검색..."
                className="w-full rounded-lg border border-slate-800 bg-slate-900/80 pl-8 pr-7 py-1.5 text-xs text-slate-100 placeholder:text-slate-500 focus:border-cyan-400/50 focus:outline-none"
              />
              {processSearch && (
                <button
                  type="button"
                  onClick={() => setProcessSearch('')}
                  aria-label="검색어 지우기"
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-200"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          </div>

          {/* Clickable Warp Lists */}
          <div
            onWheel={(e) => e.stopPropagation()}
            className="flex-1 min-h-[120px] overflow-y-auto cosmos-scrollbar px-3.5 py-2.5 space-y-3"
          >
            {/* Top Pinned Favorites Section */}
            {hasFavorites && (
              <div>
                <div className="flex items-center justify-between text-[10px] uppercase tracking-wider text-amber-300/90 mb-1.5">
                  <span className="inline-flex items-center gap-1">
                    <Star className="h-3 w-3 text-amber-300 fill-amber-400" />
                    즐겨찾기
                  </span>
                  <span className="font-mono tabular-nums text-amber-300/70">
                    {favoriteProcesses.length + favoriteRemotes.length}
                  </span>
                </div>

                <div className="space-y-1">
                  {favoriteProcesses.map((procName) => {
                    const lower = procName.toLowerCase();
                    const matches = processes.filter(
                      (p) => p.name.toLowerCase() === lower,
                    );
                    const primaryProc =
                      matches.length > 0
                        ? matches.reduce((best, cur) =>
                            cur.bytesInPerSec + cur.bytesOutPerSec >
                            best.bytesInPerSec + best.bytesOutPerSec
                              ? cur
                              : best,
                          )
                        : null;
                    const totalRate = matches.reduce(
                      (sum, p) => sum + p.bytesInPerSec + p.bytesOutPerSec,
                      0,
                    );
                    const isSelected =
                      primaryProc !== null &&
                      selectedNode?.kind === 'process' &&
                      (selectedNode.hostId ?? activeHostId) === resolvedHostId &&
                      selectedNode.id === String(primaryProc.pid);

                    return (
                      <div
                        key={`pinned-proc-${resolvedHostId}-${lower}`}
                        className={`flex items-center gap-1 rounded-lg border transition ${
                          isSelected
                            ? 'border-amber-300/70 bg-amber-500/20 text-amber-50 shadow-[0_0_12px_rgba(251,191,36,0.18)]'
                            : 'border-amber-400/25 bg-amber-950/15 text-slate-200 hover:border-amber-300/50 hover:bg-amber-950/30'
                        }`}
                      >
                        <button
                          type="button"
                          disabled={!primaryProc}
                          onClick={() => {
                            if (primaryProc) {
                              selectNode({
                                kind: 'process',
                                id: String(primaryProc.pid),
                                hostId: resolvedHostId,
                              });
                            }
                          }}
                          className="flex-1 min-w-0 flex items-center justify-between gap-2 pl-2.5 pr-1 py-1.5 text-left disabled:opacity-65 disabled:cursor-default"
                        >
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5 min-w-0">
                              <Cpu className="h-3 w-3 text-blue-400 shrink-0" />
                              <span className="truncate text-xs font-medium">
                                {procName}
                              </span>
                            </div>
                            <div className="font-mono text-[10px] text-slate-400 pl-4 tabular-nums">
                              {primaryProc
                                ? `PID ${primaryProc.pid}`
                                : '비활성 대기'}
                            </div>
                          </div>
                          {primaryProc ? (
                            <span className="font-mono text-[10px] tabular-nums text-cyan-200 shrink-0">
                              {formatBytesPerSec(totalRate)}
                            </span>
                          ) : (
                            <span className="rounded bg-slate-800/90 px-1.5 py-0.5 font-mono text-[9px] text-slate-400 shrink-0">
                              오프라인
                            </span>
                          )}
                        </button>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            toggleFavoriteProcess(procName);
                          }}
                          aria-label={`${procName} 즐겨찾기 해제`}
                          title="즐겨찾기 해제"
                          className="pr-2 pl-1 py-1.5 text-amber-300 hover:text-amber-100 transition shrink-0"
                        >
                          <Star className="h-3.5 w-3.5 fill-amber-400" />
                        </button>
                      </div>
                    );
                  })}

                  {favoriteRemotes.map((ip) => {
                    const blocked = blockedIps[ip];
                    const star =
                      remoteStars.find((s) => s.ip === ip) ??
                      sceneBuffer.remoteStars.get(starKey(resolvedHostId, ip));
                    const hostname =
                      blocked?.hostname ??
                      star?.hostname ??
                      sceneBuffer.hostnames.get(ip) ??
                      null;
                    const isSelected =
                      selectedNode?.kind === 'remote' &&
                      (selectedNode.hostId ?? activeHostId) === resolvedHostId &&
                      selectedNode.id === ip;

                    return (
                      <div
                        key={`pinned-remote-${resolvedHostId}-${ip}`}
                        className={`flex items-center gap-1 rounded-lg border transition ${
                          isSelected
                            ? blocked
                              ? 'border-violet-400/75 bg-violet-500/20 text-violet-50 shadow-[0_0_12px_rgba(167,139,250,0.22)]'
                              : 'border-amber-300/70 bg-amber-500/20 text-amber-50 shadow-[0_0_12px_rgba(251,191,36,0.18)]'
                            : blocked
                              ? 'border-amber-500/35 bg-violet-950/30 text-amber-100 hover:border-amber-400/60'
                              : 'border-amber-400/25 bg-amber-950/15 text-slate-200 hover:border-amber-300/50 hover:bg-amber-950/30'
                        }`}
                      >
                        <button
                          type="button"
                          onClick={() =>
                            selectNode({
                              kind: 'remote',
                              id: ip,
                              hostId: resolvedHostId,
                            })
                          }
                          className="flex-1 min-w-0 flex items-center justify-between gap-2 pl-2.5 pr-1 py-1.5 text-left"
                        >
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5 min-w-0">
                              {blocked ? (
                                <Disc3
                                  className="h-3 w-3 text-amber-400 shrink-0 animate-spin"
                                  style={{ animationDuration: '6s' }}
                                />
                              ) : (
                                <Globe className="h-3 w-3 text-amber-300 shrink-0" />
                              )}
                              <span className="truncate font-mono text-[11px] font-medium">
                                {hostname ?? ip}
                              </span>
                            </div>
                            <div className="truncate font-mono text-[10px] text-slate-400 pl-4">
                              {hostname ? ip : '원격 항성'}
                            </div>
                          </div>
                          {blocked ? (
                            <span className="rounded border border-amber-400/45 bg-amber-500/20 px-1.5 py-0.5 font-mono text-[9px] font-semibold text-amber-200 shrink-0">
                              블랙홀
                            </span>
                          ) : star ? (
                            <span className="font-mono text-[10px] tabular-nums text-cyan-200 shrink-0">
                              {formatBytesPerSec(star.bytesPerSec)}
                            </span>
                          ) : (
                            <span className="rounded bg-slate-800/90 px-1.5 py-0.5 font-mono text-[9px] text-slate-400 shrink-0">
                              오프라인
                            </span>
                          )}
                        </button>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            toggleFavoriteRemote(ip);
                          }}
                          aria-label={`${ip} 즐겨찾기 해제`}
                          title="즐겨찾기 해제"
                          className="pr-2 pl-1 py-1.5 text-amber-300 hover:text-amber-100 transition shrink-0"
                        >
                          <Star className="h-3.5 w-3.5 fill-amber-400" />
                        </button>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Active Black Holes Section */}
            {blockedList.length > 0 && (
              <div>
                <div className="flex items-center justify-between text-[10px] uppercase tracking-wider text-amber-300 mb-1.5">
                  <span className="inline-flex items-center gap-1">
                    <Disc3 className="h-3 w-3 text-amber-400" />
                    활성 블랙홀 (차단됨)
                  </span>
                  <span className="font-mono tabular-nums text-amber-300/80">
                    {blockedList.length}
                  </span>
                </div>

                <div className="space-y-1">
                  {blockedList.map((entry) => {
                    const isSelected =
                      selectedNode?.kind === 'remote' &&
                      (selectedNode.hostId ?? activeHostId) === resolvedHostId &&
                      selectedNode.id === entry.ip;
                    const isDissolving = blockingIps[entry.ip] === 'dissolving';
                    return (
                      <div
                        key={`bh-${resolvedHostId}-${entry.ip}`}
                        className={`flex items-center gap-1 rounded-lg border transition ${
                          isSelected
                            ? 'border-amber-400/75 bg-violet-950/65 text-amber-50 shadow-[0_0_14px_rgba(249,115,22,0.24)]'
                            : 'border-amber-500/35 bg-violet-950/30 text-amber-100 hover:border-amber-400/60 hover:bg-violet-950/45'
                        }`}
                      >
                        <button
                          type="button"
                          onClick={() =>
                            selectNode({
                              kind: 'remote',
                              id: entry.ip,
                              hostId: resolvedHostId,
                            })
                          }
                          className="flex-1 min-w-0 flex items-center justify-between gap-2 pl-2.5 pr-1 py-1.5 text-left"
                        >
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5 min-w-0">
                              <span className="h-2 w-2 rounded-full bg-amber-400 shadow-[0_0_8px_#fb923c] shrink-0" />
                              <span className="truncate font-mono text-[11px] font-semibold">
                                {entry.hostname ?? entry.ip}
                              </span>
                            </div>
                            <div className="flex items-center gap-1.5 font-mono text-[10px] text-amber-200/70 pl-3.5 tabular-nums">
                              <span className="truncate">{entry.ip}</span>
                              <span>·</span>
                              <span className="shrink-0">
                                {entry.absorbedPackets.toLocaleString()} pkts
                              </span>
                            </div>
                          </div>
                          {entry.simulated && (
                            <span className="rounded border border-cyan-500/35 bg-cyan-500/15 px-1 py-0.2 font-mono text-[9px] text-cyan-200 shrink-0">
                              SIM
                            </span>
                          )}
                        </button>
                        <button
                          type="button"
                          disabled={isDissolving}
                          onClick={(e) => {
                            e.stopPropagation();
                            void unblockRemoteIp(entry.ip, resolvedHostId);
                          }}
                          aria-label={`${entry.ip} 블랙홀 차단 해제`}
                          title="블랙홀 소멸 (차단 해제)"
                          className="pr-2 pl-1 py-1.5 text-cyan-300 hover:text-cyan-100 disabled:opacity-40 transition shrink-0"
                        >
                          <ShieldOff className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Core Star Shortcut */}
            <button
              type="button"
              onClick={() =>
                selectNode({
                  kind: 'core',
                  id: resolvedHostId,
                  hostId: resolvedHostId,
                })
              }
              className={`w-full flex items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-left transition ${
                isCoreSelected
                  ? isLocalHost
                    ? 'border-cyan-400/60 bg-cyan-500/20 text-cyan-100 shadow-[0_0_12px_rgba(0,240,255,0.18)]'
                    : activeHostOs === 'linux'
                      ? 'border-emerald-400/65 bg-emerald-500/20 text-emerald-100 shadow-[0_0_12px_rgba(16,185,129,0.2)]'
                      : 'border-sky-400/65 bg-sky-500/20 text-sky-100 shadow-[0_0_12px_rgba(56,189,248,0.2)]'
                  : isRemoteOffline
                    ? 'border-slate-800/80 bg-slate-900/40 text-slate-400 hover:border-slate-600/80 hover:bg-slate-900/75 hover:text-slate-200'
                    : isLocalHost
                      ? 'border-slate-800/80 bg-slate-900/45 text-slate-300 hover:border-cyan-500/35 hover:bg-slate-900/80'
                      : activeHostOs === 'linux'
                        ? 'border-emerald-500/25 bg-emerald-950/20 text-emerald-100/90 hover:border-emerald-400/50 hover:bg-emerald-950/35'
                        : 'border-sky-500/25 bg-sky-950/20 text-sky-100/90 hover:border-sky-400/50 hover:bg-sky-950/35'
              }`}
            >
              <span className="flex items-center gap-2 text-xs font-medium min-w-0">
                <Sparkles
                  className={`h-3.5 w-3.5 shrink-0 ${
                    isLocalHost
                      ? 'text-cyan-300'
                      : isRemoteOffline
                        ? 'text-slate-400'
                        : activeHostOs === 'linux'
                          ? 'text-emerald-300'
                          : 'text-sky-300'
                  }`}
                />
                <span className="truncate">{activeHostLabel} (중심 항성)</span>
              </span>
              <span
                className={`font-mono text-[10px] shrink-0 tabular-nums ${
                  isLocalHost
                    ? 'text-cyan-300/80'
                    : isRemoteOffline
                      ? 'text-slate-500'
                      : activeHostOs === 'linux'
                        ? 'text-emerald-300/80'
                        : 'text-sky-300/80'
                }`}
              >
                {formatOriginCoords(activeOrigin)}
              </span>
            </button>

            {/* Active Process Satellites */}
            <div>
              <div className="flex items-center justify-between gap-2 text-[10px] uppercase tracking-wider text-slate-400 mb-1.5">
                <span className="inline-flex items-center gap-1 min-w-0">
                  <Cpu className="h-3 w-3 text-blue-400 shrink-0" />
                  <span className="truncate">
                    {isLocalHost
                      ? '로컬 프로세스 위성'
                      : `${activeHostLabel} 프로세스 위성`}
                  </span>
                </span>
                <span className="font-mono tabular-nums text-slate-500 shrink-0">
                  {filteredProcesses.length}
                </span>
              </div>

              {filteredProcesses.length === 0 ? (
                <div className="rounded-lg border border-slate-800/60 bg-slate-900/30 px-2.5 py-2 text-[11px] leading-relaxed text-slate-500">
                  {processEmptyMessage}
                </div>
              ) : (
                <div className="space-y-1">
                  {filteredProcesses.map((proc) => {
                    const isSelected =
                      selectedNode?.kind === 'process' &&
                      (selectedNode.hostId ?? activeHostId) === resolvedHostId &&
                      selectedNode.id === String(proc.pid);
                    const totalRate = proc.bytesInPerSec + proc.bytesOutPerSec;
                    const isFav = isFavoriteProcessName(
                      favoriteProcesses,
                      proc.name,
                    );
                    return (
                      <div
                        key={`${resolvedHostId}-${proc.pid}`}
                        className={`flex items-center gap-1 rounded-lg border transition ${
                          isSelected
                            ? 'border-cyan-400/60 bg-cyan-500/20 text-cyan-100 shadow-[0_0_12px_rgba(0,240,255,0.16)]'
                            : isFav
                              ? 'border-amber-400/35 bg-amber-950/15 text-slate-100 hover:border-amber-300/60 hover:bg-slate-900/80'
                              : 'border-slate-800/75 bg-slate-900/45 text-slate-200 hover:border-cyan-500/35 hover:bg-slate-900/80'
                        }`}
                      >
                        <button
                          type="button"
                          onClick={() =>
                            selectNode({
                              kind: 'process',
                              id: String(proc.pid),
                              hostId: resolvedHostId,
                            })
                          }
                          className="flex-1 min-w-0 flex items-center justify-between gap-2 pl-2.5 pr-1 py-1.5 text-left"
                        >
                          <div className="min-w-0">
                            <div className="truncate text-xs font-medium">
                              {proc.name}
                            </div>
                            <div className="font-mono text-[10px] text-slate-400 tabular-nums">
                              PID {proc.pid} · {proc.activeConnections} conn
                            </div>
                          </div>
                          <span className="font-mono text-[11px] tabular-nums text-cyan-200 shrink-0">
                            {formatBytesPerSec(totalRate)}
                          </span>
                        </button>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            toggleFavoriteProcess(proc.name);
                          }}
                          aria-label={
                            isFav
                              ? `${proc.name} 즐겨찾기 해제`
                              : `${proc.name} 즐겨찾기 고정`
                          }
                          title={isFav ? '즐겨찾기 해제' : '즐겨찾기 고정'}
                          className={`pr-2 pl-1 py-1.5 transition shrink-0 ${
                            isFav
                              ? 'text-amber-300 hover:text-amber-100'
                              : 'text-slate-500 hover:text-amber-300'
                          }`}
                        >
                          <Star
                            className={`h-3.5 w-3.5 ${isFav ? 'fill-amber-400' : ''}`}
                          />
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Top Remote Stars */}
            <div>
              <div className="flex items-center justify-between gap-2 text-[10px] uppercase tracking-wider text-slate-400 mb-1.5">
                <span className="inline-flex items-center gap-1 min-w-0">
                  <Globe className="h-3 w-3 text-amber-300 shrink-0" />
                  <span className="truncate">
                    {isLocalHost
                      ? '외계 원격 항성'
                      : `${activeHostLabel} 원격 항성`}
                  </span>
                </span>
                <span className="font-mono tabular-nums text-slate-500 shrink-0">
                  {filteredStars.length}
                </span>
              </div>

              {filteredStars.length === 0 ? (
                <div className="rounded-lg border border-slate-800/60 bg-slate-900/30 px-2.5 py-2 text-[11px] leading-relaxed text-slate-500">
                  {starEmptyMessage}
                </div>
              ) : (
                <div className="space-y-1">
                  {filteredStars.map((star) => {
                    const isSelected =
                      selectedNode?.kind === 'remote' &&
                      (selectedNode.hostId ?? activeHostId) === resolvedHostId &&
                      selectedNode.id === star.ip;
                    const protoMeta = PROTOCOL_META[star.primaryProtocol];
                    const isFav = favoriteRemotes.includes(star.ip);
                    return (
                      <div
                        key={`${resolvedHostId}-${star.ip}`}
                        className={`flex items-center gap-1 rounded-lg border transition ${
                          isSelected
                            ? 'border-cyan-400/60 bg-cyan-500/20 text-cyan-100 shadow-[0_0_12px_rgba(0,240,255,0.16)]'
                            : isFav
                              ? 'border-amber-400/35 bg-amber-950/15 text-slate-100 hover:border-amber-300/60 hover:bg-slate-900/80'
                              : 'border-slate-800/75 bg-slate-900/45 text-slate-200 hover:border-cyan-500/35 hover:bg-slate-900/80'
                        }`}
                      >
                        <button
                          type="button"
                          onClick={() =>
                            selectNode({
                              kind: 'remote',
                              id: star.ip,
                              hostId: resolvedHostId,
                            })
                          }
                          className="flex-1 min-w-0 flex items-center justify-between gap-2 pl-2.5 pr-1 py-1.5 text-left"
                        >
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5 min-w-0">
                              <span
                                className={`h-2 w-2 rounded-full shrink-0 ${protoMeta.dotClass}`}
                              />
                              <span className="truncate font-mono text-[11px] font-medium">
                                {star.hostname ?? star.ip}
                              </span>
                            </div>
                            <div className="truncate font-mono text-[10px] text-slate-400 pl-3.5">
                              {star.hostname ? star.ip : star.subnetGroup}
                            </div>
                          </div>
                          <span className="font-mono text-[11px] tabular-nums text-slate-200 shrink-0">
                            {formatBytesPerSec(star.bytesPerSec)}
                          </span>
                        </button>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            toggleFavoriteRemote(star.ip);
                          }}
                          aria-label={
                            isFav
                              ? `${star.ip} 즐겨찾기 해제`
                              : `${star.ip} 즐겨찾기 고정`
                          }
                          title={isFav ? '즐겨찾기 해제' : '즐겨찾기 고정'}
                          className={`pr-2 pl-1 py-1.5 transition shrink-0 ${
                            isFav
                              ? 'text-amber-300 hover:text-amber-100'
                              : 'text-slate-500 hover:text-amber-300'
                          }`}
                        >
                          <Star
                            className={`h-3.5 w-3.5 ${isFav ? 'fill-amber-400' : ''}`}
                          />
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
      </div>

      {/* Tactile SF Resize Handles */}
      {!collapsed && (
        <>
          {/* Right edge (always available: docked left & floating) */}
          <div
            {...getResizeHandleProps('e')}
            className={`group absolute inset-y-3 -right-1.5 z-20 w-2 select-none touch-none ${RESIZE_EDGE_CURSOR.e}`}
          >
            <span
              className={`pointer-events-none absolute inset-y-2 left-[1px] w-[2px] rounded-full transition-all duration-150 ${
                activeResizeEdge === 'e'
                  ? 'bg-cyan-300 opacity-100 shadow-[0_0_10px_rgba(34,211,238,0.85)]'
                  : 'bg-cyan-400/75 opacity-0 group-hover:opacity-100 shadow-[0_0_8px_rgba(34,211,238,0.55)]'
              }`}
            />
          </div>

          {/* Bottom edge (always available: docked & floating) */}
          <div
            {...getResizeHandleProps('s')}
            className={`group absolute inset-x-4 -bottom-1.5 z-20 h-2 select-none touch-none ${RESIZE_EDGE_CURSOR.s}`}
          >
            <span
              className={`pointer-events-none absolute inset-x-2 top-[1px] h-[2px] rounded-full transition-all duration-150 ${
                activeResizeEdge === 's'
                  ? 'bg-cyan-300 opacity-100 shadow-[0_0_10px_rgba(34,211,238,0.85)]'
                  : 'bg-cyan-400/75 opacity-0 group-hover:opacity-100 shadow-[0_0_8px_rgba(34,211,238,0.55)]'
              }`}
            />
          </div>

          {/* Bottom-right corner diagonal grip (always available) */}
          <div
            {...getResizeHandleProps('se')}
            className={`group absolute -bottom-0.5 -right-0.5 z-30 flex h-5 w-5 items-end justify-end p-1 select-none touch-none ${RESIZE_EDGE_CURSOR.se}`}
          >
            <svg
              viewBox="0 0 12 12"
              aria-hidden="true"
              className={`h-2.5 w-2.5 transition-all duration-150 ${
                activeResizeEdge === 'se'
                  ? 'text-cyan-200 drop-shadow-[0_0_6px_rgba(34,211,238,0.95)] scale-110'
                  : 'text-cyan-400/45 group-hover:text-cyan-200 group-hover:drop-shadow-[0_0_5px_rgba(34,211,238,0.75)]'
              }`}
            >
              <path
                d="M10.5 3.5L3.5 10.5M10.5 7.5L7.5 10.5"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
              />
            </svg>
          </div>

          {/* Additional edges & corners when floating */}
          {isFloating && (
            <>
              <div
                {...getResizeHandleProps('w')}
                className={`group absolute inset-y-3 -left-1.5 z-20 w-2 select-none touch-none ${RESIZE_EDGE_CURSOR.w}`}
              >
                <span
                  className={`pointer-events-none absolute inset-y-2 right-[1px] w-[2px] rounded-full transition-all duration-150 ${
                    activeResizeEdge === 'w'
                      ? 'bg-cyan-300 opacity-100 shadow-[0_0_10px_rgba(34,211,238,0.85)]'
                      : 'bg-cyan-400/75 opacity-0 group-hover:opacity-100 shadow-[0_0_8px_rgba(34,211,238,0.55)]'
                  }`}
                />
              </div>

              <div
                {...getResizeHandleProps('n')}
                className={`group absolute inset-x-4 -top-1.5 z-20 h-2 select-none touch-none ${RESIZE_EDGE_CURSOR.n}`}
              >
                <span
                  className={`pointer-events-none absolute inset-x-2 bottom-[1px] h-[2px] rounded-full transition-all duration-150 ${
                    activeResizeEdge === 'n'
                      ? 'bg-cyan-300 opacity-100 shadow-[0_0_10px_rgba(34,211,238,0.85)]'
                      : 'bg-cyan-400/75 opacity-0 group-hover:opacity-100 shadow-[0_0_8px_rgba(34,211,238,0.55)]'
                  }`}
                />
              </div>

              <div
                {...getResizeHandleProps('sw')}
                className={`group absolute -bottom-0.5 -left-0.5 z-30 flex h-5 w-5 items-end justify-start p-1 select-none touch-none ${RESIZE_EDGE_CURSOR.sw}`}
              >
                <svg
                  viewBox="0 0 12 12"
                  aria-hidden="true"
                  className={`h-2.5 w-2.5 transition-all duration-150 ${
                    activeResizeEdge === 'sw'
                      ? 'text-cyan-200 drop-shadow-[0_0_6px_rgba(34,211,238,0.95)] scale-110'
                      : 'text-cyan-400/40 group-hover:text-cyan-200 group-hover:drop-shadow-[0_0_5px_rgba(34,211,238,0.75)]'
                  }`}
                >
                  <path
                    d="M1.5 3.5L8.5 10.5M1.5 7.5L4.5 10.5"
                    stroke="currentColor"
                    strokeWidth="1.5"
                    strokeLinecap="round"
                  />
                </svg>
              </div>

              <div
                {...getResizeHandleProps('nw')}
                className={`group absolute -top-1 -left-1 z-30 h-3.5 w-3.5 select-none touch-none ${RESIZE_EDGE_CURSOR.nw}`}
              >
                <span
                  className={`pointer-events-none absolute top-1 left-1 h-2 w-2 rounded-tl-md border-t-2 border-l-2 transition-opacity duration-150 ${
                    activeResizeEdge === 'nw'
                      ? 'border-cyan-300 opacity-100'
                      : 'border-cyan-400/80 opacity-0 group-hover:opacity-100'
                  }`}
                />
              </div>

              <div
                {...getResizeHandleProps('ne')}
                className={`group absolute -top-1 -right-1 z-30 h-3.5 w-3.5 select-none touch-none ${RESIZE_EDGE_CURSOR.ne}`}
              >
                <span
                  className={`pointer-events-none absolute top-1 right-1 h-2 w-2 rounded-tr-md border-t-2 border-r-2 transition-opacity duration-150 ${
                    activeResizeEdge === 'ne'
                      ? 'border-cyan-300 opacity-100'
                      : 'border-cyan-400/80 opacity-0 group-hover:opacity-100'
                  }`}
                />
              </div>
            </>
          )}
        </>
      )}
    </aside>
  );
}
