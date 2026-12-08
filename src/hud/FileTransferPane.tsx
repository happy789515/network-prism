import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type FormEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import {
  AlertCircle,
  ArrowDown,
  ArrowLeft,
  ArrowRight,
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
  FolderInput,
  FolderOpen,
  FolderPlus,
  HardDrive,
  Home,
  Loader2,
  Monitor,
  Pencil,
  RefreshCw,
  Search,
  Server,
  Sparkles,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import type { HostInfoDto } from '../types/network';
import type {
  LocalDriveDto,
  LocalDriveKind,
  RemoteFileEntryDto,
  TransferPaneSide,
  TransferTransport,
} from '../types/fileTransfer';
import { formatTotalBytes } from './hudUtils';

type SortField = 'name' | 'size' | 'modifiedMs';
type SortDir = 'asc' | 'desc';

const EMPTY_ENTRIES: RemoteFileEntryDto[] = [];
const EMPTY_DRIVES: LocalDriveDto[] = [];
const EMPTY_REMOTE_HOSTS: HostInfoDto[] = [];

export interface InterPaneDragPayload {
  sourcePane: TransferPaneSide;
  entries: RemoteFileEntryDto[];
}

export interface FileTransferPaneHandle {
  openNewFolder: () => void;
  openRenameSelected: () => void;
  openDeleteSelected: () => void;
}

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

function normalizePathForCompare(path: string): string {
  const trimmed = path.trim();
  if (/^[A-Za-z]:/.test(trimmed)) {
    const norm = trimmed.replace(/\//g, '\\').replace(/\\+$/, '');
    return (norm.length === 2 ? `${norm}\\` : norm).toLowerCase();
  }
  if (trimmed === '/') return '/';
  return trimmed.replace(/\/+$/, '');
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

function renderDriveIcon(kind: LocalDriveKind): JSX.Element {
  switch (kind) {
    case 'home':
      return <Home className="h-3 w-3 shrink-0" />;
    case 'downloads':
      return <Download className="h-3 w-3 shrink-0" />;
    case 'desktop':
      return <Monitor className="h-3 w-3 shrink-0" />;
    case 'documents':
      return <FileText className="h-3 w-3 shrink-0" />;
    case 'drive':
    default:
      return <HardDrive className="h-3 w-3 shrink-0" />;
  }
}

function renderEntryIcon(entry: RemoteFileEntryDto, side: TransferPaneSide): JSX.Element {
  if (entry.isDir) {
    return (
      <Folder
        className={`h-4 w-4 shrink-0 ${side === 'local' ? 'text-cyan-300' : 'text-amber-300'}`}
      />
    );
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

export interface FileTransferPaneProps {
  side: TransferPaneSide;
  isActive: boolean;
  onActivate: () => void;

  // Directory state
  currentPath: string | null;
  parentPath: string | null;
  separator: '/' | '\\';
  entries: RemoteFileEntryDto[];
  loading: boolean;
  error: string | null;

  // Local-specific
  drives?: LocalDriveDto[];
  onOpenExplorer?: (path: string) => Promise<void>;
  onRenameEntry?: (path: string, newName: string) => Promise<void>;
  onDeleteEntries?: (entries: RemoteFileEntryDto[]) => Promise<void>;

  // Remote-specific
  remoteHosts?: HostInfoDto[];
  selectedHostId?: string | null;
  selectedHost?: HostInfoDto | null;
  transport?: TransferTransport | null;
  onSelectHost?: (hostId: string) => void;
  onPickAndUploadFiles?: () => void;
  onSaveAsFile?: (entry: RemoteFileEntryDto) => void;
  onOpenHostRegister?: () => void;
  onEnableDemoGalaxies?: () => void;

  // Navigation & folder actions
  onLoadDir: (path: string | null) => Promise<void> | void;
  onRefresh: () => Promise<void> | void;
  onCreateFolder: (parentPath: string, name: string) => Promise<void>;

  // Transfer & selection
  canTransferToOpposite: boolean;
  onQuickTransferFile: (entry: RemoteFileEntryDto) => void;
  onSelectionChange: (selectedEntries: RemoteFileEntryDto[]) => void;

  // Inter-pane Drag & Drop
  dragPayload: InterPaneDragPayload | null;
  onDragStartPayload: (payload: InterPaneDragPayload) => void;
  onDragEndPayload: () => void;
  onDropFromOpposite: (entries: RemoteFileEntryDto[], targetDir: string) => void;
}

export const FileTransferPane = forwardRef<FileTransferPaneHandle, FileTransferPaneProps>(
  function FileTransferPane(props, ref) {
    const {
      side,
      isActive,
      onActivate,
      currentPath,
      parentPath,
      separator,
      entries,
      loading,
      error,
      drives = EMPTY_DRIVES,
      onOpenExplorer,
      onRenameEntry,
      onDeleteEntries,
      remoteHosts = EMPTY_REMOTE_HOSTS,
      selectedHostId,
      selectedHost,
      transport,
      onSelectHost,
      onPickAndUploadFiles,
      onSaveAsFile,
      onOpenHostRegister,
      onEnableDemoGalaxies,
      onLoadDir,
      onRefresh,
      onCreateFolder,
      canTransferToOpposite,
      onQuickTransferFile,
      onSelectionChange,
      dragPayload,
      onDragStartPayload,
      onDragEndPayload,
      onDropFromOpposite,
    } = props;

    const isLocal = side === 'local';

    const [filterText, setFilterText] = useState('');
    const [sortField, setSortField] = useState<SortField>('name');
    const [sortDir, setSortDir] = useState<SortDir>('asc');
    const [selectedPaths, setSelectedPaths] = useState<Set<string>>(() => new Set());
    const anchorPathRef = useRef<string | null>(null);
    const lastSelectionKeyRef = useRef<string | null>(null);

    const [editingPath, setEditingPath] = useState(false);
    const [pathDraft, setPathDraft] = useState('');

    const [newFolderOpen, setNewFolderOpen] = useState(false);
    const [newFolderName, setNewFolderName] = useState('');
    const [creatingFolder, setCreatingFolder] = useState(false);

    const [renameTarget, setRenameTarget] = useState<RemoteFileEntryDto | null>(null);
    const [renameDraft, setRenameDraft] = useState('');
    const [renaming, setRenaming] = useState(false);

    const [deleteConfirmEntries, setDeleteConfirmEntries] = useState<RemoteFileEntryDto[] | null>(
      null,
    );
    const [deleting, setDeleting] = useState(false);
    const [paneInlineError, setPaneInlineError] = useState<string | null>(null);

    const [isPaneDragOver, setIsPaneDragOver] = useState(false);
    const [dragOverSubfolderPath, setDragOverSubfolderPath] = useState<string | null>(null);

    // Reset transient folder state when directory/host changes
    useEffect(() => {
      setSelectedPaths((prev) => (prev.size === 0 ? prev : new Set()));
      anchorPathRef.current = null;
      setFilterText('');
      setEditingPath(false);
      setNewFolderOpen(false);
      setNewFolderName('');
      setRenameTarget(null);
      setRenameDraft('');
      setDeleteConfirmEntries(null);
      setPaneInlineError(null);
    }, [selectedHostId, currentPath]);

    // Clear drag-over state if drag payload clears externally
    useEffect(() => {
      if (!dragPayload) {
        setIsPaneDragOver(false);
        setDragOverSubfolderPath(null);
      }
    }, [dragPayload]);

    // Prune stale selected paths when entries refresh within the same directory
    useEffect(() => {
      setSelectedPaths((prev) => {
        if (prev.size === 0) return prev;
        const validPaths = new Set(entries.map((e) => e.path));
        let changed = false;
        const next = new Set<string>();
        for (const p of prev) {
          if (validPaths.has(p)) {
            next.add(p);
          } else {
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    }, [entries]);

    const filteredEntries = useMemo(() => {
      const q = filterText.trim().toLowerCase();
      const list = q ? entries.filter((e) => e.name.toLowerCase().includes(q)) : [...entries];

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
    }, [entries, filterText, sortField, sortDir]);

    const selectedEntries = useMemo(() => {
      if (selectedPaths.size === 0) return EMPTY_ENTRIES;
      const matched = filteredEntries.filter((e) => selectedPaths.has(e.path));
      return matched.length === 0 ? EMPTY_ENTRIES : matched;
    }, [filteredEntries, selectedPaths]);

    const selectableFiles = useMemo(
      () => filteredEntries.filter((e) => !e.isDir),
      [filteredEntries],
    );

    const selectedFiles = useMemo(
      () => selectedEntries.filter((e) => !e.isDir),
      [selectedEntries],
    );

    const selectedBytes = useMemo(
      () => selectedFiles.reduce((acc, f) => acc + Math.max(0, f.size), 0),
      [selectedFiles],
    );

    const allFilesSelected =
      selectableFiles.length > 0 && selectedFiles.length === selectableFiles.length;

    useEffect(() => {
      const selectionKey = selectedEntries.map((e) => e.path).join('\0');
      if (lastSelectionKeyRef.current === selectionKey) return;
      lastSelectionKeyRef.current = selectionKey;
      onSelectionChange(selectedEntries);
    }, [selectedEntries, onSelectionChange]);

    const breadcrumbs = useMemo(() => {
      if (!currentPath) return [];
      return buildBreadcrumbs(currentPath, separator);
    }, [currentPath, separator]);

    const openNewFolder = useCallback(() => {
      if (!currentPath) return;
      setRenameTarget(null);
      setDeleteConfirmEntries(null);
      setPaneInlineError(null);
      setNewFolderOpen(true);
      setNewFolderName('');
    }, [currentPath]);

    const openRenameSelected = useCallback(() => {
      if (!isLocal || !onRenameEntry) return;
      if (selectedEntries.length !== 1) return;
      const target = selectedEntries[0];
      setNewFolderOpen(false);
      setDeleteConfirmEntries(null);
      setPaneInlineError(null);
      setRenameTarget(target);
      setRenameDraft(target.name);
    }, [isLocal, onRenameEntry, selectedEntries]);

    const openDeleteSelected = useCallback(() => {
      if (!isLocal || !onDeleteEntries) return;
      if (selectedEntries.length === 0) return;
      setNewFolderOpen(false);
      setRenameTarget(null);
      setPaneInlineError(null);
      setDeleteConfirmEntries(selectedEntries);
    }, [isLocal, onDeleteEntries, selectedEntries]);

    useImperativeHandle(
      ref,
      () => ({
        openNewFolder,
        openRenameSelected,
        openDeleteSelected,
      }),
      [openNewFolder, openRenameSelected, openDeleteSelected],
    );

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

    const handleCheckboxToggle = useCallback((path: string) => {
      anchorPathRef.current = path;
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

    const handleRowClick = useCallback(
      (e: ReactMouseEvent<HTMLDivElement>, entry: RemoteFileEntryDto) => {
        const isCtrl = e.ctrlKey || e.metaKey;
        const isShift = e.shiftKey;

        if (isShift && anchorPathRef.current) {
          const anchorIdx = filteredEntries.findIndex((item) => item.path === anchorPathRef.current);
          const targetIdx = filteredEntries.findIndex((item) => item.path === entry.path);
          if (anchorIdx >= 0 && targetIdx >= 0) {
            const start = Math.min(anchorIdx, targetIdx);
            const end = Math.max(anchorIdx, targetIdx);
            setSelectedPaths((prev) => {
              const next = isCtrl ? new Set(prev) : new Set<string>();
              for (let i = start; i <= end; i += 1) {
                next.add(filteredEntries[i].path);
              }
              return next;
            });
            return;
          }
        }

        if (isCtrl) {
          anchorPathRef.current = entry.path;
          setSelectedPaths((prev) => {
            const next = new Set(prev);
            if (next.has(entry.path)) {
              next.delete(entry.path);
            } else {
              next.add(entry.path);
            }
            return next;
          });
          return;
        }

        anchorPathRef.current = entry.path;
        setSelectedPaths(new Set([entry.path]));
      },
      [filteredEntries],
    );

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
      const trimmed = pathDraft.trim();
      setEditingPath(false);
      if (trimmed) {
        void onLoadDir(trimmed);
      }
    };

    const handleCreateFolderSubmit = async (e: FormEvent) => {
      e.preventDefault();
      if (!currentPath || !newFolderName.trim()) return;
      setCreatingFolder(true);
      setPaneInlineError(null);
      try {
        await onCreateFolder(currentPath, newFolderName.trim());
        setNewFolderOpen(false);
        setNewFolderName('');
      } catch (err) {
        setPaneInlineError(err instanceof Error ? err.message : String(err));
      } finally {
        setCreatingFolder(false);
      }
    };

    const handleRenameSubmit = async (e: FormEvent) => {
      e.preventDefault();
      if (!renameTarget || !onRenameEntry) return;
      const trimmed = renameDraft.trim();
      if (!trimmed || trimmed === renameTarget.name) {
        setRenameTarget(null);
        return;
      }
      setRenaming(true);
      setPaneInlineError(null);
      try {
        await onRenameEntry(renameTarget.path, trimmed);
        setRenameTarget(null);
        setRenameDraft('');
      } catch (err) {
        setPaneInlineError(err instanceof Error ? err.message : String(err));
      } finally {
        setRenaming(false);
      }
    };

    const handleConfirmDelete = async () => {
      if (!deleteConfirmEntries || deleteConfirmEntries.length === 0 || !onDeleteEntries) return;
      setDeleting(true);
      setPaneInlineError(null);
      try {
        await onDeleteEntries(deleteConfirmEntries);
        setDeleteConfirmEntries(null);
      } catch (err) {
        setPaneInlineError(err instanceof Error ? err.message : String(err));
      } finally {
        setDeleting(false);
      }
    };

    const acceptsDrop = Boolean(
      dragPayload &&
        dragPayload.sourcePane !== side &&
        dragPayload.entries.length > 0 &&
        currentPath &&
        (isLocal || Boolean(selectedHostId)),
    );

    const handlePaneDragOver = (e: DragEvent<HTMLDivElement>) => {
      if (!acceptsDrop) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
      if (!isPaneDragOver) setIsPaneDragOver(true);
    };

    const handlePaneDragLeave = (e: DragEvent<HTMLDivElement>) => {
      if (!acceptsDrop) return;
      if (e.currentTarget.contains(e.relatedTarget as Node)) return;
      setIsPaneDragOver(false);
      setDragOverSubfolderPath(null);
    };

    const handlePaneDrop = (e: DragEvent<HTMLDivElement>) => {
      if (!acceptsDrop || !dragPayload || !currentPath) return;
      e.preventDefault();
      e.stopPropagation();
      const targetDir = dragOverSubfolderPath ?? currentPath;
      setIsPaneDragOver(false);
      setDragOverSubfolderPath(null);
      onDropFromOpposite(dragPayload.entries, targetDir);
      onDragEndPayload();
    };

    const normalizedCurrent = currentPath ? normalizePathForCompare(currentPath) : '';
    const transportBadge = transport
      ? getTransportBadge(transport)
      : selectedHost?.isDemo
        ? getTransportBadge('demo')
        : null;

    const dirCount = entries.filter((e) => e.isDir).length;
    const fileCount = entries.length - dirCount;

    const containerBorderClass = isActive
      ? isLocal
        ? 'border-cyan-400/70 ring-1 ring-cyan-400/35 shadow-[0_0_22px_rgba(34,211,238,0.14)]'
        : 'border-amber-400/70 ring-1 ring-amber-400/35 shadow-[0_0_22px_rgba(251,191,36,0.12)]'
      : 'border-slate-800/85 hover:border-slate-700/90';

    const showRemoteEmptyState = !isLocal && remoteHosts.length === 0;

    return (
      <section
        onPointerDown={onActivate}
        aria-label={isLocal ? '내 PC 로컬 파일 탐색기' : '원격 서버 파일 탐색기'}
        className={`flex-1 min-w-0 min-h-0 flex flex-col rounded-xl border bg-slate-950/75 overflow-hidden transition-all ${containerBorderClass}`}
      >
        {/* Pane Identity Header */}
        <div
          className={`shrink-0 px-2.5 py-2 border-b space-y-1.5 ${
            isLocal
              ? 'border-cyan-500/20 bg-gradient-to-r from-cyan-950/45 via-slate-900/75 to-emerald-950/30'
              : 'border-amber-500/20 bg-gradient-to-r from-amber-950/40 via-slate-900/75 to-violet-950/35'
          }`}
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 min-w-0">
              <span
                className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-md border ${
                  isLocal
                    ? 'border-cyan-400/45 bg-cyan-500/15 text-cyan-200'
                    : 'border-amber-400/45 bg-amber-500/15 text-amber-200'
                }`}
              >
                {isLocal ? <Monitor className="h-3.5 w-3.5" /> : <Server className="h-3.5 w-3.5" />}
              </span>
              <span
                className={`font-mono text-[11px] font-bold tracking-wider uppercase truncate ${
                  isLocal ? 'text-cyan-100' : 'text-amber-100'
                }`}
              >
                {isLocal ? '내 PC · LOCAL' : '원격 서버 · REMOTE'}
              </span>
              {isActive && (
                <span
                  className={`rounded-full border px-1.5 py-0 font-mono text-[8px] font-bold tracking-widest uppercase shrink-0 ${
                    isLocal
                      ? 'border-cyan-400/60 bg-cyan-500/20 text-cyan-200'
                      : 'border-amber-400/60 bg-amber-500/20 text-amber-200'
                  }`}
                >
                  ACTIVE
                </span>
              )}
              {!isLocal && transportBadge && (
                <span
                  className={`rounded border px-1.5 py-0 font-mono text-[9px] font-bold tracking-wider shrink-0 ${transportBadge.className}`}
                >
                  {transportBadge.label}
                </span>
              )}
            </div>

            {/* Pane Action Toolbar */}
            <div className="flex items-center gap-1 shrink-0">
              {isLocal && onOpenExplorer && (
                <button
                  type="button"
                  disabled={!currentPath}
                  onClick={() => {
                    if (currentPath) void onOpenExplorer(currentPath);
                  }}
                  title="Windows 탐색기에서 현재 폴더 열기"
                  aria-label="탐색기에서 열기"
                  className="rounded-md border border-slate-800 bg-slate-900/75 p-1 text-slate-300 hover:border-cyan-400/50 hover:text-cyan-100 disabled:opacity-40 transition"
                >
                  <FolderOpen className="h-3.5 w-3.5" />
                </button>
              )}

              {!isLocal && onPickAndUploadFiles && (
                <button
                  type="button"
                  disabled={!selectedHostId || !currentPath || loading}
                  onClick={onPickAndUploadFiles}
                  title="OS 파일 선택 대화상자로 업로드"
                  className="inline-flex items-center gap-1 rounded-md border border-slate-700/80 bg-slate-900/75 px-1.5 py-0.5 text-[10px] font-medium text-slate-200 hover:border-amber-400/50 hover:text-amber-100 disabled:opacity-40 transition"
                >
                  <Upload className="h-3 w-3 text-cyan-300" />
                  <span className="hidden sm:inline">파일 선택</span>
                </button>
              )}

              <button
                type="button"
                disabled={!currentPath || loading || (!isLocal && !selectedHostId)}
                onClick={() => {
                  if (newFolderOpen) {
                    setNewFolderOpen(false);
                  } else {
                    openNewFolder();
                  }
                }}
                title="새 폴더 (F7)"
                aria-label="새 폴더"
                className={`rounded-md border p-1 transition disabled:opacity-40 ${
                  newFolderOpen
                    ? isLocal
                      ? 'border-cyan-400/60 bg-cyan-500/20 text-cyan-100'
                      : 'border-amber-400/60 bg-amber-500/20 text-amber-100'
                    : 'border-slate-800 bg-slate-900/75 text-slate-300 hover:border-slate-600 hover:text-slate-100'
                }`}
              >
                <FolderPlus className="h-3.5 w-3.5" />
              </button>

              {isLocal && onRenameEntry && (
                <button
                  type="button"
                  disabled={selectedEntries.length !== 1 || loading}
                  onClick={openRenameSelected}
                  title="이름 변경 (F2)"
                  aria-label="이름 변경"
                  className={`rounded-md border p-1 transition disabled:opacity-35 ${
                    renameTarget
                      ? 'border-cyan-400/60 bg-cyan-500/20 text-cyan-100'
                      : 'border-slate-800 bg-slate-900/75 text-slate-300 hover:border-cyan-400/50 hover:text-cyan-100'
                  }`}
                >
                  <Pencil className="h-3.5 w-3.5" />
                </button>
              )}

              {isLocal && onDeleteEntries && (
                <button
                  type="button"
                  disabled={selectedEntries.length === 0 || loading}
                  onClick={openDeleteSelected}
                  title="선택 항목 삭제 (Del)"
                  aria-label="선택 항목 삭제"
                  className={`rounded-md border p-1 transition disabled:opacity-35 ${
                    deleteConfirmEntries
                      ? 'border-rose-400/60 bg-rose-500/20 text-rose-100'
                      : 'border-slate-800 bg-slate-900/75 text-slate-300 hover:border-rose-400/50 hover:text-rose-200'
                  }`}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              )}

              <button
                type="button"
                disabled={loading || (!isLocal && !selectedHostId)}
                onClick={() => {
                  void onRefresh();
                }}
                title="새로고침"
                aria-label="새로고침"
                className="rounded-md border border-slate-800 bg-slate-900/75 p-1 text-slate-300 hover:border-slate-600 hover:text-slate-100 disabled:opacity-40 transition"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
              </button>
            </div>
          </div>

          {/* Local Drive & Shortcut Pill Bar */}
          {isLocal && drives.length > 0 && (
            <div className="flex items-center gap-1 overflow-x-auto cosmos-scrollbar pb-0.5">
              {drives.map((drive) => {
                const activeDrive =
                  normalizedCurrent !== '' &&
                  normalizedCurrent === normalizePathForCompare(drive.path);
                return (
                  <button
                    key={`${drive.kind}-${drive.path}`}
                    type="button"
                    onClick={() => {
                      void onLoadDir(drive.path);
                    }}
                    title={drive.path}
                    className={`inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 font-mono text-[10px] shrink-0 transition ${
                      activeDrive
                        ? 'border-cyan-400/65 bg-cyan-500/20 text-cyan-100 font-semibold'
                        : 'border-slate-800 bg-slate-900/80 text-slate-300 hover:border-cyan-500/40 hover:text-cyan-100'
                    }`}
                  >
                    {renderDriveIcon(drive.kind)}
                    <span>{drive.label}</span>
                  </button>
                );
              })}
            </div>
          )}

          {/* Remote Host Dropdown Selector */}
          {!isLocal && remoteHosts.length > 0 && onSelectHost && (
            <div className="flex items-center gap-1.5">
              <div className="relative flex-1 min-w-0">
                <Server className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 h-3 w-3 text-amber-300" />
                <select
                  aria-label="대상 원격 호스트 선택"
                  value={selectedHostId ?? ''}
                  onChange={(e) => {
                    const nextId = e.target.value;
                    if (nextId) onSelectHost(nextId);
                  }}
                  className="w-full rounded-md border border-slate-700/85 bg-slate-950/90 pl-7 pr-2 py-1 text-[11px] font-medium text-slate-100 focus:border-amber-400/70 focus:outline-none"
                >
                  {remoteHosts.map((h) => (
                    <option key={h.hostId} value={h.hostId} className="bg-slate-950 text-slate-100">
                      {h.label} ({h.os === 'linux' ? 'LINUX' : 'WIN'} · {getHostStatusLabel(h)})
                    </option>
                  ))}
                </select>
              </div>
              {selectedHost && (
                <span
                  className={`shrink-0 rounded border px-1.5 py-0.5 font-mono text-[9px] font-bold uppercase ${
                    selectedHost.os === 'linux'
                      ? 'border-emerald-400/40 bg-emerald-500/15 text-emerald-200'
                      : 'border-sky-400/40 bg-sky-500/15 text-sky-200'
                  }`}
                >
                  {selectedHost.os === 'linux' ? 'LINUX' : 'WIN'}
                </span>
              )}
            </div>
          )}
        </div>

        {/* Remote Empty State */}
        {showRemoteEmptyState ? (
          <div className="flex-1 min-h-0 overflow-y-auto cosmos-scrollbar flex flex-col items-center justify-center p-5 text-center space-y-3">
            <div className="flex h-11 w-11 items-center justify-center rounded-2xl border border-amber-500/35 bg-amber-500/10 text-amber-300">
              <Server className="h-5 w-5" />
            </div>
            <div className="space-y-1">
              <h3 className="text-xs font-bold text-slate-100">연결된 원격 은하 호스트가 없습니다</h3>
              <p className="text-[11px] text-slate-400 leading-relaxed">
                원격 호스트를 등록하거나 Demo Galaxies를 켜서 즉시 양방향 파일 전송을 테스트할 수 있습니다.
              </p>
            </div>
            <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
              {onOpenHostRegister && (
                <button
                  type="button"
                  onClick={onOpenHostRegister}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-amber-400/60 bg-amber-500/20 px-2.5 py-1.5 text-[11px] font-semibold text-amber-100 hover:bg-amber-500/30 transition"
                >
                  <Server className="h-3.5 w-3.5" />
                  <span>원격 호스트 등록</span>
                </button>
              )}
              {onEnableDemoGalaxies && (
                <button
                  type="button"
                  onClick={onEnableDemoGalaxies}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-400/55 bg-emerald-500/15 px-2.5 py-1.5 text-[11px] font-semibold text-emerald-100 hover:bg-emerald-500/25 transition"
                >
                  <Sparkles className="h-3.5 w-3.5" />
                  <span>Demo Galaxies 켜기</span>
                </button>
              )}
            </div>
          </div>
        ) : (
          <>
            {/* Path & Search Bar */}
            <div className="shrink-0 px-2.5 py-1.5 border-b border-slate-800/80 bg-slate-950/60 space-y-1.5">
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  disabled={loading || (!isLocal && !selectedHostId)}
                  onClick={() => {
                    void onLoadDir(null);
                  }}
                  title="홈 디렉터리 (~)"
                  aria-label="홈 디렉터리"
                  className="rounded-md border border-slate-800 bg-slate-900/75 p-1 text-slate-300 hover:border-slate-600 hover:text-slate-100 disabled:opacity-40 transition shrink-0"
                >
                  <Home className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  disabled={!parentPath || loading || (!isLocal && !selectedHostId)}
                  onClick={() => {
                    if (parentPath) void onLoadDir(parentPath);
                  }}
                  title="상위 폴더 (.. / Backspace)"
                  aria-label="상위 폴더"
                  className="rounded-md border border-slate-800 bg-slate-900/75 p-1 text-slate-300 hover:border-slate-600 hover:text-slate-100 disabled:opacity-40 transition shrink-0"
                >
                  <ArrowUpLeft className="h-3.5 w-3.5" />
                </button>

                {editingPath ? (
                  <form onSubmit={handlePathSubmit} className="flex-1 flex items-center gap-1 min-w-0">
                    <input
                      type="text"
                      value={pathDraft}
                      onChange={(e) => setPathDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Escape') {
                          e.stopPropagation();
                          setEditingPath(false);
                        }
                      }}
                      autoFocus
                      placeholder={isLocal ? 'C:\\Users' : '/home/ubuntu'}
                      className={`flex-1 min-w-0 rounded-md border bg-slate-900 px-2 py-0.5 font-mono text-[11px] focus:outline-none ${
                        isLocal
                          ? 'border-cyan-400/60 text-cyan-100'
                          : 'border-amber-400/60 text-amber-100'
                      }`}
                    />
                    <button
                      type="submit"
                      aria-label="경로 이동"
                      className={`rounded-md border p-1 ${
                        isLocal
                          ? 'border-cyan-400/50 bg-cyan-500/20 text-cyan-100 hover:bg-cyan-500/30'
                          : 'border-amber-400/50 bg-amber-500/20 text-amber-100 hover:bg-amber-500/30'
                      }`}
                    >
                      <Check className="h-3 w-3" />
                    </button>
                    <button
                      type="button"
                      onClick={() => setEditingPath(false)}
                      aria-label="경로 편집 취소"
                      className="rounded-md border border-slate-700 bg-slate-900 p-1 text-slate-400 hover:text-slate-100"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </form>
                ) : (
                  <div
                    onClick={(e) => {
                      if (e.target === e.currentTarget && currentPath) {
                        setPathDraft(currentPath);
                        setEditingPath(true);
                      }
                    }}
                    onDoubleClick={() => {
                      if (!currentPath) return;
                      setPathDraft(currentPath);
                      setEditingPath(true);
                    }}
                    title="클릭하여 상위 경로 이동 · 빈 공간 클릭/더블클릭으로 경로 직접 입력"
                    className="flex-1 min-w-0 flex items-center gap-0.5 rounded-md border border-slate-800/90 bg-slate-900/70 px-1.5 py-0.5 overflow-x-auto cosmos-scrollbar cursor-text"
                  >
                    {breadcrumbs.length > 0 ? (
                      breadcrumbs.map((seg, idx) => (
                        <div key={seg.path} className="inline-flex items-center shrink-0">
                          {idx > 0 && <ChevronRight className="h-2.5 w-2.5 text-slate-600 mx-0.5" />}
                          <button
                            type="button"
                            onClick={() => {
                              void onLoadDir(seg.path);
                            }}
                            className={`rounded px-1 py-0.5 font-mono text-[10px] transition ${
                              idx === breadcrumbs.length - 1
                                ? isLocal
                                  ? 'text-cyan-200 font-semibold'
                                  : 'text-amber-200 font-semibold'
                                : 'text-slate-400 hover:bg-slate-800 hover:text-slate-100'
                            }`}
                          >
                            {seg.label}
                          </button>
                        </div>
                      ))
                    ) : (
                      <span className="font-mono text-[10px] text-slate-500 truncate px-1">
                        {loading ? '경로 불러오는 중...' : '경로 없음'}
                      </span>
                    )}
                  </div>
                )}

                {!editingPath && (
                  <button
                    type="button"
                    disabled={!currentPath}
                    onClick={() => {
                      setPathDraft(currentPath ?? '');
                      setEditingPath(true);
                    }}
                    title="경로 직접 입력"
                    aria-label="경로 직접 입력"
                    className="rounded-md border border-slate-800 bg-slate-900/75 p-1 text-slate-400 hover:border-slate-600 hover:text-slate-100 disabled:opacity-40 transition shrink-0"
                  >
                    <Pencil className="h-3 w-3" />
                  </button>
                )}
              </div>

              {/* Filter Search */}
              <div className="relative">
                <Search className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 h-3 w-3 text-slate-500" />
                <input
                  type="text"
                  value={filterText}
                  onChange={(e) => setFilterText(e.target.value)}
                  placeholder="현재 폴더 필터..."
                  className={`w-full rounded-md border border-slate-800 bg-slate-900/75 pl-7 pr-6 py-1 text-[11px] text-slate-100 placeholder:text-slate-500 focus:outline-none ${
                    isLocal ? 'focus:border-cyan-400/50' : 'focus:border-amber-400/50'
                  }`}
                />
                {filterText && (
                  <button
                    type="button"
                    onClick={() => setFilterText('')}
                    aria-label="검색어 지우기"
                    className="absolute right-1.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-200"
                  >
                    <X className="h-3 w-3" />
                  </button>
                )}
              </div>

              {/* Inline New Folder (F7) */}
              {newFolderOpen && currentPath && (
                <form
                  onSubmit={(e) => void handleCreateFolderSubmit(e)}
                  className={`flex items-center gap-1.5 rounded-lg border px-2 py-1 ${
                    isLocal
                      ? 'border-cyan-500/40 bg-cyan-950/30'
                      : 'border-amber-500/40 bg-amber-950/30'
                  }`}
                >
                  <FolderPlus
                    className={`h-3.5 w-3.5 shrink-0 ${
                      isLocal ? 'text-cyan-300' : 'text-amber-300'
                    }`}
                  />
                  <input
                    type="text"
                    value={newFolderName}
                    onChange={(e) => setNewFolderName(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape') {
                        e.stopPropagation();
                        setNewFolderOpen(false);
                      }
                    }}
                    placeholder="새 폴더 이름..."
                    autoFocus
                    className="flex-1 min-w-0 bg-transparent text-[11px] text-slate-100 placeholder:text-slate-500 focus:outline-none"
                  />
                  <button
                    type="submit"
                    disabled={!newFolderName.trim() || creatingFolder}
                    className={`rounded border px-2 py-0.5 text-[10px] font-semibold disabled:opacity-45 ${
                      isLocal
                        ? 'border-cyan-400/50 bg-cyan-500/20 text-cyan-100 hover:bg-cyan-500/30'
                        : 'border-amber-400/50 bg-amber-500/20 text-amber-100 hover:bg-amber-500/30'
                    }`}
                  >
                    {creatingFolder ? '생성 중' : '생성'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setNewFolderOpen(false)}
                    className="rounded p-0.5 text-slate-400 hover:text-slate-200"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </form>
              )}

              {/* Inline Rename (F2, Local Pane) */}
              {renameTarget && isLocal && (
                <form
                  onSubmit={(e) => void handleRenameSubmit(e)}
                  className="flex items-center gap-1.5 rounded-lg border border-cyan-500/45 bg-cyan-950/35 px-2 py-1"
                >
                  <Pencil className="h-3.5 w-3.5 text-cyan-300 shrink-0" />
                  <input
                    type="text"
                    value={renameDraft}
                    onChange={(e) => setRenameDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape') {
                        e.stopPropagation();
                        setRenameTarget(null);
                      }
                    }}
                    autoFocus
                    className="flex-1 min-w-0 bg-transparent text-[11px] text-cyan-50 focus:outline-none"
                  />
                  <button
                    type="submit"
                    disabled={!renameDraft.trim() || renaming}
                    className="rounded border border-cyan-400/55 bg-cyan-500/25 px-2 py-0.5 text-[10px] font-semibold text-cyan-100 hover:bg-cyan-500/35 disabled:opacity-45"
                  >
                    {renaming ? '변경 중' : '이름 변경'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setRenameTarget(null)}
                    className="rounded p-0.5 text-slate-400 hover:text-slate-200"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </form>
              )}

              {/* Inline Delete Confirmation Bar (Del, Local Pane — NO window.confirm) */}
              {deleteConfirmEntries && deleteConfirmEntries.length > 0 && isLocal && (
                <div className="flex items-center justify-between gap-2 rounded-lg border border-rose-500/50 bg-rose-950/45 px-2.5 py-1.5 text-[11px]">
                  <div className="flex items-center gap-1.5 min-w-0 text-rose-100">
                    <Trash2 className="h-3.5 w-3.5 text-rose-300 shrink-0" />
                    <span className="truncate">
                      {deleteConfirmEntries.length === 1
                        ? `'${deleteConfirmEntries[0].name}' 항목을 삭제할까요?`
                        : `선택한 ${deleteConfirmEntries.length}개 항목을 삭제할까요?`}
                    </span>
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      disabled={deleting}
                      onClick={() => {
                        void handleConfirmDelete();
                      }}
                      className="rounded border border-rose-400/60 bg-rose-500/30 px-2 py-0.5 text-[10px] font-semibold text-rose-50 hover:bg-rose-500/45 disabled:opacity-50"
                    >
                      {deleting ? '삭제 중' : '삭제 확인'}
                    </button>
                    <button
                      type="button"
                      disabled={deleting}
                      onClick={() => setDeleteConfirmEntries(null)}
                      className="rounded border border-slate-700 bg-slate-900/80 px-2 py-0.5 text-[10px] text-slate-300 hover:text-slate-100"
                    >
                      취소
                    </button>
                  </div>
                </div>
              )}

              {/* Inline Pane Operation Error */}
              {paneInlineError && (
                <div className="flex items-center justify-between gap-2 rounded-lg border border-rose-500/45 bg-rose-950/40 px-2 py-1 text-[10px] text-rose-200">
                  <span className="truncate">{paneInlineError}</span>
                  <button
                    type="button"
                    onClick={() => setPaneInlineError(null)}
                    className="text-rose-300 hover:text-rose-100 shrink-0"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </div>
              )}
            </div>

            {/* Sortable Column Header */}
            <div className="shrink-0 px-2.5 py-1 border-b border-slate-800/80 bg-slate-900/45 flex items-center gap-1.5 text-[10px] font-mono uppercase tracking-wider text-slate-400">
              <input
                type="checkbox"
                checked={allFilesSelected}
                disabled={selectableFiles.length === 0}
                onChange={toggleSelectAllFiles}
                aria-label="모든 파일 선택"
                className={`h-3.5 w-3.5 rounded border-slate-600 bg-slate-900 shrink-0 ${
                  isLocal ? 'accent-cyan-400' : 'accent-amber-400'
                }`}
              />
              <button
                type="button"
                onClick={() => toggleSort('name')}
                className="flex-1 min-w-0 inline-flex items-center gap-1 text-left hover:text-slate-100 transition"
              >
                <span>이름</span>
                {sortField === 'name' &&
                  (sortDir === 'asc' ? (
                    <ArrowUp className={`h-3 w-3 ${isLocal ? 'text-cyan-300' : 'text-amber-300'}`} />
                  ) : (
                    <ArrowDown className={`h-3 w-3 ${isLocal ? 'text-cyan-300' : 'text-amber-300'}`} />
                  ))}
              </button>
              <button
                type="button"
                onClick={() => toggleSort('size')}
                className="w-14 inline-flex items-center justify-end gap-0.5 hover:text-slate-100 transition shrink-0"
              >
                <span>크기</span>
                {sortField === 'size' &&
                  (sortDir === 'asc' ? (
                    <ArrowUp className={`h-3 w-3 ${isLocal ? 'text-cyan-300' : 'text-amber-300'}`} />
                  ) : (
                    <ArrowDown className={`h-3 w-3 ${isLocal ? 'text-cyan-300' : 'text-amber-300'}`} />
                  ))}
              </button>
              <button
                type="button"
                onClick={() => toggleSort('modifiedMs')}
                className="w-20 hidden sm:inline-flex items-center justify-end gap-0.5 hover:text-slate-100 transition shrink-0"
              >
                <span>수정일</span>
                {sortField === 'modifiedMs' &&
                  (sortDir === 'asc' ? (
                    <ArrowUp className={`h-3 w-3 ${isLocal ? 'text-cyan-300' : 'text-amber-300'}`} />
                  ) : (
                    <ArrowDown className={`h-3 w-3 ${isLocal ? 'text-cyan-300' : 'text-amber-300'}`} />
                  ))}
              </button>
              <span className={isLocal ? 'w-7 shrink-0' : 'w-12 shrink-0'} />
            </div>

            {/* File / Folder List + Inter-pane Drop Target */}
            <div
              onWheel={(e) => e.stopPropagation()}
              onDragOver={handlePaneDragOver}
              onDragLeave={handlePaneDragLeave}
              onDrop={handlePaneDrop}
              className="relative flex-1 min-h-0 flex flex-col overflow-hidden"
            >
              <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain cosmos-scrollbar divide-y divide-slate-800/45">
                {loading && entries.length === 0 ? (
                  <div className="flex flex-col items-center justify-center py-12 gap-2 text-xs text-slate-400">
                    <Loader2
                      className={`h-5 w-5 animate-spin ${
                        isLocal ? 'text-cyan-300' : 'text-amber-300'
                      }`}
                    />
                    <span>{isLocal ? '로컬 디렉터리 스캔 중...' : '원격 디렉터리 스캔 중...'}</span>
                  </div>
                ) : error ? (
                  <div className="p-3 space-y-2">
                    <div className="rounded-xl border border-rose-500/45 bg-rose-950/35 p-2.5 text-xs text-rose-200 space-y-1">
                      <div className="flex items-center gap-1.5 font-semibold text-rose-100">
                        <AlertCircle className="h-4 w-4 text-rose-300 shrink-0" />
                        <span>디렉터리 조회 실패</span>
                      </div>
                      <p className="text-[11px] text-rose-200/85 break-words leading-relaxed">
                        {error}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        void onRefresh();
                      }}
                      className="w-full inline-flex items-center justify-center gap-1.5 rounded-lg border border-slate-700 bg-slate-900/80 px-3 py-1.5 text-xs font-semibold text-slate-100 hover:border-cyan-400/50 transition"
                    >
                      <RefreshCw className="h-3.5 w-3.5" />
                      <span>다시 시도</span>
                    </button>
                  </div>
                ) : filteredEntries.length === 0 ? (
                  <div className="flex flex-col items-center justify-center py-12 px-4 text-center text-xs text-slate-400 space-y-1">
                    <Folder className="h-6 w-6 text-slate-600" />
                    <span>
                      {filterText
                        ? '검색 조건과 일치하는 항목이 없습니다.'
                        : '비어 있는 디렉터리입니다.'}
                    </span>
                  </div>
                ) : (
                  filteredEntries.map((entry) => {
                    const isSelected = selectedPaths.has(entry.path);
                    const isSubfolderDropHover =
                      acceptsDrop && entry.isDir && dragOverSubfolderPath === entry.path;

                    return (
                      <div
                        key={entry.path}
                        draggable={!entry.isDir && canTransferToOpposite}
                        onDragStart={(e) => {
                          if (entry.isDir || !canTransferToOpposite) return;
                          const draggedFiles =
                            selectedPaths.has(entry.path) && selectedFiles.length > 0
                              ? selectedFiles
                              : [entry];
                          onDragStartPayload({
                            sourcePane: side,
                            entries: draggedFiles,
                          });
                          e.dataTransfer.effectAllowed = 'copy';
                          try {
                            e.dataTransfer.setData(
                              'text/plain',
                              draggedFiles.map((f) => f.path).join('\n'),
                            );
                          } catch {
                            // Ignore restricted dataTransfer environments.
                          }
                        }}
                        onDragEnd={() => {
                          onDragEndPayload();
                        }}
                        onDragOver={(e) => {
                          if (!acceptsDrop || !entry.isDir) return;
                          e.preventDefault();
                          e.stopPropagation();
                          e.dataTransfer.dropEffect = 'copy';
                          if (!isPaneDragOver) setIsPaneDragOver(true);
                          if (dragOverSubfolderPath !== entry.path) {
                            setDragOverSubfolderPath(entry.path);
                          }
                        }}
                        onDragLeave={(e) => {
                          if (!acceptsDrop || !entry.isDir) return;
                          if (e.currentTarget.contains(e.relatedTarget as Node)) return;
                          setDragOverSubfolderPath((prev) => (prev === entry.path ? null : prev));
                        }}
                        onDrop={(e) => {
                          if (!acceptsDrop || !entry.isDir || !dragPayload) return;
                          e.preventDefault();
                          e.stopPropagation();
                          setIsPaneDragOver(false);
                          setDragOverSubfolderPath(null);
                          onDropFromOpposite(dragPayload.entries, entry.path);
                          onDragEndPayload();
                        }}
                        onClick={(e) => handleRowClick(e, entry)}
                        onDoubleClick={() => {
                          if (entry.isDir) {
                            void onLoadDir(entry.path);
                          } else {
                            onQuickTransferFile(entry);
                          }
                        }}
                        title={
                          entry.isDir
                            ? `${entry.name} (더블클릭으로 폴더 열기)`
                            : entry.permissions
                              ? `${entry.name} (${entry.permissions}) · 더블클릭으로 즉시 전송`
                              : `${entry.name} · 더블클릭으로 즉시 전송`
                        }
                        className={`group flex items-center gap-1.5 px-2.5 py-1.5 text-xs select-none cursor-pointer transition ${
                          isSubfolderDropHover
                            ? isLocal
                              ? 'bg-cyan-500/25 ring-1 ring-inset ring-cyan-300 text-cyan-50'
                              : 'bg-amber-500/25 ring-1 ring-inset ring-amber-300 text-amber-50'
                            : isSelected
                              ? isLocal
                                ? 'bg-cyan-500/14 text-cyan-50'
                                : 'bg-amber-500/14 text-amber-50'
                              : 'hover:bg-slate-900/75 text-slate-200'
                        }`}
                      >
                        {entry.isDir ? (
                          <span className="w-3.5 shrink-0" />
                        ) : (
                          <input
                            type="checkbox"
                            checked={isSelected}
                            onClick={(e) => e.stopPropagation()}
                            onChange={() => handleCheckboxToggle(entry.path)}
                            aria-label={`${entry.name} 선택`}
                            className={`h-3.5 w-3.5 rounded border-slate-600 bg-slate-900 shrink-0 ${
                              isLocal ? 'accent-cyan-400' : 'accent-amber-400'
                            }`}
                          />
                        )}

                        <div className="flex-1 min-w-0 flex items-center gap-1.5 text-left">
                          {renderEntryIcon(entry, side)}
                          <span
                            className={`truncate ${
                              entry.isDir
                                ? isLocal
                                  ? 'font-semibold text-cyan-100'
                                  : 'font-semibold text-amber-100'
                                : 'text-slate-100'
                            }`}
                          >
                            {entry.name}
                          </span>
                          {entry.readonly && (
                            <span className="rounded border border-slate-700 bg-slate-900 px-1 py-0 font-mono text-[8px] text-slate-400 shrink-0">
                              RO
                            </span>
                          )}
                          {isSubfolderDropHover && (
                            <span className="ml-auto rounded border border-emerald-400/60 bg-emerald-500/20 px-1.5 py-0 font-mono text-[9px] text-emerald-200 shrink-0">
                              이 폴더로 전송
                            </span>
                          )}
                        </div>

                        <span className="w-14 text-right font-mono text-[10px] tabular-nums text-slate-400 shrink-0">
                          {entry.isDir ? '폴더' : formatTotalBytes(entry.size)}
                        </span>

                        <span className="w-20 hidden sm:inline-block text-right font-mono text-[10px] tabular-nums text-slate-500 shrink-0">
                          {formatModifiedDate(entry.modifiedMs)}
                        </span>

                        <div
                          className={`${isLocal ? 'w-7' : 'w-12'} flex items-center justify-end gap-0.5 shrink-0`}
                        >
                          {!entry.isDir && (
                            <>
                              {isLocal ? (
                                <button
                                  type="button"
                                  disabled={!canTransferToOpposite}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    onQuickTransferFile(entry);
                                  }}
                                  title={`${entry.name} 업로드`}
                                  aria-label={`${entry.name} 업로드`}
                                  className="rounded p-1 text-slate-400 opacity-75 group-hover:opacity-100 hover:bg-cyan-500/20 hover:text-cyan-200 disabled:opacity-30 transition"
                                >
                                  <ArrowRight className="h-3.5 w-3.5" />
                                </button>
                              ) : (
                                <>
                                  <button
                                    type="button"
                                    disabled={!canTransferToOpposite}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      onQuickTransferFile(entry);
                                    }}
                                    title={`${entry.name} 다운로드`}
                                    aria-label={`${entry.name} 다운로드`}
                                    className="rounded p-1 text-slate-400 opacity-75 group-hover:opacity-100 hover:bg-amber-500/20 hover:text-amber-200 disabled:opacity-30 transition"
                                  >
                                    <ArrowLeft className="h-3.5 w-3.5" />
                                  </button>
                                  {onSaveAsFile && (
                                    <button
                                      type="button"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        onSaveAsFile(entry);
                                      }}
                                      title="다른 위치 저장..."
                                      aria-label={`${entry.name} 다른 위치 저장`}
                                      className="rounded p-1 text-slate-500 opacity-0 group-hover:opacity-100 focus:opacity-100 hover:bg-slate-800 hover:text-amber-200 transition"
                                    >
                                      <FolderInput className="h-3 w-3" />
                                    </button>
                                  )}
                                </>
                              )}
                            </>
                          )}
                        </div>
                      </div>
                    );
                  })
                )}
              </div>

              {/* Inter-Pane Drop Overlay (pointer-events-none so subfolder rows still accept drops!) */}
              {acceptsDrop && isPaneDragOver && dragPayload && (
                <div
                  className={`pointer-events-none absolute inset-1.5 z-20 flex flex-col items-center justify-center rounded-xl border-2 border-dashed backdrop-blur-[1px] ${
                    isLocal
                      ? 'border-amber-400/80 bg-amber-950/30 text-amber-100 shadow-[inset_0_0_24px_rgba(251,191,36,0.2)]'
                      : 'border-cyan-400/80 bg-cyan-950/30 text-cyan-100 shadow-[inset_0_0_24px_rgba(34,211,238,0.2)]'
                  }`}
                >
                  <div className="rounded-xl border border-slate-700/80 bg-slate-950/90 px-4 py-2.5 text-center shadow-lg">
                    <div className="font-mono text-xs font-bold">
                      {isLocal
                        ? `여기에 놓아 내 PC로 다운로드 (${dragPayload.entries.length}개)`
                        : `여기에 놓아 서버로 업로드 (${dragPayload.entries.length}개)`}
                    </div>
                    <div className="mt-1 font-mono text-[10px] text-slate-300 max-w-[260px] truncate">
                      대상: {dragOverSubfolderPath ?? currentPath}
                    </div>
                  </div>
                </div>
              )}
            </div>

            {/* Pane Footer */}
            <div className="shrink-0 px-2.5 py-1.5 border-t border-slate-800/80 bg-slate-900/55 flex items-center justify-between gap-2 font-mono text-[10px] text-slate-400">
              <span className="truncate">
                총 {entries.length}개 (폴더 {dirCount} · 파일 {fileCount})
              </span>
              <span
                className={`shrink-0 tabular-nums ${
                  selectedFiles.length > 0
                    ? isLocal
                      ? 'text-cyan-200 font-semibold'
                      : 'text-amber-200 font-semibold'
                    : 'text-slate-500'
                }`}
              >
                {selectedFiles.length > 0
                  ? `선택 ${selectedFiles.length}개 · ${formatTotalBytes(selectedBytes)}`
                  : selectedEntries.length > 0
                    ? `폴더 ${selectedEntries.length}개 선택`
                    : '선택 없음'}
              </span>
            </div>
          </>
        )}
      </section>
    );
  },
);
