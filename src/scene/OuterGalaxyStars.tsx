import { useEffect, useMemo, useRef, useState } from 'react';
import { useFrame } from '@react-three/fiber';
import { Html } from '@react-three/drei';
import * as THREE from 'three';
import type { ProtocolKind } from '../types/network';
import { sceneBuffer } from '../store/ringBuffer';
import { usePrismStore } from '../store/usePrismStore';
import { hasRecentLink, PROTOCOL_HEX, writeProtocolHdrColor } from './prismPalette';

const MAX_REMOTE_STARS = 512;

// Pre-allocated scratch objects for Zero-GC useFrame
const _starPos = new THREE.Vector3();
const _starScale = new THREE.Vector3();
const _starQuat = new THREE.Quaternion();
const _starMatrix = new THREE.Matrix4();
const _starColor = new THREE.Color();

interface HoveredStarInfo {
  ip: string;
  hostname: string | null;
  protocol: ProtocolKind;
  bytesPerSec: number;
  x: number;
  y: number;
  z: number;
}

function formatRate(bytesPerSec: number): string {
  if (bytesPerSec >= 1_048_576) return `${(bytesPerSec / 1_048_576).toFixed(1)} MB/s`;
  if (bytesPerSec >= 1024) return `${(bytesPerSec / 1024).toFixed(0)} KB/s`;
  return `${Math.round(bytesPerSec)} B/s`;
}

/**
 * Outer galaxy remote host stars (`r = 38..115`) rendered via InstancedMesh
 * up to 512 nodes with protocol-tinted HDR glow, TTL fade-out, and picking.
 */
