import { Channel, invoke } from '@tauri-apps/api/core';
import { create, type StoreApi, type UseBoundStore } from 'zustand';
import type {
  BlockedIpDto,
  BlockIpResultDto,
  CaptureMode,
  CaptureStatusDto,
  KillProcessResultDto,
  PacketDirection,
  PacketTickBatch,
  PhotonSpawnDto,
  ProcessNodeDto,
  ProtocolKind,
  RemoteStarDto,
  ResolvedHostPatchDto,
  SimulationPreset,
  TickSummaryDto,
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
  sceneBuffer,
  spawnBlackHole,
  triggerPlanetCollision,
  unmarkProcessDestroyed,
  type SelectedNodeRef,
} from './ringBuffer';
import { dvrBuffer, EMPTY_DVR_HUD_SNAPSHOT } from './dvrBuffer';

export interface ProtocolFilterState {
  HTTPS: boolean;
  TCP: boolean;
  UDP: boolean;
  DNS: boolean;
  ICMP: boolean;
}

export interface PrismStoreState {
  status: CaptureStatusDto;
  summary: TickSummaryDto;
  processes: ProcessNodeDto[];
  remoteStars: RemoteStarDto[];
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
  startStream: () => Promise<void>;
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
  killProcess: (pid: number, processName?: string) => Promise<void>;
  clearKillResult: () => void;
  restoreMockProcesses: () => Promise<void>;
  blockRemoteIp: (
    ip: string,
    meta?: {
      hostname?: string | null;
      subnetGroup?: string;
      primaryProtocol?: ProtocolKind;
    },
  ) => Promise<void>;
  unblockRemoteIp: (ip: string) => Promise<void>;
  clearAllBlockedIps: () => Promise<void>;
  clearBlockResult: () => void;
  toggleFavoriteProcess: (processName: string) => void;
  toggleFavoriteRemote: (ip: string) => void;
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

const UI_THROTTLE_MS = 200;
const MOCK_TICK_INTERVAL_MS = 25;
const FAVORITES_STORAGE_KEY = 'network-prism:favorites:v1';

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
  private seq = 0;
  private rngState = 0x13579bdf;
  private procTotals = new Map<number, { totalBytes: number; emaIn: number; emaOut: number }>();
  private starTotals = new Map<string, { totalBytes: number; packetCount: number; emaBytes: number }>();
  private announcedHosts = new Set<string>();
  private killedPids = new Set<number>();
  private blockedIps = new Map<string, ProtocolKind>();
  private radarCursor = 0;

  public killPid(pid: number): void {
    this.killedPids.add(pid);
  }

  public clearKilledPids(): void {
    this.killedPids.clear();
  }

  public getKilledCount(): number {
    return this.killedPids.size;
  }

  public blockIp(ip: string, protocol: ProtocolKind = 'TCP'): void {
    this.blockedIps.set(ip, protocol);
  }

  public unblockIp(ip: string): void {
    this.blockedIps.delete(ip);
  }

