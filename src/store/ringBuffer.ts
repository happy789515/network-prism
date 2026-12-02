import type {
  PacketTickBatch,
  PhotonSpawnDto,
  ProcessNodeDto,
  ProtocolKind,
  RemoteStarDto,
  TickSummaryDto,
} from '../types/network';
import { clearLinkActivity } from '../scene/prismPalette';

export interface PendingPhotonEntry extends PhotonSpawnDto {
  ageOffsetSec?: number;
  spawnSimTimeSec?: number;
}

export interface SelectedNodeRef {
  kind: 'core' | 'process' | 'remote';
  id: string;
}

export interface SatelliteRuntime extends ProcessNodeDto {
  orbitRadius: number;
  orbitAngle: number;
  orbitSpeed: number;
  inclination: number;
  lastSeenMs: number;
}

export interface RemoteStarRuntime extends RemoteStarDto {
  x: number;
  y: number;
  z: number;
  lastSeenMs: number;
}

export interface BlackHoleRuntime {
  ip: string;
  hostname: string | null;
  subnetGroup: string;
  primaryProtocol: ProtocolKind;
  x: number;
  y: number;
  z: number;
  createdAtSec: number | null;
  dissolvingAtSec: number | null;
  blockedAtMs: number;
  absorbedPackets: number;
  lastAbsorbSec: number;
  simulated: boolean;
  seed: number;
}

export const MAX_PHOTON_QUEUE = 4096;
export const COLLISION_IMPACT_DURATION_SEC = 1.15;
export const COLLISION_TOTAL_DURATION_SEC = 2.80;
export const BLACK_HOLE_DISSOLVE_DURATION_SEC = 1.15;

const STALE_NODE_TTL_MS = 25_000;
const DESTROYED_PID_TTL_MS = 30_000;
const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));
const GOLDEN_RATIO_CONJUGATE = 0.6180339887498949;
const PLASTIC_CONSTANT_INV = 0.7548776662466927;
const GALAXY_MIN_RADIUS = 38;
const GALAXY_MAX_RADIUS = 115;

export interface PlanetCollisionEvent {
  pid: number;
  processName: string;
  startSec: number | null;
  impacted: boolean;
  impactX: number;
  impactY: number;
  impactZ: number;
  approachAngle: number;
  approachElev: number;
  seed: number;
  onImpact?: () => void;
}

export interface PrismSceneBuffer {
  pendingPhotons: PendingPhotonEntry[];
  satellites: Map<number, SatelliteRuntime>;
  remoteStars: Map<string, RemoteStarRuntime>;
  blackHoles: Map<string, BlackHoleRuntime>;
  hostnames: Map<string, string>;
  latestSummary: TickSummaryDto;
  activeCollisions: Map<number, PlanetCollisionEvent>;
  destroyedPids: Map<number, number>;
  cameraShakeUntilSec: number;
  cameraShakeIntensity: number;
  cosmosTimeSec: number;
  liveCosmosTimeSec: number;
  replayMode: boolean;
  replayPaused: boolean;
  playbackSpeed: number;
  photonPoolResetSeq: number;
  temporalPulseSec: number;
}

export const sceneBuffer: PrismSceneBuffer = {
  pendingPhotons: [],
  satellites: new Map(),
  remoteStars: new Map(),
  blackHoles: new Map(),
  hostnames: new Map(),
  latestSummary: {
    timestampMs: 0,
    packetsPerSec: 0,
    bytesInPerSec: 0,
    bytesOutPerSec: 0,
    activeProcesses: 0,
    activeRemoteStars: 0,
  },
  activeCollisions: new Map(),
  destroyedPids: new Map(),
  cameraShakeUntilSec: 0,
  cameraShakeIntensity: 0,
  cosmosTimeSec: 0,
  liveCosmosTimeSec: 0,
  replayMode: false,
  replayPaused: false,
  playbackSpeed: 1,
  photonPoolResetSeq: 0,
  temporalPulseSec: -999,
};

let nextCollisionSeq = 1;

