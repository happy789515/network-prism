import { useEffect, useRef } from 'react';
import { useFrame, useThree } from '@react-three/fiber';
import { OrbitControls } from '@react-three/drei';
import * as THREE from 'three';
import type { ComponentRef } from 'react';
import { LOCAL_HOST_ID } from '../types/network';
import { satKey, sceneBuffer, starKey } from '../store/ringBuffer';
import { usePrismStore } from '../store/usePrismStore';
import { computeSatellitePosition } from './prismPalette';

const UNIVERSE_CAMERA_POS = new THREE.Vector3(0, 310, 520);
const ORIGIN = new THREE.Vector3(0, 0, 0);
const CORE_OVERVIEW_DISTANCE = 86;

// Pre-allocated scratch vectors for Zero-GC useFrame camera tracking
const _galaxyOrigin = new THREE.Vector3();
const _nodeOrigin = new THREE.Vector3();
const _targetPos = new THREE.Vector3();
const _desiredCamPos = new THREE.Vector3();
const _offsetDir = new THREE.Vector3();
const _satPos = new THREE.Vector3();
const _appliedShakeOffset = new THREE.Vector3();

const SHAKE_DECAY_WINDOW_SEC = 0.42;

/**
 * OrbitControls rig (`maxDistance = 950`) with smooth damping and camera warp/tracking
 * across Universe View, active Galaxy origin, and selected node world positions.
 */
export function CameraRig(): JSX.Element {
  const controlsRef = useRef<ComponentRef<typeof OrbitControls>>(null);
  const { camera } = useThree();

  const selectedNode = usePrismStore((s) => s.selectedNode);
  const activeHostId = usePrismStore((s) => s.activeHostId);
  const viewMode = usePrismStore((s) => s.viewMode);
  const cameraWarpSeq = usePrismStore((s) => s.cameraWarpSeq);

  const selectionKey = selectedNode
    ? `${selectedNode.kind}:${selectedNode.hostId ?? activeHostId}:${selectedNode.id}`
    : 'none';
  const warpTriggerKey = `${viewMode}|${activeHostId}|${selectionKey}|${cameraWarpSeq}`;

  const prevWarpKeyRef = useRef<string>(warpTriggerKey);
  const flyActiveRef = useRef(false);
  const userInteractingRef = useRef(false);

  useEffect(() => {
    if (prevWarpKeyRef.current !== warpTriggerKey) {
      prevWarpKeyRef.current = warpTriggerKey;
      userInteractingRef.current = false;
      flyActiveRef.current = true;
    }
  }, [warpTriggerKey]);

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
    const storeState = usePrismStore.getState();
    const currentSelected = storeState.selectedNode;
    const curActiveHostId = storeState.activeHostId || LOCAL_HOST_ID;
    const curViewMode = storeState.viewMode;

    const activeOriginTuple = sceneBuffer.galaxyOrigins.get(curActiveHostId);
    if (activeOriginTuple) {
      _galaxyOrigin.set(activeOriginTuple[0], activeOriginTuple[1], activeOriginTuple[2]);
    } else {
      _galaxyOrigin.copy(ORIGIN);
    }

    // 1. Resolve target position in 3D space (Zero-GC)
    let hasValidTarget = false;
    let desiredDistance = 78;

    if (currentSelected === null) {
      if (curViewMode === 'universe') {
        _targetPos.copy(ORIGIN);
      } else {
        _targetPos.copy(_galaxyOrigin);
      }
      hasValidTarget = true;
    } else if (currentSelected.kind === 'core') {
      const coreHostId = currentSelected.hostId ?? currentSelected.id ?? curActiveHostId;
      const coreOrigin = sceneBuffer.galaxyOrigins.get(coreHostId);
      if (coreOrigin) {
        _targetPos.set(coreOrigin[0], coreOrigin[1], coreOrigin[2]);
      } else {
        _targetPos.copy(_galaxyOrigin);
      }
      hasValidTarget = true;
      desiredDistance = CORE_OVERVIEW_DISTANCE;
    } else if (currentSelected.kind === 'process') {
      const pid = Number(currentSelected.id);
      const hostId = currentSelected.hostId ?? curActiveHostId;
      const sat = sceneBuffer.satellites.get(satKey(hostId, pid));
      if (sat) {
        computeSatellitePosition(sat, sceneBuffer.cosmosTimeSec, _satPos);
        _targetPos.copy(_satPos);
        _nodeOrigin.set(sat.galaxyOrigin[0], sat.galaxyOrigin[1], sat.galaxyOrigin[2]);
        hasValidTarget = true;
        desiredDistance = 16;
      } else {
        _targetPos.copy(_galaxyOrigin);
        _nodeOrigin.copy(_galaxyOrigin);
        hasValidTarget = true;
      }
    } else if (currentSelected.kind === 'remote') {
      const hostId = currentSelected.hostId ?? curActiveHostId;
      const key = starKey(hostId, currentSelected.id);
      const bh = sceneBuffer.blackHoles.get(key);
      const star = sceneBuffer.remoteStars.get(key);
      const hostOrigin = sceneBuffer.galaxyOrigins.get(hostId);
      if (hostOrigin) {
        _nodeOrigin.set(hostOrigin[0], hostOrigin[1], hostOrigin[2]);
      } else {
        _nodeOrigin.copy(_galaxyOrigin);
      }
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
        _targetPos.copy(_nodeOrigin);
        hasValidTarget = true;
      }
    }

    // 2. Smoothly damp OrbitControls target toward selected node or galaxy/universe origin
    const targetLerp = 1 - Math.exp(-dt * 5.5);
    controls.target.lerp(_targetPos, targetLerp);

    // 3. Smooth warp fly-to camera position when selection, activeHostId, or viewMode changes
    if (flyActiveRef.current && !userInteractingRef.current && hasValidTarget) {
      if (currentSelected === null) {
        if (curViewMode === 'universe') {
          _desiredCamPos.copy(UNIVERSE_CAMERA_POS);
        } else {
          _desiredCamPos.set(_galaxyOrigin.x, _galaxyOrigin.y + 36, _galaxyOrigin.z + 78);
        }
        camera.position.lerp(_desiredCamPos, 1 - Math.exp(-dt * 4.2));
        if (camera.position.distanceTo(_desiredCamPos) < 0.75) {
          flyActiveRef.current = false;
        }
      } else {
        if (currentSelected.kind === 'core') {
          _offsetDir.copy(camera.position).sub(_targetPos);
          if (_offsetDir.lengthSq() < 0.001) {
            _offsetDir.set(0, 0.45, 1);
          }
          _offsetDir.normalize();
          if (_offsetDir.y < 0.4) {
            _offsetDir.y = 0.4;
            _offsetDir.normalize();
          }
        } else {
          _offsetDir.copy(_targetPos).sub(_nodeOrigin);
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
      maxDistance={950}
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
