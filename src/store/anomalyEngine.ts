import {
  LOCAL_HOST_ID,
  type AnomalyAlertDto,
  type AnomalyKind,
  type AnomalySeverity,
  type PacketTickBatch,
  type ProcessNodeDto,
  type ProtocolKind,
  type RemoteStarDto,
} from '../types/network';

const DEFAULT_COOLDOWN_MS = 30_000;
const DEFAULT_MAX_HISTORY = 100;
const SCAN_WINDOW_MS = 4_500;
const HOST_WARMUP_TICKS = 16;

interface HostBaselineState {
  tickCount: number;
  emaBps: number;
  emaPps: number;
  knownRemoteIps: Set<string>;
  procTargets: Map<number, Map<string, number>>;
  remoteProbePids: Map<string, Map<number, number>>;
}

export interface BrowserAnomalyEngineOptions {
  cooldownMs?: number;
  maxHistory?: number;
}

function formatCompactRate(bytesPerSec: number): string {
  if (bytesPerSec >= 1_048_576) return `${(bytesPerSec / 1_048_576).toFixed(2)} MB/s`;
  if (bytesPerSec >= 1024) return `${(bytesPerSec / 1024).toFixed(1)} KB/s`;
  return `${Math.round(bytesPerSec)} B/s`;
}

/** Derives a canonical mute/whitelist identifier from an alert. */
export function getAnomalyMuteTarget(alert: AnomalyAlertDto): string {
  if (alert.remoteIp) return alert.remoteIp;
  if (alert.processName) return alert.processName;
  return alert.hostId;
}

/**
 * Header-Only browser-side anomaly detector mirroring backend rules for preview mode
 * (`traffic-spike`, `port-scan-burst`, `new-host-outbound`) with 30s cooldown,
 * mute/whitelist Set, and bounded 100-item alert history.
 */
export class BrowserAnomalyEngine {
  private readonly cooldownMs: number;
  private readonly maxHistory: number;
  private alerts: AnomalyAlertDto[] = [];
  private mutedTargets = new Set<string>();
  private cooldownUntil = new Map<string, number>();
  private hostStates = new Map<string, HostBaselineState>();
  private nextSeq = 1;

  constructor(options?: BrowserAnomalyEngineOptions) {
    this.cooldownMs = options?.cooldownMs ?? DEFAULT_COOLDOWN_MS;
    this.maxHistory = options?.maxHistory ?? DEFAULT_MAX_HISTORY;
  }

  public getAlerts(): AnomalyAlertDto[] {
    return this.alerts;
  }

  public getUnreadCount(): number {
    let unread = 0;
    for (let i = 0; i < this.alerts.length; i += 1) {
      if (!this.alerts[i].acknowledged) {
        unread += 1;
      }
    }
    return unread;
  }

  public acknowledgeAlert(id: string): void {
    let changed = false;
    const next = this.alerts.map((alert) => {
      if (alert.id === id && !alert.acknowledged) {
        changed = true;
        return { ...alert, acknowledged: true };
      }
      return alert;
    });
    if (changed) {
      this.alerts = next;
    }
  }

  public acknowledgeAll(): void {
    let changed = false;
    const next = this.alerts.map((alert) => {
      if (!alert.acknowledged) {
        changed = true;
        return { ...alert, acknowledged: true };
      }
      return alert;
    });
    if (changed) {
      this.alerts = next;
    }
  }

  public clearAlerts(): void {
    this.alerts = [];
  }

  public muteTarget(target: string): void {
    const normalized = target.trim();
    if (!normalized) return;
    this.mutedTargets.add(normalized);
    this.mutedTargets.add(normalized.toLowerCase());
  }

  public unmuteTarget(target: string): void {
    const normalized = target.trim();
    if (!normalized) return;
    this.mutedTargets.delete(normalized);
    this.mutedTargets.delete(normalized.toLowerCase());
  }

  public setMutedTargets(targets: Iterable<string>): void {
    this.mutedTargets.clear();
    for (const target of targets) {
      this.muteTarget(target);
    }
  }

  public getMutedTargets(): string[] {
    const seen = new Set<string>();
    const result: string[] = [];
    for (const entry of this.mutedTargets) {
      const lower = entry.toLowerCase();
      if (seen.has(lower)) continue;
      seen.add(lower);
      result.push(entry);
    }
    return result;
  }

  public isTargetMuted(target: string | null | undefined): boolean {
    if (!target) return false;
    const trimmed = target.trim();
    return this.mutedTargets.has(trimmed) || this.mutedTargets.has(trimmed.toLowerCase());
  }

  public reset(hostId?: string): void {
    if (!hostId) {
      this.hostStates.clear();
      this.cooldownUntil.clear();
      return;
    }
    this.hostStates.delete(hostId);
    const prefix = `${hostId}|`;
    for (const key of this.cooldownUntil.keys()) {
      if (key.startsWith(prefix)) {
        this.cooldownUntil.delete(key);
      }
    }
  }

