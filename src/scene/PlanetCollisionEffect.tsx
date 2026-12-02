import { useEffect, useMemo, useRef } from 'react';
import { useFrame } from '@react-three/fiber';
import * as THREE from 'three';
import {
  COLLISION_IMPACT_DURATION_SEC,
  COLLISION_TOTAL_DURATION_SEC,
  sceneBuffer,
} from '../store/ringBuffer';
import { computeSatellitePosition } from './prismPalette';

const MAX_COLLISIONS = 8;
const DEBRIS_PER_COLLISION = 64;
const MAX_DEBRIS = MAX_COLLISIONS * DEBRIS_PER_COLLISION;
const MAX_SHOCKWAVES = MAX_COLLISIONS * 2;
const SHATTER_DURATION_SEC = COLLISION_TOTAL_DURATION_SEC - COLLISION_IMPACT_DURATION_SEC;
const APPROACH_DISTANCE = 36;

// Pre-computed deterministic shard kinematics lookup table (Zero-GC at runtime)
const SHARD_DIR_X = new Float32Array(DEBRIS_PER_COLLISION);
const SHARD_DIR_Y = new Float32Array(DEBRIS_PER_COLLISION);
const SHARD_DIR_Z = new Float32Array(DEBRIS_PER_COLLISION);
const SHARD_SPEED = new Float32Array(DEBRIS_PER_COLLISION);
const SHARD_SPIN_X = new Float32Array(DEBRIS_PER_COLLISION);
const SHARD_SPIN_Y = new Float32Array(DEBRIS_PER_COLLISION);
const SHARD_SPIN_Z = new Float32Array(DEBRIS_PER_COLLISION);
const SHARD_SIZE = new Float32Array(DEBRIS_PER_COLLISION);

(() => {
  const goldenAngle = Math.PI * (3 - Math.sqrt(5));
  for (let i = 0; i < DEBRIS_PER_COLLISION; i += 1) {
    const t = (i + 0.5) / DEBRIS_PER_COLLISION;
    const y = 1 - 2 * t;
    const r = Math.sqrt(Math.max(0, 1 - y * y));
    const phi = i * goldenAngle;
    SHARD_DIR_X[i] = Math.cos(phi) * r;
    SHARD_DIR_Y[i] = y;
    SHARD_DIR_Z[i] = Math.sin(phi) * r;

    const hashA = Math.sin(i * 12.9898 + 78.233) * 43758.5453;
    const fracA = hashA - Math.floor(hashA);
    const hashB = Math.sin(i * 39.346 + 11.135) * 24634.6345;
    const fracB = hashB - Math.floor(hashB);
    const hashC = Math.sin(i * 73.156 + 52.719) * 19453.2183;
    const fracC = hashC - Math.floor(hashC);

    SHARD_SPEED[i] = 7.5 + fracA * 18.5;
    SHARD_SPIN_X[i] = (fracA - 0.5) * 18;
    SHARD_SPIN_Y[i] = (fracB - 0.5) * 18;
    SHARD_SPIN_Z[i] = (fracC - 0.5) * 18;
    SHARD_SIZE[i] = 0.45 + fracB * 1.15;
  }
})();

// Pre-allocated scratch objects for strictly Zero-GC useFrame updates
const _satPos = new THREE.Vector3();
const _relSatPos = new THREE.Vector3();
const _startPos = new THREE.Vector3();
const _planetPos = new THREE.Vector3();
const _trailPos = new THREE.Vector3();
const _impactPos = new THREE.Vector3();
const _debrisPos = new THREE.Vector3();
const _dirVec = new THREE.Vector3();
const _upVec = new THREE.Vector3(0, 1, 0);
const _euler = new THREE.Euler();
const _quat = new THREE.Quaternion();
const _scale = new THREE.Vector3();
const _matrix = new THREE.Matrix4();
const _color = new THREE.Color();
const _completedKeys: string[] = [];

function buildMoltenPlanetGeometry(): THREE.IcosahedronGeometry {
  const geo = new THREE.IcosahedronGeometry(1.15, 2);
  const pos = geo.attributes.position;
  const count = pos.count;
  const colors = new Float32Array(count * 3);

  for (let i = 0; i < count; i += 1) {
    const vx = pos.getX(i);
    const vy = pos.getY(i);
    const vz = pos.getZ(i);
    const ridge =
      Math.sin(vx * 3.8 + vy * 2.1) *
        Math.cos(vz * 3.4 - vx * 1.7) *
        0.5 +
      0.5;
    const displacement = 0.92 + ridge * 0.16;
    pos.setXYZ(i, vx * displacement, vy * displacement, vz * displacement);

    // Hot magma fissures vs dark volcanic basalt crust
    const magma = ridge < 0.38 ? 1.0 - ridge / 0.38 : 0.0;
    colors[i * 3] = 0.32 + magma * 0.68;
    colors[i * 3 + 1] = 0.08 + magma * 0.52;
    colors[i * 3 + 2] = 0.05 + magma * 0.18;
  }

  geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  geo.computeVertexNormals();
  return geo;
}

