import { useMemo, useState } from 'react';
import {
  AlertTriangle,
  Bell,
  BellOff,
  CheckCheck,
  Crosshair,
  Globe,
  PauseCircle,
  PlayCircle,
  Radar,
  ShieldAlert,
  Trash2,
  VolumeX,
  X,
  Zap,
} from 'lucide-react';
import type { AnomalyAlertDto, AnomalyKind, AnomalySeverity } from '../types/network';
import { getAnomalyMuteTarget } from '../store/anomalyEngine';
import type { SelectedNodeRef } from '../store/ringBuffer';
import { formatBytesPerSec, formatClockTime } from './hudUtils';

export interface AnomalyAlertCenterProps {
  open: boolean;
  alerts: AnomalyAlertDto[];
  mutedTargets: string[];
  monitoringPaused?: boolean;
  notificationsEnabled?: boolean;
  onClose: () => void;
  onAcknowledgeAlert?: (id: string) => void;
  onAcknowledgeAll: () => void;
  onClearAlerts: () => void;
  onMuteTarget: (target: string, alert?: AnomalyAlertDto) => void;
  onUnmuteTarget: (target: string) => void;
  onTrackNode: (node: SelectedNodeRef, alert: AnomalyAlertDto) => void;
  onToggleMonitoringPaused?: () => void;
  onToggleNotifications?: () => void;
}

type SeverityFilter = 'all' | AnomalySeverity;

function getKindMeta(kind: AnomalyKind): {
  label: string;
  badgeClass: string;
  icon: JSX.Element;
} {
  switch (kind) {
    case 'traffic-spike':
      return {
        label: '트래픽 급증',
        badgeClass: 'border-fuchsia-400/45 bg-fuchsia-500/15 text-fuchsia-200',
        icon: <Zap className="h-3 w-3 shrink-0" />,
      };
    case 'port-scan-burst':
      return {
        label: '포트 스캔',
        badgeClass: 'border-rose-400/50 bg-rose-500/15 text-rose-200',
        icon: <Radar className="h-3 w-3 shrink-0" />,
      };
    case 'new-host-outbound':
    default:
      return {
        label: '신규 외부 연결',
        badgeClass: 'border-cyan-400/45 bg-cyan-500/15 text-cyan-200',
        icon: <Globe className="h-3 w-3 shrink-0" />,
      };
  }
}

function getSeverityMeta(severity: AnomalySeverity): {
  label: string;
  badgeClass: string;
  icon: JSX.Element;
} {
  if (severity === 'critical') {
    return {
      label: 'CRITICAL',
      badgeClass: 'border-rose-400/65 bg-rose-500/25 text-rose-100',
      icon: <ShieldAlert className="h-3 w-3 shrink-0 text-rose-300" />,
    };
  }
  return {
    label: 'WARNING',
    badgeClass: 'border-amber-400/55 bg-amber-500/20 text-amber-100',
    icon: <AlertTriangle className="h-3 w-3 shrink-0 text-amber-300" />,
  };
}

function formatAlertMetric(alert: AnomalyAlertDto): string {
  if (alert.kind === 'port-scan-burst') {
    return `${Math.round(alert.metricValue)} targets`;
  }
  return formatBytesPerSec(alert.metricValue);
}

function resolveAlertTargetNode(alert: AnomalyAlertDto): SelectedNodeRef {
  if (alert.remoteIp) {
    return { kind: 'remote', id: alert.remoteIp, hostId: alert.hostId };
  }
  if (alert.pid !== null) {
    return { kind: 'process', id: String(alert.pid), hostId: alert.hostId };
  }
  return { kind: 'core', id: alert.hostId, hostId: alert.hostId };
}

/**
 * SF-styled popover/drawer panel listing header-only anomaly alerts (`AnomalyAlertDto[]`)
 * with severity/kind badges, unread markers, one-click "노드 추적" warp,
 * "무시 (Mute)" target whitelisting, "모두 확인", and "비우기" controls.
 */
