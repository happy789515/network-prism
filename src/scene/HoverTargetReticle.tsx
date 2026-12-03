import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { useFrame } from '@react-three/fiber';
import { Html } from '@react-three/drei';
import * as THREE from 'three';
import { isProcessDestroyed, sceneBuffer } from '../store/ringBuffer';
import { usePrismStore } from '../store/usePrismStore';
import { computeSatellitePosition } from './prismPalette';
import {
  clearHoverTarget,
  getHoverTargetSnapshot,
  hoverLiveState,
  subscribeHoverTarget,
  type HoverTargetMeta,
} from './hoverTargetState';

const RETICLE_VERTEX_SHADER = /* glsl */ `
  varying vec2 vUv;

  void main() {
    vUv = position.xy;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

/**
 * Camera-facing SF holographic targeting reticle:
 * - 4 rotating outer corner-arc brackets + cardinal tick crosshairs
 * - Counter-rotating inner segmented lock ring with gentle breathing pulse
 * - Subtle HDR halo (> 1.0) so selective Bloom adds a crisp neon rim
 */
const RETICLE_FRAGMENT_SHADER = /* glsl */ `
  uniform float uTime;
  uniform float uAppear;
  uniform vec3 uColor;

  varying vec2 vUv;

  void main() {
    if (uAppear <= 0.005) discard;

    float r = length(vUv);
    if (r < 0.36 || r > 1.0) discard;

    float angle = atan(vUv.y, vUv.x);

    // Outer 4-quadrant rotating corner brackets (r ~= 0.72 .. 0.82)
    float outerAngle = angle - uTime * 0.52;
    float outerNorm = fract(outerAngle / 6.28318530718);
    float quadPhase = abs(fract(outerNorm * 4.0) - 0.5) * 2.0;
    float bracketArc = 1.0 - smoothstep(0.46, 0.56, quadPhase);
    float outerRingBand = exp(-pow((r - 0.77) / 0.036, 2.0));
    float outerBrackets = outerRingBand * bracketArc;

    // 4 crisp cardinal lock-on ticks extending slightly beyond the outer bracket
    float tickPhase = abs(fract((outerNorm + 0.125) * 4.0) - 0.5) * 2.0;
    float tickAngular = 1.0 - smoothstep(0.032, 0.068, tickPhase);
    float tickRadial = smoothstep(0.75, 0.80, r) * (1.0 - smoothstep(0.92, 0.97, r));
    float cardinalTicks = tickAngular * tickRadial;

    // Fine full outer hairline guide circle so the lock boundary feels unmistakable
    float outerHairline = exp(-pow((r - 0.77) / 0.011, 2.0)) * 0.34;

    // Counter-rotating inner dashed halo ring (r ~= 0.56)
    float innerAngle = angle + uTime * 0.85;
    float innerNorm = fract(innerAngle / 6.28318530718);
    float dashPhase = abs(fract(innerNorm * 16.0) - 0.5) * 2.0;
    float innerDash = 0.25 + 0.75 * (1.0 - smoothstep(0.36, 0.54, dashPhase));
    float innerRing = exp(-pow((r - 0.56) / 0.022, 2.0)) * innerDash * 0.78;

    // Soft additive lock aura
    float aura = exp(-pow((r - 0.67) / 0.14, 2.0)) * 0.24;

    float pulse = 0.88 + 0.12 * sin(uTime * 4.2);
    float mask = (outerBrackets * 1.15 + cardinalTicks * 1.1 + outerHairline + innerRing + aura) * pulse;
    float alpha = clamp(mask * uAppear, 0.0, 0.96);
    if (alpha <= 0.004) discard;

    // Selective HDR intensity (>1.0 on bright arcs & ticks) for crisp SF bloom
    vec3 whiteCore = vec3(1.85, 1.95, 2.1);
    vec3 hdr = uColor * (1.35 + outerBrackets * 0.75 + cardinalTicks * 0.85)
             + whiteCore * (outerBrackets * 0.28 + cardinalTicks * 0.35);

    gl_FragColor = vec4(hdr * pulse * uAppear, alpha);
  }
