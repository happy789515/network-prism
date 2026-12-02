import { useEffect, useState } from 'react';
import {
  ArrowDownLeft,
  ArrowUpRight,
  Compass,
  Cpu,
  Flame,
  Globe,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  X,
} from 'lucide-react';
import { sceneBuffer } from '../store/ringBuffer';
import { usePrismStore } from '../store/usePrismStore';
import {
  formatBytesPerSec,
  formatPps,
  formatTotalBytes,
  PROTOCOL_META,
} from './hudUtils';

export function NodeInspector(): JSX.Element | null {
  const selectedNode = usePrismStore((s) => s.selectedNode);
  const selectNode = usePrismStore((s) => s.selectNode);
  const status = usePrismStore((s) => s.status);
  const summary = usePrismStore((s) => s.summary);
  const processes = usePrismStore((s) => s.processes);
  const remoteStars = usePrismStore((s) => s.remoteStars);
  const killingPids = usePrismStore((s) => s.killingPids);
  const lastKillResult = usePrismStore((s) => s.lastKillResult);
  const killProcess = usePrismStore((s) => s.killProcess);
  const [entered, setEntered] = useState(false);
  const [armedPid, setArmedPid] = useState<number | null>(null);

  const isOpen = selectedNode !== null;
  useEffect(() => {
    if (!isOpen) {
      setEntered(false);
      return;
    }
    const raf = requestAnimationFrame(() => setEntered(true));
    return () => cancelAnimationFrame(raf);
  }, [isOpen]);

  useEffect(() => {
    setArmedPid(null);
  }, [selectedNode?.kind, selectedNode?.id]);

  useEffect(() => {
    if (armedPid === null) return;
    const timerId = setTimeout(() => {
      setArmedPid(null);
    }, 4000);
    return () => clearTimeout(timerId);
  }, [armedPid]);

  if (!selectedNode) {
    return null;
  }

  const renderBody = () => {
    if (selectedNode.kind === 'core') {
      const totalRate = summary.bytesInPerSec + summary.bytesOutPerSec;
      return (
        <div className="space-y-3">
          <div className="flex items-center gap-2.5">
            <span className="flex h-9 w-9 items-center justify-center rounded-xl border border-cyan-400/50 bg-cyan-500/20 text-cyan-200 shadow-[0_0_16px_rgba(0,240,255,0.24)]">
              <Sparkles className="h-4 w-4" />
            </span>
            <div>
              <div className="text-sm font-bold text-cyan-100">My PC</div>
              <div className="font-mono text-[11px] text-cyan-300/80">
                중심 항성 · Origin (0, 0, 0)
              </div>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-2">
            <div className="rounded-lg border border-slate-800 bg-slate-900/60 p-2.5">
              <div className="text-[10px] uppercase tracking-wider text-slate-400">
                총 대역폭
              </div>
              <div className="font-mono text-sm font-semibold tabular-nums text-cyan-100 mt-0.5">
                {formatBytesPerSec(totalRate)}
              </div>
            </div>
            <div className="rounded-lg border border-slate-800 bg-slate-900/60 p-2.5">
              <div className="text-[10px] uppercase tracking-wider text-slate-400">
                초당 패킷
              </div>
              <div className="font-mono text-sm font-semibold tabular-nums text-cyan-100 mt-0.5">
                {formatPps(summary.packetsPerSec)} PPS
              </div>
            </div>
            <div className="rounded-lg border border-slate-800 bg-slate-900/60 p-2.5">
              <div className="text-[10px] uppercase tracking-wider text-slate-400">
                Inbound
              </div>
              <div className="font-mono text-xs font-semibold tabular-nums text-emerald-300 mt-0.5">
                {formatBytesPerSec(summary.bytesInPerSec)}
              </div>
            </div>
            <div className="rounded-lg border border-slate-800 bg-slate-900/60 p-2.5">
              <div className="text-[10px] uppercase tracking-wider text-slate-400">
                Outbound
              </div>
              <div className="font-mono text-xs font-semibold tabular-nums text-fuchsia-300 mt-0.5">
                {formatBytesPerSec(summary.bytesOutPerSec)}
              </div>
            </div>
          </div>

          <div className="rounded-lg border border-slate-800/90 bg-slate-900/45 p-2.5 space-y-1.5 text-xs">
            <div className="flex items-center justify-between">
              <span className="text-slate-400">캡처 엔진</span>
              <span className="font-mono text-slate-200">
                {status.mode === 'live'
                  ? 'Windows Raw Socket / ETW'
                  : `Mock (${status.preset})`}
              </span>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-slate-400">바인딩 인터페이스</span>
              <span className="font-mono text-slate-200">
                {status.boundInterfaceIp ?? 'Virtual Loopback'}
              </span>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-slate-400">실행 권한</span>
              <span className="inline-flex items-center gap-1 font-mono text-slate-200">
                {status.isAdmin ? (
                  <>
                    <ShieldCheck className="h-3.5 w-3.5 text-emerald-400" />
                    Administrator
                  </>
                ) : (
                  'Standard User'
                )}
              </span>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-slate-400">활성 궤도 노드</span>
              <span className="font-mono tabular-nums text-slate-200">
                {summary.activeProcesses} 위성 / {summary.activeRemoteStars} 별
              </span>
            </div>
          </div>
        </div>
      );
    }

    if (selectedNode.kind === 'process') {
      const pidNum = Number(selectedNode.id);
      const proc =
        processes.find((p) => String(p.pid) === selectedNode.id) ??
        sceneBuffer.satellites.get(pidNum);

      if (!proc) {
        if (lastKillResult && lastKillResult.pid === pidNum && lastKillResult.success) {
          return (
            <div className="rounded-xl border border-orange-500/40 bg-orange-950/35 p-3.5 text-xs text-orange-100 space-y-1.5">
              <div className="font-semibold text-orange-200">
                💥 {lastKillResult.processName ?? `PID ${pidNum}`} 위성 소멸 완료
              </div>
              <p className="text-[11px] text-orange-200/80 leading-relaxed">
                {lastKillResult.message}
              </p>
            </div>
          );
        }
        return (
          <div className="rounded-lg border border-slate-800 bg-slate-900/60 p-3 text-xs text-slate-300">
            프로세스 (PID {selectedNode.id})의 최근 패킷 활동이 만료되었거나 대기 중입니다.
          </div>
        );
      }

      const totalRate = Math.max(1, proc.bytesInPerSec + proc.bytesOutPerSec);
      const inboundPct = Math.round((proc.bytesInPerSec / totalRate) * 100);
      const killingPhase = killingPids[proc.pid];
      const isKilling = killingPhase === 'incoming' || killingPhase === 'impacting';
      const isProtectedPid = proc.pid === 0 || proc.pid === 4;
      const isArmed = armedPid === proc.pid && !isKilling && !isProtectedPid;

      return (
        <div className="space-y-3">
          <div className="flex items-center gap-2.5">
            <span className="flex h-9 w-9 items-center justify-center rounded-xl border border-blue-400/50 bg-blue-500/20 text-blue-200 shadow-[0_0_16px_rgba(59,130,246,0.24)]">
              <Cpu className="h-4 w-4" />
            </span>
            <div className="min-w-0">
              <div className="truncate text-sm font-bold text-slate-100">
                {proc.name}
              </div>
              <div className="font-mono text-[11px] text-blue-300/90 tabular-nums">
                내궤도 위성 · PID {proc.pid}
              </div>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-2">
            <div className="rounded-lg border border-slate-800 bg-slate-900/60 p-2.5">
              <div className="flex items-center gap-1 text-[10px] uppercase tracking-wider text-slate-400">
                <ArrowDownLeft className="h-3 w-3 text-emerald-400" />
                Inbound
              </div>
              <div className="font-mono text-xs sm:text-sm font-semibold tabular-nums text-emerald-200 mt-0.5">
                {formatBytesPerSec(proc.bytesInPerSec)}
              </div>
            </div>
            <div className="rounded-lg border border-slate-800 bg-slate-900/60 p-2.5">
              <div className="flex items-center gap-1 text-[10px] uppercase tracking-wider text-slate-400">
                <ArrowUpRight className="h-3 w-3 text-fuchsia-400" />
                Outbound
              </div>
              <div className="font-mono text-xs sm:text-sm font-semibold tabular-nums text-fuchsia-200 mt-0.5">
                {formatBytesPerSec(proc.bytesOutPerSec)}
              </div>
            </div>
          </div>

          <div className="rounded-lg border border-slate-800/90 bg-slate-900/45 p-2.5 space-y-2">
            <div className="flex items-center justify-between text-[11px]">
              <span className="text-slate-400">In / Out 비율</span>
              <span className="font-mono tabular-nums text-slate-300">
                {inboundPct}% / {100 - inboundPct}%
              </span>
            </div>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-fuchsia-500/40">
              <div
                className="h-full bg-emerald-400 transition-all duration-300"
                style={{ width: `${inboundPct}%` }}
              />
            </div>
          </div>

          <div className="rounded-lg border border-slate-800/90 bg-slate-900/45 p-2.5 space-y-1.5 text-xs">
            <div className="flex items-center justify-between">
              <span className="text-slate-400">누적 전송량</span>
              <span className="font-mono tabular-nums text-slate-100">
                {formatTotalBytes(proc.totalBytes)}
              </span>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-slate-400">활성 연결 수</span>
              <span className="font-mono tabular-nums text-cyan-200">
                {proc.activeConnections} connections
              </span>
            </div>
          </div>

          {/* 2-Step Armed Planet Collision Termination */}
          <div className="rounded-xl border border-rose-500/25 bg-rose-950/20 p-2.5 space-y-2">
            {isProtectedPid ? (
              <button
                type="button"
                disabled
                title="시스템 핵심 프로세스 (PID 0/4)는 종료할 수 없습니다."
                className="w-full inline-flex items-center justify-center gap-1.5 rounded-lg border border-slate-700/70 bg-slate-900/70 px-3 py-2 text-xs font-semibold text-slate-500 cursor-not-allowed"
              >
                <ShieldAlert className="h-3.5 w-3.5" />
                <span>시스템 보호 프로세스 (종료 불가)</span>
              </button>
            ) : isKilling ? (
              <button
                type="button"
                disabled
                className="w-full inline-flex items-center justify-center gap-1.5 rounded-lg border border-orange-400/50 bg-orange-500/20 px-3 py-2 text-xs font-semibold text-orange-200 cursor-wait animate-pulse"
              >
                <Flame className="h-3.5 w-3.5" />
                <span>
                  {killingPhase === 'incoming'
                    ? '킬러 행성 충돌 궤도 접근 중...'
                    : '충돌 임팩트 및 프로세스 종료 중...'}
                </span>
              </button>
            ) : isArmed ? (
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => {
                    setArmedPid(null);
                    void killProcess(proc.pid, proc.name);
                  }}
                  className="flex-1 inline-flex items-center justify-center gap-1.5 rounded-lg border border-rose-400/80 bg-rose-600/35 px-3 py-2 text-xs font-bold text-rose-50 shadow-[0_0_18px_rgba(244,63,94,0.45)] transition hover:bg-rose-600/55 animate-pulse"
                >
                  <Flame className="h-3.5 w-3.5" />
                  <span>충돌 확인 — 행성 발사!</span>
                </button>
                <button
                  type="button"
                  onClick={() => setArmedPid(null)}
                  className="rounded-lg border border-slate-700/80 bg-slate-900/80 px-2.5 py-2 text-xs font-medium text-slate-300 transition hover:border-slate-500 hover:text-slate-100"
                >
                  취소
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setArmedPid(proc.pid)}
                className="w-full inline-flex items-center justify-center gap-1.5 rounded-lg border border-rose-500/45 bg-rose-500/15 px-3 py-2 text-xs font-semibold text-rose-200 transition hover:border-rose-400/75 hover:bg-rose-500/25 hover:text-rose-100 hover:shadow-[0_0_14px_rgba(244,63,94,0.28)]"
              >
                <Flame className="h-3.5 w-3.5" />
                <span>행성 충돌로 종료</span>
              </button>
            )}

            <p className="text-[10px] leading-snug text-slate-400">
              {isProtectedPid
                ? 'Windows 커널/시스템 프로세스(PID 0/4)는 안전을 위해 비활성화됩니다.'
                : status.mode === 'live'
                  ? `실시간 모드: 실제 Windows 프로세스(PID ${proc.pid})에 종료 신호를 보냅니다.`
                  : '시뮬레이션 모드: 가상 위성만 행성 충돌로 소멸되며 실제 PC 프로세스에는 영향이 없습니다.'}
            </p>
          </div>
        </div>
      );
    }

    // Remote star inspector
    const star =
      remoteStars.find((s) => s.ip === selectedNode.id) ??
      sceneBuffer.remoteStars.get(selectedNode.id);
    const cachedHostname = sceneBuffer.hostnames.get(selectedNode.id) ?? null;

    if (!star) {
      return (
        <div className="rounded-lg border border-slate-800 bg-slate-900/60 p-3 text-xs text-slate-300">
          원격 항성 ({selectedNode.id})의 최근 트래픽 TTL이 만료되었습니다.
        </div>
      );
    }

    const hostname = star.hostname ?? cachedHostname;
    const protoMeta = PROTOCOL_META[star.primaryProtocol];

    return (
      <div className="space-y-3">
        <div className="flex items-start gap-2.5">
          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-amber-400/45 bg-amber-500/15 text-amber-200 shadow-[0_0_16px_rgba(250,204,21,0.2)]">
            <Globe className="h-4 w-4" />
          </span>
          <div className="min-w-0">
            <div className="truncate font-mono text-sm font-bold text-slate-100">
              {star.ip}
            </div>
            <div className="truncate text-[11px] text-slate-300">
              {hostname ?? 'rDNS 역방향 호스트 미확인'}
            </div>
          </div>
        </div>

        <div className="flex items-center justify-between rounded-lg border border-slate-800 bg-slate-900/60 px-2.5 py-2">
          <span className="text-[11px] text-slate-400">주요 프로토콜</span>
          <span
            className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 font-mono text-[11px] font-semibold ${protoMeta.badgeClass}`}
          >
            <span className={`h-2 w-2 rounded-full ${protoMeta.dotClass}`} />
            {protoMeta.label}
          </span>
        </div>

        <div className="grid grid-cols-2 gap-2">
          <div className="rounded-lg border border-slate-800 bg-slate-900/60 p-2.5">
            <div className="text-[10px] uppercase tracking-wider text-slate-400">
              현재 처리량
            </div>
            <div className="font-mono text-xs sm:text-sm font-semibold tabular-nums text-cyan-100 mt-0.5">
              {formatBytesPerSec(star.bytesPerSec)}
            </div>
          </div>
          <div className="rounded-lg border border-slate-800 bg-slate-900/60 p-2.5">
            <div className="text-[10px] uppercase tracking-wider text-slate-400">
              누적 패킷
            </div>
            <div className="font-mono text-xs sm:text-sm font-semibold tabular-nums text-slate-100 mt-0.5">
              {star.packetCount.toLocaleString()} pkts
            </div>
          </div>
        </div>

        <div className="rounded-lg border border-slate-800/90 bg-slate-900/45 p-2.5 space-y-1.5 text-xs">
          <div className="flex items-center justify-between gap-2">
            <span className="text-slate-400 shrink-0">/16 서브넷 클러스터</span>
            <span className="font-mono text-cyan-200 truncate">
              {star.subnetGroup}
            </span>
          </div>
          <div className="flex items-center justify-between gap-2">
            <span className="text-slate-400 shrink-0">누적 트래픽</span>
            <span className="font-mono tabular-nums text-slate-100">
              {formatTotalBytes(star.totalBytes)}
            </span>
          </div>
          <div className="flex items-center justify-between gap-2">
            <span className="text-slate-400 shrink-0">rDNS 호스트명</span>
            <span className="font-mono text-[11px] text-slate-200 truncate max-w-[170px]" title={hostname ?? '없음'}>
              {hostname ?? '—'}
            </span>
          </div>
        </div>
      </div>
    );
  };

  return (
    <aside
      className={`pointer-events-auto w-80 lg:w-[340px] max-h-full flex flex-col rounded-2xl bg-slate-950/75 backdrop-blur-md border border-cyan-500/25 shadow-[0_0_25px_rgba(0,240,255,0.12)] overflow-hidden transition-all duration-200 ${
        entered ? 'translate-x-0 opacity-100' : 'translate-x-6 opacity-0'
      }`}
    >
      <div className="flex items-center justify-between px-3.5 py-2.5 border-b border-cyan-500/15">
        <div className="flex items-center gap-2">
          <Compass className="h-3.5 w-3.5 text-cyan-300" />
          <span className="font-mono text-xs font-semibold tracking-wider uppercase text-cyan-100">
            노드 인스펙터
          </span>
        </div>
        <button
          type="button"
          onClick={() => selectNode(null)}
          aria-label="노드 인스펙터 닫기"
          className="rounded-md p-1 text-slate-400 hover:bg-slate-800/70 hover:text-cyan-200 transition"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto cosmos-scrollbar p-3.5">
        {renderBody()}
      </div>

      <div className="p-3 border-t border-cyan-500/15 bg-slate-950/60">
        <button
          type="button"
          onClick={() => selectNode(null)}
          className="w-full inline-flex items-center justify-center gap-1.5 rounded-xl border border-cyan-400/40 bg-cyan-500/15 px-3 py-2 text-xs font-semibold text-cyan-100 transition hover:bg-cyan-500/25"
        >
          <RotateCcw className="h-3.5 w-3.5" />
          <span>포커스 해제 (중심 복귀)</span>
        </button>
      </div>
    </aside>
  );
}