  /**
   * Evaluates one `PacketTickBatch` using header-only metadata (`summary`, `processes`,
   * `remoteStars`, `photons`) and returns newly emitted alerts.
   */
  public ingestBatch(
    batch: PacketTickBatch,
    hostLabel?: string,
    nowMsOverride?: number,
  ): AnomalyAlertDto[] {
    const hostId = batch.hostId ?? LOCAL_HOST_ID;
    const resolvedLabel = hostLabel ?? (hostId === LOCAL_HOST_ID ? 'My PC' : hostId);
    const nowMs =
      nowMsOverride ?? (batch.summary.timestampMs > 0 ? batch.summary.timestampMs : Date.now());

    const state = this.getOrCreateHostState(hostId);
    state.tickCount += 1;

    const starByIp = new Map<string, RemoteStarDto>();
    for (let i = 0; i < batch.remoteStars.length; i += 1) {
      const star = batch.remoteStars[i];
      starByIp.set(star.ip, star);
    }

    if (state.tickCount <= HOST_WARMUP_TICKS) {
      for (const ip of starByIp.keys()) {
        state.knownRemoteIps.add(ip);
      }
      for (let i = 0; i < batch.photons.length; i += 1) {
        state.knownRemoteIps.add(batch.photons[i].remoteIp);
      }
    }

    const emitted: AnomalyAlertDto[] = [];
    const totalBps = batch.summary.bytesInPerSec + batch.summary.bytesOutPerSec;
    const totalPps = batch.summary.packetsPerSec;

    // 1. Traffic Spike Detection
    const spikeAlert = this.detectTrafficSpike(
      hostId,
      resolvedLabel,
      nowMs,
      totalBps,
      totalPps,
      state,
      batch.processes,
      batch.remoteStars,
    );
    if (spikeAlert) {
      emitted.push(spikeAlert);
    }

    // Update EMA baseline smoothly (dampen updates during active spikes so baseline stays meaningful)
    const isSpiking = state.tickCount > HOST_WARMUP_TICKS && state.emaBps > 0 && totalBps > state.emaBps * 3.0;
    const alpha = state.tickCount <= HOST_WARMUP_TICKS ? 0.2 : isSpiking ? 0.02 : 0.08;
    state.emaBps = state.emaBps === 0 ? totalBps : state.emaBps * (1 - alpha) + totalBps * alpha;
    state.emaPps = state.emaPps === 0 ? totalPps : state.emaPps * (1 - alpha) + totalPps * alpha;

    // 2. Port Scan / Rapid Multi-Peer Probe Detection
    const scanAlerts = this.detectPortScanBurst(
      hostId,
      resolvedLabel,
      nowMs,
      batch,
      starByIp,
      state,
    );
    for (let i = 0; i < scanAlerts.length; i += 1) {
      emitted.push(scanAlerts[i]);
    }

    // 3. New External Host Outbound Detection
    if (state.tickCount > HOST_WARMUP_TICKS) {
      const outboundAlerts = this.detectNewHostOutbound(
        hostId,
        resolvedLabel,
        nowMs,
        batch,
        starByIp,
        state,
      );
      for (let i = 0; i < outboundAlerts.length; i += 1) {
        emitted.push(outboundAlerts[i]);
      }
    }

    if (emitted.length > 0) {
      this.alerts = [...emitted, ...this.alerts].slice(0, this.maxHistory);
    }

    return emitted;
  }

  private getOrCreateHostState(hostId: string): HostBaselineState {
    let state = this.hostStates.get(hostId);
    if (!state) {
      state = {
        tickCount: 0,
        emaBps: 0,
        emaPps: 0,
        knownRemoteIps: new Set(),
        procTargets: new Map(),
        remoteProbePids: new Map(),
      };
      this.hostStates.set(hostId, state);
    }
    return state;
  }

  private isSuppressed(
    hostId: string,
    kind: AnomalyKind,
    remoteIp: string | null,
    processName: string | null,
    pid: number | null,
    nowMs: number,
  ): boolean {
    if (
      this.isTargetMuted(remoteIp) ||
      this.isTargetMuted(processName) ||
      this.isTargetMuted(hostId) ||
      (remoteIp && this.isTargetMuted(`${kind}:${remoteIp}`)) ||
      (processName && this.isTargetMuted(`${kind}:${processName}`))
    ) {
      return true;
    }

    const cooldownKey = `${hostId}|${kind}|${remoteIp ?? ''}|${pid ?? ''}`;
    const until = this.cooldownUntil.get(cooldownKey);
    if (until !== undefined && nowMs < until) {
      return true;
    }

    // Prune stale cooldown entries occasionally
    if (this.cooldownUntil.size > 256) {
      for (const [k, exp] of this.cooldownUntil) {
        if (exp <= nowMs) {
          this.cooldownUntil.delete(k);
        }
      }
    }

    this.cooldownUntil.set(cooldownKey, nowMs + this.cooldownMs);
    return false;
  }

