import { useCallback, useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { open } from '@tauri-apps/plugin-dialog';
import {
  Bell,
  Check,
  FolderOpen,
  HardDriveDownload,
  LayoutGrid,
  RotateCcw,
  Settings,
  Sparkles,
  VolumeX,
  X,
} from 'lucide-react';
import type { FileConflictPolicy } from '../types/fileTransfer';
import { useFileTransferStore } from '../store/useFileTransferStore';
import { usePrismStore } from '../store/usePrismStore';
import { useSettingsStore } from '../store/useSettingsStore';

type SettingsTab = 'visual' | 'transfer' | 'hud' | 'background';

const BLOOM_INTENSITY_OPTIONS = [
  { value: 0.5, label: '낮음', sub: '0.5x' },
  { value: 1.0, label: '보통', sub: '1.0x' },
  { value: 1.5, label: '강함', sub: '1.5x' },
] as const;

const MAX_DPR_OPTIONS = [
  { value: 1, label: '1.0x', sub: '절전' },
  { value: 1.5, label: '1.5x', sub: '균형' },
  { value: 2, label: '2.0x', sub: '선명' },
] as const;

const CINEMATIC_IDLE_OPTIONS = [
  { value: 6, label: '6초' },
  { value: 12, label: '12초' },
  { value: 20, label: '20초' },
  { value: 30, label: '30초' },
] as const;

const BROWSER_MOCK_DEFAULT_DIR = 'C:\\Users\\Demo\\Downloads\\NetworkPrism\\default';

function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

interface ToggleSwitchProps {
  checked: boolean;
  onChange: (next: boolean) => void;
  ariaLabel: string;
}

function ToggleSwitch({ checked, onChange, ariaLabel }: ToggleSwitchProps): JSX.Element {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      onClick={() => onChange(!checked)}
      className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition-colors ${
        checked
          ? 'border-cyan-400/70 bg-cyan-500/30 shadow-[0_0_12px_rgba(0,240,255,0.28)]'
          : 'border-slate-700 bg-slate-900/90'
      }`}
    >
      <span
        className={`inline-block h-4 w-4 rounded-full transition-transform ${
          checked
            ? 'translate-x-5 bg-cyan-300 shadow-[0_0_8px_#22d3ee]'
            : 'translate-x-1 bg-slate-500'
        }`}
      />
    </button>
  );
}

export function SettingsModal(): JSX.Element | null {
  const settingsOpen = useSettingsStore((s) => s.settingsOpen);
  const setSettingsOpen = useSettingsStore((s) => s.setSettingsOpen);

  const bloomEnabled = useSettingsStore((s) => s.bloomEnabled);
  const bloomIntensity = useSettingsStore((s) => s.bloomIntensity);
  const maxDpr = useSettingsStore((s) => s.maxDpr);
  const keepFpsWhenUnfocused = useSettingsStore((s) => s.keepFpsWhenUnfocused);
  const transferVfxEnabled = useSettingsStore((s) => s.transferVfxEnabled);

  const cinematicAutoHide = useSettingsStore((s) => s.cinematicAutoHide);
  const cinematicIdleSec = useSettingsStore((s) => s.cinematicIdleSec);
  const panelPositions = useSettingsStore((s) => s.panelPositions);
  const panelSizes = useSettingsStore((s) => s.panelSizes);

  const defaultConflictPolicy = useSettingsStore((s) => s.defaultConflictPolicy);
  const autoUniverseOnTransfer = useSettingsStore((s) => s.autoUniverseOnTransfer);
  const minimizeToTrayOnClose = useSettingsStore((s) => s.minimizeToTrayOnClose);
  const anomalyNotificationsEnabled = useSettingsStore((s) => s.anomalyNotificationsEnabled);

  const setBloomEnabled = useSettingsStore((s) => s.setBloomEnabled);
  const setBloomIntensity = useSettingsStore((s) => s.setBloomIntensity);
  const setMaxDpr = useSettingsStore((s) => s.setMaxDpr);
  const setKeepFpsWhenUnfocused = useSettingsStore((s) => s.setKeepFpsWhenUnfocused);
  const setTransferVfxEnabled = useSettingsStore((s) => s.setTransferVfxEnabled);
  const setCinematicAutoHide = useSettingsStore((s) => s.setCinematicAutoHide);
  const setCinematicIdleSec = useSettingsStore((s) => s.setCinematicIdleSec);
  const resetPanelPositions = useSettingsStore((s) => s.resetPanelPositions);
  const setDefaultConflictPolicy = useSettingsStore((s) => s.setDefaultConflictPolicy);
  const setAutoUniverseOnTransfer = useSettingsStore((s) => s.setAutoUniverseOnTransfer);
  const setMinimizeToTrayOnClose = useSettingsStore((s) => s.setMinimizeToTrayOnClose);
  const setAnomalyNotificationsEnabled = useSettingsStore((s) => s.setAnomalyNotificationsEnabled);
  const resetAllSettings = useSettingsStore((s) => s.resetAllSettings);

  const mutedAnomalyTargets = usePrismStore((s) => s.mutedAnomalyTargets);
  const monitoringPaused = usePrismStore((s) => s.monitoringPaused);
  const setMonitoringPaused = usePrismStore((s) => s.setMonitoringPaused);
  const unmuteAnomalyTarget = usePrismStore((s) => s.unmuteAnomalyTarget);
  const syncBackgroundSettings = usePrismStore((s) => s.syncBackgroundSettings);

  const [activeTab, setActiveTab] = useState<SettingsTab>('visual');
  const [downloadDir, setDownloadDir] = useState<string>('');
  const [downloadDirLoading, setDownloadDirLoading] = useState(false);
  const [downloadDirBusy, setDownloadDirBusy] = useState(false);
  const [resetDownloadDirToo, setResetDownloadDirToo] = useState(true);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Keep file transfer store conflict policy synchronized with persisted default setting
  useEffect(() => {
    useFileTransferStore.getState().setConflictPolicy(defaultConflictPolicy);
  }, [defaultConflictPolicy]);

  const loadDefaultDownloadDir = useCallback(async () => {
    setDownloadDirLoading(true);
    try {
      if (!isTauriRuntime()) {
        setDownloadDir((prev) => prev || BROWSER_MOCK_DEFAULT_DIR);
        return;
      }
      const dir = await invoke<string>('get_default_download_dir', { hostId: 'default' });
      setDownloadDir(dir);
    } catch (err) {
      setErrorMsg(
        `기본 다운로드 경로 조회 실패: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      setDownloadDirLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!settingsOpen) {
      setStatusMsg(null);
      setErrorMsg(null);
      return;
    }

    void loadDefaultDownloadDir();

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setSettingsOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [settingsOpen, setSettingsOpen, loadDefaultDownloadDir]);

  if (!settingsOpen) {
    return null;
  }

  const hasCustomPanelLayout =
    panelPositions.filterPanel !== null ||
    panelPositions.fileTransferDrawer !== null ||
    panelSizes.filterPanel !== null ||
    panelSizes.fileTransferDrawer !== null;

  const showSuccess = (msg: string) => {
    setErrorMsg(null);
    setStatusMsg(msg);
  };

  const handleSelectConflictPolicy = (policy: FileConflictPolicy) => {
    setDefaultConflictPolicy(policy);
    useFileTransferStore.getState().setConflictPolicy(policy);
  };

  const handleChangeDownloadDir = async () => {
    setErrorMsg(null);
    setStatusMsg(null);
    setDownloadDirBusy(true);
    try {
      if (!isTauriRuntime()) {
        const mockCustom = 'C:\\Users\\Demo\\Downloads\\PrismCustom';
        setDownloadDir(mockCustom);
        showSuccess('브라우저 미리보기 모드: 기본 다운로드 경로가 임시 변경되었습니다.');
        return;
      }

      const selected = await open({
        directory: true,
        multiple: false,
        title: '기본 다운로드 저장 폴더 선택',
        defaultPath: downloadDir || undefined,
      });
      if (!selected) return;
      const chosenDir = Array.isArray(selected) ? selected[0] : selected;
      if (!chosenDir) return;

      await invoke('set_default_download_dir', { dirPath: chosenDir });
      const refreshed = await invoke<string>('get_default_download_dir', { hostId: 'default' });
      setDownloadDir(refreshed);
      showSuccess('기본 다운로드 저장 폴더가 변경되었습니다.');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setDownloadDirBusy(false);
    }
  };

  const handleResetDownloadDir = async () => {
    setErrorMsg(null);
    setStatusMsg(null);
    setDownloadDirBusy(true);
    try {
      if (!isTauriRuntime()) {
        setDownloadDir(BROWSER_MOCK_DEFAULT_DIR);
        showSuccess('기본 다운로드 경로(Downloads\\NetworkPrism\\<호스트>)로 복원되었습니다.');
        return;
      }

      await invoke('set_default_download_dir', { dirPath: '' });
      const refreshed = await invoke<string>('get_default_download_dir', { hostId: 'default' });
      setDownloadDir(refreshed);
      showSuccess('기본 다운로드 경로(Downloads\\NetworkPrism\\<호스트>)로 복원되었습니다.');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setDownloadDirBusy(false);
    }
  };

  const handleResetPanelPositions = () => {
    resetPanelPositions();
    showSuccess('HUD 패널의 위치와 크기가 기본값으로 복원되었습니다.');
  };

  const handleResetAllSettings = async () => {
    setErrorMsg(null);
    setStatusMsg(null);
    resetAllSettings();
    useFileTransferStore.getState().setConflictPolicy('rename');
    void syncBackgroundSettings(true, true);

    if (resetDownloadDirToo) {
      setDownloadDirBusy(true);
      try {
        if (!isTauriRuntime()) {
          setDownloadDir(BROWSER_MOCK_DEFAULT_DIR);
        } else {
          await invoke('set_default_download_dir', { dirPath: '' });
          const refreshed = await invoke<string>('get_default_download_dir', {
            hostId: 'default',
          });
          setDownloadDir(refreshed);
        }
        showSuccess('모든 설정과 기본 다운로드 저장 경로가 기본값으로 복원되었습니다.');
      } catch (err) {
        setErrorMsg(
          `설정은 초기화되었으나 다운로드 경로 복원 실패: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      } finally {
        setDownloadDirBusy(false);
      }
      return;
    }

    showSuccess('모든 앱 설정이 기본값으로 복원되었습니다.');
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Network Prism 설정"
      onClick={() => setSettingsOpen(false)}
      onWheel={(e) => e.stopPropagation()}
      className="pointer-events-auto fixed inset-0 z-50 flex items-center justify-center bg-slate-950/75 backdrop-blur-sm p-3 sm:p-4"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        onWheel={(e) => e.stopPropagation()}
        className="w-full max-w-2xl max-h-[82vh] flex flex-col rounded-2xl border border-cyan-500/30 bg-slate-950/90 backdrop-blur-xl shadow-[0_0_45px_rgba(0,240,255,0.2)] overflow-hidden"
      >
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-3.5 border-b border-cyan-500/20 bg-slate-900/60 shrink-0">
          <div className="flex items-center gap-2.5">
            <span className="flex h-8 w-8 items-center justify-center rounded-xl border border-cyan-400/50 bg-cyan-500/15 text-cyan-300">
              <Settings className="h-4 w-4" />
            </span>
            <div>
              <h2 className="font-mono text-sm font-bold tracking-wider text-cyan-100 uppercase">
                System Settings
              </h2>
              <p className="text-[11px] text-slate-400">
                3D 우주 렌더링, 파일 전송, HUD 레이아웃 환경을 구성합니다.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setSettingsOpen(false)}
            aria-label="설정 닫기"
            className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-800 hover:text-cyan-200 transition"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Tab Bar */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-1.5 px-5 py-2.5 border-b border-slate-800/80 bg-slate-950/70 shrink-0">
          <button
            type="button"
            onClick={() => setActiveTab('visual')}
            className={`flex items-center justify-center gap-1.5 rounded-lg border px-2.5 py-2 font-mono text-[11px] font-semibold transition ${
              activeTab === 'visual'
                ? 'border-cyan-400/60 bg-cyan-500/15 text-cyan-100 shadow-[0_0_12px_rgba(0,240,255,0.16)]'
                : 'border-transparent bg-slate-900/50 text-slate-400 hover:text-slate-200 hover:bg-slate-900'
            }`}
          >
            <Sparkles className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate">시각화 & 성능</span>
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('transfer')}
            className={`flex items-center justify-center gap-1.5 rounded-lg border px-2.5 py-2 font-mono text-[11px] font-semibold transition ${
              activeTab === 'transfer'
                ? 'border-cyan-400/60 bg-cyan-500/15 text-cyan-100 shadow-[0_0_12px_rgba(0,240,255,0.16)]'
                : 'border-transparent bg-slate-900/50 text-slate-400 hover:text-slate-200 hover:bg-slate-900'
            }`}
          >
            <HardDriveDownload className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate">파일 전송</span>
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('hud')}
            className={`flex items-center justify-center gap-1.5 rounded-lg border px-2.5 py-2 font-mono text-[11px] font-semibold transition ${
              activeTab === 'hud'
                ? 'border-cyan-400/60 bg-cyan-500/15 text-cyan-100 shadow-[0_0_12px_rgba(0,240,255,0.16)]'
                : 'border-transparent bg-slate-900/50 text-slate-400 hover:text-slate-200 hover:bg-slate-900'
            }`}
          >
            <LayoutGrid className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate">HUD & 레이아웃</span>
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('background')}
            className={`flex items-center justify-center gap-1.5 rounded-lg border px-2.5 py-2 font-mono text-[11px] font-semibold transition ${
              activeTab === 'background'
                ? 'border-cyan-400/60 bg-cyan-500/15 text-cyan-100 shadow-[0_0_12px_rgba(0,240,255,0.16)]'
                : 'border-transparent bg-slate-900/50 text-slate-400 hover:text-slate-200 hover:bg-slate-900'
            }`}
          >
            <Bell className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate">백그라운드 & 알림</span>
          </button>
        </div>

        {/* Inline Feedback Banners */}
        {(errorMsg || statusMsg) && (
          <div className="px-5 pt-3 space-y-2 shrink-0">
            {errorMsg && (
              <div className="rounded-xl border border-rose-500/50 bg-rose-950/50 px-3.5 py-2 text-xs text-rose-200">
                {errorMsg}
              </div>
            )}
            {statusMsg && (
              <div className="flex items-center gap-2 rounded-xl border border-emerald-500/50 bg-emerald-950/50 px-3.5 py-2 text-xs text-emerald-200">
                <Check className="h-3.5 w-3.5 shrink-0 text-emerald-300" />
                <span>{statusMsg}</span>
              </div>
            )}
          </div>
        )}

        {/* Scrollable Body */}
        <div className="flex-1 min-h-0 overflow-y-auto cosmos-scrollbar p-5 space-y-4">
          {activeTab === 'visual' && (
            <>
              {/* Bloom Glow */}
              <div className="rounded-xl border border-slate-800/90 bg-slate-900/55 p-4 space-y-3">
                <div className="flex items-center justify-between gap-4">
                  <div>
                    <div className="font-mono text-xs font-semibold text-cyan-100">
                      Bloom 네온 글로우
                    </div>
                    <p className="text-[11px] text-slate-400 mt-0.5">
                      항성 코어, 패킷 광자, 워프 도관의 HDR 네온 발광 후처리를 적용합니다.
                    </p>
                  </div>
                  <ToggleSwitch
                    checked={bloomEnabled}
                    onChange={setBloomEnabled}
                    ariaLabel="Bloom 네온 글로우 전환"
                  />
                </div>

                <div
                  className={`pt-2 border-t border-slate-800/80 transition-opacity ${
                    bloomEnabled ? 'opacity-100' : 'opacity-45 pointer-events-none'
                  }`}
                >
                  <div className="font-mono text-[10px] uppercase tracking-wider text-slate-400 mb-2">
                    Bloom 강도
                  </div>
                  <div className="grid grid-cols-3 gap-2">
                    {BLOOM_INTENSITY_OPTIONS.map((opt) => {
                      const active = bloomIntensity === opt.value;
                      return (
                        <button
                          key={opt.value}
                          type="button"
                          disabled={!bloomEnabled}
                          onClick={() => setBloomIntensity(opt.value)}
                          className={`rounded-lg border px-3 py-2 font-mono text-xs font-semibold transition ${
                            active
                              ? 'border-cyan-400/70 bg-cyan-500/20 text-cyan-100 shadow-[0_0_10px_rgba(0,240,255,0.2)]'
                              : 'border-slate-800 bg-slate-950/70 text-slate-400 hover:border-slate-700 hover:text-slate-200'
                          }`}
                        >
                          <span>{opt.label}</span>{' '}
                          <span className="text-[10px] opacity-80">{opt.sub}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>

              {/* Max DPR */}
              <div className="rounded-xl border border-slate-800/90 bg-slate-900/55 p-4 space-y-2.5">
                <div>
                  <div className="font-mono text-xs font-semibold text-cyan-100">
                    최대 해상도 스케일 (DPR)
                  </div>
                  <p className="text-[11px] text-slate-400 mt-0.5">
                    고해상도(HiDPI) 모니터에서 3D 캔버스 렌더링 배율 상한을 조절합니다.
                  </p>
                </div>
                <div className="grid grid-cols-3 gap-2">
                  {MAX_DPR_OPTIONS.map((opt) => {
                    const active = maxDpr === opt.value;
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        onClick={() => setMaxDpr(opt.value)}
                        className={`rounded-lg border px-3 py-2 font-mono text-xs font-semibold transition ${
                          active
                            ? 'border-cyan-400/70 bg-cyan-500/20 text-cyan-100 shadow-[0_0_10px_rgba(0,240,255,0.2)]'
                            : 'border-slate-800 bg-slate-950/70 text-slate-400 hover:border-slate-700 hover:text-slate-200'
                        }`}
                      >
                        <span>{opt.label}</span>{' '}
                        <span className="text-[10px] opacity-80">{opt.sub}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Keep 60fps When Unfocused */}
              <div className="rounded-xl border border-slate-800/90 bg-slate-900/55 p-4">
                <div className="flex items-center justify-between gap-4">
                  <div>
                    <div className="font-mono text-xs font-semibold text-cyan-100">
                      포커스 해제 시 60fps 유지
                    </div>
                    <p className="text-[11px] text-slate-400 mt-0.5">
                      ON: 다른 창 사용 중에도 백그라운드 60fps 유지 · OFF: 창 비활성 시 3D 렌더
                      절전 모드 (작업 표시줄 최소화 시 항상 자동 일시정지)
                    </p>
                  </div>
                  <ToggleSwitch
                    checked={keepFpsWhenUnfocused}
                    onChange={setKeepFpsWhenUnfocused}
                    ariaLabel="포커스 해제 시 60fps 유지 전환"
                  />
                </div>
              </div>

              {/* 3D File Transfer Warp VFX */}
              <div className="rounded-xl border border-slate-800/90 bg-slate-900/55 p-4">
                <div className="flex items-center justify-between gap-4">
                  <div>
                    <div className="font-mono text-xs font-semibold text-cyan-100">
                      3D 파일 전송 워프 VFX
                    </div>
                    <p className="text-[11px] text-slate-400 mt-0.5">
                      원격 파일 업로드/다운로드 시 워프 도관 강화, 카고 광자, 진행률 링, 완료
                      충격파 연출을 일괄 제어합니다.
                    </p>
                  </div>
                  <ToggleSwitch
                    checked={transferVfxEnabled}
                    onChange={setTransferVfxEnabled}
                    ariaLabel="3D 파일 전송 워프 VFX 전환"
                  />
                </div>
              </div>
            </>
          )}

          {activeTab === 'transfer' && (
            <>
              {/* Default Download Directory */}
              <div className="rounded-xl border border-slate-800/90 bg-slate-900/55 p-4 space-y-3">
                <div>
                  <div className="font-mono text-xs font-semibold text-cyan-100">
                    기본 다운로드 저장 폴더
                  </div>
                  <p className="text-[11px] text-slate-400 mt-0.5">
                    원격 파일 다운로드 시 기본으로 열리는 저장 경로입니다. 기본 경로로 복원하면{' '}
                    <span className="font-mono text-slate-300">
                      Downloads\NetworkPrism\&lt;호스트&gt;
                    </span>
                    를 사용합니다.
                  </p>
                </div>

                <div className="rounded-lg border border-slate-800 bg-slate-950/85 px-3 py-2 font-mono text-[11px] text-cyan-100 break-all">
                  {downloadDirLoading
                    ? '경로 조회 중...'
                    : downloadDir || 'Downloads\\NetworkPrism\\<호스트>'}
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={downloadDirBusy}
                    onClick={() => void handleChangeDownloadDir()}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-cyan-400/55 bg-cyan-500/15 px-3 py-1.5 font-mono text-[11px] font-semibold text-cyan-100 hover:bg-cyan-500/25 disabled:opacity-50 transition"
                  >
                    <FolderOpen className="h-3.5 w-3.5" />
                    <span>폴더 변경</span>
                  </button>
                  <button
                    type="button"
                    disabled={downloadDirBusy}
                    onClick={() => void handleResetDownloadDir()}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-900/80 px-3 py-1.5 font-mono text-[11px] font-semibold text-slate-200 hover:border-cyan-400/50 hover:text-cyan-100 disabled:opacity-50 transition"
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    <span>기본 경로로 복원</span>
                  </button>
                </div>
              </div>

              {/* Default File Conflict Policy */}
              <div className="rounded-xl border border-slate-800/90 bg-slate-900/55 p-4 space-y-2.5">
                <div>
                  <div className="font-mono text-xs font-semibold text-cyan-100">
                    기본 파일 충돌 처리
                  </div>
                  <p className="text-[11px] text-slate-400 mt-0.5">
                    동일한 이름의 파일이 이미 존재할 때 적용할 기본 정책입니다. 변경 즉시 파일
                    전송 패널에 반영됩니다.
                  </p>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => handleSelectConflictPolicy('rename')}
                    className={`rounded-lg border px-3 py-2 text-left transition ${
                      defaultConflictPolicy === 'rename'
                        ? 'border-cyan-400/70 bg-cyan-500/20 text-cyan-100 shadow-[0_0_10px_rgba(0,240,255,0.18)]'
                        : 'border-slate-800 bg-slate-950/70 text-slate-400 hover:border-slate-700 hover:text-slate-200'
                    }`}
                  >
                    <div className="font-mono text-xs font-semibold">자동 이름 변경</div>
                    <div className="text-[10px] opacity-80 mt-0.5">
                      기존 파일 보존 · 예: file (1).zip
                    </div>
                  </button>
                  <button
                    type="button"
                    onClick={() => handleSelectConflictPolicy('overwrite')}
                    className={`rounded-lg border px-3 py-2 text-left transition ${
                      defaultConflictPolicy === 'overwrite'
                        ? 'border-amber-400/70 bg-amber-500/20 text-amber-100 shadow-[0_0_10px_rgba(251,191,36,0.18)]'
                        : 'border-slate-800 bg-slate-950/70 text-slate-400 hover:border-slate-700 hover:text-slate-200'
                    }`}
                  >
                    <div className="font-mono text-xs font-semibold">덮어쓰기</div>
                    <div className="text-[10px] opacity-80 mt-0.5">
                      기존 파일을 새 전송 파일로 교체
                    </div>
                  </button>
                </div>
              </div>

              {/* Auto Universe View On Transfer */}
              <div className="rounded-xl border border-slate-800/90 bg-slate-900/55 p-4">
                <div className="flex items-center justify-between gap-4">
                  <div>
                    <div className="font-mono text-xs font-semibold text-cyan-100">
                      전송 시작 시 자동 UNIVERSE 뷰 전환
                    </div>
                    <p className="text-[11px] text-slate-400 mt-0.5">
                      OFF(기본): 현재 은하 시점을 유지하고 원클릭 워프 버튼을 제공합니다. ON: 파일
                      전송 시작 시 자동으로 우주 전체 뷰로 전환합니다.
                    </p>
                  </div>
                  <ToggleSwitch
                    checked={autoUniverseOnTransfer}
                    onChange={setAutoUniverseOnTransfer}
                    ariaLabel="전송 시작 시 자동 UNIVERSE 뷰 전환"
                  />
                </div>
              </div>
            </>
          )}

          {activeTab === 'hud' && (
            <>
              {/* Cinematic HUD Auto-Hide */}
              <div className="rounded-xl border border-slate-800/90 bg-slate-900/55 p-4 space-y-3">
                <div className="flex items-center justify-between gap-4">
                  <div>
                    <div className="font-mono text-xs font-semibold text-cyan-100">
                      시네마틱 HUD 자동 숨김
                    </div>
                    <p className="text-[11px] text-slate-400 mt-0.5">
                      시네마틱 모드에서 마우스·키보드 입력이 없을 때 HUD를 자동으로 숨깁니다.
                    </p>
                  </div>
                  <ToggleSwitch
                    checked={cinematicAutoHide}
                    onChange={setCinematicAutoHide}
                    ariaLabel="시네마틱 HUD 자동 숨김 전환"
                  />
                </div>

                <div
                  className={`pt-2 border-t border-slate-800/80 transition-opacity ${
                    cinematicAutoHide ? 'opacity-100' : 'opacity-45 pointer-events-none'
                  }`}
                >
                  <div className="font-mono text-[10px] uppercase tracking-wider text-slate-400 mb-2">
                    유휴 대기 시간
                  </div>
                  <div className="grid grid-cols-4 gap-2">
                    {CINEMATIC_IDLE_OPTIONS.map((opt) => {
                      const active = cinematicIdleSec === opt.value;
                      return (
                        <button
                          key={opt.value}
                          type="button"
                          disabled={!cinematicAutoHide}
                          onClick={() => setCinematicIdleSec(opt.value)}
                          className={`rounded-lg border px-2.5 py-2 font-mono text-xs font-semibold transition ${
                            active
                              ? 'border-cyan-400/70 bg-cyan-500/20 text-cyan-100 shadow-[0_0_10px_rgba(0,240,255,0.2)]'
                              : 'border-slate-800 bg-slate-950/70 text-slate-400 hover:border-slate-700 hover:text-slate-200'
                          }`}
                        >
                          {opt.label}
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>

              {/* Reset Panel Positions & Sizes */}
              <div className="rounded-xl border border-slate-800/90 bg-slate-900/55 p-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="min-w-0">
                    <div className="font-mono text-xs font-semibold text-cyan-100">
                      패널 위치 · 크기 초기화
                    </div>
                    <p className="text-[11px] text-slate-400 mt-0.5">
                      드래그로 이동하거나 크기를 조절한{' '}
                      <span className="text-slate-200">프리즘 필터 & 워프</span>,{' '}
                      <span className="text-slate-200">파일 탐색 & 전송</span> 패널을 기본 위치와
                      크기로 되돌립니다.
                    </p>
                  </div>
                  <button
                    type="button"
                    disabled={!hasCustomPanelLayout}
                    onClick={handleResetPanelPositions}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-cyan-400/55 bg-cyan-500/15 px-3 py-1.5 font-mono text-[11px] font-semibold text-cyan-100 hover:bg-cyan-500/25 disabled:border-slate-800 disabled:bg-slate-900/60 disabled:text-slate-500 transition shrink-0"
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    <span>
                      {hasCustomPanelLayout ? '패널 위치 · 크기 초기화' : '기본 레이아웃 유지 중'}
                    </span>
                  </button>
                </div>
              </div>

              {/* Reset All Settings */}
              <div className="rounded-xl border border-rose-500/30 bg-rose-950/15 p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="min-w-0">
                    <div className="font-mono text-xs font-semibold text-rose-200">
                      모든 설정 기본값 복원
                    </div>
                    <p className="text-[11px] text-slate-400 mt-0.5">
                      시각화, 성능, 파일 전송 정책, 시네마틱 HUD 및 패널 위치·크기를 모두 초기
                      상태로 되돌립니다.
                    </p>
                  </div>
                  <button
                    type="button"
                    disabled={downloadDirBusy}
                    onClick={() => void handleResetAllSettings()}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-rose-400/60 bg-rose-500/15 px-3 py-1.5 font-mono text-[11px] font-semibold text-rose-100 hover:bg-rose-500/25 disabled:opacity-50 transition shrink-0"
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    <span>모든 설정 기본값 복원</span>
                  </button>
                </div>

                <label className="flex items-center gap-2 text-[11px] text-slate-300 select-none cursor-pointer">
                  <input
                    type="checkbox"
                    checked={resetDownloadDirToo}
                    onChange={(e) => setResetDownloadDirToo(e.target.checked)}
                    className="h-3.5 w-3.5 rounded border-slate-600 bg-slate-950 text-cyan-400 focus:ring-cyan-400/50"
                  />
                  <span>기본 다운로드 저장 폴더도 함께 기본 경로로 복원</span>
                </label>
              </div>
            </>
          )}

          {activeTab === 'background' && (
            <>
              {/* Minimize To Tray On Close */}
              <div className="rounded-xl border border-slate-800/90 bg-slate-900/55 p-4">
                <div className="flex items-center justify-between gap-4">
                  <div>
                    <div className="font-mono text-xs font-semibold text-cyan-100">
                      닫기(X) 버튼 클릭 시 트레이로 최소화
                    </div>
                    <p className="text-[11px] text-slate-400 mt-0.5">
                      ON: 창 닫기 시 앱을 종료하지 않고 Windows 시스템 트레이로 숨겨 실시간 백그라운드
                      모니터링을 유지합니다. (완전 종료는 트레이 메뉴 사용)
                    </p>
                  </div>
                  <ToggleSwitch
                    checked={minimizeToTrayOnClose}
                    onChange={(next) => {
                      setMinimizeToTrayOnClose(next);
                      void syncBackgroundSettings(next, anomalyNotificationsEnabled);
                    }}
                    ariaLabel="닫기(X) 버튼 클릭 시 트레이로 최소화 전환"
                  />
                </div>
              </div>

              {/* Anomaly Notifications Enabled */}
              <div className="rounded-xl border border-slate-800/90 bg-slate-900/55 p-4">
                <div className="flex items-center justify-between gap-4">
                  <div>
                    <div className="font-mono text-xs font-semibold text-cyan-100">
                      비정상 네트워크 활동 알림
                    </div>
                    <p className="text-[11px] text-slate-400 mt-0.5">
                      트래픽 급증, 포트 스캔 버스트, 신규 외부 IP 대량 아웃바운드 탐지 시 Windows
                      토스트 알림 및 HUD 배너를 표시합니다.
                    </p>
                  </div>
                  <ToggleSwitch
                    checked={anomalyNotificationsEnabled}
                    onChange={(next) => {
                      setAnomalyNotificationsEnabled(next);
                      void syncBackgroundSettings(minimizeToTrayOnClose, next);
                    }}
                    ariaLabel="비정상 네트워크 활동 알림 전환"
                  />
                </div>
              </div>

              {/* Background Monitoring Pause */}
              <div className="rounded-xl border border-slate-800/90 bg-slate-900/55 p-4">
                <div className="flex items-center justify-between gap-4">
                  <div>
                    <div className="font-mono text-xs font-semibold text-cyan-100">
                      이상 징후 감시 일시정지
                    </div>
                    <p className="text-[11px] text-slate-400 mt-0.5">
                      백그라운드 이상 징후 탐지를 잠시 중단합니다. 기존 차단·필터·경보 이력은 그대로
                      유지됩니다.
                    </p>
                  </div>
                  <ToggleSwitch
                    checked={monitoringPaused}
                    onChange={(next) => {
                      void setMonitoringPaused(next);
                    }}
                    ariaLabel="이상 징후 감시 일시정지 전환"
                  />
                </div>
              </div>

              {/* Muted Targets Whitelist */}
              <div className="rounded-xl border border-slate-800/90 bg-slate-900/55 p-4 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5">
                    <VolumeX className="h-3.5 w-3.5 text-amber-300" />
                    <span className="font-mono text-xs font-semibold text-cyan-100">
                      무시된 이상 징후 대상 ({mutedAnomalyTargets.length})
                    </span>
                  </div>
                </div>
                <p className="text-[11px] text-slate-400">
                  경보 센터에서 &apos;무시 (Mute)&apos; 처리한 IP·프로세스·호스트 목록입니다. 클릭하면
                  무시를 해제하고 다시 감시합니다.
                </p>
                {mutedAnomalyTargets.length === 0 ? (
                  <div className="rounded-lg border border-slate-800/80 bg-slate-950/60 px-3 py-2.5 text-[11px] text-slate-500">
                    현재 무시된 대상이 없습니다.
                  </div>
                ) : (
                  <div className="flex flex-wrap gap-1.5">
                    {mutedAnomalyTargets.map((target) => (
                      <button
                        key={target}
                        type="button"
                        onClick={() => {
                          void unmuteAnomalyTarget(target);
                        }}
                        title={`${target} 무시 해제`}
                        className="inline-flex items-center gap-1.5 rounded-full border border-amber-400/40 bg-amber-500/12 px-2.5 py-1 font-mono text-[11px] text-amber-200 transition hover:border-amber-300/75 hover:bg-amber-500/20"
                      >
                        <span>{target}</span>
                        <X className="h-3 w-3" />
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between px-5 py-3 border-t border-slate-800/80 bg-slate-900/55 shrink-0">
          <span className="font-mono text-[10px] text-slate-500">
            설정은 변경 즉시 자동 저장됩니다 · ESC로 닫기
          </span>
          <button
            type="button"
            onClick={() => setSettingsOpen(false)}
            className="rounded-lg border border-cyan-400/50 bg-cyan-500/15 px-3.5 py-1.5 font-mono text-xs font-semibold text-cyan-100 hover:bg-cyan-500/25 transition"
          >
            완료
          </button>
        </div>
      </div>
    </div>
  );
}
