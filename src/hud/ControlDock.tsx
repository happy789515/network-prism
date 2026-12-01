import { Radio, Sparkles } from 'lucide-react';
import { usePrismStore } from '../store/usePrismStore';
import { SIMULATION_PRESETS } from './hudUtils';

export function ControlDock(): JSX.Element {
  const status = usePrismStore((s) => s.status);
  const setMode = usePrismStore((s) => s.setMode);
  const setPreset = usePrismStore((s) => s.setPreset);

  const showPresets =
    status.mode === 'simulation' ||
    status.health === 'fallback-simulation' ||
    status.health === 'elevation-required';

  return (
    <div className="pointer-events-auto mx-auto max-w-full rounded-2xl bg-slate-950/70 backdrop-blur-md border border-cyan-500/20 shadow-[0_0_25px_rgba(0,240,255,0.08)] px-3 py-2 flex flex-wrap items-center justify-center gap-2.5">
      {/* Capture Mode Switcher */}
      <div className="inline-flex items-center rounded-xl border border-slate-800/90 bg-slate-900/80 p-1">
        <button
          type="button"
          onClick={() => {
            void setMode('simulation');
          }}
          className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-semibold transition ${
            status.mode === 'simulation'
              ? 'bg-cyan-500/20 text-cyan-100 border border-cyan-400/45 shadow-[0_0_14px_rgba(0,240,255,0.18)]'
              : 'text-slate-400 hover:text-slate-200 border border-transparent'
          }`}
        >
          <Sparkles className="h-3.5 w-3.5" />
          <span>시뮬레이션 모드</span>
        </button>

        <button
          type="button"
          onClick={() => {
            void setMode('live');
          }}
          className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-semibold transition ${
            status.mode === 'live'
              ? 'bg-emerald-500/20 text-emerald-100 border border-emerald-400/45 shadow-[0_0_14px_rgba(16,185,129,0.2)]'
              : 'text-slate-400 hover:text-slate-200 border border-transparent'
          }`}
        >
          <Radio className="h-3.5 w-3.5" />
          <span>실시간 캡처(Windows)</span>
        </button>
      </div>

      {/* Simulation Presets */}
      {showPresets ? (
        <>
          <div className="h-6 w-px bg-cyan-500/20 hidden md:block" />
          <div className="flex flex-wrap items-center justify-center gap-1.5">
            {SIMULATION_PRESETS.map((preset) => {
              const active = status.preset === preset.id;
              return (
                <button
                  key={preset.id}
                  type="button"
                  title={`${preset.subtitle} — ${preset.tooltip}`}
                  onClick={() => {
                    void setPreset(preset.id);
                  }}
                  className={`group rounded-xl border px-2.5 py-1.5 text-left transition ${
                    active
                      ? 'border-cyan-400/60 bg-cyan-500/20 text-cyan-100 shadow-[0_0_16px_rgba(0,240,255,0.2)]'
                      : 'border-slate-800/80 bg-slate-900/55 text-slate-300 hover:border-cyan-500/35 hover:bg-slate-900/85 hover:text-cyan-100'
                  }`}
                >
                  <div className="font-mono text-[11px] font-semibold leading-tight">
                    {preset.label}
                  </div>
                  <div
                    className={`text-[10px] leading-tight mt-0.5 ${
                      active ? 'text-cyan-300/90' : 'text-slate-400 group-hover:text-slate-300'
                    }`}
                  >
                    {preset.subtitle}
                  </div>
                </button>
              );
            })}
          </div>
        </>
      ) : (
        <div className="px-2 text-xs text-emerald-300/90 font-mono">
          {status.boundInterfaceIp
            ? `NIC 바인딩: ${status.boundInterfaceIp}`
            : 'Windows Raw Socket / ETW 실캡처 수신 중'}
        </div>
      )}
    </div>
  );
}