  private createAlert(params: {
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
    timestampMs: number;
  }): AnomalyAlertDto | null {
    if (
      this.isSuppressed(
        params.hostId,
        params.kind,
        params.remoteIp,
        params.processName,
        params.pid,
        params.timestampMs,
      )
    ) {
      return null;
    }

    const seq = this.nextSeq;
    this.nextSeq += 1;

    return {
      id: `anom-${params.timestampMs}-${seq}`,
      timestampMs: params.timestampMs,
      hostId: params.hostId,
      hostLabel: params.hostLabel,
      kind: params.kind,
      severity: params.severity,
      title: params.title,
      reason: params.reason,
      remoteIp: params.remoteIp,
      hostname: params.hostname,
      pid: params.pid,
      processName: params.processName,
      metricValue: params.metricValue,
      acknowledged: false,
    };
  }

  private detectTrafficSpike(
    hostId: string,
    hostLabel: string,
    nowMs: number,
    totalBps: number,
    totalPps: number,
    state: HostBaselineState,
    processes: ProcessNodeDto[],
    remoteStars: RemoteStarDto[],
  ): AnomalyAlertDto | null {
    if (state.tickCount <= HOST_WARMUP_TICKS) return null;

    const bpsThreshold = Math.max(state.emaBps * 3.2, 2_500_000);
    const ppsThreshold = Math.max(state.emaPps * 3.5, 900);
    if (totalBps < bpsThreshold && totalPps < ppsThreshold) {
      return null;
    }

    let topProc: ProcessNodeDto | null = null;
    let topProcBps = -1;
    for (let i = 0; i < processes.length; i += 1) {
      const p = processes[i];
      const rate = p.bytesInPerSec + p.bytesOutPerSec;
      if (rate > topProcBps) {
        topProcBps = rate;
        topProc = p;
      }
    }

    let topStar: RemoteStarDto | null = null;
    let topStarBps = -1;
    for (let i = 0; i < remoteStars.length; i += 1) {
      const s = remoteStars[i];
      if (s.bytesPerSec > topStarBps) {
        topStarBps = s.bytesPerSec;
        topStar = s;
      }
    }

    const ratio = state.emaBps > 0 ? totalBps / state.emaBps : 4.0;
    const severity: AnomalySeverity =
      totalBps >= 8_000_000 || ratio >= 5.5 || totalPps >= 2_500 ? 'critical' : 'warning';

    const procLabel = topProc ? `${topProc.name} (PID ${topProc.pid})` : hostLabel;
    return this.createAlert({
      hostId,
      hostLabel,
      kind: 'traffic-spike',
      severity,
      title: `${topProc ? topProc.name : hostLabel} 트래픽 급증`,
      reason: `현재 대역폭 ${formatCompactRate(totalBps)} (${Math.round(totalPps)} PPS)가 이동 평균(${formatCompactRate(state.emaBps)}) 대비 ${ratio.toFixed(1)}x 급증했습니다. 주도 프로세스: ${procLabel}.`,
      remoteIp: topStar?.ip ?? null,
      hostname: topStar?.hostname ?? null,
      pid: topProc?.pid ?? null,
      processName: topProc?.name ?? null,
      metricValue: Math.round(totalBps),
      timestampMs: nowMs,
    });
  }

