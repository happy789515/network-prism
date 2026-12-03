import { useEffect, useMemo, useRef } from 'react';
import { useFrame } from '@react-three/fiber';
import * as THREE from 'three';
import { LOCAL_HOST_ID, type HostConnectionHealth, type HostInfoDto } from '../types/network';
import { sceneBuffer } from '../store/ringBuffer';
import { usePrismStore } from '../store/usePrismStore';

const CONDUIT_VERTEX_SHADER = /* glsl */ `
  varying vec2 vUv;
  varying vec3 vNormal;
  varying vec3 vViewDir;

  void main() {
    vUv = uv;
    vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
    vNormal = normalize(normalMatrix * normal);
    vViewDir = normalize(-mvPos.xyz);
    gl_Position = projectionMatrix * mvPos;
  }
`;

const CONDUIT_FRAGMENT_SHADER = /* glsl */ `
  uniform float uTime;
  uniform float uViewOpacity;
  uniform float uState;         // 1.0 = connected, 2.0 = connecting, 3.0 = simulated, 4.0 = error/auth-failed
  uniform float uFlowDir;       // 0.0 = idle heartbeat, 1.0 = upload (local -> remote), -1.0 = download
  uniform float uFlowSpeed;
  uniform float uTransferBoost; // 0.0 = idle, >0.0 = active file transfer intensity
  uniform vec3 uColorPrimary;
  uniform vec3 uColorPulse;

  varying vec2 vUv;
  varying vec3 vNormal;
  varying vec3 vViewDir;

  void main() {
    float t = vUv.x;

    // Smoothly blend into both CoreStar coronas at endpoints
    float endFade = smoothstep(0.0, 0.07, t) * smoothstep(1.0, 0.93, t);

    // Soft cylindrical core-to-rim falloff
    float rim = abs(dot(normalize(vNormal), normalize(vViewDir)));
    float coreProfile = pow(clamp(rim, 0.0, 1.0), 1.35);

    float pattern = 1.0;
    float pulse = 0.0;
    float baseAlpha = 0.24;

    if (uState < 1.5) {
      // Connected: continuous quantum tether + gentle travelling heartbeat (or directional transfer stream)
      if (abs(uFlowDir) > 0.1) {
        float phase = fract(t * 5.0 - uTime * uFlowSpeed * uFlowDir);
        pulse = pow(smoothstep(0.0, 0.25, phase) * smoothstep(0.75, 0.25, phase), 1.6);
        baseAlpha = 0.34 + 0.26 * uTransferBoost;
      } else {
        float waveFwd = pow(max(0.0, sin((t * 3.0 - uTime * uFlowSpeed) * 6.2831853)), 8.0);
        float waveRev = pow(max(0.0, sin((t * 3.0 + uTime * uFlowSpeed * 0.85) * 6.2831853)), 10.0);
        pulse = max(waveFwd, waveRev * 0.65);
        baseAlpha = 0.22;
      }
    } else if (uState < 2.5) {
      // Connecting: searching/syncing dashed stream from local -> remote
      float dash = smoothstep(0.35, 0.65, sin((t * 16.0 - uTime * 2.4) * 6.2831853) * 0.5 + 0.5);
      float sweep = pow(max(0.0, sin((t - uTime * 0.6) * 6.2831853)), 4.0);
      pattern = 0.2 + 0.8 * dash;
      pulse = sweep * 0.85;
      baseAlpha = 0.28;
    } else if (uState < 3.5) {
      // Simulated (demo galaxy): subtle holographic dashed filament
      float dash = smoothstep(0.4, 0.65, sin((t * 22.0 - uTime * 0.5) * 6.2831853) * 0.5 + 0.5);
      pattern = 0.25 + 0.75 * dash;
      pulse = 0.25 * pow(max(0.0, sin((t * 2.0 - uTime * 0.2) * 6.2831853)), 6.0);
      baseAlpha = 0.16;
    } else {
      // Error / auth-failed: broken pulsing warning filament
      float dash = step(0.45, fract(t * 14.0));
      float warnBlink = 0.45 + 0.55 * sin(uTime * 3.8);
      pattern = dash * warnBlink;
      baseAlpha = 0.22;
    }

    vec3 col = mix(uColorPrimary, uColorPulse, clamp(pulse * 0.85 + uTransferBoost * 0.35, 0.0, 1.0));
    float intensity = 0.82 + pulse * (0.65 + uTransferBoost * 0.9);
    float alpha = endFade * coreProfile * pattern * (baseAlpha + pulse * 0.42) * uViewOpacity;

    if (alpha < 0.004) discard;
    gl_FragColor = vec4(col * intensity, alpha);
  }
`;

function resolveConduitStyle(host: HostInfoDto): {
  visible: boolean;
  stateCode: number;
  primaryHex: string;
  pulseHex: string;
  flowSpeed: number;
} {
  const health: HostConnectionHealth = host.health;
  if (health === 'disconnected') {
    return {
      visible: false,
      stateCode: 0,
      primaryHex: '#38bdf8',
      pulseHex: '#67e8f9',
      flowSpeed: 0,
    };
  }
  if (health === 'connecting') {
    return {
      visible: true,
      stateCode: 2.0,
      primaryHex: '#38bdf8',
      pulseHex: '#bae6fd',
      flowSpeed: 0.65,
    };
  }
  if (health === 'simulated' || host.isDemo) {
    return {
      visible: true,
      stateCode: 3.0,
      primaryHex: '#38bdf8',
      pulseHex: '#7dd3fc',
      flowSpeed: 0.16,
    };
  }
  if (health === 'auth-failed' || health === 'error') {
    return {
      visible: true,
      stateCode: 4.0,
      primaryHex: health === 'auth-failed' ? '#fbbf24' : '#fb7185',
      pulseHex: '#fecdd3',
      flowSpeed: 0.2,
    };
  }
  // Connected (real host)
  if (host.transport === 'ssh-tunnel') {
    return {
      visible: true,
      stateCode: 1.0,
      primaryHex: '#818cf8',
      pulseHex: '#c084fc',
      flowSpeed: 0.22,
    };
  }
  return {
    visible: true,
    stateCode: 1.0,
    primaryHex: '#22d3ee',
    pulseHex: '#34d399',
    flowSpeed: 0.24,
  };
}

