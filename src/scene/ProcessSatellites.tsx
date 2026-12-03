import { useEffect, useMemo, useRef, useState } from 'react';
import { useFrame } from '@react-three/fiber';
import { Html } from '@react-three/drei';
import * as THREE from 'three';
import { type ProcessNodeDto } from '../types/network';
import {
  COLLISION_IMPACT_DURATION_SEC,
  isProcessDestroyed,
  satKey,
  sceneBuffer,
  type SelectedNodeRef,
} from '../store/ringBuffer';
import { usePrismStore } from '../store/usePrismStore';
import { computeSatellitePosition, hasRecentLink } from './prismPalette';

const MAX_SATELLITES = 384;
const MAX_VISIBLE_LABELS = 8;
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

interface SatelliteLabelEntry {
  satKeyStr: string;
  hostId: string;
  process: ProcessNodeDto;
}

interface SatelliteLabelProps {
  satKeyStr: string;
  hostId: string;
  process: ProcessNodeDto;
  isSelected: boolean;
  isHovered: boolean;
  isFavorite: boolean;
  isIncomingCollision: boolean;
}

function SatelliteLabel({
  satKeyStr,
  hostId,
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
    const sat = sceneBuffer.satellites.get(satKeyStr);
    const collision = sceneBuffer.activeCollisions.get(satKeyStr);
    if (
      !sat ||
      (collision && collision.impacted) ||
      isProcessDestroyed(process.pid, nowMs, hostId)
    ) {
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
 * Multi-galaxy inner-orbit process satellites (`MAX_SATELLITES = 384`) rendered via InstancedMesh
 * with per-galaxy `sat.galaxyOrigin` trailing orbital arcs and selective 360° highlight rings.
 */
export function ProcessSatellites(): JSX.Element {
  const coreMeshRef = useRef<THREE.InstancedMesh>(null);
  const haloMeshRef = useRef<THREE.InstancedMesh>(null);
  const trailArcMeshRef = useRef<THREE.InstancedMesh>(null);
  const highlightOrbitMeshRef = useRef<THREE.InstancedMesh>(null);

  const instanceKeysRef = useRef<string[]>(new Array<string>(MAX_SATELLITES).fill(''));
  const favoriteSetRef = useRef<Set<string>>(new Set());
  const favNameCacheRef = useRef<Map<string, boolean>>(new Map());
  const [hoveredKey, setHoveredKey] = useState<string | null>(null);

  const processes = usePrismStore((s) => s.processes);
  const activeHostId = usePrismStore((s) => s.activeHostId);
  const viewMode = usePrismStore((s) => s.viewMode);
  const selectedNode = usePrismStore((s) => s.selectedNode);
  const processSearch = usePrismStore((s) => s.processSearch);
  const killingPids = usePrismStore((s) => s.killingPids);
  const favoriteProcesses = usePrismStore((s) => s.favoriteProcesses);
  const cinematicHidden = usePrismStore((s) => s.cinematicHidden);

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

  useEffect(() => {
    const bound = new THREE.Sphere(new THREE.Vector3(0, 0, 0), 480);
    if (coreMeshRef.current) coreMeshRef.current.boundingSphere = bound;
    if (haloMeshRef.current) haloMeshRef.current.boundingSphere = bound;

    return () => {
      document.body.style.cursor = 'auto';
      coreGeometry.dispose();
      haloGeometry.dispose();
      trailArcGeometry.dispose();
      highlightOrbitGeometry.dispose();
    };
  }, [coreGeometry, haloGeometry, trailArcGeometry, highlightOrbitGeometry]);

  const selectedSatKey =
    selectedNode?.kind === 'process'
      ? satKey(selectedNode.hostId ?? activeHostId, Number(selectedNode.id))
      : null;

  // Show labels only for activeHostId (in 'galaxy' mode) or selected/hovered satellites
  const labeledSatellites = useMemo(() => {
    const query = processSearch.trim().toLowerCase();
    const chosen: SatelliteLabelEntry[] = [];
    const seen = new Set<string>();

    const pushEntry = (hostId: string, proc: ProcessNodeDto | undefined) => {
      if (!proc) return;
      const key = satKey(hostId, proc.pid);
      if (seen.has(key)) return;
      seen.add(key);
      chosen.push({ satKeyStr: key, hostId, process: proc });
    };

    if (selectedSatKey) {
      const selSat = sceneBuffer.satellites.get(selectedSatKey);
      if (selSat) {
        pushEntry(selSat.hostId, selSat);
      }
    }

    if (hoveredKey) {
      const hovSat = sceneBuffer.satellites.get(hoveredKey);
      if (hovSat) {
        pushEntry(hovSat.hostId, hovSat);
      }
    }

    for (const collision of sceneBuffer.activeCollisions.values()) {
      if (!collision.impacted) {
        const key = satKey(collision.hostId, collision.pid);
        const colSat = sceneBuffer.satellites.get(key);
        if (colSat) {
          pushEntry(colSat.hostId, colSat);
        }
      }
    }

    if (viewMode === 'galaxy') {
      const sorted = [...processes].sort(
        (a, b) =>
          b.bytesInPerSec + b.bytesOutPerSec - (a.bytesInPerSec + a.bytesOutPerSec),
      );

      for (const proc of sorted) {
        if (killingPids[proc.pid] === 'incoming') {
          pushEntry(activeHostId, proc);
        }
      }

      for (const proc of sorted) {
        if (favoriteLowerSet.has(proc.name.toLowerCase())) {
          pushEntry(activeHostId, proc);
        }
      }

      for (const proc of sorted) {
        if (chosen.length >= MAX_VISIBLE_LABELS) break;
        if (
          query &&
          !proc.name.toLowerCase().includes(query) &&
          !String(proc.pid).includes(query)
        ) {
          continue;
        }
        pushEntry(activeHostId, proc);
      }
    }

    return chosen;
  }, [
    processes,
    activeHostId,
    viewMode,
    selectedSatKey,
    hoveredKey,
    processSearch,
    killingPids,
    favoriteLowerSet,
  ]);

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
    const selProcessHostId =
      sel?.kind === 'process' ? (sel.hostId ?? storeState.activeHostId) : null;
    const selProcessKey =
      sel?.kind === 'process' && selProcessHostId
        ? satKey(selProcessHostId, Number(sel.id))
        : null;
    const selRemoteHostId =
      sel?.kind === 'remote' ? (sel.hostId ?? storeState.activeHostId) : null;
    const selRemoteIp = sel?.kind === 'remote' ? sel.id : null;
    const favSet = favoriteSetRef.current;
    const favCache = favNameCacheRef.current;

    let idx = 0;
    let highlightOrbitIdx = 0;

    for (const sat of sceneBuffer.satellites.values()) {
      if (idx >= MAX_SATELLITES) break;

      const key = satKey(sat.hostId, sat.pid);
      const collision = sceneBuffer.activeCollisions.get(key);
      if (
        (collision && collision.impacted) ||
        isProcessDestroyed(sat.pid, nowMs, sat.hostId)
      ) {
        continue;
      }

      instanceKeysRef.current[idx] = key;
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
      const hostNowMs = sceneBuffer.hostSummaries.get(sat.hostId)?.timestampMs || nowMs;
      const ageMs = Math.max(0, hostNowMs - sat.lastSeenMs);
      const ttlFade = ageMs > 12_000 ? Math.max(0.18, 1 - (ageMs - 12_000) / 13_000) : 1;

      const isSelected = selProcessKey === key;
      const isHovered = hoveredKey === key;
      const matchesSearch =
        query.length === 0 ||
        sat.name.toLowerCase().includes(query) ||
        String(sat.pid).includes(query);

      let isPeerOfSelectedRemote = false;
      if (selRemoteIp !== null && selRemoteHostId === sat.hostId) {
        isPeerOfSelectedRemote = hasRecentLink(sat.pid, selRemoteIp, nowMs, sat.hostId);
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
      const intensity =
        (1.1 + Math.min(Math.log10(1 + rate) * 0.15, 0.85)) * ttlFade * dimFactor;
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

      // Translate trailing arc & highlight rings by this satellite's galaxyOrigin
      _origin.set(sat.galaxyOrigin[0], sat.galaxyOrigin[1], sat.galaxyOrigin[2]);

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
      {/* Satellite cores (clickable) */}
      <instancedMesh
        ref={coreMeshRef}
        args={[coreGeometry, undefined, MAX_SATELLITES]}
        frustumCulled={false}
        onClick={(e) => {
          e.stopPropagation();
          if (e.instanceId === undefined) return;
          const key = instanceKeysRef.current[e.instanceId];
          const sat = key ? sceneBuffer.satellites.get(key) : undefined;
          if (sat) {
            usePrismStore.getState().selectNode({
              kind: 'process',
              id: String(sat.pid),
              hostId: sat.hostId,
            });
          }
        }}
        onPointerMove={(e) => {
          e.stopPropagation();
          if (e.instanceId === undefined) return;
          const key = instanceKeysRef.current[e.instanceId];
          if (key && key !== hoveredKey) {
            setHoveredKey(key);
            document.body.style.cursor = 'pointer';
          }
        }}
        onPointerOut={() => {
          if (hoveredKey !== null) {
            setHoveredKey(null);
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

      {/* Crisp floating labels for active galaxy (or selected/hovered in universe view) */}
      {!cinematicHidden &&
        labeledSatellites.map((entry) => (
          <SatelliteLabel
            key={entry.satKeyStr}
            satKeyStr={entry.satKeyStr}
            hostId={entry.hostId}
            process={entry.process}
            isSelected={selectedSatKey === entry.satKeyStr}
            isHovered={hoveredKey === entry.satKeyStr}
            isFavorite={favoriteLowerSet.has(entry.process.name.toLowerCase())}
            isIncomingCollision={
              (entry.hostId === activeHostId &&
                killingPids[entry.process.pid] === 'incoming') ||
              Boolean(
                sceneBuffer.activeCollisions.get(entry.satKeyStr) &&
                  !sceneBuffer.activeCollisions.get(entry.satKeyStr)?.impacted,
              )
            }
          />
        ))}
    </group>
  );
}
