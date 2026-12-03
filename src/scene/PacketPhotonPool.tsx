import { useEffect, useMemo, useRef } from 'react';
import { useFrame } from '@react-three/fiber';
import * as THREE from 'three';
import { LOCAL_HOST_ID } from '../types/network';
import {
  recordBlackHoleAbsorption,
  satKey,
  sceneBuffer,
  starKey,
} from '../store/ringBuffer';
import { usePrismStore } from '../store/usePrismStore';
import {
  computeSatellitePosition,
  PROTOCOL_HDR_COLORS,
  recordLinkActivity,
} from './prismPalette';

export const MAX_PHOTONS = 6144;

const TRAIL_SEGMENTS = 14;
const MAX_SPAWNS_PER_FRAME = 112;

const PHOTON_VERTEX_SHADER = /* glsl */ `
  attribute float aPart;
  attribute vec3 aStartPos;
  attribute vec3 aCtrlPos;
  attribute vec3 aEndPos;
  attribute vec2 aTiming;
  attribute vec3 aColor;
  attribute float aScale;
  attribute vec2 aExtra;

  uniform float uTime;

  varying vec3 vColor;
  varying float vPart;
  varying float vTrailU;
  varying float vSide;
  varying float vLifeFade;
  varying float vSeed;
  varying vec2 vQuadUv;

  vec3 evalBezier(vec3 p0, vec3 p1, vec3 p2, float s) {
    float oms = 1.0 - s;
    return (oms * oms) * p0 + (2.0 * oms * s) * p1 + (s * s) * p2;
  }

  vec3 evalBezierTangent(vec3 p0, vec3 p1, vec3 p2, float s) {
    float oms = 1.0 - s;
    vec3 d = 2.0 * oms * (p1 - p0) + 2.0 * s * (p2 - p1);
    float len = length(d);
    return len > 0.0001 ? d / len : vec3(0.0, 0.0, 1.0);
  }

  void main() {
    float duration = max(aTiming.y, 0.001);
    float t = (uTime - aTiming.x) / duration;

    if (aScale <= 0.0 || t <= 0.0 || t >= 1.0) {
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      vColor = vec3(0.0);
      vPart = aPart;
      vTrailU = 0.0;
      vSide = 0.0;
      vLifeFade = 0.0;
      vSeed = 0.0;
      vQuadUv = vec2(0.0);
      return;
    }

    float launchFade = smoothstep(0.0, 0.06, t);
    float arrivalFade = 1.0 - smoothstep(0.86, 1.0, t);
    float lifeFade = launchFade * arrivalFade;

    vColor = aColor;
    vPart = aPart;
    vLifeFade = lifeFade;
    vSeed = aExtra.y;

    if (aPart < 0.5) {
      // Part A: Curved 3D Quadratic Bezier meteor trail ribbon
      float u = position.x;
      float side = position.y;
      float trailSpan = clamp(aExtra.x, 0.05, 0.5);

      float launchSpanRatio = clamp(t / max(trailSpan, 0.001), 0.0, 1.0);
      float arrivalSpanRatio = 1.0 - smoothstep(0.84, 1.0, t);
      float effectiveTrailSpan = trailSpan * launchSpanRatio * arrivalSpanRatio;
      float tSample = clamp(t - u * effectiveTrailSpan, 0.0, 1.0);

      vec3 posSample = evalBezier(aStartPos, aCtrlPos, aEndPos, tSample);
      vec3 tangent = evalBezierTangent(aStartPos, aCtrlPos, aEndPos, tSample);

      vec3 toCam = cameraPosition - posSample;
      float toCamLen = length(toCam);
      vec3 viewDir = toCamLen > 0.0001 ? toCam / toCamLen : vec3(0.0, 0.0, 1.0);

      vec3 sideCross = cross(tangent, viewDir);
      float sideLen = length(sideCross);
      vec3 sideDir = sideLen > 0.0001
        ? sideCross / sideLen
        : normalize(cross(tangent, abs(tangent.y) < 0.9 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0)));

      float taper = pow(max(1.0 - u, 0.0001), 1.65) * (1.0 - u * 0.12);
      float halfWidth = (0.24 + 0.14 * aExtra.y) * aScale * taper * (0.35 + 0.65 * launchSpanRatio);
      vec3 worldPos = posSample + sideDir * (side * halfWidth);

      vTrailU = u;
      vSide = side;
      vQuadUv = vec2(0.0);
      gl_Position = projectionMatrix * viewMatrix * vec4(worldPos, 1.0);
    } else {
      // Part B: Camera-aligned starburst head quad extracted from viewMatrix rows [0] and [1]
      vec3 headPos = evalBezier(aStartPos, aCtrlPos, aEndPos, t);
      vec3 camRight = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
      vec3 camUp = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);

      float quadRadius = (0.88 + 0.50 * aExtra.y) * aScale;
      vec3 worldPos = headPos
                    + camRight * (position.x * quadRadius)
                    + camUp * (position.y * quadRadius);

      vTrailU = 0.0;
      vSide = 0.0;
      vQuadUv = position.xy;
      gl_Position = projectionMatrix * viewMatrix * vec4(worldPos, 1.0);
    }
  }
`;

