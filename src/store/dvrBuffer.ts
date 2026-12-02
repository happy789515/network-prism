import {
  DVR_MAX_AUTO_PEAKS,
  DVR_WINDOW_MS,
  type DvrHudSnapshot,
  type DvrPeakMarker,
  type DvrSparklineBin,
} from '../types/dvr';
import {
  LOCAL_HOST_ID,
  type PacketTickBatch,
  type PhotonSpawnDto,
  type ProcessNodeDto,
  type RemoteStarDto,
  type TickSummaryDto,
} from '../types/network';
import { sceneBuffer, type PendingPhotonEntry } from './ringBuffer';

export const MAX_FRAMES = 5120;
export const KEYFRAME_INTERVAL_MS = 500;
export const MAX_PHOTONS_PER_FRAME = 96;
export const SPARKLINE_BIN_COUNT = 120;

const MAX_PREWARM_PHOTONS = 280;
const COMPACT_HEAD_THRESHOLD = 512;
const PEAK_MIN_SPACING_MS = 6000;

export interface DvrKeyframe {
  id: number;
  timestampMs: number;
  processes: ProcessNodeDto[];
  remoteStars: RemoteStarDto[];
}

export interface DvrTickFrame {
  seq: number;
  timestampMs: number;
  simTimeSec: number;
  summary: TickSummaryDto;
  photons: PhotonSpawnDto[];
  keyframeId: number;
}

export const EMPTY_DVR_HUD_SNAPSHOT: DvrHudSnapshot = {
  oldestMs: 0,
  newestMs: 0,
  playheadMs: 0,
  durationMs: 0,
  frameCount: 0,
  maxPps: 0,
  bins: [],
  burstPeaks: [],
};

let frames: DvrTickFrame[] = [];
let head = 0;
const keyframes = new Map<number, DvrKeyframe>();
let lastKeyframe: DvrKeyframe | null = null;
let nextKeyframeId = 1;
let prevTimestampMs = 0;
let dvrPlayheadMs = 0;
let lastDeliveredKeyframeId = -1;

