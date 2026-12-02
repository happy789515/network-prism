import { useRef } from 'react';
import { useFrame } from '@react-three/fiber';
import type { ProcessNodeDto, RemoteStarDto, TickSummaryDto } from '../types/network';
import { dvrBuffer } from '../store/dvrBuffer';
import { ingestReplayFrame, sceneBuffer } from '../store/ringBuffer';
import { usePrismStore } from '../store/usePrismStore';

interface CachedReplayHudFrame {
  summary: TickSummaryDto;
  processes: ProcessNodeDto[];
  remoteStars: RemoteStarDto[];
}

const HUD_SYNC_INTERVAL_MS = 180;
const LIVE_EDGE_SNAP_MS = 30;

/**
 * Invisible R3F driver mounted first inside `<Canvas>` to advance the unified
 * cosmos simulation clock (`sceneBuffer.cosmosTimeSec`) and drain DVR replay frames.
 */
export function CosmosClockDriver(): null {
  const lastHudSyncRef = useRef(0);
  const lastFrameRef = useRef<CachedReplayHudFrame | null>(null);

  useFrame((_, delta) => {
    const dt = Math.min(delta, 0.05);
    sceneBuffer.liveCosmosTimeSec += dt;

    const store = usePrismStore.getState();

    if (store.dvrMode === 'live') {
      lastFrameRef.current = null;
      if (!store.paused) {
        sceneBuffer.cosmosTimeSec = sceneBuffer.liveCosmosTimeSec;
      }
      return;
    }

    // Clamp replay playhead against the sliding DVR window even while paused
    const oldest = dvrBuffer.getOldestFrame();
    if (oldest && dvrBuffer.getDvrPlayheadMs() < oldest.frame.timestampMs) {
      store.seekDvr(oldest.frame.timestampMs);
      return;
    }

    if (store.paused) {
      return;
    }

    const speed = store.dvrSpeed;
    sceneBuffer.cosmosTimeSec += dt * speed;

    const prevMs = dvrBuffer.getDvrPlayheadMs();
    const nextMs = prevMs + dt * 1000 * speed;
    const drained = dvrBuffer.drainFramesBetween(prevMs, nextMs);

    for (let i = 0; i < drained.length; i += 1) {
      const { frame, keyframe } = drained[i];
      ingestReplayFrame({
        targetMs: frame.timestampMs,
        targetSimTimeSec: frame.simTimeSec,
        summary: frame.summary,
        photons: frame.photons,
        keyProcesses: keyframe ? keyframe.processes : null,
        keyRemoteStars: keyframe ? keyframe.remoteStars : null,
      });

      const procs = keyframe
        ? keyframe.processes
        : (lastFrameRef.current?.processes ?? store.processes);
      const stars = keyframe
        ? keyframe.remoteStars
        : (lastFrameRef.current?.remoteStars ?? store.remoteStars);

      if (lastFrameRef.current) {
        lastFrameRef.current.summary = frame.summary;
        lastFrameRef.current.processes = procs;
        lastFrameRef.current.remoteStars = stars;
      } else {
        lastFrameRef.current = {
          summary: frame.summary,
          processes: procs,
          remoteStars: stars,
        };
      }
    }

    dvrBuffer.setDvrPlayheadMs(nextMs);

    const now = performance.now();
    if (now - lastHudSyncRef.current >= HUD_SYNC_INTERVAL_MS) {
      lastHudSyncRef.current = now;
      const cached = lastFrameRef.current;
      store.syncReplayHud(
        cached ? cached.summary : store.summary,
        cached ? cached.processes : store.processes,
        cached ? cached.remoteStars : store.remoteStars,
        nextMs,
      );
    }

    const latest = dvrBuffer.getLatestFrame();
    if (latest && nextMs >= latest.frame.timestampMs - LIVE_EDGE_SNAP_MS) {
      lastFrameRef.current = null;
      store.returnToLive();
    }
  });

  return null;
}
