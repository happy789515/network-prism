import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { useFrame } from '@react-three/fiber';
import { Html } from '@react-three/drei';
import * as THREE from 'three';
import { LOCAL_HOST_ID } from '../types/network';
import { sceneBuffer, starKey } from '../store/ringBuffer';
import { usePrismStore } from '../store/usePrismStore';
import { hasRecentLink, PROTOCOL_HEX, writeProtocolHdrColor } from './prismPalette';
import {
  clearHoverTargetByKind,
  getHoverTargetSnapshot,
  hoverLiveState,
  setHoverTarget,
  subscribeHoverTarget,
  updateHoverLiveTransform,
} from './hoverTargetState';

const MAX_REMOTE_STARS = 1536;
const MAX_FAVORITE_STAR_LABELS = 8;

// Pre-allocated scratch objects for Zero-GC useFrame
const _starPos = new THREE.Vector3();
const _starScale = new THREE.Vector3();
const _starQuat = new THREE.Quaternion();
const _starMatrix = new THREE.Matrix4();
const _starColor = new THREE.Color();
const _goldCoreColor = new THREE.Color(2.45, 1.85, 0.48);
const _goldHaloColor = new THREE.Color(1.85, 1.38, 0.34);
const _topoParentColor = new THREE.Color('#818cf8');
const _topoSiblingColor = new THREE.Color('#fbbf24');
const _topoChildColor = new THREE.Color('#34d399');

const _topoStarKeyCache = new Map<string, string>();

function getTopoStarKey(starKeyStr: string): string {
  let cached = _topoStarKeyCache.get(starKeyStr);
  if (cached === undefined) {
    cached = `star:${starKeyStr}`;
    if (_topoStarKeyCache.size > 4096) {
      _topoStarKeyCache.clear();
    }
    _topoStarKeyCache.set(starKeyStr, cached);
  }
  return cached;
}

function getHoveredRemoteKeySnapshot(): string | null {
  const cur = getHoverTargetSnapshot();
  return cur?.kind === 'remote' ? cur.bufferKey : null;
}

function formatRate(bytesPerSec: number): string {
  if (bytesPerSec >= 1_048_576) return `${(bytesPerSec / 1_048_576).toFixed(1)} MB/s`;
  if (bytesPerSec >= 1024) return `${(bytesPerSec / 1024).toFixed(0)} KB/s`;
  return `${Math.round(bytesPerSec)} B/s`;
}

/**
 * Multi-galaxy outer remote host stars (`MAX_REMOTE_STARS = 1536`) rendered via InstancedMesh
 * with inter-galactic peer deduplication, protocol-tinted HDR glow, favorite gold accents,
 * black-hole masking, TTL fade-out, and composite-key picking.
 */
