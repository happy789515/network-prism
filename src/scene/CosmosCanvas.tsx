import { Canvas } from '@react-three/fiber';
import { EffectComposer, Bloom } from '@react-three/postprocessing';
import { usePrismStore } from '../store/usePrismStore';
import { StarfieldBackdrop } from './StarfieldBackdrop';
import { CosmosClockDriver } from './CosmosClockDriver';
import { CoreStar } from './CoreStar';
import { ProcessSatellites } from './ProcessSatellites';
import { OuterGalaxyStars } from './OuterGalaxyStars';
import { BlackHoleField } from './BlackHoleField';
import { PacketPhotonPool } from './PacketPhotonPool';
import { PlanetCollisionEffect } from './PlanetCollisionEffect';
import { WarpConduit } from './WarpConduit';
import { CameraRig } from './CameraRig';

/**
 * Full-screen R3F 3D outer-space network canvas with selective HDR Bloom
 * post-processing (`luminanceThreshold={1.0}`).
 */
export function CosmosCanvas(): JSX.Element {
  return (
    <Canvas
      dpr={[1, 2]}
      camera={{ position: [0, 36, 78], fov: 50, near: 0.5, far: 2400 }}
      gl={{
        antialias: true,
        powerPreference: 'high-performance',
        alpha: false,
      }}
      onPointerMissed={() => {
        usePrismStore.getState().selectNode(null);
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
      <PacketPhotonPool />
      <PlanetCollisionEffect />
      <CameraRig />

      <EffectComposer multisampling={0}>
        <Bloom mipmapBlur luminanceThreshold={1.0} intensity={1.05} radius={0.72} />
      </EffectComposer>
    </Canvas>
  );
}
