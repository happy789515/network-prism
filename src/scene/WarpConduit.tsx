import { useEffect, useMemo, useRef } from 'react';
import { useFrame } from '@react-three/fiber';
import * as THREE from 'three';
import { LOCAL_HOST_ID, type HostConnectionHealth, type HostInfoDto } from '../types/network';
import { sceneBuffer } from '../store/ringBuffer';
import { usePrismStore } from '../store/usePrismStore';
import { useSettingsStore } from '../store/useSettingsStore';

/** Shared origin tuple for `My PC` (`local`) at `(0, 0, 0)`. */
export const LOCAL_ORIGIN_TUPLE: readonly [number, number, number] = [0, 0, 0];

/**
 * Shared HDR prism color palette for file transfer VFX (Option 1):
 * - Upload (`My PC -> Remote Host`): Electric Cyan (#00F0FF) -> Emerald (#34D399), ~2.4x HDR
 * - Download (`Remote Host -> My PC`): Solar Gold (#FACC15) -> Neon Magenta (#E879F9), ~2.5x HDR
 * - Failure / Cancel: Coral Red (#FB7185), ~2.5x HDR
 */
export const TRANSFER_UPLOAD_COLOR_A = new THREE.Color('#00F0FF');
export const TRANSFER_UPLOAD_COLOR_B = new THREE.Color('#34D399');
export const TRANSFER_DOWNLOAD_COLOR_A = new THREE.Color('#FACC15');
export const TRANSFER_DOWNLOAD_COLOR_B = new THREE.Color('#E879F9');
export const TRANSFER_ERROR_COLOR = new THREE.Color('#FB7185');

export const TRANSFER_UPLOAD_HDR_A = new THREE.Color('#00F0FF').multiplyScalar(2.4);
export const TRANSFER_UPLOAD_HDR_B = new THREE.Color('#34D399').multiplyScalar(2.35);
export const TRANSFER_DOWNLOAD_HDR_A = new THREE.Color('#FACC15').multiplyScalar(2.5);
export const TRANSFER_DOWNLOAD_HDR_B = new THREE.Color('#E879F9').multiplyScalar(2.45);
export const TRANSFER_ERROR_HDR = new THREE.Color('#FB7185').multiplyScalar(2.5);

/**
 * Computes the arc height for a quantum warp conduit connecting two galaxy origins.
 */
export function computeWarpConduitArcHeight(
  origin: readonly [number, number, number],
  target: readonly [number, number, number],
): number {
  const dist = Math.hypot(
    target[0] - origin[0],
    target[1] - origin[1],
    target[2] - origin[2],
  );
  return Math.min(54, Math.max(22, dist * 0.14));
}

/**
 * Evaluates a point along the exact Quadratic Bezier centerline of a WarpConduit
 * between `origin` (`t = 0`) and `target` (`t = 1`) with Zero-GC allocation.
 */
export function sampleWarpConduitPoint(
  origin: readonly [number, number, number],
  target: readonly [number, number, number],
  t: number,
  out: THREE.Vector3,
): THREE.Vector3 {
  const omt = 1 - t;
  const arcHeight = computeWarpConduitArcHeight(origin, target);
  const cx = (origin[0] + target[0]) * 0.5;
  const cy = (origin[1] + target[1]) * 0.5 + arcHeight;
  const cz = (origin[2] + target[2]) * 0.5;
  const a = omt * omt;
  const b = 2 * omt * t;
  const c = t * t;
  return out.set(
    a * origin[0] + b * cx + c * target[0],
    a * origin[1] + b * cy + c * target[1],
    a * origin[2] + b * cz + c * target[2],
  );
}

/**
 * Evaluates the unit tangent vector along the exact Quadratic Bezier centerline of a
 * WarpConduit from `origin` toward `target` at parameter `t` with Zero-GC allocation.
 */
