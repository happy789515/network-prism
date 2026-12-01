import { useMemo, useRef } from 'react';
import { useFrame } from '@react-three/fiber';
import * as THREE from 'three';

const STARFIELD_COUNT = 3200;
const NEBULA_DUST_COUNT = 950;

/** Deterministic PRNG for reproducible deep-space starfield & nebula distribution. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Deep-space background starfield and subtle spiral nebula dust cloud.
 * Uses luminance < 1.0 so backdrop stars stay sharp and do not trigger Bloom.
 */
export function StarfieldBackdrop(): JSX.Element {
  const starPointsRef = useRef<THREE.Points>(null);
  const nebulaPointsRef = useRef<THREE.Points>(null);

  const { starGeometry, nebulaGeometry } = useMemo(() => {
    const rand = mulberry32(0x4e505249);

    // 1. Far background starfield shell (r = 165..340)
    const starPos = new Float32Array(STARFIELD_COUNT * 3);
    const starCol = new Float32Array(STARFIELD_COUNT * 3);

    for (let i = 0; i < STARFIELD_COUNT; i++) {
      const u = rand();
      const v = rand();
      const theta = 2 * Math.PI * u;
      const phi = Math.acos(2 * v - 1);
      const r = 165 + rand() * 175;

      const sinPhi = Math.sin(phi);
      starPos[i * 3] = r * sinPhi * Math.cos(theta);
      starPos[i * 3 + 1] = r * Math.cos(phi);
      starPos[i * 3 + 2] = r * sinPhi * Math.sin(theta);

      // Subtle cool stellar palette kept below Bloom threshold (<= 0.88)
      const tint = rand();
      const brightness = 0.25 + rand() * 0.58;
      if (tint < 0.55) {
        // Cool white-blue
        starCol[i * 3] = brightness * 0.78;
        starCol[i * 3 + 1] = brightness * 0.88;
        starCol[i * 3 + 2] = brightness * 1.0;
      } else if (tint < 0.82) {
        // Pale cyan-ice
        starCol[i * 3] = brightness * 0.58;
        starCol[i * 3 + 1] = brightness * 0.86;
        starCol[i * 3 + 2] = brightness * 0.96;
      } else if (tint < 0.94) {
        // Soft warm gold star
        starCol[i * 3] = brightness * 0.95;
        starCol[i * 3 + 1] = brightness * 0.82;
        starCol[i * 3 + 2] = brightness * 0.6;
      } else {
        // Faint violet nebula star
        starCol[i * 3] = brightness * 0.78;
        starCol[i * 3 + 1] = brightness * 0.56;
        starCol[i * 3 + 2] = brightness * 0.95;
      }
    }

    const sGeo = new THREE.BufferGeometry();
    sGeo.setAttribute('position', new THREE.BufferAttribute(starPos, 3));
    sGeo.setAttribute('color', new THREE.BufferAttribute(starCol, 3));

    // 2. Subtle spiral galactic nebula dust (r = 32..135)
    const nebPos = new Float32Array(NEBULA_DUST_COUNT * 3);
    const nebCol = new Float32Array(NEBULA_DUST_COUNT * 3);

    const arms = 3;
    for (let i = 0; i < NEBULA_DUST_COUNT; i++) {
      const t = rand();
      const r = 30 + Math.pow(t, 0.85) * 105;
      const armIndex = i % arms;
      const armOffset = (armIndex / arms) * Math.PI * 2;
      const spiralTwist = (r - 30) * 0.042;
      const scatter = (rand() - 0.5) * (0.55 + t * 0.55);
      const angle = armOffset + spiralTwist + scatter;

      nebPos[i * 3] = Math.cos(angle) * r;
      nebPos[i * 3 + 1] = (rand() - 0.5) * (5.5 + (1 - t) * 7.5);
      nebPos[i * 3 + 2] = Math.sin(angle) * r;

      const huePick = rand();
      const intensity = 0.18 + (1 - t) * 0.25;
      if (huePick < 0.5) {
        // Deep cyan-indigo
        nebCol[i * 3] = 0.06 * intensity * 3.0;
        nebCol[i * 3 + 1] = 0.34 * intensity * 2.2;
        nebCol[i * 3 + 2] = 0.65 * intensity * 2.0;
      } else if (huePick < 0.82) {
        // Electric violet-blue
        nebCol[i * 3] = 0.25 * intensity * 2.0;
        nebCol[i * 3 + 1] = 0.22 * intensity * 2.0;
        nebCol[i * 3 + 2] = 0.72 * intensity * 2.0;
      } else {
        // Subtle magenta nebula hint
        nebCol[i * 3] = 0.55 * intensity * 1.8;
        nebCol[i * 3 + 1] = 0.14 * intensity * 1.8;
        nebCol[i * 3 + 2] = 0.58 * intensity * 1.8;
      }
    }

    const nGeo = new THREE.BufferGeometry();
    nGeo.setAttribute('position', new THREE.BufferAttribute(nebPos, 3));
    nGeo.setAttribute('color', new THREE.BufferAttribute(nebCol, 3));

    return { starGeometry: sGeo, nebulaGeometry: nGeo };
  }, []);

  useFrame((_, delta) => {
    const dt = Math.min(delta, 0.05);
    if (starPointsRef.current) {
      starPointsRef.current.rotation.y += dt * 0.0025;
    }
    if (nebulaPointsRef.current) {
      nebulaPointsRef.current.rotation.y += dt * 0.006;
    }
  });

  return (
    <group name="starfield-backdrop">
      <points ref={starPointsRef} geometry={starGeometry} frustumCulled={false}>
        <pointsMaterial
          size={0.9}
          sizeAttenuation
          vertexColors
          transparent
          opacity={0.85}
          depthWrite={false}
          toneMapped={false}
        />
      </points>
      <points ref={nebulaPointsRef} geometry={nebulaGeometry} frustumCulled={false}>
        <pointsMaterial
          size={1.75}
          sizeAttenuation
          vertexColors
          transparent
          opacity={0.28}
          blending={THREE.AdditiveBlending}
          depthWrite={false}
          toneMapped={false}
        />
      </points>
    </group>
  );
}
