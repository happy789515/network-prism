import { useEffect, useMemo, useRef } from 'react';
import { useFrame } from '@react-three/fiber';
import * as THREE from 'three';
import { sceneBuffer, type PrismSceneBuffer } from '../store/ringBuffer';
import type { TopologyHighlightState } from '../store/topologyIndex';
import { computeSatellitePosition } from './prismPalette';

export const MAX_TOPOLOGY_LINKS = 256;

const ARC_SEGMENTS = 10;
const VERTICES_PER_LINK = ARC_SEGMENTS * 2;
const MAX_VERTICES = MAX_TOPOLOGY_LINKS * VERTICES_PER_LINK;

// Pre-allocated scratch objects for Zero-GC useFrame execution
const _srcPos = new THREE.Vector3();
const _dstPos = new THREE.Vector3();
const _ctrlPos = new THREE.Vector3();
const _p0 = new THREE.Vector3();
const _p1 = new THREE.Vector3();
const _c0 = new THREE.Color();
const _c1 = new THREE.Color();

const _parentColor = new THREE.Color('#818cf8');
const _siblingColor = new THREE.Color('#fbbf24');
const _childColor = new THREE.Color('#34d399');

const bufferKeyCache = new Map<string, string>();

function getCachedSuffix(topoKey: string, prefixLength: number): string {
  let cached = bufferKeyCache.get(topoKey);
  if (cached === undefined) {
    cached = topoKey.slice(prefixLength);
    if (bufferKeyCache.size > 2048) {
      bufferKeyCache.clear();
    }
    bufferKeyCache.set(topoKey, cached);
  }
  return cached;
}

function resolveNodePosition(topoKey: string, out: THREE.Vector3): boolean {
  if (topoKey.startsWith('core:')) {
    const hostId = getCachedSuffix(topoKey, 5);
    const origin = sceneBuffer.galaxyOrigins.get(hostId);
    if (!origin) return false;
    out.set(origin[0], origin[1], origin[2]);
    return true;
  }

  if (topoKey.startsWith('sat:')) {
    const key = getCachedSuffix(topoKey, 4);
    const sat = sceneBuffer.satellites.get(key);
    if (!sat) return false;
    computeSatellitePosition(sat, sceneBuffer.cosmosTimeSec, out);
    return true;
  }

  if (topoKey.startsWith('star:')) {
    const key = getCachedSuffix(topoKey, 5);
    const star = sceneBuffer.remoteStars.get(key);
    if (star) {
      out.set(star.x, star.y, star.z);
      return true;
    }
    const bh = sceneBuffer.blackHoles.get(key);
    if (bh) {
      out.set(bh.x, bh.y, bh.z);
      return true;
    }
    return false;
  }

  return false;
}

function writeArcLink(
  positions: Float32Array,
  colors: Float32Array,
  linkIndex: number,
  src: THREE.Vector3,
  dst: THREE.Vector3,
  baseColor: THREE.Color,
  elapsedSec: number,
  reverseFlow: boolean,
): void {
  const dx = dst.x - src.x;
  const dy = dst.y - src.y;
  const dz = dst.z - src.z;
  const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
  const arch = Math.min(18, Math.max(2.2, dist * 0.16));

  _ctrlPos.set(
    (src.x + dst.x) * 0.5,
    (src.y + dst.y) * 0.5 + arch,
    (src.z + dst.z) * 0.5,
  );

  const flowPhase = elapsedSec * 1.45 + linkIndex * 0.27;
  let vBase = linkIndex * VERTICES_PER_LINK * 3;

  for (let seg = 0; seg < ARC_SEGMENTS; seg += 1) {
    const t0 = seg / ARC_SEGMENTS;
    const t1 = (seg + 1) / ARC_SEGMENTS;

    const omt0 = 1 - t0;
    _p0.set(
      omt0 * omt0 * src.x + 2 * omt0 * t0 * _ctrlPos.x + t0 * t0 * dst.x,
      omt0 * omt0 * src.y + 2 * omt0 * t0 * _ctrlPos.y + t0 * t0 * dst.y,
      omt0 * omt0 * src.z + 2 * omt0 * t0 * _ctrlPos.z + t0 * t0 * dst.z,
    );

    const omt1 = 1 - t1;
    _p1.set(
      omt1 * omt1 * src.x + 2 * omt1 * t1 * _ctrlPos.x + t1 * t1 * dst.x,
      omt1 * omt1 * src.y + 2 * omt1 * t1 * _ctrlPos.y + t1 * t1 * dst.y,
      omt1 * omt1 * src.z + 2 * omt1 * t1 * _ctrlPos.z + t1 * t1 * dst.z,
    );

    const u0 = reverseFlow ? 1 - t0 : t0;
    const u1 = reverseFlow ? 1 - t1 : t1;
    const wave0 = 0.5 + 0.5 * Math.sin((u0 * 2.0 - flowPhase) * Math.PI * 2);
    const wave1 = 0.5 + 0.5 * Math.sin((u1 * 2.0 - flowPhase) * Math.PI * 2);
    const hdr0 = 1.05 + Math.pow(wave0, 3) * 1.35;
    const hdr1 = 1.05 + Math.pow(wave1, 3) * 1.35;

    _c0.copy(baseColor).multiplyScalar(hdr0);
    _c1.copy(baseColor).multiplyScalar(hdr1);

    positions[vBase] = _p0.x;
    positions[vBase + 1] = _p0.y;
    positions[vBase + 2] = _p0.z;
    colors[vBase] = _c0.r;
    colors[vBase + 1] = _c0.g;
    colors[vBase + 2] = _c0.b;

    positions[vBase + 3] = _p1.x;
    positions[vBase + 4] = _p1.y;
    positions[vBase + 5] = _p1.z;
    colors[vBase + 3] = _c1.r;
    colors[vBase + 4] = _c1.g;
    colors[vBase + 5] = _c1.b;

    vBase += 6;
  }
}