export function sampleWarpConduitTangent(
  origin: readonly [number, number, number],
  target: readonly [number, number, number],
  t: number,
  out: THREE.Vector3,
): THREE.Vector3 {
  const omt = 1 - t;
  const arcHeight = computeWarpConduitArcHeight(origin, target);
  const cx = (origin[0] + target[0]) * 0.5;
  const cy = (origin[1] + target[1]) * 0.5 + arcHeight;
  const cz = (origin[2] + target[2]) * 0.5;
  const tx = 2 * omt * (cx - origin[0]) + 2 * t * (target[0] - cx);
  const ty = 2 * omt * (cy - origin[1]) + 2 * t * (target[1] - cy);
  const tz = 2 * omt * (cz - origin[2]) + 2 * t * (target[2] - cz);
  const len = Math.hypot(tx, ty, tz);
  if (len > 1e-5) {
    return out.set(tx / len, ty / len, tz / len);
  }
  return out.set(0, 0, 1);
}

const CONDUIT_VERTEX_SHADER = /* glsl */ `
  uniform float uTransferBoost;

  varying vec2 vUv;
  varying vec3 vNormal;
  varying vec3 vViewDir;

  void main() {
    vUv = uv;
    // Gently swell tube radius along surface normal during active file transfers (Zero geometry rebuild)
    vec3 displaced = position + normal * (0.30 * uTransferBoost);
    vec4 mvPos = modelViewMatrix * vec4(displaced, 1.0);
    vNormal = normalize(normalMatrix * normal);
    vViewDir = normalize(-mvPos.xyz);
    gl_Position = projectionMatrix * mvPos;
  }
`;

