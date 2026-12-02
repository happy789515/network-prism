import { useEffect, useRef } from 'react';
import { useFrame, useThree } from '@react-three/fiber';
import { OrbitControls } from '@react-three/drei';
import * as THREE from 'three';
import type { ComponentRef } from 'react';
import { sceneBuffer } from '../store/ringBuffer';
import { usePrismStore } from '../store/usePrismStore';
import { computeSatellitePosition } from './prismPalette';

const DEFAULT_CAMERA_POS = new THREE.Vector3(0, 36, 78);
const ORIGIN = new THREE.Vector3(0, 0, 0);

// Pre-allocated scratch vectors for Zero-GC useFrame camera tracking
const _targetPos = new THREE.Vector3();
const _desiredCamPos = new THREE.Vector3();
const _offsetDir = new THREE.Vector3();
const _satPos = new THREE.Vector3();
const _appliedShakeOffset = new THREE.Vector3();

const SHAKE_DECAY_WINDOW_SEC = 0.42;

/**
 * OrbitControls rig with smooth damping and camera warp/tracking
 * when `selectedNode` changes or resets to `(0, 0, 0)`.
 */
export function CameraRig(): JSX.Element {
  const controlsRef = useRef<ComponentRef<typeof OrbitControls>>(null);
  const { camera } = useThree();

  const selectedNode = usePrismStore((s) => s.selectedNode);
  const prevSelectionKeyRef = useRef<string>('none');
  const flyActiveRef = useRef(false);
  const userInteractingRef = useRef(false);

  const selectionKey = selectedNode ? `${selectedNode.kind}:${selectedNode.id}` : 'none';

  useEffect(() => {
    if (prevSelectionKeyRef.current !== selectionKey) {
      prevSelectionKeyRef.current = selectionKey;
      flyActiveRef.current = true;
    }
  }, [selectionKey]);

  useFrame((state, delta) => {
    const controls = controlsRef.current;
    if (!controls) return;

    // Undo previous frame's micro-shake offset before OrbitControls reads/updates pose
    if (_appliedShakeOffset.lengthSq() > 0) {
      camera.position.sub(_appliedShakeOffset);
      controls.target.sub(_appliedShakeOffset);
      _appliedShakeOffset.set(0, 0, 0);
    }

    const dt = Math.min(delta, 0.05);
    const elapsedSec = state.clock.elapsedTime;
    const currentSelected = usePrismStore.getState().selectedNode;

    // 1. Resolve target position in 3D space (Zero-GC)
    let hasValidTarget = false;
    let desiredDistance = 78;

    if (currentSelected === null) {
      _targetPos.copy(ORIGIN);
      hasValidTarget = true;
      desiredDistance = 78;
    } else if (currentSelected.kind === 'core') {
      _targetPos.copy(ORIGIN);
      hasValidTarget = true;
      desiredDistance = 36;
    } else if (currentSelected.kind === 'process') {
      const pid = Number(currentSelected.id);
      const sat = sceneBuffer.satellites.get(pid);
      if (sat) {
        computeSatellitePosition(sat, sceneBuffer.cosmosTimeSec, _satPos);
        _targetPos.copy(_satPos);
        hasValidTarget = true;
        desiredDistance = 16;
      } else {
        _targetPos.copy(ORIGIN);
      }
    } else if (currentSelected.kind === 'remote') {
      const bh = sceneBuffer.blackHoles.get(currentSelected.id);
      const star = sceneBuffer.remoteStars.get(currentSelected.id);
      if (bh && bh.dissolvingAtSec === null) {
        _targetPos.set(bh.x, bh.y, bh.z);
        hasValidTarget = true;
        desiredDistance = 18;
      } else if (star) {
        _targetPos.set(star.x, star.y, star.z);
        hasValidTarget = true;
        desiredDistance = 24;
      } else if (bh) {
        _targetPos.set(bh.x, bh.y, bh.z);
        hasValidTarget = true;
        desiredDistance = 18;
      } else {
        _targetPos.copy(ORIGIN);
      }
    }

    // 2. Smoothly damp OrbitControls target toward selected node (or origin)
    const targetLerp = 1 - Math.exp(-dt * 5.5);
    controls.target.lerp(_targetPos, targetLerp);

    // 3. Smooth fly-to camera position only after selection change until user orbits or arrival
    if (flyActiveRef.current && !userInteractingRef.current && hasValidTarget) {
      if (currentSelected === null) {
        // Gently return to home overview angle if camera was zoomed way in
        if (camera.position.distanceTo(ORIGIN) < 42) {
          _desiredCamPos.copy(DEFAULT_CAMERA_POS);
          camera.position.lerp(_desiredCamPos, 1 - Math.exp(-dt * 3.8));
          if (camera.position.distanceTo(_desiredCamPos) < 0.75) {
            flyActiveRef.current = false;
          }
        } else {
          flyActiveRef.current = false;
        }
      } else {
        // Approach from a clean outward/elevated angle
        if (currentSelected.kind === 'core') {
          _offsetDir.copy(camera.position).sub(_targetPos);
          if (_offsetDir.lengthSq() < 0.001) {
            _offsetDir.set(0, 0.45, 1);
          }
          _offsetDir.normalize();
        } else {
          _offsetDir.copy(_targetPos);
          if (_offsetDir.lengthSq() < 0.001) {
            _offsetDir.set(0, 0.35, 1);
          } else {
            _offsetDir.normalize();
            _offsetDir.y += 0.38;
            _offsetDir.normalize();
          }
        }

        _desiredCamPos.copy(_targetPos).addScaledVector(_offsetDir, desiredDistance);
        camera.position.lerp(_desiredCamPos, 1 - Math.exp(-dt * 4.2));

        if (camera.position.distanceTo(_desiredCamPos) < 0.6) {
          flyActiveRef.current = false;
        }
      }
    }

    controls.update();

    // 4. Damped zero-GC camera micro-shake on planet collision impact (zero permanent drift)
    if (elapsedSec < sceneBuffer.cameraShakeUntilSec && sceneBuffer.cameraShakeIntensity > 0) {
      const rem = Math.min(
        1,
        Math.max(0, (sceneBuffer.cameraShakeUntilSec - elapsedSec) / SHAKE_DECAY_WINDOW_SEC),
      );
      const amp = rem * rem * sceneBuffer.cameraShakeIntensity * 0.52;
      _appliedShakeOffset.set(
        (Math.sin(elapsedSec * 67.3) + 0.5 * Math.cos(elapsedSec * 113.1)) * amp,
        (Math.cos(elapsedSec * 73.7) + 0.5 * Math.sin(elapsedSec * 97.9)) * amp,
        Math.sin(elapsedSec * 59.1 + 1.3) * 0.7 * amp,
      );
      camera.position.add(_appliedShakeOffset);
      controls.target.add(_appliedShakeOffset);
    }
  });

  return (
    <OrbitControls
      ref={controlsRef}
      makeDefault
      enableDamping
      dampingFactor={0.05}
      minDistance={6}
      maxDistance={220}
      rotateSpeed={0.65}
      zoomSpeed={0.9}
      onStart={() => {
        userInteractingRef.current = true;
        flyActiveRef.current = false;
      }}
      onEnd={() => {
        userInteractingRef.current = false;
      }}
    />
  );
}
