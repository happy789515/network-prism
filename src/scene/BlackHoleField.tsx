import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useFrame } from '@react-three/fiber';
import { Html } from '@react-three/drei';
import * as THREE from 'three';
import { LOCAL_HOST_ID } from '../types/network';
import {
  BLACK_HOLE_DISSOLVE_DURATION_SEC,
  sceneBuffer,
  starKey,
} from '../store/ringBuffer';
import { usePrismStore } from '../store/usePrismStore';
import {
  clearHoverTarget,
  clearHoverTargetByKind,
  getHoverTargetSnapshot,
  hoverLiveState,
  setHoverTarget,
  subscribeHoverTarget,
  updateHoverLiveTransform,
} from './hoverTargetState';

export const MAX_BLACK_HOLES = 32;
const MAX_SHOCKWAVES = MAX_BLACK_HOLES * 2;
const COLLAPSE_DURATION_SEC = 0.85;
const ABSORB_FLARE_WINDOW_SEC = 0.45;
const EVENT_HORIZON_RADIUS = 1.55;

const ACCRETION_DISK_VERTEX_SHADER = /* glsl */ `
  attribute vec3 aCenter;
  attribute vec4 aQuat;
  attribute float aScale;
  attribute vec4 aState;

  varying vec2 vUv;
  varying vec3 vWorldPos;
  varying vec3 vLocalRotated;
  varying vec3 vDiskNormal;
  varying vec4 vState;

  vec3 rotateByQuat(vec3 v, vec4 q) {
    vec3 t = 2.0 * cross(q.xyz, v);
    return v + q.w * t + cross(q.xyz, t);
  }

  void main() {
    if (aScale <= 0.001 || aState.z <= 0.001) {
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      vUv = vec2(0.0);
      vWorldPos = vec3(0.0);
      vLocalRotated = vec3(0.0);
      vDiskNormal = vec3(0.0, 1.0, 0.0);
      vState = vec4(0.0);
      return;
    }

    vec3 localFlat = vec3(position.x * aScale, 0.0, position.y * aScale);
    vec3 rotated = rotateByQuat(localFlat, aQuat);
    vec3 worldPos = aCenter + rotated;

    vUv = position.xy;
    vWorldPos = worldPos;
    vLocalRotated = rotated;
    vDiskNormal = normalize(rotateByQuat(vec3(0.0, 1.0, 0.0), aQuat));
    vState = aState;

    gl_Position = projectionMatrix * viewMatrix * vec4(worldPos, 1.0);
  }
`;

const ACCRETION_DISK_FRAGMENT_SHADER = /* glsl */ `
  uniform float uTime;

  varying vec2 vUv;
  varying vec3 vWorldPos;
  varying vec3 vLocalRotated;
  varying vec3 vDiskNormal;
  varying vec4 vState;

  void main() {
    float alphaMaster = vState.z;
    if (alphaMaster <= 0.002) discard;

    float r = length(vUv);
    if (r < 0.255 || r > 1.0) discard;

    float flare = vState.x;
    float seed = vState.y;
    float dissolveMix = vState.w;

    float angle = atan(vUv.y, vUv.x);

    // Keplerian differential orbital shear: inner gas orbits much faster
    float keplerShear = 2.5 / pow(max(r, 0.27), 1.32);
    float spinTime = uTime * (1.35 + flare * 0.45);
    float swirl = angle - spinTime - keplerShear * 0.55 + seed * 6.283185;

    // Multi-band logarithmic plasma filaments
    float logR = log(max(r, 0.01));
    float bandA = 0.5 + 0.5 * sin(swirl * 3.0 + logR * 15.0 - uTime * 1.8);
    float bandB = 0.5 + 0.5 * sin(swirl * 5.0 + logR * 26.0 + uTime * 2.6 + seed * 12.0);
    float bandC = 0.5 + 0.5 * sin(r * 30.0 - uTime * 3.8 + swirl * 2.0);
    float plasma = 0.42 + 0.34 * bandA + 0.16 * bandB + 0.14 * bandC;

    // Subtle dark relativistic dust lanes in mid-outer disk
    float dustLane = 0.72 + 0.28 * sin(r * 19.0 + swirl * 1.5 - uTime * 1.2);
    plasma *= dustLane;

    // Relativistic Doppler beaming based on 3D orbital tangent vs camera view direction
    vec3 radialDir = length(vLocalRotated) > 0.0001
      ? normalize(vLocalRotated)
      : vec3(1.0, 0.0, 0.0);
    vec3 tangentDir = normalize(cross(vDiskNormal, radialDir));
    vec3 viewDir = normalize(cameraPosition - vWorldPos);
    float dopplerDot = clamp(dot(tangentDir, viewDir), -1.0, 1.0);
    float dopplerBeam = 0.82 + 0.42 * dopplerDot;

    // Radial brightness envelope
    float innerEdge = smoothstep(0.255, 0.305, r);
    float outerBase = max(1.0 - smoothstep(0.32, 1.0, r), 0.0001);
    float outerFade = pow(outerBase, 1.65) * smoothstep(1.0, 0.94, r);

    // Sharp blazing inner ISCO photon ring (#fff7ed)
    float dPhoton = (r - 0.305) / 0.032;
    float photonRing = exp(-dPhoton * dPhoton);
    float dInner = (r - 0.37) / 0.14;
    float innerHeat = exp(-dInner * dInner);

    // Gargantua thermal color ramp (HDR values > 1.0 trigger selective mipmap Bloom)
    vec3 outerCrimson = vec3(0.95, 0.24, 0.05);
    vec3 moltenOrange = vec3(1.85, 0.74, 0.12); // #f97316 HDR
    vec3 goldenAmber = vec3(2.45, 1.62, 0.36);  // #fbbf24 HDR
    vec3 photonCream = vec3(3.35, 2.95, 2.38);  // #fff7ed HDR

    float tempT = clamp((1.0 - (r - 0.28) / 0.72) * 0.78 + plasma * 0.28 + dopplerDot * 0.16, 0.0, 1.0);
    vec3 diskColor = mix(outerCrimson, moltenOrange, smoothstep(0.0, 0.48, tempT));
    diskColor = mix(diskColor, goldenAmber, smoothstep(0.38, 0.84, tempT));
    diskColor = mix(diskColor, photonCream, clamp(innerHeat * 0.55 + photonRing * 0.92, 0.0, 1.0));

    // Absorption flare surge & white-hole dissolve color shift
    float flareBoost = 1.0 + flare * (0.65 + 1.15 * photonRing + 0.55 * innerHeat);
    vec3 hdr = diskColor * (0.62 + 0.55 * plasma) * dopplerBeam * flareBoost;
    hdr += photonCream * photonRing * (0.95 + flare * 1.45);

    vec3 restoreCyan = vec3(2.2, 3.6, 4.4);
    hdr = mix(hdr, restoreCyan * (1.0 + photonRing), dissolveMix * 0.82);

    float alpha = clamp((innerEdge * outerFade * (0.55 + 0.45 * plasma) + photonRing * 0.9) * alphaMaster, 0.0, 1.0);
    if (alpha <= 0.002) discard;

    gl_FragColor = vec4(hdr, alpha);
  }
`;

