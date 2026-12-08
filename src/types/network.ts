export const LOCAL_HOST_ID = 'local';

export type HostOs = 'windows' | 'linux';

export type HostTransportMode = 'direct' | 'ssh-tunnel';

export type HostConnectionHealth =
  | 'connected'
  | 'connecting'
  | 'disconnected'
  | 'auth-failed'
  | 'error'
  | 'simulated';

export type SshAuthMode = 'key' | 'password';

export type RemoteAgentStatus = 'unknown' | 'not-installed' | 'outdated' | 'ready';

export interface SshTunnelConfigDto {
  sshHost: string;
  sshPort: number;
  sshUser: string;
  authMode?: SshAuthMode;
  identityFile: string | null;
  remoteAgentPort: number;
}

export interface HostTopologyMetaDto {
  interfaceName: string | null;
  subnetCidr: string | null;
  subnetMask: string | null;
  gatewayIp: string | null;
  parentHostId: string | null;
  tunnelViaHost: string | null;
}

export interface HostInfoDto {
  hostId: string;
  label: string;
  os: HostOs;
  transport: HostTransportMode;
  endpoint: string | null;
  sshConfig: SshTunnelConfigDto | null;
  hostIps: string[];
  health: HostConnectionHealth;
  simulated: boolean;
  allowControl: boolean;
  galaxyOrigin: [number, number, number];
  message: string | null;
  sshPasswordCached?: boolean;
  isDemo?: boolean;
  agentStatus?: RemoteAgentStatus;
  remoteAgentVersion?: string | null;
  expectedAgentVersion?: string | null;
  autoConnect?: boolean;
  topology?: HostTopologyMetaDto | null;
}

export interface RegisterHostRequestDto {
  label: string;
  os: HostOs;
  transport: HostTransportMode;
  endpoint: string | null;
  sshConfig: SshTunnelConfigDto | null;
  token: string;
  sshPassword?: string | null;
  autoConnect: boolean;
}

export interface UpdateHostRequestDto {
  hostId: string;
  label: string;
  os: HostOs;
  transport: HostTransportMode;
  endpoint: string | null;
  sshConfig: SshTunnelConfigDto | null;
  token?: string | null;
  sshPassword?: string | null;
  autoConnect: boolean;
}

export type ProtocolKind = 'HTTPS' | 'TCP' | 'UDP' | 'DNS' | 'ICMP';

export type PacketDirection = 'inbound' | 'outbound';

export type CaptureMode = 'simulation' | 'live';

export type SimulationPreset =
  | 'idle-orbit'
  | 'daily-browsing'
  | 'warp-download'
  | 'radar-sweep'
  | 'supernova-stress'
  | 'anomaly-burst';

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
  hostId?: string;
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
  hostId?: string;
  pid: number;
  processName: string | null;
  success: boolean;
  simulated: boolean;
  message: string;
}

export interface BlockedIpDto {
  hostId?: string;
  ip: string;
  hostname: string | null;
  subnetGroup: string;
  primaryProtocol: ProtocolKind;
  blockedAtMs: number;
  simulated: boolean;
  absorbedPackets: number;
}

export interface BlockIpResultDto {
  hostId?: string;
  ip: string;
  hostname: string | null;
  success: boolean;
  simulated: boolean;
  blocked: boolean;
  message: string;
}

export interface DeployAgentResultDto {
  hostId: string;
  ok: boolean;
  arch: string | null;
  setcapApplied: boolean;
  message: string;
}

export type AnomalyKind = 'traffic-spike' | 'port-scan-burst' | 'new-host-outbound';

export type AnomalySeverity = 'warning' | 'critical';

export interface AnomalyAlertDto {
  id: string;
  timestampMs: number;
  hostId: string;
  hostLabel: string;
  kind: AnomalyKind;
  severity: AnomalySeverity;
  title: string;
  reason: string;
  remoteIp: string | null;
  hostname: string | null;
  pid: number | null;
  processName: string | null;
  metricValue: number;
  acknowledged: boolean;
}

export interface BackgroundSettingsDto {
  minimizeToTrayOnClose: boolean;
  anomalyNotificationsEnabled: boolean;
  monitoringPaused: boolean;
  unreadAlertCount: number;
}
