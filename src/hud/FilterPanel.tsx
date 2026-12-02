import { useMemo, useState } from 'react';
import {
  ChevronDown,
  ChevronUp,
  Cpu,
  Disc3,
  Filter,
  Globe,
  Search,
  ShieldOff,
  Sparkles,
  Star,
  X,
} from 'lucide-react';
import { sceneBuffer } from '../store/ringBuffer';
import { usePrismStore } from '../store/usePrismStore';
import {
  formatBytesPerSec,
  isFavoriteProcessName,
  PROTOCOL_META,
  PROTOCOL_ORDER,
} from './hudUtils';

export function FilterPanel(): JSX.Element {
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

  return (
    <aside className="pointer-events-auto w-72 lg:w-80 max-h-full flex flex-col rounded-2xl bg-slate-950/70 backdrop-blur-md border border-cyan-500/20 shadow-[0_0_25px_rgba(0,240,255,0.08)] overflow-hidden">
      {/* Header */}
      <div className="flex items-center justify-between px-3.5 py-2.5 border-b border-cyan-500/15">
        <div className="flex items-center gap-2">
          <Filter className="h-3.5 w-3.5 text-cyan-300" />
          <span className="font-mono text-xs font-semibold tracking-wider uppercase text-cyan-100">
            프리즘 필터 & 워프
          </span>
        </div>
        <button
          type="button"
          onClick={() => setCollapsed((v) => !v)}
          aria-label={collapsed ? '필터 패널 펼치기' : '필터 패널 접기'}
          className="rounded-md p-1 text-slate-400 hover:bg-slate-800/70 hover:text-cyan-200 transition"
        >
          {collapsed ? (
            <ChevronDown className="h-4 w-4" />
          ) : (
            <ChevronUp className="h-4 w-4" />
          )}
        </button>
      </div>

      {!collapsed && (
        <div className="flex flex-col min-h-0 overflow-hidden">
          {/* Protocol Prism Toggles */}
          <div className="px-3.5 pt-3 pb-2.5 border-b border-slate-800/80">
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
          <div className="flex-1 min-h-0 overflow-y-auto cosmos-scrollbar px-3.5 py-2.5 space-y-3">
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
                      selectedNode.id === String(primaryProc.pid);

                    return (
                      <div
                        key={`pinned-proc-${lower}`}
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
                      sceneBuffer.remoteStars.get(ip);
                    const hostname =
                      blocked?.hostname ??
                      star?.hostname ??
                      sceneBuffer.hostnames.get(ip) ??
                      null;
                    const isSelected =
                      selectedNode?.kind === 'remote' && selectedNode.id === ip;

                    return (
                      <div
                        key={`pinned-remote-${ip}`}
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
                          onClick={() => selectNode({ kind: 'remote', id: ip })}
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
                      selectedNode.id === entry.ip;
                    const isDissolving = blockingIps[entry.ip] === 'dissolving';
                    return (
                      <div
                        key={`bh-${entry.ip}`}
                        className={`flex items-center gap-1 rounded-lg border transition ${
                          isSelected
                            ? 'border-amber-400/75 bg-violet-950/65 text-amber-50 shadow-[0_0_14px_rgba(249,115,22,0.24)]'
                            : 'border-amber-500/35 bg-violet-950/30 text-amber-100 hover:border-amber-400/60 hover:bg-violet-950/45'
                        }`}
                      >
                        <button
                          type="button"
                          onClick={() =>
                            selectNode({ kind: 'remote', id: entry.ip })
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
                            void unblockRemoteIp(entry.ip);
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
              onClick={() => selectNode({ kind: 'core', id: 'core' })}
              className={`w-full flex items-center justify-between rounded-lg border px-2.5 py-1.5 text-left transition ${
                selectedNode?.kind === 'core'
                  ? 'border-cyan-400/60 bg-cyan-500/20 text-cyan-100'
                  : 'border-slate-800/80 bg-slate-900/45 text-slate-300 hover:border-cyan-500/35 hover:bg-slate-900/80'
              }`}
            >
              <span className="flex items-center gap-2 text-xs font-medium">
                <Sparkles className="h-3.5 w-3.5 text-cyan-300" />
                <span>My PC (중심 항성)</span>
              </span>
              <span className="font-mono text-[10px] text-cyan-300/80">
                (0, 0, 0)
              </span>
            </button>

            {/* Active Process Satellites */}
            <div>
              <div className="flex items-center justify-between text-[10px] uppercase tracking-wider text-slate-400 mb-1.5">
                <span className="inline-flex items-center gap-1">
                  <Cpu className="h-3 w-3 text-blue-400" />
                  로컬 프로세스 위성
                </span>
                <span className="font-mono tabular-nums text-slate-500">
                  {filteredProcesses.length}
                </span>
              </div>

              {filteredProcesses.length === 0 ? (
                <div className="rounded-lg border border-slate-800/60 bg-slate-900/30 px-2.5 py-2 text-[11px] text-slate-500">
                  일치하는 활성 프로세스가 없습니다.
                </div>
              ) : (
                <div className="space-y-1">
                  {filteredProcesses.map((proc) => {
                    const isSelected =
                      selectedNode?.kind === 'process' &&
                      selectedNode.id === String(proc.pid);
                    const totalRate = proc.bytesInPerSec + proc.bytesOutPerSec;
                    const isFav = isFavoriteProcessName(
                      favoriteProcesses,
                      proc.name,
                    );
                    return (
                      <div
                        key={proc.pid}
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
                            selectNode({ kind: 'process', id: String(proc.pid) })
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
              <div className="flex items-center justify-between text-[10px] uppercase tracking-wider text-slate-400 mb-1.5">
                <span className="inline-flex items-center gap-1">
                  <Globe className="h-3 w-3 text-amber-300" />
                  외계 원격 항성
                </span>
                <span className="font-mono tabular-nums text-slate-500">
                  {filteredStars.length}
                </span>
              </div>

              {filteredStars.length === 0 ? (
                <div className="rounded-lg border border-slate-800/60 bg-slate-900/30 px-2.5 py-2 text-[11px] text-slate-500">
                  표시할 원격 항성이 없습니다.
                </div>
              ) : (
                <div className="space-y-1">
                  {filteredStars.map((star) => {
                    const isSelected =
                      selectedNode?.kind === 'remote' &&
                      selectedNode.id === star.ip;
                    const protoMeta = PROTOCOL_META[star.primaryProtocol];
                    const isFav = favoriteRemotes.includes(star.ip);
                    return (
                      <div
                        key={star.ip}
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
                            selectNode({ kind: 'remote', id: star.ip })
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
    </aside>
  );
}