export function OuterGalaxyStars(): JSX.Element {
  const coreMeshRef = useRef<THREE.InstancedMesh>(null);
  const haloMeshRef = useRef<THREE.InstancedMesh>(null);
  const instanceIpsRef = useRef<string[]>(new Array<string>(MAX_REMOTE_STARS).fill(''));
  const [hoveredStar, setHoveredStar] = useState<HoveredStarInfo | null>(null);

  const selectedNode = usePrismStore((s) => s.selectedNode);
  const remoteStarsList = usePrismStore((s) => s.remoteStars);

  const coreGeometry = useMemo(() => new THREE.SphereGeometry(0.42, 12, 12), []);
  const haloGeometry = useMemo(() => new THREE.SphereGeometry(0.95, 10, 10), []);

  useEffect(() => {
    const bound = new THREE.Sphere(new THREE.Vector3(0, 0, 0), 190);
    if (coreMeshRef.current) coreMeshRef.current.boundingSphere = bound;
    if (haloMeshRef.current) haloMeshRef.current.boundingSphere = bound;

    return () => {
      document.body.style.cursor = 'auto';
      coreGeometry.dispose();
      haloGeometry.dispose();
    };
  }, [coreGeometry, haloGeometry]);

  const selectedRemoteInfo = useMemo(() => {
    if (selectedNode?.kind !== 'remote') return null;
    const runtime = sceneBuffer.remoteStars.get(selectedNode.id);
    if (runtime) {
      const resolvedHost = sceneBuffer.hostnames.get(runtime.ip) ?? runtime.hostname;
      return {
        ip: runtime.ip,
        label: resolvedHost ?? runtime.ip,
        x: runtime.x,
        y: runtime.y,
        z: runtime.z,
        protocol: runtime.primaryProtocol,
      };
    }
    const dto = remoteStarsList.find((s) => s.ip === selectedNode.id);
    if (!dto) return null;
    return {
      ip: dto.ip,
      label: dto.hostname ?? dto.ip,
      x: 0,
      y: 0,
      z: 0,
      protocol: dto.primaryProtocol,
    };
  }, [selectedNode, remoteStarsList]);

  useFrame((state) => {
    const coreMesh = coreMeshRef.current;
    const haloMesh = haloMeshRef.current;
    if (!coreMesh || !haloMesh) return;

    const elapsedSec = state.clock.elapsedTime;
    const nowMs =
      sceneBuffer.latestSummary.timestampMs > 0
        ? sceneBuffer.latestSummary.timestampMs
        : Date.now();
    const storeState = usePrismStore.getState();
    const sel = storeState.selectedNode;
    const protocolFilter = storeState.protocolFilter;
    const selectedPid = sel?.kind === 'process' ? Number(sel.id) : null;
    const selectedRemoteIp = sel?.kind === 'remote' ? sel.id : null;

    let idx = 0;
    for (const star of sceneBuffer.remoteStars.values()) {
      if (idx >= MAX_REMOTE_STARS) break;

      instanceIpsRef.current[idx] = star.ip;
      _starPos.set(star.x, star.y, star.z);

      const ageMs = nowMs - star.lastSeenMs;
      const ttlFade = ageMs > 12_000 ? Math.max(0.1, 1 - (ageMs - 12_000) / 13_000) : 1.0;

      const baseScale = 0.52 + Math.min(Math.log10(1 + star.bytesPerSec) * 0.21, 1.35);
      const twinkle = 0.94 + 0.06 * Math.sin(elapsedSec * 2.4 + idx * 0.73);
      const protocolEnabled = protocolFilter[star.primaryProtocol];

      const isSelected = selectedRemoteIp === star.ip;
      const isHovered = hoveredStar?.ip === star.ip;
      const isConnectedToSelectedProcess =
        selectedPid !== null && hasRecentLink(selectedPid, star.ip, nowMs);

      let intensity = 0.85 * ttlFade * twinkle;
      let scaleMult = 1.0;

      if (!protocolEnabled) {
        intensity *= 0.12;
        scaleMult = 0.65;
      } else if (sel !== null && sel.kind !== 'core') {
        if (sel.kind === 'remote') {
          if (isSelected) {
            intensity = 1.6 * ttlFade;
            scaleMult = 1.55;
          } else {
            intensity *= 0.2;
            scaleMult = 0.75;
          }
        } else if (sel.kind === 'process') {
          if (isConnectedToSelectedProcess) {
            intensity = 1.3 * ttlFade;
            scaleMult = 1.25;
          } else {
            intensity *= 0.18;
            scaleMult = 0.75;
          }
        }
      }

      if (isHovered && !isSelected) {
        intensity = Math.max(intensity, 1.35);
        scaleMult *= 1.25;
      }

      // Core star sphere
      _starScale.setScalar(baseScale * scaleMult * (0.7 + 0.3 * ttlFade));
      _starMatrix.compose(_starPos, _starQuat, _starScale);
      coreMesh.setMatrixAt(idx, _starMatrix);

      writeProtocolHdrColor(star.primaryProtocol, intensity, _starColor);
      coreMesh.setColorAt(idx, _starColor);

      // Soft outer halo sphere
      _starScale.multiplyScalar(2.15);
      _starMatrix.compose(_starPos, _starQuat, _starScale);
      haloMesh.setMatrixAt(idx, _starMatrix);

      writeProtocolHdrColor(star.primaryProtocol, intensity * 0.45, _starColor);
      haloMesh.setColorAt(idx, _starColor);

      idx++;
    }

    coreMesh.count = idx;
    haloMesh.count = idx;

    coreMesh.instanceMatrix.needsUpdate = true;
    haloMesh.instanceMatrix.needsUpdate = true;
    if (coreMesh.instanceColor) coreMesh.instanceColor.needsUpdate = true;
    if (haloMesh.instanceColor) haloMesh.instanceColor.needsUpdate = true;
  });

  return (
    <group name="outer-galaxy-stars">
      {/* Star cores (clickable) */}
      <instancedMesh
        ref={coreMeshRef}
        args={[coreGeometry, undefined, MAX_REMOTE_STARS]}
        frustumCulled={false}
        onClick={(e) => {
          e.stopPropagation();
          if (e.instanceId === undefined) return;
          const ip = instanceIpsRef.current[e.instanceId];
          if (ip) {
            usePrismStore.getState().selectNode({ kind: 'remote', id: ip });
          }
        }}
        onPointerMove={(e) => {
          e.stopPropagation();
          if (e.instanceId === undefined) return;
          const ip = instanceIpsRef.current[e.instanceId];
          if (!ip) return;
          if (hoveredStar?.ip === ip) return;
          const star = sceneBuffer.remoteStars.get(ip);
          if (!star) return;
          const resolvedHostname = sceneBuffer.hostnames.get(ip) ?? star.hostname;
          document.body.style.cursor = 'pointer';
          setHoveredStar({
            ip,
            hostname: resolvedHostname,
            protocol: star.primaryProtocol,
            bytesPerSec: star.bytesPerSec,
            x: star.x,
            y: star.y,
            z: star.z,
          });
        }}
        onPointerOut={() => {
          if (hoveredStar !== null) {
            setHoveredStar(null);
            document.body.style.cursor = 'auto';
          }
        }}
      >
        <meshBasicMaterial color="#ffffff" toneMapped={false} />
      </instancedMesh>

      {/* Additive glow halos */}
      <instancedMesh
        ref={haloMeshRef}
        args={[haloGeometry, undefined, MAX_REMOTE_STARS]}
        frustumCulled={false}
        raycast={() => null}
      >
        <meshBasicMaterial
          color="#ffffff"
          transparent
          opacity={0.22}
          blending={THREE.AdditiveBlending}
          depthWrite={false}
          toneMapped={false}
        />
      </instancedMesh>

      {/* Selected remote star reticle + label */}
      {selectedRemoteInfo && (
        <group position={[selectedRemoteInfo.x, selectedRemoteInfo.y, selectedRemoteInfo.z]}>
          <mesh rotation={[Math.PI / 2, 0, 0]} raycast={() => null}>
            <ringGeometry args={[1.4, 1.62, 48]} />
            <meshBasicMaterial
              color={PROTOCOL_HEX[selectedRemoteInfo.protocol]}
              transparent
              opacity={0.9}
              side={THREE.DoubleSide}
              depthWrite={false}
              toneMapped={false}
            />
          </mesh>
          <Html position={[0, 1.9, 0]} center zIndexRange={[5, 0]} style={{ pointerEvents: 'none' }}>
            <div className="px-2 py-0.5 rounded font-mono text-[10px] whitespace-nowrap bg-cyan-950/90 text-cyan-100 border border-cyan-400/75 shadow-[0_0_12px_rgba(0,240,255,0.4)]">
              {selectedRemoteInfo.label}
            </div>
          </Html>
        </group>
      )}

      {/* Hover tooltip for remote star */}
      {hoveredStar && hoveredStar.ip !== selectedRemoteInfo?.ip && (
        <Html
          position={[hoveredStar.x, hoveredStar.y + 1.8, hoveredStar.z]}
          center
          zIndexRange={[5, 0]}
          style={{ pointerEvents: 'none' }}
        >
          <div className="px-2 py-1 rounded font-mono text-[10px] whitespace-nowrap bg-slate-950/90 text-slate-100 border border-cyan-500/40 shadow-lg">
            <div className="font-semibold text-cyan-200">
              {hoveredStar.hostname ?? hoveredStar.ip}
            </div>
            <div className="text-slate-400 tabular-nums">
              {hoveredStar.hostname ? `${hoveredStar.ip} · ` : ''}
              {hoveredStar.protocol} · {formatRate(hoveredStar.bytesPerSec)}
            </div>
          </div>
        </Html>
      )}
    </group>
  );
}