export function AnomalyAlertCenter({
  open,
  alerts,
  mutedTargets,
  monitoringPaused = false,
  notificationsEnabled = true,
  onClose,
  onAcknowledgeAlert,
  onAcknowledgeAll,
  onClearAlerts,
  onMuteTarget,
  onUnmuteTarget,
  onTrackNode,
  onToggleMonitoringPaused,
  onToggleNotifications,
}: AnomalyAlertCenterProps): JSX.Element | null {
  const [severityFilter, setSeverityFilter] = useState<SeverityFilter>('all');

  const unreadCount = useMemo(() => {
    let count = 0;
    for (let i = 0; i < alerts.length; i += 1) {
      if (!alerts[i].acknowledged) count += 1;
    }
    return count;
  }, [alerts]);

  const filteredAlerts = useMemo(() => {
    if (severityFilter === 'all') return alerts;
    return alerts.filter((a) => a.severity === severityFilter);
  }, [alerts, severityFilter]);

  if (!open) {
    return null;
  }

  return (
    <aside
      aria-label="이상 징후 경보 센터"
      className="pointer-events-auto w-[360px] sm:w-[410px] max-w-[calc(100vw-2rem)] max-h-[74vh] flex flex-col rounded-2xl bg-slate-950/85 backdrop-blur-md border border-cyan-500/30 shadow-[0_0_32px_rgba(0,240,255,0.16)] overflow-hidden"
    >
      {/* Header */}
      <div className="flex items-center justify-between gap-2 px-3.5 py-2.5 border-b border-cyan-500/20 bg-slate-950/70">
        <div className="flex items-center gap-2 min-w-0">
          <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-rose-400/45 bg-rose-500/15 text-rose-300">
            <ShieldAlert className="h-4 w-4" />
          </span>
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <span className="font-mono text-xs font-bold tracking-wider text-cyan-100 truncate">
                이상 징후 경보 센터
              </span>
              {unreadCount > 0 && (
                <span className="inline-flex items-center gap-1 rounded-full border border-rose-400/60 bg-rose-500/25 px-1.5 py-0 font-mono text-[10px] font-bold tabular-nums text-rose-100">
                  <span className="h-1.5 w-1.5 rounded-full bg-rose-400 animate-pulse" />
                  {unreadCount}
                </span>
              )}
            </div>
            <p className="text-[10px] text-slate-400 truncate">
              Header-Only 실시간 텔레메트리 감시 (최근 100건)
            </p>
          </div>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          {onToggleNotifications && (
            <button
              type="button"
              onClick={onToggleNotifications}
              title={notificationsEnabled ? '데스크톱 알림 끄기' : '데스크톱 알림 켜기'}
              aria-label={notificationsEnabled ? '데스크톱 알림 끄기' : '데스크톱 알림 켜기'}
              className={`rounded-lg border p-1.5 transition ${
                notificationsEnabled
                  ? 'border-cyan-500/40 bg-cyan-500/15 text-cyan-200 hover:bg-cyan-500/25'
                  : 'border-slate-700/80 bg-slate-900/70 text-slate-400 hover:text-slate-200'
              }`}
            >
              {notificationsEnabled ? <Bell className="h-3.5 w-3.5" /> : <BellOff className="h-3.5 w-3.5" />}
            </button>
          )}
          {onToggleMonitoringPaused && (
            <button
              type="button"
              onClick={onToggleMonitoringPaused}
              title={monitoringPaused ? '이상 징후 감시 재개' : '이상 징후 감시 일시중지'}
              aria-label={monitoringPaused ? '이상 징후 감시 재개' : '이상 징후 감시 일시중지'}
              className={`rounded-lg border p-1.5 transition ${
                monitoringPaused
                  ? 'border-amber-400/50 bg-amber-500/15 text-amber-200 hover:bg-amber-500/25'
                  : 'border-emerald-500/35 bg-emerald-500/10 text-emerald-200 hover:bg-emerald-500/20'
              }`}
            >
              {monitoringPaused ? (
                <PlayCircle className="h-3.5 w-3.5" />
              ) : (
                <PauseCircle className="h-3.5 w-3.5" />
              )}
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            aria-label="경보 센터 닫기"
            className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-800/80 hover:text-cyan-200 transition"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>

      {/* Filter & Bulk Action Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 border-b border-slate-800/80 bg-slate-900/50">
        <div className="inline-flex items-center rounded-lg border border-slate-800 bg-slate-950/70 p-0.5">
          {(
            [
              { id: 'all', label: `전체 (${alerts.length})` },
              { id: 'critical', label: '위험' },
              { id: 'warning', label: '주의' },
            ] as const
          ).map((tab) => {
            const active = severityFilter === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setSeverityFilter(tab.id)}
                className={`rounded-md px-2 py-1 font-mono text-[10px] font-semibold transition ${
                  active
                    ? 'bg-cyan-500/20 text-cyan-100 border border-cyan-400/45'
                    : 'text-slate-400 hover:text-slate-200 border border-transparent'
                }`}
              >
                {tab.label}
              </button>
            );
          })}
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            disabled={unreadCount === 0}
            onClick={onAcknowledgeAll}
            className="inline-flex items-center gap-1 rounded-lg border border-cyan-500/35 bg-cyan-500/10 px-2 py-1 text-[11px] font-semibold text-cyan-200 transition hover:bg-cyan-500/20 disabled:opacity-40 disabled:pointer-events-none"
          >
            <CheckCheck className="h-3.5 w-3.5" />
            <span>모두 확인</span>
          </button>
          <button
            type="button"
            disabled={alerts.length === 0}
            onClick={onClearAlerts}
            className="inline-flex items-center gap-1 rounded-lg border border-rose-500/35 bg-rose-500/10 px-2 py-1 text-[11px] font-semibold text-rose-200 transition hover:bg-rose-500/20 disabled:opacity-40 disabled:pointer-events-none"
          >
            <Trash2 className="h-3.5 w-3.5" />
            <span>비우기</span>
          </button>
        </div>
      </div>

      {/* Muted Targets Whitelist Strip */}
      {mutedTargets.length > 0 && (
        <div className="px-3 py-2 border-b border-slate-800/80 bg-slate-950/60 space-y-1.5">
          <div className="flex items-center gap-1.5 font-mono text-[10px] text-slate-400">
            <VolumeX className="h-3 w-3 text-amber-300" />
            <span>무시된 대상 ({mutedTargets.length}) — 클릭하여 해제</span>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {mutedTargets.map((target) => (
              <button
                key={target}
                type="button"
                onClick={() => onUnmuteTarget(target)}
                title={`${target} 무시 해제`}
                className="inline-flex items-center gap-1 rounded-full border border-amber-400/35 bg-amber-500/10 px-2 py-0.5 font-mono text-[10px] text-amber-200 transition hover:border-amber-300/70 hover:bg-amber-500/20"
              >
                <span>{target}</span>
                <X className="h-2.5 w-2.5" />
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Alerts Feed */}
      <div className="flex-1 min-h-0 overflow-y-auto cosmos-scrollbar p-3 space-y-2.5">
        {filteredAlerts.length === 0 ? (
          <div className="rounded-xl border border-slate-800/90 bg-slate-900/50 p-5 text-center space-y-2">
            <div className="mx-auto flex h-10 w-10 items-center justify-center rounded-full border border-emerald-400/35 bg-emerald-500/10 text-emerald-300">
              <Radar className="h-5 w-5" />
            </div>
            <div className="text-xs font-semibold text-slate-200">
              {alerts.length === 0 ? '탐지된 이상 징후가 없습니다' : '해당 심각도의 경보가 없습니다'}
            </div>
            <p className="text-[11px] leading-relaxed text-slate-400">
              트래픽 급증, 포트 스캔 버스트, 신규 외부 아웃바운드 연결을 헤더 메타데이터 기준으로 실시간 감시 중입니다.
            </p>
          </div>
        ) : (
          filteredAlerts.map((alert) => {
            const sevMeta = getSeverityMeta(alert.severity);
            const kindMeta = getKindMeta(alert.kind);
            const muteTarget = getAnomalyMuteTarget(alert);
            const targetRef = resolveAlertTargetNode(alert);

            return (
              <div
                key={alert.id}
                onClick={() => {
                  if (!alert.acknowledged && onAcknowledgeAlert) {
                    onAcknowledgeAlert(alert.id);
                  }
                }}
                className={`relative rounded-xl border p-2.5 pl-3.5 transition ${
                  alert.acknowledged
                    ? 'border-slate-800/80 bg-slate-900/45 opacity-80'
                    : alert.severity === 'critical'
                      ? 'border-rose-500/45 bg-rose-950/20 shadow-[0_0_16px_rgba(244,63,94,0.14)]'
                      : 'border-amber-500/40 bg-amber-950/15 shadow-[0_0_14px_rgba(251,191,36,0.1)]'
                }`}
              >
                {/* Unread Accent Bar */}
                {!alert.acknowledged && (
                  <span
                    aria-hidden="true"
                    className={`absolute left-1 top-2.5 bottom-2.5 w-1 rounded-full ${
                      alert.severity === 'critical'
                        ? 'bg-rose-400 shadow-[0_0_8px_#fb7185]'
                        : 'bg-amber-400 shadow-[0_0_8px_#fbbf24]'
                    }`}
                  />
                )}

                {/* Top Meta Row */}
                <div className="flex items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                    {!alert.acknowledged && (
                      <span
                        title="미확인 경보"
                        className={`h-2 w-2 shrink-0 rounded-full ${
                          alert.severity === 'critical' ? 'bg-rose-400 animate-pulse' : 'bg-amber-400'
                        }`}
                      />
                    )}
                    <span
                      className={`inline-flex items-center gap-1 rounded border px-1.5 py-0 font-mono text-[9px] font-bold ${sevMeta.badgeClass}`}
                    >
                      {sevMeta.icon}
                      {sevMeta.label}
                    </span>
                    <span
                      className={`inline-flex items-center gap-1 rounded border px-1.5 py-0 font-mono text-[9px] font-semibold ${kindMeta.badgeClass}`}
                    >
                      {kindMeta.icon}
                      {kindMeta.label}
                    </span>
                  </div>

                  <span className="shrink-0 font-mono text-[10px] tabular-nums text-slate-400">
                    {formatClockTime(alert.timestampMs)}
                  </span>
                </div>

                {/* Title & Reason */}
                <div className="mt-1.5 space-y-1">
                  <div className="text-xs font-bold text-slate-100 leading-snug">{alert.title}</div>
                  <p className="text-[11px] leading-relaxed text-slate-300/90">{alert.reason}</p>
                </div>

                {/* Target & Metric Chips */}
                <div className="mt-2 flex flex-wrap items-center gap-1.5 font-mono text-[10px]">
                  <span className="rounded border border-slate-700/80 bg-slate-900/80 px-1.5 py-0.5 text-slate-300">
                    {alert.hostLabel}
                  </span>
                  {alert.processName && (
                    <span className="rounded border border-blue-500/35 bg-blue-500/10 px-1.5 py-0.5 text-blue-200">
                      {alert.processName}
                      {alert.pid !== null ? ` #${alert.pid}` : ''}
                    </span>
                  )}
                  {alert.remoteIp && (
                    <span className="rounded border border-cyan-500/35 bg-cyan-500/10 px-1.5 py-0.5 text-cyan-200 truncate max-w-[180px]">
                      {alert.hostname ?? alert.remoteIp}
                    </span>
                  )}
                  <span className="ml-auto rounded border border-slate-700/70 bg-slate-950/80 px-1.5 py-0.5 tabular-nums text-slate-200">
                    {formatAlertMetric(alert)}
                  </span>
                </div>

                {/* Action Buttons */}
                <div className="mt-2.5 flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      if (!alert.acknowledged && onAcknowledgeAlert) {
                        onAcknowledgeAlert(alert.id);
                      }
                      onTrackNode(targetRef, alert);
                    }}
                    className="flex-1 inline-flex items-center justify-center gap-1.5 rounded-lg border border-cyan-400/55 bg-cyan-500/15 px-2.5 py-1.5 text-[11px] font-semibold text-cyan-100 transition hover:border-cyan-300/80 hover:bg-cyan-500/25"
                  >
                    <Crosshair className="h-3.5 w-3.5 text-cyan-300" />
                    <span>노드 추적</span>
                  </button>

                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onMuteTarget(muteTarget, alert);
                    }}
                    title={`${muteTarget} 대상 경보 무시 (Mute)`}
                    className="inline-flex items-center justify-center gap-1 rounded-lg border border-slate-700/85 bg-slate-900/75 px-2.5 py-1.5 text-[11px] font-medium text-slate-300 transition hover:border-amber-400/55 hover:bg-amber-500/15 hover:text-amber-100"
                  >
                    <VolumeX className="h-3.5 w-3.5" />
                    <span>무시 (Mute)</span>
                  </button>
                </div>
              </div>
            );
          })
        )}
      </div>
    </aside>
  );
}
