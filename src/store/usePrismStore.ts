import { Channel, invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { create, type StoreApi, type UseBoundStore } from 'zustand';
import {
  LOCAL_HOST_ID,
  type AnomalyAlertDto,
  type BackgroundSettingsDto,
  type BlockedIpDto,
  type BlockIpResultDto,
  type CaptureMode,
  type CaptureStatusDto,
  type DeployAgentResultDto,
  type HostInfoDto,
  type HostTopologyMetaDto,
  type KillProcessResultDto,
  type PacketDirection,
  type PacketTickBatch,
  type PhotonSpawnDto,
  type ProcessNodeDto,
  type ProtocolKind,
  type RegisterHostRequestDto,
  type RemoteStarDto,
  type ResolvedHostPatchDto,
  type SimulationPreset,
  type TickSummaryDto,
  type UpdateHostRequestDto,
} from '../types/network';
import {
  DVR_MAX_BOOKMARKS,
  type DvrBookmark,
  type DvrHudSnapshot,
  type DvrMode,
  type DvrPlaybackSpeed,
} from '../types/dvr';
import { clearLinkActivity } from '../scene/prismPalette';
import {
  applyReplaySnapshot,
  clearAllBlackHoles,
  clearDestroyedProcesses,
  clearSatelliteOrbitCache,
  dissolveBlackHole,
  ingestTickBatch,
  isProcessDestroyed,
  markProcessDestroyed,
  satKey,
  sceneBuffer,
  setTopologyHighlight,
  spawnBlackHole,
  starKey,
  syncHostsToSceneBuffer,
  triggerPlanetCollision,
  unmarkProcessDestroyed,
  type SelectedNodeRef,
} from './ringBuffer';
import { dvrBuffer, EMPTY_DVR_HUD_SNAPSHOT } from './dvrBuffer';
import {
  buildTopologyGraph,
  buildTopologyHighlightState,
  EMPTY_TOPOLOGY_HIGHLIGHT,
} from './topologyIndex';
import { BrowserAnomalyEngine, getAnomalyMuteTarget } from './anomalyEngine';
import { useSettingsStore } from './useSettingsStore';

export interface ProtocolFilterState {
  HTTPS: boolean;
  TCP: boolean;
  UDP: boolean;
  DNS: boolean;
  ICMP: boolean;
}

export interface BlockRemoteIpMeta {
  hostname?: string | null;
  subnetGroup?: string;
  primaryProtocol?: ProtocolKind;
  hostId?: string;
}

export interface PrismStoreState {
  status: CaptureStatusDto;
  summary: TickSummaryDto;
  processes: ProcessNodeDto[];
  remoteStars: RemoteStarDto[];
  hosts: HostInfoDto[];
  activeHostId: string;
  viewMode: 'galaxy' | 'universe';
  cameraWarpSeq: number;
  multiGalaxyDemo: boolean;
  hostRegisterOpen: boolean;
  hostEditTargetId: string | null;
  filterPanelOpen: boolean;
  cinematicMode: boolean;
  cinematicHidden: boolean;
  protocolFilter: ProtocolFilterState;
  processSearch: string;
  selectedNode: SelectedNodeRef | null;
  paused: boolean;
  killingPids: Record<number, 'incoming' | 'impacting'>;
  lastKillResult: KillProcessResultDto | null;
  killedMockCount: number;
  blockedIps: Record<string, BlockedIpDto>;
  blockingIps: Record<string, 'collapsing' | 'dissolving'>;
  lastBlockResult: BlockIpResultDto | null;
  favoriteProcesses: string[];
  favoriteRemotes: string[];
  dvrMode: DvrMode;
  dvrSpeed: DvrPlaybackSpeed;
  dvrSnapshot: DvrHudSnapshot;
  dvrBookmarks: DvrBookmark[];
  dvrExpanded: boolean;
  topologyFocusMode: boolean;
  topologyViewMode: 'diagram' | 'list';
  topologyScope: 'ego' | 'full';
  topologyFloatingOpen: boolean;
  anomalyAlerts: AnomalyAlertDto[];
  unreadAnomalyCount: number;
  mutedAnomalyTargets: string[];
  anomalyPanelOpen: boolean;
  monitoringPaused: boolean;
  lastAnomalyAlert: AnomalyAlertDto | null;
  startStream: () => Promise<void>;
  refreshHosts: () => Promise<void>;
  registerHost: (req: RegisterHostRequestDto) => Promise<HostInfoDto>;
  updateHost: (req: UpdateHostRequestDto) => Promise<HostInfoDto>;
  removeHost: (hostId: string) => Promise<void>;
  connectHost: (hostId: string, sshPassword?: string) => Promise<void>;
  disconnectHost: (hostId: string) => Promise<void>;
  deployRemoteAgent: (hostId: string, sshPassword?: string) => Promise<DeployAgentResultDto>;
  setMultiGalaxyDemo: (enabled: boolean) => Promise<void>;
  focusGalaxy: (hostId: string, options?: { preserveSelection?: boolean }) => void;
  setUniverseView: () => void;
  setHostRegisterOpen: (open: boolean) => void;
  openHostEdit: (hostId: string) => void;
  setFilterPanelOpen: (open: boolean) => void;
  toggleFilterPanel: () => void;
  toggleCinematicMode: () => void;
  setCinematicHidden: (hidden: boolean) => void;
  setMode: (mode: CaptureMode) => Promise<void>;
  setPreset: (preset: SimulationPreset) => Promise<void>;
  toggleProtocol: (proto: ProtocolKind) => void;
  setProcessSearch: (query: string) => void;
  selectNode: (node: SelectedNodeRef | null) => void;
  setPaused: (paused: boolean) => void;
  setDvrExpanded: (expanded: boolean) => void;
  seekDvr: (targetMs: number, options?: { pause?: boolean }) => void;
  stepDvr: (deltaMs: number) => void;
  toggleDvrPlay: () => void;
  setDvrSpeed: (speed: DvrPlaybackSpeed) => void;
  returnToLive: () => void;
  addDvrBookmark: (label?: string) => void;
  removeDvrBookmark: (id: string) => void;
  jumpToDvrBookmark: (id: string) => void;
  syncReplayHud: (
    summary: TickSummaryDto,
    processes: ProcessNodeDto[],
    remoteStars: RemoteStarDto[],
    playheadMs: number,
  ) => void;
  requestElevation: () => Promise<void>;
  killProcess: (pid: number, processNameOrHostId?: string, hostId?: string) => Promise<void>;
  clearKillResult: () => void;
  restoreMockProcesses: () => Promise<void>;
  blockRemoteIp: (
    ip: string,
    metaOrHostname?: BlockRemoteIpMeta | string | null,
    proto?: ProtocolKind,
    hostId?: string,
  ) => Promise<void>;
  unblockRemoteIp: (ip: string, hostId?: string) => Promise<void>;
  clearAllBlockedIps: (hostId?: string) => Promise<void>;
  clearBlockResult: () => void;
  toggleFavoriteProcess: (processName: string) => void;
  toggleFavoriteRemote: (ip: string) => void;
  toggleTopologyFocusMode: () => void;
  setTopologyFocusMode: (enabled: boolean) => void;
  setTopologyViewMode: (mode: 'diagram' | 'list') => void;
  setTopologyScope: (scope: 'ego' | 'full') => void;
  setTopologyFloatingOpen: (open: boolean) => void;
  toggleTopologyFloatingOpen: () => void;
  setAnomalyPanelOpen: (open: boolean) => void;
  toggleAnomalyPanel: () => void;
  acknowledgeAnomalyAlert: (id: string) => void;
  acknowledgeAnomalyAlerts: () => Promise<void>;
  clearAnomalyAlerts: () => Promise<void>;
  muteAnomalyTarget: (target: string, alert?: AnomalyAlertDto) => Promise<void>;
  unmuteAnomalyTarget: (target: string) => Promise<void>;
  focusAnomalyAlert: (alert: AnomalyAlertDto) => void;
  dismissLastAnomalyToast: () => void;
  setMonitoringPaused: (paused: boolean) => Promise<void>;
  syncBackgroundSettings: (
    minimizeToTrayOnClose: boolean,
    anomalyNotificationsEnabled: boolean,
  ) => Promise<void>;
}

const INITIAL_SUMMARY: TickSummaryDto = {
  timestampMs: 0,
  packetsPerSec: 0,
  bytesInPerSec: 0,
  bytesOutPerSec: 0,
  activeProcesses: 0,
  activeRemoteStars: 0,
};

const INITIAL_STATUS: CaptureStatusDto = {
  mode: 'simulation',
  health: 'running',
  preset: 'daily-browsing',
  isAdmin: false,
  boundInterfaceIp: null,
  message: null,
};

const DEFAULT_LOCAL_HOST: HostInfoDto = {
  hostId: LOCAL_HOST_ID,
  label: 'My PC',
  os: 'windows',
  transport: 'direct',
  endpoint: null,
  sshConfig: null,
  hostIps: ['192.168.1.42'],
  health: 'connected',
  simulated: true,
  allowControl: true,
  galaxyOrigin: [0, 0, 0],
  message: null,
  isDemo: false,
  agentStatus: 'unknown',
  remoteAgentVersion: null,
  expectedAgentVersion: null,
  autoConnect: false,
  topology: {
    interfaceName: 'Ethernet',
    subnetCidr: '192.168.1.0/24',
    subnetMask: '255.255.255.0',
    gatewayIp: '192.168.1.1',
    parentHostId: null,
    tunnelViaHost: null,
  },
};

const UI_THROTTLE_MS = 200;
const MOCK_TICK_INTERVAL_MS = 25;
const FAVORITES_STORAGE_KEY = 'network-prism:favorites:v1';
const GALAXY_RING_RADIUS = 290;

function computeMockGalaxyOrigin(slot: number): [number, number, number] {
  const angle = (slot * Math.PI * 2) / 6;
  const x = Math.round(Math.cos(angle) * GALAXY_RING_RADIUS * 100) / 100;
  const z = Math.round(Math.sin(angle) * GALAXY_RING_RADIUS * 100) / 100;
  const y = slot % 2 === 0 ? 14 : -14;
  return [x, y, z];
}

interface StoredFavorites {
  processes: string[];
  remotes: string[];
}

function loadFavoritesFromStorage(): StoredFavorites {
  if (typeof window === 'undefined' || !window.localStorage) {
    return { processes: [], remotes: [] };
  }
  try {
    const raw = window.localStorage.getItem(FAVORITES_STORAGE_KEY);
    if (!raw) return { processes: [], remotes: [] };
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) {
      return { processes: [], remotes: [] };
    }
    const obj = parsed as Record<string, unknown>;
    const seenProc = new Set<string>();
    const processes: string[] = [];
    if (Array.isArray(obj.processes)) {
      for (const item of obj.processes) {
        if (typeof item === 'string') {
          const trimmed = item.trim();
          const key = trimmed.toLowerCase();
          if (trimmed && !seenProc.has(key)) {
            seenProc.add(key);
            processes.push(trimmed);
          }
        }
      }
    }
    const seenRemote = new Set<string>();
    const remotes: string[] = [];
    if (Array.isArray(obj.remotes)) {
      for (const item of obj.remotes) {
        if (typeof item === 'string') {
          const trimmed = item.trim();
          if (trimmed && !seenRemote.has(trimmed)) {
            seenRemote.add(trimmed);
            remotes.push(trimmed);
          }
        }
      }
    }
    return { processes, remotes };
  } catch {
    return { processes: [], remotes: [] };
  }
}

function saveFavoritesToStorage(processes: string[], remotes: string[]): void {
  if (typeof window === 'undefined' || !window.localStorage) {
    return;
  }
  try {
    window.localStorage.setItem(
      FAVORITES_STORAGE_KEY,
      JSON.stringify({ processes, remotes }),
    );
  } catch {
    // Ignore storage quota or sandbox restrictions.
  }
}

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.trim().split('.');
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const val = Number(part);
    if (!Number.isInteger(val) || val < 0 || val > 255) return null;
    nums.push(val);
  }
  return [nums[0], nums[1], nums[2], nums[3]];
}

function getProtectedIpReason(
  ip: string,
  boundInterfaceIp?: string | null,
): string | null {
  const octets = parseIpv4Octets(ip);
  if (!octets) {
    return '올바른 IPv4 주소 형식이 아닙니다.';
  }
  const [a, b] = octets;
  if (a === 0) {
    return '미지정 주소(0.0.0.0/8)는 시스템 보호를 위해 차단할 수 없습니다.';
  }
  if (a === 127) {
    return '로컬 루프백 주소(127.0.0.0/8)는 시스템 보호를 위해 차단할 수 없습니다.';
  }
  if (a === 169 && b === 254) {
    return '링크 로컬 주소(169.254.0.0/16)는 시스템 보호를 위해 차단할 수 없습니다.';
  }
  if (a >= 224 && a <= 239) {
    return '멀티캐스트 대역(224.0.0.0/4)은 차단할 수 없습니다.';
  }
  if (a >= 240) {
    return '브로드캐스트/예약 주소는 차단할 수 없습니다.';
  }
  if (boundInterfaceIp && ip.trim() === boundInterfaceIp.trim()) {
    return '현재 PC의 바인딩 인터페이스 IP는 차단할 수 없습니다.';
  }
  return null;
}

function deriveSubnetFromIp(ip: string): string {
  const octets = parseIpv4Octets(ip);
  if (!octets) return '0.0.0.0/16';
  return `${octets[0]}.${octets[1]}.0.0/16`;
}

function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

interface HostSnapshot {
  summary: TickSummaryDto;
  processes: ProcessNodeDto[];
  remoteStars: RemoteStarDto[];
  blockedIps: Record<string, BlockedIpDto>;
  killingPids: Record<number, 'incoming' | 'impacting'>;
  blockingIps: Record<string, 'collapsing' | 'dissolving'>;
}

const hostSnapshots = new Map<string, HostSnapshot>();
let localReplaySnapshot: {
  summary: TickSummaryDto;
  processes: ProcessNodeDto[];
  remoteStars: RemoteStarDto[];
} | null = null;

function createEmptyHostSnapshot(): HostSnapshot {
  return {
    summary: { ...INITIAL_SUMMARY },
    processes: [],
    remoteStars: [],
    blockedIps: {},
    killingPids: {},
    blockingIps: {},
  };
}

function getOrCreateHostSnapshot(hostId: string): HostSnapshot {
  let snap = hostSnapshots.get(hostId);
  if (!snap) {
    snap = createEmptyHostSnapshot();
    hostSnapshots.set(hostId, snap);
  }
  return snap;
}