function lowerBoundTimestamp(minTs: number): number {
  let lo = head;
  let hi = frames.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (frames[mid].timestampMs < minTs) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

function upperBoundTimestamp(maxTs: number): number {
  let lo = head;
  let hi = frames.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (frames[mid].timestampMs <= maxTs) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

export const dvrBuffer = {
  recordLiveBatch(batch: PacketTickBatch, liveCosmosTimeSec: number): void {
    if ((batch.hostId ?? LOCAL_HOST_ID) !== LOCAL_HOST_ID) {
      return;
    }
    let timestampMs = batch.summary.timestampMs > 0 ? batch.summary.timestampMs : Date.now();
    if (timestampMs <= prevTimestampMs) {
      timestampMs = prevTimestampMs + 1;
    }
    prevTimestampMs = timestampMs;

    for (let i = 0; i < batch.resolvedHosts.length; i += 1) {
      const patch = batch.resolvedHosts[i];
      sceneBuffer.hostnames.set(patch.ip, patch.hostname);
    }

    if (!lastKeyframe || timestampMs - lastKeyframe.timestampMs >= KEYFRAME_INTERVAL_MS) {
      const kf: DvrKeyframe = {
        id: nextKeyframeId,
        timestampMs,
        processes: batch.processes.map((p) => ({ ...p })),
        remoteStars: batch.remoteStars.map((s) => ({
          ...s,
          hostname: s.hostname ?? sceneBuffer.hostnames.get(s.ip) ?? null,
        })),
      };
      nextKeyframeId += 1;
      keyframes.set(kf.id, kf);
      lastKeyframe = kf;
    }

    const normalizedSummary: TickSummaryDto = {
      ...batch.summary,
      timestampMs,
    };

    const photons =
      batch.photons.length > MAX_PHOTONS_PER_FRAME
        ? batch.photons.slice(0, MAX_PHOTONS_PER_FRAME)
        : batch.photons.slice();

    frames.push({
      seq: batch.seq,
      timestampMs,
      simTimeSec: liveCosmosTimeSec,
      summary: normalizedSummary,
      photons,
      keyframeId: lastKeyframe.id,
    });

    const cutoffMs = timestampMs - DVR_WINDOW_MS;
    while (
      head < frames.length - 1 &&
      (frames[head].timestampMs < cutoffMs || frames.length - head > MAX_FRAMES)
    ) {
      head += 1;
    }

    if (head > COMPACT_HEAD_THRESHOLD) {
      frames = frames.slice(head);
      head = 0;
    }

    const oldestActiveKeyframeId = frames[head].keyframeId;
    for (const kfId of keyframes.keys()) {
      if (kfId < oldestActiveKeyframeId) {
        keyframes.delete(kfId);
      }
    }
  },

  getFrameAtOrBefore(
    targetMs: number,
  ): { frame: DvrTickFrame; index: number; keyframe: DvrKeyframe } | null {
    if (head >= frames.length) {
      return null;
    }
    let idx = upperBoundTimestamp(targetMs) - 1;
    if (idx < head) {
      idx = head;
    }
    const frame = frames[idx];
    const keyframe = keyframes.get(frame.keyframeId);
    if (!keyframe) {
      return null;
    }
    return { frame, index: idx, keyframe };
  },

  getLatestFrame(): { frame: DvrTickFrame; keyframe: DvrKeyframe } | null {
    if (head >= frames.length) {
      return null;
    }
    const frame = frames[frames.length - 1];
    const keyframe = keyframes.get(frame.keyframeId);
    if (!keyframe) {
      return null;
    }
    return { frame, keyframe };
  },

  getOldestFrame(): { frame: DvrTickFrame; keyframe: DvrKeyframe } | null {
    if (head >= frames.length) {
      return null;
    }
    const frame = frames[head];
    const keyframe = keyframes.get(frame.keyframeId);
    if (!keyframe) {
      return null;
    }
    return { frame, keyframe };
  },

  collectPrewarmPhotons(targetMs: number, windowMs = 1100): PendingPhotonEntry[] {
    if (head >= frames.length) {
      return [];
    }
    const startIdx = lowerBoundTimestamp(targetMs - windowMs);
    const endExclusive = upperBoundTimestamp(targetMs);
    const localOrigin = sceneBuffer.galaxyOrigins.get(LOCAL_HOST_ID) ?? [0, 0, 0];

    const candidates: PendingPhotonEntry[] = [];
    for (let i = startIdx; i < endExclusive; i += 1) {
      const frame = frames[i];
      const ageOffsetSec = (targetMs - frame.timestampMs) / 1000;
      if (ageOffsetSec < 0 || ageOffsetSec > 1.25) {
        continue;
      }
      for (let j = 0; j < frame.photons.length; j += 1) {
        candidates.push({
          ...frame.photons[j],
          hostId: LOCAL_HOST_ID,
          galaxyOrigin: localOrigin,
          ageOffsetSec,
          spawnSimTimeSec: frame.simTimeSec,
        });
      }
    }

    if (candidates.length <= MAX_PREWARM_PHOTONS) {
      return candidates;
    }

    const sampled: PendingPhotonEntry[] = new Array<PendingPhotonEntry>(MAX_PREWARM_PHOTONS);
    for (let i = 0; i < MAX_PREWARM_PHOTONS; i += 1) {
      const srcIdx = Math.floor((i * candidates.length) / MAX_PREWARM_PHOTONS);
      sampled[i] = candidates[srcIdx];
    }
    return sampled;
  },

  drainFramesBetween(
    fromMsExclusive: number,
    toMsInclusive: number,
  ): Array<{ frame: DvrTickFrame; keyframe: DvrKeyframe | null }> {
    if (head >= frames.length || toMsInclusive <= fromMsExclusive) {
      return [];
    }
    const startIdx = upperBoundTimestamp(fromMsExclusive);
    const drained: Array<{ frame: DvrTickFrame; keyframe: DvrKeyframe | null }> = [];
    for (let i = startIdx; i < frames.length; i += 1) {
      const frame = frames[i];
      if (frame.timestampMs > toMsInclusive) {
        break;
      }
      let keyframe: DvrKeyframe | null = null;
      if (frame.keyframeId !== lastDeliveredKeyframeId) {
        keyframe = keyframes.get(frame.keyframeId) ?? null;
        lastDeliveredKeyframeId = frame.keyframeId;
      }
      drained.push({ frame, keyframe });
    }
    return drained;
  },

  buildHudSnapshot(playheadMs: number): DvrHudSnapshot {
    const frameCount = frames.length - head;
    if (frameCount <= 0) {
      return EMPTY_DVR_HUD_SNAPSHOT;
    }

    const oldestMs = frames[head].timestampMs;
    const newestMs = frames[frames.length - 1].timestampMs;
    const durationMs = Math.max(0, newestMs - oldestMs);
    const clampedPlayhead =
      playheadMs > 0 ? Math.min(newestMs, Math.max(oldestMs, playheadMs)) : newestMs;

    const ppsSums = new Float64Array(SPARKLINE_BIN_COUNT);
    const bytesSums = new Float64Array(SPARKLINE_BIN_COUNT);
    const counts = new Uint32Array(SPARKLINE_BIN_COUNT);

    for (let i = head; i < frames.length; i += 1) {
      const f = frames[i];
      const ratio = durationMs > 0 ? (f.timestampMs - oldestMs) / durationMs : 0;
      const binIdx = Math.min(
        SPARKLINE_BIN_COUNT - 1,
        Math.max(0, Math.floor(ratio * SPARKLINE_BIN_COUNT)),
      );
      ppsSums[binIdx] += f.summary.packetsPerSec;
      bytesSums[binIdx] += f.summary.bytesInPerSec + f.summary.bytesOutPerSec;
      counts[binIdx] += 1;
    }

    const bins: DvrSparklineBin[] = new Array<DvrSparklineBin>(SPARKLINE_BIN_COUNT);
    const binWidthMs = durationMs / SPARKLINE_BIN_COUNT;
    let lastValidPps = 0;
    let lastValidBytes = 0;

    for (let b = 0; b < SPARKLINE_BIN_COUNT; b += 1) {
      const ts =
        SPARKLINE_BIN_COUNT > 1
          ? Math.round(oldestMs + (b / (SPARKLINE_BIN_COUNT - 1)) * durationMs)
          : oldestMs;
      const count = counts[b];
      if (count > 0) {
        const pps = Math.round(ppsSums[b] / count);
        const bytesPerSec = Math.round(bytesSums[b] / count);
        lastValidPps = pps;
        lastValidBytes = bytesPerSec;
        bins[b] = { timestampMs: ts, pps, bytesPerSec };
      } else if (binWidthMs < 50) {
        bins[b] = { timestampMs: ts, pps: lastValidPps, bytesPerSec: lastValidBytes };
      } else {
        bins[b] = { timestampMs: ts, pps: 0, bytesPerSec: 0 };
      }
    }

    let sumPps = 0;
    let maxPps = 0;
    for (let b = 0; b < bins.length; b += 1) {
      sumPps += bins[b].pps;
      if (bins[b].pps > maxPps) {
        maxPps = bins[b].pps;
      }
    }
    const mean = sumPps / bins.length;
    let sqDiffSum = 0;
    for (let b = 0; b < bins.length; b += 1) {
      const diff = bins[b].pps - mean;
      sqDiffSum += diff * diff;
    }
    const stdDev = Math.sqrt(sqDiffSum / bins.length);
    const threshold = Math.max(20, mean + 1.35 * stdDev);

    const candidates: DvrPeakMarker[] = [];
    for (let b = 0; b < bins.length; b += 1) {
      const curr = bins[b].pps;
      if (curr < threshold) {
        continue;
      }
      const prev = b > 0 ? bins[b - 1].pps : -1;
      const next = b < bins.length - 1 ? bins[b + 1].pps : -1;
      const isLocalMax =
        bins.length === 1 ||
        (b === 0
          ? curr > next
          : b === bins.length - 1
            ? curr >= prev
            : curr >= prev && curr > next);
      if (isLocalMax) {
        candidates.push({
          timestampMs: bins[b].timestampMs,
          pps: curr,
          bytesPerSec: bins[b].bytesPerSec,
        });
      }
    }

    candidates.sort((a, b) => b.pps - a.pps);
    const burstPeaks: DvrPeakMarker[] = [];
    for (let i = 0; i < candidates.length; i += 1) {
      if (burstPeaks.length >= DVR_MAX_AUTO_PEAKS) {
        break;
      }
      const cand = candidates[i];
      let tooClose = false;
      for (let j = 0; j < burstPeaks.length; j += 1) {
        if (Math.abs(cand.timestampMs - burstPeaks[j].timestampMs) < PEAK_MIN_SPACING_MS) {
          tooClose = true;
          break;
        }
      }
      if (!tooClose) {
        burstPeaks.push(cand);
      }
    }
    burstPeaks.sort((a, b) => a.timestampMs - b.timestampMs);

    return {
      oldestMs,
      newestMs,
      playheadMs: clampedPlayhead,
      durationMs,
      frameCount,
      maxPps,
      bins,
      burstPeaks,
    };
  },

  clear(): void {
    frames = [];
    head = 0;
    keyframes.clear();
    lastKeyframe = null;
    nextKeyframeId = 1;
    prevTimestampMs = 0;
    dvrPlayheadMs = 0;
    lastDeliveredKeyframeId = -1;
  },

  setDvrPlayheadMs(ms: number): void {
    dvrPlayheadMs = ms;
  },

  getDvrPlayheadMs(): number {
    return dvrPlayheadMs;
  },

  setLastDeliveredKeyframeId(id: number): void {
    lastDeliveredKeyframeId = id;
  },
};
