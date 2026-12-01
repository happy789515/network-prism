import type { CaptureHealth, ProtocolKind, SimulationPreset } from '../types/network';

export interface ProtocolMeta {
  kind: ProtocolKind;
  label: string;
  color: string;
  badgeClass: string;
  dotClass: string;
}

export const PROTOCOL_ORDER: readonly ProtocolKind[] = [
  'HTTPS',
  'TCP',
  'UDP',
  'DNS',
  'ICMP',
];

export const PROTOCOL_META: Record<ProtocolKind, ProtocolMeta> = {
  HTTPS: {
    kind: 'HTTPS',
    label: 'HTTPS',
    color: '#00F0FF',
    badgeClass: 'border-cyan-400/50 bg-cyan-500/15 text-cyan-200',
    dotClass: 'bg-[#00F0FF] shadow-[0_0_8px_#00F0FF]',
  },
  TCP: {
    kind: 'TCP',
    label: 'TCP',
    color: '#3B82F6',
    badgeClass: 'border-blue-400/50 bg-blue-500/15 text-blue-200',
    dotClass: 'bg-[#3B82F6] shadow-[0_0_8px_#3B82F6]',
  },
  UDP: {
    kind: 'UDP',
    label: 'UDP',
    color: '#D946EF',
    badgeClass: 'border-fuchsia-400/50 bg-fuchsia-500/15 text-fuchsia-200',
    dotClass: 'bg-[#D946EF] shadow-[0_0_8px_#D946EF]',
  },
  DNS: {
    kind: 'DNS',
    label: 'DNS',
    color: '#FACC15',
    badgeClass: 'border-yellow-400/50 bg-yellow-500/15 text-yellow-200',
    dotClass: 'bg-[#FACC15] shadow-[0_0_8px_#FACC15]',
  },
  ICMP: {
    kind: 'ICMP',
    label: 'ICMP',
    color: '#FF4D6D',
    badgeClass: 'border-rose-400/50 bg-rose-500/15 text-rose-200',
    dotClass: 'bg-[#FF4D6D] shadow-[0_0_8px_#FF4D6D]',
  },
};

export interface PresetMeta {
  id: SimulationPreset;
  label: string;
  subtitle: string;
  tooltip: string;
}

export const SIMULATION_PRESETS: readonly PresetMeta[] = [
  {
    id: 'idle-orbit',
    label: 'Idle Orbit',
    subtitle: '저부하 대기 궤도',
    tooltip: '백그라운드 DNS·Keep-Alive 위주의 조용한 궤도 흐름을 재현합니다.',
  },
  {
    id: 'daily-browsing',
    label: 'Daily Browsing',
    subtitle: '일반 웹·메신저 트래픽',
    tooltip: '브라우저·메신저·개발 도구의 균형 잡힌 일상 트래픽을 시뮬레이션합니다.',
  },
  {
    id: 'warp-download',
    label: 'Warp Download',
    subtitle: '고속 대용량 수신',
    tooltip: 'CDN·업데이터에서 대규모 인바운드 광자가 쏟아지는 워프 스트림입니다.',
  },
  {
    id: 'radar-sweep',
    label: 'Radar Sweep',
    subtitle: '다중 포트·서브넷 스캔',
    tooltip: '다수의 외계 별과 DNS/ICMP/TCP 탐색 빔이 순차적으로 방사됩니다.',
  },
  {
    id: 'supernova-stress',
    label: 'Supernova Stress',
    subtitle: '초고밀도 부하 테스트',
    tooltip: '최대 광자 풀과 다수 프로세스 위성으로 60fps 한계를 검증합니다.',
  },
];

export function formatBytesPerSec(bytesPerSec: number): string {
  const safe = Number.isFinite(bytesPerSec) && bytesPerSec > 0 ? bytesPerSec : 0;
  if (safe >= 1024 * 1024 * 1024) {
    return `${(safe / (1024 * 1024 * 1024)).toFixed(2)} GB/s`;
  }
  if (safe >= 1024 * 1024) {
    return `${(safe / (1024 * 1024)).toFixed(2)} MB/s`;
  }
  if (safe >= 1024) {
    return `${(safe / 1024).toFixed(1)} KB/s`;
  }
  return `${Math.round(safe)} B/s`;
}

export function formatTotalBytes(bytes: number): string {
  const safe = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  if (safe >= 1024 * 1024 * 1024) {
    return `${(safe / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }
  if (safe >= 1024 * 1024) {
    return `${(safe / (1024 * 1024)).toFixed(2)} MB`;
  }
  if (safe >= 1024) {
    return `${(safe / 1024).toFixed(1)} KB`;
  }
  return `${Math.round(safe)} B`;
}

export function formatPps(pps: number): string {
  const safe = Number.isFinite(pps) && pps > 0 ? pps : 0;
  if (safe >= 1000) {
    return `${(safe / 1000).toFixed(1)}k`;
  }
  return `${Math.round(safe)}`;
}

export function getHealthBadgeInfo(
  health: CaptureHealth,
  mode: 'simulation' | 'live',
): { label: string; pillClass: string; dotClass: string } {
  if (health === 'elevation-required') {
    return {
      label: '권한 필요',
      pillClass: 'border-amber-400/40 bg-amber-500/15 text-amber-200',
      dotClass: 'bg-amber-400 shadow-[0_0_8px_#fbbf24]',
    };
  }
  if (health === 'fallback-simulation') {
    return {
      label: '안전 폴백(시뮬레이션)',
      pillClass: 'border-amber-400/40 bg-amber-500/15 text-amber-200',
      dotClass: 'bg-amber-400 shadow-[0_0_8px_#fbbf24]',
    };
  }
  if (health === 'error') {
    return {
      label: '캡처 오류',
      pillClass: 'border-rose-400/40 bg-rose-500/15 text-rose-200',
      dotClass: 'bg-rose-400 shadow-[0_0_8px_#fb7185]',
    };
  }
  if (health === 'stopped') {
    return {
      label: '중지됨',
      pillClass: 'border-slate-400/30 bg-slate-500/15 text-slate-300',
      dotClass: 'bg-slate-400',
    };
  }
  if (mode === 'live') {
    return {
      label: '실시간 캡처 활성',
      pillClass: 'border-emerald-400/45 bg-emerald-500/15 text-emerald-200',
      dotClass: 'bg-emerald-400 shadow-[0_0_8px_#34d399]',
    };
  }
  return {
    label: '시뮬레이션 활성',
    pillClass: 'border-cyan-400/45 bg-cyan-500/15 text-cyan-200',
    dotClass: 'bg-cyan-400 shadow-[0_0_8px_#22d3ee]',
  };
}