function getVisibleHostLists(
  hostId: string,
  dvrMode: DvrMode,
  nowMs: number,
): {
  summary: TickSummaryDto;
  processes: ProcessNodeDto[];
  remoteStars: RemoteStarDto[];
  blockedIps: Record<string, BlockedIpDto>;
  killingPids: Record<number, 'incoming' | 'impacting'>;
  blockingIps: Record<string, 'collapsing' | 'dissolving'>;
} {
  const snap = getOrCreateHostSnapshot(hostId);
  if (hostId === LOCAL_HOST_ID && dvrMode === 'replay' && localReplaySnapshot) {
    return {
      summary: localReplaySnapshot.summary,
      processes: localReplaySnapshot.processes,
      remoteStars: localReplaySnapshot.remoteStars,
      blockedIps: snap.blockedIps,
      killingPids: snap.killingPids,
      blockingIps: snap.blockingIps,
    };
  }

  const visibleProcesses =
    sceneBuffer.destroyedPids.size > 0
      ? snap.processes.filter((p) => !isProcessDestroyed(p.pid, nowMs, hostId))
      : snap.processes;

  const blockedKeys = Object.keys(snap.blockedIps);
  const visibleRemoteStars =
    blockedKeys.length > 0
      ? snap.remoteStars.filter((s) => !(s.ip in snap.blockedIps))
      : snap.remoteStars;

  return {
    summary: snap.summary,
    processes: visibleProcesses,
    remoteStars: visibleRemoteStars,
    blockedIps: snap.blockedIps,
    killingPids: snap.killingPids,
    blockingIps: snap.blockingIps,
  };
}

function buildProjectedState(
  hosts: HostInfoDto[],
  activeHostId: string,
  viewMode: 'galaxy' | 'universe',
  dvrMode: DvrMode,
): {
  summary: TickSummaryDto;
  processes: ProcessNodeDto[];
  remoteStars: RemoteStarDto[];
  blockedIps: Record<string, BlockedIpDto>;
  killingPids: Record<number, 'incoming' | 'impacting'>;
  blockingIps: Record<string, 'collapsing' | 'dissolving'>;
} {
  const nowMs = Date.now();
  const activeView = getVisibleHostLists(activeHostId, dvrMode, nowMs);

  if (viewMode === 'galaxy') {
    return activeView;
  }

  let timestampMs = 0;
  let packetsPerSec = 0;
  let bytesInPerSec = 0;
  let bytesOutPerSec = 0;
  let activeProcesses = 0;
  let activeRemoteStars = 0;

  const hostIdsToSum = hosts.length > 0 ? hosts.map((h) => h.hostId) : [LOCAL_HOST_ID];
  for (let i = 0; i < hostIdsToSum.length; i += 1) {
    const hId = hostIdsToSum[i];
    const view = getVisibleHostLists(hId, dvrMode, nowMs);
    if (view.summary.timestampMs > timestampMs) {
      timestampMs = view.summary.timestampMs;
    }
    packetsPerSec += view.summary.packetsPerSec;
    bytesInPerSec += view.summary.bytesInPerSec;
    bytesOutPerSec += view.summary.bytesOutPerSec;
    activeProcesses += view.processes.length > 0 ? view.processes.length : view.summary.activeProcesses;
    activeRemoteStars +=
      view.remoteStars.length > 0 ? view.remoteStars.length : view.summary.activeRemoteStars;
  }

  return {
    summary: {
      timestampMs,
      packetsPerSec,
      bytesInPerSec,
      bytesOutPerSec,
      activeProcesses,
      activeRemoteStars,
    },
    processes: activeView.processes,
    remoteStars: activeView.remoteStars,
    blockedIps: activeView.blockedIps,
    killingPids: activeView.killingPids,
    blockingIps: activeView.blockingIps,
  };
}

interface MockProcessSeed {
  pid: number;
  name: string;
  connections: number;
}

interface MockStarSeed {
  ip: string;
  hostname: string;
  subnetGroup: string;
  protocol: ProtocolKind;
}

const MOCK_PROCESSES: MockProcessSeed[] = [
  { pid: 4120, name: 'chrome.exe', connections: 18 },
  { pid: 8340, name: 'discord.exe', connections: 7 },
  { pid: 11204, name: 'code.exe', connections: 9 },
  { pid: 15680, name: 'steam.exe', connections: 12 },
  { pid: 1084, name: 'svchost.exe', connections: 6 },
  { pid: 19420, name: 'spotify.exe', connections: 4 },
  { pid: 22108, name: 'obs64.exe', connections: 5 },
  { pid: 24912, name: 'node.exe', connections: 8 },
];

const DEMO_LINUX_PROCESSES: MockProcessSeed[] = [
  { pid: 1102, name: 'nginx', connections: 24 },
  { pid: 1420, name: 'postgres', connections: 16 },
  { pid: 904, name: 'sshd', connections: 4 },
  { pid: 2208, name: 'dockerd', connections: 11 },
];

const DEMO_WIN_BUILD_PROCESSES: MockProcessSeed[] = [
  { pid: 5120, name: 'msbuild.exe', connections: 9 },
  { pid: 6340, name: 'cargo.exe', connections: 14 },
  { pid: 7210, name: 'git.exe', connections: 5 },
];

const BASE_REMOTE_STARS: MockStarSeed[] = [
  { ip: '142.250.196.110', hostname: 'lax31s19-in-f14.1e100.net', subnetGroup: '142.250.0.0/16', protocol: 'HTTPS' },
  { ip: '142.250.207.46', hostname: 'nrt20s21-in-f14.1e100.net', subnetGroup: '142.250.0.0/16', protocol: 'UDP' },
  { ip: '104.16.132.229', hostname: 'cdn-edge-01.cloudflare.net', subnetGroup: '104.16.0.0/16', protocol: 'HTTPS' },
  { ip: '104.16.85.20', hostname: 'ws-gateway.discord.gg', subnetGroup: '104.16.0.0/16', protocol: 'UDP' },
  { ip: '162.159.135.42', hostname: 'voice-us-west.discord.media', subnetGroup: '162.159.0.0/16', protocol: 'UDP' },
  { ip: '52.96.165.130', hostname: 'outlook.office365.com', subnetGroup: '52.96.0.0/16', protocol: 'HTTPS' },
  { ip: '20.190.159.2', hostname: 'login.microsoftonline.com', subnetGroup: '20.190.0.0/16', protocol: 'HTTPS' },
  { ip: '140.82.121.4', hostname: 'lb-140-82-121-4-fra.github.com', subnetGroup: '140.82.0.0/16', protocol: 'HTTPS' },
  { ip: '185.199.108.153', hostname: 'raw.githubusercontent.com', subnetGroup: '185.199.0.0/16', protocol: 'HTTPS' },
  { ip: '151.101.1.69', hostname: 'fastly-cdn-edge.fastly.net', subnetGroup: '151.101.0.0/16', protocol: 'HTTPS' },
  { ip: '151.101.65.140', hostname: 'registry.npmjs.org', subnetGroup: '151.101.0.0/16', protocol: 'HTTPS' },
  { ip: '23.56.112.88', hostname: 'valve-cache-01.steamcontent.com', subnetGroup: '23.56.0.0/16', protocol: 'TCP' },
  { ip: '23.56.114.19', hostname: 'valve-cache-02.steamcontent.com', subnetGroup: '23.56.0.0/16', protocol: 'TCP' },
  { ip: '155.133.248.50', hostname: 'cm-sea-01.steampowered.com', subnetGroup: '155.133.0.0/16', protocol: 'TCP' },
  { ip: '1.1.1.1', hostname: 'one.one.one.one', subnetGroup: '1.1.0.0/16', protocol: 'DNS' },
  { ip: '8.8.8.8', hostname: 'dns.google', subnetGroup: '8.8.0.0/16', protocol: 'DNS' },
  { ip: '35.186.224.25', hostname: 'ap-gateway.spotify.com', subnetGroup: '35.186.0.0/16', protocol: 'TCP' },
  { ip: '54.230.144.71', hostname: 'd111111abcdef8.cloudfront.net', subnetGroup: '54.230.0.0/16', protocol: 'HTTPS' },
  { ip: '198.51.100.44', hostname: 'probe-node-44.net-diag.org', subnetGroup: '198.51.0.0/16', protocol: 'ICMP' },
  { ip: '203.0.113.77', hostname: 'scan-relay-77.example.net', subnetGroup: '203.0.0.0/16', protocol: 'TCP' },
];

const DEMO_PEER_STAR_LINUX: MockStarSeed = {
  ip: '10.42.0.15',
  hostname: 'prod-linux.internal',
  subnetGroup: '10.42.0.0/16',
  protocol: 'HTTPS',
};

const DEMO_PEER_STAR_WIN: MockStarSeed = {
  ip: '10.42.0.22',
  hostname: 'win-build.internal',
  subnetGroup: '10.42.0.0/16',
  protocol: 'TCP',
};

const DEMO_LOCAL_STAR: MockStarSeed = {
  ip: '192.168.1.42',
  hostname: 'my-pc.local',
  subnetGroup: '192.168.0.0/16',
  protocol: 'HTTPS',
};

const ANOMALY_EXFIL_STAR: MockStarSeed = {
  ip: '198.18.99.201',
  hostname: 'exfil-node-99.untrusted.net',
  subnetGroup: '198.18.0.0/16',
  protocol: 'HTTPS',
};

const ANOMALY_SCAN_STARS: MockStarSeed[] = Array.from({ length: 16 }, (_, i) => {
  const third = 20 + Math.floor(i / 8);
  const fourth = 10 + (i % 8) * 11;
  return {
    ip: `198.18.${third}.${fourth}`,
    hostname: `probe-${third}-${fourth}.scan.net`,
    subnetGroup: '198.18.0.0/16',
    protocol: i % 3 === 0 ? 'ICMP' : 'TCP',
  };
});

const STRESS_SUBNETS = [
  '104.16',
  '142.250',
  '52.96',
  '151.101',
  '13.107',
  '172.64',
  '34.120',
  '54.230',
  '185.199',
  '23.56',
  '198.51',
  '203.0',
];

function buildStressStarPool(count: number): MockStarSeed[] {
  const pool: MockStarSeed[] = [...BASE_REMOTE_STARS];
  const protocols: ProtocolKind[] = ['HTTPS', 'TCP', 'UDP', 'DNS', 'ICMP'];
  for (let i = pool.length; i < count; i += 1) {
    const prefix = STRESS_SUBNETS[i % STRESS_SUBNETS.length];
    const third = 10 + ((i * 7) % 230);
    const fourth = 1 + ((i * 13) % 250);
    const ip = `${prefix}.${third}.${fourth}`;
    const proto = protocols[i % protocols.length];
    pool.push({
      ip,
      hostname: `edge-${third}-${fourth}.${prefix.replace('.', '-')}.cloud.net`,
      subnetGroup: `${prefix}.0.0/16`,
      protocol: proto,
    });
  }
  return pool;
}

const STRESS_STAR_POOL = buildStressStarPool(224);

class BrowserMockTrafficEngine {
  private seqByHost = new Map<string, number>();
  private rngState = 0x13579bdf;
  private procTotals = new Map<string, { totalBytes: number; emaIn: number; emaOut: number }>();
  private starTotals = new Map<string, { totalBytes: number; packetCount: number; emaBytes: number }>();
  private announcedHosts = new Set<string>();
  private killedPidsByHost = new Map<string, Set<number>>();
  private blockedIpsByHost = new Map<string, Map<string, ProtocolKind>>();
  private radarCursor = 0;

  public killPid(pid: number, hostId = LOCAL_HOST_ID): void {
    let set = this.killedPidsByHost.get(hostId);
    if (!set) {
      set = new Set();
      this.killedPidsByHost.set(hostId, set);
    }
    set.add(pid);
  }

  public clearKilledPids(hostId?: string): void {
    if (!hostId) {
      this.killedPidsByHost.clear();
      return;
    }
    this.killedPidsByHost.delete(hostId);
  }

  public getKilledCount(hostId = LOCAL_HOST_ID): number {
    return this.killedPidsByHost.get(hostId)?.size ?? 0;
  }

  public blockIp(ip: string, protocol: ProtocolKind = 'TCP', hostId = LOCAL_HOST_ID): void {
    let map = this.blockedIpsByHost.get(hostId);
    if (!map) {
      map = new Map();
      this.blockedIpsByHost.set(hostId, map);
    }
    map.set(ip, protocol);
  }

  public unblockIp(ip: string, hostId = LOCAL_HOST_ID): void {
    this.blockedIpsByHost.get(hostId)?.delete(ip);
  }

  public clearBlockedIps(hostId?: string): void {
    if (!hostId) {
      this.blockedIpsByHost.clear();
      return;
    }
    this.blockedIpsByHost.delete(hostId);
  }

  private nextRand(): number {
    let x = this.rngState;
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    this.rngState = x >>> 0;
    return this.rngState / 0xffffffff;
  }

  private randInt(min: number, max: number): number {
    return min + Math.floor(this.nextRand() * (max - min + 1));
  }