interface ConduitMeshProps {
  host: HostInfoDto;
}

function SingleWarpConduit({ host }: ConduitMeshProps): JSX.Element | null {
  const style = resolveConduitStyle(host);
  const ringRef = useRef<THREE.Mesh>(null);
  const viewOpacityRef = useRef(1.0);

  const originKey = `${host.galaxyOrigin[0].toFixed(2)},${host.galaxyOrigin[1].toFixed(2)},${host.galaxyOrigin[2].toFixed(2)}`;

  const geometry = useMemo(() => {
    const [gx, gy, gz] = host.galaxyOrigin;
    const dist = Math.hypot(gx, gy, gz);
    const arcHeight = Math.min(54, Math.max(22, dist * 0.14));
    const start = new THREE.Vector3(0, 0, 0);
    const mid = new THREE.Vector3(gx * 0.5, gy * 0.5 + arcHeight, gz * 0.5);
    const end = new THREE.Vector3(gx, gy, gz);
    const curve = new THREE.QuadraticBezierCurve3(start, mid, end);
    return new THREE.TubeGeometry(curve, 56, 0.36, 8, false);
  }, [originKey]);

  const material = useMemo(() => {
    return new THREE.ShaderMaterial({
      vertexShader: CONDUIT_VERTEX_SHADER,
      fragmentShader: CONDUIT_FRAGMENT_SHADER,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      uniforms: {
        uTime: { value: 0 },
        uViewOpacity: { value: 1.0 },
        uState: { value: style.stateCode },
        uFlowDir: { value: 0.0 },
        uFlowSpeed: { value: style.flowSpeed },
        uTransferBoost: { value: 0.0 },
        uColorPrimary: { value: new THREE.Color(style.primaryHex) },
        uColorPulse: { value: new THREE.Color(style.pulseHex) },
      },
    });
  }, []);

  useEffect(() => {
    material.uniforms.uState.value = style.stateCode;
    material.uniforms.uFlowSpeed.value = style.flowSpeed;
    (material.uniforms.uColorPrimary.value as THREE.Color).set(style.primaryHex);
    (material.uniforms.uColorPulse.value as THREE.Color).set(style.pulseHex);
  }, [material, style.stateCode, style.flowSpeed, style.primaryHex, style.pulseHex]);

  useEffect(() => {
    return () => {
      geometry.dispose();
    };
  }, [geometry]);

  useEffect(() => {
    return () => {
      material.dispose();
    };
  }, [material]);

  useFrame((_, rawDelta) => {
    const dt = Math.min(rawDelta, 0.05);
    const targetOpacity = sceneBuffer.viewMode === 'universe' ? 1.0 : 0.16;
    viewOpacityRef.current = THREE.MathUtils.damp(
      viewOpacityRef.current,
      targetOpacity,
      4.5,
      dt,
    );

    material.uniforms.uTime.value = sceneBuffer.cosmosTimeSec;
    material.uniforms.uViewOpacity.value = viewOpacityRef.current;

    if (ringRef.current) {
      ringRef.current.rotation.z = sceneBuffer.cosmosTimeSec * 0.45;
      ringRef.current.rotation.x = Math.PI * 0.5 + Math.sin(sceneBuffer.cosmosTimeSec * 0.4) * 0.14;
      const ringMat = ringRef.current.material as THREE.MeshBasicMaterial;
      ringMat.opacity =
        (style.stateCode === 1.0 ? 0.42 : 0.2) * viewOpacityRef.current;
    }
  });

  if (!style.visible) return null;

  const dist = Math.hypot(host.galaxyOrigin[0], host.galaxyOrigin[1], host.galaxyOrigin[2]);
  if (dist < 1) return null;

  return (
    <group>
      <mesh geometry={geometry} material={material} frustumCulled={false} />
      {style.stateCode === 1.0 || style.stateCode === 2.0 ? (
        <mesh
          ref={ringRef}
          position={[host.galaxyOrigin[0], host.galaxyOrigin[1], host.galaxyOrigin[2]]}
          rotation={[Math.PI * 0.5, 0, 0]}
        >
          <ringGeometry args={[5.4, 5.9, 48]} />
          <meshBasicMaterial
            color={style.pulseHex}
            transparent
            opacity={0.4}
            side={THREE.DoubleSide}
            depthWrite={false}
            blending={THREE.AdditiveBlending}
          />
        </mesh>
      ) : null}
    </group>
  );
}

/**
 * Renders quantum warp conduits between My PC (`(0,0,0)`) and connected remote
 * galaxies based on actual `HostConnectionHealth` rather than raw control-plane packets.
 */
export function WarpConduit(): JSX.Element {
  const hosts = usePrismStore((s) => s.hosts);

  const remoteHosts = useMemo(
    () => hosts.filter((h) => h.hostId !== LOCAL_HOST_ID),
    [hosts],
  );

  return (
    <group name="warp-conduits">
      {remoteHosts.map((host) => (
        <SingleWarpConduit key={host.hostId} host={host} />
      ))}
    </group>
  );
}