const CONDUIT_FRAGMENT_SHADER = /* glsl */ `
  uniform float uTime;
  uniform float uViewOpacity;
  uniform float uState;          // 0.0 = offline, 1.0 = connected, 2.0 = connecting, 3.0 = simulated, 4.0 = error/auth-failed
  uniform float uFlowDir;        // 0.0 = idle heartbeat, +1.0 = upload (local -> remote), -1.0 = download (remote -> local)
  uniform float uFlowSpeed;
  uniform float uTransferBoost;  // 0.0 = idle, 1.0 = full active file transfer intensity
  uniform float uBidirectional;  // 0.0 = single direction, 1.0 = concurrent upload & download
  uniform vec3 uColorPrimary;
  uniform vec3 uColorPulse;
  uniform vec3 uTransferColorA;
  uniform vec3 uTransferColorB;
  uniform vec3 uAltTransferColorA;
  uniform vec3 uAltTransferColorB;

  varying vec2 vUv;
  varying vec3 vNormal;
  varying vec3 vViewDir;

  void main() {
    float t = vUv.x;
    float radialU = vUv.y;

    // Smoothly blend into both CoreStar coronas at endpoints
    float endFade = smoothstep(0.0, 0.065, t) * smoothstep(1.0, 0.935, t);

    // Soft cylindrical core-to-rim falloff
    float rim = abs(dot(normalize(vNormal), normalize(vViewDir)));
    float coreProfile = pow(clamp(rim, 0.0, 1.0), 1.25);

    // 1. Baseline idle tether pattern
    float idlePattern = 1.0;
    float idlePulse = 0.0;
    float idleBaseAlpha = 0.0;

    if (uState > 0.5 && uState < 1.5) {
      float waveFwd = pow(max(0.0, sin((t * 3.0 - uTime * 0.24) * 6.2831853)), 8.0);
      float waveRev = pow(max(0.0, sin((t * 3.0 + uTime * 0.20) * 6.2831853)), 10.0);
      idlePulse = max(waveFwd, waveRev * 0.65);
      idleBaseAlpha = 0.22;
    } else if (uState >= 1.5 && uState < 2.5) {
      float dash = smoothstep(0.35, 0.65, sin((t * 16.0 - uTime * 2.4) * 6.2831853) * 0.5 + 0.5);
      float sweep = pow(max(0.0, sin((t - uTime * 0.6) * 6.2831853)), 4.0);
      idlePattern = 0.2 + 0.8 * dash;
      idlePulse = sweep * 0.85;
      idleBaseAlpha = 0.28;
    } else if (uState >= 2.5 && uState < 3.5) {
      float dash = smoothstep(0.4, 0.65, sin((t * 22.0 - uTime * 0.5) * 6.2831853) * 0.5 + 0.5);
      idlePattern = 0.25 + 0.75 * dash;
      idlePulse = 0.25 * pow(max(0.0, sin((t * 2.0 - uTime * 0.2) * 6.2831853)), 6.0);
      idleBaseAlpha = 0.16;
    } else if (uState >= 3.5) {
      float dash = step(0.45, fract(t * 14.0));
      float warnBlink = 0.45 + 0.55 * sin(uTime * 3.8);
      idlePattern = dash * warnBlink;
      idleBaseAlpha = 0.22;
    }

    vec3 idleCol = mix(uColorPrimary, uColorPulse, clamp(idlePulse * 0.85, 0.0, 1.0));
    float idleIntensity = 0.78 + idlePulse * 0.52;
    float idleAlpha = idlePattern * (idleBaseAlpha + idlePulse * 0.36);

    // 2. Energized Quantum Transfer Conduit stream (active for Connected, Demo, AND SFTP fallback)
    float dirSign = uFlowDir >= 0.0 ? 1.0 : -1.0;
    float primaryPhase = fract(t * 7.5 - uTime * uFlowSpeed * dirSign);
    float primaryWave = pow(
      smoothstep(0.0, 0.22, primaryPhase) * smoothstep(0.78, 0.22, primaryPhase),
      1.45
    );
    // Subtle helical energy striations wrapping along the conduit wall
    float helix = 0.5 + 0.5 * sin((t * 24.0 - uTime * uFlowSpeed * 2.2 * dirSign + radialU * 2.0) * 6.2831853);
    float helixBand = smoothstep(0.32, 0.88, helix);

    float gradT = clamp(0.18 + 0.64 * (dirSign > 0.0 ? t : (1.0 - t)) + primaryWave * 0.2, 0.0, 1.0);
    vec3 transferCol = mix(uTransferColorA, uTransferColorB, gradT);

    // Optional counter-flowing stream if both upload and download run simultaneously
    float revWave = 0.0;
    if (uBidirectional > 0.01) {
      float revPhase = fract(t * 6.5 + uTime * uFlowSpeed * 0.92 * dirSign);
      revWave = pow(
        smoothstep(0.0, 0.24, revPhase) * smoothstep(0.76, 0.24, revPhase),
        1.55
      ) * uBidirectional;
      vec3 altCol = mix(uAltTransferColorA, uAltTransferColorB, 1.0 - gradT);
      transferCol = mix(transferCol, altCol, clamp(revWave * 0.85, 0.0, 0.75));
    }

    float combinedWave = clamp(max(primaryWave, revWave), 0.0, 1.0);
    // Bright white-hot plasma core filament along tube center during transfer
    float hotFilament = pow(clamp(rim, 0.0, 1.0), 3.4) * (0.45 + 0.55 * combinedWave);
    vec3 transferHdr = transferCol * (1.28 + combinedWave * 1.05 + helixBand * 0.28)
                     + vec3(1.15, 1.25, 1.35) * hotFilament * 0.75;
    float transferAlpha = 0.34 + combinedWave * 0.42 + helixBand * 0.14;

    // 3. Blend idle <-> energized transfer state smoothly
    vec3 finalRgb = mix(idleCol * idleIntensity, transferHdr, uTransferBoost);
    float finalAlpha = mix(idleAlpha, transferAlpha, uTransferBoost) * endFade * coreProfile * uViewOpacity;

    if (finalAlpha < 0.004) discard;
    gl_FragColor = vec4(finalRgb, clamp(finalAlpha, 0.0, 0.96));
  }
`;

