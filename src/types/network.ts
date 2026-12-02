export type ProtocolKind = 'HTTPS' | 'TCP' | 'UDP' | 'DNS' | 'ICMP';

export type PacketDirection = 'inbound' | 'outbound';

export type CaptureMode = 'simulation' | 'live';

export type SimulationPreset =
  | 'idle-orbit'
  | 'daily-browsing'
  | 'warp-download'
  | 'radar-sweep'
  | 'supernova-stress';

export type CaptureHealth =
  | 'running'
  | 'elevation-required'
  | 'fallback-simulation'
  | 'stopped'
  | 'error';

export interface ProcessNodeDto {
  pid: number;
  name: string;
  bytesInPerSec: number;
  bytesOutPerSec: number;
  totalBytes: number;
  activeConnections: number;
}

export interface RemoteStarDto {
  ip: string;
  hostname: string | null;
  subnetGroup: string;
  primaryProtocol: ProtocolKind;
  bytesPerSec: number;
  totalBytes: number;
  packetCount: number;
}

export interface PhotonSpawnDto {
  pid: number;
  processName: string;
  remoteIp: string;
  protocol: ProtocolKind;
  direction: PacketDirection;
  bytes: number;
  weight: number;
  absorbed?: boolean;
}

export interface ResolvedHostPatchDto {
  ip: string;
  hostname: string;
}

export interface TickSummaryDto {
  timestampMs: number;
  packetsPerSec: number;
  bytesInPerSec: number;
  bytesOutPerSec: number;
  activeProcesses: number;
  activeRemoteStars: number;
}

export interface PacketTickBatch {
  seq: number;
  summary: TickSummaryDto;
  processes: ProcessNodeDto[];
  remoteStars: RemoteStarDto[];
  photons: PhotonSpawnDto[];
  resolvedHosts: ResolvedHostPatchDto[];
}

export interface CaptureStatusDto {
  mode: CaptureMode;
  health: CaptureHealth;
  preset: SimulationPreset;
  isAdmin: boolean;
  boundInterfaceIp: string | null;
  message: string | null;
}

export interface KillProcessResultDto {
  pid: number;
  processName: string | null;
  success: boolean;
  simulated: boolean;
  message: string;
}

export interface BlockedIpDto {
  ip: string;
  hostname: string | null;
  subnetGroup: string;
  primaryProtocol: ProtocolKind;
  blockedAtMs: number;
  simulated: boolean;
  absorbedPackets: number;
}

export interface BlockIpResultDto {
  ip: string;
  hostname: string | null;
  success: boolean;
  simulated: boolean;
  blocked: boolean;
  message: string;
}
