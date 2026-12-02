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

/**
 * Central glowing `My PC` star at `(0, 0, 0)` with animated plasma & Fresnel corona,
 * plus a Holographic Chrono-Ring during DVR replay/time-freeze.
 * Clickable to select `{ kind: 'core', id: 'core' }`.
 */
export function CoreStar(): JSX.Element {
  const groupRef = useRef<THREE.Group>(null);
  const coronaMeshRef = useRef<THREE.Mesh>(null);
  const ringRef = useRef<THREE.Mesh>(null);
  const chronoGroupRef = useRef<THREE.Group>(null);
  const innerChronoRef = useRef<THREE.Mesh>(null);
  const smoothPulseRef = useRef(0.2);
  const coreTimeRef = useRef(0);
  const chronoMixRef = useRef(0);
  const chronoPausedRef = useRef(0);
  const [hovered, setHovered] = useState(false);

  const selectedNode = usePrismStore((s) => s.selectedNode);
  const isSelected = selectedNode?.kind === 'core';
  const hasOtherSelection = selectedNode !== null && !isSelected;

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

  const chronoAssets = useMemo(() => {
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
  }, []);

  useEffect(() => {
    return () => {
      document.body.style.cursor = 'auto';
      chronoAssets.outerGeo.dispose();
      chronoAssets.outerMat.dispose();
      chronoAssets.innerGeo.dispose();
      chronoAssets.innerMat.dispose();
    };
  }, [chronoAssets]);

  useFrame((_, delta) => {
    const dt = Math.min(delta, 0.05);
    const timeScale = sceneBuffer.replayMode
      ? sceneBuffer.replayPaused
        ? 0.12
        : sceneBuffer.playbackSpeed
      : 1.0;
    coreTimeRef.current += dt * timeScale;
    const coreTime = coreTimeRef.current;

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

    if (coronaMeshRef.current) {
      const coronaScale = 1 + Math.sin(coreTime * 2.1) * 0.025 + pulse * 0.08;
      coronaMeshRef.current.scale.setScalar(coronaScale);
    }

    if (ringRef.current) {
      ringRef.current.rotation.z = coreTime * 0.35;
    }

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

      {/* Holographic Chrono-Ring VFX (visible during DVR replay / time-freeze) */}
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
