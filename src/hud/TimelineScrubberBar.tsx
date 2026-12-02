import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import {
  BookmarkPlus,
  ChevronDown,
  ChevronUp,
  Pause,
  Play,
  RotateCcw,
  SkipBack,
  SkipForward,
  X,
} from 'lucide-react';
import {
  DVR_MAX_BOOKMARKS,
  DVR_PLAYBACK_SPEEDS,
  DVR_WINDOW_MS,
} from '../types/dvr';
import { usePrismStore } from '../store/usePrismStore';
import {
  formatClockTime,
  formatDvrDuration,
  formatPps,
  formatReplayOffset,
} from './hudUtils';

const SVG_WIDTH = 600;
const SVG_HEIGHT = 44;
const BASELINE_Y = 40;
const MAX_WAVE_HEIGHT = 30;

interface HoverPreview {
  ratio: number;
  timestampMs: number;
  offsetMs: number;
}

export function TimelineScrubberBar(): JSX.Element {
  const dvrMode = usePrismStore((s) => s.dvrMode);
  const paused = usePrismStore((s) => s.paused);
  const dvrSpeed = usePrismStore((s) => s.dvrSpeed);
  const dvrSnapshot = usePrismStore((s) => s.dvrSnapshot);
  const dvrBookmarks = usePrismStore((s) => s.dvrBookmarks);
  const dvrExpanded = usePrismStore((s) => s.dvrExpanded);

  const setDvrExpanded = usePrismStore((s) => s.setDvrExpanded);
  const seekDvr = usePrismStore((s) => s.seekDvr);
  const stepDvr = usePrismStore((s) => s.stepDvr);
  const toggleDvrPlay = usePrismStore((s) => s.toggleDvrPlay);
  const setDvrSpeed = usePrismStore((s) => s.setDvrSpeed);
  const returnToLive = usePrismStore((s) => s.returnToLive);
  const addDvrBookmark = usePrismStore((s) => s.addDvrBookmark);
  const removeDvrBookmark = usePrismStore((s) => s.removeDvrBookmark);
  const jumpToDvrBookmark = usePrismStore((s) => s.jumpToDvrBookmark);

  const rawId = useId();
  const uid = rawId.replace(/[^a-zA-Z0-9_-]/g, '');

  const trackRef = useRef<HTMLDivElement | null>(null);
  const draggingPointerIdRef = useRef<number | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [hoverPreview, setHoverPreview] = useState<HoverPreview | null>(null);
  const [hoveredPeakTs, setHoveredPeakTs] = useState<number | null>(null);
  const [hoveredBookmarkId, setHoveredBookmarkId] = useState<string | null>(null);

  const isReplay = dvrMode === 'replay';
  const hasFrames = dvrSnapshot.frameCount > 0;
  const hasWindow =
    hasFrames &&
    dvrSnapshot.durationMs > 0 &&
    dvrSnapshot.newestMs > dvrSnapshot.oldestMs;

  const rawOffsetMs = hasFrames
    ? Math.max(0, dvrSnapshot.newestMs - dvrSnapshot.playheadMs)
    : 0;
  const offsetLabel = isReplay ? formatReplayOffset(rawOffsetMs) : 'LIVE';

  const toRatio = useCallback(
    (timestampMs: number): number => {
      if (!hasWindow) return 1;
      const ratio =
        (timestampMs - dvrSnapshot.oldestMs) /
        (dvrSnapshot.newestMs - dvrSnapshot.oldestMs);
      if (!Number.isFinite(ratio)) return 1;
      return Math.min(1, Math.max(0, ratio));
    },
    [hasWindow, dvrSnapshot.oldestMs, dvrSnapshot.newestMs],
  );

  const playheadRatio = isReplay ? toRatio(dvrSnapshot.playheadMs) : 1;
  const playheadX = Math.min(SVG_WIDTH, Math.max(0, playheadRatio * SVG_WIDTH));

  const sparklinePaths = useMemo(() => {
    const bins = dvrSnapshot.bins;
    if (!hasWindow || bins.length < 2) {
      return null;
    }

    const safeMaxPps = Math.max(1, Number.isFinite(dvrSnapshot.maxPps) ? dvrSnapshot.maxPps : 1);
    const stepCount = bins.length - 1;
    const lineSegments: string[] = [];

    for (let i = 0; i < bins.length; i += 1) {
      const x = (i / stepCount) * SVG_WIDTH;
      const rawPps = bins[i].pps;
      const safePps = Number.isFinite(rawPps) && rawPps > 0 ? rawPps : 0;
      const height = Math.min(MAX_WAVE_HEIGHT, (safePps / safeMaxPps) * MAX_WAVE_HEIGHT);
      const y = BASELINE_Y - height;
      lineSegments.push(`${i === 0 ? 'M' : 'L'} ${x.toFixed(2)} ${y.toFixed(2)}`);
    }

    const strokePath = lineSegments.join(' ');
    const areaPath = `${strokePath} L ${SVG_WIDTH} ${BASELINE_Y} L 0 ${BASELINE_Y} Z`;
    return { strokePath, areaPath };
  }, [hasWindow, dvrSnapshot.bins, dvrSnapshot.maxPps]);

  const computePointerTarget = useCallback(
    (clientX: number): { ratio: number; timestampMs: number } | null => {
      const el = trackRef.current;
      if (!el) return null;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0) return null;
      const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
      if (!hasWindow) {
        return {
          ratio: 1,
          timestampMs: dvrSnapshot.newestMs > 0 ? dvrSnapshot.newestMs : 0,
        };
      }
      const timestampMs = Math.round(
        dvrSnapshot.oldestMs + ratio * (dvrSnapshot.newestMs - dvrSnapshot.oldestMs),
      );
      return { ratio, timestampMs };
    },
    [hasWindow, dvrSnapshot.oldestMs, dvrSnapshot.newestMs],
  );

  const handleTrackPointerDown = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      if (e.button !== 0 || !hasFrames) return;
      const target = computePointerTarget(e.clientX);
      if (!target || target.timestampMs <= 0) return;

      e.currentTarget.setPointerCapture(e.pointerId);
      draggingPointerIdRef.current = e.pointerId;
      setIsDragging(true);
      seekDvr(target.timestampMs);
      setHoverPreview({
        ratio: target.ratio,
        timestampMs: target.timestampMs,
        offsetMs: Math.max(0, dvrSnapshot.newestMs - target.timestampMs),
      });
    },
    [hasFrames, computePointerTarget, seekDvr, dvrSnapshot.newestMs],
  );

  const handleTrackPointerMove = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      if (!hasFrames) return;
      const target = computePointerTarget(e.clientX);
      if (!target || target.timestampMs <= 0) return;

      setHoverPreview({
        ratio: target.ratio,
        timestampMs: target.timestampMs,
        offsetMs: Math.max(0, dvrSnapshot.newestMs - target.timestampMs),
      });

      if (draggingPointerIdRef.current === e.pointerId) {
        seekDvr(target.timestampMs);
      }
    },
    [hasFrames, computePointerTarget, dvrSnapshot.newestMs, seekDvr],
  );

  const handleTrackPointerUpOrCancel = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      if (draggingPointerIdRef.current === e.pointerId) {
        if (e.currentTarget.hasPointerCapture(e.pointerId)) {
          e.currentTarget.releasePointerCapture(e.pointerId);
        }
        draggingPointerIdRef.current = null;
        setIsDragging(false);
      }
    },
    [],
  );

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      if (e.ctrlKey || e.metaKey || e.altKey) {
        return;
      }

      const store = usePrismStore.getState();

      if (e.code === 'Space') {
        e.preventDefault();
        store.toggleDvrPlay();
        return;
      }
      if (e.code === 'ArrowLeft') {
        e.preventDefault();
        store.stepDvr(e.shiftKey ? -1000 : -5000);
        return;
      }
      if (e.code === 'ArrowRight') {
        e.preventDefault();
        store.stepDvr(e.shiftKey ? 1000 : 5000);
        return;
      }
      if (e.code === 'KeyL') {
        store.returnToLive();
        return;
      }
      if (e.code === 'KeyB') {
        store.addDvrBookmark();
        return;
      }
      if (e.code === 'BracketLeft') {
        const idx = DVR_PLAYBACK_SPEEDS.indexOf(store.dvrSpeed);
        if (idx > 0) {
          store.setDvrSpeed(DVR_PLAYBACK_SPEEDS[idx - 1]);
        }
        return;
      }
      if (e.code === 'BracketRight') {
        const idx = DVR_PLAYBACK_SPEEDS.indexOf(store.dvrSpeed);
        if (idx >= 0 && idx < DVR_PLAYBACK_SPEEDS.length - 1) {
          store.setDvrSpeed(DVR_PLAYBACK_SPEEDS[idx + 1]);
        }
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  if (!dvrExpanded) {
    return (
      <div
        className={`pointer-events-auto inline-flex items-center gap-2 rounded-full bg-slate-950/75 backdrop-blur-md border px-3 py-1.5 shadow-[0_0_22px_rgba(0,240,255,0.1)] transition ${
          isReplay
            ? paused
              ? 'border-amber-400/50 shadow-[0_0_20px_rgba(245,158,11,0.2)]'
              : 'border-violet-400/50 shadow-[0_0_20px_rgba(139,92,246,0.22)]'
            : 'border-cyan-500/25'
        }`}
      >
        <span
          className={`h-2 w-2 rounded-full ${
            isReplay
              ? paused
                ? 'bg-amber-400 shadow-[0_0_8px_#fbbf24]'
                : 'bg-violet-400 shadow-[0_0_8px_#a78bfa] animate-pulse'
              : 'bg-rose-400 shadow-[0_0_8px_#fb7185] animate-pulse'
          }`}
        />
        <span
          className={`font-mono text-xs font-semibold tabular-nums ${
            isReplay
              ? paused
                ? 'text-amber-200'
                : 'text-violet-200'
              : 'text-cyan-100'
          }`}
        >
          {isReplay
            ? `REPLAY ${offsetLabel}`
            : `DVR REC · ${formatDvrDuration(dvrSnapshot.durationMs)}`}
        </span>

        <div className="h-3.5 w-px bg-slate-700/80" />

        <button
          type="button"
          disabled={!hasFrames}
          onClick={toggleDvrPlay}
          title={paused ? '재생 (Space)' : '일시정지 (Space)'}
          aria-label={paused ? '리플레이 재생' : '리플레이 일시정지'}
          className="inline-flex h-6 w-6 items-center justify-center rounded-full border border-slate-700/80 bg-slate-900/75 text-slate-200 transition hover:border-cyan-400/60 hover:text-cyan-100 disabled:opacity-40"
        >
          {paused ? <Play className="h-3 w-3" /> : <Pause className="h-3 w-3" />}
        </button>

        {isReplay && (
          <button
            type="button"
            onClick={returnToLive}
            title="실시간 LIVE로 복귀 (L)"
            className="inline-flex items-center gap-1 rounded-full border border-amber-400/55 bg-amber-500/20 px-2 py-0.5 font-mono text-[10px] font-bold text-amber-100 transition hover:bg-amber-500/35"
          >
            <RotateCcw className="h-2.5 w-2.5" />
            <span>LIVE</span>
          </button>
        )}

        <button
          type="button"
          onClick={() => setDvrExpanded(true)}
          title="타임라인 펼치기"
          aria-label="타임라인 펼치기"
          className="inline-flex h-6 w-6 items-center justify-center rounded-full border border-slate-700/80 bg-slate-900/75 text-slate-300 transition hover:border-cyan-400/60 hover:text-cyan-100"
        >
          <ChevronUp className="h-3.5 w-3.5" />
        </button>
      </div>
    );
  }

  return (
    <section
      aria-label="Cosmic DVR 타임라인 스크러버"
      className={`pointer-events-auto w-full max-w-4xl rounded-2xl bg-slate-950/75 backdrop-blur-md border px-3.5 py-2.5 space-y-2 transition ${
        isReplay
          ? paused
            ? 'border-amber-400/45 shadow-[0_0_28px_rgba(245,158,11,0.18)]'
            : 'border-violet-400/45 shadow-[0_0_28px_rgba(139,92,246,0.2)]'
          : 'border-cyan-500/25 shadow-[0_0_25px_rgba(0,240,255,0.08)]'
      }`}
    >
      {/* Top Row: Status Badge + Transport + Speed + Bookmark + LIVE Snap + Collapse */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        {/* Status Badge */}
        <div className="flex items-center gap-2 min-w-0">
          {isReplay ? (
            <div
              className={`inline-flex items-center gap-2 rounded-full border px-2.5 py-1 font-mono text-[11px] font-semibold tabular-nums ${
                paused
                  ? 'border-amber-400/55 bg-amber-500/15 text-amber-100 shadow-[0_0_14px_rgba(245,158,11,0.22)]'
                  : 'border-violet-400/55 bg-violet-500/20 text-violet-100 shadow-[0_0_14px_rgba(139,92,246,0.25)]'
              }`}
            >
              <span
                className={`h-2 w-2 rounded-full ${
                  paused
                    ? 'bg-amber-400 shadow-[0_0_8px_#fbbf24]'
                    : 'bg-violet-400 shadow-[0_0_8px_#a78bfa] animate-pulse'
                }`}
              />
              <span>REPLAY {offsetLabel}</span>
              <span className="text-[10px] opacity-75">
                {formatClockTime(dvrSnapshot.playheadMs)}
              </span>
            </div>
          ) : (
            <div className="inline-flex items-center gap-2 rounded-full border border-emerald-400/40 bg-emerald-500/10 px-2.5 py-1 font-mono text-[11px] font-semibold tabular-nums text-emerald-100">
              <span className="h-2 w-2 rounded-full bg-rose-500 shadow-[0_0_8px_#f43f5e] animate-pulse" />
              <span className="text-emerald-200">LIVE REC</span>
              <span className="text-[10px] text-slate-300">
                {formatDvrDuration(dvrSnapshot.durationMs)} / {formatDvrDuration(DVR_WINDOW_MS)}
              </span>
            </div>
          )}
        </div>

        {/* Transport Controls */}
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            disabled={!hasFrames}
            onClick={() => stepDvr(-5000)}
            title="5초 뒤로 (← / Shift+←: -1초)"
            className="inline-flex items-center gap-1 rounded-lg border border-slate-700/80 bg-slate-900/75 px-2 py-1 font-mono text-[11px] font-semibold text-slate-200 transition hover:border-cyan-400/50 hover:text-cyan-100 disabled:opacity-40"
          >
            <SkipBack className="h-3 w-3" />
            <span>-5s</span>
          </button>

          <button
            type="button"
            disabled={!hasFrames}
            onClick={toggleDvrPlay}
            title={paused ? '재생 (Space)' : '일시정지 (Space)'}
            aria-label={paused ? '재생' : '일시정지'}
            className={`inline-flex items-center justify-center rounded-lg border px-2.5 py-1 text-xs font-semibold transition disabled:opacity-40 ${
              paused
                ? 'border-amber-400/60 bg-amber-500/20 text-amber-100 hover:bg-amber-500/30 shadow-[0_0_12px_rgba(245,158,11,0.22)]'
                : isReplay
                  ? 'border-violet-400/60 bg-violet-500/20 text-violet-100 hover:bg-violet-500/30'
                  : 'border-cyan-400/45 bg-cyan-500/15 text-cyan-100 hover:bg-cyan-500/25'
            }`}
          >
            {paused ? <Play className="h-3.5 w-3.5" /> : <Pause className="h-3.5 w-3.5" />}
          </button>

          <button
            type="button"
            disabled={!hasFrames}
            onClick={() => stepDvr(5000)}
            title="5초 앞으로 (→ / Shift+→: +1초)"
            className="inline-flex items-center gap-1 rounded-lg border border-slate-700/80 bg-slate-900/75 px-2 py-1 font-mono text-[11px] font-semibold text-slate-200 transition hover:border-cyan-400/50 hover:text-cyan-100 disabled:opacity-40"
          >
            <span>+5s</span>
            <SkipForward className="h-3 w-3" />
          </button>
        </div>

        {/* Speed Selector + Bookmark + LIVE + Collapse */}
        <div className="flex flex-wrap items-center gap-1.5">
          <div
            role="group"
            aria-label="리플레이 배속"
            className="inline-flex items-center rounded-lg border border-slate-800 bg-slate-900/80 p-0.5"
          >
            {DVR_PLAYBACK_SPEEDS.map((speed) => {
              const active = dvrSpeed === speed;
              return (
                <button
                  key={speed}
                  type="button"
                  onClick={() => setDvrSpeed(speed)}
                  title={`${speed}x 배속 ([ / ] 단축키)`}
                  className={`rounded-md px-1.5 py-0.5 font-mono text-[10px] font-semibold transition ${
                    active
                      ? isReplay
                        ? 'bg-violet-500/35 text-violet-100 border border-violet-400/60 shadow-[0_0_10px_rgba(139,92,246,0.3)]'
                        : 'bg-cyan-500/25 text-cyan-100 border border-cyan-400/55 shadow-[0_0_10px_rgba(34,211,238,0.22)]'
                      : 'text-slate-400 hover:text-slate-200 border border-transparent'
                  }`}
                >
                  {speed}x
                </button>
              );
            })}
          </div>

          <button
            type="button"
            disabled={!hasFrames}
            onClick={() => addDvrBookmark()}
            title="현재 시점 북마크 추가 (B)"
            className="inline-flex items-center gap-1 rounded-lg border border-amber-400/35 bg-amber-500/10 px-2 py-1 font-mono text-[10px] font-semibold text-amber-200 transition hover:border-amber-300/65 hover:bg-amber-500/20 disabled:opacity-40"
          >
            <BookmarkPlus className="h-3 w-3 text-amber-300" />
            <span className="tabular-nums">
              {dvrBookmarks.length}/{DVR_MAX_BOOKMARKS}
            </span>
          </button>

          <button
            type="button"
            onClick={returnToLive}
            title="실시간 LIVE 시점으로 복귀 (L)"
            className={`inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 font-mono text-[10px] font-bold transition ${
              isReplay
                ? 'border-amber-400/75 bg-gradient-to-r from-violet-600/45 to-amber-500/45 text-amber-50 shadow-[0_0_14px_rgba(245,158,11,0.35)] hover:from-violet-500/60 hover:to-amber-500/60 animate-pulse'
                : 'border-emerald-400/45 bg-emerald-500/15 text-emerald-200 hover:bg-emerald-500/25'
            }`}
          >
            <span
              className={`h-1.5 w-1.5 rounded-full ${
                isReplay ? 'bg-amber-300' : 'bg-emerald-400 shadow-[0_0_6px_#34d399]'
              }`}
            />
            <span>LIVE</span>
          </button>

          <button
            type="button"
            onClick={() => setDvrExpanded(false)}
            title="타임라인 접기"
            aria-label="타임라인 접기"
            className="inline-flex h-6 w-6 items-center justify-center rounded-lg border border-slate-700/80 bg-slate-900/75 text-slate-300 transition hover:border-cyan-400/50 hover:text-cyan-100"
          >
            <ChevronDown className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* Bottom Row: Interactive Sparkline Timeline Scrubber */}
      <div className="relative pt-1">
        <div
          ref={trackRef}
          role="slider"
          aria-label="DVR 타임라인 스크러버"
          aria-valuemin={dvrSnapshot.oldestMs}
          aria-valuemax={dvrSnapshot.newestMs}
          aria-valuenow={dvrSnapshot.playheadMs}
          tabIndex={0}
          onPointerDown={handleTrackPointerDown}
          onPointerMove={handleTrackPointerMove}
          onPointerUp={handleTrackPointerUpOrCancel}
          onPointerCancel={handleTrackPointerUpOrCancel}
          onPointerLeave={() => {
            if (!isDragging) {
              setHoverPreview(null);
            }
          }}
          className={`relative h-11 w-full select-none touch-none rounded-xl border bg-slate-900/80 overflow-visible ${
            hasFrames ? 'cursor-ew-resize' : 'cursor-default'
          } ${
            isReplay
              ? 'border-violet-500/35'
              : 'border-cyan-500/25'
          }`}
        >
          {/* SVG Sparkline Waveform */}
          <svg
            viewBox={`0 0 ${SVG_WIDTH} ${SVG_HEIGHT}`}
            preserveAspectRatio="none"
            className="h-full w-full rounded-xl overflow-hidden pointer-events-none"
            aria-hidden="true"
          >
            <defs>
              <linearGradient id={`live-fill-${uid}`} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="#22d3ee" stopOpacity="0.45" />
                <stop offset="100%" stopColor="#0891b2" stopOpacity="0.05" />
              </linearGradient>
              <linearGradient id={`replay-fill-${uid}`} x1="0" y1="0" x2="1" y2="0">
                <stop offset="0%" stopColor="#8b5cf6" stopOpacity="0.52" />
                <stop offset="100%" stopColor="#f59e0b" stopOpacity="0.48" />
              </linearGradient>
              <linearGradient id={`replay-stroke-${uid}`} x1="0" y1="0" x2="1" y2="0">
                <stop offset="0%" stopColor="#a78bfa" />
                <stop offset="100%" stopColor="#fbbf24" />
              </linearGradient>
              <clipPath id={`clip-past-${uid}`}>
                <rect x="0" y="0" width={playheadX} height={SVG_HEIGHT} />
              </clipPath>
              <clipPath id={`clip-future-${uid}`}>
                <rect
                  x={playheadX}
                  y="0"
                  width={Math.max(0, SVG_WIDTH - playheadX)}
                  height={SVG_HEIGHT}
                />
              </clipPath>
            </defs>

            {/* Subtle baseline */}
            <line
              x1="0"
              y1={BASELINE_Y}
              x2={SVG_WIDTH}
              y2={BASELINE_Y}
              stroke="rgba(148, 163, 184, 0.22)"
              strokeWidth="1"
            />

            {sparklinePaths ? (
              isReplay ? (
                <>
                  {/* Future / ahead of playhead */}
                  <g clipPath={`url(#clip-future-${uid})`}>
                    <path
                      d={sparklinePaths.areaPath}
                      fill="rgba(34, 211, 238, 0.1)"
                    />
                    <path
                      d={sparklinePaths.strokePath}
                      fill="none"
                      stroke="rgba(34, 211, 238, 0.38)"
                      strokeWidth="1.4"
                      vectorEffect="non-scaling-stroke"
                    />
                  </g>
                  {/* Past / up to playhead */}
                  <g clipPath={`url(#clip-past-${uid})`}>
                    <path
                      d={sparklinePaths.areaPath}
                      fill={`url(#replay-fill-${uid})`}
                    />
                    <path
                      d={sparklinePaths.strokePath}
                      fill="none"
                      stroke={`url(#replay-stroke-${uid})`}
                      strokeWidth="1.75"
                      vectorEffect="non-scaling-stroke"
                    />
                  </g>
                </>
              ) : (
                <>
                  <path
                    d={sparklinePaths.areaPath}
                    fill={`url(#live-fill-${uid})`}
                  />
                  <path
                    d={sparklinePaths.strokePath}
                    fill="none"
                    stroke="#22d3ee"
                    strokeWidth="1.6"
                    vectorEffect="non-scaling-stroke"
                  />
                </>
              )
            ) : null}
          </svg>

          {!sparklinePaths && (
            <div className="pointer-events-none absolute inset-0 flex items-center justify-center font-mono text-[10px] text-slate-400">
              {hasFrames ? '타임라인 윈도우 수집 중...' : '패킷 히스토리 대기 중...'}
            </div>
          )}

          {/* Auto Burst-Peak Markers (top edge) */}
          {hasWindow &&
            dvrSnapshot.burstPeaks.map((peak) => {
              const pct = toRatio(peak.timestampMs) * 100;
              const isHovered = hoveredPeakTs === peak.timestampMs;
              return (
                <button
                  key={`peak-${peak.timestampMs}`}
                  type="button"
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation();
                    seekDvr(peak.timestampMs);
                  }}
                  onMouseEnter={() => setHoveredPeakTs(peak.timestampMs)}
                  onMouseLeave={() => setHoveredPeakTs(null)}
                  style={{ left: `${pct}%` }}
                  aria-label={`트래픽 피크 ${formatPps(peak.pps)} PPS (${formatClockTime(peak.timestampMs)})`}
                  className="group absolute -top-1 -translate-x-1/2 z-10 p-1 focus:outline-none"
                >
                  <span className="block h-2 w-2 rotate-45 rounded-[2px] border border-amber-200/90 bg-rose-500 shadow-[0_0_8px_rgba(244,63,94,0.85)] transition group-hover:scale-125" />
                  {isHovered && (
                    <span className="pointer-events-none absolute bottom-full left-1/2 mb-1 -translate-x-1/2 whitespace-nowrap rounded-md border border-rose-400/50 bg-slate-950/95 px-2 py-0.5 font-mono text-[10px] font-semibold text-rose-100 shadow-lg">
                      ⚡ {formatPps(peak.pps)} PPS · {formatClockTime(peak.timestampMs)}
                    </span>
                  )}
                </button>
              );
            })}

          {/* Manual Bookmark Pins */}
          {hasWindow &&
            dvrBookmarks.map((bm) => {
              const pct = toRatio(bm.timestampMs) * 100;
              const isHovered = hoveredBookmarkId === bm.id;
              return (
                <div
                  key={bm.id}
                  style={{ left: `${pct}%` }}
                  onMouseEnter={() => setHoveredBookmarkId(bm.id)}
                  onMouseLeave={() => setHoveredBookmarkId(null)}
                  className="group absolute bottom-0.5 -translate-x-1/2 z-20 flex items-center"
                >
                  <button
                    type="button"
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={(e) => {
                      e.stopPropagation();
                      jumpToDvrBookmark(bm.id);
                    }}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      removeDvrBookmark(bm.id);
                    }}
                    aria-label={`북마크 ${bm.label} (${formatClockTime(bm.timestampMs)})`}
                    className="p-1 focus:outline-none"
                  >
                    <span className="block h-2.5 w-2.5 rotate-45 border border-amber-100 bg-amber-300 shadow-[0_0_10px_#fbbf24] transition group-hover:scale-125" />
                  </button>

                  {isHovered && (
                    <div className="absolute bottom-full left-1/2 mb-1.5 -translate-x-1/2 flex items-center gap-1.5 whitespace-nowrap rounded-md border border-amber-400/55 bg-slate-950/95 px-2 py-0.5 font-mono text-[10px] text-amber-100 shadow-lg">
                      <span>
                        ★ {bm.label} · {formatPps(bm.pps)} PPS
                      </span>
                      <button
                        type="button"
                        onPointerDown={(e) => e.stopPropagation()}
                        onClick={(e) => {
                          e.stopPropagation();
                          removeDvrBookmark(bm.id);
                        }}
                        title="북마크 삭제"
                        aria-label="북마크 삭제"
                        className="rounded p-0.5 text-slate-400 hover:bg-rose-500/25 hover:text-rose-200"
                      >
                        <X className="h-2.5 w-2.5" />
                      </button>
                    </div>
                  )}
                </div>
              );
            })}

          {/* Hover Time Preview Line & Tooltip */}
          {hoverPreview && hasWindow && (
            <div
              style={{ left: `${hoverPreview.ratio * 100}%` }}
              className="pointer-events-none absolute inset-y-0 z-10"
            >
              <div className="h-full w-px bg-slate-200/45" />
              <div
                style={{
                  transform:
                    hoverPreview.ratio < 0.12
                      ? 'translateX(0%)'
                      : hoverPreview.ratio > 0.88
                        ? 'translateX(-100%)'
                        : 'translateX(-50%)',
                }}
                className="absolute bottom-full left-0 mb-1.5 whitespace-nowrap rounded-md border border-cyan-400/45 bg-slate-950/95 px-2 py-0.5 font-mono text-[10px] font-semibold tabular-nums text-cyan-100 shadow-lg"
              >
                {formatReplayOffset(hoverPreview.offsetMs)} ·{' '}
                {formatClockTime(hoverPreview.timestampMs)}
              </div>
            </div>
          )}

          {/* Playhead Needle */}
          {hasFrames && (
            <div
              style={{ left: `${playheadRatio * 100}%` }}
              className="pointer-events-none absolute inset-y-0 z-20 -translate-x-1/2"
            >
              <div
                className={`h-full w-0.5 ${
                  isReplay
                    ? paused
                      ? 'bg-amber-300 shadow-[0_0_10px_#fbbf24]'
                      : 'bg-violet-300 shadow-[0_0_10px_#a78bfa]'
                    : 'bg-cyan-300 shadow-[0_0_10px_#22d3ee]'
                }`}
              />
              <div
                className={`absolute -top-1 left-1/2 h-2.5 w-2.5 -translate-x-1/2 rounded-full border border-white/80 ${
                  isReplay
                    ? paused
                      ? 'bg-amber-400 shadow-[0_0_10px_#fbbf24]'
                      : 'bg-violet-400 shadow-[0_0_10px_#a78bfa]'
                    : 'bg-cyan-400 shadow-[0_0_10px_#22d3ee]'
                }`}
              />
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
