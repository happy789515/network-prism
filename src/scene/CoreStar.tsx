import { useEffect, useMemo, useRef } from 'react';
import { useFrame } from '@react-three/fiber';
import { Html } from '@react-three/drei';
import * as THREE from 'three';
import {
  LOCAL_HOST_ID,
  type HostConnectionHealth,
  type HostInfoDto,
} from '../types/network';
import { sceneBuffer } from '../store/ringBuffer';
import { usePrismStore } from '../store/usePrismStore';
import { useSettingsStore } from '../store/useSettingsStore';
import {
  clearHoverTarget,
  hoverLiveState,
  setHoverTarget,
  updateHoverLiveTransform,
} from './hoverTargetState';

const REFERENCE_ORBIT_RADII = [8, 12, 16] as const;

const CORE_VERTEX_SHADER = /* glsl */ `
  varying vec3 vNormal;
  varying vec3 vViewDir;
  varying vec3 vLocalPos;

  void main() {
    vLocalPos = position;
    vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
    vNormal = normalize(normalMatrix * normal);
    vViewDir = normalize(-mvPos.xyz);
    gl_Position = projectionMatrix * mvPos;
  }
`;

const CORE_FRAGMENT_SHADER = /* glsl */ `
  uniform float uTime;
  uniform float uPulse;
  uniform float uHighlight;
  uniform vec3 uTintInner;
  uniform vec3 uTintCore;
  uniform vec3 uTintRim;

  varying vec3 vNormal;
  varying vec3 vViewDir;
  varying vec3 vLocalPos;

  void main() {
    vec3 n = normalize(vNormal);
    vec3 v = normalize(vViewDir);
    float ndotv = clamp(dot(n, v), 0.0, 1.0);
    float fresnel = pow(1.0 - ndotv, 2.2);

    // Animated solar plasma interference waves
    float waveA = sin(vLocalPos.x * 3.1 + uTime * 1.6)
                * cos(vLocalPos.y * 2.9 - uTime * 1.2)
                * sin(vLocalPos.z * 3.3 + uTime * 1.4);
    float waveB = sin((vLocalPos.x + vLocalPos.y) * 5.2 - uTime * 2.4) * 0.5 + 0.5;
    float plasma = clamp(0.5 + 0.35 * waveA + 0.25 * waveB, 0.0, 1.0);

    vec3 baseColor = mix(uTintCore, uTintInner, plasma * 0.7 + ndotv * 0.3);
    vec3 finalColor = mix(baseColor, uTintRim, fresnel * 0.65);

    float intensity = (0.95 + uPulse * 0.45 + fresnel * 0.55) * uHighlight;
    gl_FragColor = vec4(finalColor * intensity, 1.0);
  }
`;

const CORONA_VERTEX_SHADER = /* glsl */ `
  varying vec3 vNormal;
  varying vec3 vViewDir;

  void main() {
    vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
    vNormal = normalize(normalMatrix * normal);
    vViewDir = normalize(-mvPos.xyz);
    gl_Position = projectionMatrix * mvPos;
  }
`;

const CORONA_FRAGMENT_SHADER = /* glsl */ `
  uniform float uTime;
  uniform float uPulse;
  uniform float uHighlight;
  uniform vec3 uCoronaColor;

  varying vec3 vNormal;
  varying vec3 vViewDir;

  void main() {
    vec3 n = normalize(vNormal);
    vec3 v = normalize(vViewDir);
    float rim = 1.0 - abs(dot(n, v));
    float aura = pow(clamp(rim, 0.0, 1.0), 3.0);
    float shimmer = 0.9 + 0.1 * sin(uTime * 2.8);

    float alpha = aura * (0.42 + uPulse * 0.24) * shimmer * uHighlight;
    gl_FragColor = vec4(uCoronaColor * (1.2 + uPulse * 0.4), clamp(alpha, 0.0, 0.85));
  }
`;