/**
 * Pool-based 3D Rogue Planet Collision & Supernova Shatter VFX,
 * keyed by composite `satKey(hostId, pid)` across all galaxies.
 */
export function PlanetCollisionEffect(): JSX.Element {
  const planetMeshRef = useRef<THREE.InstancedMesh>(null);
  const comaMeshRef = useRef<THREE.InstancedMesh>(null);
  const trailMeshRef = useRef<THREE.InstancedMesh>(null);
  const flashMeshRef = useRef<THREE.InstancedMesh>(null);
  const shockwaveMeshRef = useRef<THREE.InstancedMesh>(null);
  const debrisMeshRef = useRef<THREE.InstancedMesh>(null);
  const hadActiveRef = useRef(false);

  const planetGeo = useMemo(() => buildMoltenPlanetGeometry(), []);
  const comaGeo = useMemo(() => new THREE.SphereGeometry(1.65, 20, 20), []);
  const trailGeo = useMemo(() => new THREE.ConeGeometry(1.05, 1.0, 16, 1, true), []);
  const flashGeo = useMemo(() => new THREE.SphereGeometry(1.0, 20, 20), []);
  const shockwaveGeo = useMemo(() => new THREE.TorusGeometry(1.0, 0.055, 10, 64), []);
  const debrisGeo = useMemo(() => new THREE.DodecahedronGeometry(0.28, 0), []);

  const planetMat = useMemo(
    () =>
      new THREE.MeshBasicMaterial({
        color: '#ffffff',
        vertexColors: true,
        toneMapped: false,
      }),
    [],
  );

  const comaMat = useMemo(
    () =>
      new THREE.MeshBasicMaterial({
        color: '#ffffff',
        transparent: true,
        opacity: 0.48,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        toneMapped: false,
      }),
    [],
  );

  const trailMat = useMemo(
    () =>
      new THREE.MeshBasicMaterial({
        color: '#ffffff',
        transparent: true,
        opacity: 0.58,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        side: THREE.DoubleSide,
        toneMapped: false,
      }),
    [],
  );

  const flashMat = useMemo(
    () =>
      new THREE.MeshBasicMaterial({
        color: '#ffffff',
        transparent: true,
        opacity: 0.92,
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

  const debrisMat = useMemo(
    () =>
      new THREE.MeshBasicMaterial({
        color: '#ffffff',
        toneMapped: false,
      }),
    [],
  );

  useEffect(() => {
    return () => {
      planetGeo.dispose();
      comaGeo.dispose();
      trailGeo.dispose();
      flashGeo.dispose();
      shockwaveGeo.dispose();
      debrisGeo.dispose();

      planetMat.dispose();
      comaMat.dispose();
      trailMat.dispose();
      flashMat.dispose();
      shockwaveMat.dispose();
      debrisMat.dispose();
    };
  }, [
    planetGeo,
    comaGeo,
    trailGeo,
    flashGeo,
    shockwaveGeo,
    debrisGeo,
    planetMat,
    comaMat,
    trailMat,
    flashMat,
    shockwaveMat,
    debrisMat,
  ]);

  useFrame((state) => {
    const planetMesh = planetMeshRef.current;
    const comaMesh = comaMeshRef.current;
    const trailMesh = trailMeshRef.current;
    const flashMesh = flashMeshRef.current;
    const shockwaveMesh = shockwaveMeshRef.current;
    const debrisMesh = debrisMeshRef.current;

    if (
      !planetMesh ||
      !comaMesh ||
      !trailMesh ||
      !flashMesh ||
      !shockwaveMesh ||
      !debrisMesh
    ) {
      return;
    }

    const collisions = sceneBuffer.activeCollisions;
    if (collisions.size === 0) {
      if (hadActiveRef.current) {
        hadActiveRef.current = false;
        planetMesh.count = 0;
        comaMesh.count = 0;
        trailMesh.count = 0;
        flashMesh.count = 0;
        shockwaveMesh.count = 0;
        debrisMesh.count = 0;
      }
      return;
    }

    hadActiveRef.current = true;
    const elapsedSec = state.clock.elapsedTime;
    const cosmosSec = sceneBuffer.cosmosTimeSec;
    _completedKeys.length = 0;

    let planetIdx = 0;
    let comaIdx = 0;
    let trailIdx = 0;
    let flashIdx = 0;
    let shockIdx = 0;
    let debrisIdx = 0;
    let processedCount = 0;

    for (const [key, collision] of collisions) {
      if (processedCount >= MAX_COLLISIONS) break;
      processedCount += 1;

      if (collision.startSec === null) {
        collision.startSec = elapsedSec;
      }

      const t = elapsedSec - collision.startSec;

      if (t >= COLLISION_TOTAL_DURATION_SEC) {
        _completedKeys.push(key);
        continue;
      }

      const sat = sceneBuffer.satellites.get(key);
      if (sat && !collision.impacted) {
        computeSatellitePosition(sat, cosmosSec, _satPos);
        collision.impactX = _satPos.x;
        collision.impactY = _satPos.y;
        collision.impactZ = _satPos.z;
      } else {
        _satPos.set(collision.impactX, collision.impactY, collision.impactZ);
      }

      // Phase 1: Rogue Killer Planet Incoming (0 .. 1.15s)
      if (t < COLLISION_IMPACT_DURATION_SEC && !collision.impacted) {
        const p = Math.min(1, Math.max(0, t / COLLISION_IMPACT_DURATION_SEC));
        const ease = Math.pow(p, 2.5);

        const cosElev = Math.cos(collision.approachElev);
        _dirVec.set(
          Math.cos(collision.approachAngle) * cosElev,
          Math.sin(collision.approachElev),
          Math.sin(collision.approachAngle) * cosElev,
        );
        const galaxyOrigin = sat
          ? sat.galaxyOrigin
          : sceneBuffer.galaxyOrigins.get(collision.hostId);
        if (galaxyOrigin) {
          _relSatPos.set(
            _satPos.x - galaxyOrigin[0],
            _satPos.y - galaxyOrigin[1],
            _satPos.z - galaxyOrigin[2],
          );
        } else {
          _relSatPos.copy(_satPos);
        }
        if (_relSatPos.lengthSq() > 0.01 && _dirVec.dot(_relSatPos) < 0) {
          _dirVec.x = -_dirVec.x;
          _dirVec.z = -_dirVec.z;
        }
        _dirVec.normalize();

        _startPos.copy(_satPos).addScaledVector(_dirVec, APPROACH_DISTANCE);
        _planetPos.lerpVectors(_startPos, _satPos, ease);

        // 1a. Molten Rogue Planet core
        const spin = t * (4.5 + p * 11.0);
        const planetScale = 0.85 + ease * 0.35;
        _euler.set(spin * 0.72 + collision.seed, spin, spin * 0.41);
        _quat.setFromEuler(_euler);
        _scale.setScalar(planetScale);
        _matrix.compose(_planetPos, _quat, _scale);
        planetMesh.setMatrixAt(planetIdx, _matrix);

        const heatBoost = 2.2 + ease * 2.6;
        _color.setRGB(heatBoost * 1.25, heatBoost * 0.62, heatBoost * 0.16);
        planetMesh.setColorAt(planetIdx, _color);
        planetIdx += 1;

        // 1b. Glowing fiery magma coma aura
        const comaPulse = 1.0 + 0.12 * Math.sin(elapsedSec * 24 + collision.pid);
        _quat.identity();
        _scale.setScalar(planetScale * comaPulse);
        _matrix.compose(_planetPos, _quat, _scale);
        comaMesh.setMatrixAt(comaIdx, _matrix);
        _color.setRGB(2.8 + ease * 2.0, 1.1 + ease * 1.1, 0.22 + ease * 0.35);
        comaMesh.setColorAt(comaIdx, _color);
        comaIdx += 1;

        // 1c. Blazing meteoric trail streak behind rogue planet
        const trailLength = 5.5 + ease * 13.5;
        const trailRadius = 0.75 + ease * 0.55;
        _quat.setFromUnitVectors(_upVec, _dirVec);
        _trailPos.copy(_planetPos).addScaledVector(_dirVec, trailLength * 0.45);
        _scale.set(trailRadius, trailLength, trailRadius);
        _matrix.compose(_trailPos, _quat, _scale);
        trailMesh.setMatrixAt(trailIdx, _matrix);
        _color.setRGB(3.1 + ease * 1.8, 0.95 + ease * 0.9, 0.15 + ease * 0.25);
        trailMesh.setColorAt(trailIdx, _color);
        trailIdx += 1;

        continue;
      }

      // Phase 2: Impact Trigger (t >= 1.15s)
      if (!collision.impacted) {
        collision.impacted = true;
        collision.impactX = _satPos.x;
        collision.impactY = _satPos.y;
        collision.impactZ = _satPos.z;
        sceneBuffer.cameraShakeUntilSec = elapsedSec + 0.42;
        sceneBuffer.cameraShakeIntensity = 1.15;
        if (collision.onImpact) {
          collision.onImpact();
        }
      }

      // Phase 3: Supernova Shatter & Debris (1.15s .. 2.80s)
      _impactPos.set(collision.impactX, collision.impactY, collision.impactZ);
      const dtAfter = Math.max(0, t - COLLISION_IMPACT_DURATION_SEC);
      const u = Math.min(1, dtAfter / SHATTER_DURATION_SEC);

      // 3a. Blinding HDR flash sphere (bloom peak in first 0.55s)
      if (dtAfter < 0.55) {
        const flashU = dtAfter / 0.55;
        const flashScale = 0.9 + Math.pow(flashU, 0.35) * 6.4;
        const flashFade = Math.pow(1 - flashU, 2.2);
        _quat.identity();
        _scale.setScalar(flashScale);
        _matrix.compose(_impactPos, _quat, _scale);
        flashMesh.setMatrixAt(flashIdx, _matrix);
        _color.setRGB(6.2 * flashFade, 4.1 * flashFade, 2.2 * flashFade);
        flashMesh.setColorAt(flashIdx, _color);
        flashIdx += 1;
      }

      // 3b. Two tilted expanding shockwave rings
      if (dtAfter < 1.55) {
        const ringU = dtAfter / 1.55;
        const ringEase = 1 - Math.pow(1 - ringU, 2.4);
        const ringFade = Math.pow(1 - ringU, 1.8);

        // Ring A: Molten orange-crimson shockwave
        const radiusA = 0.6 + ringEase * 13.8;
        const tiltAngleA = ((collision.seed & 0xff) / 255) * Math.PI;
        _euler.set(Math.PI * 0.34 + tiltAngleA * 0.25, tiltAngleA, 0.28);
        _quat.setFromEuler(_euler);
        _scale.set(radiusA, radiusA, Math.max(0.25, 1.2 - ringU * 0.9));
        _matrix.compose(_impactPos, _quat, _scale);
        shockwaveMesh.setMatrixAt(shockIdx, _matrix);
        _color.setRGB(3.8 * ringFade, 1.25 * ringFade, 0.32 * ringFade);
        shockwaveMesh.setColorAt(shockIdx, _color);
        shockIdx += 1;

        // Ring B: Orthogonal cyan-white plasma shockwave
        const radiusB = 0.5 + Math.pow(ringU, 0.48) * 12.6;
        _euler.set(-Math.PI * 0.32, tiltAngleA + Math.PI * 0.45, -0.42);
        _quat.setFromEuler(_euler);
        _scale.set(radiusB, radiusB, Math.max(0.2, 1.0 - ringU * 0.8));
        _matrix.compose(_impactPos, _quat, _scale);
        shockwaveMesh.setMatrixAt(shockIdx, _matrix);
        _color.setRGB(2.1 * ringFade, 3.4 * ringFade, 4.2 * ringFade);
        shockwaveMesh.setColorAt(shockIdx, _color);
        shockIdx += 1;
      }

      // 3c. 64 jagged glowing planetary rock & ember shards
      const drag = 1.65;
      const distFactor = (1 - Math.exp(-drag * dtAfter)) / drag;
      const seedYaw = ((collision.seed >>> 8) & 0xfff) * 0.00153;
      const cosYaw = Math.cos(seedYaw);
      const sinYaw = Math.sin(seedYaw);
      const shardFadeScale = 1 - Math.pow(u, 1.9);

      let rCol: number;
      let gCol: number;
      let bCol: number;
      if (u < 0.18) {
        const k = u / 0.18;
        rCol = 4.8 - k * 1.1;
        gCol = 3.8 - k * 1.8;
        bCol = 1.8 - k * 1.25;
      } else if (u < 0.55) {
        const k = (u - 0.18) / 0.37;
        rCol = 3.7 - k * 1.2;
        gCol = 2.0 - k * 1.45;
        bCol = 0.55 - k * 0.4;
      } else {
        const k = (u - 0.55) / 0.45;
        const fade = 1 - k;
        rCol = 2.5 * fade;
        gCol = 0.55 * fade * fade;
        bCol = 0.15 * fade * fade;
      }

      for (let i = 0; i < DEBRIS_PER_COLLISION; i += 1) {
        if (debrisIdx >= MAX_DEBRIS) break;

        const dxRaw = SHARD_DIR_X[i];
        const dy = SHARD_DIR_Y[i];
        const dzRaw = SHARD_DIR_Z[i];
        const dx = dxRaw * cosYaw - dzRaw * sinYaw;
        const dz = dxRaw * sinYaw + dzRaw * cosYaw;

        const dist = SHARD_SPEED[i] * distFactor;
        _debrisPos.set(
          _impactPos.x + dx * dist,
          _impactPos.y + dy * dist,
          _impactPos.z + dz * dist,
        );

        _euler.set(
          SHARD_SPIN_X[i] * dtAfter,
          SHARD_SPIN_Y[i] * dtAfter,
          SHARD_SPIN_Z[i] * dtAfter,
        );
        _quat.setFromEuler(_euler);

        const baseSize = SHARD_SIZE[i] * shardFadeScale;
        _scale.set(baseSize * 1.35, baseSize * 0.72, baseSize * 1.05);
        _matrix.compose(_debrisPos, _quat, _scale);
        debrisMesh.setMatrixAt(debrisIdx, _matrix);

        const emberFlicker = 0.8 + 0.25 * Math.sin(elapsedSec * 22 + i * 1.7);
        _color.setRGB(rCol * emberFlicker, gCol * emberFlicker, bCol * emberFlicker);
        debrisMesh.setColorAt(debrisIdx, _color);
        debrisIdx += 1;
      }
    }

    for (let i = 0; i < _completedKeys.length; i += 1) {
      collisions.delete(_completedKeys[i]);
    }
    _completedKeys.length = 0;

    planetMesh.count = planetIdx;
    comaMesh.count = comaIdx;
    trailMesh.count = trailIdx;
    flashMesh.count = flashIdx;
    shockwaveMesh.count = shockIdx;
    debrisMesh.count = debrisIdx;

    if (planetIdx > 0) {
      planetMesh.instanceMatrix.needsUpdate = true;
      if (planetMesh.instanceColor) planetMesh.instanceColor.needsUpdate = true;
    }
    if (comaIdx > 0) {
      comaMesh.instanceMatrix.needsUpdate = true;
      if (comaMesh.instanceColor) comaMesh.instanceColor.needsUpdate = true;
    }
    if (trailIdx > 0) {
      trailMesh.instanceMatrix.needsUpdate = true;
      if (trailMesh.instanceColor) trailMesh.instanceColor.needsUpdate = true;
    }
    if (flashIdx > 0) {
      flashMesh.instanceMatrix.needsUpdate = true;
      if (flashMesh.instanceColor) flashMesh.instanceColor.needsUpdate = true;
    }
    if (shockIdx > 0) {
      shockwaveMesh.instanceMatrix.needsUpdate = true;
      if (shockwaveMesh.instanceColor) shockwaveMesh.instanceColor.needsUpdate = true;
    }
    if (debrisIdx > 0) {
      debrisMesh.instanceMatrix.needsUpdate = true;
      if (debrisMesh.instanceColor) debrisMesh.instanceColor.needsUpdate = true;
    }
  });

  return (
    <group name="planet-collision-vfx">
      {/* Phase 1: Molten Rogue Killer Planets */}
      <instancedMesh
        ref={planetMeshRef}
        args={[planetGeo, planetMat, MAX_COLLISIONS]}
        frustumCulled={false}
        raycast={() => null}
      />

      {/* Phase 1: Fiery Magma Coma Aura */}
      <instancedMesh
        ref={comaMeshRef}
        args={[comaGeo, comaMat, MAX_COLLISIONS]}
        frustumCulled={false}
        raycast={() => null}
      />

      {/* Phase 1: Meteoric Fiery Trail Streak */}
      <instancedMesh
        ref={trailMeshRef}
        args={[trailGeo, trailMat, MAX_COLLISIONS]}
        frustumCulled={false}
        raycast={() => null}
      />

      {/* Phase 3: Blinding HDR Impact Flash Sphere */}
      <instancedMesh
        ref={flashMeshRef}
        args={[flashGeo, flashMat, MAX_COLLISIONS]}
        frustumCulled={false}
        raycast={() => null}
      />

      {/* Phase 3: Expanding Shockwave Rings (2 per collision) */}
      <instancedMesh
        ref={shockwaveMeshRef}
        args={[shockwaveGeo, shockwaveMat, MAX_SHOCKWAVES]}
        frustumCulled={false}
        raycast={() => null}
      />

      {/* Phase 3: Jagged Planetary Rock & Ember Debris Shards (64 per collision) */}
      <instancedMesh
        ref={debrisMeshRef}
        args={[debrisGeo, debrisMat, MAX_DEBRIS]}
        frustumCulled={false}
        raycast={() => null}
      />
    </group>
  );
}
