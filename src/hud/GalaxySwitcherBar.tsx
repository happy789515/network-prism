import {
  Filter,
  Globe2,
  HardDriveUpload,
  Server,
  Settings,
  SlidersHorizontal,
  Sparkles,
} from 'lucide-react';
import {
  LOCAL_HOST_ID,
  type HostConnectionHealth,
  type HostInfoDto,
} from '../types/network';
import { isActiveStatus, useFileTransferStore } from '../store/useFileTransferStore';
import { usePrismStore } from '../store/usePrismStore';
import { useSettingsStore } from '../store/useSettingsStore';

function getHealthDotClass(health: HostConnectionHealth): string {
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

function getHealthLabel(health: HostConnectionHealth): string {
  switch (health) {
    case 'connected':
      return '연결됨';
    case 'simulated':
      return '시뮬레이션';
    case 'connecting':
      return '연결 중';
    case 'auth-failed':
      return '인증 실패';
    case 'error':
      return '오류';
    case 'disconnected':
    default:
      return '연결 끊김';
  }
}

function getOsBadge(host: HostInfoDto): { text: string; className: string } {
  if (host.os === 'linux') {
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

export function GalaxySwitcherBar(): JSX.Element {
  const hosts = usePrismStore((s) => s.hosts);
  const activeHostId = usePrismStore((s) => s.activeHostId);
  const viewMode = usePrismStore((s) => s.viewMode);
  const multiGalaxyDemo = usePrismStore((s) => s.multiGalaxyDemo);
  const focusGalaxy = usePrismStore((s) => s.focusGalaxy);
  const setUniverseView = usePrismStore((s) => s.setUniverseView);
  const setMultiGalaxyDemo = usePrismStore((s) => s.setMultiGalaxyDemo);
  const setHostRegisterOpen = usePrismStore((s) => s.setHostRegisterOpen);
  const filterPanelOpen = usePrismStore((s) => s.filterPanelOpen);
  const toggleFilterPanel = usePrismStore((s) => s.toggleFilterPanel);

  const settingsOpen = useSettingsStore((s) => s.settingsOpen);
  const toggleSettingsOpen = useSettingsStore((s) => s.toggleSettingsOpen);

  const drawerOpen = useFileTransferStore((s) => s.drawerOpen);
  const drawerMinimized = useFileTransferStore((s) => s.drawerMinimized);
  const transfers = useFileTransferStore((s) => s.transfers);
  const transferOrder = useFileTransferStore((s) => s.transferOrder);
  const openDrawerForHost = useFileTransferStore((s) => s.openDrawerForHost);
  const closeDrawer = useFileTransferStore((s) => s.closeDrawer);

  let activeTransferCount = 0;
  let activeTotalBytes = 0;
  let activeTransferredBytes = 0;
  for (const id of transferOrder) {
    const job = transfers[id];
    if (job && isActiveStatus(job.status)) {
      activeTransferCount += 1;
      activeTotalBytes += Math.max(0, job.totalBytes);
      activeTransferredBytes += Math.max(0, Math.min(job.totalBytes, job.transferredBytes));
    }
  }
  const activeTransferPct =
    activeTransferCount > 0 && activeTotalBytes > 0
      ? Math.min(100, Math.round((activeTransferredBytes / activeTotalBytes) * 100))
      : 0;
  const isTransferDrawerExpanded = drawerOpen && !drawerMinimized;

  return (
    <nav
      aria-label="은하 전환 및 멀티 호스트 바"
      className="pointer-events-auto mt-2 w-full rounded-xl bg-slate-950/70 backdrop-blur-md border border-cyan-500/20 shadow-[0_0_20px_rgba(0,240,255,0.08)] px-3 py-1.5 flex flex-wrap items-center justify-between gap-2"
    >
      {/* Universe Button + Galaxy Host Pills */}
      <div className="flex-1 min-w-0 flex items-center gap-1.5 overflow-x-auto cosmos-scrollbar py-0.5">
        <button
          type="button"
          onClick={() => setUniverseView()}
          title="모든 호스트 은하와 은하 간 패킷 브리지를 한눈에 조망합니다."
          className={`shrink-0 inline-flex items-center gap-1.5 rounded-full border px-3 py-1 font-mono text-[11px] font-bold tracking-wider transition ${
            viewMode === 'universe'
              ? 'border-violet-400/80 bg-gradient-to-r from-violet-500/30 to-cyan-500/25 text-violet-100 shadow-[0_0_16px_rgba(139,92,246,0.35)]'
              : 'border-slate-700/80 bg-slate-900/70 text-slate-300 hover:border-violet-400/50 hover:text-violet-100'
          }`}
        >
          <Globe2 className="h-3.5 w-3.5 text-violet-300" />
          <span>UNIVERSE</span>
        </button>

        <div className="h-4 w-px bg-cyan-500/20 shrink-0 mx-0.5" />

        {hosts.map((host) => {
          const isActive = viewMode === 'galaxy' && activeHostId === host.hostId;
          const isLocal = host.hostId === LOCAL_HOST_ID;
          const osBadge = getOsBadge(host);
          const isOffline =
            host.health === 'disconnected' ||
            host.health === 'error' ||
            host.health === 'auth-failed';

          return (
            <button
              key={host.hostId}
              type="button"
              onClick={() => focusGalaxy(host.hostId)}
              title={`${host.label} (${getHealthLabel(host.health)})${host.message ? ` — ${host.message}` : ''}`}
              className={`shrink-0 inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] transition ${
                isActive
                  ? isLocal
                    ? 'border-cyan-400/80 bg-cyan-500/20 text-cyan-100 shadow-[0_0_14px_rgba(0,240,255,0.28)]'
                    : host.os === 'linux'
                      ? 'border-emerald-400/80 bg-emerald-500/20 text-emerald-100 shadow-[0_0_14px_rgba(16,185,129,0.28)]'
                      : 'border-sky-400/80 bg-sky-500/20 text-sky-100 shadow-[0_0_14px_rgba(56,189,248,0.28)]'
                  : isOffline
                    ? 'border-slate-800/90 bg-slate-900/50 text-slate-400 hover:border-slate-600 hover:text-slate-200'
                    : 'border-slate-700/80 bg-slate-900/75 text-slate-200 hover:border-cyan-400/50 hover:text-cyan-100'
              }`}
            >
              <span
                className={`h-2 w-2 rounded-full shrink-0 ${getHealthDotClass(host.health)}`}
              />
              {!isLocal && <Server className="h-3 w-3 text-slate-400 shrink-0" />}
              <span className="font-semibold max-w-[130px] truncate">
                {host.label}
              </span>
              <span
                className={`rounded border px-1 py-0 font-mono text-[9px] font-bold tracking-wider ${osBadge.className}`}
              >
                {osBadge.text}
              </span>
              {host.simulated && !isLocal && (
                <span className="rounded border border-cyan-500/35 bg-cyan-500/10 px-1 py-0 font-mono text-[9px] text-cyan-300">
                  DEMO
                </span>
              )}
            </button>
          );
        })}
      </div>

      {/* Right Actions: Filter Panel + File Transfer + Demo Galaxies + Manage Galaxies + Settings */}
      <div className="flex items-center gap-1.5 shrink-0">
        <button
          type="button"
          onClick={toggleFilterPanel}
          aria-pressed={filterPanelOpen}
          title={
            filterPanelOpen
              ? '프리즘 필터 & 워프 패널 닫기'
              : '프리즘 필터 & 워프 패널 열기'
          }
          className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-semibold transition ${
            filterPanelOpen
              ? 'border-cyan-400/75 bg-cyan-500/20 text-cyan-50 shadow-[0_0_14px_rgba(0,240,255,0.22)]'
              : 'border-slate-700/80 bg-slate-900/75 text-slate-300 hover:border-cyan-400/50 hover:text-cyan-100'
          }`}
        >
          <Filter
            className={`h-3.5 w-3.5 ${filterPanelOpen ? 'text-cyan-300' : 'text-slate-400'}`}
          />
          <span>필터</span>
        </button>

        <button
          type="button"
          onClick={() => {
            if (isTransferDrawerExpanded) {
              closeDrawer();
            } else {
              void openDrawerForHost(activeHostId);
            }
          }}
          title="원격 은하 호스트와 파일을 탐색·업로드·다운로드합니다."
          className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-semibold transition ${
            isTransferDrawerExpanded || activeTransferCount > 0
              ? 'border-cyan-400/75 bg-gradient-to-r from-cyan-500/25 to-emerald-500/20 text-cyan-50 shadow-[0_0_14px_rgba(0,240,255,0.25)]'
              : 'border-slate-700/80 bg-slate-900/75 text-slate-200 hover:border-cyan-400/50 hover:text-cyan-100'
          }`}
        >
          <HardDriveUpload className="h-3.5 w-3.5 text-cyan-300" />
          <span>파일 전송</span>
          {activeTransferCount > 0 && (
            <span className="inline-flex items-center gap-1 rounded-full border border-cyan-300/55 bg-cyan-500/25 px-1.5 py-0 font-mono text-[9px] font-bold text-cyan-100 tabular-nums">
              <span>{activeTransferCount}</span>
              <span>·</span>
              <span>{activeTransferPct}%</span>
            </span>
          )}
        </button>

        <button
          type="button"
          onClick={() => {
            void setMultiGalaxyDemo(!multiGalaxyDemo);
          }}
          title="가상 원격 Linux/Windows 은하 및 은하 간 교차 트래픽을 시뮬레이션합니다."
          className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-semibold transition ${
            multiGalaxyDemo
              ? 'border-emerald-400/70 bg-emerald-500/20 text-emerald-100 shadow-[0_0_14px_rgba(16,185,129,0.25)]'
              : 'border-slate-700/80 bg-slate-900/75 text-slate-300 hover:border-cyan-400/45 hover:text-cyan-100'
          }`}
        >
          <Sparkles
            className={`h-3 w-3 ${multiGalaxyDemo ? 'text-emerald-300' : 'text-cyan-300'}`}
          />
          <span>Demo Galaxies</span>
        </button>

        <button
          type="button"
          onClick={() => setHostRegisterOpen(true)}
          title="원격 은하 호스트를 등록·수정·관리합니다."
          className="inline-flex items-center gap-1.5 rounded-full border border-cyan-400/55 bg-cyan-500/15 px-2.5 py-1 text-[11px] font-semibold text-cyan-100 shadow-[0_0_12px_rgba(0,240,255,0.16)] transition hover:border-cyan-300/85 hover:bg-cyan-500/25"
        >
          <SlidersHorizontal className="h-3.5 w-3.5 text-cyan-300" />
          <span>Manage Galaxies</span>
        </button>

        <button
          type="button"
          onClick={toggleSettingsOpen}
          aria-pressed={settingsOpen}
          title="설정 열기 (시각화 · 성능 · 파일 전송 · HUD 레이아웃)"
          className={`group inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-semibold transition ${
            settingsOpen
              ? 'border-cyan-400/80 bg-cyan-500/25 text-cyan-50 shadow-[0_0_14px_rgba(0,240,255,0.28)]'
              : 'border-slate-700/80 bg-slate-900/75 text-slate-200 hover:border-cyan-400/55 hover:text-cyan-100'
          }`}
        >
          <Settings className="h-3.5 w-3.5 text-cyan-300 transition-transform duration-300 group-hover:rotate-45" />
          <span>설정</span>
        </button>
      </div>
    </nav>
  );
}
