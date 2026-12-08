import { useMemo, useState } from 'react';
import {
  ArrowDownLeft,
  ArrowUpRight,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  FolderOpen,
  Globe2,
  Loader2,
  RotateCw,
  Trash2,
  X,
  XCircle,
} from 'lucide-react';
import type { TransferJobDto, TransferStatus } from '../types/fileTransfer';
import { usePrismStore } from '../store/usePrismStore';
import {
  isActiveStatus,
  isTerminalStatus,
  useFileTransferStore,
} from '../store/useFileTransferStore';
import { formatBytesPerSec, formatTotalBytes } from './hudUtils';

type DirectionFilter = 'all' | 'upload' | 'download';

function formatEta(etaSeconds: number | null): string {
  if (etaSeconds === null || !Number.isFinite(etaSeconds) || etaSeconds < 0) {
    return '--:--';
  }
  const rounded = Math.ceil(etaSeconds);
  const mins = Math.floor(rounded / 60);
  const secs = rounded % 60;
  if (mins >= 60) {
    const hrs = Math.floor(mins / 60);
    const remMins = mins % 60;
    return `${hrs}h ${String(remMins).padStart(2, '0')}m`;
  }
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function getStatusLabel(status: TransferStatus): string {
  switch (status) {
    case 'queued':
      return '대기 중';
    case 'transferring':
      return '전송 중';
    case 'verifying':
      return 'SHA-256 검증 중';
    case 'completed':
      return '완료';
    case 'failed':
      return '실패';
    case 'cancelled':
      return '취소됨';
  }
}

export function TransferQueueDock(): JSX.Element | null {
  const transfers = useFileTransferStore((s) => s.transfers);
  const transferOrder = useFileTransferStore((s) => s.transferOrder);
  const cancelTransfer = useFileTransferStore((s) => s.cancelTransfer);
  const retryTransfer = useFileTransferStore((s) => s.retryTransfer);
  const dismissTransfer = useFileTransferStore((s) => s.dismissTransfer);
  const clearFinishedTransfers = useFileTransferStore((s) => s.clearFinishedTransfers);
  const openLocalFolder = useFileTransferStore((s) => s.openLocalFolder);

  const viewMode = usePrismStore((s) => s.viewMode);
  const setUniverseView = usePrismStore((s) => s.setUniverseView);

  const [expanded, setExpanded] = useState(true);
  const [directionFilter, setDirectionFilter] = useState<DirectionFilter>('all');
  const [retryingFailed, setRetryingFailed] = useState(false);

  const jobs = useMemo(() => {
    const list: TransferJobDto[] = [];
    for (const id of transferOrder) {
      const job = transfers[id];
      if (job) list.push(job);
    }
    return list;
  }, [transfers, transferOrder]);

  const filteredJobs = useMemo(() => {
    if (directionFilter === 'all') return jobs;
    return jobs.filter((job) => job.direction === directionFilter);
  }, [jobs, directionFilter]);

  if (jobs.length === 0) {
    return null;
  }

  let activeCount = 0;
  let completedCount = 0;
  let failedCount = 0;
  let finishedCount = 0;
  let uploadTotalCount = 0;
  let downloadTotalCount = 0;
  let activeUploadCount = 0;
  let activeDownloadCount = 0;
  let totalBytesSum = 0;
  let transferredBytesSum = 0;
  let aggregateSpeed = 0;
  const failedJobs: TransferJobDto[] = [];

  for (const job of jobs) {
    if (job.direction === 'upload') uploadTotalCount += 1;
    else downloadTotalCount += 1;

    if (isActiveStatus(job.status)) {
      activeCount += 1;
      if (job.direction === 'upload') activeUploadCount += 1;
      else activeDownloadCount += 1;
      totalBytesSum += Math.max(0, job.totalBytes);
      transferredBytesSum += Math.max(0, Math.min(job.totalBytes, job.transferredBytes));
      aggregateSpeed += Math.max(0, job.bytesPerSec);
    } else {
      finishedCount += 1;
      if (job.status === 'completed') completedCount += 1;
      if (job.status === 'failed') {
        failedCount += 1;
        failedJobs.push(job);
      }
    }
  }

  const aggregatePct =
    activeCount > 0 && totalBytesSum > 0
      ? Math.min(100, Math.round((transferredBytesSum / totalBytesSum) * 100))
      : activeCount === 0
        ? 100
        : 0;

  const aggregateEtaSec =
    activeCount > 0 && aggregateSpeed > 0
      ? Math.max(0, (totalBytesSum - transferredBytesSum) / aggregateSpeed)
      : null;

  const handleRetryAllFailed = async () => {
    if (failedJobs.length === 0 || retryingFailed) return;
    setRetryingFailed(true);
    try {
      for (const job of failedJobs) {
        await retryTransfer(job);
      }
    } finally {
      setRetryingFailed(false);
    }
  };

  return (
    <section
      aria-label="실시간 파일 전송 큐"
      className="pointer-events-auto w-full max-w-3xl rounded-2xl bg-slate-950/82 backdrop-blur-md border border-cyan-500/30 shadow-[0_0_28px_rgba(0,240,255,0.14)] overflow-hidden"
    >
      {/* Compact Floating Mini Summary Bar */}
      <div className="px-3 py-2 flex flex-wrap items-center justify-between gap-2 bg-slate-900/65">
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="flex items-center gap-2 min-w-0 text-left"
        >
          {activeCount > 0 ? (
            <Loader2 className="h-3.5 w-3.5 text-cyan-300 animate-spin shrink-0" />
          ) : failedCount > 0 ? (
            <XCircle className="h-3.5 w-3.5 text-rose-400 shrink-0" />
          ) : (
            <CheckCircle2 className="h-3.5 w-3.5 text-emerald-300 shrink-0" />
          )}

          <div className="flex flex-wrap items-center gap-1.5 min-w-0">
            <span className="font-mono text-[11px] font-bold tracking-wider text-cyan-100 whitespace-nowrap">
              {activeCount > 0 ? `양자 전송 ${activeCount}건` : `전송 큐 ${jobs.length}건`}
            </span>

            {/* Summary counts: 진행 / 완료 / 실패 */}
            <div className="inline-flex items-center gap-1 rounded-md border border-slate-800 bg-slate-950/75 px-1.5 py-0.5 font-mono text-[9px] tabular-nums">
              <span className={activeCount > 0 ? 'text-cyan-300 font-semibold' : 'text-slate-400'}>
                진행 {activeCount}
              </span>
              <span className="text-slate-600">/</span>
              <span className={completedCount > 0 ? 'text-emerald-300 font-semibold' : 'text-slate-400'}>
                완료 {completedCount}
              </span>
              <span className="text-slate-600">/</span>
              <span className={failedCount > 0 ? 'text-rose-300 font-semibold' : 'text-slate-400'}>
                실패 {failedCount}
              </span>
            </div>

            {activeUploadCount > 0 && (
              <span className="inline-flex items-center gap-0.5 rounded border border-cyan-400/40 bg-cyan-500/15 px-1.5 py-0 font-mono text-[9px] font-semibold text-cyan-200">
                <ArrowUpRight className="h-2.5 w-2.5" />
                {activeUploadCount}
              </span>
            )}
            {activeDownloadCount > 0 && (
              <span className="inline-flex items-center gap-0.5 rounded border border-amber-400/45 bg-amber-500/15 px-1.5 py-0 font-mono text-[9px] font-semibold text-amber-200">
                <ArrowDownLeft className="h-2.5 w-2.5" />
                {activeDownloadCount}
              </span>
            )}
          </div>

          {activeCount > 0 && (
            <div className="hidden md:flex items-center gap-2 font-mono text-[10px] tabular-nums text-slate-300">
              <div className="w-20 h-1.5 rounded-full bg-slate-800 overflow-hidden">
                <div
                  className="h-full bg-gradient-to-r from-cyan-400 via-emerald-400 to-amber-300 transition-all duration-150"
                  style={{ width: `${aggregatePct}%` }}
                />
              </div>
              <span className="text-cyan-200 font-semibold">{aggregatePct}%</span>
              <span className="text-slate-400">{formatBytesPerSec(aggregateSpeed)}</span>
              {aggregateEtaSec !== null && (
                <span className="text-slate-400">ETA {formatEta(aggregateEtaSec)}</span>
              )}
            </div>
          )}
        </button>

        <div className="flex items-center gap-1.5 shrink-0">
          {failedJobs.length > 0 && (
            <button
              type="button"
              disabled={retryingFailed}
              onClick={() => {
                void handleRetryAllFailed();
              }}
              title="실패한 전송 작업 모두 재시도"
              className="inline-flex items-center gap-1 rounded-md border border-rose-400/55 bg-rose-500/15 px-2 py-1 text-[10px] font-semibold text-rose-100 hover:border-rose-300/80 hover:bg-rose-500/25 disabled:opacity-50 transition"
            >
              <RotateCw className={`h-3 w-3 ${retryingFailed ? 'animate-spin' : ''}`} />
              <span>실패 일괄 재시도 ({failedJobs.length})</span>
            </button>
          )}

          {/* One-click Universe Warp View Button */}
          <button
            type="button"
            onClick={() => setUniverseView()}
            title="카메라를 UNIVERSE 뷰로 전환하여 My PC ↔ 원격 은하 간 워프 도관 효과를 한눈에 봅니다."
            className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-1 font-mono text-[10px] font-semibold transition ${
              viewMode === 'universe'
                ? 'border-violet-400/75 bg-violet-500/25 text-violet-100 shadow-[0_0_12px_rgba(139,92,246,0.3)]'
                : 'border-violet-400/45 bg-violet-500/15 text-violet-100 hover:border-violet-300/80 hover:bg-violet-500/25'
            }`}
          >
            <Globe2 className="h-3 w-3 text-violet-300" />
            <span>{viewMode === 'universe' ? 'UNIVERSE 조망 중' : 'UNIVERSE 뷰에서 워프 보기'}</span>
          </button>

          {finishedCount > 0 && (
            <button
              type="button"
              onClick={clearFinishedTransfers}
              title="완료/실패 항목 정리"
              className="inline-flex items-center gap-1 rounded-md border border-slate-700/80 bg-slate-900/75 px-2 py-1 text-[10px] font-medium text-slate-300 hover:border-slate-500 hover:text-slate-100 transition"
            >
              <Trash2 className="h-3 w-3" />
              <span>정리</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            aria-label={expanded ? '전송 목록 접기' : '전송 목록 펼치기'}
            className="rounded-md p-1 text-slate-400 hover:bg-slate-800 hover:text-cyan-200 transition"
          >
            {expanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronUp className="h-3.5 w-3.5" />}
          </button>
        </div>
      </div>

      {/* Direction Filter Pills + Expandable Per-Job Progress List */}
      {expanded && (
        <>
          <div className="px-3 py-1.5 border-t border-cyan-500/15 bg-slate-950/75 flex items-center justify-between gap-2">
            <div className="inline-flex items-center gap-1 rounded-lg border border-slate-800/90 bg-slate-900/75 p-0.5">
              <button
                type="button"
                onClick={() => setDirectionFilter('all')}
                className={`rounded-md px-2 py-0.5 font-mono text-[10px] font-semibold transition ${
                  directionFilter === 'all'
                    ? 'border border-slate-500/60 bg-slate-800 text-slate-100'
                    : 'border border-transparent text-slate-400 hover:text-slate-200'
                }`}
              >
                전체 ({jobs.length})
              </button>
              <button
                type="button"
                onClick={() => setDirectionFilter('upload')}
                className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 font-mono text-[10px] font-semibold transition ${
                  directionFilter === 'upload'
                    ? 'border border-cyan-400/50 bg-cyan-500/20 text-cyan-100'
                    : 'border border-transparent text-slate-400 hover:text-cyan-200'
                }`}
              >
                <ArrowUpRight className="h-2.5 w-2.5 text-emerald-300" />
                <span>업로드 ({uploadTotalCount})</span>
              </button>
              <button
                type="button"
                onClick={() => setDirectionFilter('download')}
                className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 font-mono text-[10px] font-semibold transition ${
                  directionFilter === 'download'
                    ? 'border border-amber-400/50 bg-amber-500/20 text-amber-100'
                    : 'border border-transparent text-slate-400 hover:text-amber-200'
                }`}
              >
                <ArrowDownLeft className="h-2.5 w-2.5 text-fuchsia-300" />
                <span>다운로드 ({downloadTotalCount})</span>
              </button>
            </div>
            <span className="hidden sm:inline font-mono text-[10px] text-slate-500">
              경로 위에 마우스를 올리면 전체 출발·도착 경로를 확인할 수 있습니다
            </span>
          </div>

          <div className="max-h-48 overflow-y-auto cosmos-scrollbar divide-y divide-slate-800/70 border-t border-slate-800/80">
            {filteredJobs.length === 0 ? (
              <div className="px-3 py-4 text-center font-mono text-[11px] text-slate-500">
                선택한 방향({directionFilter === 'upload' ? '업로드' : '다운로드'})의 전송 작업이 없습니다.
              </div>
            ) : (
              filteredJobs.map((job) => {
                const isUpload = job.direction === 'upload';
                const active = isActiveStatus(job.status);
                const pct =
                  job.totalBytes > 0
                    ? Math.min(100, Math.round((job.transferredBytes / job.totalBytes) * 100))
                    : job.status === 'completed'
                      ? 100
                      : 0;

                const sourcePreview = isUpload
                  ? job.localPath
                  : `${job.hostLabel}:${job.remotePath}`;
                const targetPreview = isUpload
                  ? `${job.hostLabel}:${job.remotePath}`
                  : job.localPath;
                const routeTooltip = `${sourcePreview} → ${targetPreview}`;

                return (
                  <div key={job.transferId} className="px-3 py-2 space-y-1.5 bg-slate-950/55">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2 min-w-0">
                        <span
                          className={`inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 font-mono text-[10px] font-semibold shrink-0 ${
                            isUpload
                              ? 'border-cyan-400/45 bg-cyan-500/15 text-cyan-200'
                              : 'border-amber-400/45 bg-amber-500/15 text-amber-200'
                          }`}
                        >
                          {isUpload ? (
                            <ArrowUpRight className="h-3 w-3 text-emerald-300" />
                          ) : (
                            <ArrowDownLeft className="h-3 w-3 text-fuchsia-300" />
                          )}
                          <span>{isUpload ? `My PC → ${job.hostLabel}` : `${job.hostLabel} → My PC`}</span>
                        </span>

                        <span
                          title={job.fileName}
                          className="truncate text-xs font-semibold text-slate-100"
                        >
                          {job.fileName}
                        </span>

                        <span className="rounded border border-slate-700/80 bg-slate-900 px-1 py-0 font-mono text-[9px] uppercase text-slate-400 shrink-0">
                          {job.transport}
                        </span>
                      </div>

                      <div className="flex items-center gap-1 shrink-0">
                        {active ? (
                          <button
                            type="button"
                            onClick={() => {
                              void cancelTransfer(job.transferId);
                            }}
                            title="전송 취소"
                            aria-label={`${job.fileName} 전송 취소`}
                            className="rounded-md border border-rose-500/35 bg-rose-500/10 p-1 text-rose-300 hover:bg-rose-500/25 hover:text-rose-100 transition"
                          >
                            <X className="h-3 w-3" />
                          </button>
                        ) : (
                          <>
                            {job.status === 'completed' && !isUpload && (
                              <button
                                type="button"
                                onClick={() => {
                                  void openLocalFolder(job.localPath);
                                }}
                                title="저장된 로컬 폴더 열기"
                                className="inline-flex items-center gap-1 rounded-md border border-cyan-400/45 bg-cyan-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-cyan-100 hover:bg-cyan-500/25 transition"
                              >
                                <FolderOpen className="h-3 w-3" />
                                <span>폴더 열기</span>
                              </button>
                            )}
                            {(job.status === 'failed' || job.status === 'cancelled') && (
                              <button
                                type="button"
                                onClick={() => {
                                  void retryTransfer(job);
                                }}
                                title="다시 전송"
                                className="inline-flex items-center gap-1 rounded-md border border-amber-400/45 bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-amber-100 hover:bg-amber-500/25 transition"
                              >
                                <RotateCw className="h-3 w-3" />
                                <span>재시도</span>
                              </button>
                            )}
                            {isTerminalStatus(job.status) && (
                              <button
                                type="button"
                                onClick={() => dismissTransfer(job.transferId)}
                                title="항목 닫기"
                                aria-label="항목 닫기"
                                className="rounded-md p-1 text-slate-400 hover:bg-slate-800 hover:text-slate-100 transition"
                              >
                                <X className="h-3 w-3" />
                              </button>
                            )}
                          </>
                        )}
                      </div>
                    </div>

                    {/* Source -> Target Path Preview Line */}
                    <div
                      title={routeTooltip}
                      className="flex items-center gap-1.5 font-mono text-[10px] text-slate-400 min-w-0"
                    >
                      <span className="truncate max-w-[46%] text-slate-300/90">{sourcePreview}</span>
                      <span className={`shrink-0 font-bold ${isUpload ? 'text-cyan-300' : 'text-amber-300'}`}>
                        →
                      </span>
                      <span className="truncate flex-1 text-slate-300/90">{targetPreview}</span>
                    </div>

                    {/* Progress Bar */}
                    <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-800/90">
                      <div
                        className={`h-full transition-all duration-150 ${
                          job.status === 'failed' || job.status === 'cancelled'
                            ? 'bg-rose-500/80'
                            : job.status === 'completed'
                              ? 'bg-emerald-400'
                              : isUpload
                                ? 'bg-gradient-to-r from-[#00F0FF] to-[#34D399]'
                                : 'bg-gradient-to-r from-[#FACC15] to-[#E879F9]'
                        }`}
                        style={{ width: `${pct}%` }}
                      />
                    </div>

                    {/* Metrics Row */}
                    <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-[10px] tabular-nums">
                      <div className="flex items-center gap-2 text-slate-400">
                        <span
                          className={
                            job.status === 'completed'
                              ? 'text-emerald-300 font-semibold'
                              : job.status === 'failed' || job.status === 'cancelled'
                                ? 'text-rose-300 font-semibold'
                                : 'text-cyan-200 font-semibold'
                          }
                        >
                          {job.status === 'failed' || job.status === 'cancelled' ? (
                            <span className="inline-flex items-center gap-1">
                              <XCircle className="h-3 w-3" />
                              {getStatusLabel(job.status)}
                            </span>
                          ) : (
                            getStatusLabel(job.status)
                          )}
                        </span>
                        <span>
                          {formatTotalBytes(job.transferredBytes)} / {formatTotalBytes(job.totalBytes)}
                        </span>
                        <span className="text-slate-300">{pct}%</span>
                      </div>

                      <div className="flex items-center gap-2 text-slate-400">
                        {active && (
                          <>
                            <span className={isUpload ? 'text-cyan-200' : 'text-amber-200'}>
                              {formatBytesPerSec(job.bytesPerSec)}
                            </span>
                            <span>ETA {formatEta(job.etaSeconds)}</span>
                          </>
                        )}
                        {job.error && (
                          <span title={job.error} className="text-rose-300 truncate max-w-[260px]">
                            {job.error}
                          </span>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </>
      )}
    </section>
  );
}