  public clearBlockedIps(): void {
    this.blockedIps.clear();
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

  public generateTick(preset: SimulationPreset): PacketTickBatch {
    this.seq += 1;
    const nowMs = Date.now();
    const tickScale = 1000 / MOCK_TICK_INTERVAL_MS; // 40 ticks/sec

    const activeProcs = this.selectActiveProcesses(preset);
    const activeStars = this.selectActiveStars(preset);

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
      if (preset === 'idle-orbit') {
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
        // Simulate 10,000+ pkt/sec (>250 raw packets/tick) merged via photon weight <= 250 entries/tick
        const flowSamples = 140;
        for (let i = 0; i < flowSamples; i += 1) {
          const proc = activeProcs[this.randInt(0, activeProcs.length - 1)];
          const star = activeStars[this.randInt(0, activeStars.length - 1)];
          const dir: PacketDirection = this.nextRand() < 0.58 ? 'inbound' : 'outbound';
          const weight = this.randInt(2, 4);
          const bytes = dir === 'inbound' ? this.randInt(640, 1480) : this.randInt(120, 760);
          emitPacket(proc, star, star.protocol, dir, bytes, weight);
        }
      }
    }

    // Emit occasional absorbed outbound packets toward blocked IPs so black holes visibly pull them in
    if (activeProcs.length > 0 && this.blockedIps.size > 0) {
      for (const [blockedIp, proto] of this.blockedIps) {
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
      const stat = tickProcStats.get(seed.pid) ?? { inB: 0, outB: 0 };
      const prev = this.procTotals.get(seed.pid) ?? { totalBytes: 0, emaIn: 0, emaOut: 0 };
      const instantIn = stat.inB * tickScale;
      const instantOut = stat.outB * tickScale;
      const emaIn = prev.emaIn * (1 - alpha) + instantIn * alpha;
      const emaOut = prev.emaOut * (1 - alpha) + instantOut * alpha;
      const totalBytes = prev.totalBytes + stat.inB + stat.outB;
      this.procTotals.set(seed.pid, { totalBytes, emaIn, emaOut });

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
      const stat = tickStarStats.get(seed.ip) ?? { bytes: 0, packets: 0, proto: seed.protocol };
      const prev = this.starTotals.get(seed.ip) ?? { totalBytes: 0, packetCount: 0, emaBytes: 0 };
      const instantRate = stat.bytes * tickScale;
      const emaBytes = prev.emaBytes * (1 - alpha) + instantRate * alpha;
      const totalBytes = prev.totalBytes + stat.bytes;
      const packetCount = prev.packetCount + stat.packets;
      this.starTotals.set(seed.ip, { totalBytes, packetCount, emaBytes });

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
      seq: this.seq,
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

  private selectActiveProcesses(preset: SimulationPreset): MockProcessSeed[] {
    let base: MockProcessSeed[];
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
        base = MOCK_PROCESSES;
        break;
      case 'daily-browsing':
      default:
        base = MOCK_PROCESSES.slice(0, 5);
        break;
    }
    if (this.killedPids.size === 0) {
      return base;
    }
    return base.filter((p) => !this.killedPids.has(p.pid));
  }

  private selectActiveStars(preset: SimulationPreset): MockStarSeed[] {
    let base: MockStarSeed[];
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
      case 'daily-browsing':
      default:
        base = BASE_REMOTE_STARS.slice(0, 18);
        break;
    }
    if (this.blockedIps.size === 0) {
      return base;
    }
    return base.filter((s) => !this.blockedIps.has(s.ip));
  }
}

let streamStarted = false;
let mockTimerId: ReturnType<typeof setInterval> | null = null;
let activeMockEngine: BrowserMockTrafficEngine | null = null;
let lastUiUpdateMs = 0;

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

function resetDvrAndSceneBuffers(): void {
  dvrBuffer.clear();
  clearSatelliteOrbitCache();
  clearLinkActivity();
  sceneBuffer.replayMode = false;
  sceneBuffer.replayPaused = false;
  sceneBuffer.playbackSpeed = 1;
  sceneBuffer.cosmosTimeSec = 0;
  sceneBuffer.liveCosmosTimeSec = 0;
  sceneBuffer.temporalPulseSec = -999;
  sceneBuffer.pendingPhotons = [];
  sceneBuffer.satellites.clear();
  sceneBuffer.remoteStars.clear();
  sceneBuffer.photonPoolResetSeq += 1;
}

export const usePrismStore: UseBoundStore<StoreApi<PrismStoreState>> = create<PrismStoreState>(
  (set, get) => {
    const initialFavorites = loadFavoritesFromStorage();

    const handleTickBatch = (batch: PacketTickBatch) => {
      dvrBuffer.recordLiveBatch(batch, sceneBuffer.liveCosmosTimeSec);
      const latestRecorded = dvrBuffer.getLatestFrame();
      const batchTs = latestRecorded
        ? latestRecorded.frame.timestampMs
        : batch.summary.timestampMs > 0
          ? batch.summary.timestampMs
          : Date.now();
      const normalizedSummary = latestRecorded ? latestRecorded.frame.summary : batch.summary;

      const state = get();
      const now = performance.now();

      if (state.dvrMode === 'live' && !state.paused) {
        ingestTickBatch(batch);
        dvrBuffer.setDvrPlayheadMs(batchTs);

        if (now - lastUiUpdateMs >= UI_THROTTLE_MS) {
          lastUiUpdateMs = now;
          const visibleProcesses =
            sceneBuffer.destroyedPids.size > 0
              ? batch.processes.filter((p) => !isProcessDestroyed(p.pid, batchTs))
              : batch.processes;

          const currentBlocked = state.blockedIps;
          const blockedKeys = Object.keys(currentBlocked);
          const visibleRemoteStars =
            blockedKeys.length > 0
              ? batch.remoteStars.filter((s) => !(s.ip in currentBlocked))
              : batch.remoteStars;

          let nextBlockedIps: Record<string, BlockedIpDto> | null = null;
          if (blockedKeys.length > 0) {
            for (const ip of blockedKeys) {
              const dto = currentBlocked[ip];
              const bh = sceneBuffer.blackHoles.get(ip);
              if (!bh) continue;
              const resolvedHost = bh.hostname ?? sceneBuffer.hostnames.get(ip) ?? dto.hostname;
              if (bh.absorbedPackets !== dto.absorbedPackets || resolvedHost !== dto.hostname) {
                if (!nextBlockedIps) {
                  nextBlockedIps = { ...currentBlocked };
                }
                nextBlockedIps[ip] = {
                  ...dto,
                  hostname: resolvedHost,
                  absorbedPackets: bh.absorbedPackets,
                };
              }
            }
          }

          const dvrSnapshot = dvrBuffer.buildHudSnapshot(batchTs);
          const prunedBookmarks = pruneBookmarksBefore(state.dvrBookmarks, dvrSnapshot.oldestMs);

          set({
            summary: normalizedSummary,
            processes: visibleProcesses,
            remoteStars: visibleRemoteStars,
            dvrSnapshot,
            ...(nextBlockedIps ? { blockedIps: nextBlockedIps } : {}),
            ...(prunedBookmarks ? { dvrBookmarks: prunedBookmarks } : {}),
          });
        }
        return;
      }

      if (now - lastUiUpdateMs >= UI_THROTTLE_MS) {
        lastUiUpdateMs = now;
        const dvrSnapshot = dvrBuffer.buildHudSnapshot(dvrBuffer.getDvrPlayheadMs());
        const prunedBookmarks = pruneBookmarksBefore(state.dvrBookmarks, dvrSnapshot.oldestMs);
        set(
          prunedBookmarks
            ? { dvrSnapshot, dvrBookmarks: prunedBookmarks }
            : { dvrSnapshot },
        );
      }
    };

    return {
      status: INITIAL_STATUS,
      summary: INITIAL_SUMMARY,
      processes: [],
      remoteStars: [],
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

      startStream: async () => {
        if (streamStarted) {
          return;
        }
        streamStarted = true;

        if (isTauriRuntime()) {
          try {
            const initialStatus = await invoke<CaptureStatusDto>('get_capture_status');
            if (isCaptureStatusDto(initialStatus)) {
              set({ status: initialStatus });
            }
          } catch {
            // Keep default status if backend is still initializing.
          }

          try {
            const initialBlocked = await invoke<BlockedIpDto[]>('get_blocked_ips');
            if (Array.isArray(initialBlocked) && initialBlocked.length > 0) {
              const blockedMap: Record<string, BlockedIpDto> = {};
              for (const entry of initialBlocked) {
                blockedMap[entry.ip] = entry;
                const bh = spawnBlackHole(entry.ip, {
                  hostname: entry.hostname,
                  subnetGroup: entry.subnetGroup,
                  primaryProtocol: entry.primaryProtocol,
                  blockedAtMs: entry.blockedAtMs,
                  simulated: entry.simulated,
                });
                bh.absorbedPackets = entry.absorbedPackets;
              }
              set({ blockedIps: blockedMap });
            }
          } catch {
            // Backend may not have blocked entries yet.
          }

          try {
            const channel = new Channel<PacketTickBatch>();
            channel.onmessage = (batch) => {
              handleTickBatch(batch);
            };
            await invoke('subscribe_network_stream', { onTick: channel });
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
        lastUiUpdateMs = -UI_THROTTLE_MS;
        const firstBatch = mockEngine.generateTick(get().status.preset);
        handleTickBatch(firstBatch);

        mockTimerId = setInterval(() => {
          const batch = mockEngine.generateTick(get().status.preset);
          handleTickBatch(batch);
        }, MOCK_TICK_INTERVAL_MS);
      },

      setMode: async (mode: CaptureMode) => {
        clearDestroyedProcesses();
        clearAllBlackHoles(true);
        activeMockEngine?.clearKilledPids();
        activeMockEngine?.clearBlockedIps();
        resetDvrAndSceneBuffers();
        set({
          killedMockCount: 0,
          blockedIps: {},
          blockingIps: {},
          dvrMode: 'live',
          paused: false,
          dvrSpeed: 1,
          dvrBookmarks: [],
          dvrSnapshot: EMPTY_DVR_HUD_SNAPSHOT,
        });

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
        clearDestroyedProcesses();
        clearAllBlackHoles(true);
        activeMockEngine?.clearKilledPids();
        activeMockEngine?.clearBlockedIps();
        resetDvrAndSceneBuffers();
        set((state) => ({
          killedMockCount: 0,
          blockedIps: {},
          blockingIps: {},
          dvrMode: 'live',
          paused: false,
          dvrSpeed: 1,
          dvrBookmarks: [],
          dvrSnapshot: EMPTY_DVR_HUD_SNAPSHOT,
          status: {
            ...state.status,
            preset,
          },
        }));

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
        set({ selectedNode: node });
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

        dvrBuffer.setDvrPlayheadMs(hit.frame.timestampMs);
        dvrBuffer.setLastDeliveredKeyframeId(hit.keyframe.id);
        const dvrSnapshot = dvrBuffer.buildHudSnapshot(hit.frame.timestampMs);
        const prunedBookmarks = pruneBookmarksBefore(get().dvrBookmarks, dvrSnapshot.oldestMs);

        set({
          dvrMode: 'replay',
          paused: nextPaused,
          summary: hit.frame.summary,
          processes: hit.keyframe.processes,
          remoteStars: hit.keyframe.remoteStars,
          dvrSnapshot,
          ...(prunedBookmarks ? { dvrBookmarks: prunedBookmarks } : {}),
        });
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

        sceneBuffer.liveCosmosTimeSec = latest.frame.simTimeSec;
        dvrBuffer.setDvrPlayheadMs(latest.frame.timestampMs);
        dvrBuffer.setLastDeliveredKeyframeId(latest.keyframe.id);

        const dvrSnapshot = dvrBuffer.buildHudSnapshot(latest.frame.timestampMs);
        const currentBlocked = get().blockedIps;
        const blockedKeys = Object.keys(currentBlocked);
        const visibleProcesses =
          sceneBuffer.destroyedPids.size > 0
            ? latest.keyframe.processes.filter((p) => !isProcessDestroyed(p.pid, latest.frame.timestampMs))
            : latest.keyframe.processes;
        const visibleRemoteStars =
          blockedKeys.length > 0
            ? latest.keyframe.remoteStars.filter((s) => !(s.ip in currentBlocked))
            : latest.keyframe.remoteStars;
        const prunedBookmarks = pruneBookmarksBefore(get().dvrBookmarks, dvrSnapshot.oldestMs);

        set({
          dvrMode: 'live',
          paused: false,
          dvrSpeed: 1,
          summary: latest.frame.summary,
          processes: visibleProcesses,
          remoteStars: visibleRemoteStars,
          dvrSnapshot,
          ...(prunedBookmarks ? { dvrBookmarks: prunedBookmarks } : {}),
        });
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
        const dvrSnapshot = dvrBuffer.buildHudSnapshot(playheadMs);
        const prunedBookmarks = pruneBookmarksBefore(get().dvrBookmarks, dvrSnapshot.oldestMs);
        set({
          summary,
          processes,
          remoteStars,
          dvrSnapshot,
          ...(prunedBookmarks ? { dvrBookmarks: prunedBookmarks } : {}),
        });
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

      killProcess: async (pid: number, processName?: string) => {
        if (get().dvrMode === 'replay') {
          return;
        }
        if (get().killingPids[pid]) {
          return;
        }

        const resolvedName =
          processName ??
          get().processes.find((p) => p.pid === pid)?.name ??
          sceneBuffer.satellites.get(pid)?.name ??
          `PID ${pid}`;

        set((state) => ({
          selectedNode: { kind: 'process', id: String(pid) },
          killingPids: { ...state.killingPids, [pid]: 'incoming' },
          lastKillResult: null,
        }));

        triggerPlanetCollision(pid, resolvedName, () => {
          set((state) => ({
            killingPids: { ...state.killingPids, [pid]: 'impacting' },
          }));

          markProcessDestroyed(pid);

          void (async () => {
            let result: KillProcessResultDto;

            if (isTauriRuntime()) {
              try {
                result = await invoke<KillProcessResultDto>('kill_process', { pid });
              } catch (err) {
                result = {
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
                pid,
                processName: resolvedName,
                success: false,
                simulated: true,
                message: '시스템 핵심 프로세스 또는 Network Prism 자체는 종료할 수 없습니다.',
              };
            } else {
              activeMockEngine?.killPid(pid);
              result = {
                pid,
                processName: resolvedName,
                success: true,
                simulated: true,
                message: '시뮬레이션 프로세스가 행성 충돌로 소멸되었습니다.',
              };
            }

            if (result.success) {
              sceneBuffer.satellites.delete(pid);
              set((state) => {
                const nextKilling = { ...state.killingPids };
                delete nextKilling[pid];
                const filteredProcesses = state.processes.filter((p) => p.pid !== pid);
                return {
                  killingPids: nextKilling,
                  processes: filteredProcesses,
                  summary: {
                    ...state.summary,
                    activeProcesses: filteredProcesses.length,
                  },
                  lastKillResult: result,
                  killedMockCount: result.simulated
                    ? activeMockEngine
                      ? activeMockEngine.getKilledCount()
                      : state.killedMockCount + 1
                    : state.killedMockCount,
                };
              });

              setTimeout(() => {
                const currentSel = get().selectedNode;
                if (currentSel?.kind === 'process' && Number(currentSel.id) === pid) {
                  set({ selectedNode: null });
                }
              }, 1600);
            } else {
              unmarkProcessDestroyed(pid);
              set((state) => {
                const nextKilling = { ...state.killingPids };
                delete nextKilling[pid];
                return {
                  killingPids: nextKilling,
                  lastKillResult: result,
                };
              });
            }
          })();
        });
      },

      clearKillResult: () => {
        set({ lastKillResult: null });
      },

      restoreMockProcesses: async () => {
        clearDestroyedProcesses();
        activeMockEngine?.clearKilledPids();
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
        meta?: {
          hostname?: string | null;
          subnetGroup?: string;
          primaryProtocol?: ProtocolKind;
        },
      ) => {
        if (get().dvrMode === 'replay') {
          return;
        }
        const trimmedIp = ip.trim();
        if (!trimmedIp) return;
        const current = get();
        if (current.blockedIps[trimmedIp] || current.blockingIps[trimmedIp]) {
          return;
        }

        const existingStar =
          current.remoteStars.find((s) => s.ip === trimmedIp) ??
          sceneBuffer.remoteStars.get(trimmedIp);
        const hostname =
          meta?.hostname ??
          existingStar?.hostname ??
          sceneBuffer.hostnames.get(trimmedIp) ??
          null;
        const subnetGroup =
          meta?.subnetGroup ??
          existingStar?.subnetGroup ??
          deriveSubnetFromIp(trimmedIp);
        const primaryProtocol: ProtocolKind =
          meta?.primaryProtocol ??
          existingStar?.primaryProtocol ??
          'TCP';

        set((state) => ({
          blockingIps: { ...state.blockingIps, [trimmedIp]: 'collapsing' },
          lastBlockResult: null,
        }));

        let result: BlockIpResultDto;
        if (isTauriRuntime()) {
          try {
            result = await invoke<BlockIpResultDto>('block_remote_ip', {
              ip: trimmedIp,
              hostname,
              primaryProtocol,
            });
          } catch (err) {
            result = {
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
            get().status.boundInterfaceIp,
          );
          if (protectedReason) {
            result = {
              ip: trimmedIp,
              hostname,
              success: false,
              simulated: true,
              blocked: false,
              message: protectedReason,
            };
          } else {
            activeMockEngine?.blockIp(trimmedIp, primaryProtocol);
            result = {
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

        if (result.success && result.blocked) {
          const blockedAtMs = Date.now();
          const bh = spawnBlackHole(trimmedIp, {
            hostname: result.hostname ?? hostname,
            subnetGroup,
            primaryProtocol,
            blockedAtMs,
            simulated: result.simulated,
          });
          const blockedDto: BlockedIpDto = {
            ip: trimmedIp,
            hostname: bh.hostname,
            subnetGroup: bh.subnetGroup,
            primaryProtocol: bh.primaryProtocol,
            blockedAtMs,
            simulated: result.simulated,
            absorbedPackets: bh.absorbedPackets,
          };

          set((state) => {
            const nextBlocking = { ...state.blockingIps };
            delete nextBlocking[trimmedIp];
            const filteredStars = state.remoteStars.filter((s) => s.ip !== trimmedIp);
            return {
              blockingIps: nextBlocking,
              blockedIps: {
                ...state.blockedIps,
                [trimmedIp]: blockedDto,
              },
              remoteStars: filteredStars,
              summary: {
                ...state.summary,
                activeRemoteStars: filteredStars.length,
              },
              selectedNode: { kind: 'remote', id: trimmedIp },
              lastBlockResult: result,
            };
          });
        } else {
          set((state) => {
            const nextBlocking = { ...state.blockingIps };
            delete nextBlocking[trimmedIp];
            return {
              blockingIps: nextBlocking,
              lastBlockResult: result,
            };
          });
        }
      },

      unblockRemoteIp: async (ip: string) => {
        if (get().dvrMode === 'replay') {
          return;
        }
        const trimmedIp = ip.trim();
        if (!trimmedIp) return;
        const current = get();
        if (current.blockingIps[trimmedIp]) {
          return;
        }
        const existingDto = current.blockedIps[trimmedIp];
        const fallbackHostname =
          existingDto?.hostname ?? sceneBuffer.hostnames.get(trimmedIp) ?? null;

        set((state) => ({
          blockingIps: { ...state.blockingIps, [trimmedIp]: 'dissolving' },
          lastBlockResult: null,
        }));

        let result: BlockIpResultDto;
        if (isTauriRuntime()) {
          try {
            result = await invoke<BlockIpResultDto>('unblock_remote_ip', {
              ip: trimmedIp,
            });
          } catch (err) {
            result = {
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
          activeMockEngine?.unblockIp(trimmedIp);
          result = {
            ip: trimmedIp,
            hostname: fallbackHostname,
            success: true,
            simulated: true,
            blocked: false,
            message: '블랙홀이 소멸되고 원격 IP 차단이 해제되었습니다.',
          };
        }

        if (result.success) {
          dissolveBlackHole(trimmedIp);
          set((state) => {
            const nextBlocking = { ...state.blockingIps };
            delete nextBlocking[trimmedIp];
            const nextBlocked = { ...state.blockedIps };
            delete nextBlocked[trimmedIp];
            return {
              blockingIps: nextBlocking,
              blockedIps: nextBlocked,
              lastBlockResult: result,
            };
          });
        } else {
          set((state) => {
            const nextBlocking = { ...state.blockingIps };
            delete nextBlocking[trimmedIp];
            return {
              blockingIps: nextBlocking,
              lastBlockResult: result,
            };
          });
        }
      },

      clearAllBlockedIps: async () => {
        const current = get();
        const count = Object.keys(current.blockedIps).length;
        if (count === 0) {
          clearAllBlackHoles(false);
          return;
        }

        const isSim = current.status.mode === 'simulation' || !isTauriRuntime();
        let failedMessage: string | null = null;
        let succeededIps: string[] | null = null;

        if (isTauriRuntime()) {
          try {
            const results = await invoke<BlockIpResultDto[]>('clear_all_blocked_ips');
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
          activeMockEngine?.clearBlockedIps();
        }

        if (failedMessage) {
          if (succeededIps && succeededIps.length > 0) {
            for (const ip of succeededIps) {
              dissolveBlackHole(ip);
            }
          }
          set((state) => {
            const nextBlocked = { ...state.blockedIps };
            if (succeededIps) {
              for (const ip of succeededIps) {
                delete nextBlocked[ip];
              }
            }
            return {
              blockedIps: nextBlocked,
              lastBlockResult: {
                ip: 'ALL',
                hostname: null,
                success: false,
                simulated: isSim,
                blocked: Object.keys(nextBlocked).length > 0,
                message: failedMessage,
              },
            };
          });
          return;
        }

        clearAllBlackHoles(false);
        set({
          blockedIps: {},
          blockingIps: {},
          lastBlockResult: {
            ip: 'ALL',
            hostname: null,
            success: true,
            simulated: isSim,
            blocked: false,
            message: `${count}개의 블랙홀 차단이 모두 해제되었습니다.`,
          },
        });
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
    };
  },
);

export function stopMockStreamForTests(): void {
  if (mockTimerId !== null) {
    clearInterval(mockTimerId);
    mockTimerId = null;
  }
  activeMockEngine = null;
  streamStarted = false;
}
