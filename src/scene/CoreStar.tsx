import { useEffect, useMemo, useRef, useState } from 'react';
import { useFrame } from '@react-three/fiber';
import { Html } from '@react-three/drei';
import * as THREE from 'three';
import { sceneBuffer } from '../store/ringBuffer';
import { usePrismStore } from '../store/usePrismStore';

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

    vec3 innerCore = vec3(1.15, 1.85, 2.45);
    vec3 solarCyan = vec3(0.05, 1.45, 2.25);
    vec3 rimViolet = vec3(0.45, 0.85, 2.55);

    vec3 baseColor = mix(solarCyan, innerCore, plasma * 0.7 + ndotv * 0.3);
    vec3 finalColor = mix(baseColor, rimViolet, fresnel * 0.65);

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

  varying vec3 vNormal;
  varying vec3 vViewDir;

  void main() {
    vec3 n = normalize(vNormal);
    vec3 v = normalize(vViewDir);
    float rim = 1.0 - abs(dot(n, v));
    float aura = pow(clamp(rim, 0.0, 1.0), 3.0);
    float shimmer = 0.9 + 0.1 * sin(uTime * 2.8);

    vec3 coronaColor = vec3(0.08, 1.35, 2.15);
    float alpha = aura * (0.42 + uPulse * 0.24) * shimmer * uHighlight;
    gl_FragColor = vec4(coronaColor * (1.2 + uPulse * 0.4), clamp(alpha, 0.0, 0.85));
  }
`;

/**
 * Central glowing `My PC` star at `(0, 0, 0)` with animated plasma & Fresnel corona.
 * Clickable to select `{ kind: 'core', id: 'core' }`.
 */
export function CoreStar(): JSX.Element {
  const groupRef = useRef<THREE.Group>(null);
  const coronaMeshRef = useRef<THREE.Mesh>(null);
  const ringRef = useRef<THREE.Mesh>(null);
  const smoothPulseRef = useRef(0.2);
  const [hovered, setHovered] = useState(false);

  const selectedNode = usePrismStore((s) => s.selectedNode);
  const isSelected = selectedNode?.kind === 'core';
  const hasOtherSelection = selectedNode !== null && !isSelected;

  useEffect(() => {
    return () => {
      document.body.style.cursor = 'auto';
    };
  }, []);

  const coreUniforms = useMemo(
    () => ({
      uTime: { value: 0 },
      uPulse: { value: 0.2 },
      uHighlight: { value: 1.0 },
    }),
    [],
  );

  const coronaUniforms = useMemo(
    () => ({
      uTime: { value: 0 },
      uPulse: { value: 0.2 },
      uHighlight: { value: 1.0 },
    }),
    [],
  );

  useFrame((state, delta) => {
    const dt = Math.min(delta, 0.05);
    const elapsed = state.clock.elapsedTime;
    const summary = sceneBuffer.latestSummary;
    const totalRate = summary.bytesInPerSec + summary.bytesOutPerSec;
    const normalizedRate = Math.min(Math.log10(1 + totalRate) / 7.5, 1.25);

    smoothPulseRef.current = THREE.MathUtils.lerp(
      smoothPulseRef.current,
      0.15 + normalizedRate * 0.85,
      1 - Math.exp(-dt * 4.5),
    );

    const pulse = smoothPulseRef.current;
    const highlightTarget = isSelected ? 1.22 : hasOtherSelection ? 0.68 : hovered ? 1.12 : 1.0;

    coreUniforms.uTime.value = elapsed;
    coreUniforms.uPulse.value = pulse;
    coreUniforms.uHighlight.value = THREE.MathUtils.lerp(
      coreUniforms.uHighlight.value,
      highlightTarget,
      1 - Math.exp(-dt * 8),
    );

    coronaUniforms.uTime.value = elapsed;
    coronaUniforms.uPulse.value = pulse;
    coronaUniforms.uHighlight.value = coreUniforms.uHighlight.value;

    if (coronaMeshRef.current) {
      const coronaScale = 1 + Math.sin(elapsed * 2.1) * 0.025 + pulse * 0.08;
      coronaMeshRef.current.scale.setScalar(coronaScale);
    }

    if (ringRef.current) {
      ringRef.current.rotation.z = elapsed * 0.35;
    }
  });

  return (
    <group ref={groupRef} position={[0, 0, 0]}>
      {/* Central photosphere core */}
      <mesh
        onClick={(e) => {
          e.stopPropagation();
          usePrismStore.getState().selectNode({ kind: 'core', id: 'core' });
        }}
        onPointerOver={(e) => {
          e.stopPropagation();
          setHovered(true);
          document.body.style.cursor = 'pointer';
        }}
        onPointerOut={() => {
          setHovered(false);
          document.body.style.cursor = 'auto';
        }}
      >
        <sphereGeometry args={[2.05, 48, 48]} />
        <shaderMaterial
          vertexShader={CORE_VERTEX_SHADER}
          fragmentShader={CORE_FRAGMENT_SHADER}
          uniforms={coreUniforms}
          toneMapped={false}
        />
      </mesh>

      {/* Outer Fresnel corona aura */}
      <mesh ref={coronaMeshRef} raycast={() => null}>
        <sphereGeometry args={[3.15, 32, 32]} />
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

      {/* Selection / hover orbital reticle */}
      {(isSelected || hovered) && (
        <mesh ref={ringRef} rotation={[Math.PI / 2, 0, 0]} raycast={() => null}>
          <ringGeometry args={[3.45, 3.62, 64]} />
          <meshBasicMaterial
            color={isSelected ? '#00F0FF' : '#7dd3fc'}
            transparent
            opacity={isSelected ? 0.85 : 0.45}
            side={THREE.DoubleSide}
            depthWrite={false}
            toneMapped={false}
          />
        </mesh>
      )}

      {/* Crisp screen-space label */}
      <Html position={[0, -3.2, 0]} center zIndexRange={[5, 0]} style={{ pointerEvents: 'none' }}>
        <div
          className={`px-2 py-0.5 rounded font-mono text-[10px] tracking-[0.18em] whitespace-nowrap border transition-colors ${
            isSelected
              ? 'bg-cyan-950/85 text-cyan-200 border-cyan-400/70 shadow-[0_0_12px_rgba(0,240,255,0.45)]'
              : 'bg-slate-950/65 text-cyan-300/80 border-cyan-500/25'
          }`}
        >
          MY PC
        </div>
      </Html>
    </group>
  );
}
