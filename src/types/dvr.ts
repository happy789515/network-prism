export type DvrMode = 'live' | 'replay';

export type DvrPlaybackSpeed = 0.25 | 0.5 | 1 | 2;

export const DVR_PLAYBACK_SPEEDS: readonly DvrPlaybackSpeed[] = [0.25, 0.5, 1, 2];

export const DVR_WINDOW_MS = 120_000;

export const DVR_MAX_BOOKMARKS = 8;

export const DVR_MAX_AUTO_PEAKS = 6;

export interface DvrSparklineBin {
  timestampMs: number;
  pps: number;
  bytesPerSec: number;
}

export interface DvrPeakMarker {
  timestampMs: number;
  pps: number;
  bytesPerSec: number;
}

export interface DvrBookmark {
  id: string;
  timestampMs: number;
  label: string;
  pps: number;
  bytesPerSec: number;
}

export interface DvrHudSnapshot {
  oldestMs: number;
  newestMs: number;
  playheadMs: number;
  durationMs: number;
  frameCount: number;
  maxPps: number;
  bins: DvrSparklineBin[];
  burstPeaks: DvrPeakMarker[];
}