const CHRONO_RING_VERTEX_SHADER = /* glsl */ `
  varying vec2 vLocalPos;

  void main() {
    vLocalPos = position.xy;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const CHRONO_DIAL_FRAGMENT_SHADER = /* glsl */ `
  uniform float uTime;
  uniform float uMix;
  uniform float uPaused;
  uniform float uSeekPulse;

  varying vec2 vLocalPos;

  void main() {
    if (uMix <= 0.005) discard;

    float r = length(vLocalPos);
    float radial = clamp((r - 3.95) / 0.60, 0.0, 1.0);
    float angle = atan(vLocalPos.y, vLocalPos.x) - uTime * 0.24;
    float normAngle = fract(angle / 6.28318530718);

    // 60 fine second ticks
    float phase60 = abs(fract(normAngle * 60.0) - 0.5) * 2.0;
    float fineTicks = (1.0 - smoothstep(0.14, 0.28, phase60))
                    * smoothstep(0.16, 0.24, radial)
                    * (1.0 - smoothstep(0.54, 0.64, radial));

    // 12 cardinal ticks & outer cardinal arcs
    float phase12 = abs(fract(normAngle * 12.0) - 0.5) * 2.0;
    float majorTicks = (1.0 - smoothstep(0.08, 0.18, phase12))
                     * smoothstep(0.08, 0.16, radial)
                     * (1.0 - smoothstep(0.84, 0.92, radial));
    float cardinalArcs = smoothstep(0.16, 0.30, phase12)
                       * (1.0 - smoothstep(0.72, 0.86, phase12))
                       * smoothstep(0.72, 0.80, radial)
                       * (1.0 - smoothstep(0.88, 0.94, radial));

    float innerBorder = exp(-pow((radial - 0.08) * 16.0, 2.0)) * 0.65;
    float outerBorder = exp(-pow((radial - 0.92) * 16.0, 2.0)) * 0.85;

    // Sweeping seek pulse wave
    float sweepProgress = 1.0 - uSeekPulse;
    float radialRipple = exp(-pow((radial - sweepProgress) * 6.0, 2.0));
    float angDiff = abs(fract(normAngle - sweepProgress * 1.15) - 0.5) * 2.0;
    float angularSweep = exp(-angDiff * 6.5);
    float seekFlash = uSeekPulse * (radialRipple * 1.1 + angularSweep * 0.95);

    vec3 chronosViolet = vec3(1.18, 0.48, 2.15);
    vec3 temporalAmber = vec3(2.15, 1.18, 0.12);
    vec3 baseTint = mix(chronosViolet, temporalAmber, uPaused);
    vec3 pulseTint = mix(vec3(1.9, 1.3, 2.9), vec3(2.9, 2.0, 0.7), uPaused);

    float dialMask = fineTicks * 0.55 + majorTicks * 1.15 + cardinalArcs * 0.9 + innerBorder + outerBorder;
    float edgeSoft = smoothstep(0.0, 0.06, radial) * (1.0 - smoothstep(0.94, 1.0, radial));
    float alpha = clamp((dialMask + seekFlash * 0.9) * edgeSoft * uMix, 0.0, 1.0);
    if (alpha <= 0.002) discard;

    vec3 hdr = baseTint * (dialMask * 1.15 + 0.18) + pulseTint * seekFlash;
    gl_FragColor = vec4(hdr * uMix, alpha);
  }
`;

const CHRONO_INNER_FRAGMENT_SHADER = /* glsl */ `
  uniform float uTime;
  uniform float uMix;
  uniform float uPaused;

  varying vec2 vLocalPos;

  void main() {
    if (uMix <= 0.005) discard;

    float r = length(vLocalPos);
    float radial = clamp((r - 3.45) / 0.17, 0.0, 1.0);
    float angle = atan(vLocalPos.y, vLocalPos.x);
    float normAngle = fract(angle / 6.28318530718);

    // 4 sleek orbital arc segments for visible counter-rotation
    float segPhase = abs(fract(normAngle * 4.0) - 0.5) * 2.0;
    float arcMask = 0.28 + 0.72 * (1.0 - smoothstep(0.55, 0.85, segPhase));
    float radialGlow = sin(radial * 3.14159265);
    float pulse = 0.88 + 0.12 * sin(uTime * 3.2);

    vec3 chronosViolet = vec3(1.05, 0.42, 1.95);
    vec3 temporalAmber = vec3(1.95, 1.08, 0.14);
    vec3 tint = mix(chronosViolet, temporalAmber, uPaused);

    float alpha = clamp(radialGlow * arcMask * 0.72 * uMix, 0.0, 1.0);
    if (alpha <= 0.002) discard;

    gl_FragColor = vec4(tint * pulse * uMix, alpha);
  }