export function triggerPlanetCollision(
  pid: number,
  processName: string,
  onImpact?: () => void,
): void {
  const existing = sceneBuffer.activeCollisions.get(pid);
  if (existing && !existing.impacted) {
    return;
  }

  const seq = nextCollisionSeq;
  nextCollisionSeq += 1;
  const seed = hashFnv1a(`${pid}:${seq}`, 0x517cc1b7);
  const sat = sceneBuffer.satellites.get(pid);

  const approachAngle = ((seed & 0xffff) / 0xffff) * Math.PI * 2;
  const approachElev = 0.28 + (((seed >>> 16) & 0xff) / 255) * 0.42;

  sceneBuffer.activeCollisions.set(pid, {
    pid,
    processName,
    startSec: null,
    impacted: false,
    impactX: sat ? Math.cos(sat.orbitAngle) * sat.orbitRadius : 10,
    impactY: 0,
    impactZ: sat ? Math.sin(sat.orbitAngle) * sat.orbitRadius : 0,
    approachAngle,
    approachElev,
    seed,
    onImpact,
  });
}

export function markProcessDestroyed(pid: number, ttlMs = DESTROYED_PID_TTL_MS): void {
  sceneBuffer.destroyedPids.set(pid, Date.now() + ttlMs);
}

export function unmarkProcessDestroyed(pid: number): void {
  sceneBuffer.destroyedPids.delete(pid);
}

export function clearDestroyedProcesses(): void {
  sceneBuffer.destroyedPids.clear();
}

export function isProcessDestroyed(pid: number, nowMs = Date.now()): boolean {
  const expiresAt = sceneBuffer.destroyedPids.get(pid);
  if (expiresAt === undefined) return false;
  if (expiresAt <= nowMs) {
    sceneBuffer.destroyedPids.delete(pid);
    return false;
  }
  return true;
}

function deriveSubnetGroup(ip: string): string {
  const parts = ip.split('.');
  if (parts.length === 4) {
    return `${parts[0]}.${parts[1]}.0.0/16`;
  }
  return '0.0.0.0/16';
}

export function spawnBlackHole(
  ip: string,
  meta?: {
    hostname?: string | null;
    subnetGroup?: string;
    primaryProtocol?: ProtocolKind;
    blockedAtMs?: number;
    simulated?: boolean;
  },
): BlackHoleRuntime {
  const existingStar = sceneBuffer.remoteStars.get(ip);
  const existingBh = sceneBuffer.blackHoles.get(ip);
  const subnetGroup =
    meta?.subnetGroup ??
    existingStar?.subnetGroup ??
    existingBh?.subnetGroup ??
    deriveSubnetGroup(ip);
  const hostname =
    meta?.hostname ??
    existingStar?.hostname ??
    sceneBuffer.hostnames.get(ip) ??
    existingBh?.hostname ??
    null;
  const primaryProtocol: ProtocolKind =
    meta?.primaryProtocol ??
    existingStar?.primaryProtocol ??
    existingBh?.primaryProtocol ??
    'TCP';
  const blockedAtMs = meta?.blockedAtMs ?? Date.now();
  const simulated = meta?.simulated ?? existingBh?.simulated ?? false;

  let x: number;
  let y: number;
  let z: number;
  if (existingStar) {
    x = existingStar.x;
    y = existingStar.y;
    z = existingStar.z;
  } else if (existingBh) {
    x = existingBh.x;
    y = existingBh.y;
    z = existingBh.z;
  } else {
    [x, y, z] = computeStarPosition(ip, subnetGroup);
  }

  const bh: BlackHoleRuntime = {
    ip,
    hostname,
    subnetGroup,
    primaryProtocol,
    x,
    y,
    z,
    createdAtSec: null,
    dissolvingAtSec: null,
    blockedAtMs,
    absorbedPackets: 0,
    lastAbsorbSec: -999,
    simulated,
    seed: existingBh?.seed ?? hashFnv1a(`${ip}:${blockedAtMs}`, 0x9e3779b9),
  };

  sceneBuffer.blackHoles.set(ip, bh);
  sceneBuffer.remoteStars.delete(ip);
  sceneBuffer.cameraShakeIntensity = Math.max(sceneBuffer.cameraShakeIntensity, 0.55);

  return bh;
}

export function dissolveBlackHole(ip: string): void {
  const bh = sceneBuffer.blackHoles.get(ip);
  if (bh && bh.dissolvingAtSec === null) {
    bh.dissolvingAtSec = -1;
  }
}

export function recordBlackHoleAbsorption(
  ip: string,
  elapsedSec: number,
  count = 1,
): void {
  const bh = sceneBuffer.blackHoles.get(ip);
  if (bh && bh.dissolvingAtSec === null) {
    bh.absorbedPackets += Math.max(1, count);
    bh.lastAbsorbSec = elapsedSec;
  }
}