const LENSING_HALO_VERTEX_SHADER = /* glsl */ `
  attribute vec3 aCenter;
  attribute float aScale;
  attribute vec4 aState;

  varying vec2 vUv;
  varying vec4 vState;

  void main() {
    if (aScale <= 0.001 || aState.z <= 0.001) {
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      vUv = vec2(0.0);
      vState = vec4(0.0);
      return;
    }

    vec3 camRight = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
    vec3 camUp = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);
    vec3 worldPos = aCenter
      + camRight * (position.x * aScale)
      + camUp * (position.y * aScale);

    vUv = position.xy;
    vState = aState;
    gl_Position = projectionMatrix * viewMatrix * vec4(worldPos, 1.0);
  }
`;

const LENSING_HALO_FRAGMENT_SHADER = /* glsl */ `
  uniform float uTime;

  varying vec2 vUv;
  varying vec4 vState;

  void main() {
    float alphaMaster = vState.z;
    if (alphaMaster <= 0.002) discard;

    float r = length(vUv);
    // Keep the inner event horizon core pure pitch-black (#020205)
    if (r < 0.355 || r > 1.0) discard;

    float flare = vState.x;
    float seed = vState.y;
    float dissolveMix = vState.w;

    float angle = atan(vUv.y, vUv.x);

    // Subtle animated relativistic shimmer around the Einstein ring
    float shimmer = 0.86 + 0.14 * sin(angle * 4.0 - uTime * 2.4 + seed * 10.0)
                         + 0.08 * sin(angle * 7.0 + uTime * 3.6);

    // Razor-sharp inner photon sphere ring right around the black shadow (r ~= 0.385)
    float dEinstein = (r - 0.385) / 0.024;
    float einsteinRing = exp(-dEinstein * dEinstein);

    // Gargantua gravitational-lensing bent upper & lower arch
    float verticalArch = 0.58 + 0.42 * pow(max(abs(sin(angle + seed * 0.4)), 0.0001), 1.5);
    float dBent = (r - 0.455) / 0.105;
    float bentDiskGlow = exp(-dBent * dBent) * verticalArch;

    // Outer subtle violet-amber relativistic distortion halo
    float dOuter = (r - 0.62) / 0.17;
    float outerLensRing = exp(-dOuter * dOuter) * smoothstep(1.0, 0.72, r);

    vec3 photonCream = vec3(3.15, 2.75, 2.15);
    vec3 amberBend = vec3(2.25, 1.32, 0.32);
    vec3 violetLens = vec3(1.18, 0.46, 1.68);
    vec3 outerTint = mix(amberBend * 0.65, violetLens, smoothstep(0.46, 0.76, r));

    float flareBoost = 1.0 + flare * 1.15;
    vec3 hdr = (photonCream * einsteinRing * 1.25
              + amberBend * bentDiskGlow * 0.85
              + outerTint * outerLensRing * 0.55) * shimmer * flareBoost;

    vec3 restoreCyan = vec3(2.3, 3.8, 4.7);
    hdr = mix(hdr, restoreCyan * (0.9 + einsteinRing), dissolveMix * 0.85);

    float innerClip = smoothstep(0.355, 0.376, r);
    float alpha = clamp(innerClip * (einsteinRing * 0.95 + bentDiskGlow * 0.52 + outerLensRing * 0.30) * alphaMaster, 0.0, 1.0);
    if (alpha <= 0.002) discard;

    gl_FragColor = vec4(hdr, alpha);
  }
`;

