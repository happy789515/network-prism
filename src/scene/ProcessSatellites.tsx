import { useEffect, useMemo, useRef, useState } from 'react';
import { useFrame } from '@react-three/fiber';
import { Html } from '@react-three/drei';
import * as THREE from 'three';
import type { ProcessNodeDto } from '../types/network';
import {
  COLLISION_IMPACT_DURATION_SEC,
  isProcessDestroyed,
  sceneBuffer,
  type SelectedNodeRef,
} from '../store/ringBuffer';
import { usePrismStore } from '../store/usePrismStore';
import { computeSatellitePosition, hasRecentLink } from './prismPalette';

const MAX_SATELLITES = 128;
const MAX_VISIBLE_LABELS = 8;
const REFERENCE_ORBIT_RADII = [8, 12, 16] as const;
const TRAIL_ARC_RAD = Math.PI * 0.22;

// Pre-allocated scratch objects for Zero-GC useFrame updates
const _origin = new THREE.Vector3(0, 0, 0);
const _satPos = new THREE.Vector3();
const _satScale = new THREE.Vector3();
const _satEuler = new THREE.Euler();
const _satQuat = new THREE.Quaternion();
const _satMatrix = new THREE.Matrix4();
const _satColor = new THREE.Color();
const _orbitScale = new THREE.Vector3();
const _orbitEuler = new THREE.Euler();
const _orbitQuat = new THREE.Quaternion();
const _orbitMatrix = new THREE.Matrix4();
const _orbitColor = new THREE.Color();
const _labelPos = new THREE.Vector3();

function formatBytesPerSec(bytesPerSec: number): string {
  if (bytesPerSec >= 1_048_576) return `${(bytesPerSec / 1_048_576).toFixed(1)} MB/s`;
  if (bytesPerSec >= 1024) return `${(bytesPerSec / 1024).toFixed(0)} KB/s`;
  return `${Math.round(bytesPerSec)} B/s`;
}

/**
 * Builds a partial torus arc (`0..TRAIL_ARC_RAD`) with a smooth vertex-color
 * gradient from tail (`0.0`) to leading tip (`1.0`) so additive trailing wakes
 * taper naturally behind each orbiting satellite at zero runtime cost.
 */
function createTrailingArcGeometry(): THREE.TorusGeometry {
  const geo = new THREE.TorusGeometry(1, 0.012, 6, 16, TRAIL_ARC_RAD);
  const pos = geo.attributes.position;
  const count = pos.count;
  const colors = new Float32Array(count * 3);

  for (let i = 0; i < count; i += 1) {
    const x = pos.getX(i);
    const y = pos.getY(i);
    const theta = Math.atan2(y, x);
    const u = Math.min(1, Math.max(0, theta / TRAIL_ARC_RAD));
    const fade = Math.pow(u, 1.65);
    colors[i * 3] = fade;
    colors[i * 3 + 1] = fade;
    colors[i * 3 + 2] = fade;
  }

  geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  return geo;
}

interface SatelliteLabelProps {
  process: ProcessNodeDto;
  isSelected: boolean;
  isHovered: boolean;
  isFavorite: boolean;
  isIncomingCollision: boolean;
}

