import { useMemo, useState } from 'react';
import {
  ChevronDown,
  ChevronUp,
  Cpu,
  Filter,
  Globe,
  Search,
  Sparkles,
  X,
} from 'lucide-react';
import { usePrismStore } from '../store/usePrismStore';
import {
  formatBytesPerSec,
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
  const selectedNode = usePrismStore((s) => s.selectedNode);
  const selectNode = usePrismStore((s) => s.selectNode);

  const [collapsed, setCollapsed] = useState(false);

  const normalizedQuery = processSearch.trim().toLowerCase();
  const hasDisabledProtocol = PROTOCOL_ORDER.some((p) => !protocolFilter[p]);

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
      .sort(
        (a, b) =>
          b.bytesInPerSec + b.bytesOutPerSec - (a.bytesInPerSec + a.bytesOutPerSec),
      )
      .slice(0, 8);
  }, [processes, normalizedQuery]);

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
      .sort((a, b) => b.bytesPerSec - a.bytesPerSec)
      .slice(0, 8);
  }, [remoteStars, protocolFilter, normalizedQuery]);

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
                    return (
                      <button
                        key={proc.pid}
                        type="button"
                        onClick={() =>
                          selectNode({ kind: 'process', id: String(proc.pid) })
                        }
                        className={`w-full flex items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-left transition ${
                          isSelected
                            ? 'border-cyan-400/60 bg-cyan-500/20 text-cyan-100 shadow-[0_0_12px_rgba(0,240,255,0.16)]'
                            : 'border-slate-800/75 bg-slate-900/45 text-slate-200 hover:border-cyan-500/35 hover:bg-slate-900/80'
                        }`}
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
                    return (
                      <button
                        key={star.ip}
                        type="button"
                        onClick={() =>
                          selectNode({ kind: 'remote', id: star.ip })
                        }
                        className={`w-full flex items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-left transition ${
                          isSelected
                            ? 'border-cyan-400/60 bg-cyan-500/20 text-cyan-100 shadow-[0_0_12px_rgba(0,240,255,0.16)]'
                            : 'border-slate-800/75 bg-slate-900/45 text-slate-200 hover:border-cyan-500/35 hover:bg-slate-900/80'
                        }`}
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