export function OuterGalaxyStars(): JSX.Element {
  const coreMeshRef = useRef<THREE.InstancedMesh>(null);
  const haloMeshRef = useRef<THREE.InstancedMesh>(null);
  const hitMeshRef = useRef<THREE.InstancedMesh>(null);
  const instanceKeysRef = useRef<string[]>(new Array<string>(MAX_REMOTE_STARS).fill(''));
  const favoriteRemotesSetRef = useRef<Set<string>>(new Set());
  const hoverAnimRef = useRef<{
    curKey: string | null;
    curBoost: number;
    prevKey: string | null;
    prevBoost: number;
  }>({
    curKey: null,
    curBoost: 0,
    prevKey: null,
    prevBoost: 0,
  });

  const hoveredRemoteKey = useSyncExternalStore(
    subscribeHoverTarget,
    getHoveredRemoteKeySnapshot,
    getHoveredRemoteKeySnapshot,
  );

  const selectedNode = usePrismStore((s) => s.selectedNode);
  const activeHostId = usePrismStore((s) => s.activeHostId);
  const viewMode = usePrismStore((s) => s.viewMode);
  const remoteStarsList = usePrismStore((s) => s.remoteStars);
  const favoriteRemotes = usePrismStore((s) => s.favoriteRemotes);
  const blockedIps = usePrismStore((s) => s.blockedIps);
  const cinematicHidden = usePrismStore((s) => s.cinematicHidden);

  const favoriteRemoteSet = useMemo(() => {
    const next = new Set(favoriteRemotes);
    favoriteRemotesSetRef.current = next;
    return next;
  }, [favoriteRemotes]);

  const coreGeometry = useMemo(() => new THREE.SphereGeometry(0.42, 16, 16), []);
  const haloGeometry = useMemo(() => new THREE.SphereGeometry(0.72, 24, 24), []);
  const hitGeometry = useMemo(() => new THREE.SphereGeometry(1, 12, 12), []);
  const hitMaterial = useMemo(
    () =>
      new THREE.MeshBasicMaterial({
        transparent: true,
        opacity: 0,
        depthWrite: false,
        colorWrite: false,
      }),
    [],
  );

  useEffect(() => {
    const bound = new THREE.Sphere(new THREE.Vector3(0, 0, 0), 1200);
    if (coreMeshRef.current) {
      coreMeshRef.current.boundingSphere = bound;
      coreMeshRef.current.count = 0;
    }
    if (haloMeshRef.current) {
      haloMeshRef.current.boundingSphere = bound;
      haloMeshRef.current.count = 0;
    }
    if (hitMeshRef.current) {
      hitMeshRef.current.boundingSphere = bound;
      hitMeshRef.current.count = 0;
    }

    return () => {
      clearHoverTargetByKind('remote');
      coreGeometry.dispose();
      haloGeometry.dispose();
      hitGeometry.dispose();
      hitMaterial.dispose();
    };
  }, [coreGeometry, haloGeometry, hitGeometry, hitMaterial]);

  const selectedRemoteInfo = useMemo(() => {
    if (selectedNode?.kind !== 'remote') return null;
    const hostId = selectedNode.hostId ?? activeHostId;
    const key = starKey(hostId, selectedNode.id);
    // BlackHoleField owns the selected reticle & label when this IP is a black hole
    if (
      sceneBuffer.blackHoles.has(key) ||
      (hostId === activeHostId && blockedIps[selectedNode.id])
    ) {
      return null;
    }
    const runtime = sceneBuffer.remoteStars.get(key);
    if (runtime) {
      const resolvedHost = sceneBuffer.hostnames.get(runtime.ip) ?? runtime.hostname;
      return {
        key,
        hostId: runtime.hostId,
        ip: runtime.ip,
        label: resolvedHost ?? runtime.ip,
        isFavorite: favoriteRemoteSet.has(runtime.ip),
        x: runtime.x,
        y: runtime.y,
        z: runtime.z,
        protocol: runtime.primaryProtocol,
      };
    }
    if (hostId === activeHostId) {
      const dto = remoteStarsList.find((s) => s.ip === selectedNode.id);
      if (dto) {
        return {
          key,
          hostId,
          ip: dto.ip,
          label: dto.hostname ?? dto.ip,
          isFavorite: favoriteRemoteSet.has(dto.ip),
          x: 0,
          y: 0,
          z: 0,
          protocol: dto.primaryProtocol,
        };
      }
    }
    return null;
  }, [selectedNode, activeHostId, remoteStarsList, blockedIps, favoriteRemoteSet]);

  // Compact floating gold-star labels for active favorited remote stars in active galaxy (capped at 8)
  const favoritedStarLabels = useMemo(() => {
    if (viewMode !== 'galaxy') return [];
    const labels: { key: string; ip: string; label: string; x: number; y: number; z: number }[] =
      [];
    for (let i = 0; i < favoriteRemotes.length; i += 1) {
      if (labels.length >= MAX_FAVORITE_STAR_LABELS) break;
      const ip = favoriteRemotes[i];
      const key = starKey(activeHostId, ip);
      if (selectedRemoteInfo?.key === key) continue;
      if (blockedIps[ip] || sceneBuffer.blackHoles.has(key)) continue;
      const runtime = sceneBuffer.remoteStars.get(key);
      if (!runtime) continue;
      const peerHostId = sceneBuffer.hostIpToHostId.get(ip);
      if (
        peerHostId &&
        peerHostId !== activeHostId &&
        !sceneBuffer.hostOwnIps.get(activeHostId)?.has(ip)
      ) {
        continue;
      }
      const resolvedHost = sceneBuffer.hostnames.get(ip) ?? runtime.hostname;
      labels.push({
        key,
        ip,
        label: resolvedHost ?? ip,
        x: runtime.x,
        y: runtime.y,
        z: runtime.z,
      });
    }
    return labels;
  }, [favoriteRemotes, activeHostId, viewMode, remoteStarsList, selectedRemoteInfo, blockedIps]);

  const handleHoverInstance = (instanceId: number | undefined) => {
    if (instanceId === undefined) return;
    const key = instanceKeysRef.current[instanceId];
    if (!key || sceneBuffer.blackHoles.has(key)) return;
    const hoverId = `remote:${key}`;
    if (hoverLiveState.current?.id === hoverId) return;
    const star = sceneBuffer.remoteStars.get(key);
    if (!star) return;

    const resolvedHostname = sceneBuffer.hostnames.get(star.ip) ?? star.hostname;
    const isFav = favoriteRemotesSetRef.current.has(star.ip);
    const sublabel = `${resolvedHostname ? `${star.ip} · ` : ''}${star.primaryProtocol} · ${formatRate(star.bytesPerSec)}`;

    setHoverTarget({
      id: hoverId,
      kind: 'remote',
      bufferKey: key,
      hostId: star.hostId,
      label: resolvedHostname ?? star.ip,
      sublabel,
      badge: 'REMOTE STAR',
      accentHex: isFav ? '#fbbf24' : PROTOCOL_HEX[star.primaryProtocol],
      isFavorite: isFav,
      x: star.x,
      y: star.y,
      z: star.z,
      visualRadius: 0.9,
    });
  };

  useFrame((_, delta) => {
    const coreMesh = coreMeshRef.current;
    const haloMesh = haloMeshRef.current;
    const hitMesh = hitMeshRef.current;
    if (!coreMesh || !haloMesh || !hitMesh) return;

    const dt = Math.min(delta, 0.05);
    const cosmosSec = sceneBuffer.cosmosTimeSec;
    const wallNowMs = Date.now();
    const nowMs =
      sceneBuffer.latestSummary.timestampMs > 0
        ? sceneBuffer.latestSummary.timestampMs
        : wallNowMs;
    const storeState = usePrismStore.getState();
    const sel = storeState.selectedNode;
    const protocolFilter = storeState.protocolFilter;
    const isUniverseView = storeState.viewMode === 'universe';
    const fallbackHostId = storeState.activeHostId || LOCAL_HOST_ID;
    const selectedPid = sel?.kind === 'process' ? Number(sel.id) : null;
    const selectedProcessHostId =
      sel?.kind === 'process' ? (sel.hostId ?? fallbackHostId) : null;
    const selectedRemoteKey =
      sel?.kind === 'remote' ? starKey(sel.hostId ?? fallbackHostId, sel.id) : null;
    const favSet = favoriteRemotesSetRef.current;
    const blackHoles = sceneBuffer.blackHoles;
    const hostIpToHostId = sceneBuffer.hostIpToHostId;
    const topoHighlight = sceneBuffer.topologyHighlight;
    const topoActive = topoHighlight.active;

    // Smoothly damp hover boost on current & previous hovered remote star (Zero-GC)
    const activeHoverKey =
      hoverLiveState.current?.kind === 'remote' ? hoverLiveState.current.bufferKey : null;
    const hoverAnim = hoverAnimRef.current;
    if (activeHoverKey !== hoverAnim.curKey) {
      const oldCurKey = hoverAnim.curKey;
      const oldCurBoost = hoverAnim.curBoost;
      const nextBoost =
        activeHoverKey !== null && activeHoverKey === hoverAnim.prevKey
          ? hoverAnim.prevBoost
          : 0;
      if (oldCurKey !== null) {
        hoverAnim.prevKey = oldCurKey;
        hoverAnim.prevBoost = oldCurBoost;
      }
      hoverAnim.curKey = activeHoverKey;
      hoverAnim.curBoost = nextBoost;
    }
    hoverAnim.curBoost = THREE.MathUtils.lerp(
      hoverAnim.curBoost,
      hoverAnim.curKey !== null ? 1 : 0,
      1 - Math.exp(-dt * 14),
    );
    if (hoverAnim.prevKey !== null) {
      hoverAnim.prevBoost = THREE.MathUtils.lerp(hoverAnim.prevBoost, 0, 1 - Math.exp(-dt * 10));
      if (hoverAnim.prevBoost < 0.005) {
        hoverAnim.prevKey = null;
        hoverAnim.prevBoost = 0;
      }
    }

    let idx = 0;
    for (const star of sceneBuffer.remoteStars.values()) {
      if (idx >= MAX_REMOTE_STARS) break;

      const key = starKey(star.hostId, star.ip);

      // Hide normal star whenever it has collapsed into a black hole
      if (blackHoles.has(key)) {
        continue;
      }

      // Hide duplicate rim star if this IP belongs to another registered peer galaxy
      const peerHostId = hostIpToHostId.get(star.ip);
      if (
        peerHostId &&
        peerHostId !== star.hostId &&
        !sceneBuffer.hostOwnIps.get(star.hostId)?.has(star.ip)
      ) {
        continue;
      }

      instanceKeysRef.current[idx] = key;
      _starPos.set(star.x, star.y, star.z);

      const hostSummaryTs = sceneBuffer.hostSummaries.get(star.hostId)?.timestampMs ?? 0;
      const hostNowMs = hostSummaryTs > 0 ? hostSummaryTs : wallNowMs;
      const ageMs = Math.max(0, hostNowMs - star.lastSeenMs);
      const ttlFade = ageMs > 12_000 ? Math.max(0.1, 1 - (ageMs - 12_000) / 13_000) : 1.0;

      const baseScale = 0.52 + Math.min(Math.log10(1 + star.bytesPerSec) * 0.21, 1.35);
      const twinkle = 0.94 + 0.06 * Math.sin(cosmosSec * 2.4 + idx * 0.73);
      const protocolEnabled = protocolFilter[star.primaryProtocol];

      const isSelected = selectedRemoteKey === key;
      const isHovered = activeHoverKey === key;
      const hoverBoost =
        key === hoverAnim.curKey
          ? hoverAnim.curBoost
          : key === hoverAnim.prevKey
            ? hoverAnim.prevBoost
            : 0;
      const isFavorite = favSet.has(star.ip);
      const isConnectedToSelectedProcess =
        selectedPid !== null &&
        selectedProcessHostId === star.hostId &&
        hasRecentLink(selectedPid, star.ip, nowMs, star.hostId);

      let topoRelation: 0 | 1 | 2 | 3 | 4 = 0; // 0=none, 1=selected, 2=parent, 3=sibling, 4=child
      if (topoActive) {
        const topoKey = getTopoStarKey(key);
        if (topoHighlight.selectedKey === topoKey) {
          topoRelation = 1;
        } else if (topoHighlight.parentKeys.has(topoKey)) {
          topoRelation = 2;
        } else if (topoHighlight.siblingKeys.has(topoKey)) {
          topoRelation = 3;
        } else if (topoHighlight.childKeys.has(topoKey)) {
          topoRelation = 4;
        }
      }

      let intensity = 0.85 * ttlFade * twinkle;
      let scaleMult = 1.0;

      if (!protocolEnabled) {
        intensity *= 0.12;
        scaleMult = 0.65;
      } else if (topoActive) {
        if (topoRelation === 1) {
          intensity = 1.6 * ttlFade;
          scaleMult = 1.55;
        } else if (topoRelation !== 0) {
          intensity = 1.35 * ttlFade;
          scaleMult = 1.28;
        } else {
          intensity *= 0.12;
          scaleMult = 0.72;
        }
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

      if (isFavorite && protocolEnabled && (!topoActive || topoRelation !== 0)) {
        intensity = Math.max(intensity * 1.18, 1.18 * ttlFade * twinkle);
        scaleMult = Math.min(Math.max(scaleMult, 1.18), 1.52);
      }

      if (hoverBoost > 0.01) {
        intensity = Math.max(intensity, 1.1 + hoverBoost * 0.55);
        scaleMult = Math.min(
          scaleMult * (1 + hoverBoost * (isSelected ? 0.1 : 0.28)),
          1.72,
        );
      }

      // Core star sphere
      const coreFinalScale = baseScale * scaleMult * (0.7 + 0.3 * ttlFade);
      _starScale.setScalar(coreFinalScale);
      _starMatrix.compose(_starPos, _starQuat, _starScale);
      coreMesh.setMatrixAt(idx, _starMatrix);

      // Generously expanded invisible hit sphere (~2.8x visual radius, min floor 2.8; larger in Universe view)
      const visualCoreRadius = 0.42 * coreFinalScale;
      const hitRadius = isUniverseView
        ? Math.min(7.5, Math.max(visualCoreRadius * 3.2, 4.4))
        : Math.min(5.2, Math.max(visualCoreRadius * 2.8, 2.8));
      _starScale.setScalar(hitRadius);
      _starMatrix.compose(_starPos, _starQuat, _starScale);
      hitMesh.setMatrixAt(idx, _starMatrix);

      if (isHovered) {
        updateHoverLiveTransform(
          `remote:${key}`,
          star.x,
          star.y,
          star.z,
          Math.max(visualCoreRadius, 0.72 * coreFinalScale * 1.2),
        );
      }

      if (topoRelation === 2 && protocolEnabled) {
        _starColor.copy(_topoParentColor).multiplyScalar(intensity * 1.32);
      } else if (topoRelation === 3 && protocolEnabled) {
        _starColor.copy(_topoSiblingColor).multiplyScalar(intensity * 1.32);
      } else if (topoRelation === 4 && protocolEnabled) {
        _starColor.copy(_topoChildColor).multiplyScalar(intensity * 1.32);
      } else {
        writeProtocolHdrColor(star.primaryProtocol, intensity, _starColor);
        if (isFavorite && protocolEnabled && (!topoActive || topoRelation !== 0)) {
          _starColor.lerp(_goldCoreColor, 0.42);
        }
      }
      coreMesh.setColorAt(idx, _starColor);

      // Delicate translucent outer halo sphere (kept sub-bloom so close-ups stay crisp)
      _starScale.setScalar(coreFinalScale * (isFavorite ? 1.55 : 1.45) * (1 + hoverBoost * 0.14));
      _starMatrix.compose(_starPos, _starQuat, _starScale);
      haloMesh.setMatrixAt(idx, _starMatrix);

      if (topoRelation === 2 && protocolEnabled) {
        _starColor.copy(_topoParentColor).multiplyScalar(intensity * (0.42 + hoverBoost * 0.2));
      } else if (topoRelation === 3 && protocolEnabled) {
        _starColor.copy(_topoSiblingColor).multiplyScalar(intensity * (0.42 + hoverBoost * 0.2));
      } else if (topoRelation === 4 && protocolEnabled) {
        _starColor.copy(_topoChildColor).multiplyScalar(intensity * (0.42 + hoverBoost * 0.2));
      } else if (isFavorite && protocolEnabled && (!topoActive || topoRelation !== 0)) {
        _starColor.copy(_goldHaloColor).multiplyScalar((0.28 + hoverBoost * 0.22) * ttlFade * twinkle);
      } else {
        writeProtocolHdrColor(star.primaryProtocol, intensity * (0.32 + hoverBoost * 0.2), _starColor);
      }
      haloMesh.setColorAt(idx, _starColor);

      idx++;
    }

    coreMesh.count = idx;
    haloMesh.count = idx;
    hitMesh.count = idx;

    coreMesh.instanceMatrix.needsUpdate = true;
    haloMesh.instanceMatrix.needsUpdate = true;
    hitMesh.instanceMatrix.needsUpdate = true;
    if (coreMesh.instanceColor) coreMesh.instanceColor.needsUpdate = true;
    if (haloMesh.instanceColor) haloMesh.instanceColor.needsUpdate = true;
  });

  return (
    <group name="outer-galaxy-stars">
      {/* Star cores (visual only; raycast handled by expanded hitMesh) */}
      <instancedMesh
        ref={coreMeshRef}
        args={[coreGeometry, undefined, MAX_REMOTE_STARS]}
        frustumCulled={false}
        raycast={() => null}
      >
        <meshBasicMaterial color="#ffffff" toneMapped={false} />
      </instancedMesh>

      {/* Generously expanded invisible hit spheres for effortless picking & hovering */}
      <instancedMesh
        ref={hitMeshRef}
        args={[hitGeometry, hitMaterial, MAX_REMOTE_STARS]}
        frustumCulled={false}
        onClick={(e) => {
          e.stopPropagation();
          if (e.delta > 8 || e.instanceId === undefined) return;
          const key = instanceKeysRef.current[e.instanceId];
          const star = key ? sceneBuffer.remoteStars.get(key) : undefined;
          if (star) {
            usePrismStore.getState().selectNode({
              kind: 'remote',
              id: star.ip,
              hostId: star.hostId,
            });
          }
        }}
        onPointerOver={(e) => {
          e.stopPropagation();
          handleHoverInstance(e.instanceId);
        }}
        onPointerMove={(e) => {
          e.stopPropagation();
          handleHoverInstance(e.instanceId);
        }}
        onPointerOut={() => {
          clearHoverTargetByKind('remote');
        }}
      />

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

      {/* Compact gold-star floating labels for active favorited remote stars (suppresses duplicate when hovered) */}
      {!cinematicHidden &&
        favoritedStarLabels.map((fav) =>
          hoveredRemoteKey === fav.key ? null : (
            <Html
              key={fav.key}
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
          ),
        )}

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
          {!cinematicHidden && hoveredRemoteKey !== selectedRemoteInfo.key && (
            <Html position={[0, 1.9, 0]} center zIndexRange={[5, 0]} style={{ pointerEvents: 'none' }}>
              <div className="px-2 py-0.5 rounded font-mono text-[10px] whitespace-nowrap bg-cyan-950/90 text-cyan-100 border border-cyan-400/75 shadow-[0_0_12px_rgba(0,240,255,0.4)]">
                {selectedRemoteInfo.isFavorite && (
                  <span className="mr-1 text-amber-400">★</span>
                )}
                {selectedRemoteInfo.label}
              </div>
            </Html>
          )}
        </group>
      )}
    </group>
  );
}
