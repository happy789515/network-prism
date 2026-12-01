import { useEffect, useState } from 'react';
import { AlertTriangle, ShieldAlert } from 'lucide-react';
import { usePrismStore } from '../store/usePrismStore';

export function ElevationBanner(): JSX.Element | null {
  const status = usePrismStore((s) => s.status);
  const requestElevation = usePrismStore((s) => s.requestElevation);
  const setMode = usePrismStore((s) => s.setMode);

  const needsBanner =
    status.health === 'elevation-required' ||
    status.health === 'fallback-simulation';

  const [dismissed, setDismissed] = useState(false);

  useEffect(() => {
    if (needsBanner) {
      setDismissed(false);
    }
  }, [needsBanner, status.health, status.message]);

  if (!needsBanner || dismissed) {
    return null;
  }

  const isFallback = status.health === 'fallback-simulation';

  return (
    <div className="pointer-events-auto mx-auto mt-2 w-full max-w-4xl rounded-xl bg-slate-950/85 backdrop-blur-md border border-amber-400/35 shadow-[0_0_25px_rgba(251,191,36,0.14)] px-4 py-2.5 flex flex-wrap items-center justify-between gap-3">
      <div className="flex items-start sm:items-center gap-3 min-w-0 flex-1">
        <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-amber-400/40 bg-amber-500/15 text-amber-300">
          {isFallback ? (
            <AlertTriangle className="h-4 w-4" />
          ) : (
            <ShieldAlert className="h-4 w-4" />
          )}
        </span>
        <div className="min-w-0">
          <div className="text-xs font-semibold text-amber-200">
            Windows Raw Socket 실시간 캡처에는 관리자 권한이 필요합니다
          </div>
          <p className="text-[11px] text-slate-300/90 leading-snug mt-0.5">
            {status.message ??
              '현재 드라이버 무설치 Raw Socket(SIO_RCVALL) 접근 권한이 없어 안전한 시뮬레이션 모드로 폴백되었습니다.'}
          </p>
        </div>
      </div>

      <div className="flex items-center gap-2 shrink-0">
        <button
          type="button"
          onClick={() => {
            void requestElevation();
          }}
          className="rounded-lg border border-amber-400/50 bg-amber-500/20 px-3 py-1.5 text-xs font-semibold text-amber-100 transition hover:bg-amber-500/30"
        >
          관리자 권한으로 재실행
        </button>
        <button
          type="button"
          onClick={() => {
            setDismissed(true);
            void setMode('simulation');
          }}
          className="rounded-lg border border-slate-700/80 bg-slate-900/75 px-3 py-1.5 text-xs font-medium text-slate-200 transition hover:border-cyan-500/40 hover:text-cyan-100"
        >
          시뮬레이션 계속 사용
        </button>
      </div>
    </div>
  );
}
