import { useEffect, useMemo, useRef } from 'react';
import { useFrame } from '@react-three/fiber';
import * as THREE from 'three';
import { sceneBuffer, type ActiveTransferVfxState } from '../store/ringBuffer';
import { useSettingsStore } from '../store/useSettingsStore';
import {
  LOCAL_ORIGIN_TUPLE,
  sampleWarpConduitPoint,
  sampleWarpConduitTangent,
  TRANSFER_DOWNLOAD_HDR_A,
  TRANSFER_DOWNLOAD_HDR_B,
  TRANSFER_ERROR_HDR,
  TRANSFER_UPLOAD_HDR_A,
  TRANSFER_UPLOAD_HDR_B,
} from './WarpConduit';

const MAX_CARGO = 200;
const MAX_SHOCKWAVES = 24;
const MAX_FLASHES = 12;

const CARGO_VERTEX_SHADER = /* glsl */ `
  attribute vec3 aCargoColor;
  attribute float aCargoPhase;

  varying vec3 vColor;
  varying vec3 vNormal;
  varying vec3 vViewDir;
  varying vec3 vLocalPos;
  varying float vPhase;

  void main() {
    vColor = aCargoColor;
    vLocalPos = position;
    vPhase = aCargoPhase;

    if (aCargoPhase <= 0.001) {
      vNormal = vec3(0.0, 0.0, 1.0);
      vViewDir = vec3(0.0, 0.0, 1.0);
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      return;
    }

    vec4 localInstancePos = instanceMatrix * vec4(position, 1.0);
    vec4 mvPos = modelViewMatrix * localInstancePos;

    mat3 instRot = mat3(instanceMatrix);
    vec3 rawNormal = normalMatrix * (instRot * normal);
    float nLen = length(rawNormal);
    vNormal = nLen > 0.0001 ? rawNormal / nLen : vec3(0.0, 0.0, 1.0);
    vViewDir = normalize(-mvPos.xyz);

    gl_Position = projectionMatrix * mvPos;
  }
`;

const CARGO_FRAGMENT_SHADER = /* glsl */ `
  uniform float uTime;

  varying vec3 vColor;
  varying vec3 vNormal;
  varying vec3 vViewDir;
  varying vec3 vLocalPos;
  varying float vPhase;

  void main() {
    if (vPhase <= 0.001) discard;

    vec3 n = normalize(vNormal);
    vec3 v = normalize(vViewDir);
    float ndotv = abs(dot(n, v));
    float fresnel = pow(1.0 - clamp(ndotv, 0.0, 1.0), 1.8);

    // Nose (+Z) is white-hot core; tail (-Z) tapers smoothly into prism energy glow
    float noseFactor = smoothstep(-1.55, 0.95, vLocalPos.z);
    float tailFade = smoothstep(-1.72, -0.35, vLocalPos.z);
    float coreHot = pow(clamp(ndotv, 0.0, 1.0), 2.2) * (0.45 + 0.55 * noseFactor);
    float pulse = 0.88 + 0.18 * sin(uTime * 11.0 + vPhase * 12.56637);

    vec3 whiteCore = vec3(1.15, 1.18, 1.25) * (0.95 + 0.45 * noseFactor);
    vec3 hdr = (vColor * (0.85 + 0.65 * fresnel + 0.35 * noseFactor) + whiteCore * coreHot) * pulse;
    float alpha = clamp((0.36 + 0.64 * (fresnel * 0.65 + coreHot * 0.7)) * tailFade * vPhase, 0.0, 1.0);

    if (alpha <= 0.004) discard;
    gl_FragColor = vec4(hdr, alpha);
  }
`;

/**
 * Builds an elongated, faceted octahedral energy cargo capsule oriented along +Z:
 * sharp luminous nose (+1.32), broad crystalline waist (+0.28, r = 0.56), tapered tail (-1.68).
 */
