import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import {
  AlertCircle,
  ArrowDown,
  ArrowUp,
  ArrowUpLeft,
  Check,
  ChevronRight,
  Download,
  File,
  FileArchive,
  FileCode2,
  FileImage,
  FileText,
  Folder,
  FolderPlus,
  GripVertical,
  HardDriveUpload,
  Home,
  Loader2,
  Maximize2,
  Minimize2,
  Pencil,
  RefreshCw,
  Search,
  Server,
  Sparkles,
  Upload,
  X,
} from 'lucide-react';
import { LOCAL_HOST_ID, type HostInfoDto } from '../types/network';
import type { RemoteFileEntryDto, TransferTransport } from '../types/fileTransfer';
import { usePrismStore } from '../store/usePrismStore';
import {
  extractBaseName,
  isActiveStatus,
  useFileTransferStore,
} from '../store/useFileTransferStore';
import { formatTotalBytes } from './hudUtils';
import { RESIZE_EDGE_CURSOR, useDraggablePanel } from './useDraggablePanel';

type SortField = 'name' | 'size' | 'modifiedMs';
type SortDir = 'asc' | 'desc';

interface BreadcrumbSegment {
  label: string;
  path: string;
}

function buildBreadcrumbs(currentPath: string, separator: '/' | '\\'): BreadcrumbSegment[] {
  const trimmed = currentPath.trim();
  if (!trimmed) return [];

  if (separator === '\\' || /^[A-Za-z]:/.test(trimmed)) {
    const normalized = trimmed.replace(/\//g, '\\');
    const driveMatch = normalized.match(/^([A-Za-z]:\\?)(.*)$/);
    if (driveMatch) {
      const rootLabel = driveMatch[1].endsWith('\\') ? driveMatch[1] : `${driveMatch[1]}\\`;
      const rest = driveMatch[2].replace(/^\\+|\\+$/g, '');
      const segments: BreadcrumbSegment[] = [{ label: rootLabel, path: rootLabel }];
      if (!rest) return segments;
      let acc = rootLabel.replace(/\\+$/, '');
      for (const part of rest.split('\\')) {
        if (!part) continue;
        acc = `${acc}\\${part}`;
        segments.push({ label: part, path: acc });
      }
      return segments;
    }
  }

  // POSIX path
  const clean = trimmed.replace(/\/+/g, '/');
  const segments: BreadcrumbSegment[] = [{ label: '/', path: '/' }];
  const stripped = clean.replace(/^\/+|\/+$/g, '');
  if (!stripped) return segments;
  let acc = '';
  for (const part of stripped.split('/')) {
    if (!part) continue;
    acc = `${acc}/${part}`;
    segments.push({ label: part, path: acc });
  }
  return segments;
}

function formatModifiedDate(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms <= 0) return '—';
  const d = new Date(ms);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const min = String(d.getMinutes()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${min}`;
}

function getTransportBadge(transport: TransferTransport): { label: string; className: string } {
  switch (transport) {
    case 'agent':
      return {
        label: 'AGENT',
        className: 'border-emerald-400/45 bg-emerald-500/15 text-emerald-200',
      };
    case 'sftp':
      return {
        label: 'SFTP',
        className: 'border-violet-400/45 bg-violet-500/15 text-violet-200',
      };
    case 'demo':
    default:
      return {
        label: 'DEMO',
        className: 'border-cyan-400/45 bg-cyan-500/15 text-cyan-200',
      };
  }
}

function renderEntryIcon(entry: RemoteFileEntryDto): JSX.Element {
  if (entry.isDir) {
    return <Folder className="h-4 w-4 text-cyan-300 shrink-0" />;
  }
  const lower = entry.name.toLowerCase();
  if (/\.(zip|tar|gz|tgz|bz2|xz|7z|rar)$/.test(lower)) {
    return <FileArchive className="h-4 w-4 text-amber-300 shrink-0" />;
  }
  if (/\.(png|jpg|jpeg|gif|webp|svg|bmp|ico)$/.test(lower)) {
    return <FileImage className="h-4 w-4 text-fuchsia-300 shrink-0" />;
  }
  if (/\.(ts|tsx|js|jsx|rs|py|go|sh|json|yaml|yml|toml|xml|html|css)$/.test(lower)) {
    return <FileCode2 className="h-4 w-4 text-emerald-300 shrink-0" />;
  }
  if (/\.(log|txt|md|csv|conf|ini|cfg|env)$/.test(lower)) {
    return <FileText className="h-4 w-4 text-sky-300 shrink-0" />;
  }
  return <File className="h-4 w-4 text-slate-400 shrink-0" />;
}

function getHostStatusLabel(host: HostInfoDto): string {
  switch (host.health) {
    case 'connected':
      return '연결됨';
    case 'simulated':
      return '데모';
    case 'connecting':
      return '연결 중';
    case 'auth-failed':
      return '인증 실패';
    case 'error':
      return '오류';
    default:
      return '오프라인';
  }
}

function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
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
  const conflictPolicy = useFileTransferStore((s) => s.conflictPolicy);
  const lastDownloadDir = useFileTransferStore((s) => s.lastDownloadDir);
  const transfers = useFileTransferStore((s) => s.transfers);
  const transferOrder = useFileTransferStore((s) => s.transferOrder);
  const actionError = useFileTransferStore((s) => s.actionError);

  const openDrawerForHost = useFileTransferStore((s) => s.openDrawerForHost);
  const closeDrawer = useFileTransferStore((s) => s.closeDrawer);
  const setDrawerMinimized = useFileTransferStore((s) => s.setDrawerMinimized);
  const setConflictPolicy = useFileTransferStore((s) => s.setConflictPolicy);
  const clearActionError = useFileTransferStore((s) => s.clearActionError);
  const loadDir = useFileTransferStore((s) => s.loadDir);
  const refreshCurrentDir = useFileTransferStore((s) => s.refreshCurrentDir);
  const createFolder = useFileTransferStore((s) => s.createFolder);
  const pickAndUploadFiles = useFileTransferStore((s) => s.pickAndUploadFiles);
  const downloadFile = useFileTransferStore((s) => s.downloadFile);
  const downloadFiles = useFileTransferStore((s) => s.downloadFiles);

  const [filterText, setFilterText] = useState('');
  const [sortField, setSortField] = useState<SortField>('name');
  const [sortDir, setSortDir] = useState<SortDir>('asc');
  const [selectedPaths, setSelectedPaths] = useState<Set<string>>(() => new Set());
  const [editingPath, setEditingPath] = useState(false);
  const [pathDraft, setPathDraft] = useState('');
  const [newFolderOpen, setNewFolderOpen] = useState(false);
  const [newFolderName, setNewFolderName] = useState('');
  const [creatingFolder, setCreatingFolder] = useState(false);
  const [dragPaths, setDragPaths] = useState<string[] | null>(null);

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
    minExpandedHeight: drawerMinimized ? 0 : 300,
    isCollapsed: drawerMinimized,
    resizeBounds: {
      minWidth: 360,
      maxWidth: 860,
      minHeight: 300,
    },
  });

  const remoteHosts = useMemo(
    () => hosts.filter((h) => h.hostId !== LOCAL_HOST_ID),
    [hosts],
  );

  const targetHost = useMemo(
    () => remoteHosts.find((h) => h.hostId === targetHostId) ?? null,
    [remoteHosts, targetHostId],
  );

  const activeHostTransfers = useMemo(() => {
    let count = 0;
    for (const id of transferOrder) {
      const job = transfers[id];
      if (job && isActiveStatus(job.status) && (!targetHostId || job.hostId === targetHostId)) {
        count += 1;
      }
    }
    return count;
  }, [transfers, transferOrder, targetHostId]);

  // Reset per-folder UI state when directory changes
  useEffect(() => {
    setSelectedPaths(new Set());
    setFilterText('');
    setEditingPath(false);
    setNewFolderOpen(false);
    setNewFolderName('');
  }, [currentListing?.hostId, currentListing?.currentPath]);

  // Listen to native Tauri file drag-and-drop over the app window
  useEffect(() => {
    if (!isTauriRuntime()) return;
    let active = true;
    let unlisten: (() => void) | null = null;

    void getCurrentWebview()
      .onDragDropEvent((event) => {
        if (!active) return;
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

  const filteredEntries = useMemo(() => {
    const raw = currentListing?.entries ?? [];
    const q = filterText.trim().toLowerCase();
    const list = q ? raw.filter((e) => e.name.toLowerCase().includes(q)) : [...raw];

    list.sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      let cmp = 0;
      if (sortField === 'name') {
        cmp = a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
      } else if (sortField === 'size') {
        cmp = a.size - b.size;
      } else {
        cmp = (a.modifiedMs ?? 0) - (b.modifiedMs ?? 0);
      }
      return sortDir === 'asc' ? cmp : -cmp;
    });
    return list;
  }, [currentListing?.entries, filterText, sortField, sortDir]);

  const selectableFiles = useMemo(
    () => filteredEntries.filter((e) => !e.isDir),
    [filteredEntries],
  );

  const selectedFileEntries = useMemo(
    () => selectableFiles.filter((e) => selectedPaths.has(e.path)),
    [selectableFiles, selectedPaths],
  );

  const allFilesSelected =
    selectableFiles.length > 0 && selectedFileEntries.length === selectableFiles.length;

  const breadcrumbs = useMemo(() => {
    if (!currentListing) return [];
    return buildBreadcrumbs(currentListing.currentPath, currentListing.separator);
  }, [currentListing]);

  const toggleSort = useCallback(
    (field: SortField) => {
      if (sortField === field) {
        setSortDir((prev) => (prev === 'asc' ? 'desc' : 'asc'));
      } else {
        setSortField(field);
        setSortDir(field === 'name' ? 'asc' : 'desc');
      }
    },
    [sortField],
  );

  const toggleSelectFile = useCallback((path: string) => {
    setSelectedPaths((prev) => {
      const next = new Set(prev);
      if (next.has(path)) {
        next.delete(path);
      } else {
        next.add(path);
      }
      return next;
    });
  }, []);

  const toggleSelectAllFiles = useCallback(() => {
    setSelectedPaths((prev) => {
      if (selectableFiles.length === 0) return new Set();
      if (selectableFiles.every((f) => prev.has(f.path))) {
        return new Set();
      }
      return new Set(selectableFiles.map((f) => f.path));
    });
  }, [selectableFiles]);

  const handlePathSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!targetHostId) return;
    const trimmed = pathDraft.trim();
    setEditingPath(false);
    if (trimmed) {
      void loadDir(targetHostId, trimmed);
    }
  };

  const handleCreateFolderSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!targetHostId || !currentListing || !newFolderName.trim()) return;
    setCreatingFolder(true);
    try {
      await createFolder(targetHostId, currentListing.currentPath, newFolderName.trim());
      setNewFolderOpen(false);
      setNewFolderName('');
    } catch (err) {
      useFileTransferStore.setState({
        actionError: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setCreatingFolder(false);
    }
  };

  // Drag overlay when dragging local files onto the app window (even if drawer is closed)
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
            <span>파일 탐색기</span>
            {targetHost && (
              <span className="font-mono text-[10px] text-emerald-300 max-w-[110px] truncate">
                · {targetHost.label}
              </span>
            )}
            {activeHostTransfers > 0 && (
              <span className="rounded-full bg-cyan-500/30 border border-cyan-400/50 px-1.5 py-0 font-mono text-[10px] text-cyan-100 tabular-nums">
                {activeHostTransfers}
              </span>
            )}
            <Maximize2 className="h-3.5 w-3.5 text-slate-300" />
          </button>
        </div>
      </>
    );
  }

  const transportBadge = currentListing
    ? getTransportBadge(currentListing.transport)
    : targetHost?.isDemo
      ? getTransportBadge('demo')
      : null;

  return (
    <>
      {dragOverlay}
      <aside
        ref={panelRef}
        style={panelStyle}
        onWheel={(e) => e.stopPropagation()}
        onPointerDown={bringToFront}
        aria-label="원격 파일 탐색기 및 전송"
        className={`relative pointer-events-auto w-[420px] xl:w-[480px] max-w-[calc(100vw-2rem)] max-h-full flex flex-col rounded-2xl bg-slate-950/78 backdrop-blur-md border ${
          isDragging || isResizing
            ? 'border-cyan-300/75 shadow-[0_0_40px_rgba(0,240,255,0.28)]'
            : 'border-cyan-500/30 shadow-[0_0_32px_rgba(0,240,255,0.16)]'
        }`}
      >
        <div className="flex-1 min-h-0 flex flex-col overflow-hidden rounded-[15px]">
          {/* Header */}
        <div className="shrink-0 px-3.5 py-2.5 border-b border-cyan-500/20 bg-slate-900/55 space-y-2">
          <div
            {...dragHandleProps}
            className={`flex items-center justify-between gap-2 select-none touch-none ${
              isDragging ? 'cursor-grabbing' : 'cursor-grab'
            }`}
          >
            <div className="flex items-center gap-2 min-w-0">
              <GripVertical
                className="h-3.5 w-3.5 text-slate-500 shrink-0 -ml-1"
                aria-hidden="true"
              />
              <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-cyan-400/45 bg-cyan-500/15 text-cyan-200 shadow-[0_0_12px_rgba(0,240,255,0.2)]">
                <HardDriveUpload className="h-3.5 w-3.5" />
              </span>
              <div className="min-w-0">
                <div className="flex items-center gap-1.5">
                  <span className="font-mono text-xs font-bold tracking-wider uppercase text-cyan-100 truncate">
                    파일 탐색 & 전송
                  </span>
                  {transportBadge && (
                    <span
                      className={`rounded border px-1.5 py-0 font-mono text-[9px] font-bold tracking-wider shrink-0 ${transportBadge.className}`}
                    >
                      {transportBadge.label}
                    </span>
                  )}
                </div>
                <div className="text-[10px] text-slate-400 truncate">
                  My PC ↔ 원격 은하 양자 파일 전송
                </div>
              </div>
            </div>

            <div data-no-drag className="flex items-center gap-1 shrink-0">
              <button
                type="button"
                disabled={listingLoading || !targetHostId}
                onClick={() => {
                  void refreshCurrentDir();
                }}
                title="현재 디렉터리 새로고침"
                aria-label="새로고침"
                className="rounded-md p-1.5 text-slate-400 hover:bg-slate-800/70 hover:text-cyan-200 disabled:opacity-40 transition"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${listingLoading ? 'animate-spin' : ''}`} />
              </button>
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

          {/* Remote Host Selector */}
          {remoteHosts.length > 0 && (
            <div className="flex items-center gap-2">
              <div className="relative flex-1 min-w-0">
                <Server className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-cyan-300" />
                <select
                  aria-label="대상 원격 호스트 선택"
                  value={targetHostId ?? ''}
                  onChange={(e) => {
                    const nextId = e.target.value;
                    if (nextId) {
                      void loadDir(nextId, null);
                    }
                  }}
                  className="w-full rounded-lg border border-slate-700/85 bg-slate-950/85 pl-8 pr-3 py-1.5 text-xs font-medium text-slate-100 focus:border-cyan-400/70 focus:outline-none"
                >
                  {remoteHosts.map((h) => (
                    <option key={h.hostId} value={h.hostId} className="bg-slate-950 text-slate-100">
                      {h.label} ({h.os === 'linux' ? 'LINUX' : 'WIN'} · {getHostStatusLabel(h)})
                    </option>
                  ))}
                </select>
              </div>
              {targetHost && (
                <span
                  className={`shrink-0 rounded-md border px-2 py-1 font-mono text-[10px] font-bold uppercase ${
                    targetHost.os === 'linux'
                      ? 'border-emerald-400/40 bg-emerald-500/15 text-emerald-200'
                      : 'border-sky-400/40 bg-sky-500/15 text-sky-200'
                  }`}
                >
                  {targetHost.os === 'linux' ? 'LINUX' : 'WIN'}
                </span>
              )}
            </div>
          )}
        </div>

        {/* Empty State: No Remote Hosts Registered */}
        {remoteHosts.length === 0 ? (
          <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain cosmos-scrollbar flex flex-col items-center justify-center p-6 text-center space-y-3">
            <div className="flex h-12 w-12 items-center justify-center rounded-2xl border border-cyan-500/35 bg-cyan-500/10 text-cyan-300">
              <Server className="h-6 w-6" />
            </div>
            <div className="space-y-1">
              <h3 className="text-sm font-bold text-slate-100">연결된 원격 은하 호스트가 없습니다</h3>
              <p className="text-xs text-slate-400 leading-relaxed">
                원격 Linux/Windows 호스트를 등록하거나 Demo Galaxies를 켜서 즉시 파일 탐색·전송을 체험할 수 있습니다.
              </p>
            </div>
            <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
              <button
                type="button"
                onClick={() => setHostRegisterOpen(true)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-cyan-400/60 bg-cyan-500/20 px-3 py-1.5 text-xs font-semibold text-cyan-100 hover:bg-cyan-500/30 transition"
              >
                <Server className="h-3.5 w-3.5" />
                <span>원격 호스트 등록</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  void setMultiGalaxyDemo(true).then(() => {
                    void openDrawerForHost();
                  });
                }}
                className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-400/55 bg-emerald-500/15 px-3 py-1.5 text-xs font-semibold text-emerald-100 hover:bg-emerald-500/25 transition"
              >
                <Sparkles className="h-3.5 w-3.5" />
                <span>Demo Galaxies 켜기</span>
              </button>
            </div>
          </div>
        ) : (
          <>
            {/* Path & Breadcrumb Bar */}
            <div className="shrink-0 px-3.5 py-2 border-b border-slate-800/80 bg-slate-950/60 space-y-2">
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  disabled={!targetHostId || listingLoading}
                  onClick={() => {
                    if (targetHostId) void loadDir(targetHostId, null);
                  }}
                  title="홈 디렉터리 (~)"
                  aria-label="홈 디렉터리"
                  className="rounded-md border border-slate-800 bg-slate-900/75 p-1.5 text-slate-300 hover:border-cyan-500/45 hover:text-cyan-100 disabled:opacity-40 transition shrink-0"
                >
                  <Home className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  disabled={!targetHostId || !currentListing?.parentPath || listingLoading}
                  onClick={() => {
                    if (targetHostId && currentListing?.parentPath) {
                      void loadDir(targetHostId, currentListing.parentPath);
                    }
                  }}
                  title="상위 폴더 (..)"
                  aria-label="상위 폴더"
                  className="rounded-md border border-slate-800 bg-slate-900/75 p-1.5 text-slate-300 hover:border-cyan-500/45 hover:text-cyan-100 disabled:opacity-40 transition shrink-0"
                >
                  <ArrowUpLeft className="h-3.5 w-3.5" />
                </button>

                {editingPath ? (
                  <form onSubmit={handlePathSubmit} className="flex-1 flex items-center gap-1 min-w-0">
                    <input
                      type="text"
                      value={pathDraft}
                      onChange={(e) => setPathDraft(e.target.value)}
                      autoFocus
                      placeholder="/home/ubuntu"
                      className="flex-1 min-w-0 rounded-md border border-cyan-400/60 bg-slate-900 px-2 py-1 font-mono text-[11px] text-cyan-100 focus:outline-none"
                    />
                    <button
                      type="submit"
                      aria-label="경로 이동"
                      className="rounded-md border border-cyan-400/50 bg-cyan-500/20 p-1 text-cyan-100 hover:bg-cyan-500/30"
                    >
                      <Check className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => setEditingPath(false)}
                      aria-label="경로 편집 취소"
                      className="rounded-md border border-slate-700 bg-slate-900 p-1 text-slate-400 hover:text-slate-100"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </form>
                ) : (
                  <div className="flex-1 min-w-0 flex items-center gap-0.5 rounded-md border border-slate-800/90 bg-slate-900/70 px-2 py-1 overflow-x-auto cosmos-scrollbar">
                    {breadcrumbs.length > 0 ? (
                      breadcrumbs.map((seg, idx) => (
                        <div key={seg.path} className="inline-flex items-center shrink-0">
                          {idx > 0 && <ChevronRight className="h-3 w-3 text-slate-600 mx-0.5" />}
                          <button
                            type="button"
                            onClick={() => {
                              if (targetHostId) void loadDir(targetHostId, seg.path);
                            }}
                            className={`rounded px-1 py-0.5 font-mono text-[11px] transition ${
                              idx === breadcrumbs.length - 1
                                ? 'text-cyan-200 font-semibold'
                                : 'text-slate-400 hover:bg-slate-800 hover:text-cyan-100'
                            }`}
                          >
                            {seg.label}
                          </button>
                        </div>
                      ))
                    ) : (
                      <span className="font-mono text-[11px] text-slate-500 truncate">
                        {listingLoading ? '경로 불러오는 중...' : '경로 없음'}
                      </span>
                    )}
                  </div>
                )}

                {!editingPath && (
                  <button
                    type="button"
                    disabled={!currentListing}
                    onClick={() => {
                      setPathDraft(currentListing?.currentPath ?? '');
                      setEditingPath(true);
                    }}
                    title="경로 직접 입력"
                    aria-label="경로 직접 입력"
                    className="rounded-md border border-slate-800 bg-slate-900/75 p-1.5 text-slate-400 hover:border-cyan-500/45 hover:text-cyan-100 disabled:opacity-40 transition shrink-0"
                  >
                    <Pencil className="h-3 w-3" />
                  </button>
                )}

                <button
                  type="button"
                  disabled={!currentListing || listingLoading}
                  onClick={() => {
                    setNewFolderOpen((v) => !v);
                    setNewFolderName('');
                  }}
                  title="새 폴더 생성"
                  aria-label="새 폴더 생성"
                  className={`rounded-md border p-1.5 transition shrink-0 disabled:opacity-40 ${
                    newFolderOpen
                      ? 'border-cyan-400/60 bg-cyan-500/20 text-cyan-100'
                      : 'border-slate-800 bg-slate-900/75 text-slate-300 hover:border-cyan-500/45 hover:text-cyan-100'
                  }`}
                >
                  <FolderPlus className="h-3.5 w-3.5" />
                </button>
              </div>

              {newFolderOpen && currentListing && (
                <form
                  onSubmit={(e) => void handleCreateFolderSubmit(e)}
                  className="flex items-center gap-1.5 rounded-lg border border-cyan-500/35 bg-cyan-950/25 px-2 py-1.5"
                >
                  <FolderPlus className="h-3.5 w-3.5 text-cyan-300 shrink-0" />
                  <input
                    type="text"
                    value={newFolderName}
                    onChange={(e) => setNewFolderName(e.target.value)}
                    placeholder="새 폴더 이름 입력..."
                    autoFocus
                    className="flex-1 min-w-0 bg-transparent text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none"
                  />
                  <button
                    type="submit"
                    disabled={!newFolderName.trim() || creatingFolder}
                    className="rounded-md border border-cyan-400/50 bg-cyan-500/20 px-2 py-0.5 text-[11px] font-semibold text-cyan-100 hover:bg-cyan-500/30 disabled:opacity-45"
                  >
                    {creatingFolder ? '생성 중...' : '생성'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setNewFolderOpen(false)}
                    className="rounded-md p-0.5 text-slate-400 hover:text-slate-200"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </form>
              )}

              {/* Search + Conflict Policy */}
              <div className="flex items-center gap-2">
                <div className="relative flex-1 min-w-0">
                  <Search className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-slate-500" />
                  <input
                    type="text"
                    value={filterText}
                    onChange={(e) => setFilterText(e.target.value)}
                    placeholder="현재 폴더 검색..."
                    className="w-full rounded-lg border border-slate-800 bg-slate-900/75 pl-8 pr-6 py-1 text-xs text-slate-100 placeholder:text-slate-500 focus:border-cyan-400/50 focus:outline-none"
                  />
                  {filterText && (
                    <button
                      type="button"
                      onClick={() => setFilterText('')}
                      aria-label="검색어 지우기"
                      className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-200"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  )}
                </div>

                <div
                  title="중복 파일명 충돌 정책"
                  className="inline-flex items-center rounded-lg border border-slate-800 bg-slate-900/80 p-0.5 shrink-0"
                >
                  <button
                    type="button"
                    onClick={() => setConflictPolicy('rename')}
                    className={`rounded-md px-2 py-0.5 font-mono text-[10px] font-semibold transition ${
                      conflictPolicy === 'rename'
                        ? 'bg-cyan-500/20 text-cyan-100 border border-cyan-400/45'
                        : 'text-slate-400 hover:text-slate-200 border border-transparent'
                    }`}
                  >
                    이름변경
                  </button>
                  <button
                    type="button"
                    onClick={() => setConflictPolicy('overwrite')}
                    className={`rounded-md px-2 py-0.5 font-mono text-[10px] font-semibold transition ${
                      conflictPolicy === 'overwrite'
                        ? 'bg-amber-500/20 text-amber-100 border border-amber-400/45'
                        : 'text-slate-400 hover:text-slate-200 border border-transparent'
                    }`}
                  >
                    덮어쓰기
                  </button>
                </div>
              </div>

              {/* Primary Upload & Batch Download Actions */}
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={!targetHostId || !currentListing || listingLoading}
                  onClick={() => {
                    if (targetHostId && currentListing) {
                      void pickAndUploadFiles(targetHostId, currentListing.currentPath);
                    }
                  }}
                  className="flex-1 inline-flex items-center justify-center gap-1.5 rounded-lg border border-cyan-400/55 bg-gradient-to-r from-cyan-500/20 to-emerald-500/20 px-3 py-1.5 text-xs font-semibold text-cyan-50 shadow-[0_0_16px_rgba(0,240,255,0.16)] transition hover:border-cyan-300/80 hover:from-cyan-500/30 hover:to-emerald-500/30 disabled:opacity-45 disabled:pointer-events-none"
                >
                  <Upload className="h-3.5 w-3.5 text-cyan-300" />
                  <span>파일 업로드</span>
                </button>

                <button
                  type="button"
                  disabled={!targetHostId || selectedFileEntries.length === 0}
                  onClick={() => {
                    if (targetHostId && selectedFileEntries.length > 0) {
                      void downloadFiles(targetHostId, selectedFileEntries);
                    }
                  }}
                  className="flex-1 inline-flex items-center justify-center gap-1.5 rounded-lg border border-amber-400/55 bg-gradient-to-r from-amber-500/20 to-fuchsia-500/20 px-3 py-1.5 text-xs font-semibold text-amber-50 shadow-[0_0_16px_rgba(250,204,21,0.14)] transition hover:border-amber-300/80 hover:from-amber-500/30 hover:to-fuchsia-500/30 disabled:opacity-40 disabled:pointer-events-none"
                >
                  <Download className="h-3.5 w-3.5 text-amber-300" />
                  <span>
                    다운로드
                    {selectedFileEntries.length > 0 ? ` (${selectedFileEntries.length})` : ''}
                  </span>
                </button>
              </div>
            </div>

            {/* Inline Action Error Banner */}
            {actionError && (
              <div className="shrink-0 mx-3.5 mt-2 flex items-start justify-between gap-2 rounded-lg border border-rose-500/45 bg-rose-950/45 px-2.5 py-2 text-[11px] text-rose-200">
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

            {/* Table Column Header */}
            <div className="shrink-0 px-3.5 py-1.5 border-b border-slate-800/80 bg-slate-900/45 flex items-center gap-2 text-[10px] font-mono uppercase tracking-wider text-slate-400">
              <input
                type="checkbox"
                checked={allFilesSelected}
                disabled={selectableFiles.length === 0}
                onChange={toggleSelectAllFiles}
                aria-label="모든 파일 선택"
                className="h-3.5 w-3.5 rounded border-slate-600 bg-slate-900 text-cyan-400 accent-cyan-400 shrink-0"
              />
              <button
                type="button"
                onClick={() => toggleSort('name')}
                className="flex-1 min-w-0 inline-flex items-center gap-1 text-left hover:text-cyan-200 transition"
              >
                <span>이름</span>
                {sortField === 'name' &&
                  (sortDir === 'asc' ? (
                    <ArrowUp className="h-3 w-3 text-cyan-300" />
                  ) : (
                    <ArrowDown className="h-3 w-3 text-cyan-300" />
                  ))}
              </button>
              <button
                type="button"
                onClick={() => toggleSort('size')}
                className="w-16 inline-flex items-center justify-end gap-0.5 hover:text-cyan-200 transition shrink-0"
              >
                <span>크기</span>
                {sortField === 'size' &&
                  (sortDir === 'asc' ? (
                    <ArrowUp className="h-3 w-3 text-cyan-300" />
                  ) : (
                    <ArrowDown className="h-3 w-3 text-cyan-300" />
                  ))}
              </button>
              <button
                type="button"
                onClick={() => toggleSort('modifiedMs')}
                className="w-20 hidden sm:inline-flex items-center justify-end gap-0.5 hover:text-cyan-200 transition shrink-0"
              >
                <span>수정일</span>
                {sortField === 'modifiedMs' &&
                  (sortDir === 'asc' ? (
                    <ArrowUp className="h-3 w-3 text-cyan-300" />
                  ) : (
                    <ArrowDown className="h-3 w-3 text-cyan-300" />
                  ))}
              </button>
              <span className="w-7 shrink-0" />
            </div>

            {/* File / Folder List */}
            <div
              onWheel={(e) => e.stopPropagation()}
              className="flex-1 min-h-0 overflow-y-auto overscroll-contain cosmos-scrollbar divide-y divide-slate-800/50"
            >
              {listingLoading && !currentListing ? (
                <div className="flex flex-col items-center justify-center py-12 gap-2 text-xs text-slate-400">
                  <Loader2 className="h-5 w-5 text-cyan-300 animate-spin" />
                  <span>원격 디렉터리 스캔 중...</span>
                </div>
              ) : listingError ? (
                <div className="p-4 space-y-2.5">
                  <div className="rounded-xl border border-rose-500/45 bg-rose-950/35 p-3 text-xs text-rose-200 space-y-1.5">
                    <div className="flex items-center gap-1.5 font-semibold text-rose-100">
                      <AlertCircle className="h-4 w-4 text-rose-300 shrink-0" />
                      <span>디렉터리 조회 실패</span>
                    </div>
                    <p className="text-[11px] text-rose-200/85 break-words leading-relaxed">
                      {listingError}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      void refreshCurrentDir();
                    }}
                    className="w-full inline-flex items-center justify-center gap-1.5 rounded-lg border border-cyan-500/45 bg-cyan-500/15 px-3 py-1.5 text-xs font-semibold text-cyan-100 hover:bg-cyan-500/25 transition"
                  >
                    <RefreshCw className="h-3.5 w-3.5" />
                    <span>다시 시도</span>
                  </button>
                </div>
              ) : filteredEntries.length === 0 ? (
                <div className="flex flex-col items-center justify-center py-12 px-4 text-center text-xs text-slate-400 space-y-1">
                  <Folder className="h-6 w-6 text-slate-600" />
                  <span>
                    {filterText ? '검색 조건과 일치하는 항목이 없습니다.' : '비어 있는 디렉터리입니다.'}
                  </span>
                </div>
              ) : (
                filteredEntries.map((entry) => {
                  const isChecked = !entry.isDir && selectedPaths.has(entry.path);
                  return (
                    <div
                      key={entry.path}
                      onDoubleClick={() => {
                        if (entry.isDir && targetHostId) {
                          void loadDir(targetHostId, entry.path);
                        } else if (!entry.isDir && targetHostId) {
                          void downloadFile(targetHostId, entry);
                        }
                      }}
                      className={`group flex items-center gap-2 px-3.5 py-2 text-xs transition ${
                        isChecked
                          ? 'bg-cyan-500/12 text-cyan-50'
                          : 'hover:bg-slate-900/75 text-slate-200'
                      }`}
                    >
                      {entry.isDir ? (
                        <span className="w-3.5 shrink-0" />
                      ) : (
                        <input
                          type="checkbox"
                          checked={isChecked}
                          onChange={() => toggleSelectFile(entry.path)}
                          aria-label={`${entry.name} 선택`}
                          className="h-3.5 w-3.5 rounded border-slate-600 bg-slate-900 text-cyan-400 accent-cyan-400 shrink-0"
                        />
                      )}

                      <button
                        type="button"
                        onClick={() => {
                          if (entry.isDir && targetHostId) {
                            void loadDir(targetHostId, entry.path);
                          } else {
                            toggleSelectFile(entry.path);
                          }
                        }}
                        title={
                          entry.permissions
                            ? `${entry.name} (${entry.permissions})`
                            : entry.name
                        }
                        className="flex-1 min-w-0 flex items-center gap-2 text-left"
                      >
                        {renderEntryIcon(entry)}
                        <span
                          className={`truncate ${
                            entry.isDir ? 'font-semibold text-cyan-100' : 'text-slate-100'
                          }`}
                        >
                          {entry.name}
                        </span>
                        {entry.readonly && (
                          <span className="rounded border border-slate-700 bg-slate-900 px-1 py-0 font-mono text-[9px] text-slate-400 shrink-0">
                            RO
                          </span>
                        )}
                      </button>

                      <span className="w-16 text-right font-mono text-[11px] tabular-nums text-slate-400 shrink-0">
                        {entry.isDir ? '폴더' : formatTotalBytes(entry.size)}
                      </span>

                      <span className="w-20 hidden sm:inline-block text-right font-mono text-[10px] tabular-nums text-slate-500 shrink-0">
                        {formatModifiedDate(entry.modifiedMs)}
                      </span>

                      <div className="w-7 flex justify-end shrink-0">
                        {!entry.isDir && targetHostId ? (
                          <button
                            type="button"
                            onClick={() => {
                              void downloadFile(targetHostId, entry);
                            }}
                            title={`${entry.name} 다운로드`}
                            aria-label={`${entry.name} 다운로드`}
                            className="rounded-md p-1 text-slate-400 opacity-75 group-hover:opacity-100 hover:bg-amber-500/20 hover:text-amber-200 transition"
                          >
                            <Download className="h-3.5 w-3.5" />
                          </button>
                        ) : null}
                      </div>
                    </div>
                  );
                })
              )}
            </div>

            {/* Footer Drop Hint + Download Default Path Info */}
            <div className="shrink-0 px-3.5 py-2 border-t border-cyan-500/15 bg-slate-900/55 flex items-center justify-between gap-2 text-[10px] text-slate-400">
              <span className="truncate">
                로컬 파일을 창으로 드래그해 즉시 업로드 · 다운로드 시 저장 위치 선택
              </span>
              {lastDownloadDir && (
                <span
                  title={`최근 다운로드 기본 폴더: ${lastDownloadDir}`}
                  className="font-mono text-[10px] text-cyan-300/80 truncate max-w-[140px] shrink-0"
                >
                  ↓ {extractBaseName(lastDownloadDir) || lastDownloadDir}
                </span>
              )}
            </div>
          </>
        )}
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