`;

const TRANSFER_RING_INNER_RADIUS = 4.68;
const TRANSFER_RING_OUTER_RADIUS = 5.28;

const TRANSFER_PROGRESS_FRAGMENT_SHADER = /* glsl */ `
  uniform float uTime;
  uniform float uMix;
  uniform float uProgress;
  uniform float uVerifying;
  uniform vec3 uColorA;
  uniform vec3 uColorB;

  varying vec2 vLocalPos;

  void main() {
    if (uMix <= 0.004) discard;

    float r = length(vLocalPos);
    float radial = clamp((r - 4.68) / 0.60, 0.0, 1.0);
    float edgeSoft = smoothstep(0.0, 0.08, radial) * (1.0 - smoothstep(0.92, 1.0, radial));

    // Start 0% at front (+Z when rotated PI/2 around X -> angle = PI/2) and sweep clockwise
    float angle = atan(vLocalPos.y, vLocalPos.x) - 1.57079632679;
    float normAngle = fract(angle / 6.28318530718);

    // 48 subtle orbital capacity ticks around full 360 deg
    float phase48 = abs(fract(normAngle * 48.0) - 0.5) * 2.0;
    float trackTicks = (1.0 - smoothstep(0.22, 0.42, phase48))
                     * smoothstep(0.18, 0.30, radial)
                     * (1.0 - smoothstep(0.70, 0.82, radial));
    float innerRail = exp(-pow((radial - 0.12) * 18.0, 2.0)) * 0.52;
    float outerRail = exp(-pow((radial - 0.88) * 18.0, 2.0)) * 0.62;
    float trackMask = (trackTicks * 0.32 + innerRail * 0.45 + outerRail * 0.45);

    // Active filled progress arc (0 -> uProgress), closing seamlessly at 100%
    float clampedProg = clamp(uProgress, 0.0, 1.0);
    float rawArcFill = (1.0 - smoothstep(max(0.0, clampedProg - 0.014), clampedProg + 0.004, normAngle))
                     * step(0.001, clampedProg);
    float arcFill = mix(rawArcFill, 1.0, smoothstep(0.985, 0.999, clampedProg));
    float bandCore = smoothstep(0.16, 0.36, radial) * (1.0 - smoothstep(0.64, 0.84, radial));
    float bandGlow = sin(radial * 3.14159265);

    // Travelling energy shimmer along the filled portion
    float travelWave = 0.78 + 0.28 * sin((normAngle * 14.0 - uTime * 2.6) * 6.2831853);
    float filledBand = arcFill * (bandCore * 1.15 + bandGlow * 0.48) * travelWave;

    // Bright comet tip right at the progress head
    float tipDist = abs(normAngle - clampedProg);
    tipDist = min(tipDist, 1.0 - tipDist);
    float tipGlow = exp(-pow(tipDist * 38.0, 2.0))
                  * bandGlow
                  * step(0.005, clampedProg)
                  * (1.0 - smoothstep(0.985, 1.0, clampedProg) * 0.5);

    // Verifying (SHA-256) twin orbital scanner sweep
    float scanAngleA = fract(normAngle - uTime * 0.95);
    float scanDistA = min(scanAngleA, 1.0 - scanAngleA);
    float scanAngleB = fract(normAngle - uTime * 0.95 + 0.5);
    float scanDistB = min(scanAngleB, 1.0 - scanAngleB);
    float verifySweep = uVerifying
                      * (exp(-scanDistA * 18.0) + exp(-scanDistB * 18.0))
                      * bandGlow * 1.15;

    vec3 arcGrad = mix(uColorA, uColorB, clamp(normAngle / max(clampedProg, 0.05), 0.0, 1.0));
    vec3 trackColor = mix(uColorA, uColorB, 0.35) * 0.42;
    vec3 tipColor = vec3(2.4, 2.5, 2.7);

    vec3 hdr = trackColor * trackMask
             + arcGrad * filledBand
             + tipColor * tipGlow * 1.25
             + mix(uColorB, tipColor, 0.45) * verifySweep;

    float alpha = clamp((trackMask * 0.48 + filledBand * 0.85 + tipGlow * 0.95 + verifySweep * 0.75) * edgeSoft * uMix, 0.0, 1.0);
    if (alpha <= 0.003) discard;

    gl_FragColor = vec4(hdr * uMix, alpha);
  }
