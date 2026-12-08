import {
  LOCAL_HOST_ID,
  type HostInfoDto,
  type PacketTickBatch,
  type PhotonSpawnDto,
  type ProcessNodeDto,
  type ProtocolKind,
  type RemoteStarDto,
  type TickSummaryDto,
} from '../types/network';
import { clearLinkActivity } from '../scene/prismPalette';
import {
  EMPTY_TOPOLOGY_HIGHLIGHT,
  type TopologyHighlightState,
} from './topologyIndex';

export function satKey(hostId: string, pid: number): string {
  return `${hostId}:${pid}`;
}

export function starKey(hostId: string, ip: string): string {
  return `${hostId}:${ip}`;
}

export interface PendingPhotonEntry extends PhotonSpawnDto {
  hostId: string;
  galaxyOrigin: [number, number, number];
  ageOffsetSec?: number;
  spawnSimTimeSec?: number;
}

export interface SelectedNodeRef {
  kind: 'core' | 'process' | 'remote';
  id: string;
  hostId?: string;
}

export interface SatelliteRuntime extends ProcessNodeDto {
  hostId: string;
  galaxyOrigin: [number, number, number];
  orbitRadius: number;
  orbitAngle: number;
  orbitSpeed: number;
  inclination: number;
  lastSeenMs: number;
}

export interface RemoteStarRuntime extends RemoteStarDto {
  hostId: string;
  galaxyOrigin: [number, number, number];
  x: number;
  y: number;
  z: number;
  lastSeenMs: number;
}