// Pre-allocated scratch objects for strict Zero-GC inside useFrame
const _pos = new THREE.Vector3();
const _scale = new THREE.Vector3();
const _euler = new THREE.Euler();
const _quat = new THREE.Quaternion();
const _matrix = new THREE.Matrix4();
const _color = new THREE.Color();
const _completedKeys: string[] = [];

function createInstancedQuadGeometry(
  maxInstances: number,
  includeQuat: boolean,
): {
  base: THREE.PlaneGeometry;
  geometry: THREE.InstancedBufferGeometry;
  centerArr: Float32Array;
  quatArr: Float32Array | null;
  scaleArr: Float32Array;
  stateArr: Float32Array;
  aCenter: THREE.InstancedBufferAttribute;
  aQuat: THREE.InstancedBufferAttribute | null;
  aScale: THREE.InstancedBufferAttribute;
  aState: THREE.InstancedBufferAttribute;
} {
  const base = new THREE.PlaneGeometry(2, 2);
  const geometry = new THREE.InstancedBufferGeometry();
  geometry.index = base.index;
  geometry.attributes.position = base.attributes.position;
  geometry.instanceCount = 0;

  const centerArr = new Float32Array(maxInstances * 3);
  const scaleArr = new Float32Array(maxInstances);
  const stateArr = new Float32Array(maxInstances * 4);

  const aCenter = new THREE.InstancedBufferAttribute(centerArr, 3);
  const aScale = new THREE.InstancedBufferAttribute(scaleArr, 1);
  const aState = new THREE.InstancedBufferAttribute(stateArr, 4);

  aCenter.setUsage(THREE.DynamicDrawUsage);
  aScale.setUsage(THREE.DynamicDrawUsage);
  aState.setUsage(THREE.DynamicDrawUsage);

  geometry.setAttribute('aCenter', aCenter);
  geometry.setAttribute('aScale', aScale);
  geometry.setAttribute('aState', aState);

  let quatArr: Float32Array | null = null;
  let aQuat: THREE.InstancedBufferAttribute | null = null;
  if (includeQuat) {
    quatArr = new Float32Array(maxInstances * 4);
    aQuat = new THREE.InstancedBufferAttribute(quatArr, 4);
    aQuat.setUsage(THREE.DynamicDrawUsage);
    geometry.setAttribute('aQuat', aQuat);
  }

  return {
    base,
    geometry,
    centerArr,
    quatArr,
    scaleArr,
    stateArr,
    aCenter,
    aQuat,
    aScale,
    aState,
  };
}

function getHoveredBlackHoleKeySnapshot(): string | null {
  const cur = getHoverTargetSnapshot();
  return cur?.kind === 'blackhole' ? cur.bufferKey : null;
}

/**
 * Pool-based Interstellar (Gargantua) Black Hole VFX field (`MAX_BLACK_HOLES = 32`),
 * keyed by composite `starKey(hostId, ip)` across all galaxies.
 */
