import * as THREE from 'three';
import { LOCAL_HOST_ID, type ProtocolKind } from '../types/network';
import type { SatelliteRuntime } from '../store/ringBuffer';

/** Base hex palette per protocol for 3D materials and HUD alignment. */
export const PROTOCOL_HEX: Record<ProtocolKind, string> = {
  HTTPS: '#00F0FF',
  TCP: '#3B82F6',
  UDP: '#D946EF',
  DNS: '#FACC15',
  ICMP: '#FF4D6D',
};

/** HDR emissive multipliers (> 1.0 triggers selective mipmap Bloom). */
export const PROTOCOL_HDR_MULTIPLIER: Record<ProtocolKind, number> = {
  HTTPS: 2.45,
  TCP: 2.2,
  UDP: 2.55,
  DNS: 2.8,
  ICMP: 2.5,
};

/** Pre-allocated base (LDR) colors per protocol. */
export const PROTOCOL_BASE_COLORS: Record<ProtocolKind, THREE.Color> = {
  HTTPS: new THREE.Color(PROTOCOL_HEX.HTTPS),
  TCP: new THREE.Color(PROTOCOL_HEX.TCP),
  UDP: new THREE.Color(PROTOCOL_HEX.UDP),
  DNS: new THREE.Color(PROTOCOL_HEX.DNS),
  ICMP: new THREE.Color(PROTOCOL_HEX.ICMP),
};

/** Pre-allocated HDR emissive colors per protocol (Zero-GC in useFrame). */
export const PROTOCOL_HDR_COLORS: Record<ProtocolKind, THREE.Color> = {
  HTTPS: new THREE.Color(PROTOCOL_HEX.HTTPS).multiplyScalar(PROTOCOL_HDR_MULTIPLIER.HTTPS),
  TCP: new THREE.Color(PROTOCOL_HEX.TCP).multiplyScalar(PROTOCOL_HDR_MULTIPLIER.TCP),
  UDP: new THREE.Color(PROTOCOL_HEX.UDP).multiplyScalar(PROTOCOL_HDR_MULTIPLIER.UDP),
  DNS: new THREE.Color(PROTOCOL_HEX.DNS).multiplyScalar(PROTOCOL_HDR_MULTIPLIER.DNS),
  ICMP: new THREE.Color(PROTOCOL_HEX.ICMP).multiplyScalar(PROTOCOL_HDR_MULTIPLIER.ICMP),
};

/** Writes a protocol's HDR color scaled by intensity into `out` without allocating. */
export function writeProtocolHdrColor(
  protocol: ProtocolKind,
  intensityScale: number,
  out: THREE.Color,
): THREE.Color {
  return out.copy(PROTOCOL_HDR_COLORS[protocol]).multiplyScalar(intensityScale);
}

/**
 * Computes a local process satellite's instantaneous 3D orbital position
 * deterministically from elapsed time and writes it into `out` (Zero-GC).
 */
export function computeSatellitePosition(
  sat: SatelliteRuntime,
  elapsedSec: number,
  out: THREE.Vector3,
): THREE.Vector3 {
  const angle = sat.orbitAngle + elapsedSec * sat.orbitSpeed;
  const x = Math.cos(angle) * sat.orbitRadius + sat.galaxyOrigin[0];
  const zFlat = Math.sin(angle) * sat.orbitRadius;
  const y = zFlat * Math.sin(sat.inclination) + sat.galaxyOrigin[1];
  const z = zFlat * Math.cos(sat.inclination) + sat.galaxyOrigin[2];
  return out.set(x, y, z);
}

/**
 * Lightweight recent-link tracker (`hostId|pid|remoteIp -> lastSeenMs`) so node selection
 * can highlight all active peers across ProcessSatellites and OuterGalaxyStars.
 */
const activeLinkTimestamps = new Map<string, number>();
let lastPruneMs = 0;

export function recordLinkActivity(
  pid: number,
  remoteIp: string,
  nowMs: number,
  hostId = LOCAL_HOST_ID,
): void {
  activeLinkTimestamps.set(`${hostId}|${pid}|${remoteIp}`, nowMs);
  if (nowMs - lastPruneMs > 2500) {
    lastPruneMs = nowMs;
    const cutoff = nowMs - 26_000;
    for (const [key, seenMs] of activeLinkTimestamps) {
      if (seenMs < cutoff) {
        activeLinkTimestamps.delete(key);
      }
    }
  }
}

export function hasRecentLink(
  pid: number,
  remoteIp: string,
  nowMs: number,
  hostId = LOCAL_HOST_ID,
): boolean {
  const seenMs = activeLinkTimestamps.get(`${hostId}|${pid}|${remoteIp}`);
  if (seenMs === undefined) return false;
  const diff = nowMs - seenMs;
  return diff >= 0 && diff <= 26_000;
}

export function hasAnyLinkForProcess(
  pid: number,
  nowMs: number,
  hostId = LOCAL_HOST_ID,
): boolean {
  const prefix = `${hostId}|${pid}|`;
  for (const [key, seenMs] of activeLinkTimestamps) {
    if (key.startsWith(prefix)) {
      const diff = nowMs - seenMs;
      if (diff >= 0 && diff <= 26_000) {
        return true;
      }
    }
  }
  return false;
}

export function clearLinkActivity(hostId?: string): void {
  if (!hostId) {
    activeLinkTimestamps.clear();
    lastPruneMs = 0;
    return;
  }
  const prefix = `${hostId}|`;
  for (const key of activeLinkTimestamps.keys()) {
    if (key.startsWith(prefix)) {
      activeLinkTimestamps.delete(key);
    }
  }
}