function SatelliteLabel({
  process,
  isSelected,
  isHovered,
  isFavorite,
  isIncomingCollision,
}: SatelliteLabelProps): JSX.Element {
  const groupRef = useRef<THREE.Group>(null);

  useFrame((state) => {
    const group = groupRef.current;
    if (!group) return;
    const nowMs =
      sceneBuffer.latestSummary.timestampMs > 0
        ? sceneBuffer.latestSummary.timestampMs
        : Date.now();
    const sat = sceneBuffer.satellites.get(process.pid);
    const collision = sceneBuffer.activeCollisions.get(process.pid);
    if (!sat || (collision && collision.impacted) || isProcessDestroyed(process.pid, nowMs)) {
      group.visible = false;
      return;
    }
    group.visible = true;
    const elapsedSec = state.clock.elapsedTime;
    const cosmosSec = sceneBuffer.cosmosTimeSec;
    computeSatellitePosition(sat, cosmosSec, _labelPos);
    if (collision && !collision.impacted && collision.startSec !== null) {
      const p = Math.min(
        1,
        Math.max(0, (elapsedSec - collision.startSec) / COLLISION_IMPACT_DURATION_SEC),
      );
      if (p > 0.35) {
        const tremorAmp = Math.pow((p - 0.35) / 0.65, 1.5) * 0.42;
        _labelPos.x += Math.sin(elapsedSec * 57 + sat.pid) * tremorAmp;
        _labelPos.y += Math.cos(elapsedSec * 63 + sat.pid * 0.7) * tremorAmp;
        _labelPos.z += Math.sin(elapsedSec * 71 + sat.pid * 1.3) * tremorAmp;
      }
    }
    group.position.copy(_labelPos);
  });

  const rate = process.bytesInPerSec + process.bytesOutPerSec;

  return (
    <group ref={groupRef}>
      <Html position={[0, 1.15, 0]} center zIndexRange={[5, 0]} style={{ pointerEvents: 'none' }}>
        <div
          className={`px-1.5 py-0.5 rounded font-mono text-[10px] whitespace-nowrap border transition-colors ${
            isIncomingCollision
              ? 'bg-rose-950/90 text-rose-100 border-rose-500/85 shadow-[0_0_14px_rgba(244,63,94,0.55)]'
              : isSelected
                ? 'bg-cyan-950/90 text-cyan-100 border-cyan-400/80 shadow-[0_0_12px_rgba(0,240,255,0.45)]'
                : isHovered
                  ? 'bg-slate-900/90 text-sky-100 border-sky-400/60'
                  : isFavorite
                    ? 'bg-amber-950/80 text-amber-100 border-amber-400/65 shadow-[0_0_10px_rgba(251,191,36,0.35)]'
                    : 'bg-slate-950/65 text-slate-200/85 border-slate-700/60'
          }`}
        >
          {isFavorite && <span className="mr-1 text-amber-400">★</span>}
          <span>{process.name}</span>
          {(isSelected || isHovered) && !isIncomingCollision && (
            <span className="ml-1.5 text-cyan-300 tabular-nums">
              #{process.pid} · {formatBytesPerSec(rate)}
            </span>
          )}
          {isIncomingCollision && (
            <span className="ml-1.5 font-bold text-rose-400 animate-pulse">
              ⚠ 충돌 접근중
            </span>
          )}
        </div>
      </Html>
    </group>
  );
}

/**
 * Inner-orbit local process satellites (`r = 8..16`) rendered via InstancedMesh
 * with 3 clean concentric ecliptic reference rings, pooled trailing orbital arcs,
 * selective 360° highlight rings (selected/hovered/favorited), and gold favorite accents.
 */