function resolveConduitStyle(host: HostInfoDto): {
  visible: boolean;
  stateCode: number;
  primaryHex: string;
  pulseHex: string;
  flowSpeed: number;
} {
  const health: HostConnectionHealth = host.health;
  if (health === 'disconnected') {
    return {
      visible: false,
      stateCode: 0,
      primaryHex: '#38bdf8',
      pulseHex: '#67e8f9',
      flowSpeed: 0.2,
    };
  }
  if (health === 'connecting') {
    return {
      visible: true,
      stateCode: 2.0,
      primaryHex: '#38bdf8',
      pulseHex: '#bae6fd',
      flowSpeed: 0.65,
    };
  }
  if (health === 'simulated' || host.isDemo) {
    return {
      visible: true,
      stateCode: 3.0,
      primaryHex: '#38bdf8',
      pulseHex: '#7dd3fc',
      flowSpeed: 0.16,
    };
  }
  if (health === 'auth-failed' || health === 'error') {
    return {
      visible: true,
      stateCode: 4.0,
      primaryHex: health === 'auth-failed' ? '#fbbf24' : '#fb7185',
      pulseHex: '#fecdd3',
      flowSpeed: 0.2,
    };
  }
  // Connected (real host)
  if (host.transport === 'ssh-tunnel') {
    return {
      visible: true,
      stateCode: 1.0,
      primaryHex: '#818cf8',
      pulseHex: '#c084fc',
      flowSpeed: 0.22,
    };
  }
  return {
    visible: true,
    stateCode: 1.0,
    primaryHex: '#22d3ee',
    pulseHex: '#34d399',
    flowSpeed: 0.24,
  };
}

// Module-scope scratch vectors/colors for Zero-GC useFrame updates
const _ringBaseColor = new THREE.Color();
const _ringTargetColor = new THREE.Color();
const _curveMid = new THREE.Vector3();

interface ConduitMeshProps {
  host: HostInfoDto;
}

