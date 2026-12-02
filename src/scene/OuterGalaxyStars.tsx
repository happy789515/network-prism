import { useEffect, useMemo, useRef, useState } from 'react';
import { useFrame } from '@react-three/fiber';
import { Html } from '@react-three/drei';
import * as THREE from 'three';
import type { ProtocolKind } from '../types/network';
import { sceneBuffer } from '../store/ringBuffer';
import { usePrismStore } from '../store/usePrismStore';
import { hasRecentLink, PROTOCOL_HEX, writeProtocolHdrColor } from './prismPalette';

const MAX_REMOTE_STARS = 512;
const MAX_FAVORITE_STAR_LABELS = 8;

// Pre-allocated scratch objects for Zero-GC useFrame
const _starPos = new THREE.Vector3();
const _starScale = new THREE.Vector3();
const _starQuat = new THREE.Quaternion();
const _starMatrix = new THREE.Matrix4();
const _starColor = new THREE.Color();
const _goldCoreColor = new THREE.Color(2.45, 1.85, 0.48);
const _goldHaloColor = new THREE.Color(1.85, 1.38, 0.34);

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
 * up to 512 nodes with protocol-tinted HDR glow, favorite gold accents,
 * black-hole masking, TTL fade-out, and picking.
 */
export function OuterGalaxyStars(): JSX.Element {
  const coreMeshRef = useRef<THREE.InstancedMesh>(null);
  const haloMeshRef = useRef<THREE.InstancedMesh>(null);
  const instanceIpsRef = useRef<string[]>(new Array<string>(MAX_REMOTE_STARS).fill(''));
  const favoriteRemotesSetRef = useRef<Set<string>>(new Set());
  const [hoveredStar, setHoveredStar] = useState<HoveredStarInfo | null>(null);

  const selectedNode = usePrismStore((s) => s.selectedNode);
  const remoteStarsList = usePrismStore((s) => s.remoteStars);
  const favoriteRemotes = usePrismStore((s) => s.favoriteRemotes);
  const blockedIps = usePrismStore((s) => s.blockedIps);

  const favoriteRemoteSet = useMemo(() => {
    const next = new Set(favoriteRemotes);
    favoriteRemotesSetRef.current = next;
    return next;
  }, [favoriteRemotes]);

  const coreGeometry = useMemo(() => new THREE.SphereGeometry(0.42, 16, 16), []);
  const haloGeometry = useMemo(() => new THREE.SphereGeometry(0.72, 24, 24), []);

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
    // BlackHoleField owns the selected reticle & label when this IP is a black hole
    if (sceneBuffer.blackHoles.has(selectedNode.id) || blockedIps[selectedNode.id]) {
      return null;
    }
    const runtime = sceneBuffer.remoteStars.get(selectedNode.id);
    if (runtime) {
      const resolvedHost = sceneBuffer.hostnames.get(runtime.ip) ?? runtime.hostname;
      return {
        ip: runtime.ip,
        label: resolvedHost ?? runtime.ip,
        isFavorite: favoriteRemoteSet.has(runtime.ip),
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
      isFavorite: favoriteRemoteSet.has(dto.ip),
      x: 0,
      y: 0,
      z: 0,
      protocol: dto.primaryProtocol,
    };
  }, [selectedNode, remoteStarsList, blockedIps, favoriteRemoteSet]);

  // Compact floating gold-star labels for active favorited remote stars (capped at 8)
  const favoritedStarLabels = useMemo(() => {
    const labels: { ip: string; label: string; x: number; y: number; z: number }[] = [];
    for (let i = 0; i < favoriteRemotes.length; i += 1) {
      if (labels.length >= MAX_FAVORITE_STAR_LABELS) break;
      const ip = favoriteRemotes[i];
      if (selectedNode?.kind === 'remote' && selectedNode.id === ip) continue;
      if (blockedIps[ip] || sceneBuffer.blackHoles.has(ip)) continue;
      const runtime = sceneBuffer.remoteStars.get(ip);
      if (!runtime) continue;
      const resolvedHost = sceneBuffer.hostnames.get(ip) ?? runtime.hostname;
      labels.push({
        ip,
        label: resolvedHost ?? ip,
        x: runtime.x,
        y: runtime.y,
        z: runtime.z,
      });
    }
    return labels;
  }, [favoriteRemotes, remoteStarsList, selectedNode, blockedIps]);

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
    const favSet = favoriteRemotesSetRef.current;
    const blackHoles = sceneBuffer.blackHoles;

    let idx = 0;
    for (const star of sceneBuffer.remoteStars.values()) {
      if (idx >= MAX_REMOTE_STARS) break;

      // Hide normal star whenever it has collapsed into a black hole
      if (blackHoles.has(star.ip)) {
        continue;
      }

      instanceIpsRef.current[idx] = star.ip;
      _starPos.set(star.x, star.y, star.z);

      const ageMs = nowMs - star.lastSeenMs;
      const ttlFade = ageMs > 12_000 ? Math.max(0.1, 1 - (ageMs - 12_000) / 13_000) : 1.0;

      const baseScale = 0.52 + Math.min(Math.log10(1 + star.bytesPerSec) * 0.21, 1.35);
      const twinkle = 0.94 + 0.06 * Math.sin(elapsedSec * 2.4 + idx * 0.73);
      const protocolEnabled = protocolFilter[star.primaryProtocol];

      const isSelected = selectedRemoteIp === star.ip;
      const isHovered = hoveredStar?.ip === star.ip;
      const isFavorite = favSet.has(star.ip);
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
          } else if (isFavorite) {
            intensity *= 0.45;
            scaleMult = 0.95;
          } else {
            intensity *= 0.2;
            scaleMult = 0.75;
          }
        } else if (sel.kind === 'process') {
          if (isConnectedToSelectedProcess) {
            intensity = 1.3 * ttlFade;
            scaleMult = 1.25;
          } else if (isFavorite) {
            intensity *= 0.45;
            scaleMult = 0.95;
          } else {
            intensity *= 0.18;
            scaleMult = 0.75;
          }
        }
      }

      if (isFavorite && protocolEnabled) {
        intensity = Math.max(intensity * 1.18, 1.18 * ttlFade * twinkle);
        scaleMult = Math.min(Math.max(scaleMult, 1.18), 1.52);
      }

      if (isHovered && !isSelected) {
        intensity = Math.max(intensity, 1.35);
        scaleMult = Math.min(scaleMult * 1.2, 1.52);
      }

      // Core star sphere
      _starScale.setScalar(baseScale * scaleMult * (0.7 + 0.3 * ttlFade));
      _starMatrix.compose(_starPos, _starQuat, _starScale);
      coreMesh.setMatrixAt(idx, _starMatrix);

      writeProtocolHdrColor(star.primaryProtocol, intensity, _starColor);
      if (isFavorite && protocolEnabled) {
        _starColor.lerp(_goldCoreColor, 0.42);
      }
      coreMesh.setColorAt(idx, _starColor);

      // Delicate translucent outer halo sphere (kept sub-bloom so close-ups stay crisp)
      _starScale.multiplyScalar(isFavorite ? 1.55 : 1.45);
      _starMatrix.compose(_starPos, _starQuat, _starScale);
      haloMesh.setMatrixAt(idx, _starMatrix);

      if (isFavorite && protocolEnabled) {
        _starColor.copy(_goldHaloColor).multiplyScalar(0.28 * ttlFade * twinkle);
      } else {
        writeProtocolHdrColor(star.primaryProtocol, intensity * 0.32, _starColor);
      }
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

  const hoveredVisible =
    hoveredStar !== null &&
    hoveredStar.ip !== selectedRemoteInfo?.ip &&
    !blockedIps[hoveredStar.ip] &&
    !sceneBuffer.blackHoles.has(hoveredStar.ip);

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
          if (!ip || sceneBuffer.blackHoles.has(ip)) return;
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
          opacity={0.16}
          blending={THREE.AdditiveBlending}
          depthWrite={false}
          toneMapped={false}
        />
      </instancedMesh>

      {/* Compact gold-star floating labels for active favorited remote stars (up to 8) */}
      {favoritedStarLabels.map((fav) => (
        <Html
          key={fav.ip}
          position={[fav.x, fav.y + 1.55, fav.z]}
          center
          zIndexRange={[4, 0]}
          style={{ pointerEvents: 'none' }}
        >
          <div className="px-1.5 py-0.5 rounded font-mono text-[10px] whitespace-nowrap bg-amber-950/80 text-amber-100 border border-amber-400/65 shadow-[0_0_10px_rgba(251,191,36,0.35)]">
            <span className="mr-1 text-amber-400">★</span>
            <span>{fav.label}</span>
          </div>
        </Html>
      ))}

      {/* Selected remote star reticle + label */}
      {selectedRemoteInfo && (
        <group position={[selectedRemoteInfo.x, selectedRemoteInfo.y, selectedRemoteInfo.z]}>
          <mesh rotation={[Math.PI / 2, 0, 0]} raycast={() => null}>
            <ringGeometry args={[1.4, 1.62, 48]} />
            <meshBasicMaterial
              color={
                selectedRemoteInfo.isFavorite
                  ? '#fbbf24'
                  : PROTOCOL_HEX[selectedRemoteInfo.protocol]
              }
              transparent
              opacity={0.9}
              side={THREE.DoubleSide}
              depthWrite={false}
              toneMapped={false}
            />
          </mesh>
          <Html position={[0, 1.9, 0]} center zIndexRange={[5, 0]} style={{ pointerEvents: 'none' }}>
            <div className="px-2 py-0.5 rounded font-mono text-[10px] whitespace-nowrap bg-cyan-950/90 text-cyan-100 border border-cyan-400/75 shadow-[0_0_12px_rgba(0,240,255,0.4)]">
              {selectedRemoteInfo.isFavorite && (
                <span className="mr-1 text-amber-400">★</span>
              )}
              {selectedRemoteInfo.label}
            </div>
          </Html>
        </group>
      )}

      {/* Hover tooltip for remote star */}
      {hoveredVisible && hoveredStar && (
        <Html
          position={[hoveredStar.x, hoveredStar.y + 1.8, hoveredStar.z]}
          center
          zIndexRange={[5, 0]}
          style={{ pointerEvents: 'none' }}
        >
          <div className="px-2 py-1 rounded font-mono text-[10px] whitespace-nowrap bg-slate-950/90 text-slate-100 border border-cyan-500/40 shadow-lg">
            <div className="font-semibold text-cyan-200">
              {favoriteRemoteSet.has(hoveredStar.ip) && (
                <span className="mr-1 text-amber-400">★</span>
              )}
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
