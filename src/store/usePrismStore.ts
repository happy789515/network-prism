import { Channel, invoke } from '@tauri-apps/api/core';
import { create, type StoreApi, type UseBoundStore } from 'zustand';
import type {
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
  clearDestroyedProcesses,
  ingestTickBatch,
  isProcessDestroyed,
  markProcessDestroyed,
  sceneBuffer,
  triggerPlanetCollision,
  unmarkProcessDestroyed,
  type SelectedNodeRef,
} from './ringBuffer';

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
  startStream: () => Promise<void>;
  setMode: (mode: CaptureMode) => Promise<void>;
  setPreset: (preset: SimulationPreset) => Promise<void>;
  toggleProtocol: (proto: ProtocolKind) => void;
  setProcessSearch: (query: string) => void;
  selectNode: (node: SelectedNodeRef | null) => void;
  setPaused: (paused: boolean) => void;
  requestElevation: () => Promise<void>;
  killProcess: (pid: number, processName?: string) => Promise<void>;
  clearKillResult: () => void;
  restoreMockProcesses: () => Promise<void>;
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
    switch (preset) {
      case 'idle-orbit':
        return BASE_REMOTE_STARS.filter(
          (s) => s.ip === '1.1.1.1' || s.ip === '104.16.85.20' || s.ip === '52.96.165.130',
        );
      case 'warp-download':
        return BASE_REMOTE_STARS.filter(
          (s) => s.ip === '23.56.112.88' || s.ip === '23.56.114.19' || s.ip === '151.101.1.69',
        );
      case 'radar-sweep':
        return [
          ...BASE_REMOTE_STARS.slice(0, 6),
          BASE_REMOTE_STARS[BASE_REMOTE_STARS.length - 2],
          BASE_REMOTE_STARS[BASE_REMOTE_STARS.length - 1],
        ];
      case 'supernova-stress':
        return STRESS_STAR_POOL;
      case 'daily-browsing':
      default:
        return BASE_REMOTE_STARS.slice(0, 18);
    }
  }
}

let streamStarted = false;
let mockTimerId: ReturnType<typeof setInterval> | null = null;
let activeMockEngine: BrowserMockTrafficEngine | null = null;
let lastUiUpdateMs = 0;

function isCaptureStatusDto(value: unknown): value is CaptureStatusDto {
  return typeof value === 'object' && value !== null && 'mode' in value && 'health' in value;
}

export const usePrismStore: UseBoundStore<StoreApi<PrismStoreState>> = create<PrismStoreState>(
  (set, get) => {
    const handleTickBatch = (batch: PacketTickBatch) => {
      if (get().paused) {
        return;
      }

      ingestTickBatch(batch);

      const now = performance.now();
      if (now - lastUiUpdateMs >= UI_THROTTLE_MS) {
        lastUiUpdateMs = now;
        const nowMs = batch.summary.timestampMs > 0 ? batch.summary.timestampMs : Date.now();
        const visibleProcesses =
          sceneBuffer.destroyedPids.size > 0
            ? batch.processes.filter((p) => !isProcessDestroyed(p.pid, nowMs))
            : batch.processes;
        set({
          summary: batch.summary,
          processes: visibleProcesses,
          remoteStars: batch.remoteStars,
        });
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
        const firstBatch = mockEngine.generateTick(get().status.preset);
        ingestTickBatch(firstBatch);
        set({
          summary: firstBatch.summary,
          processes: firstBatch.processes,
          remoteStars: firstBatch.remoteStars,
        });

        mockTimerId = setInterval(() => {
          const batch = mockEngine.generateTick(get().status.preset);
          handleTickBatch(batch);
        }, MOCK_TICK_INTERVAL_MS);
      },

      setMode: async (mode: CaptureMode) => {
        clearDestroyedProcesses();
        activeMockEngine?.clearKilledPids();
        set({ killedMockCount: 0 });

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
        activeMockEngine?.clearKilledPids();
        set((state) => ({
          killedMockCount: 0,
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
        set({ paused });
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
