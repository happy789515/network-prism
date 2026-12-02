import { useEffect } from 'react';
import { RotateCcw, X } from 'lucide-react';
import { usePrismStore } from '../store/usePrismStore';
import { ControlDock } from './ControlDock';
import { ElevationBanner } from './ElevationBanner';
import { FilterPanel } from './FilterPanel';
import { NodeInspector } from './NodeInspector';
import { TopTelemetryBar } from './TopTelemetryBar';

export function PrismHud(): JSX.Element {
  const status = usePrismStore((s) => s.status);
  const lastKillResult = usePrismStore((s) => s.lastKillResult);
  const clearKillResult = usePrismStore((s) => s.clearKillResult);
  const killedMockCount = usePrismStore((s) => s.killedMockCount);
  const restoreMockProcesses = usePrismStore((s) => s.restoreMockProcesses);

  useEffect(() => {
    if (!lastKillResult) return;
    const timerId = setTimeout(() => {
      clearKillResult();
    }, 6500);
    return () => clearTimeout(timerId);
  }, [lastKillResult, clearKillResult]);

  return (
    <div className="pointer-events-none fixed inset-0 z-30 flex flex-col justify-between p-3 sm:p-4">
      {/* Top Telemetry + Elevation Fallback Notice + Collision Result Toast */}
      <div className="flex flex-col">
        <TopTelemetryBar />
        <ElevationBanner />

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
      </div>

      {/* Middle Floating Panels: Left Filter & Warp, Right Slide-in Node Inspector */}
      <div className="flex-1 min-h-0 flex items-start justify-between gap-3 py-3">
        <FilterPanel />
        <NodeInspector />
      </div>

      {/* Bottom Capture Mode & Simulation Preset Dock + Mock Satellite Restore */}
      <div className="flex flex-col items-center gap-2">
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
        <ControlDock />
      </div>
    </div>
  );
}