`;

interface GalaxyTheme {
  inner: [number, number, number];
  core: [number, number, number];
  rim: [number, number, number];
  corona: [number, number, number];
  ringColor: string;
  reticleSelected: string;
  reticleHover: string;
  dimmed: boolean;
}

function getGalaxyTheme(host: HostInfoDto): GalaxyTheme {
  const isOffline =
    host.health === 'disconnected' ||
    host.health === 'error' ||
    host.health === 'auth-failed';

  if (isOffline) {
    return {
      inner: [0.55, 0.65, 0.82],
      core: [0.28, 0.36, 0.48],
      rim: [0.4, 0.5, 0.66],
      corona: [0.25, 0.34, 0.46],
      ringColor: '#475569',
      reticleSelected: '#94a3b8',
      reticleHover: '#64748b',
      dimmed: true,
    };
  }

  if (host.hostId === LOCAL_HOST_ID) {
    return {
      inner: [1.15, 1.85, 2.45],
      core: [0.05, 1.45, 2.25],
      rim: [0.45, 0.85, 2.55],
      corona: [0.08, 1.35, 2.15],
      ringColor: '#38bdf8',
      reticleSelected: '#00F0FF',
      reticleHover: '#7dd3fc',
      dimmed: false,
    };
  }

  if (host.os === 'linux') {
    return {
      inner: [1.15, 2.35, 1.75],
      core: [0.08, 1.95, 1.22],
      rim: [0.25, 2.35, 1.65],
      corona: [0.12, 1.85, 1.15],
      ringColor: '#34d399',
      reticleSelected: '#10b981',
      reticleHover: '#6ee7b7',
      dimmed: false,
    };
  }

  // Remote Windows -> Electric Sky
  return {
    inner: [1.25, 1.85, 2.55],
    core: [0.18, 1.18, 2.45],
    rim: [0.42, 0.72, 2.55],
    corona: [0.22, 1.15, 2.35],
    ringColor: '#60a5fa',
    reticleSelected: '#38bdf8',
    reticleHover: '#93c5fd',
    dimmed: false,
  };
}

function getHealthDotClass(health: HostConnectionHealth): string {
  switch (health) {
    case 'connected':
      return 'bg-emerald-400 shadow-[0_0_6px_#34d399]';
    case 'simulated':
      return 'bg-cyan-400 shadow-[0_0_6px_#22d3ee]';
    case 'connecting':
      return 'bg-amber-400 shadow-[0_0_6px_#fbbf24] animate-pulse';
    case 'auth-failed':
    case 'error':
      return 'bg-rose-400 shadow-[0_0_6px_#fb7185]';
    case 'disconnected':
    default:
      return 'bg-slate-500';
  }
}

interface GalaxyCoreStarProps {
  host: HostInfoDto;
  sphereGeometry: THREE.SphereGeometry;
  hitSphereGeometry: THREE.SphereGeometry;
  hitMaterial: THREE.MeshBasicMaterial;
  coronaGeometry: THREE.SphereGeometry;
  reticleGeometry: THREE.RingGeometry;
  transferRingGeometry: THREE.RingGeometry;
  referenceRingGeometries: THREE.TorusGeometry[];
}

function GalaxyCoreStar({
  host,
  sphereGeometry,
  hitSphereGeometry,
  hitMaterial,
  coronaGeometry,
  reticleGeometry,
  transferRingGeometry,
  referenceRingGeometries,
}: GalaxyCoreStarProps): JSX.Element {
  const isLocal = host.hostId === LOCAL_HOST_ID;
  const hoverId = `core:${host.hostId}`;
  const topoKey = useMemo(() => `core:${host.hostId}`, [host.hostId]);

  const coreMeshRef = useRef<THREE.Mesh>(null);
  const hitSphereRef = useRef<THREE.Mesh>(null);
  const coronaMeshRef = useRef<THREE.Mesh>(null);
  const ringRef = useRef<THREE.Mesh>(null);
  const chronoGroupRef = useRef<THREE.Group>(null);
  const innerChronoRef = useRef<THREE.Mesh>(null);
  const transferRingRef = useRef<THREE.Mesh>(null);
  const smoothPulseRef = useRef(0.2);
  const hoverBoostRef = useRef(0);
  const coreTimeRef = useRef(0);
  const chronoMixRef = useRef(0);
  const chronoPausedRef = useRef(0);
  const transferMixRef = useRef(0);
  const transferProgressRef = useRef(0);
  const transferVerifyRef = useRef(0);

  const selectedNode = usePrismStore((s) => s.selectedNode);
  const activeHostId = usePrismStore((s) => s.activeHostId);
  const viewMode = usePrismStore((s) => s.viewMode);
  const cinematicHidden = usePrismStore((s) => s.cinematicHidden);

  const isSelected =
    selectedNode?.kind === 'core' &&
    (selectedNode.hostId ?? selectedNode.id) === host.hostId;
  const hasOtherSelection = selectedNode !== null && !isSelected;
  const isActiveGalaxy = activeHostId === host.hostId && viewMode === 'galaxy';

  const theme = useMemo(() => getGalaxyTheme(host), [host]);

  const coreUniforms = useMemo(
    () => ({
      uTime: { value: 0 },
      uPulse: { value: 0.2 },
      uHighlight: { value: 1.0 },
      uTintInner: { value: new THREE.Vector3(...theme.inner) },
      uTintCore: { value: new THREE.Vector3(...theme.core) },
      uTintRim: { value: new THREE.Vector3(...theme.rim) },
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  const coronaUniforms = useMemo(
    () => ({
      uTime: { value: 0 },
      uPulse: { value: 0.2 },
      uHighlight: { value: 1.0 },
      uCoronaColor: { value: new THREE.Vector3(...theme.corona) },
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  useEffect(() => {
    coreUniforms.uTintInner.value.set(...theme.inner);
    coreUniforms.uTintCore.value.set(...theme.core);
    coreUniforms.uTintRim.value.set(...theme.rim);
    coronaUniforms.uCoronaColor.value.set(...theme.corona);
  }, [theme, coreUniforms, coronaUniforms]);

  const chronoAssets = useMemo(() => {
    if (!isLocal) return null;

    const outerGeo = new THREE.RingGeometry(3.95, 4.55, 96);
    const outerUniforms = {
      uTime: { value: 0 },
      uMix: { value: 0 },
      uPaused: { value: 0 },
      uSeekPulse: { value: 0 },
    };
    const outerMat = new THREE.ShaderMaterial({
      vertexShader: CHRONO_RING_VERTEX_SHADER,
      fragmentShader: CHRONO_DIAL_FRAGMENT_SHADER,
      uniforms: outerUniforms,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      toneMapped: false,
    });

    const innerGeo = new THREE.RingGeometry(3.45, 3.62, 64);
    const innerUniforms = {
      uTime: { value: 0 },
      uMix: { value: 0 },
      uPaused: { value: 0 },
    };
    const innerMat = new THREE.ShaderMaterial({
      vertexShader: CHRONO_RING_VERTEX_SHADER,
      fragmentShader: CHRONO_INNER_FRAGMENT_SHADER,
      uniforms: innerUniforms,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      toneMapped: false,
    });

    return {
      outerGeo,
      outerMat,
      outerUniforms,
      innerGeo,
      innerMat,
      innerUniforms,
    };
  }, [isLocal]);

  const transferRingAssets = useMemo(() => {
    // Upload target (remote host) -> Electric Cyan to Emerald HDR
    // Download target (My PC / local) -> Solar Gold to Neon Magenta HDR
    const colorA = isLocal
      ? new THREE.Vector3(2.55, 2.0, 0.22)
      : new THREE.Vector3(0.0, 2.25, 2.55);
    const colorB = isLocal
      ? new THREE.Vector3(2.25, 0.85, 2.5)
      : new THREE.Vector3(0.45, 2.35, 1.45);
    const uniforms = {
      uTime: { value: 0 },
      uMix: { value: 0 },
      uProgress: { value: 0 },
      uVerifying: { value: 0 },
      uColorA: { value: colorA },
      uColorB: { value: colorB },
    };
    const material = new THREE.ShaderMaterial({
      vertexShader: CHRONO_RING_VERTEX_SHADER,
      fragmentShader: TRANSFER_PROGRESS_FRAGMENT_SHADER,
      uniforms,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      toneMapped: false,
    });
    return { uniforms, material };
  }, [isLocal]);

  useEffect(() => {
    return () => {
      clearHoverTarget(hoverId);
      transferRingAssets.material.dispose();
      if (chronoAssets) {
        chronoAssets.outerGeo.dispose();
        chronoAssets.outerMat.dispose();
        chronoAssets.innerGeo.dispose();
        chronoAssets.innerMat.dispose();
      }
    };
  }, [hoverId, chronoAssets, transferRingAssets]);

  useFrame((_, delta) => {
    const dt = Math.min(delta, 0.05);
    const timeScale =
      isLocal && sceneBuffer.replayMode
        ? sceneBuffer.replayPaused
          ? 0.12
          : sceneBuffer.playbackSpeed
        : 1.0;
    coreTimeRef.current += dt * timeScale;
    const coreTime = coreTimeRef.current;

    const summary =
      sceneBuffer.hostSummaries.get(host.hostId) ??
      (isLocal ? sceneBuffer.latestSummary : undefined);
    const totalRate = summary ? summary.bytesInPerSec + summary.bytesOutPerSec : 0;
    const normalizedRate = Math.min(Math.log10(1 + totalRate) / 7.5, 1.25);

    // Aggregate incoming file transfer progress for this receiving CoreStar (Zero-GC, Zero React state)
    const wallNowSec = performance.now() / 1000;
    let activeTransferCount = 0;
    let progressSum = 0;
    let hasVerifying = false;
    let hasFreshCompleted = false;

    const vfxEnabled = useSettingsStore.getState().transferVfxEnabled;
    const transfers = vfxEnabled ? sceneBuffer.activeTransfers : null;
    if (transfers && transfers.size > 0) {
      for (const tr of transfers.values()) {
        const isReceivingHere = isLocal
          ? tr.direction === 'download'
          : tr.direction === 'upload' && tr.hostId === host.hostId;
        if (!isReceivingHere) continue;

        if (
          tr.status === 'queued' ||
          tr.status === 'transferring' ||
          tr.status === 'verifying'
        ) {
          activeTransferCount += 1;
          progressSum += Math.max(0, Math.min(1, tr.progress));
          if (tr.status === 'verifying') {
            hasVerifying = true;
          }
        } else if (
          tr.status === 'completed' &&
          tr.completedAtSec !== null &&
          wallNowSec - tr.completedAtSec < 0.55
        ) {
          hasFreshCompleted = true;
        }
      }
    }

    const transferActive = activeTransferCount > 0 || hasFreshCompleted;
    const targetTransferMix = transferActive ? 1.0 : 0.0;
    const targetTransferProg =
      activeTransferCount > 0
        ? progressSum / activeTransferCount
        : hasFreshCompleted
          ? 1.0
          : transferProgressRef.current;

    transferMixRef.current = THREE.MathUtils.lerp(
      transferMixRef.current,
      targetTransferMix,
      1 - Math.exp(-dt * (transferActive ? 7.5 : 4.2)),
    );
    if (transferMixRef.current < 0.004 && !transferActive) {
      transferProgressRef.current = 0;
    } else {
      transferProgressRef.current = THREE.MathUtils.lerp(
        transferProgressRef.current,
        targetTransferProg,
        1 - Math.exp(-dt * 9.0),
      );
    }
    transferVerifyRef.current = THREE.MathUtils.lerp(
      transferVerifyRef.current,
      hasVerifying ? 1.0 : 0.0,
      1 - Math.exp(-dt * 8.0),
    );

    if (transferRingRef.current) {
      const ringVisible = transferMixRef.current > 0.005;
      transferRingRef.current.visible = ringVisible;
      if (ringVisible) {
        transferRingAssets.uniforms.uTime.value = coreTime;
        transferRingAssets.uniforms.uMix.value = transferMixRef.current;
        transferRingAssets.uniforms.uProgress.value = transferProgressRef.current;
        transferRingAssets.uniforms.uVerifying.value = transferVerifyRef.current;
      }
    }

    smoothPulseRef.current = THREE.MathUtils.lerp(
      smoothPulseRef.current,
      (theme.dimmed ? 0.05 : 0.15 + normalizedRate * 0.85) + transferMixRef.current * 0.28,
      1 - Math.exp(-dt * 4.5),
    );

    const pulse = smoothPulseRef.current;
    const isHovered = hoverLiveState.current?.id === hoverId;
    hoverBoostRef.current = THREE.MathUtils.lerp(
      hoverBoostRef.current,
      isHovered ? 1 : 0,
      1 - Math.exp(-dt * 12),
    );
    const hoverBoost = hoverBoostRef.current;

    const baseHighlight =
      (isSelected
        ? 1.24
        : hasOtherSelection
          ? 0.68
          : isActiveGalaxy
            ? 1.04
            : 0.96) + hoverBoost * 0.24;

    const topoHighlight = sceneBuffer.topologyHighlight;
    let highlightTarget = theme.dimmed ? baseHighlight * 0.58 : baseHighlight;

    if (topoHighlight.active) {
      const isTopoSelected = topoHighlight.selectedKey === topoKey;
      const isTopoParent = topoHighlight.parentKeys.has(topoKey);
      const isTopoSibling = topoHighlight.siblingKeys.has(topoKey);
      const isTopoChild = topoHighlight.childKeys.has(topoKey);

      if (isTopoSelected) {
        highlightTarget = 1.28 + hoverBoost * 0.24;
        coreUniforms.uTintInner.value.set(...theme.inner);
        coreUniforms.uTintCore.value.set(...theme.core);
        coreUniforms.uTintRim.value.set(...theme.rim);
        coronaUniforms.uCoronaColor.value.set(...theme.corona);
      } else if (isTopoParent) {
        highlightTarget = 1.18 + hoverBoost * 0.2;
        coreUniforms.uTintInner.value.set(1.35, 1.45, 2.55);
        coreUniforms.uTintCore.value.set(0.68, 0.76, 2.25);
        coreUniforms.uTintRim.value.set(0.95, 1.05, 2.65);
        coronaUniforms.uCoronaColor.value.set(0.75, 0.85, 2.35);
      } else if (isTopoSibling) {
        highlightTarget = 1.18 + hoverBoost * 0.2;
        coreUniforms.uTintInner.value.set(2.55, 1.95, 0.45);
        coreUniforms.uTintCore.value.set(2.15, 1.48, 0.18);
        coreUniforms.uTintRim.value.set(2.65, 2.15, 0.65);
        coronaUniforms.uCoronaColor.value.set(2.25, 1.65, 0.25);
      } else if (isTopoChild) {
        highlightTarget = 1.18 + hoverBoost * 0.2;
        coreUniforms.uTintInner.value.set(0.55, 2.35, 1.65);
        coreUniforms.uTintCore.value.set(0.22, 1.85, 1.15);
        coreUniforms.uTintRim.value.set(0.75, 2.55, 1.85);
        coronaUniforms.uCoronaColor.value.set(0.32, 1.95, 1.28);
      } else {
        highlightTarget = 0.12;
        coreUniforms.uTintInner.value.set(...theme.inner);
        coreUniforms.uTintCore.value.set(...theme.core);
        coreUniforms.uTintRim.value.set(...theme.rim);
        coronaUniforms.uCoronaColor.value.set(...theme.corona);
      }
    } else {
      coreUniforms.uTintInner.value.set(...theme.inner);
      coreUniforms.uTintCore.value.set(...theme.core);
      coreUniforms.uTintRim.value.set(...theme.rim);
      coronaUniforms.uCoronaColor.value.set(...theme.corona);
    }

    coreUniforms.uTime.value = coreTime;
    coreUniforms.uPulse.value = pulse;
    coreUniforms.uHighlight.value = THREE.MathUtils.lerp(
      coreUniforms.uHighlight.value,
      highlightTarget,
      1 - Math.exp(-dt * 8),
    );

    coronaUniforms.uTime.value = coreTime;
    coronaUniforms.uPulse.value = pulse;
    coronaUniforms.uHighlight.value = coreUniforms.uHighlight.value;

    const coreScale = 1 + hoverBoost * 0.11;
    if (coreMeshRef.current) {
      coreMeshRef.current.scale.setScalar(coreScale);
    }

    if (hitSphereRef.current) {
      const hitScale = sceneBuffer.viewMode === 'universe' ? 1.85 : 1.0;
      hitSphereRef.current.scale.setScalar(hitScale);
    }

    if (isHovered) {
      updateHoverLiveTransform(
        hoverId,
        host.galaxyOrigin[0],
        host.galaxyOrigin[1],
        host.galaxyOrigin[2],
        2.65 * coreScale,
      );
    }

    if (coronaMeshRef.current) {
      const coronaScale = 1 + Math.sin(coreTime * 2.1) * 0.025 + pulse * 0.08 + hoverBoost * 0.12;
      coronaMeshRef.current.scale.setScalar(coronaScale);
    }

    if (ringRef.current) {
      ringRef.current.rotation.z = coreTime * 0.35;
    }

    if (chronoAssets) {
      const mixTarget = sceneBuffer.replayMode ? 1 : 0;
      chronoMixRef.current = THREE.MathUtils.lerp(
        chronoMixRef.current,
        mixTarget,
        1 - Math.exp(-dt * 8),
      );
      const pausedTarget = sceneBuffer.replayPaused ? 1 : 0;
      chronoPausedRef.current = THREE.MathUtils.lerp(
        chronoPausedRef.current,
        pausedTarget,
        1 - Math.exp(-dt * 10),
      );

      const pulseAgeSec = performance.now() / 1000 - sceneBuffer.temporalPulseSec;
      const seekPulse =
        pulseAgeSec >= 0 && pulseAgeSec < 0.85 ? 1.0 - pulseAgeSec / 0.85 : 0.0;

      if (chronoGroupRef.current) {
        chronoGroupRef.current.visible = chronoMixRef.current > 0.01;
      }

      chronoAssets.outerUniforms.uTime.value = coreTime;
      chronoAssets.outerUniforms.uMix.value = chronoMixRef.current;
      chronoAssets.outerUniforms.uPaused.value = chronoPausedRef.current;
      chronoAssets.outerUniforms.uSeekPulse.value = seekPulse;

      chronoAssets.innerUniforms.uTime.value = coreTime;
      chronoAssets.innerUniforms.uMix.value = chronoMixRef.current;
      chronoAssets.innerUniforms.uPaused.value = chronoPausedRef.current;

      if (innerChronoRef.current) {
        innerChronoRef.current.rotation.z = -coreTime * 0.55;
      }
    }
  });

  const osLabel = host.os === 'linux' ? 'LINUX' : 'WIN';
  const ringOpacity = theme.dimmed ? 0.05 : isActiveGalaxy ? 0.13 : 0.08;

  return (
    <group position={host.galaxyOrigin}>
      {/* 3 concentric ecliptic reference orbit rings (r = 8, 12, 16) per galaxy */}
      <group name={`reference-orbit-rings-${host.hostId}`}>
        {referenceRingGeometries.map((geo, i) => (
          <mesh
            key={REFERENCE_ORBIT_RADII[i]}
            geometry={geo}
            rotation={[Math.PI / 2, 0, 0]}
            raycast={() => null}
          >
            <meshBasicMaterial
              color={theme.ringColor}
              transparent
              opacity={ringOpacity}
              depthWrite={false}
              toneMapped={false}
            />
          </mesh>
        ))}
      </group>

      {/* Photosphere core (visual only; raycast handled by expanded hit sphere) */}
      <mesh ref={coreMeshRef} geometry={sphereGeometry} raycast={() => null}>
        <shaderMaterial
          vertexShader={CORE_VERTEX_SHADER}
          fragmentShader={CORE_FRAGMENT_SHADER}
          uniforms={coreUniforms}
          toneMapped={false}
        />
      </mesh>

      {/* Expanded invisible hit sphere (~1.73x core radius, covering corona; scales 1.85x in Universe view) */}
      <mesh
        ref={hitSphereRef}
        geometry={hitSphereGeometry}
        material={hitMaterial}
        onClick={(e) => {
          e.stopPropagation();
          if (e.delta > 8) return;
          const store = usePrismStore.getState();
          store.focusGalaxy(host.hostId, { preserveSelection: true });
          store.selectNode({ kind: 'core', id: host.hostId, hostId: host.hostId });
        }}
        onPointerOver={(e) => {
          e.stopPropagation();
          setHoverTarget({
            id: hoverId,
            kind: 'core',
            bufferKey: host.hostId,
            hostId: host.hostId,
            label: host.label,
            sublabel: `${osLabel} · ${host.health.toUpperCase()}`,
            badge: 'CORE STAR',
            accentHex: theme.reticleSelected,
            x: host.galaxyOrigin[0],
            y: host.galaxyOrigin[1],
            z: host.galaxyOrigin[2],
            visualRadius: 2.65,
          });
        }}
        onPointerOut={() => {
          clearHoverTarget(hoverId);
        }}
      />

      {/* Outer Fresnel corona aura */}
      <mesh ref={coronaMeshRef} geometry={coronaGeometry} raycast={() => null}>
        <shaderMaterial
          vertexShader={CORONA_VERTEX_SHADER}
          fragmentShader={CORONA_FRAGMENT_SHADER}
          uniforms={coronaUniforms}
          transparent
          depthWrite={false}
          blending={THREE.AdditiveBlending}
          side={THREE.BackSide}
          toneMapped={false}
        />
      </mesh>

      {/* Selection orbital reticle */}
      {isSelected && (
        <mesh
          ref={ringRef}
          geometry={reticleGeometry}
          rotation={[Math.PI / 2, 0, 0]}
          raycast={() => null}
        >
          <meshBasicMaterial
            color={theme.reticleSelected}
            transparent
            opacity={0.85}
            side={THREE.DoubleSide}
            depthWrite={false}
            toneMapped={false}
          />
        </mesh>
      )}

      {/* Orbital Transfer Progress Ring (0% -> 100% HDR arc around receiving CoreStar) */}
      <mesh
        ref={transferRingRef}
        geometry={transferRingGeometry}
        material={transferRingAssets.material}
        rotation={[Math.PI / 2, 0, 0]}
        visible={false}
        raycast={() => null}
      />

      {/* Holographic Chrono-Ring VFX (ONLY on 'local' during DVR replay / time-freeze) */}
      {chronoAssets && (
        <group ref={chronoGroupRef} visible={false}>
          <mesh
            geometry={chronoAssets.outerGeo}
            material={chronoAssets.outerMat}
            rotation={[Math.PI / 2, 0, 0]}
            raycast={() => null}
          />
          <mesh
            ref={innerChronoRef}
            geometry={chronoAssets.innerGeo}
            material={chronoAssets.innerMat}
            rotation={[Math.PI / 2 + 0.22, 0.14, 0]}
            raycast={() => null}
          />
        </group>
      )}

      {/* Crisp screen-space galaxy core label with OS badge & health dot */}
      {!cinematicHidden && (
        <Html position={[0, -3.3, 0]} center zIndexRange={[5, 0]} style={{ pointerEvents: 'none' }}>
          <div
            className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded font-mono text-[10px] tracking-[0.12em] whitespace-nowrap border transition-colors ${
              isSelected
                ? 'bg-cyan-950/90 text-cyan-100 border-cyan-400/75 shadow-[0_0_12px_rgba(0,240,255,0.45)]'
                : theme.dimmed
                  ? 'bg-slate-950/65 text-slate-400 border-slate-700/50'
                  : host.os === 'linux' && !isLocal
                    ? 'bg-slate-950/75 text-emerald-200/90 border-emerald-500/35'
                    : 'bg-slate-950/75 text-cyan-200/90 border-cyan-500/30'
            }`}
          >
            <span className={`h-1.5 w-1.5 rounded-full shrink-0 ${getHealthDotClass(host.health)}`} />
            <span className="font-semibold">{host.label}</span>
            <span
              className={`rounded px-1 py-0 text-[8px] font-bold tracking-wider border ${
                host.os === 'linux'
                  ? 'border-emerald-400/40 bg-emerald-500/15 text-emerald-300'
                  : 'border-sky-400/40 bg-sky-500/15 text-sky-300'
              }`}
            >
              {osLabel}
            </span>
          </div>
        </Html>
      )}
    </group>
  );
}