export function BlackHoleField(): JSX.Element {
  const horizonMeshRef = useRef<THREE.InstancedMesh>(null);
  const hitMeshRef = useRef<THREE.InstancedMesh>(null);
  const flashMeshRef = useRef<THREE.InstancedMesh>(null);
  const shockwaveMeshRef = useRef<THREE.InstancedMesh>(null);
  const selectedReticleRef = useRef<THREE.Mesh>(null);

  const instanceKeysRef = useRef<string[]>(new Array<string>(MAX_BLACK_HOLES).fill(''));
  const hadActiveRef = useRef(false);
  const lastUiSyncRef = useRef(0);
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

  const hoveredBhKey = useSyncExternalStore(
    subscribeHoverTarget,
    getHoveredBlackHoleKeySnapshot,
    getHoveredBlackHoleKeySnapshot,
  );
  const [liveAbsorbedCount, setLiveAbsorbedCount] = useState(0);

  const selectedNode = usePrismStore((s) => s.selectedNode);
  const activeHostId = usePrismStore((s) => s.activeHostId);
  const blockedIps = usePrismStore((s) => s.blockedIps);
  const cinematicHidden = usePrismStore((s) => s.cinematicHidden);

  const horizonGeo = useMemo(() => new THREE.SphereGeometry(EVENT_HORIZON_RADIUS, 28, 28), []);
  // Expanded hit sphere (~2.48x event horizon radius, covering the lensing halo)
  const hitGeo = useMemo(() => new THREE.SphereGeometry(3.85, 14, 14), []);
  const flashGeo = useMemo(() => new THREE.SphereGeometry(1.0, 20, 20), []);
  const shockwaveGeo = useMemo(() => new THREE.TorusGeometry(1.0, 0.048, 10, 64), []);

  const horizonMat = useMemo(
    () =>
      new THREE.MeshBasicMaterial({
        color: '#020205',
        toneMapped: false,
      }),
    [],
  );

  const hitMat = useMemo(
    () =>
      new THREE.MeshBasicMaterial({
        transparent: true,
        opacity: 0,
        depthWrite: false,
        colorWrite: false,
      }),
    [],
  );

  const flashMat = useMemo(
    () =>
      new THREE.MeshBasicMaterial({
        color: '#ffffff',
        transparent: true,
        opacity: 0.9,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        toneMapped: false,
      }),
    [],
  );

  const shockwaveMat = useMemo(
    () =>
      new THREE.MeshBasicMaterial({
        color: '#ffffff',
        transparent: true,
        opacity: 0.88,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        toneMapped: false,
      }),
    [],
  );

  const diskPool = useMemo(() => createInstancedQuadGeometry(MAX_BLACK_HOLES, true), []);
  const lensPool = useMemo(() => createInstancedQuadGeometry(MAX_BLACK_HOLES, false), []);

  const diskMaterial = useMemo(
    () =>
      new THREE.ShaderMaterial({
        vertexShader: ACCRETION_DISK_VERTEX_SHADER,
        fragmentShader: ACCRETION_DISK_FRAGMENT_SHADER,
        uniforms: {
          uTime: { value: 0 },
        },
        side: THREE.DoubleSide,
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        toneMapped: false,
      }),
    [],
  );

  const lensMaterial = useMemo(
    () =>
      new THREE.ShaderMaterial({
        vertexShader: LENSING_HALO_VERTEX_SHADER,
        fragmentShader: LENSING_HALO_FRAGMENT_SHADER,
        uniforms: {
          uTime: { value: 0 },
        },
        side: THREE.DoubleSide,
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        toneMapped: false,
      }),
    [],
  );

  useEffect(() => {
    const bound = new THREE.Sphere(new THREE.Vector3(0, 0, 0), 1200);
    if (horizonMeshRef.current) horizonMeshRef.current.boundingSphere = bound;
    if (hitMeshRef.current) {
      hitMeshRef.current.boundingSphere = bound;
      hitMeshRef.current.count = 0;
    }

    return () => {
      clearHoverTargetByKind('blackhole');
      horizonGeo.dispose();
      hitGeo.dispose();
      flashGeo.dispose();
      shockwaveGeo.dispose();

      horizonMat.dispose();
      hitMat.dispose();
      flashMat.dispose();
      shockwaveMat.dispose();

      diskPool.base.dispose();
      diskPool.geometry.dispose();
      diskMaterial.dispose();

      lensPool.base.dispose();
      lensPool.geometry.dispose();
      lensMaterial.dispose();
    };
  }, [
    horizonGeo,
    hitGeo,
    flashGeo,
    shockwaveGeo,
    horizonMat,
    hitMat,
    flashMat,
    shockwaveMat,
    diskPool,
    diskMaterial,
    lensPool,
    lensMaterial,
  ]);

  const selectedBlackHoleInfo = useMemo(() => {
    if (selectedNode?.kind !== 'remote') return null;
    const hostId = selectedNode.hostId ?? activeHostId;
    const key = starKey(hostId, selectedNode.id);
    const bh = sceneBuffer.blackHoles.get(key);
    const dto = hostId === activeHostId ? blockedIps[selectedNode.id] : undefined;
    if (!bh || bh.dissolvingAtSec !== null) return null;
    const resolvedHost =
      sceneBuffer.hostnames.get(bh.ip) ?? bh.hostname ?? dto?.hostname ?? null;
    return {
      key,
      hostId: bh.hostId,
      ip: bh.ip,
      label: resolvedHost ?? bh.ip,
      hasHostname: resolvedHost !== null,
      absorbedPackets: Math.max(bh.absorbedPackets, dto?.absorbedPackets ?? 0),
      simulated: bh.simulated,
      x: bh.x,
      y: bh.y,
      z: bh.z,
    };
  }, [selectedNode, activeHostId, blockedIps, liveAbsorbedCount]);

  const publishBlackHoleHover = (key: string) => {
    const bh = sceneBuffer.blackHoles.get(key);
    if (!bh || bh.dissolvingAtSec !== null) return;
    const storeState = usePrismStore.getState();
    const resolvedHost = sceneBuffer.hostnames.get(bh.ip) ?? bh.hostname;
    const absorbed = Math.max(
      bh.absorbedPackets,
      bh.hostId === storeState.activeHostId
        ? (storeState.blockedIps[bh.ip]?.absorbedPackets ?? 0)
        : 0,
    );
    const sublabel = `${resolvedHost ? `${bh.ip} · ` : ''}차단 · 흡수 ${absorbed.toLocaleString()} pkts`;

    setHoverTarget({
      id: `blackhole:${key}`,
      kind: 'blackhole',
      bufferKey: key,
      hostId: bh.hostId,
      label: resolvedHost ?? bh.ip,
      sublabel,
      badge: 'BLACK HOLE',
      accentHex: '#a855f7',
      x: bh.x,
      y: bh.y,
      z: bh.z,
      visualRadius: 3.6,
    });
  };

  const handleHoverInstance = (instanceId: number | undefined) => {
    if (instanceId === undefined) return;
    const key = instanceKeysRef.current[instanceId];
    if (!key) return;
    if (hoverLiveState.current?.id === `blackhole:${key}`) return;
    publishBlackHoleHover(key);
  };

  useFrame((state, delta) => {
    const horizonMesh = horizonMeshRef.current;
    const hitMesh = hitMeshRef.current;
    const flashMesh = flashMeshRef.current;
    const shockwaveMesh = shockwaveMeshRef.current;
    if (!horizonMesh || !hitMesh || !flashMesh || !shockwaveMesh) return;

    const dt = Math.min(delta, 0.05);
    const elapsedSec = state.clock.elapsedTime;
    diskMaterial.uniforms.uTime.value = elapsedSec;
    lensMaterial.uniforms.uTime.value = elapsedSec;

    if (selectedReticleRef.current) {
      selectedReticleRef.current.rotation.z = elapsedSec * 0.45;
    }

    const blackHoles = sceneBuffer.blackHoles;
    if (blackHoles.size === 0) {
      if (hadActiveRef.current) {
        hadActiveRef.current = false;
        horizonMesh.count = 0;
        hitMesh.count = 0;
        flashMesh.count = 0;
        shockwaveMesh.count = 0;
        diskPool.geometry.instanceCount = 0;
        lensPool.geometry.instanceCount = 0;
        clearHoverTargetByKind('blackhole');
      }
      return;
    }

    hadActiveRef.current = true;
    _completedKeys.length = 0;

    const storeState = usePrismStore.getState();
    const sel = storeState.selectedNode;
    const isUniverseView = storeState.viewMode === 'universe';
    const fallbackHostId = storeState.activeHostId || LOCAL_HOST_ID;
    const selectedRemoteKey =
      sel?.kind === 'remote' ? starKey(sel.hostId ?? fallbackHostId, sel.id) : null;

    // Smoothly damp hover boost on current & previous hovered black hole (Zero-GC)
    const activeHoverKey =
      hoverLiveState.current?.kind === 'blackhole' ? hoverLiveState.current.bufferKey : null;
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

    let bhIdx = 0;
    let flashIdx = 0;
    let shockIdx = 0;

    for (const [key, bh] of blackHoles) {
      if (bhIdx >= MAX_BLACK_HOLES) break;

      if (bh.createdAtSec === null) {
        bh.createdAtSec = elapsedSec;
        sceneBuffer.cameraShakeUntilSec = Math.max(
          sceneBuffer.cameraShakeUntilSec,
          elapsedSec + 0.36,
        );
        sceneBuffer.cameraShakeIntensity = Math.max(
          sceneBuffer.cameraShakeIntensity,
          0.55,
        );
      }

      const ageSec = Math.max(0, elapsedSec - bh.createdAtSec);
      const isDissolving = bh.dissolvingAtSec !== null;
      let dissolveProgress = 0;

      if (isDissolving) {
        if (bh.dissolvingAtSec !== null && bh.dissolvingAtSec < 0) {
          bh.dissolvingAtSec = elapsedSec;
        }
        const dtDissolve = Math.max(0, elapsedSec - (bh.dissolvingAtSec ?? elapsedSec));
        if (dtDissolve >= BLACK_HOLE_DISSOLVE_DURATION_SEC) {
          _completedKeys.push(key);
          continue;
        }
        dissolveProgress = Math.min(1, dtDissolve / BLACK_HOLE_DISSOLVE_DURATION_SEC);
      }

      // Collapse transition ramp (0 .. 0.85s)
      const isCollapsing = !isDissolving && ageSec < COLLAPSE_DURATION_SEC;
      let collapseGrow = 1.0;
      if (isCollapsing) {
        const p = ageSec / COLLAPSE_DURATION_SEC;
        const smooth = p * p * (3 - 2 * p);
        collapseGrow = 0.15 + smooth * 0.85;
      }

      // Absorption flare decay (0 .. 0.45s after lastAbsorbSec)
      let flare = 0;
      if (!isDissolving && bh.lastAbsorbSec >= 0) {
        const sinceAbsorb = elapsedSec - bh.lastAbsorbSec;
        if (sinceAbsorb >= 0 && sinceAbsorb < ABSORB_FLARE_WINDOW_SEC) {
          const u = 1 - sinceAbsorb / ABSORB_FLARE_WINDOW_SEC;
          flare = u * u;
        }
      }

      const isSelected = selectedRemoteKey === key;
      const isHovered = activeHoverKey === key;
      const hoverBoost =
        key === hoverAnim.curKey
          ? hoverAnim.curBoost
          : key === hoverAnim.prevKey
            ? hoverAnim.prevBoost
            : 0;
      const highlightScale = (isSelected ? 1.12 : 1.0) * (1 + hoverBoost * 0.14);

      // Shrink event horizon during White-Hole Restoration
      const horizonScale = isDissolving
        ? Math.max(0.001, (1 - Math.pow(dissolveProgress, 1.35)) * highlightScale)
        : collapseGrow * highlightScale;

      const diskAlpha = isDissolving
        ? Math.pow(1 - dissolveProgress, 1.45)
        : Math.min(1, collapseGrow * 1.1);

      const diskRadius =
        (5.75 + flare * 0.42 + (isDissolving ? dissolveProgress * 2.2 : 0)) *
        collapseGrow *
        highlightScale;

      const lensRadius =
        (4.15 + flare * 0.28 + (isDissolving ? dissolveProgress * 1.6 : 0)) *
        (isDissolving ? Math.max(0.12, 1 - dissolveProgress * 0.72) : collapseGrow) *
        highlightScale;

      instanceKeysRef.current[bhIdx] = key;
      _pos.set(bh.x, bh.y, bh.z);

      // 1. Pitch-black Event Horizon Core Sphere
      _quat.identity();
      _scale.setScalar(horizonScale);
      _matrix.compose(_pos, _quat, _scale);
      horizonMesh.setMatrixAt(bhIdx, _matrix);

      // 2. Expanded Invisible Raycast Hit Sphere (active while not dissolving; scales up in Universe view)
      const universeHitMult = isUniverseView ? 1.38 : 1.0;
      _scale.setScalar(isDissolving ? 0.0001 : highlightScale * universeHitMult);
      _matrix.compose(_pos, _quat, _scale);
      hitMesh.setMatrixAt(bhIdx, _matrix);

      if (isHovered && !isDissolving) {
        updateHoverLiveTransform(`blackhole:${key}`, bh.x, bh.y, bh.z, 3.6 * highlightScale);
      }

      // Deterministic Gargantua disk inclination from seed
      const seedUnitA = (bh.seed & 0xffff) / 0xffff;
      const seedUnitB = ((bh.seed >>> 16) & 0xffff) / 0xffff;
      const tiltX = (seedUnitA > 0.5 ? 1 : -1) * (0.28 + seedUnitA * 0.24);
      const tiltY = seedUnitB * Math.PI * 2;
      const tiltZ = (seedUnitB - 0.5) * 0.36;

      _euler.set(tiltX, tiltY, tiltZ);
      _quat.setFromEuler(_euler);

      const idx3 = bhIdx * 3;
      const idx4 = bhIdx * 4;

      // 3. Swirling Accretion Disk attributes
      diskPool.centerArr[idx3] = bh.x;
      diskPool.centerArr[idx3 + 1] = bh.y;
      diskPool.centerArr[idx3 + 2] = bh.z;

      if (diskPool.quatArr) {
        diskPool.quatArr[idx4] = _quat.x;
        diskPool.quatArr[idx4 + 1] = _quat.y;
        diskPool.quatArr[idx4 + 2] = _quat.z;
        diskPool.quatArr[idx4 + 3] = _quat.w;
      }

      diskPool.scaleArr[bhIdx] = diskRadius;
      diskPool.stateArr[idx4] = flare;
      diskPool.stateArr[idx4 + 1] = seedUnitA;
      diskPool.stateArr[idx4 + 2] = diskAlpha;
      diskPool.stateArr[idx4 + 3] = dissolveProgress;

      // 4. Camera-facing Gravitational Lensing Halo attributes
      lensPool.centerArr[idx3] = bh.x;
      lensPool.centerArr[idx3 + 1] = bh.y;
      lensPool.centerArr[idx3 + 2] = bh.z;

      lensPool.scaleArr[bhIdx] = lensRadius;
      lensPool.stateArr[idx4] = flare;
      lensPool.stateArr[idx4 + 1] = seedUnitB;
      lensPool.stateArr[idx4 + 2] = diskAlpha;
      lensPool.stateArr[idx4 + 3] = dissolveProgress;

      // 5. Collapse Implosion VFX (0 .. 0.85s)
      if (isCollapsing) {
        const p = ageSec / COLLAPSE_DURATION_SEC;

        if (flashIdx < MAX_BLACK_HOLES) {
          const flashEnv = Math.sin(Math.min(1, p * 1.15) * Math.PI);
          const flashIntensity = Math.pow(Math.max(0, flashEnv), 1.5);
          const flashScale = 0.9 + (1 - p) * 4.4;
          _quat.identity();
          _scale.setScalar(flashScale);
          _matrix.compose(_pos, _quat, _scale);
          flashMesh.setMatrixAt(flashIdx, _matrix);
          _color.setRGB(
            4.8 * flashIntensity,
            2.9 * flashIntensity,
            1.65 * flashIntensity,
          );
          flashMesh.setColorAt(flashIdx, _color);
          flashIdx += 1;
        }

        if (shockIdx + 1 < MAX_SHOCKWAVES) {
          const inwardEase = Math.pow(1 - p, 1.75);
          const ringFade = Math.sin(p * Math.PI) * 1.15;

          const radA = 1.45 + inwardEase * 10.2;
          _euler.set(Math.PI * 0.5 + tiltX, tiltY, tiltZ);
          _quat.setFromEuler(_euler);
          _scale.set(radA, radA, 1.15 - p * 0.65);
          _matrix.compose(_pos, _quat, _scale);
          shockwaveMesh.setMatrixAt(shockIdx, _matrix);
          _color.setRGB(3.6 * ringFade, 1.95 * ringFade, 0.55 * ringFade);
          shockwaveMesh.setColorAt(shockIdx, _color);
          shockIdx += 1;

          const radB = 1.3 + Math.pow(1 - p, 2.2) * 8.6;
          _euler.set(-Math.PI * 0.28 + tiltZ, tiltY + Math.PI * 0.42, tiltX);
          _quat.setFromEuler(_euler);
          _scale.set(radB, radB, 0.95 - p * 0.5);
          _matrix.compose(_pos, _quat, _scale);
          shockwaveMesh.setMatrixAt(shockIdx, _matrix);
          _color.setRGB(2.1 * ringFade, 1.15 * ringFade, 3.4 * ringFade);
          shockwaveMesh.setColorAt(shockIdx, _color);
          shockIdx += 1;
        }
      }

      // 6. White-Hole Restoration Pulse VFX (0 .. 1.15s)
      if (isDissolving) {
        const dtDissolve = dissolveProgress * BLACK_HOLE_DISSOLVE_DURATION_SEC;

        if (dtDissolve < 0.62 && flashIdx < MAX_BLACK_HOLES) {
          const flashU = dtDissolve / 0.62;
          const flashScale = 1.1 + Math.pow(flashU, 0.42) * 5.8;
          const flashFade = Math.pow(1 - flashU, 2.0);
          _quat.identity();
          _scale.setScalar(flashScale);
          _matrix.compose(_pos, _quat, _scale);
          flashMesh.setMatrixAt(flashIdx, _matrix);
          _color.setRGB(3.2 * flashFade, 5.1 * flashFade, 5.8 * flashFade);
          flashMesh.setColorAt(flashIdx, _color);
          flashIdx += 1;
        }

        if (shockIdx + 1 < MAX_SHOCKWAVES) {
          const expandEase = 1 - Math.pow(1 - dissolveProgress, 2.25);
          const ringFade = Math.pow(1 - dissolveProgress, 1.55);

          const radA = 1.2 + expandEase * 14.5;
          _euler.set(Math.PI * 0.5 + tiltX, tiltY, tiltZ);
          _quat.setFromEuler(_euler);
          _scale.set(radA, radA, Math.max(0.22, 1.25 - dissolveProgress * 0.9));
          _matrix.compose(_pos, _quat, _scale);
          shockwaveMesh.setMatrixAt(shockIdx, _matrix);
          _color.setRGB(2.4 * ringFade, 4.1 * ringFade, 4.9 * ringFade);
          shockwaveMesh.setColorAt(shockIdx, _color);
          shockIdx += 1;

          const radB = 1.0 + Math.pow(dissolveProgress, 0.52) * 12.2;
          _euler.set(-Math.PI * 0.32, tiltY + Math.PI * 0.5, -0.35);
          _quat.setFromEuler(_euler);
          _scale.set(radB, radB, Math.max(0.2, 1.05 - dissolveProgress * 0.8));
          _matrix.compose(_pos, _quat, _scale);
          shockwaveMesh.setMatrixAt(shockIdx, _matrix);
          _color.setRGB(3.2 * ringFade, 4.5 * ringFade, 5.2 * ringFade);
          shockwaveMesh.setColorAt(shockIdx, _color);
          shockIdx += 1;
        }
      }

      bhIdx += 1;
    }

    for (let i = 0; i < _completedKeys.length; i += 1) {
      blackHoles.delete(_completedKeys[i]);
    }
    _completedKeys.length = 0;

    horizonMesh.count = bhIdx;
    hitMesh.count = bhIdx;
    flashMesh.count = flashIdx;
    shockwaveMesh.count = shockIdx;
    diskPool.geometry.instanceCount = bhIdx;
    lensPool.geometry.instanceCount = bhIdx;

    if (bhIdx > 0) {
      horizonMesh.instanceMatrix.needsUpdate = true;
      hitMesh.instanceMatrix.needsUpdate = true;

      diskPool.aCenter.needsUpdate = true;
      if (diskPool.aQuat) diskPool.aQuat.needsUpdate = true;
      diskPool.aScale.needsUpdate = true;
      diskPool.aState.needsUpdate = true;

      lensPool.aCenter.needsUpdate = true;
      lensPool.aScale.needsUpdate = true;
      lensPool.aState.needsUpdate = true;
    }

    if (flashIdx > 0) {
      flashMesh.instanceMatrix.needsUpdate = true;
      if (flashMesh.instanceColor) flashMesh.instanceColor.needsUpdate = true;
    }

    if (shockIdx > 0) {
      shockwaveMesh.instanceMatrix.needsUpdate = true;
      if (shockwaveMesh.instanceColor) shockwaveMesh.instanceColor.needsUpdate = true;
    }

    // Low-frequency UI sync (~4Hz) only while a black hole is hovered or selected
    if (elapsedSec - lastUiSyncRef.current >= 0.25) {
      lastUiSyncRef.current = elapsedSec;
      const curHover = hoverLiveState.current;
      if (curHover?.kind === 'blackhole') {
        const liveBh = blackHoles.get(curHover.bufferKey);
        if (!liveBh || liveBh.dissolvingAtSec !== null) {
          clearHoverTarget(curHover.id);
        } else {
          publishBlackHoleHover(curHover.bufferKey);
        }
      }
      if (selectedRemoteKey) {
        const selBh = blackHoles.get(selectedRemoteKey);
        if (selBh && selBh.absorbedPackets !== liveAbsorbedCount) {
          setLiveAbsorbedCount(selBh.absorbedPackets);
        }
      }
    }
  });

  return (
    <group name="black-hole-field">
      {/* Pitch-black opaque Event Horizon cores */}
      <instancedMesh
        ref={horizonMeshRef}
        args={[horizonGeo, horizonMat, MAX_BLACK_HOLES]}
        frustumCulled={false}
        raycast={() => null}
      />

      {/* Generous expanded invisible hit spheres for effortless picking & hovering */}
      <instancedMesh
        ref={hitMeshRef}
        args={[hitGeo, hitMat, MAX_BLACK_HOLES]}
        frustumCulled={false}
        onClick={(e) => {
          e.stopPropagation();
          if (e.delta > 8 || e.instanceId === undefined) return;
          const key = instanceKeysRef.current[e.instanceId];
          const bh = key ? sceneBuffer.blackHoles.get(key) : undefined;
          if (bh) {
            usePrismStore.getState().selectNode({
              kind: 'remote',
              id: bh.ip,
              hostId: bh.hostId,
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
          clearHoverTargetByKind('blackhole');
        }}
      />

      {/* Swirling Gargantua Keplerian Accretion Disks (Custom GLSL Shader) */}
      <mesh
        name="black-hole-accretion-disks"
        geometry={diskPool.geometry}
        material={diskMaterial}
        frustumCulled={false}
        raycast={() => null}
      />

      {/* Camera-facing Relativistic Gravitational Lensing Halos (Custom GLSL Shader) */}
      <mesh
        name="black-hole-lensing-halos"
        geometry={lensPool.geometry}
        material={lensMaterial}
        frustumCulled={false}
        raycast={() => null}
      />

      {/* Collapse Implosion & White-Hole Restoration Flash Spheres */}
      <instancedMesh
        ref={flashMeshRef}
        args={[flashGeo, flashMat, MAX_BLACK_HOLES]}
        frustumCulled={false}
        raycast={() => null}
      />

      {/* Collapse Inward & Restoration Outward Shockwave Rings */}
      <instancedMesh
        ref={shockwaveMeshRef}
        args={[shockwaveGeo, shockwaveMat, MAX_SHOCKWAVES]}
        frustumCulled={false}
        raycast={() => null}
      />

      {/* Selected Black Hole Reticle + Label */}
      {selectedBlackHoleInfo && (
        <group
          position={[
            selectedBlackHoleInfo.x,
            selectedBlackHoleInfo.y,
            selectedBlackHoleInfo.z,
          ]}
        >
          <mesh ref={selectedReticleRef} rotation={[Math.PI / 2, 0, 0]} raycast={() => null}>
            <ringGeometry args={[5.45, 5.59, 64]} />
            <meshBasicMaterial
              color="#fbbf24"
              transparent
              opacity={0.36}
              blending={THREE.AdditiveBlending}
              side={THREE.DoubleSide}
              depthWrite={false}
              toneMapped={false}
            />
          </mesh>
          {!cinematicHidden && hoveredBhKey !== selectedBlackHoleInfo.key && (
            <Html
              position={[0, 4.6, 0]}
              center
              zIndexRange={[6, 0]}
              style={{ pointerEvents: 'none' }}
            >
              <div className="px-2.5 py-0.5 rounded font-mono text-[10px] whitespace-nowrap bg-amber-950/90 text-amber-100 border border-amber-400/80 shadow-[0_0_16px_rgba(251,191,36,0.45)]">
                블랙홀 차단 · {selectedBlackHoleInfo.label} · 흡수{' '}
                <span className="text-amber-300 font-semibold tabular-nums">
                  {selectedBlackHoleInfo.absorbedPackets.toLocaleString()}
                </span>{' '}
                pkts
              </div>
            </Html>
          )}
        </group>
      )}
    </group>
  );
}