  private detectPortScanBurst(
    hostId: string,
    hostLabel: string,
    nowMs: number,
    batch: PacketTickBatch,
    starByIp: Map<string, RemoteStarDto>,
    state: HostBaselineState,
  ): AnomalyAlertDto[] {
    const cutoff = nowMs - SCAN_WINDOW_MS;
    const results: AnomalyAlertDto[] = [];

    for (let i = 0; i < batch.photons.length; i += 1) {
      const photon = batch.photons[i];
      const isProbePacket =
        photon.protocol === 'ICMP' ||
        (photon.bytes <= 128 && (photon.protocol === 'TCP' || photon.protocol === 'UDP'));
      if (!isProbePacket) continue;

      let targetMap = state.procTargets.get(photon.pid);
      if (!targetMap) {
        targetMap = new Map();
        state.procTargets.set(photon.pid, targetMap);
      }
      targetMap.set(photon.remoteIp, nowMs);

      let pidMap = state.remoteProbePids.get(photon.remoteIp);
      if (!pidMap) {
        pidMap = new Map();
        state.remoteProbePids.set(photon.remoteIp, pidMap);
      }
      pidMap.set(photon.pid, nowMs);
    }

    // Check per-process outbound/probe fan-out
    for (const [pid, targetMap] of state.procTargets) {
      for (const [ip, seenAt] of targetMap) {
        if (seenAt < cutoff) targetMap.delete(ip);
      }
      if (targetMap.size === 0) {
        state.procTargets.delete(pid);
        continue;
      }
      if (targetMap.size >= 8) {
        const proc = batch.processes.find((p) => p.pid === pid);
        const lastIp = Array.from(targetMap.keys())[targetMap.size - 1] ?? null;
        const lastStar = lastIp ? starByIp.get(lastIp) : undefined;
        const severity: AnomalySeverity = targetMap.size >= 14 ? 'critical' : 'warning';
        const alert = this.createAlert({
          hostId,
          hostLabel,
          kind: 'port-scan-burst',
          severity,
          title: `${proc?.name ?? `PID ${pid}`} 다중 대상 탐색 버스트`,
          reason: `최근 ${(SCAN_WINDOW_MS / 1000).toFixed(1)}초 동안 ${targetMap.size}개 원격 엔드포인트에 소형/제어 프로브 패킷을 연속 전송했습니다.`,
          remoteIp: lastIp,
          hostname: lastStar?.hostname ?? null,
          pid,
          processName: proc?.name ?? null,
          metricValue: targetMap.size,
          timestampMs: nowMs,
        });
        if (alert) results.push(alert);
      }
    }

    // Check per-remote inbound sweep across multiple local processes (e.g., radar-sweep)
    for (const [remoteIp, pidMap] of state.remoteProbePids) {
      for (const [pid, seenAt] of pidMap) {
        if (seenAt < cutoff) pidMap.delete(pid);
      }
      if (pidMap.size === 0) {
        state.remoteProbePids.delete(remoteIp);
        continue;
      }
      if (pidMap.size >= 4) {
        const star = starByIp.get(remoteIp);
        const firstPid = Array.from(pidMap.keys())[0] ?? null;
        const firstProc = firstPid !== null ? batch.processes.find((p) => p.pid === firstPid) : undefined;
        const severity: AnomalySeverity =
          pidMap.size >= 6 || star?.primaryProtocol === 'ICMP' ? 'critical' : 'warning';
        const alert = this.createAlert({
          hostId,
          hostLabel,
          kind: 'port-scan-burst',
          severity,
          title: `포트/노드 스캔 탐지 (${star?.hostname ?? remoteIp})`,
          reason: `원격지 ${remoteIp}가 단시간 내 로컬 ${pidMap.size}개 프로세스 궤도에 다중 프로브(${star?.primaryProtocol ?? 'TCP/ICMP'})를 시도했습니다.`,
          remoteIp,
          hostname: star?.hostname ?? null,
          pid: firstPid,
          processName: firstProc?.name ?? null,
          metricValue: pidMap.size,
          timestampMs: nowMs,
        });
        if (alert) results.push(alert);
      }
    }

    return results;
  }

  private detectNewHostOutbound(
    hostId: string,
    hostLabel: string,
    nowMs: number,
    batch: PacketTickBatch,
    starByIp: Map<string, RemoteStarDto>,
    state: HostBaselineState,
  ): AnomalyAlertDto[] {
    const alerts: AnomalyAlertDto[] = [];

    for (let i = 0; i < batch.photons.length; i += 1) {
      const photon = batch.photons[i];
      if (photon.direction !== 'outbound') continue;
      if (state.knownRemoteIps.has(photon.remoteIp)) continue;

      state.knownRemoteIps.add(photon.remoteIp);
      const star = starByIp.get(photon.remoteIp);
      const proto: ProtocolKind = photon.protocol;
      const estimatedBytes = photon.bytes * Math.max(1, photon.weight);
      const severity: AnomalySeverity =
        proto === 'ICMP' || estimatedBytes >= 64_000 ? 'critical' : 'warning';

      const alert = this.createAlert({
        hostId,
        hostLabel,
        kind: 'new-host-outbound',
        severity,
        title: `신규 외부 호스트 아웃바운드 (${star?.hostname ?? photon.remoteIp})`,
        reason: `${photon.processName} (PID ${photon.pid})가 미관측 원격지 ${photon.remoteIp}로 ${proto} 아웃바운드 연결을 개시했습니다.`,
        remoteIp: photon.remoteIp,
        hostname: star?.hostname ?? null,
        pid: photon.pid,
        processName: photon.processName,
        metricValue: star ? Math.round(star.bytesPerSec) : estimatedBytes,
        timestampMs: nowMs,
      });

      if (alert) {
        alerts.push(alert);
      }
    }

    // Record remaining stars seen via inbound/summary so future ticks don't treat already-seen stars as new
    for (const ip of starByIp.keys()) {
      state.knownRemoteIps.add(ip);
    }

    return alerts;
  }
}
