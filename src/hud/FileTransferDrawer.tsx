import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  Columns2,
  Download,
  GripVertical,
  HardDriveUpload,
  Info,
  Maximize2,
  Minimize2,
  PanelRight,
  X,
} from 'lucide-react';
import { LOCAL_HOST_ID, type HostInfoDto } from '../types/network';
import type {
  LocalDriveDto,
  RemoteFileEntryDto,
  UiConflictPolicy,
} from '../types/fileTransfer';
import { usePrismStore } from '../store/usePrismStore';
import {
  extractBaseName,
  isActiveStatus,
  useFileTransferStore,
} from '../store/useFileTransferStore';
import {
  FileTransferPane,
  type FileTransferPaneHandle,
  type InterPaneDragPayload,
} from './FileTransferPane';
import { RESIZE_EDGE_CURSOR, useDraggablePanel } from './useDraggablePanel';

const MIN_SPLIT_PERCENT = 30;
const MAX_SPLIT_PERCENT = 70;
const DEFAULT_SPLIT_PERCENT = 50;
const EMPTY_ENTRIES: RemoteFileEntryDto[] = [];
const EMPTY_DRIVES: LocalDriveDto[] = [];

function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  return target.isContentEditable;
}

export function FileTransferDrawer(): JSX.Element | null {
  const hosts = usePrismStore((s) => s.hosts);
  const setHostRegisterOpen = usePrismStore((s) => s.setHostRegisterOpen);
  const setMultiGalaxyDemo = usePrismStore((s) => s.setMultiGalaxyDemo);

  const drawerOpen = useFileTransferStore((s) => s.drawerOpen);
  const drawerMinimized = useFileTransferStore((s) => s.drawerMinimized);
  const targetHostId = useFileTransferStore((s) => s.targetHostId);
  const currentListing = useFileTransferStore((s) => s.currentListing);
  const listingLoading = useFileTransferStore((s) => s.listingLoading);
  const listingError = useFileTransferStore((s) => s.listingError);

  const localListing = useFileTransferStore((s) => s.localListing);
  const localLoading = useFileTransferStore((s) => s.localLoading);
  const localError = useFileTransferStore((s) => s.localError);

  const viewMode = useFileTransferStore((s) => s.viewMode);
  const activePane = useFileTransferStore((s) => s.activePane);
  const uiConflictPolicy = useFileTransferStore((s) => s.uiConflictPolicy);
  const skippedNotice = useFileTransferStore((s) => s.skippedNotice);
  const lastDownloadDir = useFileTransferStore((s) => s.lastDownloadDir);
  const transfers = useFileTransferStore((s) => s.transfers);
  const transferOrder = useFileTransferStore((s) => s.transferOrder);
  const actionError = useFileTransferStore((s) => s.actionError);

  const openDrawerForHost = useFileTransferStore((s) => s.openDrawerForHost);
  const closeDrawer = useFileTransferStore((s) => s.closeDrawer);
  const setDrawerMinimized = useFileTransferStore((s) => s.setDrawerMinimized);
  const setViewMode = useFileTransferStore((s) => s.setViewMode);
  const setActivePane = useFileTransferStore((s) => s.setActivePane);
  const setUiConflictPolicy = useFileTransferStore((s) => s.setUiConflictPolicy);
  const clearActionError = useFileTransferStore((s) => s.clearActionError);
  const clearSkippedNotice = useFileTransferStore((s) => s.clearSkippedNotice);

  const loadLocalDir = useFileTransferStore((s) => s.loadLocalDir);
  const refreshLocalDir = useFileTransferStore((s) => s.refreshLocalDir);
  const createLocalFolder = useFileTransferStore((s) => s.createLocalFolder);
  const renameLocalEntry = useFileTransferStore((s) => s.renameLocalEntry);
  const deleteLocalEntry = useFileTransferStore((s) => s.deleteLocalEntry);
  const openLocalFolder = useFileTransferStore((s) => s.openLocalFolder);

  const loadDir = useFileTransferStore((s) => s.loadDir);
  const refreshCurrentDir = useFileTransferStore((s) => s.refreshCurrentDir);
  const createFolder = useFileTransferStore((s) => s.createFolder);
  const pickAndUploadFiles = useFileTransferStore((s) => s.pickAndUploadFiles);
  const downloadFile = useFileTransferStore((s) => s.downloadFile);
  const downloadFiles = useFileTransferStore((s) => s.downloadFiles);
  const uploadSelectedLocalFiles = useFileTransferStore((s) => s.uploadSelectedLocalFiles);
  const downloadRemoteFilesToDir = useFileTransferStore((s) => s.downloadRemoteFilesToDir);

  const [selectedLocalEntries, setSelectedLocalEntries] = useState<RemoteFileEntryDto[]>([]);
  const [selectedRemoteEntries, setSelectedRemoteEntries] = useState<RemoteFileEntryDto[]>([]);
  const [dragPaths, setDragPaths] = useState<string[] | null>(null);
  const [interPaneDrag, setInterPaneDrag] = useState<InterPaneDragPayload | null>(null);
  const interPaneDragRef = useRef<InterPaneDragPayload | null>(null);

  const [splitPercent, setSplitPercent] = useState(DEFAULT_SPLIT_PERCENT);
  const [isSplitting, setIsSplitting] = useState(false);
  const splitContainerRef = useRef<HTMLDivElement | null>(null);
  const splitPointerIdRef = useRef<number | null>(null);

  const localPaneRef = useRef<FileTransferPaneHandle | null>(null);
  const remotePaneRef = useRef<FileTransferPaneHandle | null>(null);

  const {
    panelRef,
    isFloating,
    isDragging,
    isResizing,
    activeResizeEdge,
    panelStyle,
    dragHandleProps,
    getResizeHandleProps,
    bringToFront,
  } = useDraggablePanel('fileTransferDrawer', {
    minExpandedHeight: drawerMinimized ? 0 : 360,
    isCollapsed: drawerMinimized,
  });

  const remoteHosts = useMemo<HostInfoDto[]>(
    () => hosts.filter((h) => h.hostId !== LOCAL_HOST_ID),
    [hosts],
  );

  const targetHost = useMemo(
    () => remoteHosts.find((h) => h.hostId === targetHostId) ?? null,
    [remoteHosts, targetHostId],
  );

  const activeTransferCount = useMemo(() => {
    let count = 0;
    for (const id of transferOrder) {
      const job = transfers[id];
      if (job && isActiveStatus(job.status)) {
        count += 1;
      }
    }
    return count;
  }, [transfers, transferOrder]);

  const selectedLocalFiles = useMemo(
    () => selectedLocalEntries.filter((e) => !e.isDir),
    [selectedLocalEntries],
  );

  const selectedRemoteFiles = useMemo(
    () => selectedRemoteEntries.filter((e) => !e.isDir),
    [selectedRemoteEntries],
  );

  const handleLocalSelectionChange = useCallback((next: RemoteFileEntryDto[]) => {
    setSelectedLocalEntries((prev) => (prev.length === 0 && next.length === 0 ? prev : next));
  }, []);

  const handleRemoteSelectionChange = useCallback((next: RemoteFileEntryDto[]) => {
    setSelectedRemoteEntries((prev) => (prev.length === 0 && next.length === 0 ? prev : next));
  }, []);

  // Ensure local directory is loaded when drawer opens in dual mode
  useEffect(() => {
    if (drawerOpen && !drawerMinimized && viewMode === 'dual' && !localListing && !localLoading) {
      void loadLocalDir();
    }
  }, [drawerOpen, drawerMinimized, viewMode, localListing, localLoading, loadLocalDir]);

  // Listen to native Tauri OS file drag-and-drop over the app window
  useEffect(() => {
    if (!isTauriRuntime()) return;
    let active = true;
    let unlisten: (() => void) | null = null;

    void getCurrentWebview()
      .onDragDropEvent((event) => {
        if (!active) return;
        // Ignore OS overlay when dragging internally between Commander panes
        if (interPaneDragRef.current) return;

        const payload = event.payload;
        if (payload.type === 'enter') {
          setDragPaths(payload.paths);
        } else if (payload.type === 'leave') {
          setDragPaths(null);
        } else if (payload.type === 'drop') {
          const droppedPaths = payload.paths;
          setDragPaths(null);
          if (!droppedPaths || droppedPaths.length === 0) return;

          const ft = useFileTransferStore.getState();
          const curHosts = usePrismStore.getState().hosts.filter((h) => h.hostId !== LOCAL_HOST_ID);
          if (curHosts.length === 0) {
            return;
          }

          void (async () => {
            let hostId = ft.targetHostId;
            if (!hostId || !curHosts.some((h) => h.hostId === hostId)) {
              const preferred =
                curHosts.find((h) => h.health === 'connected' || h.health === 'simulated') ??
                curHosts[0];
              hostId = preferred.hostId;
            }
            if (!ft.drawerOpen || ft.drawerMinimized || ft.currentListing?.hostId !== hostId) {
              await ft.openDrawerForHost(hostId);
            }
            const refreshedListing = useFileTransferStore.getState().currentListing;
            if (refreshedListing && refreshedListing.hostId === hostId) {
              await useFileTransferStore
                .getState()
                .uploadLocalPaths(hostId, droppedPaths, refreshedListing.currentPath);
            }
          })();
        }
      })
      .then((fn) => {
        if (!active) {
          fn();
        } else {
          unlisten = fn;
        }
      })
      .catch(() => {
        // Ignore if drag-drop listener is unavailable
      });

    return () => {
      active = false;
      if (unlisten) unlisten();
    };
  }, []);

  // Commander transfer actions
  const triggerUploadSelected = useCallback(() => {
    if (!targetHostId || !currentListing || selectedLocalFiles.length === 0) return;
    void uploadSelectedLocalFiles(targetHostId, selectedLocalFiles, currentListing.currentPath);
  }, [targetHostId, currentListing, selectedLocalFiles, uploadSelectedLocalFiles]);

  const triggerDownloadSelected = useCallback(() => {
    if (!targetHostId || selectedRemoteFiles.length === 0) return;
    if (viewMode === 'dual' && localListing?.currentPath) {
      void downloadRemoteFilesToDir(targetHostId, selectedRemoteFiles, localListing.currentPath);
    } else {
      void downloadFiles(targetHostId, selectedRemoteFiles);
    }
  }, [
    targetHostId,
    selectedRemoteFiles,
    viewMode,
    localListing?.currentPath,
    downloadRemoteFilesToDir,
    downloadFiles,
  ]);

  // Keyboard shortcuts when drawer expanded & focus is not in input/textarea/select
  useEffect(() => {
    if (!drawerOpen || drawerMinimized) return;

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.altKey || e.ctrlKey || e.metaKey) return;
      if (isEditableElement(e.target) || isEditableElement(document.activeElement)) return;

      const effectivePane = viewMode === 'remote' ? 'remote' : activePane;

      if (e.key === 'F5') {
        e.preventDefault();
        if (effectivePane === 'local') {
          triggerUploadSelected();
        } else {
          triggerDownloadSelected();
        }
        return;
      }

      if (e.key === 'F7') {
        e.preventDefault();
        if (effectivePane === 'local') {
          localPaneRef.current?.openNewFolder();
        } else {
          remotePaneRef.current?.openNewFolder();
        }
        return;
      }

      if (e.key === 'F2') {
        if (viewMode === 'dual' && effectivePane === 'local') {
          e.preventDefault();
          localPaneRef.current?.openRenameSelected();
        }
        return;
      }

      if (e.key === 'Delete') {
        if (viewMode === 'dual' && effectivePane === 'local' && selectedLocalEntries.length > 0) {
          e.preventDefault();
          localPaneRef.current?.openDeleteSelected();
        }
        return;
      }

      if (e.key === 'Tab') {
        if (viewMode === 'dual') {
          e.preventDefault();
          setActivePane(activePane === 'local' ? 'remote' : 'local');
        }
        return;
      }

      if (e.key === 'Backspace') {
        e.preventDefault();
        if (effectivePane === 'local') {
          if (localListing?.parentPath) {
            void loadLocalDir(localListing.parentPath);
          }
        } else if (targetHostId && currentListing?.parentPath) {
          void loadDir(targetHostId, currentListing.parentPath);
        }
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    drawerOpen,
    drawerMinimized,
    viewMode,
    activePane,
    setActivePane,
    triggerUploadSelected,
    triggerDownloadSelected,
    selectedLocalEntries.length,
    localListing?.parentPath,
    loadLocalDir,
    targetHostId,
    currentListing?.parentPath,
    loadDir,
  ]);

  // Split divider drag handlers
  const handleDividerPointerDown = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    if (e.target instanceof Element && e.target.closest('button')) return;
    e.preventDefault();
    e.stopPropagation();
    splitPointerIdRef.current = e.pointerId;
    setIsSplitting(true);
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Ignore unsupported capture
    }
  }, []);

  const handleDividerPointerMove = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    if (splitPointerIdRef.current !== e.pointerId) return;
    const container = splitContainerRef.current;
    if (!container) return;
    const rect = container.getBoundingClientRect();
    if (rect.width <= 0) return;
    const rawPct = ((e.clientX - rect.left) / rect.width) * 100;
    const clamped = Math.max(MIN_SPLIT_PERCENT, Math.min(MAX_SPLIT_PERCENT, Math.round(rawPct)));
    setSplitPercent(clamped);
  }, []);

  const handleDividerPointerUp = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    if (splitPointerIdRef.current !== e.pointerId) return;
    splitPointerIdRef.current = null;
    setIsSplitting(false);
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      try {
        e.currentTarget.releasePointerCapture(e.pointerId);
      } catch {
        // Ignore
      }
    }
  }, []);

  const handleDragStartPayload = useCallback((payload: InterPaneDragPayload) => {
    interPaneDragRef.current = payload;
    setInterPaneDrag(payload);
  }, []);

  const handleDragEndPayload = useCallback(() => {
    interPaneDragRef.current = null;
    setInterPaneDrag(null);
  }, []);

  // Drag overlay when dragging local files from Windows Explorer onto the app window
  const dragOverlay = dragPaths && dragPaths.length > 0 && (
    <div className="pointer-events-none fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 backdrop-blur-[2px] p-4">
      <div className="w-full max-w-md rounded-2xl border-2 border-dashed border-cyan-400/80 bg-slate-950/90 px-6 py-7 text-center shadow-[0_0_45px_rgba(0,240,255,0.3)]">
        <div className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-2xl border border-cyan-400/50 bg-cyan-500/20 text-cyan-200">
          <HardDriveUpload className="h-6 w-6" />
        </div>
        <div className="font-mono text-sm font-bold tracking-wider text-cyan-100">
          여기에 놓아 양자 업로드 시작
        </div>
        <p className="mt-1.5 text-xs text-slate-300">
          {remoteHosts.length === 0 ? (
            '먼저 원격 호스트를 등록하거나 Demo Galaxies를 활성화하세요.'
          ) : (
            <>
              대상:{' '}
              <span className="font-semibold text-emerald-300">
                {targetHost?.label ?? remoteHosts[0]?.label}
              </span>
              {currentListing ? (
                <span className="block font-mono text-[11px] text-cyan-300/85 mt-1 truncate">
                  {currentListing.currentPath}
                </span>
              ) : (
                <span className="block font-mono text-[11px] text-slate-400 mt-1">
                  원격 홈 디렉터리
                </span>
              )}
            </>
          )}
        </p>
        <div className="mt-3 flex flex-wrap justify-center gap-1">
          {dragPaths.slice(0, 3).map((p) => (
            <span
              key={p}
              className="rounded-md border border-cyan-500/35 bg-cyan-950/50 px-2 py-0.5 font-mono text-[10px] text-cyan-200 max-w-[200px] truncate"
            >
              {extractBaseName(p)}
            </span>
          ))}
          {dragPaths.length > 3 && (
            <span className="rounded-md border border-slate-700 bg-slate-900 px-2 py-0.5 font-mono text-[10px] text-slate-300">
              +{dragPaths.length - 3}개 파일
            </span>
          )}
        </div>
      </div>
    </div>
  );

  if (!drawerOpen) {
    return dragOverlay || null;
  }

  // Minimized pill on the right side so user can watch 3D cosmos unobstructed
  if (drawerMinimized) {
    return (
      <>
        {dragOverlay}
        <div className="pointer-events-auto flex flex-col items-end gap-2">
          <button
            type="button"
            onClick={() => setDrawerMinimized(false)}
            className="inline-flex items-center gap-2 rounded-xl border border-cyan-400/50 bg-slate-950/85 backdrop-blur-md px-3.5 py-2 text-xs font-semibold text-cyan-100 shadow-[0_0_20px_rgba(0,240,255,0.2)] transition hover:border-cyan-300/80 hover:bg-cyan-500/20"
          >
            <HardDriveUpload className="h-3.5 w-3.5 text-cyan-300" />
            <span>COSMOS COMMANDER</span>
            {targetHost && (
              <span className="font-mono text-[10px] text-emerald-300 max-w-[110px] truncate">
                · {targetHost.label}
              </span>
            )}
            {activeTransferCount > 0 && (
              <span className="rounded-full bg-cyan-500/30 border border-cyan-400/50 px-1.5 py-0 font-mono text-[10px] text-cyan-100 tabular-nums">
                {activeTransferCount}
              </span>
            )}
            <Maximize2 className="h-3.5 w-3.5 text-slate-300" />
          </button>
        </div>
      </>
    );
  }

  const defaultWidthClass =
    viewMode === 'dual'
      ? 'w-[min(980px,calc(100vw-32px))]'
      : 'w-[min(460px,calc(100vw-32px))]';

  const hasCustomWidth = panelStyle?.width !== undefined;
  const hasCustomHeight = panelStyle?.height !== undefined;

  const conflictOptions: Array<{ value: UiConflictPolicy; label: string; activeClass: string }> = [
    {
      value: 'overwrite',
      label: '덮어쓰기',
      activeClass: 'border-amber-400/55 bg-amber-500/20 text-amber-100',
    },
    {
      value: 'rename',
      label: '이름 유지',
      activeClass: 'border-cyan-400/55 bg-cyan-500/20 text-cyan-100',
    },
    {
      value: 'skip',
      label: '건너뛰기',
      activeClass: 'border-emerald-400/55 bg-emerald-500/20 text-emerald-100',
    },
  ];

  return (
    <>
      {dragOverlay}
      <aside
        ref={panelRef}
        style={panelStyle}
        onWheel={(e) => e.stopPropagation()}
        onPointerDown={bringToFront}
        aria-label="COSMOS COMMANDER 양방향 파일 전송"
        className={`${isFloating ? '' : 'relative '}pointer-events-auto ${
          hasCustomWidth ? '' : `${defaultWidthClass} max-w-[calc(100vw-32px)] `
        }${
          hasCustomHeight ? '' : 'h-[min(660px,100%)] '
        }${
          isFloating || hasCustomHeight ? '' : 'max-h-full '
        }flex flex-col rounded-2xl bg-slate-950/82 backdrop-blur-md border ${
          isDragging || isResizing
            ? 'border-cyan-300/75 shadow-[0_0_40px_rgba(0,240,255,0.28)]'
            : 'border-cyan-500/30 shadow-[0_0_32px_rgba(0,240,255,0.16)]'
        }`}
      >
        <div className="flex-1 min-h-0 flex flex-col overflow-hidden rounded-[15px]">
          {/* Top Commander Header */}
          <div
            {...dragHandleProps}
            className={`shrink-0 px-3.5 py-2 border-b border-cyan-500/20 bg-slate-900/70 flex flex-wrap items-center justify-between gap-2 select-none touch-none ${
              isDragging ? 'cursor-grabbing' : 'cursor-grab'
            }`}
          >
            <div className="flex items-center gap-2 min-w-0">
              <GripVertical
                className="h-3.5 w-3.5 text-slate-500 shrink-0 -ml-1"
                aria-hidden="true"
              />
              <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-cyan-400/45 bg-gradient-to-br from-cyan-500/20 to-amber-500/15 text-cyan-200 shadow-[0_0_12px_rgba(0,240,255,0.2)]">
                <HardDriveUpload className="h-3.5 w-3.5" />
              </span>
              <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                <span className="font-mono text-xs font-bold tracking-wider uppercase text-cyan-100 truncate">
                  COSMOS COMMANDER
                </span>
                <span className="rounded border border-cyan-500/35 bg-slate-950/80 px-1.5 py-0.5 font-mono text-[9px] font-semibold text-slate-200 shrink-0">
                  내 PC ↔ 원격 서버
                </span>
                {activeTransferCount > 0 && (
                  <span className="rounded-full border border-cyan-400/55 bg-cyan-500/20 px-2 py-0.5 font-mono text-[10px] font-bold text-cyan-100 tabular-nums shrink-0">
                    전송 중 {activeTransferCount}
                  </span>
                )}
              </div>
            </div>

            <div data-no-drag className="flex flex-wrap items-center gap-1.5 shrink-0">
              {/* View Mode Toggle: Dual vs Remote-only */}
              <div className="inline-flex items-center rounded-lg border border-slate-800 bg-slate-950/80 p-0.5">
                <button
                  type="button"
                  onClick={() => setViewMode('dual')}
                  className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 font-mono text-[10px] font-semibold transition ${
                    viewMode === 'dual'
                      ? 'border border-cyan-400/50 bg-cyan-500/20 text-cyan-100'
                      : 'border border-transparent text-slate-400 hover:text-slate-200'
                  }`}
                >
                  <Columns2 className="h-3 w-3" />
                  <span>듀얼 뷰</span>
                </button>
                <button
                  type="button"
                  onClick={() => setViewMode('remote')}
                  className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 font-mono text-[10px] font-semibold transition ${
                    viewMode === 'remote'
                      ? 'border border-amber-400/50 bg-amber-500/20 text-amber-100'
                      : 'border border-transparent text-slate-400 hover:text-slate-200'
                  }`}
                >
                  <PanelRight className="h-3 w-3" />
                  <span>원격 전용</span>
                </button>
              </div>

              {/* Conflict Policy Pills */}
              <div
                title="동일 파일명 충돌 처리 정책"
                className="inline-flex items-center rounded-lg border border-slate-800 bg-slate-950/80 p-0.5"
              >
                {conflictOptions.map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    onClick={() => setUiConflictPolicy(opt.value)}
                    className={`rounded-md border px-1.5 py-0.5 font-mono text-[10px] font-semibold transition ${
                      uiConflictPolicy === opt.value
                        ? opt.activeClass
                        : 'border-transparent text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>

              <button
                type="button"
                onClick={() => setDrawerMinimized(true)}
                title="패널 최소화 (3D 우주 감상)"
                aria-label="패널 최소화"
                className="rounded-md p-1.5 text-slate-400 hover:bg-slate-800/70 hover:text-cyan-200 transition"
              >
                <Minimize2 className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={closeDrawer}
                title="파일 탐색기 닫기"
                aria-label="파일 탐색기 닫기"
                className="rounded-md p-1.5 text-slate-400 hover:bg-slate-800/70 hover:text-cyan-200 transition"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          </div>

          {/* Action Error & Skipped Conflict Banners */}
          {actionError && (
            <div className="shrink-0 mx-3 mt-2 flex items-start justify-between gap-2 rounded-lg border border-rose-500/45 bg-rose-950/45 px-2.5 py-1.5 text-[11px] text-rose-200">
              <div className="flex items-start gap-1.5 min-w-0">
                <AlertCircle className="h-3.5 w-3.5 text-rose-300 shrink-0 mt-0.5" />
                <span className="break-words">{actionError}</span>
              </div>
              <button
                type="button"
                onClick={clearActionError}
                aria-label="오류 닫기"
                className="text-rose-300 hover:text-rose-100 shrink-0"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}

          {skippedNotice && (
            <div className="shrink-0 mx-3 mt-2 flex items-start justify-between gap-2 rounded-lg border border-emerald-500/45 bg-emerald-950/35 px-2.5 py-1.5 text-[11px] text-emerald-100">
              <div className="flex items-start gap-1.5 min-w-0">
                <Info className="h-3.5 w-3.5 text-emerald-300 shrink-0 mt-0.5" />
                <span className="break-words">{skippedNotice}</span>
              </div>
              <button
                type="button"
                onClick={clearSkippedNotice}
                aria-label="건너뛰기 알림 닫기"
                className="text-emerald-300 hover:text-emerald-100 shrink-0"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}

          {/* Main Workspace: Dual Commander Panes or Remote-Only Pane */}
          {viewMode === 'dual' ? (
            <div
              ref={splitContainerRef}
              className="flex-1 min-h-0 p-2.5 flex items-stretch gap-0 overflow-hidden"
            >
              {/* Left Pane: Local PC */}
              <div
                style={{ flexGrow: splitPercent, flexBasis: 0 }}
                className="min-w-0 min-h-0 flex flex-col"
              >
                <FileTransferPane
                  ref={localPaneRef}
                  side="local"
                  isActive={activePane === 'local'}
                  onActivate={() => setActivePane('local')}
                  currentPath={localListing?.currentPath ?? null}
                  parentPath={localListing?.parentPath ?? null}
                  separator={localListing?.separator ?? '\\'}
                  entries={localListing?.entries ?? EMPTY_ENTRIES}
                  loading={localLoading}
                  error={localError}
                  drives={localListing?.drives ?? EMPTY_DRIVES}
                  onOpenExplorer={openLocalFolder}
                  onRenameEntry={async (path, newName) => {
                    await renameLocalEntry(path, newName);
                  }}
                  onDeleteEntries={async (entries) => {
                    for (const entry of entries) {
                      await deleteLocalEntry(entry.path);
                    }
                  }}
                  onLoadDir={(path) => loadLocalDir(path)}
                  onRefresh={() => refreshLocalDir()}
                  onCreateFolder={async (parentPath, name) => {
                    await createLocalFolder(parentPath, name);
                  }}
                  canTransferToOpposite={Boolean(targetHostId && currentListing)}
                  onQuickTransferFile={(entry) => {
                    if (!entry.isDir && targetHostId && currentListing) {
                      void uploadSelectedLocalFiles(
                        targetHostId,
                        [entry],
                        currentListing.currentPath,
                      );
                    }
                  }}
                  onSelectionChange={handleLocalSelectionChange}
                  dragPayload={interPaneDrag}
                  onDragStartPayload={handleDragStartPayload}
                  onDragEndPayload={handleDragEndPayload}
                  onDropFromOpposite={(entries, targetDir) => {
                    if (targetHostId) {
                      void downloadRemoteFilesToDir(targetHostId, entries, targetDir);
                    }
                  }}
                />
              </div>

              {/* Center Transfer Action Rail & Draggable Split Divider */}
              <div
                onPointerDown={handleDividerPointerDown}
                onPointerMove={handleDividerPointerMove}
                onPointerUp={handleDividerPointerUp}
                onPointerCancel={handleDividerPointerUp}
                onDoubleClick={() => setSplitPercent(DEFAULT_SPLIT_PERCENT)}
                title="드래그하여 좌우 패널 비율 조절 · 더블클릭으로 50:50 초기화"
                className={`relative w-[96px] shrink-0 flex flex-col items-center justify-center gap-2 px-1.5 select-none touch-none cursor-col-resize ${
                  isSplitting ? 'bg-cyan-500/5' : ''
                }`}
              >
                {/* Vertical Split Divider Line */}
                <div
                  aria-hidden="true"
                  className={`pointer-events-none absolute inset-y-2 left-1/2 -translate-x-1/2 w-[2px] rounded-full transition-colors ${
                    isSplitting
                      ? 'bg-cyan-300 shadow-[0_0_10px_rgba(34,211,238,0.85)]'
                      : 'bg-slate-800/90'
                  }`}
                />

                {/* Upload Selected Local -> Remote */}
                <button
                  type="button"
                  disabled={!targetHostId || !currentListing || selectedLocalFiles.length === 0}
                  onClick={triggerUploadSelected}
                  title="선택한 로컬 파일을 원격 서버로 업로드 (F5)"
                  className="relative z-10 w-full inline-flex flex-col items-center justify-center gap-1 rounded-xl border border-cyan-400/55 bg-gradient-to-b from-cyan-950/90 to-emerald-950/85 px-2 py-2.5 text-[11px] font-bold text-cyan-50 shadow-[0_0_18px_rgba(0,240,255,0.16)] transition hover:border-cyan-300/85 hover:from-cyan-900/90 hover:to-emerald-900/85 disabled:opacity-35 disabled:pointer-events-none"
                >
                  <span className="inline-flex items-center gap-1">
                    <span>업로드</span>
                    <ArrowRight className="h-3.5 w-3.5 text-emerald-300" />
                  </span>
                  <span className="font-mono text-[10px] text-cyan-200/90 tabular-nums">
                    {selectedLocalFiles.length > 0 ? `${selectedLocalFiles.length}개` : 'F5'}
                  </span>
                </button>

                <span className="relative z-10 rounded-full border border-slate-700/80 bg-slate-950/90 px-1.5 py-0.5 font-mono text-[9px] text-slate-400 tabular-nums">
                  {splitPercent}:{100 - splitPercent}
                </span>

                {/* Download Selected Remote -> Local */}
                <button
                  type="button"
                  disabled={!targetHostId || !localListing || selectedRemoteFiles.length === 0}
                  onClick={triggerDownloadSelected}
                  title="선택한 원격 파일을 로컬 폴더로 직접 다운로드 (F5)"
                  className="relative z-10 w-full inline-flex flex-col items-center justify-center gap-1 rounded-xl border border-amber-400/55 bg-gradient-to-b from-amber-950/90 to-fuchsia-950/85 px-2 py-2.5 text-[11px] font-bold text-amber-50 shadow-[0_0_18px_rgba(250,204,21,0.14)] transition hover:border-amber-300/85 hover:from-amber-900/90 hover:to-fuchsia-900/85 disabled:opacity-35 disabled:pointer-events-none"
                >
                  <span className="inline-flex items-center gap-1">
                    <ArrowLeft className="h-3.5 w-3.5 text-fuchsia-300" />
                    <span>다운로드</span>
                  </span>
                  <span className="font-mono text-[10px] text-amber-200/90 tabular-nums">
                    {selectedRemoteFiles.length > 0 ? `${selectedRemoteFiles.length}개` : 'F5'}
                  </span>
                </button>
              </div>

              {/* Right Pane: Remote Server */}
              <div
                style={{ flexGrow: 100 - splitPercent, flexBasis: 0 }}
                className="min-w-0 min-h-0 flex flex-col"
              >
                <FileTransferPane
                  ref={remotePaneRef}
                  side="remote"
                  isActive={activePane === 'remote'}
                  onActivate={() => setActivePane('remote')}
                  currentPath={currentListing?.currentPath ?? null}
                  parentPath={currentListing?.parentPath ?? null}
                  separator={currentListing?.separator ?? '/'}
                  entries={currentListing?.entries ?? EMPTY_ENTRIES}
                  loading={listingLoading}
                  error={listingError}
                  remoteHosts={remoteHosts}
                  selectedHostId={targetHostId}
                  selectedHost={targetHost}
                  transport={currentListing?.transport ?? null}
                  onSelectHost={(nextHostId) => {
                    void loadDir(nextHostId, null);
                  }}
                  onPickAndUploadFiles={() => {
                    if (targetHostId && currentListing) {
                      void pickAndUploadFiles(targetHostId, currentListing.currentPath);
                    }
                  }}
                  onSaveAsFile={(entry) => {
                    if (targetHostId) {
                      void downloadFile(targetHostId, entry);
                    }
                  }}
                  onOpenHostRegister={() => setHostRegisterOpen(true)}
                  onEnableDemoGalaxies={() => {
                    void setMultiGalaxyDemo(true).then(() => {
                      void openDrawerForHost();
                    });
                  }}
                  onLoadDir={(path) => {
                    if (targetHostId) {
                      void loadDir(targetHostId, path);
                    }
                  }}
                  onRefresh={() => refreshCurrentDir()}
                  onCreateFolder={async (parentPath, name) => {
                    if (!targetHostId) return;
                    await createFolder(targetHostId, parentPath, name);
                  }}
                  canTransferToOpposite={Boolean(targetHostId && localListing)}
                  onQuickTransferFile={(entry) => {
                    if (!entry.isDir && targetHostId) {
                      if (localListing?.currentPath) {
                        void downloadRemoteFilesToDir(
                          targetHostId,
                          [entry],
                          localListing.currentPath,
                        );
                      } else {
                        void downloadFile(targetHostId, entry);
                      }
                    }
                  }}
                  onSelectionChange={handleRemoteSelectionChange}
                  dragPayload={interPaneDrag}
                  onDragStartPayload={handleDragStartPayload}
                  onDragEndPayload={handleDragEndPayload}
                  onDropFromOpposite={(entries, targetDir) => {
                    if (targetHostId) {
                      void uploadSelectedLocalFiles(targetHostId, entries, targetDir);
                    }
                  }}
                />
              </div>
            </div>
          ) : (
            <div className="flex-1 min-h-0 p-2.5 flex flex-col gap-2 overflow-hidden">
              <FileTransferPane
                ref={remotePaneRef}
                side="remote"
                isActive={true}
                onActivate={() => setActivePane('remote')}
                currentPath={currentListing?.currentPath ?? null}
                parentPath={currentListing?.parentPath ?? null}
                separator={currentListing?.separator ?? '/'}
                entries={currentListing?.entries ?? EMPTY_ENTRIES}
                loading={listingLoading}
                error={listingError}
                remoteHosts={remoteHosts}
                selectedHostId={targetHostId}
                selectedHost={targetHost}
                transport={currentListing?.transport ?? null}
                onSelectHost={(nextHostId) => {
                  void loadDir(nextHostId, null);
                }}
                onPickAndUploadFiles={() => {
                  if (targetHostId && currentListing) {
                    void pickAndUploadFiles(targetHostId, currentListing.currentPath);
                  }
                }}
                onSaveAsFile={(entry) => {
                  if (targetHostId) {
                    void downloadFile(targetHostId, entry);
                  }
                }}
                onOpenHostRegister={() => setHostRegisterOpen(true)}
                onEnableDemoGalaxies={() => {
                  void setMultiGalaxyDemo(true).then(() => {
                    void openDrawerForHost();
                  });
                }}
                onLoadDir={(path) => {
                  if (targetHostId) {
                    void loadDir(targetHostId, path);
                  }
                }}
                onRefresh={() => refreshCurrentDir()}
                onCreateFolder={async (parentPath, name) => {
                  if (!targetHostId) return;
                  await createFolder(targetHostId, parentPath, name);
                }}
                canTransferToOpposite={Boolean(targetHostId)}
                onQuickTransferFile={(entry) => {
                  if (!entry.isDir && targetHostId) {
                    void downloadFile(targetHostId, entry);
                  }
                }}
                onSelectionChange={handleRemoteSelectionChange}
                dragPayload={interPaneDrag}
                onDragStartPayload={handleDragStartPayload}
                onDragEndPayload={handleDragEndPayload}
                onDropFromOpposite={() => {
                  // Remote-only view relies on OS file drag & drop
                }}
              />

              {selectedRemoteFiles.length > 0 && targetHostId && (
                <button
                  type="button"
                  onClick={triggerDownloadSelected}
                  className="shrink-0 inline-flex items-center justify-center gap-1.5 rounded-xl border border-amber-400/55 bg-gradient-to-r from-amber-500/20 to-fuchsia-500/20 px-3 py-1.5 text-xs font-semibold text-amber-50 hover:border-amber-300/80 transition"
                >
                  <Download className="h-3.5 w-3.5 text-amber-300" />
                  <span>선택한 파일 다운로드 ({selectedRemoteFiles.length}개)</span>
                </button>
              )}
            </div>
          )}

          {/* Shortcut Hint Footer */}
          <div className="shrink-0 px-3.5 py-1.5 border-t border-cyan-500/15 bg-slate-900/60 flex items-center justify-between gap-2 font-mono text-[10px] text-slate-400">
            <span className="truncate">
              F5 전송 · F7 새 폴더 · F2 이름변경 · Del 삭제 · Tab 패널 전환 · Backspace 상위 폴더
            </span>
            {lastDownloadDir && (
              <span
                title={`최근 다운로드 폴더: ${lastDownloadDir}`}
                className="text-cyan-300/80 truncate max-w-[180px] shrink-0"
              >
                ↓ {extractBaseName(lastDownloadDir) || lastDownloadDir}
              </span>
            )}
          </div>
        </div>

        {/* Tactile SF Resize Handles */}
        {/* Left edge (always available: docked right & floating) */}
        <div
          {...getResizeHandleProps('w')}
          className={`group absolute inset-y-3 -left-1.5 z-20 w-2 select-none touch-none ${RESIZE_EDGE_CURSOR.w}`}
        >
          <span
            className={`pointer-events-none absolute inset-y-2 right-[1px] w-[2px] rounded-full transition-all duration-150 ${
              activeResizeEdge === 'w'
                ? 'bg-cyan-300 opacity-100 shadow-[0_0_10px_rgba(34,211,238,0.85)]'
                : 'bg-cyan-400/75 opacity-0 group-hover:opacity-100 shadow-[0_0_8px_rgba(34,211,238,0.55)]'
            }`}
          />
        </div>

        {/* Bottom edge (always available: docked & floating) */}
        <div
          {...getResizeHandleProps('s')}
          className={`group absolute inset-x-4 -bottom-1.5 z-20 h-2 select-none touch-none ${RESIZE_EDGE_CURSOR.s}`}
        >
          <span
            className={`pointer-events-none absolute inset-x-2 top-[1px] h-[2px] rounded-full transition-all duration-150 ${
              activeResizeEdge === 's'
                ? 'bg-cyan-300 opacity-100 shadow-[0_0_10px_rgba(34,211,238,0.85)]'
                : 'bg-cyan-400/75 opacity-0 group-hover:opacity-100 shadow-[0_0_8px_rgba(34,211,238,0.55)]'
            }`}
          />
        </div>

        {/* Bottom-left corner diagonal grip (always available) */}
        <div
          {...getResizeHandleProps('sw')}
          className={`group absolute -bottom-0.5 -left-0.5 z-30 flex h-5 w-5 items-end justify-start p-1 select-none touch-none ${RESIZE_EDGE_CURSOR.sw}`}
        >
          <svg
            viewBox="0 0 12 12"
            aria-hidden="true"
            className={`h-2.5 w-2.5 transition-all duration-150 ${
              activeResizeEdge === 'sw'
                ? 'text-cyan-200 drop-shadow-[0_0_6px_rgba(34,211,238,0.95)] scale-110'
                : 'text-cyan-400/45 group-hover:text-cyan-200 group-hover:drop-shadow-[0_0_5px_rgba(34,211,238,0.75)]'
            }`}
          >
            <path
              d="M1.5 3.5L8.5 10.5M1.5 7.5L4.5 10.5"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
            />
          </svg>
        </div>

        {/* Additional edges & corners when floating */}
        {isFloating && (
          <>
            <div
              {...getResizeHandleProps('e')}
              className={`group absolute inset-y-3 -right-1.5 z-20 w-2 select-none touch-none ${RESIZE_EDGE_CURSOR.e}`}
            >
              <span
                className={`pointer-events-none absolute inset-y-2 left-[1px] w-[2px] rounded-full transition-all duration-150 ${
                  activeResizeEdge === 'e'
                    ? 'bg-cyan-300 opacity-100 shadow-[0_0_10px_rgba(34,211,238,0.85)]'
                    : 'bg-cyan-400/75 opacity-0 group-hover:opacity-100 shadow-[0_0_8px_rgba(34,211,238,0.55)]'
                }`}
              />
            </div>

            <div
              {...getResizeHandleProps('n')}
              className={`group absolute inset-x-4 -top-1.5 z-20 h-2 select-none touch-none ${RESIZE_EDGE_CURSOR.n}`}
            >
              <span
                className={`pointer-events-none absolute inset-x-2 bottom-[1px] h-[2px] rounded-full transition-all duration-150 ${
                  activeResizeEdge === 'n'
                    ? 'bg-cyan-300 opacity-100 shadow-[0_0_10px_rgba(34,211,238,0.85)]'
                    : 'bg-cyan-400/75 opacity-0 group-hover:opacity-100 shadow-[0_0_8px_rgba(34,211,238,0.55)]'
                }`}
              />
            </div>

            <div
              {...getResizeHandleProps('se')}
              className={`group absolute -bottom-0.5 -right-0.5 z-30 flex h-5 w-5 items-end justify-end p-1 select-none touch-none ${RESIZE_EDGE_CURSOR.se}`}
            >
              <svg
                viewBox="0 0 12 12"
                aria-hidden="true"
                className={`h-2.5 w-2.5 transition-all duration-150 ${
                  activeResizeEdge === 'se'
                    ? 'text-cyan-200 drop-shadow-[0_0_6px_rgba(34,211,238,0.95)] scale-110'
                    : 'text-cyan-400/40 group-hover:text-cyan-200 group-hover:drop-shadow-[0_0_5px_rgba(34,211,238,0.75)]'
                }`}
              >
                <path
                  d="M10.5 3.5L3.5 10.5M10.5 7.5L7.5 10.5"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                />
              </svg>
            </div>

            <div
              {...getResizeHandleProps('nw')}
              className={`group absolute -top-1 -left-1 z-30 h-3.5 w-3.5 select-none touch-none ${RESIZE_EDGE_CURSOR.nw}`}
            >
              <span
                className={`pointer-events-none absolute top-1 left-1 h-2 w-2 rounded-tl-md border-t-2 border-l-2 transition-opacity duration-150 ${
                  activeResizeEdge === 'nw'
                    ? 'border-cyan-300 opacity-100'
                    : 'border-cyan-400/80 opacity-0 group-hover:opacity-100'
                }`}
              />
            </div>

            <div
              {...getResizeHandleProps('ne')}
              className={`group absolute -top-1 -right-1 z-30 h-3.5 w-3.5 select-none touch-none ${RESIZE_EDGE_CURSOR.ne}`}
            >
              <span
                className={`pointer-events-none absolute top-1 right-1 h-2 w-2 rounded-tr-md border-t-2 border-r-2 transition-opacity duration-150 ${
                  activeResizeEdge === 'ne'
                    ? 'border-cyan-300 opacity-100'
                    : 'border-cyan-400/80 opacity-0 group-hover:opacity-100'
                }`}
              />
            </div>
          </>
        )}
      </aside>
    </>
  );
}