function createCargoCapsuleGeometry(): THREE.BufferGeometry {
  const nose: [number, number, number] = [0, 0, 1.32];
  const tail: [number, number, number] = [0, 0, -1.68];
  const r = 0.56;
  const waistZ = 0.28;
  const ring: [number, number, number][] = [
    [r, 0, waistZ],
    [0, r, waistZ],
    [-r, 0, waistZ],
    [0, -r, waistZ],
  ];

  // 8 triangular faces (4 front facets + 4 elongated tail facets) -> flat-faceted crystal look
  const positions: number[] = [];
  const pushTri = (
    a: [number, number, number],
    b: [number, number, number],
    c: [number, number, number],
  ) => {
    positions.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
  };

  for (let i = 0; i < 4; i += 1) {
    const curr = ring[i];
    const next = ring[(i + 1) % 4];
    // Front facet
    pushTri(nose, curr, next);
    // Tapered tail facet
    pushTri(tail, next, curr);
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.computeVertexNormals();
  return geo;
}

// Pre-allocated scratch math objects (strictly Zero-GC inside useFrame)
const _pos = new THREE.Vector3();
const _tan = new THREE.Vector3();
const _perp = new THREE.Vector3();
const _binorm = new THREE.Vector3();
const _upAxis = new THREE.Vector3(0, 1, 0);
const _fallbackAxis = new THREE.Vector3(1, 0, 0);
const _zAxis = new THREE.Vector3(0, 0, 1);
const _alignQuat = new THREE.Quaternion();
const _spinQuat = new THREE.Quaternion();
const _finalQuat = new THREE.Quaternion();
const _scale = new THREE.Vector3();
const _matrix = new THREE.Matrix4();
const _zeroMatrix = new THREE.Matrix4().makeScale(0, 0, 0);
const _color = new THREE.Color();
const _euler = new THREE.Euler();

const _staleTransferIds: string[] = [];

/**
 * Option 1 ("Quantum Warp Conduit + Data Cargo Photons"):
 * - Pool 1: Fixed-capacity `InstancedMesh` of faceted Data Cargo Photons flying along
 *   active WarpConduit Bezier curves (1 draw call).
 * - Pool 2: Fixed-capacity `InstancedMesh` of HDR Completion / Failure Shockwave Rings
 *   centered on the receiving CoreStar (1 draw call).
 * - Pool 3: Fixed-capacity `InstancedMesh` of brief Completion Corona Pulse Flashes (1 draw call).
 */
export function FileTransferVfx(): JSX.Element {
  const groupRef = useRef<THREE.Group>(null);
  const cargoMeshRef = useRef<THREE.InstancedMesh>(null);
  const shockMeshRef = useRef<THREE.InstancedMesh>(null);
  const flashMeshRef = useRef<THREE.InstancedMesh>(null);

  // SoA TypedArray pools (allocated once, Zero-GC at runtime)
  const cargoPool = useMemo(() => {
    const active = new Uint8Array(MAX_CARGO);
    const hostIds: string[] = new Array<string>(MAX_CARGO).fill('');
    const dir = new Int8Array(MAX_CARGO); // +1 upload, -1 download
    const t = new Float32Array(MAX_CARGO);
    const speed = new Float32Array(MAX_CARGO);
    const baseScale = new Float32Array(MAX_CARGO);
    const spinOffset = new Float32Array(MAX_CARGO);
    const radialAngle = new Float32Array(MAX_CARGO);
    const radialDist = new Float32Array(MAX_CARGO);
    const colorMix = new Float32Array(MAX_CARGO);

    const colorAttrArr = new Float32Array(MAX_CARGO * 3);
    const phaseAttrArr = new Float32Array(MAX_CARGO);
    const aCargoColor = new THREE.InstancedBufferAttribute(colorAttrArr, 3);
    const aCargoPhase = new THREE.InstancedBufferAttribute(phaseAttrArr, 1);
    aCargoColor.setUsage(THREE.DynamicDrawUsage);
    aCargoPhase.setUsage(THREE.DynamicDrawUsage);

    const geometry = createCargoCapsuleGeometry();
    geometry.setAttribute('aCargoColor', aCargoColor);
    geometry.setAttribute('aCargoPhase', aCargoPhase);

    const material = new THREE.ShaderMaterial({
      vertexShader: CARGO_VERTEX_SHADER,
      fragmentShader: CARGO_FRAGMENT_SHADER,
      uniforms: {
        uTime: { value: 0 },
      },
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      toneMapped: false,
    });

    return {
      active,
      hostIds,
      dir,
      t,
      speed,
      baseScale,
      spinOffset,
      radialAngle,
      radialDist,
      colorMix,
      colorAttrArr,
      phaseAttrArr,
      aCargoColor,
      aCargoPhase,
      geometry,
      material,
      cursor: 0,
      hadActive: false,
    };
  }, []);

  const shockPool = useMemo(() => {
    const active = new Uint8Array(MAX_SHOCKWAVES);
    const posX = new Float32Array(MAX_SHOCKWAVES);
    const posY = new Float32Array(MAX_SHOCKWAVES);
    const posZ = new Float32Array(MAX_SHOCKWAVES);
    const age = new Float32Array(MAX_SHOCKWAVES);
    const delay = new Float32Array(MAX_SHOCKWAVES);
    const duration = new Float32Array(MAX_SHOCKWAVES);
    const startRadius = new Float32Array(MAX_SHOCKWAVES);
    const endRadius = new Float32Array(MAX_SHOCKWAVES);
    const tiltX = new Float32Array(MAX_SHOCKWAVES);
    const tiltZ = new Float32Array(MAX_SHOCKWAVES);
    const isError = new Uint8Array(MAX_SHOCKWAVES);
    const colR = new Float32Array(MAX_SHOCKWAVES);
    const colG = new Float32Array(MAX_SHOCKWAVES);
    const colB = new Float32Array(MAX_SHOCKWAVES);

    const geometry = new THREE.TorusGeometry(1.0, 0.072, 10, 64);
    const material = new THREE.MeshBasicMaterial({
      color: '#ffffff',
      transparent: true,
      opacity: 0.95,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      toneMapped: false,
    });

    return {
      active,
      posX,
      posY,
      posZ,
      age,
      delay,
      duration,
      startRadius,
      endRadius,
      tiltX,
      tiltZ,
      isError,
      colR,
      colG,
      colB,
      geometry,
      material,
      cursor: 0,
      hadActive: false,
    };
  }, []);

  const flashPool = useMemo(() => {
    const active = new Uint8Array(MAX_FLASHES);
    const posX = new Float32Array(MAX_FLASHES);
    const posY = new Float32Array(MAX_FLASHES);
    const posZ = new Float32Array(MAX_FLASHES);
    const age = new Float32Array(MAX_FLASHES);
    const duration = new Float32Array(MAX_FLASHES);
    const colR = new Float32Array(MAX_FLASHES);
    const colG = new Float32Array(MAX_FLASHES);
    const colB = new Float32Array(MAX_FLASHES);

    const geometry = new THREE.SphereGeometry(1.0, 20, 20);
    const material = new THREE.MeshBasicMaterial({
      color: '#ffffff',
      transparent: true,
      opacity: 0.65,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      toneMapped: false,
    });

    return {
      active,
      posX,
      posY,
      posZ,
      age,
      duration,
      colR,
      colG,
      colB,
      geometry,
      material,
      cursor: 0,
      hadActive: false,
    };
  }, []);

  // Tracking maps for spawn cadence and terminal status transitions
  const spawnAccumRef = useRef<Map<string, number>>(new Map());
  const seenStatusRef = useRef<Map<string, ActiveTransferVfxState['status']>>(new Map());
  const rngSeqRef = useRef<number>(1);

  useEffect(() => {
    // Initialize all instance matrices hidden & bind instanceColor buffers once
    if (cargoMeshRef.current) {
      for (let i = 0; i < MAX_CARGO; i += 1) {
        cargoMeshRef.current.setMatrixAt(i, _zeroMatrix);
      }
      cargoMeshRef.current.instanceMatrix.needsUpdate = true;
    }
    if (shockMeshRef.current) {
      _color.setRGB(0, 0, 0);
      for (let i = 0; i < MAX_SHOCKWAVES; i += 1) {
        shockMeshRef.current.setMatrixAt(i, _zeroMatrix);
        shockMeshRef.current.setColorAt(i, _color);
      }
      shockMeshRef.current.instanceMatrix.needsUpdate = true;
      if (shockMeshRef.current.instanceColor) {
        shockMeshRef.current.instanceColor.needsUpdate = true;
      }
    }
    if (flashMeshRef.current) {
      _color.setRGB(0, 0, 0);
      for (let i = 0; i < MAX_FLASHES; i += 1) {
        flashMeshRef.current.setMatrixAt(i, _zeroMatrix);
        flashMeshRef.current.setColorAt(i, _color);
      }
      flashMeshRef.current.instanceMatrix.needsUpdate = true;
      if (flashMeshRef.current.instanceColor) {
        flashMeshRef.current.instanceColor.needsUpdate = true;
      }
    }

    return () => {
      cargoPool.geometry.dispose();
      cargoPool.material.dispose();
      shockPool.geometry.dispose();
      shockPool.material.dispose();
      flashPool.geometry.dispose();
      flashPool.material.dispose();
    };
  }, [cargoPool, shockPool, flashPool]);

  const spawnShockwave = (
    x: number,
    y: number,
    z: number,
    col: THREE.Color,
    delaySec: number,
    durationSec: number,
    startR: number,
    endR: number,
    tiltXRad: number,
    tiltZRad: number,
    errorFlag: boolean,
  ) => {
    const slot = shockPool.cursor;
    shockPool.cursor = (slot + 1) % MAX_SHOCKWAVES;
    shockPool.active[slot] = 1;
    shockPool.posX[slot] = x;
    shockPool.posY[slot] = y;
    shockPool.posZ[slot] = z;
    shockPool.age[slot] = 0;
    shockPool.delay[slot] = delaySec;
    shockPool.duration[slot] = durationSec;
    shockPool.startRadius[slot] = startR;
    shockPool.endRadius[slot] = endR;
    shockPool.tiltX[slot] = tiltXRad;
    shockPool.tiltZ[slot] = tiltZRad;
    shockPool.isError[slot] = errorFlag ? 1 : 0;
    shockPool.colR[slot] = col.r;
    shockPool.colG[slot] = col.g;
    shockPool.colB[slot] = col.b;
  };

  const spawnCoronaFlash = (
    x: number,
    y: number,
    z: number,
    col: THREE.Color,
    durationSec: number,
  ) => {
    const slot = flashPool.cursor;
    flashPool.cursor = (slot + 1) % MAX_FLASHES;
    flashPool.active[slot] = 1;
    flashPool.posX[slot] = x;
    flashPool.posY[slot] = y;
    flashPool.posZ[slot] = z;
    flashPool.age[slot] = 0;
    flashPool.duration[slot] = durationSec;
    flashPool.colR[slot] = col.r;
    flashPool.colG[slot] = col.g;
    flashPool.colB[slot] = col.b;
  };

  const spawnCargoPhoton = (
    hostId: string,
    isUpload: boolean,
    throughputNorm: number,
    verifying: boolean,
  ) => {
    const slot = cargoPool.cursor;
    cargoPool.cursor = (slot + 1) % MAX_CARGO;

    const seq = rngSeqRef.current;
    rngSeqRef.current = (seq + 1) & 0x7fffffff;
    const h1 = (((seq * 2654435761) >>> 0) & 0xffff) / 65535;
    const h2 = (((seq * 2246822519) >>> 0) & 0xffff) / 65535;

    cargoPool.active[slot] = 1;
    cargoPool.hostIds[slot] = hostId;
    cargoPool.dir[slot] = isUpload ? 1 : -1;
    cargoPool.t[slot] = 0.015;
    // Speed in curve parameter units per second: 0.44..0.78 (1.3s..2.2s flight)
    cargoPool.speed[slot] = verifying
      ? 0.42 + h1 * 0.1
      : 0.46 + throughputNorm * 0.34 + (h1 - 0.5) * 0.08;
    // Visibly larger & bolder than telemetry PacketPhotonPool sparks
    cargoPool.baseScale[slot] = 1.25 + throughputNorm * 0.55 + h2 * 0.25;
    cargoPool.spinOffset[slot] = h1 * Math.PI * 2;
    cargoPool.radialAngle[slot] = h2 * Math.PI * 2;
    cargoPool.radialDist[slot] = 0.25 + h1 * 0.65;
    cargoPool.colorMix[slot] = h2;

    if (isUpload) {
      _color.copy(TRANSFER_UPLOAD_HDR_A).lerp(TRANSFER_UPLOAD_HDR_B, h2);
    } else {
      _color.copy(TRANSFER_DOWNLOAD_HDR_A).lerp(TRANSFER_DOWNLOAD_HDR_B, h2);
    }
    const idx3 = slot * 3;
    cargoPool.colorAttrArr[idx3] = _color.r;
    cargoPool.colorAttrArr[idx3 + 1] = _color.g;
    cargoPool.colorAttrArr[idx3 + 2] = _color.b;
  };

  useFrame((_, rawDelta) => {
    const dt = Math.min(rawDelta, 0.05);
    const simTime = sceneBuffer.cosmosTimeSec;
    const wallNowSec = performance.now() / 1000;
    cargoPool.material.uniforms.uTime.value = simTime;

    // 1. Prune expired terminal transfer records via shared ringBuffer contract
    if (typeof sceneBuffer.pruneCompletedTransfers === 'function') {
      sceneBuffer.pruneCompletedTransfers(wallNowSec, 2.6);
    }

    const transfers = sceneBuffer.activeTransfers;
    const seenStatuses = seenStatusRef.current;
    const spawnAccum = spawnAccumRef.current;

    const vfxEnabled = useSettingsStore.getState().transferVfxEnabled;
    if (groupRef.current) {
      groupRef.current.visible = vfxEnabled;
    }

    if (!vfxEnabled) {
      // Keep status tracking synchronized while VFX is disabled so re-enabling
      // never fires stale shockwaves for already-completed transfers.
      if (transfers && transfers.size > 0) {
        for (const tr of transfers.values()) {
          seenStatuses.set(tr.transferId, tr.status);
        }
      }
      if (seenStatuses.size > 0) {
        _staleTransferIds.length = 0;
        for (const id of seenStatuses.keys()) {
          if (!transfers || !transfers.has(id)) {
            _staleTransferIds.push(id);
          }
        }
        for (let i = 0; i < _staleTransferIds.length; i += 1) {
          seenStatuses.delete(_staleTransferIds[i]);
        }
      }
      if (spawnAccum.size > 0) {
        spawnAccum.clear();
      }

      if (cargoPool.hadActive) {
        cargoPool.active.fill(0);
        cargoPool.phaseAttrArr.fill(0);
        const cargoMesh = cargoMeshRef.current;
        if (cargoMesh) {
          for (let i = 0; i < MAX_CARGO; i += 1) {
            cargoMesh.setMatrixAt(i, _zeroMatrix);
          }
          cargoMesh.instanceMatrix.needsUpdate = true;
          cargoPool.aCargoPhase.needsUpdate = true;
        }
        cargoPool.hadActive = false;
      }
      if (shockPool.hadActive) {
        shockPool.active.fill(0);
        const shockMesh = shockMeshRef.current;
        if (shockMesh) {
          for (let i = 0; i < MAX_SHOCKWAVES; i += 1) {
            shockMesh.setMatrixAt(i, _zeroMatrix);
          }
          shockMesh.instanceMatrix.needsUpdate = true;
        }
        shockPool.hadActive = false;
      }
      if (flashPool.hadActive) {
        flashPool.active.fill(0);
        const flashMesh = flashMeshRef.current;
        if (flashMesh) {
          for (let i = 0; i < MAX_FLASHES; i += 1) {
            flashMesh.setMatrixAt(i, _zeroMatrix);
          }
          flashMesh.instanceMatrix.needsUpdate = true;
        }
        flashPool.hadActive = false;
      }
      return;
    }

    // 2. Inspect activeTransfers: spawn Data Cargo Photons + detect terminal transitions
    if (transfers && transfers.size > 0) {
      // Count active streaming jobs to scale per-job spawn budget cleanly under multi-transfer load
      let activeStreamCount = 0;
      for (const tr of transfers.values()) {
        if (
          tr.status === 'queued' ||
          tr.status === 'transferring' ||
          tr.status === 'verifying'
        ) {
          activeStreamCount += 1;
        }
      }
      const multiJobDamp = activeStreamCount > 2 ? 2 / activeStreamCount : 1.0;

      for (const tr of transfers.values()) {
        const prevStatus = seenStatuses.get(tr.transferId);
        const statusChanged = prevStatus !== tr.status;
        seenStatuses.set(tr.transferId, tr.status);

        const remoteOrigin = sceneBuffer.galaxyOrigins.get(tr.hostId);
        const isUpload = tr.direction === 'upload';

        // Receiving star position: upload -> remote host core, download -> My PC (0,0,0)
        const destX = isUpload && remoteOrigin ? remoteOrigin[0] : 0;
        const destY = isUpload && remoteOrigin ? remoteOrigin[1] : 0;
        const destZ = isUpload && remoteOrigin ? remoteOrigin[2] : 0;

        if (
          tr.status === 'queued' ||
          tr.status === 'transferring' ||
          tr.status === 'verifying'
        ) {
          if (remoteOrigin) {
            const dist = Math.hypot(
              remoteOrigin[0],
              remoteOrigin[1],
              remoteOrigin[2],
            );
            if (dist >= 1) {
              const throughputNorm = Math.min(
                Math.log10(1 + Math.max(0, tr.bytesPerSec)) / 8.0,
                1.0,
              );
              const isVerifying = tr.status === 'verifying';
              const ratePerSec =
                (isVerifying
                  ? 4.0
                  : tr.status === 'queued'
                    ? 2.8
                    : 5.5 + throughputNorm * 14.5) * multiJobDamp;

              let acc = (spawnAccum.get(tr.transferId) ?? 0.65) + dt * ratePerSec;
              // Cap spawns per job per frame for steady convoy rhythm
              let spawnedThisFrame = 0;
              while (acc >= 1.0 && spawnedThisFrame < 3) {
                acc -= 1.0;
                spawnCargoPhoton(tr.hostId, isUpload, throughputNorm, isVerifying);
                spawnedThisFrame += 1;
              }
              spawnAccum.set(tr.transferId, acc);
            }
          }
        } else if (statusChanged) {
          const isFreshTerminal =
            prevStatus !== undefined ||
            (tr.completedAtSec !== null && wallNowSec - tr.completedAtSec < 0.75);

          if (isFreshTerminal && (remoteOrigin || !isUpload)) {
            if (tr.status === 'completed') {
              const primaryCol = isUpload
                ? TRANSFER_UPLOAD_HDR_A
                : TRANSFER_DOWNLOAD_HDR_A;
              const secondaryCol = isUpload
                ? TRANSFER_UPLOAD_HDR_B
                : TRANSFER_DOWNLOAD_HDR_B;
              // Staggered dual HDR shockwave rings + corona bloom flash
              spawnShockwave(
                destX,
                destY,
                destZ,
                primaryCol,
                0.0,
                1.35,
                2.7,
                16.5,
                Math.PI * 0.5,
                0.0,
                false,
              );
              spawnShockwave(
                destX,
                destY,
                destZ,
                secondaryCol,
                0.14,
                1.45,
                2.5,
                14.0,
                Math.PI * 0.5 + 0.34,
                0.22,
                false,
              );
              spawnCoronaFlash(destX, destY, destZ, primaryCol, 0.65);
            } else if (tr.status === 'failed' || tr.status === 'cancelled') {
              // Crisp coral-red scatter pulse ring
              spawnShockwave(
                destX,
                destY,
                destZ,
                TRANSFER_ERROR_HDR,
                0.0,
                0.88,
                2.4,
                11.2,
                Math.PI * 0.5 + 0.12,
                -0.15,
                true,
              );
              spawnCoronaFlash(destX, destY, destZ, TRANSFER_ERROR_HDR, 0.38);
            }
          }
          spawnAccum.delete(tr.transferId);
        }
      }
    }

    // Clean stale tracking map entries (Zero-GC scratch array)
    if (seenStatuses.size > 0) {
      _staleTransferIds.length = 0;
      for (const id of seenStatuses.keys()) {
        if (!transfers || !transfers.has(id)) {
          _staleTransferIds.push(id);
        }
      }
      for (let i = 0; i < _staleTransferIds.length; i += 1) {
        const staleId = _staleTransferIds[i];
        seenStatuses.delete(staleId);
        spawnAccum.delete(staleId);
      }
    }

    // 3. Advance & render Pool 1: Data Cargo Photons
    const cargoMesh = cargoMeshRef.current;
    if (cargoMesh) {
      let anyCargoActive = false;
      for (let i = 0; i < MAX_CARGO; i += 1) {
        if (cargoPool.active[i] === 0) {
          if (cargoPool.hadActive) {
            cargoMesh.setMatrixAt(i, _zeroMatrix);
            cargoPool.phaseAttrArr[i] = 0;
          }
          continue;
        }

        const nextT = cargoPool.t[i] + dt * cargoPool.speed[i];
        const targetOrigin = sceneBuffer.galaxyOrigins.get(cargoPool.hostIds[i]);
        if (nextT >= 1.0 || !targetOrigin) {
          cargoPool.active[i] = 0;
          cargoPool.phaseAttrArr[i] = 0;
          cargoMesh.setMatrixAt(i, _zeroMatrix);
          continue;
        }

        cargoPool.t[i] = nextT;
        anyCargoActive = true;

        const isUpload = cargoPool.dir[i] > 0;
        const curveT = isUpload ? nextT : 1.0 - nextT;

        sampleWarpConduitPoint(LOCAL_ORIGIN_TUPLE, targetOrigin, curveT, _pos);
        sampleWarpConduitTangent(LOCAL_ORIGIN_TUPLE, targetOrigin, curveT, _tan);
        if (!isUpload) {
          _tan.negate();
        }

        // Subtle helical offset around the conduit tube so multi-cargo convoys read cleanly
        _perp.crossVectors(_tan, _upAxis);
        if (_perp.lengthSq() < 0.0001) {
          _perp.crossVectors(_tan, _fallbackAxis);
        }
        _perp.normalize();
        _binorm.crossVectors(_tan, _perp).normalize();

        const orbitAngle = cargoPool.radialAngle[i] + nextT * Math.PI * 3.0;
        const radialEnvelope = Math.sin(nextT * Math.PI); // 0 at both stars, max mid-flight
        const offsetR = cargoPool.radialDist[i] * radialEnvelope;
        _pos
          .addScaledVector(_perp, Math.cos(orbitAngle) * offsetR)
          .addScaledVector(_binorm, Math.sin(orbitAngle) * offsetR);

        // Aim capsule +Z along flight tangent + crisp axial diamond roll
        _alignQuat.setFromUnitVectors(_zAxis, _tan);
        _spinQuat.setFromAxisAngle(_zAxis, cargoPool.spinOffset[i] + simTime * 4.4);
        _finalQuat.copy(_alignQuat).multiply(_spinQuat);

        const launchEnv = Math.min(1, nextT / 0.08);
        const arrivalEnv = nextT > 0.88 ? Math.max(0, (1.0 - nextT) / 0.12) : 1.0;
        const envelope = launchEnv * arrivalEnv;
        const s = cargoPool.baseScale[i] * (0.45 + 0.55 * envelope);

        _scale.set(s, s, s * 1.18);
        _matrix.compose(_pos, _finalQuat, _scale);
        cargoMesh.setMatrixAt(i, _matrix);
        cargoPool.phaseAttrArr[i] = envelope;
      }

      if (anyCargoActive || cargoPool.hadActive) {
        cargoMesh.instanceMatrix.needsUpdate = true;
        cargoPool.aCargoColor.needsUpdate = true;
        cargoPool.aCargoPhase.needsUpdate = true;
      }
      cargoPool.hadActive = anyCargoActive;
    }

    // 4. Advance & render Pool 2: Shockwave Rings
    const shockMesh = shockMeshRef.current;
    if (shockMesh) {
      let anyShockActive = false;
      for (let i = 0; i < MAX_SHOCKWAVES; i += 1) {
        if (shockPool.active[i] === 0) {
          if (shockPool.hadActive) {
            shockMesh.setMatrixAt(i, _zeroMatrix);
          }
          continue;
        }

        const nextAge = shockPool.age[i] + dt;
        shockPool.age[i] = nextAge;
        const localAge = nextAge - shockPool.delay[i];

        if (localAge < 0) {
          anyShockActive = true;
          shockMesh.setMatrixAt(i, _zeroMatrix);
          continue;
        }

        const progress = localAge / shockPool.duration[i];
        if (progress >= 1.0) {
          shockPool.active[i] = 0;
          shockMesh.setMatrixAt(i, _zeroMatrix);
          continue;
        }

        anyShockActive = true;
        const easeOut = 1.0 - Math.pow(1.0 - progress, 2.8);
        const radius = THREE.MathUtils.lerp(
          shockPool.startRadius[i],
          shockPool.endRadius[i],
          easeOut,
        );
        const thicknessScale = Math.max(0.18, 1.0 - progress * 0.72);

        _pos.set(shockPool.posX[i], shockPool.posY[i], shockPool.posZ[i]);
        _euler.set(
          shockPool.tiltX[i],
          progress * 0.6,
          shockPool.tiltZ[i],
        );
        _finalQuat.setFromEuler(_euler);
        _scale.set(radius, radius, thicknessScale * 2.2);
        _matrix.compose(_pos, _finalQuat, _scale);
        shockMesh.setMatrixAt(i, _matrix);

        let fade = Math.pow(1.0 - progress, 1.85);
        if (shockPool.isError[i] === 1) {
          // Crisp scatter flicker for error/cancel ring
          fade *= 0.65 + 0.35 * Math.sin(progress * Math.PI * 10.0);
        }
        _color.setRGB(
          shockPool.colR[i] * fade,
          shockPool.colG[i] * fade,
          shockPool.colB[i] * fade,
        );
        shockMesh.setColorAt(i, _color);
      }

      if (anyShockActive || shockPool.hadActive) {
        shockMesh.instanceMatrix.needsUpdate = true;
        if (shockMesh.instanceColor) {
          shockMesh.instanceColor.needsUpdate = true;
        }
      }
      shockPool.hadActive = anyShockActive;
    }

    // 5. Advance & render Pool 3: Corona Pulse Flash
    const flashMesh = flashMeshRef.current;
    if (flashMesh) {
      let anyFlashActive = false;
      for (let i = 0; i < MAX_FLASHES; i += 1) {
        if (flashPool.active[i] === 0) {
          if (flashPool.hadActive) {
            flashMesh.setMatrixAt(i, _zeroMatrix);
          }
          continue;
        }

        const nextAge = flashPool.age[i] + dt;
        flashPool.age[i] = nextAge;
        const progress = nextAge / flashPool.duration[i];
        if (progress >= 1.0) {
          flashPool.active[i] = 0;
          flashMesh.setMatrixAt(i, _zeroMatrix);
          continue;
        }

        anyFlashActive = true;
        const easeOut = 1.0 - Math.pow(1.0 - progress, 3.0);
        const radius = THREE.MathUtils.lerp(2.4, 6.8, easeOut);
        const fade = Math.pow(1.0 - progress, 2.2) * 0.72;

        _pos.set(flashPool.posX[i], flashPool.posY[i], flashPool.posZ[i]);
        _finalQuat.identity();
        _scale.setScalar(radius);
        _matrix.compose(_pos, _finalQuat, _scale);
        flashMesh.setMatrixAt(i, _matrix);

        _color.setRGB(
          flashPool.colR[i] * fade,
          flashPool.colG[i] * fade,
          flashPool.colB[i] * fade,
        );
        flashMesh.setColorAt(i, _color);
      }

      if (anyFlashActive || flashPool.hadActive) {
        flashMesh.instanceMatrix.needsUpdate = true;
        if (flashMesh.instanceColor) {
          flashMesh.instanceColor.needsUpdate = true;
        }
      }
      flashPool.hadActive = anyFlashActive;
    }
  });

  return (
    <group ref={groupRef} name="file-transfer-vfx">
      <instancedMesh
        ref={cargoMeshRef}
        args={[cargoPool.geometry, cargoPool.material, MAX_CARGO]}
        frustumCulled={false}
        raycast={() => null}
      />
      <instancedMesh
        ref={shockMeshRef}
        args={[shockPool.geometry, shockPool.material, MAX_SHOCKWAVES]}
        frustumCulled={false}
        raycast={() => null}
      />
      <instancedMesh
        ref={flashMeshRef}
        args={[flashPool.geometry, flashPool.material, MAX_FLASHES]}
        frustumCulled={false}
        raycast={() => null}
      />
    </group>
  );
}