  public generateTick(
    preset: SimulationPreset,
    hostId = LOCAL_HOST_ID,
    demoEnabled = false,
  ): PacketTickBatch {
    const seq = (this.seqByHost.get(hostId) ?? 0) + 1;
    this.seqByHost.set(hostId, seq);
    const nowMs = Date.now();
    const tickScale = 1000 / MOCK_TICK_INTERVAL_MS;

    const activeProcs = this.selectActiveProcesses(preset, hostId);
    const activeStars = this.selectActiveStars(preset, hostId, demoEnabled);

    const tickProcStats = new Map<number, { inB: number; outB: number }>();
    const tickStarStats = new Map<string, { bytes: number; packets: number; proto: ProtocolKind }>();
    const photonMap = new Map<string, PhotonSpawnDto>();
    const resolvedHosts: ResolvedHostPatchDto[] = [];

    for (const p of activeProcs) {
      tickProcStats.set(p.pid, { inB: 0, outB: 0 });
    }
    for (const s of activeStars) {
      tickStarStats.set(s.ip, { bytes: 0, packets: 0, proto: s.protocol });
      if (!this.announcedHosts.has(s.ip) && this.nextRand() < 0.35) {
        this.announcedHosts.add(s.ip);
        resolvedHosts.push({ ip: s.ip, hostname: s.hostname });
      }
    }

    let rawPacketsThisTick = 0;
    let totalInBytesThisTick = 0;
    let totalOutBytesThisTick = 0;

    const emitPacket = (
      proc: MockProcessSeed,
      star: MockStarSeed,
      protocol: ProtocolKind,
      direction: PacketDirection,
      bytes: number,
      weightIncrement = 1,
    ) => {
      rawPacketsThisTick += weightIncrement;
      const totalPacketBytes = bytes * weightIncrement;

      const pStat = tickProcStats.get(proc.pid);
      if (pStat) {
        if (direction === 'inbound') {
          pStat.inB += totalPacketBytes;
          totalInBytesThisTick += totalPacketBytes;
        } else {
          pStat.outB += totalPacketBytes;
          totalOutBytesThisTick += totalPacketBytes;
        }
      }

      const sStat = tickStarStats.get(star.ip);
      if (sStat) {
        sStat.bytes += totalPacketBytes;
        sStat.packets += weightIncrement;
        sStat.proto = protocol;
      }

      const key = `${proc.pid}|${star.ip}|${protocol}|${direction}`;
      const existingPhoton = photonMap.get(key);
      if (existingPhoton) {
        existingPhoton.weight += weightIncrement;
        existingPhoton.bytes = Math.max(existingPhoton.bytes, bytes);
      } else if (photonMap.size < 250) {
        photonMap.set(key, {
          pid: proc.pid,
          processName: proc.name,
          remoteIp: star.ip,
          protocol,
          direction,
          bytes,
          weight: weightIncrement,
        });
      }
    };

    if (activeProcs.length > 0 && activeStars.length > 0) {
      if (hostId !== LOCAL_HOST_ID) {
        const burstCount = this.randInt(3, 6);
        for (let i = 0; i < burstCount; i += 1) {
          const proc = activeProcs[this.randInt(0, activeProcs.length - 1)];
          const star = activeStars[this.randInt(0, activeStars.length - 1)];
          const dir: PacketDirection = this.nextRand() < 0.55 ? 'inbound' : 'outbound';
          emitPacket(proc, star, star.protocol, dir, this.randInt(140, 1280));
        }
      } else if (preset === 'idle-orbit') {
        if (this.nextRand() < 0.35) {
          const proc = activeProcs[this.randInt(0, activeProcs.length - 1)];
          const star = activeStars[this.randInt(0, activeStars.length - 1)];
          const isDns = star.protocol === 'DNS';
          emitPacket(proc, star, star.protocol, 'outbound', isDns ? 68 : 84);
          if (this.nextRand() < 0.75) {
            emitPacket(proc, star, star.protocol, 'inbound', isDns ? 142 : 128);
          }
        }
      } else if (preset === 'daily-browsing') {
        const burstCount = this.randInt(3, 8);
        for (let i = 0; i < burstCount; i += 1) {
          const proc = activeProcs[this.randInt(0, activeProcs.length - 1)];
          const star = activeStars[this.randInt(0, activeStars.length - 1)];
          const dir: PacketDirection = this.nextRand() < 0.65 ? 'inbound' : 'outbound';
          const bytes =
            star.protocol === 'DNS'
              ? this.randInt(64, 210)
              : dir === 'inbound'
                ? this.randInt(320, 1420)
                : this.randInt(64, 480);
          emitPacket(proc, star, star.protocol, dir, bytes);
        }
      } else if (preset === 'warp-download') {
        const steamProc = activeProcs[0];
        const cdnStars = activeStars.slice(0, 3);
        for (const star of cdnStars) {
          const streamBurst = this.randInt(14, 24);
          for (let i = 0; i < streamBurst; i += 1) {
            emitPacket(steamProc, star, star.protocol, 'inbound', this.randInt(1400, 1500), 2);
          }
          const ackCount = this.randInt(2, 4);
          for (let i = 0; i < ackCount; i += 1) {
            emitPacket(steamProc, star, 'TCP', 'outbound', this.randInt(44, 64));
          }
        }
      } else if (preset === 'radar-sweep') {
        const scannerStar = activeStars[activeStars.length - 1];
        const probeCount = 4;
        for (let i = 0; i < probeCount; i += 1) {
          const proc = activeProcs[(this.radarCursor + i) % activeProcs.length];
          const proto: ProtocolKind = i % 3 === 0 ? 'ICMP' : i % 3 === 1 ? 'TCP' : 'UDP';
          emitPacket(proc, scannerStar, proto, 'inbound', this.randInt(48, 96));
          if (this.nextRand() < 0.4) {
            emitPacket(proc, scannerStar, proto, 'outbound', 60);
          }
        }
        this.radarCursor = (this.radarCursor + 1) % activeProcs.length;
      } else if (preset === 'supernova-stress') {
        const flowSamples = 140;
        for (let i = 0; i < flowSamples; i += 1) {
          const proc = activeProcs[this.randInt(0, activeProcs.length - 1)];
          const star = activeStars[this.randInt(0, activeStars.length - 1)];
          const dir: PacketDirection = this.nextRand() < 0.58 ? 'inbound' : 'outbound';
          const weight = this.randInt(2, 4);
          const bytes = dir === 'inbound' ? this.randInt(640, 1480) : this.randInt(120, 760);
          emitPacket(proc, star, star.protocol, dir, bytes, weight);
        }
      } else if (preset === 'anomaly-burst') {
        // 1) High BPS/PPS traffic spike to CDN endpoints
        const cdnStars = activeStars.slice(0, Math.min(4, activeStars.length));
        const spikeProcs = activeProcs.slice(0, Math.min(2, activeProcs.length));
        for (let i = 0; i < 45; i += 1) {
          const proc = spikeProcs[i % spikeProcs.length];
          const star = cdnStars[i % cdnStars.length];
          emitPacket(proc, star, star.protocol, 'inbound', this.randInt(1380, 1500), 2);
        }

        // 2) Multi-endpoint probe sweep across 16 distinct 198.18.20-21.x targets
        const probeProc =
          activeProcs.find((p) => p.name === 'svchost.exe') ??
          activeProcs[activeProcs.length - 1];
        const scanTargets = activeStars.filter((s) =>
          s.ip.startsWith('198.18.20.') || s.ip.startsWith('198.18.21.'),
        );
        for (let i = 0; i < scanTargets.length; i += 1) {
          const target = scanTargets[i];
          emitPacket(probeProc, target, target.protocol, 'outbound', this.randInt(48, 96));
        }

        // 3) Large outbound transfer to newly appearing remote IP 198.18.99.201
        const exfilStar = activeStars.find((s) => s.ip === ANOMALY_EXFIL_STAR.ip);
        if (exfilStar) {
          const exfilProc =
            activeProcs.find((p) => p.name === 'code.exe') ??
            activeProcs[Math.min(2, activeProcs.length - 1)];
          for (let i = 0; i < 24; i += 1) {
            emitPacket(exfilProc, exfilStar, 'HTTPS', 'outbound', this.randInt(1400, 1480), 2);
          }
        }
      }
    }

    const hostBlocked = this.blockedIpsByHost.get(hostId);
    if (activeProcs.length > 0 && hostBlocked && hostBlocked.size > 0) {
      for (const [blockedIp, proto] of hostBlocked) {
        if (photonMap.size >= 250) break;
        if (this.nextRand() < 0.24) {
          const proc = activeProcs[this.randInt(0, activeProcs.length - 1)];
          const key = `absorbed|${proc.pid}|${blockedIp}|${proto}`;
          if (!photonMap.has(key)) {
            photonMap.set(key, {
              pid: proc.pid,
              processName: proc.name,
              remoteIp: blockedIp,
              protocol: proto,
              direction: 'outbound',
              bytes: this.randInt(64, 512),
              weight: 1,
              absorbed: true,
            });
          }
        }
      }
    }

    const alpha = 0.18;
    const processes: ProcessNodeDto[] = activeProcs.map((seed) => {
      const pKey = satKey(hostId, seed.pid);
      const stat = tickProcStats.get(seed.pid) ?? { inB: 0, outB: 0 };
      const prev = this.procTotals.get(pKey) ?? { totalBytes: 0, emaIn: 0, emaOut: 0 };
      const instantIn = stat.inB * tickScale;
      const instantOut = stat.outB * tickScale;
      const emaIn = prev.emaIn * (1 - alpha) + instantIn * alpha;
      const emaOut = prev.emaOut * (1 - alpha) + instantOut * alpha;
      const totalBytes = prev.totalBytes + stat.inB + stat.outB;
      this.procTotals.set(pKey, { totalBytes, emaIn, emaOut });

      return {
        pid: seed.pid,
        name: seed.name,
        bytesInPerSec: Math.round(emaIn),
        bytesOutPerSec: Math.round(emaOut),
        totalBytes,
        activeConnections: seed.connections,
      };
    });

    const remoteStars: RemoteStarDto[] = activeStars.map((seed) => {
      const sKey = starKey(hostId, seed.ip);
      const stat = tickStarStats.get(seed.ip) ?? { bytes: 0, packets: 0, proto: seed.protocol };
      const prev = this.starTotals.get(sKey) ?? { totalBytes: 0, packetCount: 0, emaBytes: 0 };
      const instantRate = stat.bytes * tickScale;
      const emaBytes = prev.emaBytes * (1 - alpha) + instantRate * alpha;
      const totalBytes = prev.totalBytes + stat.bytes;
      const packetCount = prev.packetCount + stat.packets;
      this.starTotals.set(sKey, { totalBytes, packetCount, emaBytes });

      return {
        ip: seed.ip,
        hostname: this.announcedHosts.has(seed.ip) ? seed.hostname : null,
        subnetGroup: seed.subnetGroup,
        primaryProtocol: stat.proto,
        bytesPerSec: Math.round(emaBytes),
        totalBytes,
        packetCount,
      };
    });

    const bytesInPerSec = Math.round(totalInBytesThisTick * tickScale);
    const bytesOutPerSec = Math.round(totalOutBytesThisTick * tickScale);
    const packetsPerSec = Math.round(rawPacketsThisTick * tickScale);

    return {
      hostId,
      seq,
      summary: {
        timestampMs: nowMs,
        packetsPerSec,
        bytesInPerSec,
        bytesOutPerSec,
        activeProcesses: processes.length,
        activeRemoteStars: remoteStars.length,
      },
      processes,
      remoteStars,
      photons: Array.from(photonMap.values()),
      resolvedHosts,
    };
  }

  private selectActiveProcesses(preset: SimulationPreset, hostId: string): MockProcessSeed[] {
    let base: MockProcessSeed[];
    if (hostId === 'sim-linux-prod') {
      base = DEMO_LINUX_PROCESSES;
    } else if (hostId === 'sim-win-build') {
      base = DEMO_WIN_BUILD_PROCESSES;
    } else {
      switch (preset) {
        case 'idle-orbit':
          base = MOCK_PROCESSES.filter((p) => p.name === 'svchost.exe' || p.name === 'discord.exe');
          break;
        case 'warp-download':
          base = MOCK_PROCESSES.filter((p) => p.name === 'steam.exe' || p.name === 'chrome.exe');
          break;
        case 'radar-sweep':
          base = MOCK_PROCESSES.slice(0, 6);
          break;
        case 'supernova-stress':
        case 'anomaly-burst':
          base = MOCK_PROCESSES;
          break;
        case 'daily-browsing':
        default:
          base = MOCK_PROCESSES.slice(0, 5);
          break;
      }
    }
    const killed = this.killedPidsByHost.get(hostId);
    if (!killed || killed.size === 0) {
      return base;
    }
    return base.filter((p) => !killed.has(p.pid));
  }

  private selectActiveStars(
    preset: SimulationPreset,
    hostId: string,
    demoEnabled: boolean,
  ): MockStarSeed[] {
    let base: MockStarSeed[];
    if (hostId === 'sim-linux-prod') {
      base = [
        DEMO_LOCAL_STAR,
        DEMO_PEER_STAR_WIN,
        BASE_REMOTE_STARS[2],
        BASE_REMOTE_STARS[7],
        BASE_REMOTE_STARS[14],
        BASE_REMOTE_STARS[17],
      ];
    } else if (hostId === 'sim-win-build') {
      base = [
        DEMO_LOCAL_STAR,
        DEMO_PEER_STAR_LINUX,
        BASE_REMOTE_STARS[7],
        BASE_REMOTE_STARS[8],
        BASE_REMOTE_STARS[10],
        BASE_REMOTE_STARS[15],
      ];
    } else {
      switch (preset) {
        case 'idle-orbit':
          base = BASE_REMOTE_STARS.filter(
            (s) => s.ip === '1.1.1.1' || s.ip === '104.16.85.20' || s.ip === '52.96.165.130',
          );
          break;
        case 'warp-download':
          base = BASE_REMOTE_STARS.filter(
            (s) => s.ip === '23.56.112.88' || s.ip === '23.56.114.19' || s.ip === '151.101.1.69',
          );
          break;
        case 'radar-sweep':
          base = [
            ...BASE_REMOTE_STARS.slice(0, 6),
            BASE_REMOTE_STARS[BASE_REMOTE_STARS.length - 2],
            BASE_REMOTE_STARS[BASE_REMOTE_STARS.length - 1],
          ];
          break;
        case 'supernova-stress':
          base = STRESS_STAR_POOL;
          break;
        case 'anomaly-burst':
          base = [
            ...BASE_REMOTE_STARS.slice(0, 8),
            ANOMALY_EXFIL_STAR,
            ...ANOMALY_SCAN_STARS,
          ];
          break;
        case 'daily-browsing':
        default:
          base = BASE_REMOTE_STARS.slice(0, 18);
          break;
      }
      if (demoEnabled) {
        base = [...base, DEMO_PEER_STAR_LINUX, DEMO_PEER_STAR_WIN];
      }
    }

    const blocked = this.blockedIpsByHost.get(hostId);
    if (!blocked || blocked.size === 0) {
      return base;
    }
    return base.filter((s) => !blocked.has(s.ip));
  }
}

let streamStarted = false;
let mockTimerId: ReturnType<typeof setInterval> | null = null;
let activeMockEngine: BrowserMockTrafficEngine | null = null;
let activeAnomalyEngine: BrowserAnomalyEngine | null = null;
let lastUiUpdateMs = 0;

const MAX_ANOMALY_ALERTS = 100;

function countUnreadAnomalies(alerts: readonly AnomalyAlertDto[]): number {
  let count = 0;
  for (let i = 0; i < alerts.length; i += 1) {
    if (!alerts[i].acknowledged) {
      count += 1;
    }
  }
  return count;
}

function upsertAnomalyAlerts(
  existing: AnomalyAlertDto[],
  incoming: AnomalyAlertDto[],
): AnomalyAlertDto[] {
  if (incoming.length === 0) return existing;
  const seen = new Set<string>();
  const merged: AnomalyAlertDto[] = [];
  for (let i = incoming.length - 1; i >= 0; i -= 1) {
    const item = incoming[i];
    if (!seen.has(item.id)) {
      seen.add(item.id);
      merged.push(item);
    }
  }
  for (let i = 0; i < existing.length; i += 1) {
    const item = existing[i];
    if (!seen.has(item.id)) {
      seen.add(item.id);
      merged.push(item);
    }
  }
  return merged.length > MAX_ANOMALY_ALERTS
    ? merged.slice(0, MAX_ANOMALY_ALERTS)
    : merged;
}