export interface BlackHoleRuntime {
  hostId: string;
  galaxyOrigin: [number, number, number];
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
const DEFAULT_ORIGIN: [number, number, number] = [0, 0, 0];

export interface PlanetCollisionEvent {
  hostId: string;
  galaxyOrigin: [number, number, number];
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

export interface ActiveTransferVfxState {
  transferId: string;
  hostId: string;
  direction: 'upload' | 'download';
  progress: number; // 0..1
  bytesPerSec: number;
  status: 'queued' | 'transferring' | 'verifying' | 'completed' | 'failed' | 'cancelled';
  completedAtSec: number | null;
}

export interface UpsertActiveTransferInput {
  transferId: string;
  hostId: string;
  direction: 'upload' | 'download';
  totalBytes: number;
  transferredBytes: number;
  bytesPerSec: number;
  status: ActiveTransferVfxState['status'];
}

export interface PrismSceneBuffer {
  pendingPhotons: PendingPhotonEntry[];
  satellites: Map<string, SatelliteRuntime>;
  remoteStars: Map<string, RemoteStarRuntime>;
  blackHoles: Map<string, BlackHoleRuntime>;
  hostnames: Map<string, string>;
  latestSummary: TickSummaryDto;
  activeCollisions: Map<string, PlanetCollisionEvent>;
  activeTransfers: Map<string, ActiveTransferVfxState>;
  destroyedPids: Map<string, number>;
  galaxyOrigins: Map<string, [number, number, number]>;
  hostSummaries: Map<string, TickSummaryDto>;
  hostIpToHostId: Map<string, string>;
  hostOwnIps: Map<string, Set<string>>;
  activeHostId: string;
  viewMode: 'galaxy' | 'universe';
  cameraShakeUntilSec: number;
  cameraShakeIntensity: number;
  cosmosTimeSec: number;
  liveCosmosTimeSec: number;
  replayMode: boolean;
  replayPaused: boolean;
  playbackSpeed: number;
  photonPoolResetSeq: number;
  temporalPulseSec: number;
  windowMinimized: boolean;
  topologyHighlight: TopologyHighlightState;
  upsertActiveTransfer: (job: UpsertActiveTransferInput) => void;
  pruneCompletedTransfers: (nowSec: number, ttlSec?: number) => void;
}

function isTerminalTransferStatus(status: ActiveTransferVfxState['status']): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled';
}

export function upsertActiveTransfer(job: UpsertActiveTransferInput): void {
  const existing = sceneBuffer.activeTransfers.get(job.transferId);
  const progress =
    job.totalBytes > 0
      ? Math.max(0, Math.min(1, job.transferredBytes / job.totalBytes))
      : job.status === 'completed'
        ? 1
        : 0;
  const terminal = isTerminalTransferStatus(job.status);
  const completedAtSec = terminal
    ? (existing?.completedAtSec ?? performance.now() / 1000)
    : null;

  if (existing) {
    existing.hostId = job.hostId;
    existing.direction = job.direction;
    existing.progress = progress;
    existing.bytesPerSec = job.bytesPerSec;
    existing.status = job.status;
    existing.completedAtSec = completedAtSec;
  } else {
    sceneBuffer.activeTransfers.set(job.transferId, {
      transferId: job.transferId,
      hostId: job.hostId,
      direction: job.direction,
      progress,
      bytesPerSec: job.bytesPerSec,
      status: job.status,
      completedAtSec,
    });
  }
}

export function pruneCompletedTransfers(nowSec: number, ttlSec = 2.6): void {
  for (const [transferId, entry] of sceneBuffer.activeTransfers) {
    if (entry.completedAtSec !== null && nowSec - entry.completedAtSec >= ttlSec) {
      sceneBuffer.activeTransfers.delete(transferId);
    }
  }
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
  activeTransfers: new Map(),
  destroyedPids: new Map(),
  galaxyOrigins: new Map([[LOCAL_HOST_ID, [0, 0, 0]]]),
  hostSummaries: new Map(),
  hostIpToHostId: new Map(),
  hostOwnIps: new Map([[LOCAL_HOST_ID, new Set()]]),
  activeHostId: LOCAL_HOST_ID,
  viewMode: 'galaxy',
  cameraShakeUntilSec: 0,
  cameraShakeIntensity: 0,
  cosmosTimeSec: 0,
  liveCosmosTimeSec: 0,
  replayMode: false,
  replayPaused: false,
  playbackSpeed: 1,
  photonPoolResetSeq: 0,
  temporalPulseSec: -999,
  windowMinimized: false,
  topologyHighlight: EMPTY_TOPOLOGY_HIGHLIGHT,
  upsertActiveTransfer,
  pruneCompletedTransfers,
};

export function setTopologyHighlight(highlight: TopologyHighlightState): void {
  sceneBuffer.topologyHighlight = highlight;
}

/**
 * Updates minimized state (distinct from merely losing focus). When truly
 * minimized to the taskbar, visual-only photon spawns are skipped/flushed so
 * resuming rendering never stalls on a stale backlog while DVR & node maps
 * continue recording normally.
 */
export function setWindowMinimized(minimized: boolean): void {
  sceneBuffer.windowMinimized = minimized;
  sceneBuffer.pendingPhotons.length = 0;
}

function getGalaxyOrigin(hostId: string): [number, number, number] {
  return sceneBuffer.galaxyOrigins.get(hostId) ?? DEFAULT_ORIGIN;
}

function originsEqual(
  a: [number, number, number] | undefined,
  b: [number, number, number],
): boolean {
  return Boolean(a && a[0] === b[0] && a[1] === b[1] && a[2] === b[2]);
}

function isPeerRoutableHostIp(ip: string): boolean {
  return ip.length > 0 && ip !== '0.0.0.0' && !ip.startsWith('127.');
}

export function syncHostsToSceneBuffer(hosts: HostInfoDto[]): void {
  const validHostIds = new Set<string>();
  sceneBuffer.hostIpToHostId.clear();
  sceneBuffer.hostOwnIps.clear();

  if (hosts.length === 0) {
    sceneBuffer.galaxyOrigins.set(LOCAL_HOST_ID, [0, 0, 0]);
    sceneBuffer.hostOwnIps.set(LOCAL_HOST_ID, new Set());
    validHostIds.add(LOCAL_HOST_ID);
  }

  for (let i = 0; i < hosts.length; i += 1) {
    const host = hosts[i];
    validHostIds.add(host.hostId);
    const nextOrigin: [number, number, number] = [
      host.galaxyOrigin[0],
      host.galaxyOrigin[1],
      host.galaxyOrigin[2],
    ];
    const prevOrigin = sceneBuffer.galaxyOrigins.get(host.hostId);
    sceneBuffer.galaxyOrigins.set(host.hostId, nextOrigin);

    const ownSet = new Set<string>();
    for (let j = 0; j < host.hostIps.length; j += 1) {
      const ip = host.hostIps[j];
      ownSet.add(ip);
      if (!isPeerRoutableHostIp(ip)) {
        continue;
      }
      // Keep LOCAL_HOST_ID ownership authoritative if another host reports a colliding IP.
      if (!sceneBuffer.hostIpToHostId.has(ip) || host.hostId === LOCAL_HOST_ID) {
        sceneBuffer.hostIpToHostId.set(ip, host.hostId);
      }
    }
    sceneBuffer.hostOwnIps.set(host.hostId, ownSet);

    if (!originsEqual(prevOrigin, nextOrigin)) {
      for (const sat of sceneBuffer.satellites.values()) {
        if (sat.hostId === host.hostId) {
          sat.galaxyOrigin = nextOrigin;
        }
      }
      for (const star of sceneBuffer.remoteStars.values()) {
        if (star.hostId === host.hostId) {
          star.galaxyOrigin = nextOrigin;
          const [x, y, z] = computeStarPosition(star.ip, star.subnetGroup, nextOrigin);
          star.x = x;
          star.y = y;
          star.z = z;
        }
      }
      for (const bh of sceneBuffer.blackHoles.values()) {
        if (bh.hostId === host.hostId) {
          bh.galaxyOrigin = nextOrigin;
          const [x, y, z] = computeStarPosition(bh.ip, bh.subnetGroup, nextOrigin);
          bh.x = x;
          bh.y = y;
          bh.z = z;
        }
      }
      for (const ev of sceneBuffer.activeCollisions.values()) {
        if (ev.hostId === host.hostId) {
          ev.galaxyOrigin = nextOrigin;
        }
      }
    }
  }

  for (const hostId of sceneBuffer.galaxyOrigins.keys()) {
    if (!validHostIds.has(hostId)) {
      sceneBuffer.galaxyOrigins.delete(hostId);
      sceneBuffer.hostSummaries.delete(hostId);
      nextSatelliteSlotByHost.delete(hostId);
    }
  }
  for (const [key, sat] of sceneBuffer.satellites) {
    if (!validHostIds.has(sat.hostId)) {
      sceneBuffer.satellites.delete(key);
    }
  }
  for (const [key, star] of sceneBuffer.remoteStars) {
    if (!validHostIds.has(star.hostId)) {
      sceneBuffer.remoteStars.delete(key);
    }
  }
  for (const [key, bh] of sceneBuffer.blackHoles) {
    if (!validHostIds.has(bh.hostId)) {
      sceneBuffer.blackHoles.delete(key);
    }
  }
  for (const [key, ev] of sceneBuffer.activeCollisions) {
    if (!validHostIds.has(ev.hostId)) {
      sceneBuffer.activeCollisions.delete(key);
    }
  }
  for (const [transferId, tr] of sceneBuffer.activeTransfers) {
    if (!validHostIds.has(tr.hostId)) {
      sceneBuffer.activeTransfers.delete(transferId);
    }
  }
  for (const key of sceneBuffer.destroyedPids.keys()) {
    const sep = key.indexOf(':');
    const hostId = sep >= 0 ? key.slice(0, sep) : LOCAL_HOST_ID;
    if (!validHostIds.has(hostId)) {
      sceneBuffer.destroyedPids.delete(key);
    }
  }
  for (const key of satelliteOrbitCache.keys()) {
    const sep = key.indexOf(':');
    const hostId = sep >= 0 ? key.slice(0, sep) : LOCAL_HOST_ID;
    if (!validHostIds.has(hostId)) {
      satelliteOrbitCache.delete(key);
    }
  }
  if (sceneBuffer.pendingPhotons.some((p) => !validHostIds.has(p.hostId))) {
    sceneBuffer.pendingPhotons = sceneBuffer.pendingPhotons.filter((p) =>
      validHostIds.has(p.hostId),
    );
  }
}

let nextCollisionSeq = 1;

export function triggerPlanetCollision(
  pid: number,
  processName: string,
  onImpact?: () => void,
  hostId = LOCAL_HOST_ID,
): void {
  const key = satKey(hostId, pid);
  const existing = sceneBuffer.activeCollisions.get(key);
  if (existing && !existing.impacted) {
    return;
  }

  const seq = nextCollisionSeq;
  nextCollisionSeq += 1;
  const seed = hashFnv1a(`${key}:${seq}`, 0x517cc1b7);
  const sat = sceneBuffer.satellites.get(key);
  const origin = sat?.galaxyOrigin ?? getGalaxyOrigin(hostId);

  const approachAngle = ((seed & 0xffff) / 0xffff) * Math.PI * 2;
  const approachElev = 0.28 + (((seed >>> 16) & 0xff) / 255) * 0.42;

  sceneBuffer.activeCollisions.set(key, {
    hostId,
    galaxyOrigin: origin,
    pid,
    processName,
    startSec: null,
    impacted: false,
    impactX: (sat ? Math.cos(sat.orbitAngle) * sat.orbitRadius : 10) + origin[0],
    impactY: origin[1],
    impactZ: (sat ? Math.sin(sat.orbitAngle) * sat.orbitRadius : 0) + origin[2],
    approachAngle,
    approachElev,
    seed,
    onImpact,
  });
}

export function markProcessDestroyed(
  pid: number,
  ttlMs = DESTROYED_PID_TTL_MS,
  hostId = LOCAL_HOST_ID,
): void {
  sceneBuffer.destroyedPids.set(satKey(hostId, pid), Date.now() + ttlMs);
}

export function unmarkProcessDestroyed(pid: number, hostId = LOCAL_HOST_ID): void {
  sceneBuffer.destroyedPids.delete(satKey(hostId, pid));
}

export function clearDestroyedProcesses(hostId?: string): void {
  if (!hostId) {
    sceneBuffer.destroyedPids.clear();
    return;
  }
  const prefix = `${hostId}:`;
  for (const key of sceneBuffer.destroyedPids.keys()) {
    if (key.startsWith(prefix)) {
      sceneBuffer.destroyedPids.delete(key);
    }
  }
}

export function isProcessDestroyed(
  pid: number,
  nowMs = Date.now(),
  hostId = LOCAL_HOST_ID,
): boolean {
  const key = satKey(hostId, pid);
  const expiresAt = sceneBuffer.destroyedPids.get(key);
  if (expiresAt === undefined) return false;
  if (expiresAt <= nowMs) {
    sceneBuffer.destroyedPids.delete(key);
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
  hostId = LOCAL_HOST_ID,
): BlackHoleRuntime {
  const key = starKey(hostId, ip);
  const origin = getGalaxyOrigin(hostId);
  const existingStar = sceneBuffer.remoteStars.get(key);
  const existingBh = sceneBuffer.blackHoles.get(key);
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
    [x, y, z] = computeStarPosition(ip, subnetGroup, origin);
  }

  const bh: BlackHoleRuntime = {
    hostId,
    galaxyOrigin: origin,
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
    seed: existingBh?.seed ?? hashFnv1a(`${key}:${blockedAtMs}`, 0x9e3779b9),
  };

  sceneBuffer.blackHoles.set(key, bh);
  sceneBuffer.remoteStars.delete(key);
  sceneBuffer.cameraShakeIntensity = Math.max(sceneBuffer.cameraShakeIntensity, 0.55);

  return bh;
}

export function dissolveBlackHole(ip: string, hostId = LOCAL_HOST_ID): void {
  const bh = sceneBuffer.blackHoles.get(starKey(hostId, ip));
  if (bh && bh.dissolvingAtSec === null) {
    bh.dissolvingAtSec = -1;
  }
}

export function recordBlackHoleAbsorption(
  ip: string,
  elapsedSec: number,
  count = 1,
  hostId = LOCAL_HOST_ID,
): void {
  const bh = sceneBuffer.blackHoles.get(starKey(hostId, ip));
  if (bh && bh.dissolvingAtSec === null) {
    bh.absorbedPackets += Math.max(1, count);
    bh.lastAbsorbSec = elapsedSec;
  }
}

export function clearAllBlackHoles(instant = false, hostId?: string): void {
  if (instant) {
    if (!hostId) {
      sceneBuffer.blackHoles.clear();
      return;
    }
    for (const [key, bh] of sceneBuffer.blackHoles) {
      if (bh.hostId === hostId) {
        sceneBuffer.blackHoles.delete(key);
      }
    }
    return;
  }
  for (const bh of sceneBuffer.blackHoles.values()) {
    if ((!hostId || bh.hostId === hostId) && bh.dissolvingAtSec === null) {
      bh.dissolvingAtSec = -1;
    }
  }
}

interface SatelliteOrbitParams {
  orbitRadius: number;
  orbitAngle: number;
  orbitSpeed: number;
  inclination: number;
}

const satelliteOrbitCache = new Map<string, SatelliteOrbitParams>();
const nextSatelliteSlotByHost = new Map<string, number>();

export function clearSatelliteOrbitCache(hostId?: string): void {
  if (!hostId) {
    satelliteOrbitCache.clear();
    nextSatelliteSlotByHost.clear();
    return;
  }
  const prefix = `${hostId}:`;
  for (const key of satelliteOrbitCache.keys()) {
    if (key.startsWith(prefix)) {
      satelliteOrbitCache.delete(key);
    }
  }
  nextSatelliteSlotByHost.delete(hostId);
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
 * clustering stars that share the same /16 subnetGroup along one of 4 spiral arms,
 * offset by the host galaxy's `origin`.
 */
export function computeStarPosition(
  ip: string,
  subnetGroup: string,
  origin: [number, number, number] = [0, 0, 0],
): [number, number, number] {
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

  return [x + origin[0], y + origin[1], z + origin[2]];
}

function createSatelliteRuntime(
  proc: ProcessNodeDto,
  nowMs: number,
  hostId: string,
  origin: [number, number, number],
): SatelliteRuntime {
  const key = satKey(hostId, proc.pid);
  let orbit = satelliteOrbitCache.get(key);
  if (!orbit) {
    const slot = nextSatelliteSlotByHost.get(hostId) ?? 0;
    nextSatelliteSlotByHost.set(hostId, slot + 1);

    const radialUnit = (slot * GOLDEN_RATIO_CONJUGATE) % 1;
    orbit = {
      orbitRadius: 8 + radialUnit * 8,
      orbitAngle: (slot * GOLDEN_ANGLE) % (Math.PI * 2),
      orbitSpeed: 0.14 + (1 - radialUnit) * 0.18,
      inclination: (((slot * PLASTIC_CONSTANT_INV) % 1) - 0.5) * 0.32,
    };
    satelliteOrbitCache.set(key, orbit);
  }

  return {
    ...proc,
    hostId,
    galaxyOrigin: origin,
    orbitRadius: orbit.orbitRadius,
    orbitAngle: orbit.orbitAngle,
    orbitSpeed: orbit.orbitSpeed,
    inclination: orbit.inclination,
    lastSeenMs: nowMs,
  };
}

/**
 * Replaces local (`hostId === LOCAL_HOST_ID`) satellites, remoteStars, summary, cosmos clock,
 * and local pre-warmed photons for a DVR snapshot or live return without touching live blackHoles
 * or any remote galaxy entries.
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
  const localOrigin = getGalaxyOrigin(LOCAL_HOST_ID);

  for (const [key, sat] of sceneBuffer.satellites) {
    if (sat.hostId === LOCAL_HOST_ID) {
      sceneBuffer.satellites.delete(key);
    }
  }
  for (let i = 0; i < processes.length; i += 1) {
    const proc = processes[i];
    sceneBuffer.satellites.set(
      satKey(LOCAL_HOST_ID, proc.pid),
      createSatelliteRuntime(proc, targetMs, LOCAL_HOST_ID, localOrigin),
    );
  }

  for (const [key, star] of sceneBuffer.remoteStars) {
    if (star.hostId === LOCAL_HOST_ID) {
      sceneBuffer.remoteStars.delete(key);
    }
  }
  for (let i = 0; i < remoteStars.length; i += 1) {
    const star = remoteStars[i];
    const resolvedHostname = star.hostname ?? sceneBuffer.hostnames.get(star.ip) ?? null;
    if (resolvedHostname) {
      sceneBuffer.hostnames.set(star.ip, resolvedHostname);
    }
    const rKey = starKey(LOCAL_HOST_ID, star.ip);
    const activeBh = sceneBuffer.blackHoles.get(rKey);
    if (activeBh && activeBh.dissolvingAtSec === null && !sceneBuffer.replayMode) {
      if (resolvedHostname) {
        activeBh.hostname = resolvedHostname;
      }
      continue;
    }
    const [x, y, z] = computeStarPosition(star.ip, star.subnetGroup, localOrigin);
    sceneBuffer.remoteStars.set(rKey, {
      ...star,
      hostId: LOCAL_HOST_ID,
      galaxyOrigin: localOrigin,
      hostname: resolvedHostname,
      x,
      y,
      z,
      lastSeenMs: targetMs,
    });
  }

  sceneBuffer.hostSummaries.set(LOCAL_HOST_ID, summary);
  if (sceneBuffer.activeHostId === LOCAL_HOST_ID) {
    sceneBuffer.latestSummary = summary;
  }
  sceneBuffer.cosmosTimeSec = targetSimTimeSec;
  clearLinkActivity(LOCAL_HOST_ID);

  const preservedRemotePhotons = sceneBuffer.pendingPhotons.filter(
    (p) => p.hostId !== LOCAL_HOST_ID,
  );
  const localPrewarm = prewarmPhotons.slice(0, MAX_PHOTON_QUEUE).map((p) => ({
    ...p,
    hostId: LOCAL_HOST_ID,
    galaxyOrigin: localOrigin,
  }));
  const combined = preservedRemotePhotons.concat(localPrewarm);
  if (combined.length > MAX_PHOTON_QUEUE) {
    combined.splice(0, combined.length - MAX_PHOTON_QUEUE);
  }
  sceneBuffer.pendingPhotons = combined;
  sceneBuffer.photonPoolResetSeq += 1;
}

/**
 * Ingests a single historical local DVR frame during replay playback without touching blackHoles
 * or remote galaxies.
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
  const localOrigin = getGalaxyOrigin(LOCAL_HOST_ID);

  sceneBuffer.hostSummaries.set(LOCAL_HOST_ID, summary);
  if (sceneBuffer.activeHostId === LOCAL_HOST_ID) {
    sceneBuffer.latestSummary = summary;
  }

  if (keyProcesses !== null) {
    const activeKeys = new Set<string>();
    for (let i = 0; i < keyProcesses.length; i += 1) {
      const proc = keyProcesses[i];
      const key = satKey(LOCAL_HOST_ID, proc.pid);
      activeKeys.add(key);
      const existing = sceneBuffer.satellites.get(key);
      if (existing) {
        existing.name = proc.name;
        existing.bytesInPerSec = proc.bytesInPerSec;
        existing.bytesOutPerSec = proc.bytesOutPerSec;
        existing.totalBytes = proc.totalBytes;
        existing.activeConnections = proc.activeConnections;
        existing.lastSeenMs = targetMs;
        existing.galaxyOrigin = localOrigin;
      } else {
        sceneBuffer.satellites.set(
          key,
          createSatelliteRuntime(proc, targetMs, LOCAL_HOST_ID, localOrigin),
        );
      }
    }
    for (const [key, sat] of sceneBuffer.satellites) {
      if (sat.hostId === LOCAL_HOST_ID && !activeKeys.has(key)) {
        sceneBuffer.satellites.delete(key);
      }
    }
  }

  if (keyRemoteStars !== null) {
    const activeKeys = new Set<string>();
    for (let i = 0; i < keyRemoteStars.length; i += 1) {
      const star = keyRemoteStars[i];
      const key = starKey(LOCAL_HOST_ID, star.ip);
      activeKeys.add(key);
      const resolvedHostname = star.hostname ?? sceneBuffer.hostnames.get(star.ip) ?? null;
      if (resolvedHostname) {
        sceneBuffer.hostnames.set(star.ip, resolvedHostname);
      }
      const existing = sceneBuffer.remoteStars.get(key);
      if (existing) {
        existing.hostname = resolvedHostname;
        existing.subnetGroup = star.subnetGroup;
        existing.primaryProtocol = star.primaryProtocol;
        existing.bytesPerSec = star.bytesPerSec;
        existing.totalBytes = star.totalBytes;
        existing.packetCount = star.packetCount;
        existing.lastSeenMs = targetMs;
        existing.galaxyOrigin = localOrigin;
      } else {
        const [x, y, z] = computeStarPosition(star.ip, star.subnetGroup, localOrigin);
        sceneBuffer.remoteStars.set(key, {
          ...star,
          hostId: LOCAL_HOST_ID,
          galaxyOrigin: localOrigin,
          hostname: resolvedHostname,
          x,
          y,
          z,
          lastSeenMs: targetMs,
        });
      }
    }
    for (const [key, star] of sceneBuffer.remoteStars) {
      if (star.hostId === LOCAL_HOST_ID && !activeKeys.has(key)) {
        sceneBuffer.remoteStars.delete(key);
      }
    }
  }

  const queue = sceneBuffer.pendingPhotons;
  for (let i = 0; i < photons.length; i += 1) {
    queue.push({
      ...photons[i],
      hostId: LOCAL_HOST_ID,
      galaxyOrigin: localOrigin,
      spawnSimTimeSec: targetSimTimeSec,
    });
  }
  if (queue.length > MAX_PHOTON_QUEUE) {
    queue.splice(0, queue.length - MAX_PHOTON_QUEUE);
  }
}

/**
 * Ingests a 20-33ms PacketTickBatch into the mutable zero-GC scene buffer without
 * triggering React state updates, namespaced by `batch.hostId ?? LOCAL_HOST_ID`.
 */
export function ingestTickBatch(batch: PacketTickBatch): void {
  const hostId = batch.hostId ?? LOCAL_HOST_ID;
  const origin = getGalaxyOrigin(hostId);
  const nowMs = batch.summary.timestampMs > 0 ? batch.summary.timestampMs : Date.now();
  const normalizedSummary =
    batch.summary.timestampMs > 0 ? batch.summary : { ...batch.summary, timestampMs: nowMs };

  sceneBuffer.hostSummaries.set(hostId, normalizedSummary);
  if (hostId === sceneBuffer.activeHostId || sceneBuffer.latestSummary.timestampMs === 0) {
    sceneBuffer.latestSummary = normalizedSummary;
  }

  const wallNow = Date.now();
  for (const [key, expiresAt] of sceneBuffer.destroyedPids) {
    if (expiresAt <= wallNow) {
      sceneBuffer.destroyedPids.delete(key);
    }
  }

  for (let i = 0; i < batch.resolvedHosts.length; i += 1) {
    const patch = batch.resolvedHosts[i];
    sceneBuffer.hostnames.set(patch.ip, patch.hostname);
    const rKey = starKey(hostId, patch.ip);
    const existingStar = sceneBuffer.remoteStars.get(rKey);
    if (existingStar) {
      existingStar.hostname = patch.hostname;
    }
    const existingBh = sceneBuffer.blackHoles.get(rKey);
    if (existingBh) {
      existingBh.hostname = patch.hostname;
    }
  }

  for (let i = 0; i < batch.processes.length; i += 1) {
    const proc = batch.processes[i];
    const sKey = satKey(hostId, proc.pid);
    if (sceneBuffer.destroyedPids.has(sKey)) {
      continue;
    }
    const existing = sceneBuffer.satellites.get(sKey);
    if (existing) {
      existing.name = proc.name;
      existing.bytesInPerSec = proc.bytesInPerSec;
      existing.bytesOutPerSec = proc.bytesOutPerSec;
      existing.totalBytes = proc.totalBytes;
      existing.activeConnections = proc.activeConnections;
      existing.lastSeenMs = nowMs;
      existing.galaxyOrigin = origin;
    } else {
      sceneBuffer.satellites.set(sKey, createSatelliteRuntime(proc, nowMs, hostId, origin));
    }
  }

  for (let i = 0; i < batch.remoteStars.length; i += 1) {
    const star = batch.remoteStars[i];
    const resolvedHostname = star.hostname ?? sceneBuffer.hostnames.get(star.ip) ?? null;
    if (resolvedHostname) {
      sceneBuffer.hostnames.set(star.ip, resolvedHostname);
    }

    const rKey = starKey(hostId, star.ip);
    const activeBh = sceneBuffer.blackHoles.get(rKey);
    if (activeBh && activeBh.dissolvingAtSec === null) {
      if (resolvedHostname) {
        activeBh.hostname = resolvedHostname;
      }
      continue;
    }

    const existing = sceneBuffer.remoteStars.get(rKey);
    if (existing) {
      existing.hostname = resolvedHostname;
      existing.subnetGroup = star.subnetGroup;
      existing.primaryProtocol = star.primaryProtocol;
      existing.bytesPerSec = star.bytesPerSec;
      existing.totalBytes = star.totalBytes;
      existing.packetCount = star.packetCount;
      existing.lastSeenMs = nowMs;
      existing.galaxyOrigin = origin;
    } else {
      const [x, y, z] = computeStarPosition(star.ip, star.subnetGroup, origin);
      sceneBuffer.remoteStars.set(rKey, {
        ...star,
        hostId,
        galaxyOrigin: origin,
        hostname: resolvedHostname,
        x,
        y,
        z,
        lastSeenMs: nowMs,
      });
    }
  }

  if (!sceneBuffer.windowMinimized) {
    const queue = sceneBuffer.pendingPhotons;
    for (let i = 0; i < batch.photons.length; i += 1) {
      const photon = batch.photons[i];
      if (sceneBuffer.destroyedPids.has(satKey(hostId, photon.pid))) {
        continue;
      }
      queue.push({
        ...photon,
        hostId,
        galaxyOrigin: origin,
      });
    }
    if (queue.length > MAX_PHOTON_QUEUE) {
      queue.splice(0, queue.length - MAX_PHOTON_QUEUE);
    }
  }

  const staleCutoff = nowMs - STALE_NODE_TTL_MS;
  for (const [key, sat] of sceneBuffer.satellites) {
    if (sat.hostId === hostId && sat.lastSeenMs < staleCutoff) {
      sceneBuffer.satellites.delete(key);
    }
  }
  for (const [key, star] of sceneBuffer.remoteStars) {
    if (star.hostId === hostId && star.lastSeenMs < staleCutoff) {
      sceneBuffer.remoteStars.delete(key);
    }
  }
}
