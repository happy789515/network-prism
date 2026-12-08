import { useEffect, useState } from 'react';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { Canvas } from '@react-three/fiber';
import { EffectComposer, Bloom } from '@react-three/postprocessing';
import { setWindowMinimized } from '../store/ringBuffer';
import { usePrismStore } from '../store/usePrismStore';
import { useSettingsStore } from '../store/useSettingsStore';
import { StarfieldBackdrop } from './StarfieldBackdrop';
import { CosmosClockDriver } from './CosmosClockDriver';
import { CoreStar } from './CoreStar';
import { ProcessSatellites } from './ProcessSatellites';
import { OuterGalaxyStars } from './OuterGalaxyStars';
import { BlackHoleField } from './BlackHoleField';
import { PacketPhotonPool } from './PacketPhotonPool';
import { PlanetCollisionEffect } from './PlanetCollisionEffect';
import { WarpConduit } from './WarpConduit';
import { TopologyLinks } from './TopologyLinks';
import { FileTransferVfx } from './FileTransferVfx';
import { HoverTargetReticle } from './HoverTargetReticle';
import { clearAllHoverTargets } from './hoverTargetState';
import { CameraRig } from './CameraRig';

function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

/**
 * Tracks whether the app window is truly minimized (iconic in the Windows taskbar),
 * distinct from merely unfocused/visible on screen. Unfocused visible windows keep
 * full 60fps rendering, while truly minimized windows suspend the R3F render loop
 * to avoid unnecessary GPU/CPU burn.
 */
function useWindowMinimized(): boolean {
  const [minimized, setMinimized] = useState(false);

  useEffect(() => {
    let active = true;

    const applyMinimized = (next: boolean) => {
      if (!active) return;
      setMinimized(next);
    };

    if (isTauriRuntime()) {
      let unlisten: UnlistenFn | null = null;
      void listen<boolean>('window-minimized-changed', (event) => {
        applyMinimized(Boolean(event.payload));
      })
        .then((fn) => {
          if (active) {
            unlisten = fn;
          } else {
            fn();
          }
        })
        .catch(() => {
          // Ignore if Tauri event bridge is unavailable.
        });

      return () => {
        active = false;
        if (unlisten) unlisten();
      };
    }

    const onVisibilityChange = () => {
      applyMinimized(document.hidden);
    };
    applyMinimized(document.hidden);
    document.addEventListener('visibilitychange', onVisibilityChange);

    return () => {
      active = false;
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, []);

  return minimized;
}

/**
 * Tracks browser/WebView2 window focus so the optional unfocused power-save
 * setting (`keepFpsWhenUnfocused === false`) can suspend the 3D render loop
 * when the user switches to another window.
 */
function useWindowFocused(): boolean {
  const [focused, setFocused] = useState<boolean>(() =>
    typeof document !== 'undefined' ? document.hasFocus() : true,
  );

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onFocus = () => setFocused(true);
    const onBlur = () => setFocused(false);
    window.addEventListener('focus', onFocus);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('blur', onBlur);
    };
  }, []);

  return focused;
}

/**
 * Full-screen R3F 3D outer-space network canvas with selective HDR Bloom
 * post-processing (`luminanceThreshold={1.0}`).
 */
export function CosmosCanvas(): JSX.Element {
  const isMinimized = useWindowMinimized();
  const isWindowFocused = useWindowFocused();

  const bloomEnabled = useSettingsStore((s) => s.bloomEnabled);
  const bloomIntensity = useSettingsStore((s) => s.bloomIntensity);
  const maxDpr = useSettingsStore((s) => s.maxDpr);
  const keepFpsWhenUnfocused = useSettingsStore((s) => s.keepFpsWhenUnfocused);

  const shouldPauseRender = isMinimized || (!keepFpsWhenUnfocused && !isWindowFocused);

  useEffect(() => {
    setWindowMinimized(shouldPauseRender);
    return () => {
      setWindowMinimized(false);
    };
  }, [shouldPauseRender]);

  useEffect(() => {
    return () => {
      clearAllHoverTargets();
    };
  }, []);

  return (
    <Canvas
      frameloop={shouldPauseRender ? 'never' : 'always'}
      dpr={[1, maxDpr]}
      camera={{ position: [0, 36, 78], fov: 50, near: 0.5, far: 2400 }}
      gl={{
        antialias: true,
        powerPreference: 'high-performance',
        alpha: false,
      }}
      onPointerMissed={() => {
        usePrismStore.getState().selectNode(null);
      }}
      onPointerLeave={() => {
        clearAllHoverTargets();
      }}
    >
      <color attach="background" args={['#030712']} />
      <fog attach="fog" args={['#030712', 480, 1650]} />

      <ambientLight intensity={0.25} />
      <pointLight position={[0, 0, 0]} intensity={2.4} distance={65} decay={1.5} color="#38bdf8" />

      <CosmosClockDriver />
      <StarfieldBackdrop />
      <CoreStar />
      <ProcessSatellites />
      <OuterGalaxyStars />
      <BlackHoleField />
      <WarpConduit />
      <TopologyLinks />
      <FileTransferVfx />
      <PacketPhotonPool />
      <PlanetCollisionEffect />
      <HoverTargetReticle />
      <CameraRig />

      {bloomEnabled && (
        <EffectComposer multisampling={0}>
          <Bloom
            mipmapBlur
            luminanceThreshold={1.0}
            intensity={1.05 * bloomIntensity}
            radius={0.72}
          />
        </EffectComposer>
      )}
    </Canvas>
  );
}