export function ProcessSatellites(): JSX.Element {
  const coreMeshRef = useRef<THREE.InstancedMesh>(null);
  const haloMeshRef = useRef<THREE.InstancedMesh>(null);
  const trailArcMeshRef = useRef<THREE.InstancedMesh>(null);
  const highlightOrbitMeshRef = useRef<THREE.InstancedMesh>(null);

  const instancePidRef = useRef<Int32Array>(new Int32Array(MAX_SATELLITES));
  const favoriteSetRef = useRef<Set<string>>(new Set());
  const favNameCacheRef = useRef<Map<string, boolean>>(new Map());
  const [hoveredPid, setHoveredPid] = useState<number | null>(null);

  const processes = usePrismStore((s) => s.processes);
  const selectedNode = usePrismStore((s) => s.selectedNode);
  const processSearch = usePrismStore((s) => s.processSearch);
  const killingPids = usePrismStore((s) => s.killingPids);
  const favoriteProcesses = usePrismStore((s) => s.favoriteProcesses);

  // Sync lowercased favorite process set & clear O(1) lookup cache on changes
  const favoriteLowerSet = useMemo(() => {
    const next = new Set<string>();
    for (let i = 0; i < favoriteProcesses.length; i += 1) {
      next.add(favoriteProcesses[i].toLowerCase());
    }
    favoriteSetRef.current = next;
    favNameCacheRef.current.clear();
    return next;
  }, [favoriteProcesses]);

  const coreGeometry = useMemo(() => new THREE.IcosahedronGeometry(0.45, 2), []);
  const haloGeometry = useMemo(() => new THREE.TorusGeometry(0.84, 0.045, 10, 48), []);
  const trailArcGeometry = useMemo(() => createTrailingArcGeometry(), []);
  const highlightOrbitGeometry = useMemo(() => new THREE.TorusGeometry(1, 0.0065, 6, 96), []);
  const referenceRingGeometries = useMemo(
    () => REFERENCE_ORBIT_RADII.map((r) => new THREE.TorusGeometry(r, 0.018, 6, 128)),
    [],
  );

  useEffect(() => {
    const bound = new THREE.Sphere(new THREE.Vector3(0, 0, 0), 24);
    if (coreMeshRef.current) coreMeshRef.current.boundingSphere = bound;
    if (haloMeshRef.current) haloMeshRef.current.boundingSphere = bound;

    return () => {
      document.body.style.cursor = 'auto';
      coreGeometry.dispose();
      haloGeometry.dispose();
      trailArcGeometry.dispose();
      highlightOrbitGeometry.dispose();
      for (let i = 0; i < referenceRingGeometries.length; i += 1) {
        referenceRingGeometries[i].dispose();
      }
    };
  }, [
    coreGeometry,
    haloGeometry,
    trailArcGeometry,
    highlightOrbitGeometry,
    referenceRingGeometries,
  ]);

  // Select top/matching/selected/favorited processes for crisp floating labels (~5Hz store rate)
  const labeledProcesses = useMemo(() => {
    const query = processSearch.trim().toLowerCase();
    const selectedPid =
      selectedNode?.kind === 'process' ? Number(selectedNode.id) : null;

    const sorted = [...processes].sort(
      (a, b) =>
        b.bytesInPerSec + b.bytesOutPerSec - (a.bytesInPerSec + a.bytesOutPerSec),
    );

    const chosen: ProcessNodeDto[] = [];
    const seen = new Set<number>();

    const pushProcess = (proc: ProcessNodeDto | undefined) => {
      if (!proc || seen.has(proc.pid)) return;
      seen.add(proc.pid);
      chosen.push(proc);
    };

    if (selectedPid !== null) {
      pushProcess(sorted.find((p) => p.pid === selectedPid));
    }
    if (hoveredPid !== null) {
      pushProcess(sorted.find((p) => p.pid === hoveredPid));
    }
    for (const proc of sorted) {
      if (killingPids[proc.pid] === 'incoming') {
        pushProcess(proc);
      }
    }
    // Prioritize all favorited process satellites
    for (const proc of sorted) {
      if (favoriteLowerSet.has(proc.name.toLowerCase())) {
        pushProcess(proc);
      }
    }

    for (const proc of sorted) {
      if (chosen.length >= MAX_VISIBLE_LABELS) break;
      if (query && !proc.name.toLowerCase().includes(query) && !String(proc.pid).includes(query)) {
        continue;
      }
      pushProcess(proc);
    }

    return chosen;
  }, [processes, selectedNode, hoveredPid, processSearch, killingPids, favoriteLowerSet]);

  useFrame((state) => {
    const coreMesh = coreMeshRef.current;
    const haloMesh = haloMeshRef.current;
    const trailArcMesh = trailArcMeshRef.current;
    const highlightOrbitMesh = highlightOrbitMeshRef.current;
    if (!coreMesh || !haloMesh || !trailArcMesh || !highlightOrbitMesh) return;

    const elapsedSec = state.clock.elapsedTime;
    const cosmosSec = sceneBuffer.cosmosTimeSec;
    const nowMs =
      sceneBuffer.latestSummary.timestampMs > 0
        ? sceneBuffer.latestSummary.timestampMs
        : Date.now();
    const storeState = usePrismStore.getState();
    const sel: SelectedNodeRef | null = storeState.selectedNode;
    const query = storeState.processSearch.trim().toLowerCase();
    const selectedPid = sel?.kind === 'process' ? Number(sel.id) : null;
    const selectedRemoteIp = sel?.kind === 'remote' ? sel.id : null;
    const favSet = favoriteSetRef.current;
    const favCache = favNameCacheRef.current;

    let idx = 0;
    let highlightOrbitIdx = 0;

    for (const sat of sceneBuffer.satellites.values()) {
      if (idx >= MAX_SATELLITES) break;

      const collision = sceneBuffer.activeCollisions.get(sat.pid);
      if ((collision && collision.impacted) || isProcessDestroyed(sat.pid, nowMs)) {
        continue;
      }

      instancePidRef.current[idx] = sat.pid;
      computeSatellitePosition(sat, cosmosSec, _satPos);

      let isIncoming = false;
      let incomingProgress = 0;
      if (collision && !collision.impacted) {
        isIncoming = true;
        if (collision.startSec !== null) {
          incomingProgress = Math.min(
            1,
            Math.max(0, (elapsedSec - collision.startSec) / COLLISION_IMPACT_DURATION_SEC),
          );
          if (incomingProgress > 0.35) {
            const tremorAmp = Math.pow((incomingProgress - 0.35) / 0.65, 1.5) * 0.42;
            _satPos.x += Math.sin(elapsedSec * 57 + sat.pid) * tremorAmp;
            _satPos.y += Math.cos(elapsedSec * 63 + sat.pid * 0.7) * tremorAmp;
            _satPos.z += Math.sin(elapsedSec * 71 + sat.pid * 1.3) * tremorAmp;
          }
        }
      }

      let isFavorite = false;
      if (favSet.size > 0) {
        const cached = favCache.get(sat.name);
        if (cached !== undefined) {
          isFavorite = cached;
        } else {
          isFavorite = favSet.has(sat.name.toLowerCase());
          favCache.set(sat.name, isFavorite);
        }
      }

      const rate = sat.bytesInPerSec + sat.bytesOutPerSec;
      const logScale = 0.62 + Math.min(Math.log10(1 + rate) * 0.14, 0.88);
      const ageMs = nowMs - sat.lastSeenMs;
      const ttlFade = ageMs > 12_000 ? Math.max(0.18, 1 - (ageMs - 12_000) / 13_000) : 1;

      const isSelected = selectedPid === sat.pid;
      const isHovered = hoveredPid === sat.pid;
      const matchesSearch =
        query.length === 0 ||
        sat.name.toLowerCase().includes(query) ||
        String(sat.pid).includes(query);

      let isPeerOfSelectedRemote = false;
      if (selectedRemoteIp !== null) {
        isPeerOfSelectedRemote = hasRecentLink(sat.pid, selectedRemoteIp, nowMs);
      }

      let dimFactor = 1.0;
      if (!matchesSearch && !isIncoming) {
        dimFactor = 0.16;
      } else if (sel !== null && sel.kind !== 'core') {
        if (sel.kind === 'process') {
          dimFactor = isSelected || isIncoming ? 1.35 : isFavorite ? 0.55 : 0.24;
        } else if (sel.kind === 'remote') {
          dimFactor = isPeerOfSelectedRemote || isIncoming ? 1.25 : isFavorite ? 0.55 : 0.24;
        }
      }

      const finalScale =
        logScale *
        (isSelected ? 1.32 : isHovered ? 1.15 : isFavorite ? 1.08 : 1.0) *
        (0.75 + 0.25 * ttlFade);

      // Core icosahedron transform
      _satEuler.set(cosmosSec * 0.45 + idx, cosmosSec * 0.7 + sat.orbitAngle, 0);
      _satQuat.setFromEuler(_satEuler);
      _satScale.setScalar(finalScale);
      _satMatrix.compose(_satPos, _satQuat, _satScale);
      coreMesh.setMatrixAt(idx, _satMatrix);

      // Core HDR color
      const intensity = (1.1 + Math.min(Math.log10(1 + rate) * 0.15, 0.85)) * ttlFade * dimFactor;
      const warnPulse = isIncoming
        ? 0.5 + 0.5 * Math.sin(elapsedSec * (14 + incomingProgress * 22))
        : 0;
      if (isIncoming) {
        _satColor.setRGB(
          2.6 + warnPulse * 1.4,
          0.32 + warnPulse * 0.75,
          0.12 + warnPulse * 0.15,
        );
      } else if (isSelected) {
        _satColor.setRGB(0.45 * intensity, 1.75 * intensity, 2.25 * intensity);
      } else if (isFavorite) {
        _satColor.setRGB(1.45 * intensity, 1.28 * intensity, 0.65 * intensity);
      } else if (isPeerOfSelectedRemote) {
        _satColor.setRGB(0.2 * intensity, 1.55 * intensity, 2.0 * intensity);
      } else {
        _satColor.setRGB(0.28 * intensity, 1.05 * intensity, 1.75 * intensity);
      }
      coreMesh.setColorAt(idx, _satColor);

      // Equatorial ring halo transform (warm gold accent for favorited satellites)
      _satEuler.set(Math.PI / 2 - sat.inclination, 0, cosmosSec * 0.9 + sat.orbitAngle);
      _satQuat.setFromEuler(_satEuler);
      _satScale.setScalar(finalScale * (isSelected ? 1.18 : isFavorite ? 1.14 : 1.0));
      _satMatrix.compose(_satPos, _satQuat, _satScale);
      haloMesh.setMatrixAt(idx, _satMatrix);

      if (isIncoming) {
        _satColor.setRGB(
          2.9 + warnPulse * 1.3,
          0.45 + warnPulse * 0.85,
          0.14 + warnPulse * 0.12,
        );
      } else if (isFavorite && !isSelected) {
        const favBright = Math.max(dimFactor, 0.72) * ttlFade;
        _satColor.setRGB(2.45 * favBright, 1.78 * favBright, 0.34 * favBright);
      } else if (isSelected || isHovered) {
        _satColor.setRGB(0.0, 1.9 * ttlFade, 2.3 * ttlFade);
      } else {
        _satColor.setRGB(0.18 * intensity, 0.85 * intensity, 1.45 * intensity);
      }
      haloMesh.setColorAt(idx, _satColor);

      // Sleek trailing orbital arc (~39° wake behind every active satellite on its inclined plane)
      const currentAngle = sat.orbitAngle + cosmosSec * sat.orbitSpeed;
      const trailStartAngle = currentAngle - TRAIL_ARC_RAD - 0.03;
      _orbitEuler.set(Math.PI / 2 - sat.inclination, 0, trailStartAngle, 'XYZ');
      _orbitQuat.setFromEuler(_orbitEuler);
      _orbitScale.set(sat.orbitRadius, sat.orbitRadius, 1);
      _orbitMatrix.compose(_origin, _orbitQuat, _orbitScale);
      trailArcMesh.setMatrixAt(idx, _orbitMatrix);

      if (isIncoming) {
        _orbitColor.setRGB(2.4, 0.45, 0.18);
      } else if (isSelected) {
        _orbitColor.setRGB(0.25, 1.85, 2.35);
      } else if (isFavorite) {
        const favArc = Math.max(dimFactor, 0.7) * ttlFade;
        _orbitColor.setRGB(1.95 * favArc, 1.42 * favArc, 0.3 * favArc);
      } else {
        const arcBright = (isHovered ? 1.35 : 0.78 * dimFactor) * ttlFade;
        _orbitColor.setRGB(0.14 * arcBright, 0.95 * arcBright, 1.55 * arcBright);
      }
      trailArcMesh.setColorAt(idx, _orbitColor);

      // Individual tilted 360° orbit ring ONLY for selected, hovered, or favorited satellites
      if (isSelected || isHovered || isFavorite) {
        _orbitEuler.set(Math.PI / 2 - sat.inclination, 0, 0, 'XYZ');
        _orbitQuat.setFromEuler(_orbitEuler);
        _orbitScale.set(sat.orbitRadius, sat.orbitRadius, 1);
        _orbitMatrix.compose(_origin, _orbitQuat, _orbitScale);
        highlightOrbitMesh.setMatrixAt(highlightOrbitIdx, _orbitMatrix);

        if (isSelected || isHovered) {
          const bright = isSelected ? 1.55 : 1.15;
          _orbitColor.setRGB(0.15 * bright, 1.32 * bright, 1.85 * bright);
        } else {
          // Favorited satellite gold 360° orbit ring
          const favOrbit = Math.max(dimFactor, 0.65) * ttlFade;
          _orbitColor.setRGB(1.65 * favOrbit, 1.2 * favOrbit, 0.25 * favOrbit);
        }
        highlightOrbitMesh.setColorAt(highlightOrbitIdx, _orbitColor);
        highlightOrbitIdx += 1;
      }

      idx++;
    }

    coreMesh.count = idx;
    haloMesh.count = idx;
    trailArcMesh.count = idx;
    highlightOrbitMesh.count = highlightOrbitIdx;

    coreMesh.instanceMatrix.needsUpdate = true;
    haloMesh.instanceMatrix.needsUpdate = true;
    trailArcMesh.instanceMatrix.needsUpdate = true;
    if (coreMesh.instanceColor) coreMesh.instanceColor.needsUpdate = true;
    if (haloMesh.instanceColor) haloMesh.instanceColor.needsUpdate = true;
    if (trailArcMesh.instanceColor) trailArcMesh.instanceColor.needsUpdate = true;

    if (highlightOrbitIdx > 0) {
      highlightOrbitMesh.instanceMatrix.needsUpdate = true;
      if (highlightOrbitMesh.instanceColor) highlightOrbitMesh.instanceColor.needsUpdate = true;
    }
  });

  return (
    <group name="process-satellites">
      {/* 3 clean concentric ecliptic reference orbit rings (r = 8, 12, 16) */}
      <group name="reference-orbit-rings">
        {referenceRingGeometries.map((geo, i) => (
          <mesh
            key={REFERENCE_ORBIT_RADII[i]}
            geometry={geo}
            rotation={[Math.PI / 2, 0, 0]}
            raycast={() => null}
          >
            <meshBasicMaterial
              color="#38bdf8"
              transparent
              opacity={0.11}
              depthWrite={false}
              toneMapped={false}
            />
          </mesh>
        ))}
      </group>

      {/* Satellite cores (clickable) */}
      <instancedMesh
        ref={coreMeshRef}
        args={[coreGeometry, undefined, MAX_SATELLITES]}
        frustumCulled={false}
        onClick={(e) => {
          e.stopPropagation();
          if (e.instanceId === undefined) return;
          const pid = instancePidRef.current[e.instanceId];
          if (pid) {
            usePrismStore.getState().selectNode({ kind: 'process', id: String(pid) });
          }
        }}
        onPointerMove={(e) => {
          e.stopPropagation();
          if (e.instanceId === undefined) return;
          const pid = instancePidRef.current[e.instanceId];
          if (pid && pid !== hoveredPid) {
            setHoveredPid(pid);
            document.body.style.cursor = 'pointer';
          }
        }}
        onPointerOut={() => {
          if (hoveredPid !== null) {
            setHoveredPid(null);
            document.body.style.cursor = 'auto';
          }
        }}
      >
        <meshBasicMaterial color="#ffffff" toneMapped={false} />
      </instancedMesh>

      {/* Satellite equatorial glowing rings */}
      <instancedMesh
        ref={haloMeshRef}
        args={[haloGeometry, undefined, MAX_SATELLITES]}
        frustumCulled={false}
        raycast={() => null}
      >
        <meshBasicMaterial
          color="#ffffff"
          transparent
          opacity={0.85}
          depthWrite={false}
          toneMapped={false}
        />
      </instancedMesh>

      {/* Sleek tapered trailing orbital arcs behind all active satellites */}
      <instancedMesh
        ref={trailArcMeshRef}
        args={[trailArcGeometry, undefined, MAX_SATELLITES]}
        frustumCulled={false}
        raycast={() => null}
      >
        <meshBasicMaterial
          color="#ffffff"
          vertexColors
          transparent
          opacity={0.58}
          blending={THREE.AdditiveBlending}
          depthWrite={false}
          toneMapped={false}
        />
      </instancedMesh>

      {/* Selective 360° inclined orbit rings ONLY for selected, hovered, or favorited satellites */}
      <instancedMesh
        ref={highlightOrbitMeshRef}
        args={[highlightOrbitGeometry, undefined, MAX_SATELLITES]}
        frustumCulled={false}
        raycast={() => null}
      >
        <meshBasicMaterial
          color="#ffffff"
          transparent
          opacity={0.42}
          blending={THREE.AdditiveBlending}
          depthWrite={false}
          toneMapped={false}
        />
      </instancedMesh>

      {/* Crisp floating labels for top/matching/selected/favorited satellites */}
      {labeledProcesses.map((proc) => (
        <SatelliteLabel
          key={proc.pid}
          process={proc}
          isSelected={selectedNode?.kind === 'process' && Number(selectedNode.id) === proc.pid}
          isHovered={hoveredPid === proc.pid}
          isFavorite={favoriteLowerSet.has(proc.name.toLowerCase())}
          isIncomingCollision={killingPids[proc.pid] === 'incoming'}
        />
      ))}
    </group>
  );
}