function SingleWarpConduit({ host }: ConduitMeshProps): JSX.Element | null {
  const style = resolveConduitStyle(host);
  const groupRef = useRef<THREE.Group>(null);
  const ringRef = useRef<THREE.Mesh>(null);
  const viewOpacityRef = useRef(1.0);
  const transferBoostRef = useRef(0.0);
  const flowDirRef = useRef(1.0);
  const flowSpeedRef = useRef(style.flowSpeed);
  const bidirRef = useRef(0.0);

  const originKey = `${host.galaxyOrigin[0].toFixed(2)},${host.galaxyOrigin[1].toFixed(2)},${host.galaxyOrigin[2].toFixed(2)}`;

  const geometry = useMemo(() => {
    const [gx, gy, gz] = host.galaxyOrigin;
    const arcHeight = computeWarpConduitArcHeight(LOCAL_ORIGIN_TUPLE, host.galaxyOrigin);
    const start = new THREE.Vector3(0, 0, 0);
    _curveMid.set(gx * 0.5, gy * 0.5 + arcHeight, gz * 0.5);
    const mid = _curveMid.clone();
    const end = new THREE.Vector3(gx, gy, gz);
    const curve = new THREE.QuadraticBezierCurve3(start, mid, end);
    return new THREE.TubeGeometry(curve, 64, 0.36, 10, false);
  }, [originKey]);

  const material = useMemo(() => {
    return new THREE.ShaderMaterial({
      vertexShader: CONDUIT_VERTEX_SHADER,
      fragmentShader: CONDUIT_FRAGMENT_SHADER,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      toneMapped: false,
      uniforms: {
        uTime: { value: 0 },
        uViewOpacity: { value: 1.0 },
        uState: { value: style.stateCode },
        uFlowDir: { value: 1.0 },
        uFlowSpeed: { value: style.flowSpeed },
        uTransferBoost: { value: 0.0 },
        uBidirectional: { value: 0.0 },
        uColorPrimary: { value: new THREE.Color(style.primaryHex) },
        uColorPulse: { value: new THREE.Color(style.pulseHex) },
        uTransferColorA: { value: TRANSFER_UPLOAD_COLOR_A.clone() },
        uTransferColorB: { value: TRANSFER_UPLOAD_COLOR_B.clone() },
        uAltTransferColorA: { value: TRANSFER_DOWNLOAD_COLOR_A.clone() },
        uAltTransferColorB: { value: TRANSFER_DOWNLOAD_COLOR_B.clone() },
      },
    });
  }, []);

  useEffect(() => {
    material.uniforms.uState.value = style.stateCode;
    (material.uniforms.uColorPrimary.value as THREE.Color).set(style.primaryHex);
    (material.uniforms.uColorPulse.value as THREE.Color).set(style.pulseHex);
  }, [material, style.stateCode, style.primaryHex, style.pulseHex]);

  useEffect(() => {
    return () => {
      geometry.dispose();
    };
  }, [geometry]);

  useEffect(() => {
    return () => {
      material.dispose();
    };
  }, [material]);

  useFrame((_, rawDelta) => {
    const dt = Math.min(rawDelta, 0.05);
    const simTime = sceneBuffer.cosmosTimeSec;

    // Scan active file transfers on this host conduit (Zero-GC)
    let uploadBytesPerSec = 0;
    let downloadBytesPerSec = 0;
    let hasUpload = false;
    let hasDownload = false;
    let verifyingOnly = true;

    const vfxEnabled = useSettingsStore.getState().transferVfxEnabled;
    const transfers = vfxEnabled ? sceneBuffer.activeTransfers : null;
    if (transfers && transfers.size > 0) {
      for (const tr of transfers.values()) {
        if (tr.hostId !== host.hostId) continue;
        if (
          tr.status !== 'queued' &&
          tr.status !== 'transferring' &&
          tr.status !== 'verifying'
        ) {
          continue;
        }
        if (tr.status !== 'verifying') {
          verifyingOnly = false;
        }
        if (tr.direction === 'upload') {
          hasUpload = true;
          uploadBytesPerSec += tr.bytesPerSec;
        } else {
          hasDownload = true;
          downloadBytesPerSec += tr.bytesPerSec;
        }
      }
    }

    const hasActiveTransfer = hasUpload || hasDownload;
    const totalThroughput = uploadBytesPerSec + downloadBytesPerSec;
    const targetBoost = hasActiveTransfer ? (verifyingOnly ? 0.72 : 1.0) : 0.0;
    transferBoostRef.current = THREE.MathUtils.damp(
      transferBoostRef.current,
      targetBoost,
      5.5,
      dt,
    );

    // Show conduit if normally visible OR energized by an active/fading transfer (e.g. SFTP fallback)
    const shouldRender = style.visible || transferBoostRef.current > 0.008;
    if (groupRef.current) {
      groupRef.current.visible = shouldRender;
    }
    if (!shouldRender) return;

    // Direction & color palette selection
    const uploadDominant =
      hasUpload && (!hasDownload || uploadBytesPerSec >= downloadBytesPerSec);
    if (hasActiveTransfer) {
      const desiredDir = uploadDominant ? 1.0 : -1.0;
      flowDirRef.current = desiredDir;

      const uColA = material.uniforms.uTransferColorA.value as THREE.Color;
      const uColB = material.uniforms.uTransferColorB.value as THREE.Color;
      const uAltA = material.uniforms.uAltTransferColorA.value as THREE.Color;
      const uAltB = material.uniforms.uAltTransferColorB.value as THREE.Color;

      if (uploadDominant) {
        uColA.copy(TRANSFER_UPLOAD_COLOR_A);
        uColB.copy(TRANSFER_UPLOAD_COLOR_B);
        uAltA.copy(TRANSFER_DOWNLOAD_COLOR_A);
        uAltB.copy(TRANSFER_DOWNLOAD_COLOR_B);
      } else {
        uColA.copy(TRANSFER_DOWNLOAD_COLOR_A);
        uColB.copy(TRANSFER_DOWNLOAD_COLOR_B);
        uAltA.copy(TRANSFER_UPLOAD_COLOR_A);
        uAltB.copy(TRANSFER_UPLOAD_COLOR_B);
      }
    }

    const targetBidir = hasUpload && hasDownload ? 1.0 : 0.0;
    bidirRef.current = THREE.MathUtils.damp(bidirRef.current, targetBidir, 5.0, dt);

    // Throughput-responsive flow velocity
    const throughputNorm = Math.min(Math.log10(1 + totalThroughput) / 8.0, 1.0);
    const targetSpeed = hasActiveTransfer
      ? (verifyingOnly ? 0.55 : 0.72 + throughputNorm * 1.45)
      : style.flowSpeed;
    flowSpeedRef.current = THREE.MathUtils.damp(flowSpeedRef.current, targetSpeed, 4.5, dt);

    // Keep transfer beam vividly visible even in 'galaxy' view mode (0.16 -> 0.72..0.84)
    const isRelevantGalaxy =
      sceneBuffer.activeHostId === LOCAL_HOST_ID ||
      sceneBuffer.activeHostId === host.hostId;
    const idleViewOpacity = sceneBuffer.viewMode === 'universe' ? 1.0 : 0.16;
    const transferViewOpacity =
      sceneBuffer.viewMode === 'universe'
        ? 1.0
        : isRelevantGalaxy
          ? 0.84
          : 0.68;
    const targetViewOpacity = THREE.MathUtils.lerp(
      idleViewOpacity,
      transferViewOpacity,
      transferBoostRef.current,
    );
    viewOpacityRef.current = THREE.MathUtils.damp(
      viewOpacityRef.current,
      targetViewOpacity,
      5.0,
      dt,
    );

    material.uniforms.uTime.value = simTime;
    material.uniforms.uViewOpacity.value = viewOpacityRef.current;
    material.uniforms.uFlowDir.value = flowDirRef.current;
    material.uniforms.uFlowSpeed.value = flowSpeedRef.current;
    material.uniforms.uTransferBoost.value = transferBoostRef.current;
    material.uniforms.uBidirectional.value = bidirRef.current;

    if (ringRef.current) {
      const showRing =
        style.stateCode === 1.0 ||
        style.stateCode === 2.0 ||
        transferBoostRef.current > 0.02;
      ringRef.current.visible = showRing;
      if (showRing) {
        const spinBoost = 1.0 + transferBoostRef.current * 2.2;
        ringRef.current.rotation.z = simTime * 0.45 * spinBoost;
        ringRef.current.rotation.x =
          Math.PI * 0.5 + Math.sin(simTime * 0.4) * 0.14;
        const ringMat = ringRef.current.material as THREE.MeshBasicMaterial;
        const baseRingOpacity = style.stateCode === 1.0 ? 0.42 : 0.2;
        ringMat.opacity =
          THREE.MathUtils.lerp(baseRingOpacity, 0.78, transferBoostRef.current) *
          viewOpacityRef.current;

        _ringBaseColor.set(style.pulseHex);
        _ringTargetColor.copy(
          flowDirRef.current >= 0 ? TRANSFER_UPLOAD_COLOR_A : TRANSFER_DOWNLOAD_COLOR_A,
        );
        ringMat.color
          .copy(_ringBaseColor)
          .lerp(_ringTargetColor, transferBoostRef.current)
          .multiplyScalar(1.0 + transferBoostRef.current * 0.85);
      }
    }
  });

  const dist = Math.hypot(
    host.galaxyOrigin[0],
    host.galaxyOrigin[1],
    host.galaxyOrigin[2],
  );
  if (dist < 1) return null;

  return (
    <group ref={groupRef} visible={style.visible}>
      <mesh geometry={geometry} material={material} frustumCulled={false} raycast={() => null} />
      <mesh
        ref={ringRef}
        position={[host.galaxyOrigin[0], host.galaxyOrigin[1], host.galaxyOrigin[2]]}
        rotation={[Math.PI * 0.5, 0, 0]}
        visible={style.stateCode === 1.0 || style.stateCode === 2.0}
        raycast={() => null}
      >
        <ringGeometry args={[5.45, 5.9, 48]} />
        <meshBasicMaterial
          color={style.pulseHex}
          transparent
          opacity={0.4}
          side={THREE.DoubleSide}
          depthWrite={false}
          blending={THREE.AdditiveBlending}
          toneMapped={false}
        />
      </mesh>
    </group>
  );
}

/**
 * Renders quantum warp conduits between My PC (`(0,0,0)`) and remote galaxies,
 * energizing with direction-aware HDR prism streams during active file transfers.
 */
export function WarpConduit(): JSX.Element {
  const hosts = usePrismStore((s) => s.hosts);

  const remoteHosts = useMemo(
    () => hosts.filter((h) => h.hostId !== LOCAL_HOST_ID),
    [hosts],
  );

  return (
    <group name="warp-conduits">
      {remoteHosts.map((host) => (
        <SingleWarpConduit key={host.hostId} host={host} />
      ))}
    </group>
  );
}