const PHOTON_FRAGMENT_SHADER = /* glsl */ `
  uniform float uTime;

  varying vec3 vColor;
  varying float vPart;
  varying float vTrailU;
  varying float vSide;
  varying float vLifeFade;
  varying float vSeed;
  varying vec2 vQuadUv;

  void main() {
    if (vLifeFade <= 0.002) discard;

    float intensityGain = clamp(max(vColor.r, max(vColor.g, vColor.b)) * 0.45, 0.12, 1.35);

    if (vPart < 0.5) {
      // Part A: Curved Bezier meteor trail ribbon
      float absSide = clamp(abs(vSide), 0.0, 1.0);
      float sideBase = max(1.0 - absSide, 0.0001);
      float coreMask = pow(sideBase, 2.6);
      float auraMask = pow(sideBase, 1.15) * smoothstep(1.0, 0.85, absSide);

      float trailBase = max(1.0 - vTrailU, 0.0001);
      float tailFade = pow(trailBase, 1.85) * smoothstep(1.0, 0.93, vTrailU);

      float shimmerWave = 0.5 + 0.5 * sin(vTrailU * 26.0 - uTime * 18.0 + vSeed * 40.0);
      float shimmer = 0.84 + 0.28 * shimmerWave * smoothstep(0.04, 0.42, vTrailU);

      vec3 whiteCoreTint = mix(vColor, vec3(2.8, 2.8, 3.0) * intensityGain, 0.72 * (1.0 - 0.45 * vTrailU));
      vec3 hdr = (vColor * 1.05 + whiteCoreTint * coreMask * 1.15) * shimmer;

      float alpha = clamp(auraMask * tailFade * vLifeFade, 0.0, 1.0);
      if (alpha <= 0.001) discard;
      gl_FragColor = vec4(hdr, alpha);
    } else {
      // Part B: Brilliant shooting-star starburst head quad
      float dist = length(vQuadUv);
      if (dist >= 1.0) discard;

      float core = exp(-dist * dist * 24.0);
      float innerGlow = exp(-dist * dist * 8.5);
      float edgeMask = smoothstep(1.0, 0.18, dist);
      float halo = pow(max(1.0 - dist, 0.0001), 2.4) * edgeMask;

      float ax = abs(vQuadUv.x);
      float ay = abs(vQuadUv.y);
      float spikeH = exp(-ay * 22.0) * exp(-ax * 3.8);
      float spikeV = exp(-ax * 22.0) * exp(-ay * 3.8);
      float spikes = (spikeH + spikeV) * smoothstep(1.0, 0.22, dist);

      float coreIntensity = (3.8 * core + 1.35 * innerGlow) * intensityGain;
      vec3 whiteCore = vec3(1.0, 0.99, 0.97) * coreIntensity + vColor * (0.45 * core);
      vec3 radialHalo = vColor * (1.25 * halo);
      vec3 spikeColor = mix(vColor, vec3(2.5) * intensityGain, 0.65) * (1.45 * spikes);

      vec3 hdr = whiteCore + radialHalo + spikeColor;
      float alpha = clamp((core + halo * 0.72 + spikes * 0.85) * vLifeFade, 0.0, 1.0);
      if (alpha <= 0.001) discard;
      gl_FragColor = vec4(hdr, alpha);
    }
  }
`;