export interface TopologyLinksProps {
  getHighlight?: () => TopologyHighlightState;
}

/**
 * Fixed-capacity Zero-GC `THREE.LineSegments` renderer drawing curved HDR topology beams
 * from the currently focused node to its parents (`#818cf8`), siblings (`#fbbf24`),
 * and children (`#34d399`).
 */
export function TopologyLinks({ getHighlight }: TopologyLinksProps): JSX.Element {
  const lineRef = useRef<THREE.LineSegments>(null);

  const { geometry, material, positions, colors, posAttr, colorAttr } = useMemo(() => {
    const posArray = new Float32Array(MAX_VERTICES * 3);
    const colArray = new Float32Array(MAX_VERTICES * 3);

    const geo = new THREE.BufferGeometry();
    const pAttr = new THREE.BufferAttribute(posArray, 3);
    pAttr.setUsage(THREE.DynamicDrawUsage);
    const cAttr = new THREE.BufferAttribute(colArray, 3);
    cAttr.setUsage(THREE.DynamicDrawUsage);

    geo.setAttribute('position', pAttr);
    geo.setAttribute('color', cAttr);
    geo.setDrawRange(0, 0);
    geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 0, 0), 2400);

    const mat = new THREE.LineBasicMaterial({
      vertexColors: true,
      transparent: true,
      opacity: 0.9,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      toneMapped: false,
    });

    return {
      geometry: geo,
      material: mat,
      positions: posArray,
      colors: colArray,
      posAttr: pAttr,
      colorAttr: cAttr,
    };
  }, []);

  useEffect(() => {
    return () => {
      geometry.dispose();
      material.dispose();
    };
  }, [geometry, material]);

  useFrame((state) => {
    const lineObj = lineRef.current;
    if (!lineObj) return;

    const highlight =
      getHighlight?.() ??
      (sceneBuffer as PrismSceneBuffer & { topologyHighlight?: TopologyHighlightState })
        .topologyHighlight;

    if (!highlight || !highlight.active || !highlight.selectedKey) {
      if (lineObj.visible) {
        geometry.setDrawRange(0, 0);
        lineObj.visible = false;
      }
      return;
    }

    if (!resolveNodePosition(highlight.selectedKey, _srcPos)) {
      if (lineObj.visible) {
        geometry.setDrawRange(0, 0);
        lineObj.visible = false;
      }
      return;
    }

    const elapsedSec = state.clock.elapsedTime;
    let linkCount = 0;

    for (const parentKey of highlight.parentKeys) {
      if (linkCount >= MAX_TOPOLOGY_LINKS) break;
      if (parentKey === highlight.selectedKey) continue;
      if (!resolveNodePosition(parentKey, _dstPos)) continue;
      if (_srcPos.distanceToSquared(_dstPos) <= 1e-4) continue;
      writeArcLink(positions, colors, linkCount, _srcPos, _dstPos, _parentColor, elapsedSec, true);
      linkCount += 1;
    }

    for (const siblingKey of highlight.siblingKeys) {
      if (linkCount >= MAX_TOPOLOGY_LINKS) break;
      if (siblingKey === highlight.selectedKey) continue;
      if (!resolveNodePosition(siblingKey, _dstPos)) continue;
      if (_srcPos.distanceToSquared(_dstPos) <= 1e-4) continue;
      writeArcLink(positions, colors, linkCount, _srcPos, _dstPos, _siblingColor, elapsedSec, false);
      linkCount += 1;
    }

    for (const childKey of highlight.childKeys) {
      if (linkCount >= MAX_TOPOLOGY_LINKS) break;
      if (childKey === highlight.selectedKey) continue;
      if (!resolveNodePosition(childKey, _dstPos)) continue;
      if (_srcPos.distanceToSquared(_dstPos) <= 1e-4) continue;
      writeArcLink(positions, colors, linkCount, _srcPos, _dstPos, _childColor, elapsedSec, false);
      linkCount += 1;
    }

    if (linkCount === 0) {
      geometry.setDrawRange(0, 0);
      lineObj.visible = false;
      return;
    }

    posAttr.needsUpdate = true;
    colorAttr.needsUpdate = true;
    geometry.setDrawRange(0, linkCount * VERTICES_PER_LINK);
    lineObj.visible = true;
  });

  return (
    <lineSegments
      ref={lineRef}
      geometry={geometry}
      material={material}
      frustumCulled={false}
      raycast={() => null}
      visible={false}
    />
  );
}