function buildMockTopologyMeta(
  os: HostInfoDto['os'],
  transport: HostInfoDto['transport'],
  hostIp: string,
  sshConfig: HostInfoDto['sshConfig'],
): HostTopologyMetaDto {
  const octets = parseIpv4Octets(hostIp);
  const subnetCidr = octets ? `${octets[0]}.${octets[1]}.${octets[2]}.0/24` : '10.42.0.0/24';
  const gatewayIp = octets ? `${octets[0]}.${octets[1]}.${octets[2]}.1` : '10.42.0.1';
  return {
    interfaceName: os === 'linux' ? 'eth0' : 'Ethernet',
    subnetCidr,
    subnetMask: '255.255.255.0',
    gatewayIp,
    parentHostId: transport === 'ssh-tunnel' ? LOCAL_HOST_ID : null,
    tunnelViaHost:
      transport === 'ssh-tunnel' && sshConfig
        ? `${sshConfig.sshHost}:${sshConfig.sshPort}`
        : null,
  };
}

function isCaptureStatusDto(value: unknown): value is CaptureStatusDto {
  return typeof value === 'object' && value !== null && 'mode' in value && 'health' in value;
}

function pruneBookmarksBefore(
  bookmarks: DvrBookmark[],
  oldestMs: number,
): DvrBookmark[] | null {
  if (oldestMs <= 0 || bookmarks.length === 0) {
    return null;
  }
  const hasExpired = bookmarks.some((b) => b.timestampMs < oldestMs);
  if (!hasExpired) {
    return null;
  }
  return bookmarks.filter((b) => b.timestampMs >= oldestMs);
}

function resetLocalDvrAndSceneBuffers(): void {
  dvrBuffer.clear();
  localReplaySnapshot = null;
  clearSatelliteOrbitCache(LOCAL_HOST_ID);
  clearLinkActivity(LOCAL_HOST_ID);
  sceneBuffer.replayMode = false;
  sceneBuffer.replayPaused = false;
  sceneBuffer.playbackSpeed = 1;
  sceneBuffer.cosmosTimeSec = 0;
  sceneBuffer.liveCosmosTimeSec = 0;
  sceneBuffer.temporalPulseSec = -999;
  sceneBuffer.pendingPhotons = sceneBuffer.pendingPhotons.filter(
    (p) => p.hostId !== LOCAL_HOST_ID,
  );
  for (const [key, sat] of sceneBuffer.satellites) {
    if (sat.hostId === LOCAL_HOST_ID) {
      sceneBuffer.satellites.delete(key);
    }
  }
  for (const [key, star] of sceneBuffer.remoteStars) {
    if (star.hostId === LOCAL_HOST_ID) {
      sceneBuffer.remoteStars.delete(key);
    }
  }
  sceneBuffer.hostSummaries.delete(LOCAL_HOST_ID);
  sceneBuffer.photonPoolResetSeq += 1;
}

function buildDemoHosts(): HostInfoDto[] {
  return [
    {
      hostId: 'sim-linux-prod',
      label: 'prod-linux',
      os: 'linux',
      transport: 'ssh-tunnel',
      endpoint: null,
      sshConfig: {
        sshHost: '10.42.0.15',
        sshPort: 22,
        sshUser: 'ops',
        identityFile: null,
        remoteAgentPort: 7749,
      },
      hostIps: ['10.42.0.15'],
      health: 'simulated',
      simulated: true,
      allowControl: true,
      galaxyOrigin: computeMockGalaxyOrigin(0),
      message: 'Simulated Linux production galaxy',
      isDemo: true,
      agentStatus: 'unknown',
      remoteAgentVersion: null,
      expectedAgentVersion: null,
      topology: {
        interfaceName: 'eth0',
        subnetCidr: '10.42.0.0/24',
        subnetMask: '255.255.255.0',
        gatewayIp: '10.42.0.1',
        parentHostId: LOCAL_HOST_ID,
        tunnelViaHost: '10.42.0.15:22',
      },
    },
    {
      hostId: 'sim-win-build',
      label: 'win-build',
      os: 'windows',
      transport: 'direct',
      endpoint: 'ws://10.42.0.22:7749',
      sshConfig: null,
      hostIps: ['10.42.0.22'],
      health: 'simulated',
      simulated: true,
      allowControl: true,
      galaxyOrigin: computeMockGalaxyOrigin(1),
      message: 'Simulated Windows build galaxy',
      isDemo: true,
      agentStatus: 'unknown',
      remoteAgentVersion: null,
      expectedAgentVersion: null,
      topology: {
        interfaceName: 'Ethernet',
        subnetCidr: '10.42.0.0/24',
        subnetMask: '255.255.255.0',
        gatewayIp: '10.42.0.1',
        parentHostId: null,
        tunnelViaHost: null,
      },
    },
  ];
}

