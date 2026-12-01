import { useEffect, useMemo, useRef } from 'react';
import { useFrame } from '@react-three/fiber';
import * as THREE from 'three';
import { sceneBuffer } from '../store/ringBuffer';
import { usePrismStore } from '../store/usePrismStore';
import {
  computeSatellitePosition,
  PROTOCOL_HDR_COLORS,
  recordLinkActivity,
} from './prismPalette';

export const MAX_PHOTONS = 4096;

const PHOTON_VERTEX_SHADER = /* glsl */ `
  attribute vec3 aStartPos;
  attribute vec3 aCtrlPos;
  attribute vec3 aEndPos;
  attribute vec2 aTiming;
  attribute vec3 aColor;
  attribute float aScale;

  uniform float uTime;

  varying vec3 vColor;
  varying float vProgress;
  varying float vLifeFade;

  void main() {
    float duration = max(aTiming.y, 0.001);
    float t = (uTime - aTiming.x) / duration;

    if (aScale <= 0.0 || t <= 0.0 || t >= 1.0) {
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      vColor = vec3(0.0);
      vProgress = 0.0;
      vLifeFade = 0.0;
      return;
    }

    float oneMinusT = 1.0 - t;
    vec3 bezierPos = (oneMinusT * oneMinusT) * aStartPos
                   + (2.0 * oneMinusT * t) * aCtrlPos
                   + (t * t) * aEndPos;

    vec3 tangent = 2.0 * oneMinusT * (aCtrlPos - aStartPos)
                 + 2.0 * t * (aEndPos - aCtrlPos);
    float tangentLen = length(tangent);
    vec3 forward = tangentLen > 0.0001 ? tangent / tangentLen : vec3(0.0, 0.0, 1.0);

    vec3 upRef = abs(forward.y) < 0.92 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0);
    vec3 right = normalize(cross(upRef, forward));
    vec3 up = cross(forward, right);

    float widthScale = aScale * 0.34;
    float lengthScale = aScale * 1.1;

    vec3 worldPos = bezierPos
                  + right * (position.x * widthScale)
                  + up * (position.y * widthScale)
                  + forward * (position.z * lengthScale);

    vColor = aColor;
    vProgress = clamp((position.z + 0.65) / 1.0, 0.0, 1.0);
    vLifeFade = smoothstep(0.0, 0.08, t) * (1.0 - smoothstep(0.84, 1.0, t));

    gl_Position = projectionMatrix * viewMatrix * vec4(worldPos, 1.0);
  }
`;