/**
 * Multi-galaxy core stars rendered at each host's `galaxyOrigin` with OS shader tints,
 * 3 ecliptic reference rings per galaxy, and Holographic Chrono-Ring DVR VFX on `'local'`.
 */
export function CoreStar(): JSX.Element {
  const hosts = usePrismStore((s) => s.hosts);

  const sharedAssets = useMemo(() => {
    const sphereGeometry = new THREE.SphereGeometry(2.05, 48, 48);
    const hitSphereGeometry = new THREE.SphereGeometry(3.55, 16, 16);
    const hitMaterial = new THREE.MeshBasicMaterial({
      transparent: true,
      opacity: 0,
      depthWrite: false,
      colorWrite: false,
    });
    const coronaGeometry = new THREE.SphereGeometry(3.15, 32, 32);
    const reticleGeometry = new THREE.RingGeometry(3.45, 3.62, 64);
    const transferRingGeometry = new THREE.RingGeometry(
      TRANSFER_RING_INNER_RADIUS,
      TRANSFER_RING_OUTER_RADIUS,
      96,
    );
    const referenceRingGeometries = REFERENCE_ORBIT_RADII.map(
      (r) => new THREE.TorusGeometry(r, 0.018, 6, 128),
    );
    return {
      sphereGeometry,
      hitSphereGeometry,
      hitMaterial,
      coronaGeometry,
      reticleGeometry,
      transferRingGeometry,
      referenceRingGeometries,
    };
  }, []);

  useEffect(() => {
    return () => {
      sharedAssets.sphereGeometry.dispose();
      sharedAssets.hitSphereGeometry.dispose();
      sharedAssets.hitMaterial.dispose();
      sharedAssets.coronaGeometry.dispose();
      sharedAssets.reticleGeometry.dispose();
      sharedAssets.transferRingGeometry.dispose();
      for (let i = 0; i < sharedAssets.referenceRingGeometries.length; i += 1) {
        sharedAssets.referenceRingGeometries[i].dispose();
      }
    };
  }, [sharedAssets]);

  return (
    <group name="galaxy-core-stars">
      {hosts.map((host) => (
        <GalaxyCoreStar
          key={host.hostId}
          host={host}
          sphereGeometry={sharedAssets.sphereGeometry}
          hitSphereGeometry={sharedAssets.hitSphereGeometry}
          hitMaterial={sharedAssets.hitMaterial}
          coronaGeometry={sharedAssets.coronaGeometry}
          reticleGeometry={sharedAssets.reticleGeometry}
          transferRingGeometry={sharedAssets.transferRingGeometry}
          referenceRingGeometries={sharedAssets.referenceRingGeometries}
        />
      ))}
    </group>
  );
}