// Pre-allocated scratch vectors/colors for Zero-GC useFrame draining
const _satPos = new THREE.Vector3();
const _starPos = new THREE.Vector3();
const _p0 = new THREE.Vector3();
const _p2 = new THREE.Vector3();
const _mid = new THREE.Vector3();
const _dir = new THREE.Vector3();
const _perp = new THREE.Vector3();
const _ctrl = new THREE.Vector3();
const _upAxis = new THREE.Vector3(0, 1, 0);
const _fallbackAxis = new THREE.Vector3(1, 0, 0);
const _color = new THREE.Color();
const _bhAbsorbColor = new THREE.Color(2.8, 1.05, 0.25);

/**
 * Builds a single combined indexed base geometry containing:
 * - Part A (`aPart = 0.0`): 14-segment curved trail ribbon (`u ∈ [0, 1]`, `side ∈ {-1, +1}`)
 * - Part B (`aPart = 1.0`): camera-aligned starburst head quad (`[-1, 1] x [-1, 1]`)
 */
function createShootingStarBaseGeometry(): THREE.BufferGeometry {
  const ringCount = TRAIL_SEGMENTS + 1;
  const ribbonVertCount = ringCount * 2;
  const totalVertCount = ribbonVertCount + 4;

  const positions = new Float32Array(totalVertCount * 3);
  const parts = new Float32Array(totalVertCount);

  // Part A: 14 longitudinal segments along u ∈ [0, 1]
  for (let i = 0; i < ringCount; i++) {
    const u = i / TRAIL_SEGMENTS;
    const vLeft = i * 2;
    const vRight = vLeft + 1;

    positions[vLeft * 3] = u;
    positions[vLeft * 3 + 1] = -1.0;
    positions[vLeft * 3 + 2] = 0.0;
    parts[vLeft] = 0.0;

    positions[vRight * 3] = u;
    positions[vRight * 3 + 1] = 1.0;
    positions[vRight * 3 + 2] = 0.0;
    parts[vRight] = 0.0;
  }

  // Part B: 4-vertex billboard quad
  const quadBase = ribbonVertCount;
  const quadCoords: readonly [number, number][] = [
    [-1.0, -1.0],
    [1.0, -1.0],
    [1.0, 1.0],
    [-1.0, 1.0],
  ];
  for (let q = 0; q < 4; q++) {
    const vIdx = quadBase + q;
    positions[vIdx * 3] = quadCoords[q][0];
    positions[vIdx * 3 + 1] = quadCoords[q][1];
    positions[vIdx * 3 + 2] = 0.0;
    parts[vIdx] = 1.0;
  }

  // Indices: 14 * 2 triangles for Part A + 2 triangles for Part B
  const indices = new Uint16Array(TRAIL_SEGMENTS * 6 + 6);
  let ptr = 0;
  for (let i = 0; i < TRAIL_SEGMENTS; i++) {
    const v0 = i * 2;
    const v1 = v0 + 1;
    const v2 = v0 + 2;
    const v3 = v0 + 3;

    indices[ptr++] = v0;
    indices[ptr++] = v1;
    indices[ptr++] = v2;

    indices[ptr++] = v1;
    indices[ptr++] = v3;
    indices[ptr++] = v2;
  }

  indices[ptr++] = quadBase;
  indices[ptr++] = quadBase + 1;
  indices[ptr++] = quadBase + 2;

  indices[ptr++] = quadBase;
  indices[ptr++] = quadBase + 2;
  indices[ptr++] = quadBase + 3;

  const base = new THREE.BufferGeometry();
  base.setIndex(new THREE.BufferAttribute(indices, 1));
  base.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  base.setAttribute('aPart', new THREE.BufferAttribute(parts, 1));
  return base;
}

