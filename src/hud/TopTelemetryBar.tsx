import {
  Activity,
  ArrowDownLeft,
  ArrowUpRight,
  Bell,
  Cpu,
  Film,
  Globe,
  Globe2,
  History,
  Network,
  Pause,
  Play,
  ShieldCheck,
  Sparkles,
} from 'lucide-react';
import { LOCAL_HOST_ID } from '../types/network';
import { usePrismStore } from '../store/usePrismStore';
import {
  formatBytesPerSec,
  formatPps,
  getHealthBadgeInfo,
} from './hudUtils';

export function TopTelemetryBar(): JSX.Element {
  const status = usePrismStore((s) => s.status);
  const summary = usePrismStore((s) => s.summary);
  const hosts = usePrismStore((s) => s.hosts);
  const activeHostId = usePrismStore((s) => s.activeHostId);
  const viewMode = usePrismStore((s) => s.viewMode);
  const paused = usePrismStore((s) => s.paused);
  const dvrMode = usePrismStore((s) => s.dvrMode);
  const cinematicMode = usePrismStore((s) => s.cinematicMode);
  const toggleCinematicMode = usePrismStore((s) => s.toggleCinematicMode);
  const toggleDvrPlay = usePrismStore((s) => s.toggleDvrPlay);
  const returnToLive = usePrismStore((s) => s.returnToLive);
  const selectNode = usePrismStore((s) => s.selectNode);
  const unreadAnomalyCount = usePrismStore((s) => s.unreadAnomalyCount);
  const anomalyPanelOpen = usePrismStore((s) => s.anomalyPanelOpen);
  const monitoringPaused = usePrismStore((s) => s.monitoringPaused);
  const toggleAnomalyPanel = usePrismStore((s) => s.toggleAnomalyPanel);
  const topologyFloatingOpen = usePrismStore((s) => s.topologyFloatingOpen);
  const toggleTopologyFloatingOpen = usePrismStore((s) => s.toggleTopologyFloatingOpen);

  const healthBadge = getHealthBadgeInfo(status.health, status.mode);
  const activeHost = hosts.find((h) => h.hostId === activeHostId) ?? hosts[0];
  const coreHostId = activeHost?.hostId ?? LOCAL_HOST_ID;

  return (
    <header className="pointer-events-auto w-full rounded-xl bg-slate-950/70 backdrop-blur-md border border-cyan-500/20 shadow-[0_0_25px_rgba(0,240,255,0.08)] px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-3">
      {/* Brand + Active Galaxy + Health Pill */}
      <div className="flex flex-wrap items-center gap-3 min-w-0">
        <button
          type="button"
          onClick={() => selectNode({ kind: 'core', id: coreHostId, hostId: coreHostId })}
          title={`중심 항성 (${activeHost?.label ?? 'My PC'}) 인스펙터 열기`}
          className="group flex items-center gap-2.5 text-left focus:outline-none"
        >
          <span className="flex h-8 w-8 items-center justify-center rounded-lg border border-cyan-400/40 bg-cyan-500/15 text-cyan-300 shadow-[0_0_16px_rgba(0,240,255,0.22)] transition group-hover:border-cyan-300/70 group-hover:bg-cyan-400/20">
            <Sparkles className="h-4 w-4" />
          </span>
          <div>
            <div className="flex items-center gap-2">
              <span className="font-mono text-sm font-bold tracking-[0.18em] text-cyan-100">
                NETWORK PRISM
              </span>
              <span className="hidden xl:inline-block rounded border border-cyan-500/25 bg-cyan-500/10 px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wider text-cyan-300">
                COSMOS
              </span>
            </div>
            <p className="text-[11px] text-slate-400 leading-tight">
              3D 실시간 패킷 텔레메트리
            </p>
          </div>
        </button>

        <div className="h-6 w-px bg-cyan-500/20 hidden sm:block" />

        {/* Active Galaxy / Universe Indicator */}
        {viewMode === 'universe' ? (
          <div className="inline-flex items-center gap-1.5 rounded-full border border-violet-400/45 bg-violet-500/15 px-2.5 py-1 font-mono text-[11px] font-semibold text-violet-100">
            <Globe2 className="h-3.5 w-3.5 text-violet-300" />
            <span>UNIVERSE · {hosts.length} 은하</span>
          </div>
        ) : (
          activeHost && (
            <div className="inline-flex items-center gap-1.5 rounded-full border border-slate-700/80 bg-slate-900/75 px-2.5 py-1 text-xs font-medium text-slate-100">
              <span className="font-semibold max-w-[130px] truncate">
                {activeHost.label}
              </span>
              <span
                className={`rounded border px-1.5 py-0 font-mono text-[9px] font-bold uppercase ${
                  activeHost.os === 'linux'
                    ? 'border-emerald-400/40 bg-emerald-500/15 text-emerald-300'
                    : 'border-sky-400/40 bg-sky-500/15 text-sky-300'
                }`}
              >
                {activeHost.os === 'linux' ? 'LINUX' : 'WIN'}
              </span>
            </div>
          )
        )}

        <div
          className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium ${healthBadge.pillClass}`}
          title={status.message ?? healthBadge.label}
        >
          <span className={`h-2 w-2 rounded-full ${healthBadge.dotClass}`} />
          <span>{healthBadge.label}</span>
          {status.isAdmin && (
            <span className="ml-1 inline-flex items-center gap-0.5 text-[10px] text-emerald-300">
              <ShieldCheck className="h-3 w-3" />
              ADMIN
            </span>
          )}
        </div>

        {dvrMode === 'replay' && (
          <button
            type="button"
            onClick={returnToLive}
            title="리플레이 모드 활성 — 클릭하여 실시간 LIVE로 복귀 (L)"
            className="inline-flex items-center gap-1.5 rounded-full border border-violet-400/55 bg-violet-500/20 px-2.5 py-1 font-mono text-[11px] font-semibold text-violet-100 shadow-[0_0_14px_rgba(139,92,246,0.25)] transition hover:border-amber-300/70 hover:bg-amber-500/20 hover:text-amber-100"
          >
            <History className="h-3 w-3 text-violet-300" />
            <span>REPLAY</span>
          </button>
        )}
      </div>

      {/* Live Numeric Telemetry Counters */}
      <div className="flex flex-wrap items-center gap-2 sm:gap-3 lg:gap-4">
        <div className="flex items-center gap-2 rounded-lg border border-slate-800/80 bg-slate-900/55 px-2.5 py-1.5">
          <Activity className="h-3.5 w-3.5 text-cyan-300 shrink-0" />
          <div className="leading-tight">
            <div className="text-[10px] uppercase tracking-wider text-slate-400">
              패킷 속도
            </div>
            <div className="font-mono text-xs sm:text-sm font-semibold tabular-nums text-cyan-100 min-w-[68px]">
              {formatPps(summary.packetsPerSec)}{' '}
              <span className="text-[10px] text-slate-400">PPS</span>
            </div>
          </div>
        </div>

        <div className="flex items-center gap-2 rounded-lg border border-slate-800/80 bg-slate-900/55 px-2.5 py-1.5">
          <ArrowDownLeft className="h-3.5 w-3.5 text-emerald-400 shrink-0" />
          <div className="leading-tight">
            <div className="text-[10px] uppercase tracking-wider text-slate-400">
              Inbound
            </div>
            <div className="font-mono text-xs sm:text-sm font-semibold tabular-nums text-emerald-200 min-w-[78px]">
              {formatBytesPerSec(summary.bytesInPerSec)}
            </div>
          </div>
        </div>

        <div className="flex items-center gap-2 rounded-lg border border-slate-800/80 bg-slate-900/55 px-2.5 py-1.5">
          <ArrowUpRight className="h-3.5 w-3.5 text-fuchsia-400 shrink-0" />
          <div className="leading-tight">
            <div className="text-[10px] uppercase tracking-wider text-slate-400">
              Outbound
            </div>
            <div className="font-mono text-xs sm:text-sm font-semibold tabular-nums text-fuchsia-200 min-w-[78px]">
              {formatBytesPerSec(summary.bytesOutPerSec)}
            </div>
          </div>
        </div>

        <div className="flex items-center gap-3 rounded-lg border border-slate-800/80 bg-slate-900/55 px-2.5 py-1.5">
          <div className="flex items-center gap-1.5 leading-tight">
            <Cpu className="h-3.5 w-3.5 text-blue-400 shrink-0" />
            <div>
              <div className="text-[10px] uppercase tracking-wider text-slate-400">
                프로세스
              </div>
              <div className="font-mono text-xs sm:text-sm font-semibold tabular-nums text-slate-100 min-w-[24px]">
                {summary.activeProcesses}
              </div>
            </div>
          </div>
          <div className="h-5 w-px bg-slate-700/70" />
          <div className="flex items-center gap-1.5 leading-tight">
            <Globe className="h-3.5 w-3.5 text-amber-300 shrink-0" />
            <div>
              <div className="text-[10px] uppercase tracking-wider text-slate-400">
                외계 별
              </div>
              <div className="font-mono text-xs sm:text-sm font-semibold tabular-nums text-slate-100 min-w-[28px]">
                {summary.activeRemoteStars}
              </div>
            </div>
          </div>
        </div>

        <button
          type="button"
          onClick={toggleAnomalyPanel}
          aria-pressed={anomalyPanelOpen}
          aria-label="이상 징후 경보 센터 열기"
          title={
            monitoringPaused
              ? '이상 징후 경보 센터 (감시 일시정지됨)'
              : unreadAnomalyCount > 0
                ? `이상 징후 경보 센터 · 미확인 ${unreadAnomalyCount}건`
                : '이상 징후 경보 센터'
          }
          className={`relative inline-flex items-center justify-center rounded-lg border px-2.5 py-2 text-xs font-semibold transition focus:outline-none ${
            anomalyPanelOpen
              ? 'border-rose-400/70 bg-rose-500/20 text-rose-100 shadow-[0_0_16px_rgba(244,63,94,0.28)]'
              : unreadAnomalyCount > 0
                ? 'border-rose-500/50 bg-rose-500/15 text-rose-200 hover:border-rose-400/75 hover:bg-rose-500/25'
                : 'border-slate-700/80 bg-slate-900/65 text-slate-300 hover:border-cyan-400/45 hover:bg-slate-800/80 hover:text-cyan-100'
          }`}
        >
          <Bell
            className={`h-3.5 w-3.5 ${
              unreadAnomalyCount > 0
                ? 'text-rose-300'
                : monitoringPaused
                  ? 'text-amber-300'
                  : 'text-slate-300'
            }`}
          />
          {unreadAnomalyCount > 0 && (
            <span className="ml-1.5 inline-flex items-center justify-center rounded-full border border-rose-300/60 bg-rose-500 px-1.5 py-0 font-mono text-[10px] font-bold leading-4 tabular-nums text-white shadow-[0_0_8px_rgba(244,63,94,0.65)]">
              {unreadAnomalyCount > 99 ? '99+' : unreadAnomalyCount}
            </span>
          )}
          {unreadAnomalyCount === 0 && monitoringPaused && (
            <span
              aria-hidden="true"
              className="ml-1 h-1.5 w-1.5 rounded-full bg-amber-400"
            />
          )}
        </button>

        <button
          type="button"
          onClick={toggleTopologyFloatingOpen}
          aria-pressed={topologyFloatingOpen}
          title="네트워크 토폴로지 맵 열기/닫기 (T)"
          className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-2 text-xs font-semibold transition focus:outline-none ${
            topologyFloatingOpen
              ? 'border-cyan-400/70 bg-cyan-500/20 text-cyan-100 shadow-[0_0_16px_rgba(0,240,255,0.28)]'
              : 'border-slate-700/80 bg-slate-900/65 text-slate-300 hover:border-cyan-400/45 hover:bg-slate-800/80 hover:text-cyan-100'
          }`}
        >
          <Network
            className={`h-3.5 w-3.5 ${
              topologyFloatingOpen ? 'text-cyan-300' : 'text-slate-300'
            }`}
          />
          <span>토폴로지</span>
        </button>

        <button
          type="button"
          onClick={toggleCinematicMode}
          aria-pressed={cinematicMode}
          title="시네마틱 모드 — 활성화 후 일정 시간 클릭이 없으면 텍스트와 메뉴를 숨기고 우주만 표시합니다"
          className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-2 text-xs font-semibold transition focus:outline-none ${
            cinematicMode
              ? 'border-fuchsia-400/70 bg-fuchsia-500/20 text-fuchsia-100 shadow-[0_0_18px_rgba(232,121,249,0.32)] hover:bg-fuchsia-500/30'
              : 'border-slate-700/80 bg-slate-900/65 text-slate-300 hover:border-cyan-400/45 hover:bg-slate-800/80 hover:text-cyan-100'
          }`}
        >
          <Film
            className={`h-3.5 w-3.5 ${
              cinematicMode ? 'text-fuchsia-300' : 'text-slate-400'
            }`}
          />
          <span>시네마틱</span>
          {cinematicMode && (
            <span className="inline-flex items-center gap-1 rounded-full border border-fuchsia-300/50 bg-fuchsia-400/20 px-1.5 py-0 font-mono text-[9px] font-bold tracking-wider text-fuchsia-200">
              <span className="h-1.5 w-1.5 rounded-full bg-fuchsia-300 animate-pulse shadow-[0_0_6px_#f0abfc]" />
              ON
            </span>
          )}
        </button>

        <button
          type="button"
          onClick={toggleDvrPlay}
          className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-2 text-xs font-semibold transition focus:outline-none ${
            paused
              ? 'border-amber-400/50 bg-amber-500/20 text-amber-100 hover:bg-amber-500/30 shadow-[0_0_15px_rgba(251,191,36,0.2)]'
              : 'border-cyan-500/35 bg-cyan-500/15 text-cyan-100 hover:bg-cyan-500/25'
          }`}
        >
          {paused ? (
            <>
              <Play className="h-3.5 w-3.5" />
              <span>스트림 재개</span>
            </>
          ) : (
            <>
              <Pause className="h-3.5 w-3.5" />
              <span>일시정지</span>
            </>
          )}
        </button>
      </div>
    </header>
  );
}
