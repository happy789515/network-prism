import { Cpu, Disc3, Globe, Star, X } from 'lucide-react';
import { LOCAL_HOST_ID } from '../types/network';
import { sceneBuffer, starKey } from '../store/ringBuffer';
import { usePrismStore } from '../store/usePrismStore';
import { formatBytesPerSec } from './hudUtils';

export function FavoritesBar(): JSX.Element | null {
  const hosts = usePrismStore((s) => s.hosts);
  const favoriteProcesses = usePrismStore((s) => s.favoriteProcesses);
  const favoriteRemotes = usePrismStore((s) => s.favoriteRemotes);
  const processes = usePrismStore((s) => s.processes);
  const remoteStars = usePrismStore((s) => s.remoteStars);
  const blockedIps = usePrismStore((s) => s.blockedIps);
  const activeHostId = usePrismStore((s) => s.activeHostId);
  const selectedNode = usePrismStore((s) => s.selectedNode);
  const selectNode = usePrismStore((s) => s.selectNode);
  const toggleFavoriteProcess = usePrismStore((s) => s.toggleFavoriteProcess);
  const toggleFavoriteRemote = usePrismStore((s) => s.toggleFavoriteRemote);

  if (favoriteProcesses.length === 0 && favoriteRemotes.length === 0) {
    return null;
  }

  const activeHost = hosts.find((h) => h.hostId === activeHostId) ?? hosts[0];
  const resolvedHostId = activeHost?.hostId ?? activeHostId ?? LOCAL_HOST_ID;
  const isLocalHost = resolvedHostId === LOCAL_HOST_ID;
  const activeHostLabel = activeHost?.label ?? 'My PC';

  return (
    <div
      aria-label="즐겨찾기 고정 바"
      className="pointer-events-auto mt-2 w-full rounded-xl bg-slate-950/70 backdrop-blur-md border border-amber-400/25 shadow-[0_0_20px_rgba(251,191,36,0.08)] px-3 py-1.5 flex items-center gap-2 overflow-hidden"
    >
      <div className="flex items-center gap-1.5 shrink-0 pr-2 border-r border-amber-400/20">
        <Star className="h-3.5 w-3.5 text-amber-300 fill-amber-400" />
        <span className="font-mono text-[10px] font-semibold uppercase tracking-wider text-amber-200">
          즐겨찾기
        </span>
        {!isLocalHost && (
          <span
            className={`rounded border px-1 py-0 font-mono text-[9px] font-semibold max-w-[96px] truncate ${
              activeHost?.os === 'linux'
                ? 'border-emerald-400/40 bg-emerald-500/15 text-emerald-200'
                : 'border-sky-400/40 bg-sky-500/15 text-sky-200'
            }`}
            title={`현재 은하: ${activeHostLabel}`}
          >
            {activeHostLabel}
          </span>
        )}
      </div>

      <div className="flex-1 min-w-0 flex items-center gap-1.5 overflow-x-auto cosmos-scrollbar py-0.5">
        {favoriteProcesses.map((procName) => {
          const lower = procName.toLowerCase();
          const matchingProcs = processes.filter(
            (p) => p.name.toLowerCase() === lower,
          );
          const primaryProc =
            matchingProcs.length > 0
              ? matchingProcs.reduce((best, cur) =>
                  cur.bytesInPerSec + cur.bytesOutPerSec >
                  best.bytesInPerSec + best.bytesOutPerSec
                    ? cur
                    : best,
                )
              : null;
          const totalRate = matchingProcs.reduce(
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
              key={`fav-proc-${resolvedHostId}-${lower}`}
              className={`shrink-0 inline-flex items-center rounded-full border transition ${
                isSelected
                  ? 'border-amber-300/75 bg-amber-500/20 text-amber-50 shadow-[0_0_12px_rgba(251,191,36,0.22)]'
                  : primaryProc
                    ? 'border-amber-400/30 bg-slate-900/75 text-slate-100 hover:border-amber-300/60 hover:bg-slate-900'
                    : 'border-slate-700/70 bg-slate-900/50 text-slate-400'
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
                title={
                  primaryProc
                    ? `${isLocalHost ? '' : `[${activeHostLabel}] `}${procName} (PID ${primaryProc.pid})로 워프`
                    : `${isLocalHost ? '' : `[${activeHostLabel}] `}${procName} (현재 비활성 대기 중)`
                }
                className="inline-flex items-center gap-1.5 pl-2.5 pr-1.5 py-1 text-[11px] disabled:cursor-default"
              >
                <Star className="h-3 w-3 text-amber-300 fill-amber-400 shrink-0" />
                <Cpu className="h-3 w-3 text-blue-400 shrink-0" />
                <span className="font-medium max-w-[115px] truncate">
                  {procName}
                </span>
                {primaryProc ? (
                  <span className="font-mono text-[10px] tabular-nums text-cyan-200">
                    {formatBytesPerSec(totalRate)}
                  </span>
                ) : (
                  <span className="rounded bg-slate-800/90 px-1 py-0.2 font-mono text-[9px] text-slate-400">
                    대기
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
                className="pr-2 pl-0.5 py-1 text-slate-400 hover:text-amber-200 transition"
              >
                <X className="h-3 w-3" />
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
              key={`fav-remote-${resolvedHostId}-${ip}`}
              className={`shrink-0 inline-flex items-center rounded-full border transition ${
                isSelected
                  ? blocked
                    ? 'border-violet-400/80 bg-violet-500/25 text-violet-50 shadow-[0_0_12px_rgba(167,139,250,0.28)]'
                    : 'border-amber-300/75 bg-amber-500/20 text-amber-50 shadow-[0_0_12px_rgba(251,191,36,0.22)]'
                  : blocked
                    ? 'border-amber-500/45 bg-violet-950/55 text-amber-100 hover:border-amber-400/75'
                    : star
                      ? 'border-amber-400/30 bg-slate-900/75 text-slate-100 hover:border-amber-300/60 hover:bg-slate-900'
                      : 'border-slate-700/70 bg-slate-900/50 text-slate-400 hover:border-slate-500/70'
              }`}
            >
              <button
                type="button"
                onClick={() =>
                  selectNode({ kind: 'remote', id: ip, hostId: resolvedHostId })
                }
                title={
                  blocked
                    ? `${isLocalHost ? '' : `[${activeHostLabel}] `}블랙홀 ${hostname ?? ip}로 워프`
                    : `${isLocalHost ? '' : `[${activeHostLabel}] `}${hostname ?? ip} (${ip})로 워프`
                }
                className="inline-flex items-center gap-1.5 pl-2.5 pr-1.5 py-1 text-[11px]"
              >
                <Star className="h-3 w-3 text-amber-300 fill-amber-400 shrink-0" />
                {blocked ? (
                  <Disc3
                    className="h-3 w-3 text-amber-400 shrink-0 animate-spin"
                    style={{ animationDuration: '6s' }}
                  />
                ) : (
                  <Globe className="h-3 w-3 text-amber-300 shrink-0" />
                )}
                <span className="font-mono max-w-[130px] truncate">
                  {hostname ?? ip}
                </span>
                {blocked ? (
                  <span className="rounded border border-amber-400/45 bg-amber-500/20 px-1 py-0.2 font-mono text-[9px] font-semibold text-amber-200">
                    블랙홀
                  </span>
                ) : star ? (
                  <span className="font-mono text-[10px] tabular-nums text-cyan-200">
                    {formatBytesPerSec(star.bytesPerSec)}
                  </span>
                ) : (
                  <span className="rounded bg-slate-800/90 px-1 py-0.2 font-mono text-[9px] text-slate-400">
                    대기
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
                className="pr-2 pl-0.5 py-1 text-slate-400 hover:text-amber-200 transition"
              >
                <X className="h-3 w-3" />
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}