const PHOTON_FRAGMENT_SHADER = /* glsl */ `
  varying vec3 vColor;
  varying float vProgress;
  varying float vLifeFade;

  void main() {
    if (vLifeFade <= 0.001) discard;
    float headGlow = pow(vProgress, 1.45);
    vec3 hdr = vColor * (0.35 + 1.45 * headGlow) * vLifeFade;
    float alpha = clamp(vLifeFade * (0.28 + 0.72 * vProgress), 0.0, 1.0);
    gl_FragColor = vec4(hdr, alpha);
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

/** Builds a lightweight 8-triangle 3D diamond comet oriented along +Z (tail -0.65, head +0.35). */
function createCometBaseGeometry(): THREE.BufferGeometry {
  const waist = 0.12;
  const tail = -0.65;
  const head = 0.35;

  // 8 triangles around Z axis
  const positions = new Float32Array([
    // Head pyramid (4 triangles)
    0, 0, head,  waist, 0, 0,   0, waist, 0,
    0, 0, head,  0, waist, 0,  -waist, 0, 0,
    0, 0, head, -waist, 0, 0,   0, -waist, 0,
    0, 0, head,  0, -waist, 0,  waist, 0, 0,
    // Tail pyramid (4 triangles)
    0, 0, tail,  0, waist, 0,   waist, 0, 0,
    0, 0, tail, -waist, 0, 0,   0, waist, 0,
    0, 0, tail,  0, -waist, 0, -waist, 0, 0,
    0, 0, tail,  waist, 0, 0,   0, -waist, 0,
  ]);

  const base = new THREE.BufferGeometry();
  base.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  return base;
}

/**
 * Fixed-capacity GPU-driven photon pool (`MAX_PHOTONS = 4096`) draining
 * `sceneBuffer.pendingPhotons` in `useFrame` with zero per-frame allocations.
 */
export function PacketPhotonPool(): JSX.Element {
  const simTimeRef = useRef(0);
  const cursorRef = useRef(0);

  const pool = useMemo(() => {
    const base = createCometBaseGeometry();
    const geometry = new THREE.InstancedBufferGeometry();
    geometry.index = base.index;
    geometry.attributes.position = base.attributes.position;
    geometry.instanceCount = MAX_PHOTONS;

    const startArr = new Float32Array(MAX_PHOTONS * 3);
    const ctrlArr = new Float32Array(MAX_PHOTONS * 3);
    const endArr = new Float32Array(MAX_PHOTONS * 3);
    const timingArr = new Float32Array(MAX_PHOTONS * 2);
    const colorArr = new Float32Array(MAX_PHOTONS * 3);
    const scaleArr = new Float32Array(MAX_PHOTONS);

    const aStartPos = new THREE.InstancedBufferAttribute(startArr, 3);
    const aCtrlPos = new THREE.InstancedBufferAttribute(ctrlArr, 3);
    const aEndPos = new THREE.InstancedBufferAttribute(endArr, 3);
    const aTiming = new THREE.InstancedBufferAttribute(timingArr, 2);
    const aColor = new THREE.InstancedBufferAttribute(colorArr, 3);
    const aScale = new THREE.InstancedBufferAttribute(scaleArr, 1);

    aStartPos.setUsage(THREE.DynamicDrawUsage);
    aCtrlPos.setUsage(THREE.DynamicDrawUsage);
    aEndPos.setUsage(THREE.DynamicDrawUsage);
    aTiming.setUsage(THREE.DynamicDrawUsage);
    aColor.setUsage(THREE.DynamicDrawUsage);
    aScale.setUsage(THREE.DynamicDrawUsage);

    geometry.setAttribute('aStartPos', aStartPos);
    geometry.setAttribute('aCtrlPos', aCtrlPos);
    geometry.setAttribute('aEndPos', aEndPos);
    geometry.setAttribute('aTiming', aTiming);
    geometry.setAttribute('aColor', aColor);
    geometry.setAttribute('aScale', aScale);

    const material = new THREE.ShaderMaterial({
      vertexShader: PHOTON_VERTEX_SHADER,
      fragmentShader: PHOTON_FRAGMENT_SHADER,
      uniforms: {
        uTime: { value: 0 },
      },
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
      aStartPos,
      aCtrlPos,
      aEndPos,
      aTiming,
      aColor,
      aScale,
    };
  }, []);

  useEffect(() => {
    return () => {
      pool.base.dispose();
      pool.geometry.dispose();
      pool.material.dispose();
    };
  }, [pool]);

  useFrame((state, delta) => {
    const storeState = usePrismStore.getState();
    const pending = sceneBuffer.pendingPhotons;

    if (storeState.paused) {
      pending.length = 0;
      return;
    }

    const dt = Math.min(delta, 0.05);
    simTimeRef.current += dt;
    const simTime = simTimeRef.current;
    pool.material.uniforms.uTime.value = simTime;

    if (pending.length === 0) return;

    const elapsedSec = state.clock.elapsedTime;
    const nowMs =
      sceneBuffer.latestSummary.timestampMs > 0
        ? sceneBuffer.latestSummary.timestampMs
        : Date.now();
    const protocolFilter = storeState.protocolFilter;
    const searchQuery = storeState.processSearch.trim().toLowerCase();
    const selectedNode = storeState.selectedNode;
    const selectedPid =
      selectedNode?.kind === 'process' ? Number(selectedNode.id) : null;
    const selectedRemoteIp =
      selectedNode?.kind === 'remote' ? selectedNode.id : null;

    let spawnedCount = 0;

    for (let i = 0; i < pending.length; i++) {
      const photon = pending[i];

      if (!protocolFilter[photon.protocol]) continue;
      if (
        searchQuery.length > 0 &&
        !photon.processName.toLowerCase().includes(searchQuery) &&
        !String(photon.pid).includes(searchQuery)
      ) {
        continue;
      }

      const sat = sceneBuffer.satellites.get(photon.pid);
      const star = sceneBuffer.remoteStars.get(photon.remoteIp);
      if (!sat || !star) continue;

      recordLinkActivity(photon.pid, photon.remoteIp, nowMs);

      computeSatellitePosition(sat, elapsedSec, _satPos);
      _starPos.set(star.x, star.y, star.z);

      const isOutbound = photon.direction === 'outbound';
      if (isOutbound) {
        _p0.copy(_satPos);
        _p2.copy(_starPos);
      } else {
        _p0.copy(_starPos);
        _p2.copy(_satPos);
      }

      // Compute curved 3D Quadratic Bezier control point so inbound & outbound braid cleanly
      _mid.addVectors(_p0, _p2).multiplyScalar(0.5);
      _dir.subVectors(_p2, _p0);
      const dist = _dir.length();
      if (dist < 0.01) continue;

      _perp.crossVectors(_dir, _upAxis);
      if (_perp.lengthSq() < 0.001) {
        _perp.crossVectors(_dir, _fallbackAxis);
      }
      _perp.normalize();

      const slot = cursorRef.current;
      cursorRef.current = (slot + 1) % MAX_PHOTONS;

      // Deterministic slight arc variation per slot (zero Math.random GC overhead)
      const jitter = ((slot * 2654435761) & 0xff) / 255 - 0.5;
      const arcLift = dist * (0.16 + Math.abs(jitter) * 0.14);
      const sideSign = isOutbound ? 1 : -1;

      _ctrl
        .copy(_mid)
        .addScaledVector(_perp, sideSign * arcLift * 0.65)
        .addScaledVector(_upAxis, (isOutbound ? 0.55 : -0.35) * arcLift + jitter * 3.2);

      // Highlight flows connected to selectedNode, dim unrelated traffic
      let brightnessMult = 1.0;
      let scaleMult = 1.0;
      if (selectedNode !== null && selectedNode.kind !== 'core') {
        const connected =
          (selectedPid !== null && photon.pid === selectedPid) ||
          (selectedRemoteIp !== null && photon.remoteIp === selectedRemoteIp);
        if (connected) {
          brightnessMult = 1.35;
          scaleMult = 1.3;
        } else {
          brightnessMult = 0.16;
          scaleMult = 0.72;
        }
      }

      _color.copy(PROTOCOL_HDR_COLORS[photon.protocol]).multiplyScalar(brightnessMult);

      const sizeWeight =
        0.55 +
        Math.min(Math.log10(1 + photon.bytes) * 0.08, 0.35) +
        Math.min(Math.log2(Math.max(1, photon.weight)) * 0.1, 0.4);
      const finalScale = Math.min(sizeWeight * scaleMult, 1.35);

      const baseDuration = photon.protocol === 'DNS' ? 0.5 : 0.78;
      const duration = baseDuration + (jitter + 0.5) * 0.34;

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

      pool.timingArr[idx2] = simTime;
      pool.timingArr[idx2 + 1] = duration;

      pool.colorArr[idx3] = _color.r;
      pool.colorArr[idx3 + 1] = _color.g;
      pool.colorArr[idx3 + 2] = _color.b;

      pool.scaleArr[slot] = finalScale;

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