`;

// Pre-allocated scratch objects for strict Zero-GC inside useFrame
const _worldPos = new THREE.Vector3();
const _camUp = new THREE.Vector3();
const _targetColor = new THREE.Color('#00F0FF');
const _curColor = new THREE.Color('#00F0FF');

function isHoveredTargetSelected(
  target: HoverTargetMeta | null,
  selectedNode: ReturnType<typeof usePrismStore.getState>['selectedNode'],
  activeHostId: string,
): boolean {
  if (!target || !selectedNode) return false;
  const selHostId = selectedNode.hostId ?? activeHostId;
  if (target.kind === 'core') {
    return selectedNode.kind === 'core' && (selectedNode.hostId ?? selectedNode.id) === target.hostId;
  }
  if (target.kind === 'process') {
    return selectedNode.kind === 'process' && `${selHostId}:${selectedNode.id}` === target.bufferKey;
  }
  // remote or blackhole both map to selectedNode.kind === 'remote'
  return selectedNode.kind === 'remote' && `${selHostId}:${selectedNode.id}` === target.bufferKey;
}

/**
 * Unified 3D Holographic Targeting Reticle + Single-Instance Hover Hint Pill.
 * - Tracks orbiting satellites and static cosmic objects in world space at 60fps (Zero-GC).
 * - React re-renders ONLY when the hovered target ID or static metadata changes.
 */
export function HoverTargetReticle(): JSX.Element {
  const hoveredTarget = useSyncExternalStore(
    subscribeHoverTarget,
    getHoverTargetSnapshot,
    getHoverTargetSnapshot,
  );
  const cinematicHidden = usePrismStore((s) => s.cinematicHidden);
  const selectedNode = usePrismStore((s) => s.selectedNode);
  const activeHostId = usePrismStore((s) => s.activeHostId);

  const rootGroupRef = useRef<THREE.Group>(null);
  const reticlePlaneRef = useRef<THREE.Mesh>(null);
  const equatorRingRef = useRef<THREE.Mesh>(null);
  const pillGroupRef = useRef<THREE.Group>(null);

  const appearRef = useRef(0);
  const lastChangeSeqRef = useRef(-1);
  const lastAccentHexRef = useRef('#00F0FF');

  const assets = useMemo(() => {
    const planeGeo = new THREE.PlaneGeometry(2, 2);
    const equatorGeo = new THREE.RingGeometry(0.92, 0.985, 64);
    const uniforms = {
      uTime: { value: 0 },
      uAppear: { value: 0 },
      uColor: { value: new THREE.Vector3(0, 0.94, 1.0) },
    };
    const reticleMat = new THREE.ShaderMaterial({
      vertexShader: RETICLE_VERTEX_SHADER,
      fragmentShader: RETICLE_FRAGMENT_SHADER,
      uniforms,
      transparent: true,
      depthWrite: false,
      depthTest: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      toneMapped: false,
    });
    const equatorMat = new THREE.MeshBasicMaterial({
      color: '#00F0FF',
      transparent: true,
      opacity: 0.42,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      depthWrite: false,
      toneMapped: false,
    });
    return { planeGeo, equatorGeo, uniforms, reticleMat, equatorMat };
  }, []);

  useEffect(() => {
    return () => {
      assets.planeGeo.dispose();
      assets.equatorGeo.dispose();
      assets.reticleMat.dispose();
      assets.equatorMat.dispose();
    };
  }, [assets]);

  useFrame((state, delta) => {
    const root = rootGroupRef.current;
    const reticlePlane = reticlePlaneRef.current;
    const equatorRing = equatorRingRef.current;
    const pillGroup = pillGroupRef.current;
    if (!root || !reticlePlane || !equatorRing) return;

    const dt = Math.min(delta, 0.05);
    const elapsedSec = state.clock.elapsedTime;
    const target = hoverLiveState.current;

    if (!target) {
      appearRef.current = THREE.MathUtils.lerp(appearRef.current, 0, 1 - Math.exp(-dt * 18));
      if (appearRef.current <= 0.01) {
        appearRef.current = 0;
        root.visible = false;
        return;
      }
      assets.uniforms.uTime.value = elapsedSec;
      assets.uniforms.uAppear.value = appearRef.current;
      assets.equatorMat.opacity = 0.36 * appearRef.current;
      reticlePlane.quaternion.copy(state.camera.quaternion);
      return;
    }

    // Validate live existence & resolve up-to-date 60fps world position (Zero-GC)
    let resolvedRadius = hoverLiveState.liveUpdated
      ? hoverLiveState.liveRadius
      : target.visualRadius;

    if (target.kind === 'process') {
      const sat = sceneBuffer.satellites.get(target.bufferKey);
      const nowMs =
        sceneBuffer.latestSummary.timestampMs > 0
          ? sceneBuffer.latestSummary.timestampMs
          : Date.now();
      const collision = sceneBuffer.activeCollisions.get(target.bufferKey);
      if (
        !sat ||
        (collision && collision.impacted) ||
        isProcessDestroyed(sat.pid, nowMs, sat.hostId)
      ) {
        clearHoverTarget(target.id);
        root.visible = false;
        return;
      }
      // Compute live orbital position directly so there is zero 1-frame lag behind ProcessSatellites
      computeSatellitePosition(sat, sceneBuffer.cosmosTimeSec, _worldPos);
    } else if (target.kind === 'remote') {
      const star = sceneBuffer.remoteStars.get(target.bufferKey);
      if (!star || sceneBuffer.blackHoles.has(target.bufferKey)) {
        clearHoverTarget(target.id);
        root.visible = false;
        return;
      }
      _worldPos.set(star.x, star.y, star.z);
    } else if (target.kind === 'blackhole') {
      const bh = sceneBuffer.blackHoles.get(target.bufferKey);
      if (!bh || bh.dissolvingAtSec !== null) {
        clearHoverTarget(target.id);
        root.visible = false;
        return;
      }
      _worldPos.set(bh.x, bh.y, bh.z);
    } else {
      // core star
      const origin = sceneBuffer.galaxyOrigins.get(target.hostId);
      if (origin) {
        _worldPos.set(origin[0], origin[1], origin[2]);
      } else {
        _worldPos.set(target.x, target.y, target.z);
      }
    }

    // Trigger crisp lock-on pop-in animation whenever the hovered target ID changes
    if (lastChangeSeqRef.current !== hoverLiveState.changeSeq) {
      lastChangeSeqRef.current = hoverLiveState.changeSeq;
      appearRef.current = 0.08;
    }

    appearRef.current = THREE.MathUtils.lerp(appearRef.current, 1, 1 - Math.exp(-dt * 18));
    const appear = appearRef.current;

    // Update accent color smoothly (Zero-GC)
    if (lastAccentHexRef.current !== target.accentHex) {
      lastAccentHexRef.current = target.accentHex;
      _targetColor.set(target.accentHex);
    }
    _curColor.lerp(_targetColor, 1 - Math.exp(-dt * 16));
    assets.uniforms.uColor.value.set(_curColor.r, _curColor.g, _curColor.b);
    assets.equatorMat.color.copy(_curColor).multiplyScalar(1.35);

    // Distance-adaptive reticle radius so both close satellites and far stars feel unmistakable
    const camDist = state.camera.position.distanceTo(_worldPos);
    const screenFloorRadius = Math.min(24, Math.max(1.55, camDist * 0.027));
    const baseRadius = Math.max(resolvedRadius * 1.85, screenFloorRadius);
    // Lock-on snap: starts slightly wider (1.38x) and tightens briskly onto target (1.0x)
    const lockSnap = 1 + (1 - appear) * 0.38;
    const reticleRadius = baseRadius * lockSnap;

    root.visible = true;
    root.position.copy(_worldPos);

    reticlePlane.scale.setScalar(reticleRadius);
    reticlePlane.quaternion.copy(state.camera.quaternion);

    const eqRadius = Math.max(resolvedRadius * 1.5, baseRadius * 0.82) * lockSnap;
    equatorRing.scale.setScalar(eqRadius);
    equatorRing.rotation.z = -elapsedSec * 0.65;
    assets.equatorMat.opacity = 0.36 * appear;

    assets.uniforms.uTime.value = elapsedSec;
    assets.uniforms.uAppear.value = appear;

    // Float the compact hover hint pill cleanly above the reticle along camera up axis
    if (pillGroup) {
      _camUp.set(0, 1, 0).applyQuaternion(state.camera.quaternion);
      pillGroup.position.copy(_camUp).multiplyScalar(baseRadius * 1.18 + camDist * 0.006);
    }
  });

  const isSelected = isHoveredTargetSelected(hoveredTarget, selectedNode, activeHostId);

  return (
    <group ref={rootGroupRef} name="hover-target-reticle" visible={false}>
      {/* Camera-facing HDR holographic bracket reticle */}
      <mesh
        ref={reticlePlaneRef}
        geometry={assets.planeGeo}
        material={assets.reticleMat}
        renderOrder={12}
        frustumCulled={false}
        raycast={() => null}
      />

      {/* Grounded 3D equatorial halo ring for depth parallax */}
      <mesh
        ref={equatorRingRef}
        geometry={assets.equatorGeo}
        material={assets.equatorMat}
        rotation={[Math.PI / 2, 0, 0]}
        renderOrder={11}
        frustumCulled={false}
        raycast={() => null}
      />

      {/* Single-instance compact hover tooltip pill with clickable cue */}
      <group ref={pillGroupRef}>
        {!cinematicHidden && hoveredTarget && (
          <Html center zIndexRange={[10, 0]} style={{ pointerEvents: 'none' }}>
            <div
              className="px-2.5 py-1.5 rounded-md font-mono text-[10px] whitespace-nowrap bg-slate-950/92 text-slate-100 border backdrop-blur-sm shadow-[0_6px_22px_rgba(2,6,23,0.75)]"
              style={{
                borderColor: `${hoveredTarget.accentHex}99`,
                boxShadow: `0 0 18px ${hoveredTarget.accentHex}38, 0 6px 20px rgba(2,6,23,0.75)`,
              }}
            >
              <div className="flex items-center gap-1.5">
                <span
                  className="rounded px-1 py-[1px] text-[8px] font-bold tracking-[0.12em] border"
                  style={{
                    color: hoveredTarget.accentHex,
                    borderColor: `${hoveredTarget.accentHex}66`,
                    backgroundColor: `${hoveredTarget.accentHex}1f`,
                  }}
                >
                  {hoveredTarget.badge}
                </span>
                <span className="font-semibold text-slate-50">
                  {hoveredTarget.isFavorite && <span className="mr-1 text-amber-400">★</span>}
                  {hoveredTarget.label}
                </span>
              </div>

              {hoveredTarget.sublabel && (
                <div className="mt-0.5 text-[9.5px] text-slate-300/90 tabular-nums">
                  {hoveredTarget.sublabel}
                </div>
              )}

              <div
                className="mt-1 pt-1 border-t border-slate-700/60 flex items-center gap-1.5 text-[9px] font-semibold tracking-wide"
                style={{ color: hoveredTarget.accentHex }}
              >
                <span
                  className="inline-block h-1.5 w-1.5 rounded-full animate-pulse"
                  style={{
                    backgroundColor: hoveredTarget.accentHex,
                    boxShadow: `0 0 6px ${hoveredTarget.accentHex}`,
                  }}
                />
                <span>{isSelected ? '선택됨 · 클릭하여 포커스' : '클릭하여 상세 보기'}</span>
              </div>
            </div>
          </Html>
        )}
      </group>
    </group>
  );
}