export function clearAllBlackHoles(instant = false): void {
  if (instant) {
    sceneBuffer.blackHoles.clear();
    return;
  }
  for (const bh of sceneBuffer.blackHoles.values()) {
    if (bh.dissolvingAtSec === null) {
      bh.dissolvingAtSec = -1;
    }
  }
}

let nextSatelliteSlot = 0;

interface SatelliteOrbitParams {
  orbitRadius: number;
  orbitAngle: number;
  orbitSpeed: number;
  inclination: number;
}

const satelliteOrbitCache = new Map<number, SatelliteOrbitParams>();

export function clearSatelliteOrbitCache(): void {
  satelliteOrbitCache.clear();
  nextSatelliteSlot = 0;
}

function hashFnv1a(input: string, seed = 0x811c9dc5): number {
  let hash = seed >>> 0;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/**
 * Computes deterministic 3D spiral-galaxy coordinates (r = 38..115) for a remote star,
 * clustering stars that share the same /16 subnetGroup along one of 4 spiral arms.
 */
export function computeStarPosition(ip: string, subnetGroup: string): [number, number, number] {
  const subnetHash = hashFnv1a(subnetGroup, 0x811c9dc5);
  const ipHashA = hashFnv1a(ip, 0x9e3779b9);
  const ipHashB = hashFnv1a(`${subnetGroup}:${ip}`, 0x85ebca6b);

  const armCount = 4;
  const armIndex = subnetHash % armCount;
  const armBaseAngle = (armIndex / armCount) * Math.PI * 2;

  const subnetRadialUnit = ((subnetHash >>> 8) & 0xffff) / 0xffff;
  const ipRadialUnit = (ipHashA & 0xffff) / 0xffff;
  const radialBlend = subnetRadialUnit * 0.62 + ipRadialUnit * 0.38;
  const r = GALAXY_MIN_RADIUS + radialBlend * (GALAXY_MAX_RADIUS - GALAXY_MIN_RADIUS);

  const subnetAngularSpread = (((subnetHash >>> 24) & 0xff) / 255 - 0.5) * 0.55;
  const ipAngularJitter = (((ipHashA >>> 16) & 0xffff) / 0xffff - 0.5) * 0.42;
  const spiralTwist = (r - GALAXY_MIN_RADIUS) * 0.032;
  const theta = armBaseAngle + spiralTwist + subnetAngularSpread + ipAngularJitter;

  const diskThickness = 13 * (1 - (r - GALAXY_MIN_RADIUS) / 155);
  const verticalUnit = (ipHashB & 0xffff) / 0xffff - 0.5;
  const y = verticalUnit * diskThickness;

  const x = Math.cos(theta) * r;
  const z = Math.sin(theta) * r;

  return [x, y, z];
}

function createSatelliteRuntime(proc: ProcessNodeDto, nowMs: number): SatelliteRuntime {
  let orbit = satelliteOrbitCache.get(proc.pid);
  if (!orbit) {
    const slot = nextSatelliteSlot;
    nextSatelliteSlot += 1;

    const radialUnit = (slot * GOLDEN_RATIO_CONJUGATE) % 1;
    orbit = {
      orbitRadius: 8 + radialUnit * 8,
      orbitAngle: (slot * GOLDEN_ANGLE) % (Math.PI * 2),
      orbitSpeed: 0.14 + (1 - radialUnit) * 0.18,
      inclination: (((slot * PLASTIC_CONSTANT_INV) % 1) - 0.5) * 0.32,
    };
    satelliteOrbitCache.set(proc.pid, orbit);
  }

  return {
    ...proc,
    orbitRadius: orbit.orbitRadius,
    orbitAngle: orbit.orbitAngle,
    orbitSpeed: orbit.orbitSpeed,
    inclination: orbit.inclination,
    lastSeenMs: nowMs,
  };
}

/**
 * Replaces satellites, remoteStars, summary, cosmos clock, and pre-warmed photons
 * for a DVR snapshot or live return without touching live blackHoles.
 */
export function applyReplaySnapshot(params: {
  targetMs: number;
  targetSimTimeSec: number;
  summary: TickSummaryDto;
  processes: ProcessNodeDto[];
  remoteStars: RemoteStarDto[];
  prewarmPhotons: PendingPhotonEntry[];
}): void {
  const { targetMs, targetSimTimeSec, summary, processes, remoteStars, prewarmPhotons } = params;

  sceneBuffer.satellites.clear();
  for (let i = 0; i < processes.length; i += 1) {
    const proc = processes[i];
    sceneBuffer.satellites.set(proc.pid, createSatelliteRuntime(proc, targetMs));
  }

  sceneBuffer.remoteStars.clear();
  for (let i = 0; i < remoteStars.length; i += 1) {
    const star = remoteStars[i];
    const resolvedHostname = star.hostname ?? sceneBuffer.hostnames.get(star.ip) ?? null;
    if (resolvedHostname) {
      sceneBuffer.hostnames.set(star.ip, resolvedHostname);
    }
    const activeBh = sceneBuffer.blackHoles.get(star.ip);
    if (activeBh && activeBh.dissolvingAtSec === null && !sceneBuffer.replayMode) {
      if (resolvedHostname) {
        activeBh.hostname = resolvedHostname;
      }
      continue;
    }
    const [x, y, z] = computeStarPosition(star.ip, star.subnetGroup);
    sceneBuffer.remoteStars.set(star.ip, {
      ...star,
      hostname: resolvedHostname,
      x,
      y,
      z,
      lastSeenMs: targetMs,
    });
  }

  sceneBuffer.latestSummary = summary;
  sceneBuffer.cosmosTimeSec = targetSimTimeSec;
  clearLinkActivity();
  sceneBuffer.pendingPhotons = prewarmPhotons
    .slice(0, MAX_PHOTON_QUEUE)
    .map((p) => ({ ...p }));
  sceneBuffer.photonPoolResetSeq += 1;
}

/**
 * Ingests a single historical DVR frame during replay playback without touching blackHoles.
 */
export function ingestReplayFrame(params: {
  targetMs: number;
  targetSimTimeSec: number;
  summary: TickSummaryDto;
  photons: PhotonSpawnDto[];
  keyProcesses: ProcessNodeDto[] | null;
  keyRemoteStars: RemoteStarDto[] | null;
}): void {
  const { targetMs, targetSimTimeSec, summary, photons, keyProcesses, keyRemoteStars } = params;

  sceneBuffer.latestSummary = summary;

  if (keyProcesses !== null) {
    const activePids = new Set<number>();
    for (let i = 0; i < keyProcesses.length; i += 1) {
      const proc = keyProcesses[i];
      activePids.add(proc.pid);
      const existing = sceneBuffer.satellites.get(proc.pid);
      if (existing) {
        existing.name = proc.name;
        existing.bytesInPerSec = proc.bytesInPerSec;
        existing.bytesOutPerSec = proc.bytesOutPerSec;
        existing.totalBytes = proc.totalBytes;
        existing.activeConnections = proc.activeConnections;
        existing.lastSeenMs = targetMs;
      } else {
        sceneBuffer.satellites.set(proc.pid, createSatelliteRuntime(proc, targetMs));
      }
    }
    for (const pid of sceneBuffer.satellites.keys()) {
      if (!activePids.has(pid)) {
        sceneBuffer.satellites.delete(pid);
      }
    }
  }

  if (keyRemoteStars !== null) {
    const activeIps = new Set<string>();
    for (let i = 0; i < keyRemoteStars.length; i += 1) {
      const star = keyRemoteStars[i];
      activeIps.add(star.ip);
      const resolvedHostname = star.hostname ?? sceneBuffer.hostnames.get(star.ip) ?? null;
      if (resolvedHostname) {
        sceneBuffer.hostnames.set(star.ip, resolvedHostname);
      }
      const existing = sceneBuffer.remoteStars.get(star.ip);
      if (existing) {
        existing.hostname = resolvedHostname;
        existing.subnetGroup = star.subnetGroup;
        existing.primaryProtocol = star.primaryProtocol;
        existing.bytesPerSec = star.bytesPerSec;
        existing.totalBytes = star.totalBytes;
        existing.packetCount = star.packetCount;
        existing.lastSeenMs = targetMs;
      } else {
        const [x, y, z] = computeStarPosition(star.ip, star.subnetGroup);
        sceneBuffer.remoteStars.set(star.ip, {
          ...star,
          hostname: resolvedHostname,
          x,
          y,
          z,
          lastSeenMs: targetMs,
        });
      }
    }
    for (const ip of sceneBuffer.remoteStars.keys()) {
      if (!activeIps.has(ip)) {
        sceneBuffer.remoteStars.delete(ip);
      }
    }
  }

  const queue = sceneBuffer.pendingPhotons;
  for (let i = 0; i < photons.length; i += 1) {
    queue.push({
      ...photons[i],
      spawnSimTimeSec: targetSimTimeSec,
    });
  }
  if (queue.length > MAX_PHOTON_QUEUE) {
    queue.splice(0, queue.length - MAX_PHOTON_QUEUE);
  }
}

/**
 * Ingests a 20-33ms PacketTickBatch into the mutable zero-GC scene buffer without
 * triggering React state updates.
 */
export function ingestTickBatch(batch: PacketTickBatch): void {
  const nowMs = batch.summary.timestampMs > 0 ? batch.summary.timestampMs : Date.now();
  sceneBuffer.latestSummary = batch.summary;

  for (const [pid, expiresAt] of sceneBuffer.destroyedPids) {
    if (expiresAt <= nowMs) {
      sceneBuffer.destroyedPids.delete(pid);
    }
  }

  for (let i = 0; i < batch.resolvedHosts.length; i += 1) {
    const patch = batch.resolvedHosts[i];
    sceneBuffer.hostnames.set(patch.ip, patch.hostname);
    const existingStar = sceneBuffer.remoteStars.get(patch.ip);
    if (existingStar) {
      existingStar.hostname = patch.hostname;
    }
    const existingBh = sceneBuffer.blackHoles.get(patch.ip);
    if (existingBh) {
      existingBh.hostname = patch.hostname;
    }
  }

  for (let i = 0; i < batch.processes.length; i += 1) {
    const proc = batch.processes[i];
    if (sceneBuffer.destroyedPids.has(proc.pid)) {
      continue;
    }
    const existing = sceneBuffer.satellites.get(proc.pid);
    if (existing) {
      existing.name = proc.name;
      existing.bytesInPerSec = proc.bytesInPerSec;
      existing.bytesOutPerSec = proc.bytesOutPerSec;
      existing.totalBytes = proc.totalBytes;
      existing.activeConnections = proc.activeConnections;
      existing.lastSeenMs = nowMs;
    } else {
      sceneBuffer.satellites.set(proc.pid, createSatelliteRuntime(proc, nowMs));
    }
  }

  for (let i = 0; i < batch.remoteStars.length; i += 1) {
    const star = batch.remoteStars[i];
    const resolvedHostname = star.hostname ?? sceneBuffer.hostnames.get(star.ip) ?? null;
    if (resolvedHostname) {
      sceneBuffer.hostnames.set(star.ip, resolvedHostname);
    }

    const activeBh = sceneBuffer.blackHoles.get(star.ip);
    if (activeBh && activeBh.dissolvingAtSec === null) {
      if (resolvedHostname) {
        activeBh.hostname = resolvedHostname;
      }
      continue;
    }

    const existing = sceneBuffer.remoteStars.get(star.ip);
    if (existing) {
      existing.hostname = resolvedHostname;
      existing.subnetGroup = star.subnetGroup;
      existing.primaryProtocol = star.primaryProtocol;
      existing.bytesPerSec = star.bytesPerSec;
      existing.totalBytes = star.totalBytes;
      existing.packetCount = star.packetCount;
      existing.lastSeenMs = nowMs;
    } else {
      const [x, y, z] = computeStarPosition(star.ip, star.subnetGroup);
      sceneBuffer.remoteStars.set(star.ip, {
        ...star,
        hostname: resolvedHostname,
        x,
        y,
        z,
        lastSeenMs: nowMs,
      });
    }
  }

  const queue = sceneBuffer.pendingPhotons;
  for (let i = 0; i < batch.photons.length; i += 1) {
    const photon = batch.photons[i];
    if (sceneBuffer.destroyedPids.has(photon.pid)) {
      continue;
    }
    queue.push(photon);
  }
  if (queue.length > MAX_PHOTON_QUEUE) {
    queue.splice(0, queue.length - MAX_PHOTON_QUEUE);
  }

  const staleCutoff = nowMs - STALE_NODE_TTL_MS;
  for (const [pid, sat] of sceneBuffer.satellites) {
    if (sat.lastSeenMs < staleCutoff) {
      sceneBuffer.satellites.delete(pid);
    }
  }
  for (const [ip, star] of sceneBuffer.remoteStars) {
    if (star.lastSeenMs < staleCutoff) {
      sceneBuffer.remoteStars.delete(ip);
    }
  }
}