export const usePrismStore: UseBoundStore<StoreApi<PrismStoreState>> = create<PrismStoreState>(
  (set, get) => {
    const initialFavorites = loadFavoritesFromStorage();
    syncHostsToSceneBuffer([DEFAULT_LOCAL_HOST]);

    const syncTopologyHighlightFromState = (override?: {
      selectedNode?: SelectedNodeRef | null;
      topologyFocusMode?: boolean;
      hosts?: HostInfoDto[];
      processes?: ProcessNodeDto[];
      remoteStars?: RemoteStarDto[];
      activeHostId?: string;
    }) => {
      const s = get();
      const sel = override?.selectedNode !== undefined ? override.selectedNode : s.selectedNode;
      const focusMode =
        override?.topologyFocusMode !== undefined ? override.topologyFocusMode : s.topologyFocusMode;
      const activeHostId = override?.activeHostId ?? s.activeHostId;

      if (!focusMode || !sel) {
        setTopologyHighlight(EMPTY_TOPOLOGY_HIGHLIGHT);
        return;
      }

      const hosts = override?.hosts ?? s.hosts;
      const processes = override?.processes ?? s.processes;
      const remoteStars = override?.remoteStars ?? s.remoteStars;

      const graph = buildTopologyGraph({
        selectedNode: sel,
        activeHostId,
        hosts,
        processes,
        remoteStars,
        satMap: sceneBuffer.satellites,
        starMap: sceneBuffer.remoteStars,
        blackHoleMap: sceneBuffer.blackHoles,
      });
      setTopologyHighlight(buildTopologyHighlightState(sel, activeHostId, graph, focusMode));
    };

    const applyHostsList = (hostsList: HostInfoDto[]) => {
      const normalizedHosts = hostsList.length > 0 ? hostsList : [DEFAULT_LOCAL_HOST];
      syncHostsToSceneBuffer(normalizedHosts);

      const validIds = new Set(normalizedHosts.map((h) => h.hostId));
      for (const hId of hostSnapshots.keys()) {
        if (!validIds.has(hId)) {
          hostSnapshots.delete(hId);
        }
      }
      for (const h of normalizedHosts) {
        getOrCreateHostSnapshot(h.hostId);
      }

      const current = get();
      const nextActiveHostId = validIds.has(current.activeHostId)
        ? current.activeHostId
        : LOCAL_HOST_ID;
      sceneBuffer.activeHostId = nextActiveHostId;
      if (nextActiveHostId !== current.activeHostId) {
        const fallbackSummary =
          sceneBuffer.hostSummaries.get(nextActiveHostId) ??
          hostSnapshots.get(nextActiveHostId)?.summary;
        if (fallbackSummary && fallbackSummary.timestampMs > 0) {
          sceneBuffer.latestSummary = fallbackSummary;
        }
      }

      const nextSelectedNode =
        current.selectedNode?.hostId && !validIds.has(current.selectedNode.hostId)
          ? null
          : current.selectedNode;

      const demoActive =
        validIds.has('sim-linux-prod') || validIds.has('sim-win-build');

      set({
        hosts: normalizedHosts,
        activeHostId: nextActiveHostId,
        selectedNode: nextSelectedNode,
        multiGalaxyDemo: demoActive,
        ...buildProjectedState(
          normalizedHosts,
          nextActiveHostId,
          current.viewMode,
          current.dvrMode,
        ),
      });
      syncTopologyHighlightFromState();
    };

    const hydratedRemoteHosts = new Set<string>();
    let hostsEventUnlisten: UnlistenFn | null = null;
    let anomalyDetectedUnlisten: UnlistenFn | null = null;
    let monitoringPausedUnlisten: UnlistenFn | null = null;
    let focusAnomalyUnlisten: UnlistenFn | null = null;
    let lastConnectingRefreshMs = 0;

    const hydrateBlockedIpsForHost = async (hostId: string) => {
      if (!isTauriRuntime()) return;
      try {
        const list = await invoke<BlockedIpDto[]>('get_blocked_ips', { hostId });
        if (!Array.isArray(list)) return;
        const snap = getOrCreateHostSnapshot(hostId);
        const blockedMap: Record<string, BlockedIpDto> = {};
        for (const entry of list) {
          const entryHostId = entry.hostId ?? hostId;
          blockedMap[entry.ip] = { ...entry, hostId: entryHostId };
          const bh = spawnBlackHole(
            entry.ip,
            {
              hostname: entry.hostname,
              subnetGroup: entry.subnetGroup,
              primaryProtocol: entry.primaryProtocol,
              blockedAtMs: entry.blockedAtMs,
              simulated: entry.simulated,
            },
            entryHostId,
          );
          bh.absorbedPackets = entry.absorbedPackets;
        }
        snap.blockedIps = blockedMap;
      } catch {
        // Ignore if host is not connected or has no blocked entries.
      }
    };

    const handleTickBatch = (batch: PacketTickBatch) => {
      const hostId = batch.hostId ?? LOCAL_HOST_ID;
      const isLocal = hostId === LOCAL_HOST_ID;

      if (isLocal) {
        dvrBuffer.recordLiveBatch(batch, sceneBuffer.liveCosmosTimeSec);
      }

      const latestRecorded = isLocal ? dvrBuffer.getLatestFrame() : null;
      const batchTs = latestRecorded
        ? latestRecorded.frame.timestampMs
        : batch.summary.timestampMs > 0
          ? batch.summary.timestampMs
          : Date.now();
      const normalizedSummary = latestRecorded ? latestRecorded.frame.summary : batch.summary;

      const state = get();
      const now = performance.now();
      if (!isLocal && now - lastConnectingRefreshMs >= 1000) {
        const hostEntry = state.hosts.find((h) => h.hostId === hostId);
        if (!hostEntry || hostEntry.health === 'connecting' || hostEntry.health === 'disconnected') {
          lastConnectingRefreshMs = now;
          void get().refreshHosts();
        }
      }
      const shouldIngest = !state.paused && (state.dvrMode === 'live' || !isLocal);

      if (shouldIngest) {
        ingestTickBatch(batch);
        if (isLocal) {
          dvrBuffer.setDvrPlayheadMs(batchTs);
        }

        const snap = getOrCreateHostSnapshot(hostId);
        snap.summary = normalizedSummary;
        snap.processes = batch.processes;
        snap.remoteStars = batch.remoteStars;

        const blockedKeys = Object.keys(snap.blockedIps);
        if (blockedKeys.length > 0) {
          let nextBlockedIps: Record<string, BlockedIpDto> | null = null;
          for (const ip of blockedKeys) {
            const dto = snap.blockedIps[ip];
            const bh = sceneBuffer.blackHoles.get(starKey(hostId, ip));
            if (!bh) continue;
            const resolvedHost = bh.hostname ?? sceneBuffer.hostnames.get(ip) ?? dto.hostname;
            if (bh.absorbedPackets !== dto.absorbedPackets || resolvedHost !== dto.hostname) {
              if (!nextBlockedIps) {
                nextBlockedIps = { ...snap.blockedIps };
              }
              nextBlockedIps[ip] = {
                ...dto,
                hostname: resolvedHost,
                absorbedPackets: bh.absorbedPackets,
              };
            }
          }
          if (nextBlockedIps) {
            snap.blockedIps = nextBlockedIps;
          }
        }

        if (
          !isTauriRuntime() &&
          activeAnomalyEngine &&
          !state.monitoringPaused &&
          useSettingsStore.getState().anomalyNotificationsEnabled
        ) {
          const hostLabel =
            state.hosts.find((h) => h.hostId === hostId)?.label ??
            (hostId === LOCAL_HOST_ID ? 'My PC' : hostId);
          const emitted = activeAnomalyEngine.ingestBatch(batch, hostLabel);
          if (emitted.length > 0) {
            set({
              anomalyAlerts: [...activeAnomalyEngine.getAlerts()],
              unreadAnomalyCount: activeAnomalyEngine.getUnreadCount(),
              lastAnomalyAlert: emitted[emitted.length - 1],
            });
          }
        }
      }

      if (now - lastUiUpdateMs >= UI_THROTTLE_MS) {
        lastUiUpdateMs = now;
        const playheadMs =
          state.dvrMode === 'live' && isLocal
            ? batchTs
            : dvrBuffer.getDvrPlayheadMs();
        const dvrSnapshot = dvrBuffer.buildHudSnapshot(playheadMs);
        const prunedBookmarks = pruneBookmarksBefore(state.dvrBookmarks, dvrSnapshot.oldestMs);

        set({
          ...buildProjectedState(
            state.hosts,
            state.activeHostId,
            state.viewMode,
            state.dvrMode,
          ),
          dvrSnapshot,
          ...(prunedBookmarks ? { dvrBookmarks: prunedBookmarks } : {}),
        });
        if (state.topologyFocusMode && state.selectedNode) {
          syncTopologyHighlightFromState();
        }
      }
    };

    return {
      status: INITIAL_STATUS,
      summary: INITIAL_SUMMARY,
      processes: [],
      remoteStars: [],
      hosts: [DEFAULT_LOCAL_HOST],
      activeHostId: LOCAL_HOST_ID,
      viewMode: 'galaxy',
      cameraWarpSeq: 0,
      multiGalaxyDemo: false,
      hostRegisterOpen: false,
      hostEditTargetId: null,
      filterPanelOpen: true,
      cinematicMode: false,
      cinematicHidden: false,
      protocolFilter: {
        HTTPS: true,
        TCP: true,
        UDP: true,
        DNS: true,
        ICMP: true,
      },
      processSearch: '',
      selectedNode: null,
      paused: false,
      killingPids: {},
      lastKillResult: null,
      killedMockCount: 0,
      blockedIps: {},
      blockingIps: {},
      lastBlockResult: null,
      favoriteProcesses: initialFavorites.processes,
      favoriteRemotes: initialFavorites.remotes,
      dvrMode: 'live',
      dvrSpeed: 1,
      dvrSnapshot: EMPTY_DVR_HUD_SNAPSHOT,
      dvrBookmarks: [],
      dvrExpanded: true,
      topologyFocusMode: false,
      topologyViewMode: 'diagram',
      topologyScope: 'ego',
      topologyFloatingOpen: false,
      anomalyAlerts: [],
      unreadAnomalyCount: 0,
      mutedAnomalyTargets: [],
      anomalyPanelOpen: false,
      monitoringPaused: false,
      lastAnomalyAlert: null,

      startStream: async () => {
        if (streamStarted) {
          return;
        }
        streamStarted = true;

        await get().refreshHosts();

        if (isTauriRuntime()) {
          try {
            const initialStatus = await invoke<CaptureStatusDto>('get_capture_status');
            if (isCaptureStatusDto(initialStatus)) {
              set({ status: initialStatus });
            }
          } catch {
            // Keep default status if backend is still initializing.
          }

          await hydrateBlockedIpsForHost(LOCAL_HOST_ID);
          const currentState = get();
          set(
            buildProjectedState(
              currentState.hosts,
              currentState.activeHostId,
              currentState.viewMode,
              currentState.dvrMode,
            ),
          );

          try {
            if (!hostsEventUnlisten) {
              hostsEventUnlisten = await listen<HostInfoDto[]>('hosts-updated', (event) => {
                if (!Array.isArray(event.payload)) return;
                applyHostsList(event.payload);
                for (const h of event.payload) {
                  if (h.hostId === LOCAL_HOST_ID) continue;
                  if (h.health === 'connected' || h.health === 'simulated') {
                    if (!hydratedRemoteHosts.has(h.hostId)) {
                      hydratedRemoteHosts.add(h.hostId);
                      void hydrateBlockedIpsForHost(h.hostId);
                    }
                  } else {
                    hydratedRemoteHosts.delete(h.hostId);
                  }
                }
              });
            }
          } catch {
            // Event listener may be unavailable in non-Tauri contexts.
          }

          try {
            const [bgSettings, initialAlerts, initialMuted] = await Promise.all([
              invoke<BackgroundSettingsDto>('get_background_settings'),
              invoke<AnomalyAlertDto[]>('list_anomaly_alerts'),
              invoke<string[]>('list_muted_anomaly_targets'),
            ]);
            const settingsStore = useSettingsStore.getState();
            if (bgSettings) {
              settingsStore.setMinimizeToTrayOnClose(Boolean(bgSettings.minimizeToTrayOnClose));
              settingsStore.setAnomalyNotificationsEnabled(
                Boolean(bgSettings.anomalyNotificationsEnabled),
              );
              const alertsList = Array.isArray(initialAlerts) ? initialAlerts : [];
              set({
                monitoringPaused: Boolean(bgSettings.monitoringPaused),
                anomalyAlerts: alertsList,
                unreadAnomalyCount:
                  alertsList.length > 0
                    ? countUnreadAnomalies(alertsList)
                    : bgSettings.unreadAlertCount,
                mutedAnomalyTargets: Array.isArray(initialMuted) ? initialMuted : [],
              });
            }
          } catch {
            // Keep default anomaly/background state if commands are unavailable.
          }

          try {
            if (!anomalyDetectedUnlisten) {
              anomalyDetectedUnlisten = await listen<AnomalyAlertDto>(
                'anomaly-detected',
                (event) => {
                  const alert = event.payload;
                  if (!alert || typeof alert.id !== 'string') return;
                  const notifyEnabled = useSettingsStore.getState().anomalyNotificationsEnabled;
                  set((prev) => {
                    const nextAlerts = upsertAnomalyAlerts(prev.anomalyAlerts, [alert]);
                    return {
                      anomalyAlerts: nextAlerts,
                      unreadAnomalyCount: countUnreadAnomalies(nextAlerts),
                      lastAnomalyAlert: notifyEnabled ? alert : prev.lastAnomalyAlert,
                    };
                  });
                },
              );
            }
            if (!monitoringPausedUnlisten) {
              monitoringPausedUnlisten = await listen<boolean>(
                'monitoring-paused-changed',
                (event) => {
                  set({ monitoringPaused: Boolean(event.payload) });
                },
              );
            }
            if (!focusAnomalyUnlisten) {
              focusAnomalyUnlisten = await listen<AnomalyAlertDto>(
                'focus-anomaly-node',
                (event) => {
                  if (!event.payload) return;
                  get().focusAnomalyAlert(event.payload);
                },
              );
            }
          } catch {
            // Event listeners may be unavailable in non-Tauri contexts.
          }

          try {
            const channel = new Channel<PacketTickBatch>();
            channel.onmessage = (batch) => {
              handleTickBatch(batch);
            };
            await invoke('subscribe_network_stream', { onTick: channel });
            await get().refreshHosts();
            return;
          } catch (err) {
            streamStarted = false;
            set((state) => ({
              status: {
                ...state.status,
                health: 'error',
                message: err instanceof Error ? err.message : 'Failed to subscribe to network stream.',
              },
            }));
            return;
          }
        }

        const mockEngine = new BrowserMockTrafficEngine();
        activeMockEngine = mockEngine;
        activeAnomalyEngine = new BrowserAnomalyEngine();
        activeAnomalyEngine.setMutedTargets(get().mutedAnomalyTargets);
        lastUiUpdateMs = -UI_THROTTLE_MS;
        const firstBatch = mockEngine.generateTick(
          get().status.preset,
          LOCAL_HOST_ID,
          get().multiGalaxyDemo,
        );
        handleTickBatch(firstBatch);

        mockTimerId = setInterval(() => {
          const state = get();
          const localBatch = mockEngine.generateTick(
            state.status.preset,
            LOCAL_HOST_ID,
            state.multiGalaxyDemo,
          );
          handleTickBatch(localBatch);

          for (const host of state.hosts) {
            if (
              host.hostId !== LOCAL_HOST_ID &&
              (host.health === 'simulated' || host.health === 'connected')
            ) {
              const remoteBatch = mockEngine.generateTick(
                state.status.preset,
                host.hostId,
                state.multiGalaxyDemo,
              );
              handleTickBatch(remoteBatch);
            }
          }
        }, MOCK_TICK_INTERVAL_MS);
      },

      refreshHosts: async () => {
        if (isTauriRuntime()) {
          try {
            const hostsList = await invoke<HostInfoDto[]>('list_hosts');
            if (Array.isArray(hostsList)) {
              applyHostsList(hostsList);
            }
          } catch {
            // Keep existing hosts list if backend isn't ready.
          }
          return;
        }
        applyHostsList(get().hosts);
      },

      registerHost: async (req: RegisterHostRequestDto) => {
        if (isTauriRuntime()) {
          const created = await invoke<HostInfoDto>('register_host', { req });
          await get().refreshHosts();
          return created;
        }

        const currentHosts = get().hosts;
        const remoteCount = currentHosts.filter((h) => h.hostId !== LOCAL_HOST_ID).length;
        const slug = req.label
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-+|-+$/g, '') || `host-${remoteCount + 1}`;
        const hostId = currentHosts.some((h) => h.hostId === slug)
          ? `${slug}-${remoteCount + 1}`
          : slug;
        const hostIp =
          req.transport === 'ssh-tunnel'
            ? req.sshConfig?.sshHost ?? '10.42.0.50'
            : '10.42.0.51';
        const created: HostInfoDto = {
          hostId,
          label: req.label,
          os: req.os,
          transport: req.transport,
          endpoint: req.endpoint,
          sshConfig: req.sshConfig,
          hostIps: [hostIp],
          health: req.autoConnect ? 'simulated' : 'disconnected',
          simulated: true,
          allowControl: true,
          galaxyOrigin: computeMockGalaxyOrigin(remoteCount),
          message: 'Browser preview host entry',
          sshPasswordCached: Boolean(req.sshPassword),
          isDemo: false,
          agentStatus: 'unknown',
          remoteAgentVersion: null,
          expectedAgentVersion: null,
          autoConnect: req.autoConnect,
          topology: buildMockTopologyMeta(req.os, req.transport, hostIp, req.sshConfig),
        };
        applyHostsList([...currentHosts, created]);
        return created;
      },

      updateHost: async (req: UpdateHostRequestDto) => {
        if (isTauriRuntime()) {
          const updated = await invoke<HostInfoDto>('update_host', { req });
          await get().refreshHosts();
          return updated;
        }

        if (req.hostId === LOCAL_HOST_ID) {
          throw new Error('내장 로컬 호스트는 수정할 수 없습니다.');
        }
        const currentHosts = get().hosts;
        const existing = currentHosts.find((h) => h.hostId === req.hostId);
        if (!existing) {
          throw new Error(`Unknown host '${req.hostId}'`);
        }
        if (existing.isDemo) {
          throw new Error('데모 은하는 수정할 수 없습니다.');
        }

        const trimmedLabel = req.label.trim();
        if (!trimmedLabel) {
          throw new Error('은하 라벨(호스트 이름)을 입력하세요.');
        }

        const nextEndpoint =
          req.transport === 'direct' ? req.endpoint?.trim() || null : null;
        const nextSshConfig =
          req.transport === 'ssh-tunnel' ? req.sshConfig : null;

        const prevSsh = existing.sshConfig;
        const sshChanged =
          (prevSsh === null) !== (nextSshConfig === null) ||
          (prevSsh !== null &&
            nextSshConfig !== null &&
            (prevSsh.sshHost !== nextSshConfig.sshHost ||
              prevSsh.sshPort !== nextSshConfig.sshPort ||
              prevSsh.sshUser !== nextSshConfig.sshUser ||
              (prevSsh.authMode ?? 'key') !== (nextSshConfig.authMode ?? 'key') ||
              (prevSsh.identityFile ?? null) !== (nextSshConfig.identityFile ?? null) ||
              prevSsh.remoteAgentPort !== nextSshConfig.remoteAgentPort));

        const connectionChanged =
          existing.os !== req.os ||
          existing.transport !== req.transport ||
          existing.endpoint !== nextEndpoint ||
          sshChanged ||
          Boolean(req.token?.trim()) ||
          Boolean(req.sshPassword);

        const nextSshPasswordCached =
          req.transport === 'ssh-tunnel' && nextSshConfig?.authMode === 'password'
            ? Boolean(req.sshPassword) || Boolean(existing.sshPasswordCached)
            : false;

        const nextHealth = connectionChanged
          ? req.autoConnect
            ? ('simulated' as const)
            : ('disconnected' as const)
          : req.autoConnect && existing.health === 'disconnected'
            ? ('simulated' as const)
            : existing.health;

        const nextHostIps = connectionChanged
          ? [
              req.transport === 'ssh-tunnel'
                ? nextSshConfig?.sshHost ?? '10.42.0.50'
                : '10.42.0.51',
            ]
          : existing.hostIps;

        const updated: HostInfoDto = {
          ...existing,
          label: trimmedLabel,
          os: req.os,
          transport: req.transport,
          endpoint: nextEndpoint,
          sshConfig: nextSshConfig,
          hostIps: nextHostIps,
          health: nextHealth,
          sshPasswordCached: nextSshPasswordCached,
          autoConnect: req.autoConnect,
          topology: buildMockTopologyMeta(
            req.os,
            req.transport,
            nextHostIps[0] ?? '10.42.0.50',
            nextSshConfig,
          ),
          message: connectionChanged
            ? 'Browser preview host entry updated'
            : existing.message,
        };

        applyHostsList(
          currentHosts.map((h) => (h.hostId === req.hostId ? updated : h)),
        );
        return updated;
      },

      removeHost: async (hostId: string) => {
        if (hostId === LOCAL_HOST_ID) {
          return;
        }
        if (isTauriRuntime()) {
          const hostsList = await invoke<HostInfoDto[]>('remove_host', { hostId });
          applyHostsList(hostsList);
          return;
        }
        activeMockEngine?.clearKilledPids(hostId);
        activeMockEngine?.clearBlockedIps(hostId);
        applyHostsList(get().hosts.filter((h) => h.hostId !== hostId));
      },

      connectHost: async (hostId: string, sshPassword?: string) => {
        if (isTauriRuntime()) {
          const updated = await invoke<HostInfoDto>('connect_host', {
            hostId,
            sshPassword: sshPassword ?? null,
          });
          const nextHosts = get().hosts.some((h) => h.hostId === updated.hostId)
            ? get().hosts.map((h) => (h.hostId === updated.hostId ? updated : h))
            : [...get().hosts, updated];
          applyHostsList(nextHosts);
          await hydrateBlockedIpsForHost(updated.hostId);
          const state = get();
          set(
            buildProjectedState(
              state.hosts,
              state.activeHostId,
              state.viewMode,
              state.dvrMode,
            ),
          );
          return;
        }

        const nextHosts = get().hosts.map((h) =>
          h.hostId === hostId
            ? {
                ...h,
                health: 'simulated' as const,
                message: 'Connected (browser mock)',
                sshPasswordCached: Boolean(sshPassword) || h.sshPasswordCached,
              }
            : h,
        );
        applyHostsList(nextHosts);
      },

      disconnectHost: async (hostId: string) => {
        if (hostId === LOCAL_HOST_ID) {
          return;
        }
        if (isTauriRuntime()) {
          const updated = await invoke<HostInfoDto>('disconnect_host', { hostId });
          const nextHosts = get().hosts.some((h) => h.hostId === updated.hostId)
            ? get().hosts.map((h) => (h.hostId === updated.hostId ? updated : h))
            : get().hosts;
          applyHostsList(nextHosts);
          return;
        }

        const nextHosts = get().hosts.map((h) =>
          h.hostId === hostId
            ? { ...h, health: 'disconnected' as const, message: 'Disconnected' }
            : h,
        );
        applyHostsList(nextHosts);
      },

      deployRemoteAgent: async (hostId: string, sshPassword?: string) => {
        if (isTauriRuntime()) {
          const result = await invoke<DeployAgentResultDto>('deploy_remote_agent', {
            hostId,
            sshPassword: sshPassword ?? null,
          });
          await get().refreshHosts();
          return result;
        }
        return {
          hostId,
          ok: false,
          arch: null,
          setcapApplied: false,
          message: '원격 에이전트 배포는 데스크톱 앱(Tauri) 환경에서만 지원됩니다.',
        };
      },

      setMultiGalaxyDemo: async (enabled: boolean) => {
        if (isTauriRuntime()) {
          const hostsList = await invoke<HostInfoDto[]>('set_multi_galaxy_demo', { enabled });
          set({ multiGalaxyDemo: enabled });
          applyHostsList(hostsList);
          if (enabled) {
            for (const h of hostsList) {
              if (h.hostId !== LOCAL_HOST_ID) {
                await hydrateBlockedIpsForHost(h.hostId);
              }
            }
          }
          return;
        }

        const nonDemoHosts = get().hosts.filter(
          (h) => h.hostId !== 'sim-linux-prod' && h.hostId !== 'sim-win-build',
        );
        const nextHosts = enabled
          ? [...nonDemoHosts, ...buildDemoHosts()]
          : nonDemoHosts;
        if (!enabled) {
          activeMockEngine?.clearKilledPids('sim-linux-prod');
          activeMockEngine?.clearKilledPids('sim-win-build');
          activeMockEngine?.clearBlockedIps('sim-linux-prod');
          activeMockEngine?.clearBlockedIps('sim-win-build');
        }
        set({ multiGalaxyDemo: enabled });
        applyHostsList(nextHosts);
      },

      focusGalaxy: (hostId: string, options?: { preserveSelection?: boolean }) => {
        const state = get();
        const exists = state.hosts.some((h) => h.hostId === hostId);
        const targetHostId = exists ? hostId : LOCAL_HOST_ID;

        sceneBuffer.activeHostId = targetHostId;
        sceneBuffer.viewMode = 'galaxy';

        const hostSummary =
          sceneBuffer.hostSummaries.get(targetHostId) ??
          hostSnapshots.get(targetHostId)?.summary;
        if (hostSummary && hostSummary.timestampMs > 0) {
          sceneBuffer.latestSummary = hostSummary;
        }

        const sameHostSelection =
          state.selectedNode !== null &&
          (state.selectedNode.hostId ?? state.activeHostId) === targetHostId;
        const nextSelected =
          sameHostSelection &&
          (options?.preserveSelection || state.selectedNode?.kind !== 'core')
            ? state.selectedNode
            : null;

        set((prev) => ({
          activeHostId: targetHostId,
          viewMode: 'galaxy',
          selectedNode: nextSelected,
          cameraWarpSeq: prev.cameraWarpSeq + 1,
          ...buildProjectedState(state.hosts, targetHostId, 'galaxy', state.dvrMode),
        }));
        syncTopologyHighlightFromState();
      },

      setUniverseView: () => {
        const state = get();
        sceneBuffer.viewMode = 'universe';
        set((prev) => ({
          viewMode: 'universe',
          selectedNode: null,
          cameraWarpSeq: prev.cameraWarpSeq + 1,
          ...buildProjectedState(
            state.hosts,
            state.activeHostId,
            'universe',
            state.dvrMode,
          ),
        }));
        syncTopologyHighlightFromState({ selectedNode: null });
      },

      setHostRegisterOpen: (open: boolean) => {
        set((state) => ({
          hostRegisterOpen: open,
          ...(open ? {} : { hostEditTargetId: null }),
          ...(open && state.cinematicHidden ? { cinematicHidden: false } : {}),
        }));
      },

      openHostEdit: (hostId: string) => {
        set((state) => ({
          hostRegisterOpen: true,
          hostEditTargetId: hostId,
          ...(state.cinematicHidden ? { cinematicHidden: false } : {}),
        }));
      },

      setFilterPanelOpen: (open: boolean) => {
        set((state) => ({
          filterPanelOpen: open,
          ...(open && state.cinematicHidden ? { cinematicHidden: false } : {}),
        }));
      },

      toggleFilterPanel: () => {
        set((state) => {
          const nextOpen = !state.filterPanelOpen;
          return {
            filterPanelOpen: nextOpen,
            ...(nextOpen && state.cinematicHidden ? { cinematicHidden: false } : {}),
          };
        });
      },

      toggleCinematicMode: () => {
        set((state) => {
          const nextMode = !state.cinematicMode;
          return {
            cinematicMode: nextMode,
            cinematicHidden: nextMode ? state.cinematicHidden : false,
          };
        });
      },

      setCinematicHidden: (hidden: boolean) => {
        set((state) => {
          const nextHidden = state.cinematicMode ? hidden : false;
          if (state.cinematicHidden === nextHidden) {
            return state;
          }
          return { cinematicHidden: nextHidden };
        });
      },

      setMode: async (mode: CaptureMode) => {
        clearDestroyedProcesses(LOCAL_HOST_ID);
        clearAllBlackHoles(true, LOCAL_HOST_ID);
        activeMockEngine?.clearKilledPids(LOCAL_HOST_ID);
        activeMockEngine?.clearBlockedIps(LOCAL_HOST_ID);
        resetLocalDvrAndSceneBuffers();

        const localSnap = getOrCreateHostSnapshot(LOCAL_HOST_ID);
        localSnap.blockedIps = {};
        localSnap.blockingIps = {};
        localSnap.killingPids = {};

        const current = get();
        set({
          killedMockCount: 0,
          dvrMode: 'live',
          paused: false,
          dvrSpeed: 1,
          dvrBookmarks: [],
          dvrSnapshot: EMPTY_DVR_HUD_SNAPSHOT,
          ...buildProjectedState(
            current.hosts,
            current.activeHostId,
            current.viewMode,
            'live',
          ),
        });
        syncTopologyHighlightFromState();

        if (isTauriRuntime()) {
          try {
            const result = await invoke<CaptureStatusDto | void>('set_capture_mode', { mode });
            if (isCaptureStatusDto(result)) {
              set({ status: result });
            } else {
              const refreshed = await invoke<CaptureStatusDto>('get_capture_status');
              if (isCaptureStatusDto(refreshed)) {
                set({ status: refreshed });
              }
            }
          } catch (err) {
            set((state) => ({
              status: {
                ...state.status,
                health: 'error',
                message: err instanceof Error ? err.message : 'Failed to switch capture mode.',
              },
            }));
          }
          return;
        }

        set((state) => ({
          status:
            mode === 'live'
              ? {
                  ...state.status,
                  mode: 'simulation',
                  health: 'fallback-simulation',
                  message: '브라우저 미리보기 모드에서는 실캡처 대신 시뮬레이션으로 동작합니다.',
                }
              : {
                  ...state.status,
                  mode: 'simulation',
                  health: 'running',
                  message: null,
                },
        }));
      },

      setPreset: async (preset: SimulationPreset) => {
        clearDestroyedProcesses(LOCAL_HOST_ID);
        clearAllBlackHoles(true, LOCAL_HOST_ID);
        activeMockEngine?.clearKilledPids(LOCAL_HOST_ID);
        activeMockEngine?.clearBlockedIps(LOCAL_HOST_ID);
        resetLocalDvrAndSceneBuffers();

        const localSnap = getOrCreateHostSnapshot(LOCAL_HOST_ID);
        localSnap.blockedIps = {};
        localSnap.blockingIps = {};
        localSnap.killingPids = {};

        const current = get();
        set((state) => ({
          killedMockCount: 0,
          dvrMode: 'live',
          paused: false,
          dvrSpeed: 1,
          dvrBookmarks: [],
          dvrSnapshot: EMPTY_DVR_HUD_SNAPSHOT,
          status: {
            ...state.status,
            preset,
          },
          ...buildProjectedState(
            current.hosts,
            current.activeHostId,
            current.viewMode,
            'live',
          ),
        }));
        syncTopologyHighlightFromState();

        if (isTauriRuntime()) {
          try {
            const result = await invoke<CaptureStatusDto | void>('set_simulation_preset', { preset });
            if (isCaptureStatusDto(result)) {
              set({ status: result });
            }
          } catch (err) {
            set((state) => ({
              status: {
                ...state.status,
                health: 'error',
                message: err instanceof Error ? err.message : 'Failed to set simulation preset.',
              },
            }));
          }
        }
      },

      toggleProtocol: (proto: ProtocolKind) => {
        set((state) => ({
          protocolFilter: {
            ...state.protocolFilter,
            [proto]: !state.protocolFilter[proto],
          },
        }));
      },

      setProcessSearch: (query: string) => {
        set({ processSearch: query });
      },

      selectNode: (node: SelectedNodeRef | null) => {
        if (!node) {
          set({ selectedNode: null });
          syncTopologyHighlightFromState({ selectedNode: null });
          return;
        }
        const state = get();
        if (node.hostId && node.hostId !== state.activeHostId) {
          const targetHostId = node.hostId;
          sceneBuffer.activeHostId = targetHostId;
          sceneBuffer.viewMode = 'galaxy';
          const hostSummary =
            sceneBuffer.hostSummaries.get(targetHostId) ??
            hostSnapshots.get(targetHostId)?.summary;
          if (hostSummary && hostSummary.timestampMs > 0) {
            sceneBuffer.latestSummary = hostSummary;
          }
          set((prev) => ({
            selectedNode: node,
            activeHostId: targetHostId,
            viewMode: 'galaxy',
            cameraWarpSeq: prev.cameraWarpSeq + 1,
            ...buildProjectedState(
              state.hosts,
              targetHostId,
              'galaxy',
              state.dvrMode,
            ),
          }));
          syncTopologyHighlightFromState();
          return;
        }
        set((prev) => ({
          selectedNode: node,
          cameraWarpSeq: prev.cameraWarpSeq + 1,
        }));
        syncTopologyHighlightFromState();
      },

      setPaused: (paused: boolean) => {
        const current = get();
        if (paused) {
          if (current.dvrMode === 'live') {
            const latest = dvrBuffer.getLatestFrame();
            const latestTs = latest ? latest.frame.timestampMs : Date.now();
            sceneBuffer.replayMode = true;
            sceneBuffer.replayPaused = true;
            dvrBuffer.setDvrPlayheadMs(latestTs);
            if (latest) {
              dvrBuffer.setLastDeliveredKeyframeId(latest.keyframe.id);
            }
            const dvrSnapshot = dvrBuffer.buildHudSnapshot(latestTs);
            set({
              dvrMode: 'replay',
              paused: true,
              dvrSnapshot,
            });
          } else {
            sceneBuffer.replayPaused = true;
            set({ paused: true });
          }
          return;
        }

        const playheadMs = dvrBuffer.getDvrPlayheadMs();
        const latest = dvrBuffer.getLatestFrame();
        const newestMs = latest ? latest.frame.timestampMs : playheadMs;
        sceneBuffer.replayPaused = false;
        set({ paused: false });
        if (current.dvrMode === 'replay' && newestMs - playheadMs < 80) {
          get().returnToLive();
        }
      },

      setDvrExpanded: (expanded: boolean) => {
        set({ dvrExpanded: expanded });
      },

      seekDvr: (targetMs: number, options?: { pause?: boolean }) => {
        const oldest = dvrBuffer.getOldestFrame();
        const latest = dvrBuffer.getLatestFrame();
        if (!oldest || !latest) {
          return;
        }

        const clampedMs = Math.min(
          latest.frame.timestampMs,
          Math.max(oldest.frame.timestampMs, targetMs),
        );
        const hit = dvrBuffer.getFrameAtOrBefore(clampedMs);
        if (!hit) {
          return;
        }

        const prewarmPhotons = dvrBuffer.collectPrewarmPhotons(hit.frame.timestampMs, 1100);
        const nextPaused = options?.pause !== undefined ? options.pause : get().paused;

        sceneBuffer.replayMode = true;
        sceneBuffer.replayPaused = nextPaused;
        sceneBuffer.temporalPulseSec = performance.now() / 1000;

        applyReplaySnapshot({
          targetMs: hit.frame.timestampMs,
          targetSimTimeSec: hit.frame.simTimeSec,
          summary: hit.frame.summary,
          processes: hit.keyframe.processes,
          remoteStars: hit.keyframe.remoteStars,
          prewarmPhotons,
        });

        localReplaySnapshot = {
          summary: hit.frame.summary,
          processes: hit.keyframe.processes,
          remoteStars: hit.keyframe.remoteStars,
        };

        dvrBuffer.setDvrPlayheadMs(hit.frame.timestampMs);
        dvrBuffer.setLastDeliveredKeyframeId(hit.keyframe.id);
        const dvrSnapshot = dvrBuffer.buildHudSnapshot(hit.frame.timestampMs);
        const current = get();
        const prunedBookmarks = pruneBookmarksBefore(current.dvrBookmarks, dvrSnapshot.oldestMs);

        set({
          dvrMode: 'replay',
          paused: nextPaused,
          dvrSnapshot,
          ...buildProjectedState(
            current.hosts,
            current.activeHostId,
            current.viewMode,
            'replay',
          ),
          ...(prunedBookmarks ? { dvrBookmarks: prunedBookmarks } : {}),
        });
        if (current.topologyFocusMode && current.selectedNode) {
          syncTopologyHighlightFromState();
        }
      },

      stepDvr: (deltaMs: number) => {
        const baseMs =
          get().dvrMode === 'live'
            ? (dvrBuffer.getLatestFrame()?.frame.timestampMs ?? Date.now())
            : dvrBuffer.getDvrPlayheadMs();
        get().seekDvr(baseMs + deltaMs);
      },

      toggleDvrPlay: () => {
        get().setPaused(!get().paused);
      },

      setDvrSpeed: (speed: DvrPlaybackSpeed) => {
        sceneBuffer.playbackSpeed = speed;
        set({ dvrSpeed: speed });
      },

      returnToLive: () => {
        const latest = dvrBuffer.getLatestFrame();
        sceneBuffer.replayMode = false;
        sceneBuffer.replayPaused = false;
        sceneBuffer.playbackSpeed = 1;
        sceneBuffer.temporalPulseSec = performance.now() / 1000;
        localReplaySnapshot = null;

        if (!latest) {
          set({
            dvrMode: 'live',
            paused: false,
            dvrSpeed: 1,
            dvrSnapshot: EMPTY_DVR_HUD_SNAPSHOT,
          });
          return;
        }

        const prewarmPhotons = dvrBuffer.collectPrewarmPhotons(latest.frame.timestampMs, 1100);
        applyReplaySnapshot({
          targetMs: latest.frame.timestampMs,
          targetSimTimeSec: latest.frame.simTimeSec,
          summary: latest.frame.summary,
          processes: latest.keyframe.processes,
          remoteStars: latest.keyframe.remoteStars,
          prewarmPhotons,
        });

        const localSnap = getOrCreateHostSnapshot(LOCAL_HOST_ID);
        localSnap.summary = latest.frame.summary;
        localSnap.processes = latest.keyframe.processes;
        localSnap.remoteStars = latest.keyframe.remoteStars;

        sceneBuffer.liveCosmosTimeSec = latest.frame.simTimeSec;
        dvrBuffer.setDvrPlayheadMs(latest.frame.timestampMs);
        dvrBuffer.setLastDeliveredKeyframeId(latest.keyframe.id);

        const dvrSnapshot = dvrBuffer.buildHudSnapshot(latest.frame.timestampMs);
        const current = get();
        const prunedBookmarks = pruneBookmarksBefore(current.dvrBookmarks, dvrSnapshot.oldestMs);

        set({
          dvrMode: 'live',
          paused: false,
          dvrSpeed: 1,
          dvrSnapshot,
          ...buildProjectedState(
            current.hosts,
            current.activeHostId,
            current.viewMode,
            'live',
          ),
          ...(prunedBookmarks ? { dvrBookmarks: prunedBookmarks } : {}),
        });
        if (current.topologyFocusMode && current.selectedNode) {
          syncTopologyHighlightFromState();
        }
      },

      addDvrBookmark: (label?: string) => {
        const current = get();
        const targetTs =
          current.dvrMode === 'live'
            ? (dvrBuffer.getLatestFrame()?.frame.timestampMs ?? Date.now())
            : dvrBuffer.getDvrPlayheadMs();
        const hit = dvrBuffer.getFrameAtOrBefore(targetTs);
        if (!hit) {
          return;
        }

        const bookmarkTs = hit.frame.timestampMs;
        const pps = hit.frame.summary.packetsPerSec;
        const bytesPerSec = hit.frame.summary.bytesInPerSec + hit.frame.summary.bytesOutPerSec;
        const trimmedLabel = label?.trim();
        const resolvedLabel =
          trimmedLabel && trimmedLabel.length > 0
            ? trimmedLabel
            : `BM ${new Date(bookmarkTs).toLocaleTimeString('en-GB', { hour12: false })}`;

        const nextBookmarks = [...current.dvrBookmarks];
        const nearIdx = nextBookmarks.findIndex(
          (b) => Math.abs(b.timestampMs - bookmarkTs) < 500,
        );
        if (nearIdx >= 0) {
          nextBookmarks[nearIdx] = {
            ...nextBookmarks[nearIdx],
            timestampMs: bookmarkTs,
            label: trimmedLabel && trimmedLabel.length > 0 ? trimmedLabel : nextBookmarks[nearIdx].label,
            pps,
            bytesPerSec,
          };
        } else {
          nextBookmarks.push({
            id: `bm-${bookmarkTs}-${Math.random().toString(36).slice(2, 7)}`,
            timestampMs: bookmarkTs,
            label: resolvedLabel,
            pps,
            bytesPerSec,
          });
        }

        nextBookmarks.sort((a, b) => a.timestampMs - b.timestampMs);
        const capped =
          nextBookmarks.length > DVR_MAX_BOOKMARKS
            ? nextBookmarks.slice(nextBookmarks.length - DVR_MAX_BOOKMARKS)
            : nextBookmarks;

        set({ dvrBookmarks: capped });
      },

      removeDvrBookmark: (id: string) => {
        set((state) => ({
          dvrBookmarks: state.dvrBookmarks.filter((b) => b.id !== id),
        }));
      },

      jumpToDvrBookmark: (id: string) => {
        const bm = get().dvrBookmarks.find((b) => b.id === id);
        if (!bm) {
          return;
        }
        get().seekDvr(bm.timestampMs, { pause: true });
      },

      syncReplayHud: (
        summary: TickSummaryDto,
        processes: ProcessNodeDto[],
        remoteStars: RemoteStarDto[],
        playheadMs: number,
      ) => {
        dvrBuffer.setDvrPlayheadMs(playheadMs);
        localReplaySnapshot = { summary, processes, remoteStars };
        const dvrSnapshot = dvrBuffer.buildHudSnapshot(playheadMs);
        const current = get();
        const prunedBookmarks = pruneBookmarksBefore(current.dvrBookmarks, dvrSnapshot.oldestMs);
        set({
          dvrSnapshot,
          ...buildProjectedState(
            current.hosts,
            current.activeHostId,
            current.viewMode,
            current.dvrMode,
          ),
          ...(prunedBookmarks ? { dvrBookmarks: prunedBookmarks } : {}),
        });
        if (current.topologyFocusMode && current.selectedNode) {
          syncTopologyHighlightFromState();
        }
      },

      requestElevation: async () => {
        if (isTauriRuntime()) {
          try {
            await invoke('request_elevation_restart');
          } catch (err) {
            set((state) => ({
              status: {
                ...state.status,
                message: err instanceof Error ? err.message : '관리자 권한 재실행 요청에 실패했습니다.',
              },
            }));
          }
          return;
        }

        set((state) => ({
          status: {
            ...state.status,
            health: 'fallback-simulation',
            message: 'Tauri 데스크톱 앱에서만 관리자 권한 재실행이 가능합니다.',
          },
        }));
      },

      killProcess: async (pid: number, processNameOrHostId?: string, hostIdArg?: string) => {
        const state = get();
        if (state.dvrMode === 'replay') {
          return;
        }

        let processName: string | undefined;
        let targetHostId: string;
        if (hostIdArg !== undefined) {
          processName = processNameOrHostId;
          targetHostId = hostIdArg;
        } else if (
          processNameOrHostId !== undefined &&
          state.hosts.some((h) => h.hostId === processNameOrHostId)
        ) {
          targetHostId = processNameOrHostId;
        } else {
          processName = processNameOrHostId;
          targetHostId = state.selectedNode?.hostId ?? state.activeHostId ?? LOCAL_HOST_ID;
        }

        const snap = getOrCreateHostSnapshot(targetHostId);
        if (snap.killingPids[pid]) {
          return;
        }

        const resolvedName =
          processName ??
          snap.processes.find((p) => p.pid === pid)?.name ??
          sceneBuffer.satellites.get(satKey(targetHostId, pid))?.name ??
          `PID ${pid}`;

        snap.killingPids = { ...snap.killingPids, [pid]: 'incoming' };
        set({
          selectedNode: { kind: 'process', id: String(pid), hostId: targetHostId },
          lastKillResult: null,
          ...buildProjectedState(
            state.hosts,
            state.activeHostId,
            state.viewMode,
            state.dvrMode,
          ),
        });

        triggerPlanetCollision(
          pid,
          resolvedName,
          () => {
            const impactSnap = getOrCreateHostSnapshot(targetHostId);
            impactSnap.killingPids = { ...impactSnap.killingPids, [pid]: 'impacting' };
            const cur = get();
            set(
              buildProjectedState(
                cur.hosts,
                cur.activeHostId,
                cur.viewMode,
                cur.dvrMode,
              ),
            );

            markProcessDestroyed(pid, undefined, targetHostId);

            void (async () => {
              let result: KillProcessResultDto;

              if (isTauriRuntime()) {
                try {
                  result = await invoke<KillProcessResultDto>('kill_process', {
                    pid,
                    hostId: targetHostId,
                  });
                } catch (err) {
                  result = {
                    hostId: targetHostId,
                    pid,
                    processName: resolvedName,
                    success: false,
                    simulated: get().status.mode === 'simulation',
                    message:
                      err instanceof Error
                        ? err.message
                        : '프로세스 종료 IPC 호출에 실패했습니다.',
                  };
                }
              } else if (pid === 0 || pid === 4) {
                result = {
                  hostId: targetHostId,
                  pid,
                  processName: resolvedName,
                  success: false,
                  simulated: true,
                  message: '시스템 핵심 프로세스 또는 Network Prism 자체는 종료할 수 없습니다.',
                };
              } else {
                activeMockEngine?.killPid(pid, targetHostId);
                result = {
                  hostId: targetHostId,
                  pid,
                  processName: resolvedName,
                  success: true,
                  simulated: true,
                  message: '시뮬레이션 프로세스가 행성 충돌로 소멸되었습니다.',
                };
              }

              const afterSnap = getOrCreateHostSnapshot(targetHostId);
              const nextKilling = { ...afterSnap.killingPids };
              delete nextKilling[pid];
              afterSnap.killingPids = nextKilling;

              if (result.success) {
                sceneBuffer.satellites.delete(satKey(targetHostId, pid));
                const filteredProcesses = afterSnap.processes.filter((p) => p.pid !== pid);
                afterSnap.processes = filteredProcesses;
                afterSnap.summary = {
                  ...afterSnap.summary,
                  activeProcesses: filteredProcesses.length,
                };

                const latestState = get();
                set({
                  ...buildProjectedState(
                    latestState.hosts,
                    latestState.activeHostId,
                    latestState.viewMode,
                    latestState.dvrMode,
                  ),
                  lastKillResult: result,
                  killedMockCount: result.simulated
                    ? activeMockEngine
                      ? activeMockEngine.getKilledCount(LOCAL_HOST_ID)
                      : latestState.killedMockCount + 1
                    : latestState.killedMockCount,
                });

                setTimeout(() => {
                  const currentSel = get().selectedNode;
                  if (
                    currentSel?.kind === 'process' &&
                    Number(currentSel.id) === pid &&
                    (currentSel.hostId ?? LOCAL_HOST_ID) === targetHostId
                  ) {
                    set({ selectedNode: null });
                    syncTopologyHighlightFromState({ selectedNode: null });
                  }
                }, 1600);
              } else {
                unmarkProcessDestroyed(pid, targetHostId);
                const latestState = get();
                set({
                  ...buildProjectedState(
                    latestState.hosts,
                    latestState.activeHostId,
                    latestState.viewMode,
                    latestState.dvrMode,
                  ),
                  lastKillResult: result,
                });
              }
            })();
          },
          targetHostId,
        );
      },

      clearKillResult: () => {
        set({ lastKillResult: null });
      },

      restoreMockProcesses: async () => {
        clearDestroyedProcesses(LOCAL_HOST_ID);
        activeMockEngine?.clearKilledPids(LOCAL_HOST_ID);
        if (isTauriRuntime()) {
          try {
            await invoke('restore_mock_processes');
          } catch (err) {
            set((state) => ({
              status: {
                ...state.status,
                message:
                  err instanceof Error
                    ? err.message
                    : '시뮬레이션 프로세스 복구 요청에 실패했습니다.',
              },
            }));
          }
        }
        set({ killedMockCount: 0 });
      },

      blockRemoteIp: async (
        ip: string,
        metaOrHostname?: BlockRemoteIpMeta | string | null,
        protoArg?: ProtocolKind,
        hostIdArg?: string,
      ) => {
        const current = get();
        if (current.dvrMode === 'replay') {
          return;
        }
        const trimmedIp = ip.trim();
        if (!trimmedIp) return;

        const metaObj: BlockRemoteIpMeta | undefined =
          typeof metaOrHostname === 'object' && metaOrHostname !== null
            ? metaOrHostname
            : undefined;
        const targetHostId =
          metaObj?.hostId ??
          hostIdArg ??
          current.selectedNode?.hostId ??
          current.activeHostId ??
          LOCAL_HOST_ID;

        const snap = getOrCreateHostSnapshot(targetHostId);
        if (snap.blockedIps[trimmedIp] || snap.blockingIps[trimmedIp]) {
          return;
        }

        const existingStar =
          snap.remoteStars.find((s) => s.ip === trimmedIp) ??
          sceneBuffer.remoteStars.get(starKey(targetHostId, trimmedIp));
        const hostnameArg =
          typeof metaOrHostname === 'string' ? metaOrHostname : metaObj?.hostname;
        const hostname =
          hostnameArg ??
          existingStar?.hostname ??
          sceneBuffer.hostnames.get(trimmedIp) ??
          null;
        const subnetGroup =
          metaObj?.subnetGroup ??
          existingStar?.subnetGroup ??
          deriveSubnetFromIp(trimmedIp);
        const primaryProtocol: ProtocolKind =
          metaObj?.primaryProtocol ??
          protoArg ??
          existingStar?.primaryProtocol ??
          'TCP';

        snap.blockingIps = { ...snap.blockingIps, [trimmedIp]: 'collapsing' };
        set({
          lastBlockResult: null,
          ...buildProjectedState(
            current.hosts,
            current.activeHostId,
            current.viewMode,
            current.dvrMode,
          ),
        });

        let result: BlockIpResultDto;
        if (isTauriRuntime()) {
          try {
            result = await invoke<BlockIpResultDto>('block_remote_ip', {
              ip: trimmedIp,
              hostname,
              primaryProtocol,
              hostId: targetHostId,
            });
          } catch (err) {
            result = {
              hostId: targetHostId,
              ip: trimmedIp,
              hostname,
              success: false,
              simulated: get().status.mode === 'simulation',
              blocked: false,
              message:
                err instanceof Error
                  ? err.message
                  : 'IP 차단 요청 IPC 호출에 실패했습니다.',
            };
          }
        } else {
          const protectedReason = getProtectedIpReason(
            trimmedIp,
            targetHostId === LOCAL_HOST_ID ? get().status.boundInterfaceIp : null,
          );
          if (protectedReason) {
            result = {
              hostId: targetHostId,
              ip: trimmedIp,
              hostname,
              success: false,
              simulated: true,
              blocked: false,
              message: protectedReason,
            };
          } else {
            activeMockEngine?.blockIp(trimmedIp, primaryProtocol, targetHostId);
            result = {
              hostId: targetHostId,
              ip: trimmedIp,
              hostname,
              success: true,
              simulated: true,
              blocked: true,
              message:
                '시뮬레이션 블랙홀이 생성되었습니다. 해당 원격 IP로의 가상 패킷이 사건의 지평선으로 흡수됩니다.',
            };
          }
        }

        const afterSnap = getOrCreateHostSnapshot(targetHostId);
        const nextBlocking = { ...afterSnap.blockingIps };
        delete nextBlocking[trimmedIp];
        afterSnap.blockingIps = nextBlocking;

        if (result.success && result.blocked) {
          const blockedAtMs = Date.now();
          const bh = spawnBlackHole(
            trimmedIp,
            {
              hostname: result.hostname ?? hostname,
              subnetGroup,
              primaryProtocol,
              blockedAtMs,
              simulated: result.simulated,
            },
            targetHostId,
          );
          const blockedDto: BlockedIpDto = {
            hostId: targetHostId,
            ip: trimmedIp,
            hostname: bh.hostname,
            subnetGroup: bh.subnetGroup,
            primaryProtocol: bh.primaryProtocol,
            blockedAtMs,
            simulated: result.simulated,
            absorbedPackets: bh.absorbedPackets,
          };

          afterSnap.blockedIps = {
            ...afterSnap.blockedIps,
            [trimmedIp]: blockedDto,
          };
          afterSnap.remoteStars = afterSnap.remoteStars.filter((s) => s.ip !== trimmedIp);
          afterSnap.summary = {
            ...afterSnap.summary,
            activeRemoteStars: afterSnap.remoteStars.length,
          };

          const latestState = get();
          set({
            ...buildProjectedState(
              latestState.hosts,
              latestState.activeHostId,
              latestState.viewMode,
              latestState.dvrMode,
            ),
            selectedNode: { kind: 'remote', id: trimmedIp, hostId: targetHostId },
            lastBlockResult: result,
          });
          syncTopologyHighlightFromState();
        } else {
          const latestState = get();
          set({
            ...buildProjectedState(
              latestState.hosts,
              latestState.activeHostId,
              latestState.viewMode,
              latestState.dvrMode,
            ),
            lastBlockResult: result,
          });
        }
      },

      unblockRemoteIp: async (ip: string, hostId?: string) => {
        const current = get();
        if (current.dvrMode === 'replay') {
          return;
        }
        const trimmedIp = ip.trim();
        if (!trimmedIp) return;

        const targetHostId =
          hostId ??
          current.selectedNode?.hostId ??
          current.activeHostId ??
          LOCAL_HOST_ID;
        const snap = getOrCreateHostSnapshot(targetHostId);
        if (snap.blockingIps[trimmedIp]) {
          return;
        }
        const existingDto = snap.blockedIps[trimmedIp];
        const fallbackHostname =
          existingDto?.hostname ?? sceneBuffer.hostnames.get(trimmedIp) ?? null;

        snap.blockingIps = { ...snap.blockingIps, [trimmedIp]: 'dissolving' };
        set({
          lastBlockResult: null,
          ...buildProjectedState(
            current.hosts,
            current.activeHostId,
            current.viewMode,
            current.dvrMode,
          ),
        });

        let result: BlockIpResultDto;
        if (isTauriRuntime()) {
          try {
            result = await invoke<BlockIpResultDto>('unblock_remote_ip', {
              ip: trimmedIp,
              hostId: targetHostId,
            });
          } catch (err) {
            result = {
              hostId: targetHostId,
              ip: trimmedIp,
              hostname: fallbackHostname,
              success: false,
              simulated: get().status.mode === 'simulation',
              blocked: Boolean(existingDto),
              message:
                err instanceof Error
                  ? err.message
                  : 'IP 차단 해제 요청 IPC 호출에 실패했습니다.',
            };
          }
        } else {
          activeMockEngine?.unblockIp(trimmedIp, targetHostId);
          result = {
            hostId: targetHostId,
            ip: trimmedIp,
            hostname: fallbackHostname,
            success: true,
            simulated: true,
            blocked: false,
            message: '블랙홀이 소멸되고 원격 IP 차단이 해제되었습니다.',
          };
        }

        const afterSnap = getOrCreateHostSnapshot(targetHostId);
        const nextBlocking = { ...afterSnap.blockingIps };
        delete nextBlocking[trimmedIp];
        afterSnap.blockingIps = nextBlocking;

        if (result.success) {
          dissolveBlackHole(trimmedIp, targetHostId);
          const nextBlocked = { ...afterSnap.blockedIps };
          delete nextBlocked[trimmedIp];
          afterSnap.blockedIps = nextBlocked;
        }

        const latestState = get();
        set({
          ...buildProjectedState(
            latestState.hosts,
            latestState.activeHostId,
            latestState.viewMode,
            latestState.dvrMode,
          ),
          lastBlockResult: result,
        });
        syncTopologyHighlightFromState();
      },

      clearAllBlockedIps: async (hostId?: string) => {
        const current = get();
        const targetHostId = hostId ?? current.activeHostId ?? LOCAL_HOST_ID;
        const snap = getOrCreateHostSnapshot(targetHostId);
        const count = Object.keys(snap.blockedIps).length;
        if (count === 0) {
          clearAllBlackHoles(false, targetHostId);
          return;
        }

        const hostInfo = current.hosts.find((h) => h.hostId === targetHostId);
        const isSim =
          (targetHostId === LOCAL_HOST_ID && current.status.mode === 'simulation') ||
          Boolean(hostInfo?.simulated) ||
          !isTauriRuntime();

        let failedMessage: string | null = null;
        let succeededIps: string[] | null = null;

        if (isTauriRuntime()) {
          try {
            const results = await invoke<BlockIpResultDto[]>('clear_all_blocked_ips', {
              hostId: targetHostId,
            });
            if (Array.isArray(results)) {
              const firstFailure = results.find((r) => !r.success);
              if (firstFailure) {
                failedMessage = firstFailure.message;
                succeededIps = results.filter((r) => r.success).map((r) => r.ip);
              }
            }
          } catch (err) {
            failedMessage =
              err instanceof Error
                ? err.message
                : '전체 블랙홀 차단 해제 요청에 실패했습니다.';
          }
        } else {
          activeMockEngine?.clearBlockedIps(targetHostId);
        }

        if (failedMessage) {
          if (succeededIps && succeededIps.length > 0) {
            const nextBlocked = { ...snap.blockedIps };
            for (const ip of succeededIps) {
              dissolveBlackHole(ip, targetHostId);
              delete nextBlocked[ip];
            }
            snap.blockedIps = nextBlocked;
          }
          const latestState = get();
          set({
            ...buildProjectedState(
              latestState.hosts,
              latestState.activeHostId,
              latestState.viewMode,
              latestState.dvrMode,
            ),
            lastBlockResult: {
              hostId: targetHostId,
              ip: 'ALL',
              hostname: null,
              success: false,
              simulated: isSim,
              blocked: Object.keys(snap.blockedIps).length > 0,
              message: failedMessage,
            },
          });
          return;
        }

        clearAllBlackHoles(false, targetHostId);
        snap.blockedIps = {};
        snap.blockingIps = {};
        const latestState = get();
        set({
          ...buildProjectedState(
            latestState.hosts,
            latestState.activeHostId,
            latestState.viewMode,
            latestState.dvrMode,
          ),
          lastBlockResult: {
            hostId: targetHostId,
            ip: 'ALL',
            hostname: null,
            success: true,
            simulated: isSim,
            blocked: false,
            message: `${count}개의 블랙홀 차단이 모두 해제되었습니다.`,
          },
        });
        syncTopologyHighlightFromState();
      },

      clearBlockResult: () => {
        set({ lastBlockResult: null });
      },

      toggleFavoriteProcess: (processName: string) => {
        const trimmed = processName.trim();
        if (!trimmed) return;
        const lower = trimmed.toLowerCase();
        set((state) => {
          const exists = state.favoriteProcesses.some(
            (name) => name.toLowerCase() === lower,
          );
          const next = exists
            ? state.favoriteProcesses.filter((name) => name.toLowerCase() !== lower)
            : [...state.favoriteProcesses, trimmed];
          saveFavoritesToStorage(next, state.favoriteRemotes);
          return { favoriteProcesses: next };
        });
      },

      toggleFavoriteRemote: (ip: string) => {
        const trimmed = ip.trim();
        if (!trimmed) return;
        set((state) => {
          const exists = state.favoriteRemotes.includes(trimmed);
          const next = exists
            ? state.favoriteRemotes.filter((item) => item !== trimmed)
            : [...state.favoriteRemotes, trimmed];
          saveFavoritesToStorage(state.favoriteProcesses, next);
          return { favoriteRemotes: next };
        });
      },

      toggleTopologyFocusMode: () => {
        const next = !get().topologyFocusMode;
        set({ topologyFocusMode: next });
        syncTopologyHighlightFromState({ topologyFocusMode: next });
      },

      setTopologyFocusMode: (enabled: boolean) => {
        set({ topologyFocusMode: enabled });
        syncTopologyHighlightFromState({ topologyFocusMode: enabled });
      },

      setTopologyViewMode: (mode: 'diagram' | 'list') => {
        set({ topologyViewMode: mode });
      },

      setTopologyScope: (scope: 'ego' | 'full') => {
        set({ topologyScope: scope });
      },

      setTopologyFloatingOpen: (open: boolean) => {
        set((state) => ({
          topologyFloatingOpen: open,
          ...(open && state.selectedNode === null ? { topologyScope: 'full' as const } : {}),
          ...(open && state.cinematicHidden ? { cinematicHidden: false } : {}),
        }));
      },

      toggleTopologyFloatingOpen: () => {
        set((state) => {
          const nextOpen = !state.topologyFloatingOpen;
          return {
            topologyFloatingOpen: nextOpen,
            ...(nextOpen && state.selectedNode === null ? { topologyScope: 'full' as const } : {}),
            ...(nextOpen && state.cinematicHidden ? { cinematicHidden: false } : {}),
          };
        });
      },

      setAnomalyPanelOpen: (open: boolean) => {
        set((state) => ({
          anomalyPanelOpen: open,
          ...(open && state.cinematicHidden ? { cinematicHidden: false } : {}),
        }));
      },

      toggleAnomalyPanel: () => {
        set((state) => {
          const nextOpen = !state.anomalyPanelOpen;
          return {
            anomalyPanelOpen: nextOpen,
            ...(nextOpen && state.cinematicHidden ? { cinematicHidden: false } : {}),
          };
        });
      },

      acknowledgeAnomalyAlert: (id: string) => {
        activeAnomalyEngine?.acknowledgeAlert(id);
        let becameAllAcked = false;
        set((state) => {
          let changed = false;
          const nextAlerts = state.anomalyAlerts.map((alert) => {
            if (alert.id === id && !alert.acknowledged) {
              changed = true;
              return { ...alert, acknowledged: true };
            }
            return alert;
          });
          if (!changed) return state;
          const nextUnread = countUnreadAnomalies(nextAlerts);
          becameAllAcked = nextUnread === 0;
          return {
            anomalyAlerts: nextAlerts,
            unreadAnomalyCount: nextUnread,
            lastAnomalyAlert:
              state.lastAnomalyAlert?.id === id
                ? { ...state.lastAnomalyAlert, acknowledged: true }
                : state.lastAnomalyAlert,
          };
        });
        if (becameAllAcked && isTauriRuntime()) {
          void invoke<BackgroundSettingsDto>('acknowledge_anomaly_alerts').catch(() => {});
        }
      },

      acknowledgeAnomalyAlerts: async () => {
        activeAnomalyEngine?.acknowledgeAll();
        set((state) => ({
          anomalyAlerts: state.anomalyAlerts.map((a) =>
            a.acknowledged ? a : { ...a, acknowledged: true },
          ),
          unreadAnomalyCount: 0,
          lastAnomalyAlert: state.lastAnomalyAlert
            ? { ...state.lastAnomalyAlert, acknowledged: true }
            : null,
        }));
        if (isTauriRuntime()) {
          try {
            const bg = await invoke<BackgroundSettingsDto>('acknowledge_anomaly_alerts');
            if (bg) {
              set({ unreadAnomalyCount: bg.unreadAlertCount });
            }
          } catch {
            // Keep optimistic ack state.
          }
        }
      },

      clearAnomalyAlerts: async () => {
        activeAnomalyEngine?.clearAlerts();
        set({
          anomalyAlerts: [],
          unreadAnomalyCount: 0,
          lastAnomalyAlert: null,
        });
        if (isTauriRuntime()) {
          try {
            await invoke<BackgroundSettingsDto>('clear_anomaly_alerts');
          } catch {
            // Keep optimistic cleared state.
          }
        }
      },

      muteAnomalyTarget: async (target: string, alert?: AnomalyAlertDto) => {
        const resolvedTarget = (target || (alert ? getAnomalyMuteTarget(alert) : '')).trim();
        if (!resolvedTarget) return;

        if (alert && !alert.acknowledged) {
          get().acknowledgeAnomalyAlert(alert.id);
        }

        if (isTauriRuntime()) {
          try {
            const updated = await invoke<string[]>('mute_anomaly_target', {
              target: resolvedTarget,
            });
            set((state) => ({
              mutedAnomalyTargets: Array.isArray(updated) ? updated : state.mutedAnomalyTargets,
              lastAnomalyAlert:
                state.lastAnomalyAlert &&
                getAnomalyMuteTarget(state.lastAnomalyAlert) === resolvedTarget
                  ? null
                  : state.lastAnomalyAlert,
            }));
            return;
          } catch {
            // Fall through to local mute update if IPC fails.
          }
        }

        activeAnomalyEngine?.muteTarget(resolvedTarget);
        set((state) => {
          const exists = state.mutedAnomalyTargets.some(
            (item) => item.toLowerCase() === resolvedTarget.toLowerCase(),
          );
          const nextMuted = activeAnomalyEngine
            ? activeAnomalyEngine.getMutedTargets()
            : exists
              ? state.mutedAnomalyTargets
              : [...state.mutedAnomalyTargets, resolvedTarget];
          return {
            mutedAnomalyTargets: nextMuted,
            lastAnomalyAlert:
              state.lastAnomalyAlert &&
              getAnomalyMuteTarget(state.lastAnomalyAlert) === resolvedTarget
                ? null
                : state.lastAnomalyAlert,
          };
        });
      },

      unmuteAnomalyTarget: async (target: string) => {
        const trimmed = target.trim();
        if (!trimmed) return;

        if (isTauriRuntime()) {
          try {
            const updated = await invoke<string[]>('unmute_anomaly_target', { target: trimmed });
            set({
              mutedAnomalyTargets: Array.isArray(updated) ? updated : [],
            });
            return;
          } catch {
            // Fall through to local unmute update if IPC fails.
          }
        }

        activeAnomalyEngine?.unmuteTarget(trimmed);
        set((state) => ({
          mutedAnomalyTargets: activeAnomalyEngine
            ? activeAnomalyEngine.getMutedTargets()
            : state.mutedAnomalyTargets.filter(
                (item) => item.toLowerCase() !== trimmed.toLowerCase(),
              ),
        }));
      },

      focusAnomalyAlert: (alert: AnomalyAlertDto) => {
        const hostId = alert.hostId || LOCAL_HOST_ID;
        get().acknowledgeAnomalyAlert(alert.id);

        const targetRef: SelectedNodeRef = alert.remoteIp
          ? { kind: 'remote', id: alert.remoteIp, hostId }
          : alert.pid !== null
            ? { kind: 'process', id: String(alert.pid), hostId }
            : { kind: 'core', id: hostId, hostId };

        get().focusGalaxy(hostId, { preserveSelection: true });
        get().selectNode(targetRef);
        set((state) => ({
          anomalyPanelOpen: false,
          lastAnomalyAlert:
            state.lastAnomalyAlert?.id === alert.id ? null : state.lastAnomalyAlert,
        }));
      },

      dismissLastAnomalyToast: () => {
        set({ lastAnomalyAlert: null });
      },

      setMonitoringPaused: async (paused: boolean) => {
        set({ monitoringPaused: paused });
        if (isTauriRuntime()) {
          try {
            const bg = await invoke<BackgroundSettingsDto>('set_monitoring_paused', { paused });
            if (bg) {
              set({
                monitoringPaused: Boolean(bg.monitoringPaused),
                unreadAnomalyCount: bg.unreadAlertCount,
              });
            }
          } catch {
            // Keep optimistic pause state.
          }
        }
      },

      syncBackgroundSettings: async (
        minimizeToTrayOnClose: boolean,
        anomalyNotificationsEnabled: boolean,
      ) => {
        const settingsStore = useSettingsStore.getState();
        if (settingsStore.minimizeToTrayOnClose !== minimizeToTrayOnClose) {
          settingsStore.setMinimizeToTrayOnClose(minimizeToTrayOnClose);
        }
        if (settingsStore.anomalyNotificationsEnabled !== anomalyNotificationsEnabled) {
          settingsStore.setAnomalyNotificationsEnabled(anomalyNotificationsEnabled);
        }
        if (isTauriRuntime()) {
          try {
            const bg = await invoke<BackgroundSettingsDto>('set_background_settings', {
              minimizeToTrayOnClose,
              anomalyNotificationsEnabled,
              monitoringPaused: null,
            });
            if (bg) {
              set({
                monitoringPaused: Boolean(bg.monitoringPaused),
                unreadAnomalyCount: bg.unreadAlertCount,
              });
            }
          } catch {
            // Keep persisted frontend settings even if backend sync fails.
          }
        }
      },
    };
  },
);

export function stopMockStreamForTests(): void {
  if (mockTimerId !== null) {
    clearInterval(mockTimerId);
    mockTimerId = null;
  }
  activeMockEngine = null;
  activeAnomalyEngine = null;
  streamStarted = false;
  hostSnapshots.clear();
  localReplaySnapshot = null;
  setTopologyHighlight(EMPTY_TOPOLOGY_HIGHLIGHT);
}
