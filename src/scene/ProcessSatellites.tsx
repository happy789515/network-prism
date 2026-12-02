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

// Pre-allocated scratch objects for Zero-GC useFrame updates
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

interface SatelliteLabelProps {
  process: ProcessNodeDto;
  isSelected: boolean;
  isHovered: boolean;
  isIncomingCollision: boolean;
}

function SatelliteLabel({
  process,
  isSelected,
  isHovered,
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
    computeSatellitePosition(sat, elapsedSec, _labelPos);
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
                  : 'bg-slate-950/65 text-slate-200/85 border-slate-700/60'
          }`}
        >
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
 * with subtle orbital rings and crisp floating labels for top/selected/hovered nodes.
 */
export function ProcessSatellites(): JSX.Element {
  const coreMeshRef = useRef<THREE.InstancedMesh>(null);
  const haloMeshRef = useRef<THREE.InstancedMesh>(null);
  const orbitMeshRef = useRef<THREE.InstancedMesh>(null);

  const instancePidRef = useRef<Int32Array>(new Int32Array(MAX_SATELLITES));
  const [hoveredPid, setHoveredPid] = useState<number | null>(null);

  const processes = usePrismStore((s) => s.processes);
  const selectedNode = usePrismStore((s) => s.selectedNode);
  const processSearch = usePrismStore((s) => s.processSearch);
  const killingPids = usePrismStore((s) => s.killingPids);

  const coreGeometry = useMemo(() => new THREE.IcosahedronGeometry(0.45, 2), []);
  const haloGeometry = useMemo(() => new THREE.TorusGeometry(0.84, 0.045, 10, 48), []);
  const orbitGeometry = useMemo(() => new THREE.TorusGeometry(1, 0.005, 6, 96), []);

  useEffect(() => {
    const bound = new THREE.Sphere(new THREE.Vector3(0, 0, 0), 24);
    if (coreMeshRef.current) coreMeshRef.current.boundingSphere = bound;
    if (haloMeshRef.current) haloMeshRef.current.boundingSphere = bound;

    return () => {
      document.body.style.cursor = 'auto';
      coreGeometry.dispose();
      haloGeometry.dispose();
      orbitGeometry.dispose();
    };
  }, [coreGeometry, haloGeometry, orbitGeometry]);

  // Select top/matching/selected processes for crisp floating labels (updated at low ~5Hz store rate)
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

    for (const proc of sorted) {
      if (chosen.length >= MAX_VISIBLE_LABELS) break;
      if (query && !proc.name.toLowerCase().includes(query) && !String(proc.pid).includes(query)) {
        continue;
      }
      pushProcess(proc);
    }

    return chosen;
  }, [processes, selectedNode, hoveredPid, processSearch, killingPids]);

  useFrame((state) => {
    const coreMesh = coreMeshRef.current;
    const haloMesh = haloMeshRef.current;
    const orbitMesh = orbitMeshRef.current;
    if (!coreMesh || !haloMesh || !orbitMesh) return;

    const elapsedSec = state.clock.elapsedTime;
    const nowMs =
      sceneBuffer.latestSummary.timestampMs > 0
        ? sceneBuffer.latestSummary.timestampMs
        : Date.now();
    const storeState = usePrismStore.getState();
    const sel: SelectedNodeRef | null = storeState.selectedNode;
    const query = storeState.processSearch.trim().toLowerCase();
    const selectedPid = sel?.kind === 'process' ? Number(sel.id) : null;
    const selectedRemoteIp = sel?.kind === 'remote' ? sel.id : null;

    let idx = 0;
    for (const sat of sceneBuffer.satellites.values()) {
      if (idx >= MAX_SATELLITES) break;

      const collision = sceneBuffer.activeCollisions.get(sat.pid);
      if ((collision && collision.impacted) || isProcessDestroyed(sat.pid, nowMs)) {
        continue;
      }

      instancePidRef.current[idx] = sat.pid;
      computeSatellitePosition(sat, elapsedSec, _satPos);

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
          dimFactor = isSelected || isIncoming ? 1.35 : 0.24;
        } else if (sel.kind === 'remote') {
          dimFactor = isPeerOfSelectedRemote || isIncoming ? 1.25 : 0.24;
        }
      }

      const finalScale = logScale * (isSelected ? 1.32 : isHovered ? 1.15 : 1.0) * (0.75 + 0.25 * ttlFade);

      // Core icosahedron transform
      _satEuler.set(elapsedSec * 0.45 + idx, elapsedSec * 0.7 + sat.orbitAngle, 0);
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
      } else if (isPeerOfSelectedRemote) {
        _satColor.setRGB(0.2 * intensity, 1.55 * intensity, 2.0 * intensity);
      } else {
        _satColor.setRGB(0.28 * intensity, 1.05 * intensity, 1.75 * intensity);
      }
      coreMesh.setColorAt(idx, _satColor);

      // Equatorial ring halo transform
      _satEuler.set(Math.PI / 2 - sat.inclination, 0, elapsedSec * 0.9 + sat.orbitAngle);
      _satQuat.setFromEuler(_satEuler);
      _satScale.setScalar(finalScale * (isSelected ? 1.18 : 1.0));
      _satMatrix.compose(_satPos, _satQuat, _satScale);
      haloMesh.setMatrixAt(idx, _satMatrix);

      if (isIncoming) {
        _satColor.setRGB(
          2.9 + warnPulse * 1.3,
          0.45 + warnPulse * 0.85,
          0.14 + warnPulse * 0.12,
        );
      } else if (isSelected || isHovered) {
        _satColor.setRGB(0.0, 1.9 * ttlFade, 2.3 * ttlFade);
      } else {
        _satColor.setRGB(0.18 * intensity, 0.85 * intensity, 1.45 * intensity);
      }
      haloMesh.setColorAt(idx, _satColor);

      // Orbit guide ring around origin
      _orbitEuler.set(Math.PI / 2 - sat.inclination, 0, 0);
      _orbitQuat.setFromEuler(_orbitEuler);
      _orbitScale.set(sat.orbitRadius, sat.orbitRadius, 1);
      _orbitMatrix.compose(_labelPos.set(0, 0, 0), _orbitQuat, _orbitScale);
      orbitMesh.setMatrixAt(idx, _orbitMatrix);

      const orbitBright = isSelected ? 1.4 : isHovered ? 1.0 : 0.45 * dimFactor * ttlFade;
      _orbitColor.setRGB(0.12 * orbitBright, 0.65 * orbitBright, 1.1 * orbitBright);
      orbitMesh.setColorAt(idx, _orbitColor);

      idx++;
    }

    coreMesh.count = idx;
    haloMesh.count = idx;
    orbitMesh.count = idx;

    coreMesh.instanceMatrix.needsUpdate = true;
    haloMesh.instanceMatrix.needsUpdate = true;
    orbitMesh.instanceMatrix.needsUpdate = true;
    if (coreMesh.instanceColor) coreMesh.instanceColor.needsUpdate = true;
    if (haloMesh.instanceColor) haloMesh.instanceColor.needsUpdate = true;
    if (orbitMesh.instanceColor) orbitMesh.instanceColor.needsUpdate = true;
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

      {/* Faint orbital ring guides */}
      <instancedMesh
        ref={orbitMeshRef}
        args={[orbitGeometry, undefined, MAX_SATELLITES]}
        frustumCulled={false}
        raycast={() => null}
      >
        <meshBasicMaterial
          color="#ffffff"
          transparent
          opacity={0.22}
          depthWrite={false}
          toneMapped={false}
        />
      </instancedMesh>

      {/* Crisp floating labels for top/matching/selected satellites */}
      {labeledProcesses.map((proc) => (
        <SatelliteLabel
          key={proc.pid}
          process={proc}
          isSelected={selectedNode?.kind === 'process' && Number(selectedNode.id) === proc.pid}
          isHovered={hoveredPid === proc.pid}
          isIncomingCollision={killingPids[proc.pid] === 'incoming'}
        />
      ))}
    </group>
  );
}