/**
 * Fixed-capacity GPU-driven multi-galaxy shooting-star photon pool (`MAX_PHOTONS = 6144`, 1 draw call)
 * with inter-galactic high-arc routing and lightweight 60fps LOD under burst load.
 */
export function PacketPhotonPool(): JSX.Element {
  const lastResetSeqRef = useRef(sceneBuffer.photonPoolResetSeq);
  const cursorRef = useRef(0);

  const pool = useMemo(() => {
    const base = createShootingStarBaseGeometry();
    const geometry = new THREE.InstancedBufferGeometry();
    geometry.index = base.index;
    geometry.attributes.position = base.attributes.position;
    geometry.attributes.aPart = base.attributes.aPart;
    geometry.instanceCount = MAX_PHOTONS;

    const startArr = new Float32Array(MAX_PHOTONS * 3);
    const ctrlArr = new Float32Array(MAX_PHOTONS * 3);
    const endArr = new Float32Array(MAX_PHOTONS * 3);
    const timingArr = new Float32Array(MAX_PHOTONS * 2);
    const colorArr = new Float32Array(MAX_PHOTONS * 3);
    const scaleArr = new Float32Array(MAX_PHOTONS);
    const extraArr = new Float32Array(MAX_PHOTONS * 2);

    const aStartPos = new THREE.InstancedBufferAttribute(startArr, 3);
    const aCtrlPos = new THREE.InstancedBufferAttribute(ctrlArr, 3);
    const aEndPos = new THREE.InstancedBufferAttribute(endArr, 3);
    const aTiming = new THREE.InstancedBufferAttribute(timingArr, 2);
    const aColor = new THREE.InstancedBufferAttribute(colorArr, 3);
    const aScale = new THREE.InstancedBufferAttribute(scaleArr, 1);
    const aExtra = new THREE.InstancedBufferAttribute(extraArr, 2);

    aStartPos.setUsage(THREE.DynamicDrawUsage);
    aCtrlPos.setUsage(THREE.DynamicDrawUsage);
    aEndPos.setUsage(THREE.DynamicDrawUsage);
    aTiming.setUsage(THREE.DynamicDrawUsage);
    aColor.setUsage(THREE.DynamicDrawUsage);
    aScale.setUsage(THREE.DynamicDrawUsage);
    aExtra.setUsage(THREE.DynamicDrawUsage);

    geometry.setAttribute('aStartPos', aStartPos);
    geometry.setAttribute('aCtrlPos', aCtrlPos);
    geometry.setAttribute('aEndPos', aEndPos);
    geometry.setAttribute('aTiming', aTiming);
    geometry.setAttribute('aColor', aColor);
    geometry.setAttribute('aScale', aScale);
    geometry.setAttribute('aExtra', aExtra);

    const material = new THREE.ShaderMaterial({
      vertexShader: PHOTON_VERTEX_SHADER,
      fragmentShader: PHOTON_FRAGMENT_SHADER,
      uniforms: {
        uTime: { value: 0 },
      },
      side: THREE.DoubleSide,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      toneMapped: false,
    });

    return {
      base,
      geometry,
      material,
      startArr,
      ctrlArr,
      endArr,
      timingArr,
      colorArr,
      scaleArr,
      extraArr,
      aStartPos,
      aCtrlPos,
      aEndPos,
      aTiming,
      aColor,
      aScale,
      aExtra,
    };
  }, []);

  useEffect(() => {
    return () => {
      pool.base.dispose();
      pool.geometry.dispose();
      pool.material.dispose();
    };
  }, [pool]);

  useFrame((state) => {
    const storeState = usePrismStore.getState();
    const pending = sceneBuffer.pendingPhotons;
    const simTime = sceneBuffer.cosmosTimeSec;
    pool.material.uniforms.uTime.value = simTime;

    const didReset = lastResetSeqRef.current !== sceneBuffer.photonPoolResetSeq;
    if (didReset) {
      lastResetSeqRef.current = sceneBuffer.photonPoolResetSeq;
      pool.scaleArr.fill(0);
      pool.aScale.needsUpdate = true;
      cursorRef.current = 0;
    }

    if (storeState.paused && !didReset) {
      pending.length = 0;
      return;
    }

    const pendingCount = pending.length;
    if (pendingCount === 0) return;

    const elapsedSec = state.clock.elapsedTime;
    const nowMs =
      sceneBuffer.latestSummary.timestampMs > 0
        ? sceneBuffer.latestSummary.timestampMs
        : Date.now();
    const protocolFilter = storeState.protocolFilter;
    const searchQuery = storeState.processSearch.trim().toLowerCase();
    const activeHostId = storeState.activeHostId || LOCAL_HOST_ID;
    const selectedNode = storeState.selectedNode;
    const selectedHostId =
      selectedNode && selectedNode.kind !== 'core'
        ? (selectedNode.hostId ?? activeHostId)
        : null;
    const selectedPid =
      selectedNode?.kind === 'process' ? Number(selectedNode.id) : null;
    const selectedRemoteIp =
      selectedNode?.kind === 'remote' ? selectedNode.id : null;

    const highQueueLod = pendingCount > 1500;
    const hostIpToHostId = sceneBuffer.hostIpToHostId;
    const galaxyOrigins = sceneBuffer.galaxyOrigins;

    // Gentle density damping under heavy burst traffic (e.g. supernova-stress)
    const excessPending = pendingCount > 60 ? pendingCount - 60 : 0;
    const densityBrightness =
      excessPending > 0 ? Math.max(0.45, 1.0 - excessPending / 260) : 1.0;
    const densityScale =
      excessPending > 0 ? Math.max(0.76, 1.0 - excessPending / 520) : 1.0;
    const maxSpawns = didReset ? 320 : MAX_SPAWNS_PER_FRAME;
    const keepRatio = pendingCount > maxSpawns ? maxSpawns / pendingCount : 1.0;

    let spawnBudget = 0.0;
    let spawnedCount = 0;

    for (let i = 0; i < pendingCount; i++) {
      const photon = pending[i];
      const hostId = photon.hostId ?? LOCAL_HOST_ID;

      const bKey = starKey(hostId, photon.remoteIp);
      const bh = sceneBuffer.blackHoles.get(bKey);
      const hasActiveBlackHole = bh !== undefined && bh.dissolvingAtSec === null;
      const isAbsorbed = Boolean(photon.absorbed) || hasActiveBlackHole;

      if (!isAbsorbed && !protocolFilter[photon.protocol]) continue;
      if (
        searchQuery.length > 0 &&
        !photon.processName.toLowerCase().includes(searchQuery) &&
        !String(photon.pid).includes(searchQuery)
      ) {
        continue;
      }

      const peerHostId = !isAbsorbed ? hostIpToHostId.get(photon.remoteIp) : undefined;
      const peerOrigin =
        peerHostId && peerHostId !== hostId ? galaxyOrigins.get(peerHostId) : undefined;
      const isInterGalactic = peerOrigin !== undefined;

      // Never render Network Prism / prism-agent control-plane packets as inter-galactic data photons
      if (isInterGalactic) {
        const procLower = photon.processName.toLowerCase();
        if (
          procLower === 'network-prism.exe' ||
          procLower === 'network-prism' ||
          procLower === 'prism-agent' ||
          procLower === 'prism-agent.exe'
        ) {
          continue;
        }
      }

      // Lightweight 60fps LOD for non-active galaxies under heavy queue pressure
      if (
        highQueueLod &&
        hostId !== activeHostId &&
        !isInterGalactic &&
        !isAbsorbed &&
        (i & 3) !== 0
      ) {
        continue;
      }

      const sat = sceneBuffer.satellites.get(satKey(hostId, photon.pid));
      if (!sat) continue;

      if (isAbsorbed) {
        if (bh) {
          _starPos.set(bh.x, bh.y, bh.z);
        } else {
          const fallbackStar = sceneBuffer.remoteStars.get(bKey);
          if (!fallbackStar) continue;
          _starPos.set(fallbackStar.x, fallbackStar.y, fallbackStar.z);
        }
      } else if (isInterGalactic) {
        _starPos.set(peerOrigin[0], peerOrigin[1], peerOrigin[2]);
      } else {
        const star = sceneBuffer.remoteStars.get(bKey);
        if (!star) continue;
        _starPos.set(star.x, star.y, star.z);
      }

      const ageOffset = photon.ageOffsetSec ?? 0;
      const satEvalTime = photon.spawnSimTimeSec ?? simTime;
      computeSatellitePosition(sat, satEvalTime, _satPos);

      const isOutbound = isAbsorbed ? true : photon.direction === 'outbound';
      if (isOutbound) {
        _p0.copy(_satPos);
        _p2.copy(_starPos);
      } else {
        _p0.copy(_starPos);
        _p2.copy(_satPos);
      }

      // Compute curved 3D Quadratic Bezier control point so inbound & outbound braid cleanly
      _dir.subVectors(_p2, _p0);
      const dist = _dir.length();
      if (dist < 0.01) continue;

      const slot = cursorRef.current;

      // Deterministic slot hashes (zero Math.random GC overhead)
      const hash1 = (((slot * 2654435761) >>> 0) & 0xffff) / 65535;
      const duration = isAbsorbed
        ? 0.72 + hash1 * 0.32
        : isInterGalactic
          ? 1.5 + hash1 * 0.6
          : photon.protocol === 'DNS'
            ? 0.65 + hash1 * 0.2
            : 0.95 + hash1 * 0.5;

      if (ageOffset >= duration) continue;

      recordLinkActivity(photon.pid, photon.remoteIp, nowMs, hostId);

      spawnBudget += keepRatio;
      if (spawnBudget < 1.0) continue;
      spawnBudget -= 1.0;

      cursorRef.current = (slot + 1) % MAX_PHOTONS;

      _perp.crossVectors(_dir, _upAxis);
      if (_perp.lengthSq() < 0.001) {
        _perp.crossVectors(_dir, _fallbackAxis);
      }
      _perp.normalize();

      const hash2 = ((((slot + i * 17) * 2246822519) >>> 0) & 0xffff) / 65535;
      const jitter = hash1 - 0.5;

      if (isAbsorbed) {
        // Gravitational capture curve: control point pulled closer to event horizon with strong tangential bend
        _mid.lerpVectors(_p0, _p2, 0.72);
        const pullBend = dist * (0.28 + Math.abs(jitter) * 0.16);
        _ctrl
          .copy(_mid)
          .addScaledVector(_perp, pullBend)
          .addScaledVector(_upAxis, jitter * dist * 0.18 + 2.2);

        if (!sceneBuffer.replayMode) {
          recordBlackHoleAbsorption(
            photon.remoteIp,
            elapsedSec,
            Math.max(1, photon.weight),
            hostId,
          );
        }
      } else if (isInterGalactic) {
        // High sweeping inter-galactic bridge arc (+65..95 Y lift)
        _mid.addVectors(_p0, _p2).multiplyScalar(0.5);
        const sideSign = isOutbound ? 1 : -1;
        const sideBend = sideSign * (18 + Math.abs(jitter) * 24);
        _ctrl
          .copy(_mid)
          .addScaledVector(_perp, sideBend)
          .addScaledVector(_upAxis, 65 + hash2 * 30);
      } else {
        _mid.addVectors(_p0, _p2).multiplyScalar(0.5);
        const arcLift = dist * (0.16 + Math.abs(jitter) * 0.14);
        const sideSign = isOutbound ? 1 : -1;

        _ctrl
          .copy(_mid)
          .addScaledVector(_perp, sideSign * arcLift * 0.65)
          .addScaledVector(_upAxis, (isOutbound ? 0.55 : -0.35) * arcLift + jitter * 3.2);
      }

      // Highlight flows connected to selectedNode, dim unrelated traffic
      let brightnessMult = densityBrightness;
      let scaleMult = densityScale;
      if (selectedNode !== null && selectedNode.kind !== 'core') {
        const connected =
          (selectedPid !== null &&
            hostId === selectedHostId &&
            photon.pid === selectedPid) ||
          (selectedRemoteIp !== null &&
            ((hostId === selectedHostId && photon.remoteIp === selectedRemoteIp) ||
              (isInterGalactic && peerHostId === selectedHostId)));
        if (connected) {
          brightnessMult = Math.max(densityBrightness * 1.35, 1.15);
          scaleMult = Math.max(densityScale * 1.25, 1.1);
        } else {
          brightnessMult = isAbsorbed ? 0.42 : 0.16;
          scaleMult = isAbsorbed ? 0.85 : 0.7;
        }
      }

      if (isAbsorbed) {
        _color.copy(_bhAbsorbColor).multiplyScalar(Math.max(brightnessMult * 1.08, 0.5));
      } else {
        _color.copy(PROTOCOL_HDR_COLORS[photon.protocol]).multiplyScalar(brightnessMult);
      }

      const sizeWeight =
        0.58 +
        Math.min(Math.log10(1 + photon.bytes) * 0.08, 0.35) +
        Math.min(Math.log2(Math.max(1, photon.weight)) * 0.1, 0.4);
      const roleScale = isAbsorbed ? 1.08 : isInterGalactic ? 1.35 : 1.0;
      const finalScale = Math.min(
        sizeWeight * scaleMult * roleScale,
        isInterGalactic ? 2.0 : 1.48,
      );

      const trailSpan = isAbsorbed ? 0.26 + hash2 * 0.14 : 0.2 + hash2 * 0.14;
      const seed = hash1;

      const idx3 = slot * 3;
      const idx2 = slot * 2;

      pool.startArr[idx3] = _p0.x;
      pool.startArr[idx3 + 1] = _p0.y;
      pool.startArr[idx3 + 2] = _p0.z;

      pool.ctrlArr[idx3] = _ctrl.x;
      pool.ctrlArr[idx3 + 1] = _ctrl.y;
      pool.ctrlArr[idx3 + 2] = _ctrl.z;

      pool.endArr[idx3] = _p2.x;
      pool.endArr[idx3 + 1] = _p2.y;
      pool.endArr[idx3 + 2] = _p2.z;

      pool.timingArr[idx2] = simTime - ageOffset;
      pool.timingArr[idx2 + 1] = duration;

      pool.colorArr[idx3] = _color.r;
      pool.colorArr[idx3 + 1] = _color.g;
      pool.colorArr[idx3 + 2] = _color.b;

      pool.scaleArr[slot] = finalScale;

      pool.extraArr[idx2] = trailSpan;
      pool.extraArr[idx2 + 1] = seed;

      spawnedCount++;
    }

    // Drain ring buffer queue in-place (Zero-GC)
    pending.length = 0;

    if (spawnedCount > 0) {
      pool.aStartPos.needsUpdate = true;
      pool.aCtrlPos.needsUpdate = true;
      pool.aEndPos.needsUpdate = true;
      pool.aTiming.needsUpdate = true;
      pool.aColor.needsUpdate = true;
      pool.aScale.needsUpdate = true;
      pool.aExtra.needsUpdate = true;
    }
  });

  return (
    <mesh
      name="packet-photon-pool"
      geometry={pool.geometry}
      material={pool.material}
      frustumCulled={false}
      raycast={() => null}
    />
  );
}
