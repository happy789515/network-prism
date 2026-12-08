import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { open, save } from '@tauri-apps/plugin-dialog';
import { create } from 'zustand';
import { LOCAL_HOST_ID } from '../types/network';
import type {
  FileConflictPolicy,
  LocalDirListingDto,
  LocalDriveDto,
  RemoteDirListingDto,
  RemoteFileEntryDto,
  TransferJobDto,
  TransferPaneSide,
  TransferStatus,
  TransferViewMode,
  UiConflictPolicy,
} from '../types/fileTransfer';
import { sceneBuffer } from './ringBuffer';
import { usePrismStore } from './usePrismStore';
import { useSettingsStore } from './useSettingsStore';

const UI_PROGRESS_THROTTLE_MS = 90;

function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

export function isTerminalStatus(status: TransferStatus): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled';
}

export function isActiveStatus(status: TransferStatus): boolean {
  return status === 'queued' || status === 'transferring' || status === 'verifying';
}

export function joinLocalPath(dir: string, fileName: string): string {
  const cleanDir = dir.trim();
  const sep = cleanDir.includes('\\') || /^[A-Za-z]:/.test(cleanDir) ? '\\' : '/';
  const trimmed =
    cleanDir.length > 3 || (cleanDir.length > 1 && sep === '/')
      ? cleanDir.replace(/[\\/]+$/, '')
      : cleanDir;
  if (!trimmed) return fileName;
  if (trimmed.endsWith(sep)) {
    return `${trimmed}${fileName}`;
  }
  return `${trimmed}${sep}${fileName}`;
}

export function getParentLocalDir(filePath: string): string | null {
  const trimmed = filePath.trim().replace(/[\\/]+$/, '');
  if (!trimmed) return null;
  const lastBackslash = trimmed.lastIndexOf('\\');
  const lastSlash = trimmed.lastIndexOf('/');
  const idx = Math.max(lastBackslash, lastSlash);
  if (idx < 0) return null;
  if (idx === 0) return trimmed.slice(0, 1);
  // Preserve Windows drive root e.g. "C:\"
  if (idx === 2 && trimmed[1] === ':') {
    return trimmed.slice(0, 3);
  }
  return trimmed.slice(0, idx);
}

function normalizeDirCompare(dir: string): string {
  const trimmed = dir.trim().replace(/[\\/]+$/, '');
  if (/^[A-Za-z]:/.test(trimmed)) {
    return trimmed.replace(/\//g, '\\').toLowerCase();
  }
  return trimmed;
}

export function extractBaseName(path: string): string {
  const cleaned = path.trim().replace(/[\\/]+$/, '');
  const idx = Math.max(cleaned.lastIndexOf('\\'), cleaned.lastIndexOf('/'));
  return idx >= 0 ? cleaned.slice(idx + 1) : cleaned;
}

// --- Browser-preview mock fallback (non-Tauri `pnpm dev` in Chrome) ---

interface MockDirNode {
  canonicalPath: string;
  entries: RemoteFileEntryDto[];
}

const mockFileSystems = new Map<string, Map<string, { entries: RemoteFileEntryDto[] }>>();
let mockLocalDirs: Map<string, MockDirNode> | null = null;
let mockTransferSeq = 1;
const mockTimers = new Map<string, ReturnType<typeof setInterval>>();

const MOCK_LOCAL_HOME = 'C:\\Users\\Demo';
const MOCK_LOCAL_DRIVES: LocalDriveDto[] = [
  { label: 'Home', path: 'C:\\Users\\Demo', kind: 'home' },
  { label: 'Downloads', path: 'C:\\Users\\Demo\\Downloads', kind: 'downloads' },
  { label: 'Desktop', path: 'C:\\Users\\Demo\\Desktop', kind: 'desktop' },
  { label: 'Documents', path: 'C:\\Users\\Demo\\Documents', kind: 'documents' },
  { label: 'C:\\', path: 'C:\\', kind: 'drive' },
  { label: 'D:\\', path: 'D:\\', kind: 'drive' },
];

function sortEntries(entries: RemoteFileEntryDto[]): RemoteFileEntryDto[] {
  return [...entries].sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
  });
}

function validateEntryName(rawName: string): string {
  const clean = rawName.trim();
  if (!clean) {
    throw new Error('이름을 입력하세요.');
  }
  if (clean === '.' || clean === '..' || /[\\/]/.test(clean)) {
    throw new Error('이름에 경로 구분자(\\, /)나 "."/".."를 사용할 수 없습니다.');
  }
  return clean;
}

function normalizeMockLocalPath(rawPath?: string | null): string {
  const trimmed = rawPath?.trim() ?? '';
  if (!trimmed || trimmed === '~') {
    return MOCK_LOCAL_HOME;
  }
  let normalized = trimmed.replace(/\//g, '\\');
  if (/^[A-Za-z]:$/.test(normalized)) {
    normalized = `${normalized.toUpperCase()}\\`;
  } else if (normalized.length > 3) {
    normalized = normalized.replace(/\\+$/, '');
  }
  return normalized;
}

function mockLocalKey(path: string): string {
  return normalizeMockLocalPath(path).toLowerCase();
}

function resolveConflictFileName(
  entries: RemoteFileEntryDto[],
  desiredName: string,
  policy: FileConflictPolicy,
  caseInsensitive: boolean,
): string {
  const norm = (name: string) => (caseInsensitive ? name.toLowerCase() : name);
  const existing = new Set(entries.map((e) => norm(e.name)));
  if (policy === 'overwrite' || !existing.has(norm(desiredName))) {
    return desiredName;
  }
  const dotIdx = desiredName.lastIndexOf('.');
  const stem = dotIdx > 0 ? desiredName.slice(0, dotIdx) : desiredName;
  const ext = dotIdx > 0 ? desiredName.slice(dotIdx) : '';
  let counter = 1;
  while (existing.has(norm(`${stem} (${counter})${ext}`))) {
    counter += 1;
  }
  return `${stem} (${counter})${ext}`;
}

function upsertMockFileEntry(
  entries: RemoteFileEntryDto[],
  dirPath: string,
  desiredName: string,
  size: number,
  policy: FileConflictPolicy,
  caseInsensitive: boolean,
): RemoteFileEntryDto[] {
  const finalName = resolveConflictFileName(entries, desiredName, policy, caseInsensitive);
  const norm = (name: string) => (caseInsensitive ? name.toLowerCase() : name);
  const entry: RemoteFileEntryDto = {
    name: finalName,
    path: joinLocalPath(dirPath, finalName),
    isDir: false,
    size,
    modifiedMs: Date.now(),
    readonly: false,
    permissions: '-rw-r--r--',
  };
  const filtered = entries.filter((e) => norm(e.name) !== norm(finalName));
  return sortEntries([...filtered, entry]);
}

function filterSkippedExisting(
  files: RemoteFileEntryDto[],
  existingEntries: RemoteFileEntryDto[],
  isWinPath: boolean,
): { remaining: RemoteFileEntryDto[]; skippedNames: string[] } {
  const normalizeName = (name: string) => (isWinPath ? name.toLowerCase() : name);
  const existingNames = new Set(existingEntries.map((e) => normalizeName(e.name)));
  const remaining: RemoteFileEntryDto[] = [];
  const skippedNames: string[] = [];
  for (const file of files) {
    if (existingNames.has(normalizeName(file.name))) {
      skippedNames.push(file.name);
    } else {
      remaining.push(file);
    }
  }
  return { remaining, skippedNames };
}

function formatSkippedNotice(targetLabel: string, skippedNames: string[]): string {
  const preview =
    skippedNames.slice(0, 3).join(', ') +
    (skippedNames.length > 3 ? ` 외 ${skippedNames.length - 3}건` : '');
  return `${targetLabel}에 이미 존재하는 파일 ${skippedNames.length}건을 건너뛰었습니다: ${preview}`;
}

function ensureMockLocalFs(): Map<string, MockDirNode> {
  if (mockLocalDirs) {
    return mockLocalDirs;
  }
  const now = Date.now();
  const dirs = new Map<string, MockDirNode>();

  const seed = (canonicalPath: string, entries: RemoteFileEntryDto[]) => {
    dirs.set(mockLocalKey(canonicalPath), {
      canonicalPath,
      entries: sortEntries(entries),
    });
  };

  seed('C:\\', [
    {
      name: 'Users',
      path: 'C:\\Users',
      isDir: true,
      size: 0,
      modifiedMs: now - 86_400_000,
      readonly: false,
      permissions: 'drwxr-xr-x',
    },
    {
      name: 'Projects',
      path: 'C:\\Projects',
      isDir: true,
      size: 0,
      modifiedMs: now - 3_600_000,
      readonly: false,
      permissions: 'drwxr-xr-x',
    },
    {
      name: 'pagefile.sys',
      path: 'C:\\pagefile.sys',
      isDir: false,
      size: 2_147_483_648,
      modifiedMs: now - 1_200_000,
      readonly: true,
      permissions: '-r--r--r--',
    },
  ]);

  seed('C:\\Projects', [
    {
      name: 'network-prism-build.log',
      path: 'C:\\Projects\\network-prism-build.log',
      isDir: false,
      size: 98_420,
      modifiedMs: now - 120_000,
      readonly: false,
      permissions: '-rw-r--r--',
    },
  ]);

  seed('C:\\Users', [
    {
      name: 'Demo',
      path: 'C:\\Users\\Demo',
      isDir: true,
      size: 0,
      modifiedMs: now - 86_400_000,
      readonly: false,
      permissions: 'drwxr-xr-x',
    },
  ]);

  seed('C:\\Users\\Demo', [
    {
      name: 'Desktop',
      path: 'C:\\Users\\Demo\\Desktop',
      isDir: true,
      size: 0,
      modifiedMs: now - 600_000,
      readonly: false,
      permissions: 'drwxr-xr-x',
    },
    {
      name: 'Documents',
      path: 'C:\\Users\\Demo\\Documents',
      isDir: true,
      size: 0,
      modifiedMs: now - 1_800_000,
      readonly: false,
      permissions: 'drwxr-xr-x',
    },
    {
      name: 'Downloads',
      path: 'C:\\Users\\Demo\\Downloads',
      isDir: true,
      size: 0,
      modifiedMs: now - 180_000,
      readonly: false,
      permissions: 'drwxr-xr-x',
    },
    {
      name: 'network-prism-notes.txt',
      path: 'C:\\Users\\Demo\\network-prism-notes.txt',
      isDir: false,
      size: 4_210,
      modifiedMs: now - 900_000,
      readonly: false,
      permissions: '-rw-r--r--',
    },
    {
      name: 'ssh-fingerprint.pub',
      path: 'C:\\Users\\Demo\\ssh-fingerprint.pub',
      isDir: false,
      size: 742,
      modifiedMs: now - 7_200_000,
      readonly: true,
      permissions: '-r--r--r--',
    },
  ]);

  seed('C:\\Users\\Demo\\Downloads', [
    {
      name: 'NetworkPrism',
      path: 'C:\\Users\\Demo\\Downloads\\NetworkPrism',
      isDir: true,
      size: 0,
      modifiedMs: now - 300_000,
      readonly: false,
      permissions: 'drwxr-xr-x',
    },
    {
      name: 'prism-installer-0.1.1.exe',
      path: 'C:\\Users\\Demo\\Downloads\\prism-installer-0.1.1.exe',
      isDir: false,
      size: 36_840_960,
      modifiedMs: now - 450_000,
      readonly: false,
      permissions: '-rw-r--r--',
    },
    {
      name: 'packet-capture-sample.pcapng',
      path: 'C:\\Users\\Demo\\Downloads\\packet-capture-sample.pcapng',
      isDir: false,
      size: 8_192_000,
      modifiedMs: now - 2_400_000,
      readonly: false,
      permissions: '-rw-r--r--',
    },
  ]);

  seed('C:\\Users\\Demo\\Downloads\\NetworkPrism', [
    {
      name: 'transfer-guide.txt',
      path: 'C:\\Users\\Demo\\Downloads\\NetworkPrism\\transfer-guide.txt',
      isDir: false,
      size: 1_280,
      modifiedMs: now - 300_000,
      readonly: false,
      permissions: '-rw-r--r--',
    },
  ]);

  seed('C:\\Users\\Demo\\Desktop', [
    {
      name: 'deploy-checklist.md',
      path: 'C:\\Users\\Demo\\Desktop\\deploy-checklist.md',
      isDir: false,
      size: 2_840,
      modifiedMs: now - 60_000,
      readonly: false,
      permissions: '-rw-r--r--',
    },
    {
      name: 'telemetry-snapshot.json',
      path: 'C:\\Users\\Demo\\Desktop\\telemetry-snapshot.json',
      isDir: false,
      size: 194_560,
      modifiedMs: now - 540_000,
      readonly: false,
      permissions: '-rw-r--r--',
    },
  ]);

  seed('C:\\Users\\Demo\\Documents', [
    {
      name: 'Specs',
      path: 'C:\\Users\\Demo\\Documents\\Specs',
      isDir: true,
      size: 0,
      modifiedMs: now - 1_400_000,
      readonly: false,
      permissions: 'drwxr-xr-x',
    },
    {
      name: 'cosmos-architecture.pdf',
      path: 'C:\\Users\\Demo\\Documents\\cosmos-architecture.pdf',
      isDir: false,
      size: 3_420_100,
      modifiedMs: now - 3_200_000,
      readonly: false,
      permissions: '-rw-r--r--',
    },
    {
      name: 'server-inventory.csv',
      path: 'C:\\Users\\Demo\\Documents\\server-inventory.csv',
      isDir: false,
      size: 12_480,
      modifiedMs: now - 5_400_000,
      readonly: false,
      permissions: '-rw-r--r--',
    },
  ]);

  seed('C:\\Users\\Demo\\Documents\\Specs', [
    {
      name: 'issue-7-commander.md',
      path: 'C:\\Users\\Demo\\Documents\\Specs\\issue-7-commander.md',
      isDir: false,
      size: 6_144,
      modifiedMs: now - 1_400_000,
      readonly: false,
      permissions: '-rw-r--r--',
    },
  ]);

  seed('D:\\', [
    {
      name: 'Backups',
      path: 'D:\\Backups',
      isDir: true,
      size: 0,
      modifiedMs: now - 14_400_000,
      readonly: false,
      permissions: 'drwxr-xr-x',
    },
    {
      name: 'archive-2026-12.zip',
      path: 'D:\\archive-2026-12.zip',
      isDir: false,
      size: 124_518_400,
      modifiedMs: now - 28_800_000,
      readonly: false,
      permissions: '-rw-r--r--',
    },
  ]);

  seed('D:\\Backups', [
    {
      name: 'prism-state-backup.tar.gz',
      path: 'D:\\Backups\\prism-state-backup.tar.gz',
      isDir: false,
      size: 45_088_768,
      modifiedMs: now - 14_400_000,
      readonly: false,
      permissions: '-rw-r--r--',
    },
  ]);

  mockLocalDirs = dirs;
  return dirs;
}

function ensureMockLocalDirNode(dirPath: string): MockDirNode {
  const dirs = ensureMockLocalFs();
  const canonical = normalizeMockLocalPath(dirPath);
  const key = mockLocalKey(canonical);
  const existing = dirs.get(key);
  if (existing) return existing;
  const created: MockDirNode = { canonicalPath: canonical, entries: [] };
  dirs.set(key, created);
  return created;
}

function findMockLocalFileSize(localPath: string): number | null {
  const dirs = ensureMockLocalFs();
  const parent = getParentLocalDir(localPath);
  if (!parent) return null;
  const node = dirs.get(mockLocalKey(parent));
  if (!node) return null;
  const target = mockLocalKey(localPath);
  const match = node.entries.find((e) => mockLocalKey(e.path) === target && !e.isDir);
  return match ? match.size : null;
}

function ensureMockHostFs(hostId: string): {
  root: string;
  sep: '/' | '\\';
  dirs: Map<string, { entries: RemoteFileEntryDto[] }>;
} {
  const hosts = usePrismStore.getState().hosts;
  const host = hosts.find((h) => h.hostId === hostId);
  const isWin = host?.os === 'windows';
  const sep: '/' | '\\' = isWin ? '\\' : '/';
  const root = isWin ? 'C:\\Builds' : '/home/ubuntu';

  let dirs = mockFileSystems.get(hostId);
  if (!dirs) {
    dirs = new Map();
    const now = Date.now();
    if (isWin) {
      dirs.set('C:\\Builds', {
        entries: [
          {
            name: 'artifacts',
            path: 'C:\\Builds\\artifacts',
            isDir: true,
            size: 0,
            modifiedMs: now - 120_000,
            readonly: false,
            permissions: 'drwxr-xr-x',
          },
          {
            name: 'logs',
            path: 'C:\\Builds\\logs',
            isDir: true,
            size: 0,
            modifiedMs: now - 300_000,
            readonly: false,
            permissions: 'drwxr-xr-x',
          },
          {
            name: 'network-prism-setup.exe',
            path: 'C:\\Builds\\network-prism-setup.exe',
            isDir: false,
            size: 38_420_480,
            modifiedMs: now - 600_000,
            readonly: false,
            permissions: '-rw-r--r--',
          },
          {
            name: 'build-manifest.json',
            path: 'C:\\Builds\\build-manifest.json',
            isDir: false,
            size: 14_820,
            modifiedMs: now - 900_000,
            readonly: true,
            permissions: '-r--r--r--',
          },
        ],
      });
      dirs.set('C:\\Builds\\artifacts', {
        entries: [
          {
            name: 'prism-agent-win64.zip',
            path: 'C:\\Builds\\artifacts\\prism-agent-win64.zip',
            isDir: false,
            size: 18_940_000,
            modifiedMs: now - 240_000,
            readonly: false,
            permissions: '-rw-r--r--',
          },
          {
            name: 'symbols.pdb',
            path: 'C:\\Builds\\artifacts\\symbols.pdb',
            isDir: false,
            size: 64_120_320,
            modifiedMs: now - 480_000,
            readonly: false,
            permissions: '-rw-r--r--',
          },
        ],
      });
      dirs.set('C:\\Builds\\logs', {
        entries: [
          {
            name: 'runner-2026-12-03.log',
            path: 'C:\\Builds\\logs\\runner-2026-12-03.log',
            isDir: false,
            size: 2_450_110,
            modifiedMs: now - 45_000,
            readonly: false,
            permissions: '-rw-r--r--',
          },
        ],
      });
    } else {
      dirs.set('/home/ubuntu', {
        entries: [
          {
            name: 'releases',
            path: '/home/ubuntu/releases',
            isDir: true,
            size: 0,
            modifiedMs: now - 180_000,
            readonly: false,
            permissions: 'drwxr-xr-x',
          },
          {
            name: 'logs',
            path: '/home/ubuntu/logs',
            isDir: true,
            size: 0,
            modifiedMs: now - 40_000,
            readonly: false,
            permissions: 'drwxr-xr-x',
          },
          {
            name: 'docker-compose.yml',
            path: '/home/ubuntu/docker-compose.yml',
            isDir: false,
            size: 4_820,
            modifiedMs: now - 3_600_000,
            readonly: false,
            permissions: '-rw-r--r--',
          },
          {
            name: 'telemetry-dump.tar.gz',
            path: '/home/ubuntu/telemetry-dump.tar.gz',
            isDir: false,
            size: 52_428_800,
            modifiedMs: now - 420_000,
            readonly: false,
            permissions: '-rw-r--r--',
          },
        ],
      });
      dirs.set('/home/ubuntu/releases', {
        entries: [
          {
            name: 'prism-agent-v0.1.1-musl.tar.gz',
            path: '/home/ubuntu/releases/prism-agent-v0.1.1-musl.tar.gz',
            isDir: false,
            size: 12_850_400,
            modifiedMs: now - 1_200_000,
            readonly: false,
            permissions: '-rw-r--r--',
          },
          {
            name: 'checksums.sha256',
            path: '/home/ubuntu/releases/checksums.sha256',
            isDir: false,
            size: 1_024,
            modifiedMs: now - 1_190_000,
            readonly: true,
            permissions: '-r--r--r--',
          },
        ],
      });
      dirs.set('/home/ubuntu/logs', {
        entries: [
          {
            name: 'nginx-access.log',
            path: '/home/ubuntu/logs/nginx-access.log',
            isDir: false,
            size: 28_672_000,
            modifiedMs: now - 15_000,
            readonly: false,
            permissions: '-rw-r-----',
          },
          {
            name: 'prism-agent.log',
            path: '/home/ubuntu/logs/prism-agent.log',
            isDir: false,
            size: 842_120,
            modifiedMs: now - 8_000,
            readonly: false,
            permissions: '-rw-r--r--',
          },
        ],
      });
    }
    mockFileSystems.set(hostId, dirs);
  }
  return { root, sep, dirs };
}

// --- Throttled progress ingress state (outside React) ---

let listenerInitialized = false;
let unlistenProgress: UnlistenFn | null = null;
let localListingRequestSeq = 0;
const lastUiFlushByTransfer = new Map<string, number>();
const pendingJobsToFlush = new Map<string, TransferJobDto>();
let flushTimerId: ReturnType<typeof setTimeout> | null = null;

function flushPendingJobsToStore(): void {
  if (flushTimerId !== null) {
    clearTimeout(flushTimerId);
    flushTimerId = null;
  }
  if (pendingJobsToFlush.size === 0) return;

  const batch = Array.from(pendingJobsToFlush.values());
  pendingJobsToFlush.clear();
  const now = performance.now();

  useFileTransferStore.setState((state) => {
    const nextTransfers = { ...state.transfers };
    let nextOrder = state.transferOrder;
    let orderChanged = false;
    let completedToast = state.lastCompletedTransfer;
    let shouldRefreshHostDir = false;
    let shouldRefreshLocalDir = false;

    for (const job of batch) {
      const prev = nextTransfers[job.transferId];
      nextTransfers[job.transferId] = job;
      lastUiFlushByTransfer.set(job.transferId, now);

      if (!prev) {
        if (!orderChanged) {
          nextOrder = [...nextOrder];
          orderChanged = true;
        }
        nextOrder.unshift(job.transferId);
      }

      if (job.status === 'completed' && prev?.status !== 'completed') {
        completedToast = job;
        if (
          job.direction === 'upload' &&
          state.drawerOpen &&
          state.targetHostId === job.hostId
        ) {
          shouldRefreshHostDir = true;
        }
        if (job.direction === 'download' && state.drawerOpen) {
          shouldRefreshLocalDir = true;
        }
      }
    }

    if (shouldRefreshHostDir) {
      queueMicrotask(() => {
        void useFileTransferStore.getState().refreshCurrentDir();
      });
    }
    if (shouldRefreshLocalDir) {
      queueMicrotask(() => {
        void useFileTransferStore.getState().refreshLocalDir();
      });
    }

    return {
      transfers: nextTransfers,
      transferOrder: nextOrder,
      lastCompletedTransfer: completedToast,
    };
  });
}

function ingestTransferProgress(job: TransferJobDto): void {
  // 1. Always push directly into Zero-GC 3D sceneBuffer immediately (60fps VFX)
  sceneBuffer.upsertActiveTransfer({
    transferId: job.transferId,
    hostId: job.hostId,
    direction: job.direction,
    totalBytes: job.totalBytes,
    transferredBytes: job.transferredBytes,
    bytesPerSec: job.bytesPerSec,
    status: job.status,
  });

  // 2. Throttle React/Zustand updates (~11Hz) except on status transitions
  const prev = useFileTransferStore.getState().transfers[job.transferId];
  const statusChanged = !prev || prev.status !== job.status;
  const now = performance.now();
  const lastFlush = lastUiFlushByTransfer.get(job.transferId) ?? 0;

  pendingJobsToFlush.set(job.transferId, job);

  if (statusChanged || isTerminalStatus(job.status) || now - lastFlush >= UI_PROGRESS_THROTTLE_MS) {
    flushPendingJobsToStore();
  } else if (flushTimerId === null) {
    flushTimerId = setTimeout(flushPendingJobsToStore, UI_PROGRESS_THROTTLE_MS);
  }
}

export interface FileTransferStoreState {
  drawerOpen: boolean;
  drawerMinimized: boolean;
  targetHostId: string | null;
  currentListing: RemoteDirListingDto | null;
  listingLoading: boolean;
  listingError: string | null;
  localListing: LocalDirListingDto | null;
  localLoading: boolean;
  localError: string | null;
  viewMode: TransferViewMode;
  activePane: TransferPaneSide;
  conflictPolicy: FileConflictPolicy;
  uiConflictPolicy: UiConflictPolicy;
  skippedNotice: string | null;
  lastDownloadDir: string | null;
  transfers: Record<string, TransferJobDto>;
  transferOrder: string[];
  lastCompletedTransfer: TransferJobDto | null;
  actionError: string | null;

  initTransferListener: () => Promise<void>;
  openDrawerForHost: (hostId?: string | null) => Promise<void>;
  closeDrawer: () => void;
  setDrawerMinimized: (minimized: boolean) => void;
  setViewMode: (mode: TransferViewMode) => void;
  setActivePane: (pane: TransferPaneSide) => void;
  setConflictPolicy: (policy: FileConflictPolicy) => void;
  setUiConflictPolicy: (policy: UiConflictPolicy) => void;
  clearSkippedNotice: () => void;
  clearActionError: () => void;
  clearCompletedToast: () => void;

  loadDir: (hostId: string, path: string | null) => Promise<void>;
  refreshCurrentDir: () => Promise<void>;
  createFolder: (hostId: string, parentPath: string, name: string) => Promise<RemoteFileEntryDto>;

  loadLocalDir: (path?: string | null) => Promise<void>;
  refreshLocalDir: () => Promise<void>;
  createLocalFolder: (parentPath: string, name: string) => Promise<RemoteFileEntryDto>;
  renameLocalEntry: (path: string, newName: string) => Promise<RemoteFileEntryDto>;
  deleteLocalEntry: (path: string) => Promise<void>;

  pickAndUploadFiles: (hostId: string, remoteDir: string) => Promise<void>;
  uploadLocalPaths: (hostId: string, localPaths: string[], remoteDir: string) => Promise<void>;
  uploadSelectedLocalFiles: (
    hostId: string,
    entries: RemoteFileEntryDto[],
    remoteDir: string,
  ) => Promise<void>;
  downloadFile: (hostId: string, entry: RemoteFileEntryDto) => Promise<void>;
  downloadFiles: (hostId: string, entries: RemoteFileEntryDto[]) => Promise<void>;
  downloadRemoteFilesToDir: (
    hostId: string,
    entries: RemoteFileEntryDto[],
    localDir: string,
  ) => Promise<void>;
  cancelTransfer: (transferId: string) => Promise<void>;
  retryTransfer: (job: TransferJobDto) => Promise<void>;
  dismissTransfer: (transferId: string) => void;
  clearFinishedTransfers: () => void;
  openLocalFolder: (path: string) => Promise<void>;
}

function resolveDefaultRemoteHostId(preferredHostId?: string | null): string | null {
  const hosts = usePrismStore.getState().hosts;
  const remotes = hosts.filter((h) => h.hostId !== LOCAL_HOST_ID);
  if (preferredHostId && preferredHostId !== LOCAL_HOST_ID) {
    if (remotes.some((h) => h.hostId === preferredHostId)) {
      return preferredHostId;
    }
  }
  const activeHostId = usePrismStore.getState().activeHostId;
  if (activeHostId && activeHostId !== LOCAL_HOST_ID) {
    if (remotes.some((h) => h.hostId === activeHostId)) {
      return activeHostId;
    }
  }
  const connected = remotes.find(
    (h) => h.health === 'connected' || h.health === 'simulated',
  );
  return connected?.hostId ?? remotes[0]?.hostId ?? null;
}

function maybeSwitchToUniverseOnTransfer(): void {
  if (!useSettingsStore.getState().autoUniverseOnTransfer) return;
  const prism = usePrismStore.getState();
  if (prism.viewMode !== 'universe') {
    prism.setUniverseView();
  }
}

function startMockBrowserTransfer(params: {
  hostId: string;
  direction: 'upload' | 'download';
  fileName: string;
  localPath: string;
  remotePath: string;
  totalBytes: number;
}): TransferJobDto {
  maybeSwitchToUniverseOnTransfer();
  const hosts = usePrismStore.getState().hosts;
  const host = hosts.find((h) => h.hostId === params.hostId);
  const transferId = `mock-tr-${mockTransferSeq++}`;
  const startedAtMs = Date.now();
  const initialJob: TransferJobDto = {
    transferId,
    hostId: params.hostId,
    hostLabel: host?.label ?? params.hostId,
    transport: 'demo',
    direction: params.direction,
    fileName: params.fileName,
    localPath: params.localPath,
    remotePath: params.remotePath,
    totalBytes: Math.max(1024, params.totalBytes),
    transferredBytes: 0,
    bytesPerSec: 0,
    etaSeconds: null,
    status: 'transferring',
    error: null,
    sha256: null,
    startedAtMs,
    updatedAtMs: startedAtMs,
  };
  ingestTransferProgress(initialJob);

  const stepBytes = Math.max(65_536, Math.round(initialJob.totalBytes / 24));
  let transferred = 0;
  const timer = setInterval(() => {
    const state = useFileTransferStore.getState();
    const current = state.transfers[transferId];
    if (!current || current.status === 'cancelled' || current.status === 'failed') {
      clearInterval(timer);
      mockTimers.delete(transferId);
      return;
    }
    transferred = Math.min(initialJob.totalBytes, transferred + stepBytes);
    const speed = stepBytes * 10;
    const remBytes = Math.max(0, initialJob.totalBytes - transferred);
    const done = transferred >= initialJob.totalBytes;

    if (done) {
      if (params.direction === 'download') {
        const targetLocalDir = getParentLocalDir(params.localPath) ?? MOCK_LOCAL_HOME;
        const localNode = ensureMockLocalDirNode(targetLocalDir);
        localNode.entries = upsertMockFileEntry(
          localNode.entries,
          localNode.canonicalPath,
          params.fileName,
          initialJob.totalBytes,
          state.conflictPolicy,
          true,
        );
      } else {
        const targetRemoteDir = getParentLocalDir(params.remotePath);
        if (targetRemoteDir) {
          const { dirs } = ensureMockHostFs(params.hostId);
          const remoteNode = dirs.get(targetRemoteDir);
          if (remoteNode) {
            const isWinRemote = targetRemoteDir.includes('\\') || /^[A-Za-z]:/.test(targetRemoteDir);
            remoteNode.entries = upsertMockFileEntry(
              remoteNode.entries,
              targetRemoteDir,
              params.fileName,
              initialJob.totalBytes,
              state.conflictPolicy,
              isWinRemote,
            );
          }
        }
      }
    }

    ingestTransferProgress({
      ...initialJob,
      transferredBytes: transferred,
      bytesPerSec: done ? 0 : speed,
      etaSeconds: done ? 0 : Math.ceil(remBytes / Math.max(1, speed)),
      status: done ? 'completed' : 'transferring',
      sha256: done ? 'mock-sha256-verified' : null,
      updatedAtMs: Date.now(),
    });

    if (done) {
      clearInterval(timer);
      mockTimers.delete(transferId);
    }
  }, 100);

  mockTimers.set(transferId, timer);
  return initialJob;
}

const initialConflictPolicy = useSettingsStore.getState().defaultConflictPolicy;

export const useFileTransferStore = create<FileTransferStoreState>((set, get) => ({
  drawerOpen: false,
  drawerMinimized: false,
  targetHostId: null,
  currentListing: null,
  listingLoading: false,
  listingError: null,
  localListing: null,
  localLoading: false,
  localError: null,
  viewMode: 'dual',
  activePane: 'local',
  conflictPolicy: initialConflictPolicy,
  uiConflictPolicy: initialConflictPolicy,
  skippedNotice: null,
  lastDownloadDir: null,
  transfers: {},
  transferOrder: [],
  lastCompletedTransfer: null,
  actionError: null,

  initTransferListener: async () => {
    if (listenerInitialized) return;
    listenerInitialized = true;

    if (!isTauriRuntime()) {
      return;
    }

    try {
      unlistenProgress = await listen<TransferJobDto>('file-transfer-progress', (event) => {
        ingestTransferProgress(event.payload);
      });
    } catch {
      listenerInitialized = false;
      return;
    }

    try {
      const activeList = await invoke<TransferJobDto[]>('list_active_transfers');
      for (const job of activeList) {
        ingestTransferProgress(job);
      }
    } catch {
      // Backend might not have active transfers yet.
    }
  },

  openDrawerForHost: async (hostId) => {
    const resolved = resolveDefaultRemoteHostId(hostId);
    const prevHostId = get().targetHostId;
    const hostChanged = resolved !== prevHostId;

    set({
      drawerOpen: true,
      drawerMinimized: false,
      targetHostId: resolved,
      actionError: null,
      listingError: null,
      ...(hostChanged ? { currentListing: null } : {}),
    });

    const tasks: Promise<void>[] = [];
    if (!get().localListing) {
      tasks.push(get().loadLocalDir(get().lastDownloadDir ?? null));
    }

    if (resolved) {
      const existingListing = get().currentListing;
      const targetPath =
        !hostChanged && existingListing && existingListing.hostId === resolved
          ? existingListing.currentPath
          : null;
      tasks.push(get().loadDir(resolved, targetPath));
    }

    if (tasks.length > 0) {
      await Promise.all(tasks);
    }
  },

  closeDrawer: () => {
    set({ drawerOpen: false, drawerMinimized: false, actionError: null });
  },

  setDrawerMinimized: (minimized) => {
    set({ drawerMinimized: minimized });
  },

  setViewMode: (mode) => {
    set({ viewMode: mode });
  },

  setActivePane: (pane) => {
    set({ activePane: pane });
  },

  setConflictPolicy: (policy) => {
    set({ conflictPolicy: policy, uiConflictPolicy: policy });
  },

  setUiConflictPolicy: (policy) => {
    set((state) => ({
      uiConflictPolicy: policy,
      conflictPolicy:
        policy === 'overwrite' || policy === 'rename' ? policy : state.conflictPolicy,
    }));
  },

  clearSkippedNotice: () => {
    set({ skippedNotice: null });
  },

  clearActionError: () => {
    set({ actionError: null });
  },

  clearCompletedToast: () => {
    set({ lastCompletedTransfer: null });
  },

  loadDir: async (hostId, path) => {
    if (!hostId || hostId === LOCAL_HOST_ID) {
      set({
        listingLoading: false,
        listingError: '원격 호스트를 먼저 선택하세요.',
      });
      return;
    }

    set({
      targetHostId: hostId,
      listingLoading: true,
      listingError: null,
    });

    if (!isTauriRuntime()) {
      const { root, sep, dirs } = ensureMockHostFs(hostId);
      const resolvedPath = path && dirs.has(path) ? path : root;
      const node = dirs.get(resolvedPath) ?? { entries: [] };
      const parent = resolvedPath === root ? null : getParentLocalDir(resolvedPath);
      set({
        currentListing: {
          hostId,
          transport: 'demo',
          currentPath: resolvedPath,
          parentPath: parent && dirs.has(parent) ? parent : null,
          separator: sep,
          entries: [...node.entries],
        },
        listingLoading: false,
        listingError: null,
      });
      return;
    }

    try {
      const listing = await invoke<RemoteDirListingDto>('list_remote_dir', {
        hostId,
        path: path ?? null,
      });
      // Guard against stale response if user switched hosts mid-flight
      if (get().targetHostId !== hostId) return;
      set({
        currentListing: listing,
        listingLoading: false,
        listingError: null,
      });
    } catch (err) {
      if (get().targetHostId !== hostId) return;
      set({
        listingLoading: false,
        listingError: err instanceof Error ? err.message : String(err),
      });
    }
  },

  refreshCurrentDir: async () => {
    const { targetHostId, currentListing } = get();
    if (!targetHostId) return;
    await get().loadDir(targetHostId, currentListing?.currentPath ?? null);
  },

  createFolder: async (hostId, parentPath, name) => {
    const cleanName = name.trim();
    if (!cleanName) {
      throw new Error('폴더 이름을 입력하세요.');
    }

    if (!isTauriRuntime()) {
      const { sep, dirs } = ensureMockHostFs(hostId);
      const newPath = parentPath.endsWith(sep)
        ? `${parentPath}${cleanName}`
        : `${parentPath}${sep}${cleanName}`;
      const entry: RemoteFileEntryDto = {
        name: cleanName,
        path: newPath,
        isDir: true,
        size: 0,
        modifiedMs: Date.now(),
        readonly: false,
        permissions: 'drwxr-xr-x',
      };
      const parentNode = dirs.get(parentPath);
      if (parentNode) {
        parentNode.entries = [entry, ...parentNode.entries.filter((e) => e.name !== cleanName)];
      }
      if (!dirs.has(newPath)) {
        dirs.set(newPath, { entries: [] });
      }
      await get().loadDir(hostId, parentPath);
      return entry;
    }

    const created = await invoke<RemoteFileEntryDto>('create_remote_dir', {
      hostId,
      parentPath,
      name: cleanName,
    });
    await get().loadDir(hostId, parentPath);
    return created;
  },

  loadLocalDir: async (path) => {
    const requestId = ++localListingRequestSeq;
    set({
      localLoading: true,
      localError: null,
    });

    if (!isTauriRuntime()) {
      const dirs = ensureMockLocalFs();
      const targetPath = normalizeMockLocalPath(path);
      const key = mockLocalKey(targetPath);
      const node = dirs.get(key);
      if (requestId !== localListingRequestSeq) return;
      if (!node) {
        set({
          localLoading: false,
          localError: `로컬 폴더를 찾을 수 없습니다: ${targetPath}`,
        });
        return;
      }
      const parent = getParentLocalDir(node.canonicalPath);
      set({
        localListing: {
          currentPath: node.canonicalPath,
          parentPath: parent && dirs.has(mockLocalKey(parent)) ? parent : null,
          separator: '\\',
          drives: [...MOCK_LOCAL_DRIVES],
          entries: sortEntries(node.entries),
        },
        localLoading: false,
        localError: null,
      });
      return;
    }

    try {
      const listing = await invoke<LocalDirListingDto>('list_local_dir', {
        path: path ?? null,
      });
      if (requestId !== localListingRequestSeq) return;
      set({
        localListing: listing,
        localLoading: false,
        localError: null,
      });
    } catch (err) {
      if (requestId !== localListingRequestSeq) return;
      set({
        localLoading: false,
        localError: err instanceof Error ? err.message : String(err),
      });
    }
  },

  refreshLocalDir: async () => {
    const currentPath = get().localListing?.currentPath ?? null;
    await get().loadLocalDir(currentPath);
  },

  createLocalFolder: async (parentPath, name) => {
    const cleanName = validateEntryName(name);

    if (!isTauriRuntime()) {
      const dirs = ensureMockLocalFs();
      const parentCanonical = normalizeMockLocalPath(parentPath);
      const parentKey = mockLocalKey(parentCanonical);
      const parentNode = dirs.get(parentKey);
      if (!parentNode) {
        throw new Error(`상위 폴더를 찾을 수 없습니다: ${parentCanonical}`);
      }
      const newPath = joinLocalPath(parentNode.canonicalPath, cleanName);
      const newKey = mockLocalKey(newPath);
      if (parentNode.entries.some((e) => mockLocalKey(e.path) === newKey)) {
        throw new Error(`이미 존재하는 항목입니다: ${cleanName}`);
      }
      const entry: RemoteFileEntryDto = {
        name: cleanName,
        path: newPath,
        isDir: true,
        size: 0,
        modifiedMs: Date.now(),
        readonly: false,
        permissions: 'drwxr-xr-x',
      };
      parentNode.entries = sortEntries([...parentNode.entries, entry]);
      if (!dirs.has(newKey)) {
        dirs.set(newKey, { canonicalPath: newPath, entries: [] });
      }
      await get().loadLocalDir(parentNode.canonicalPath);
      return entry;
    }

    const created = await invoke<RemoteFileEntryDto>('create_local_dir', {
      parentPath,
      name: cleanName,
    });
    await get().refreshLocalDir();
    return created;
  },

  renameLocalEntry: async (path, newName) => {
    const cleanName = validateEntryName(newName);

    if (!isTauriRuntime()) {
      const dirs = ensureMockLocalFs();
      const targetCanonical = normalizeMockLocalPath(path);
      const targetKey = mockLocalKey(targetCanonical);
      if (/^[a-z]:\\$/i.test(targetCanonical) || targetKey === mockLocalKey(MOCK_LOCAL_HOME)) {
        throw new Error('루트 디렉터리 또는 사용자 홈 폴더 이름은 변경할 수 없습니다.');
      }
      const parentPath = getParentLocalDir(targetCanonical);
      if (!parentPath) {
        throw new Error('상위 폴더를 찾을 수 없습니다.');
      }
      const parentNode = dirs.get(mockLocalKey(parentPath));
      if (!parentNode) {
        throw new Error('상위 폴더를 찾을 수 없습니다.');
      }
      const existingEntry = parentNode.entries.find((e) => mockLocalKey(e.path) === targetKey);
      if (!existingEntry) {
        throw new Error('이름을 변경할 항목을 찾을 수 없습니다.');
      }
      const newPath = joinLocalPath(parentNode.canonicalPath, cleanName);
      const newKey = mockLocalKey(newPath);
      if (
        newKey !== targetKey &&
        parentNode.entries.some((e) => mockLocalKey(e.path) === newKey)
      ) {
        throw new Error(`이미 같은 이름의 항목이 존재합니다: ${cleanName}`);
      }

      const updatedEntry: RemoteFileEntryDto = {
        ...existingEntry,
        name: cleanName,
        path: newPath,
        modifiedMs: Date.now(),
      };
      parentNode.entries = sortEntries(
        parentNode.entries.map((e) => (mockLocalKey(e.path) === targetKey ? updatedEntry : e)),
      );

      if (existingEntry.isDir) {
        const oldPrefix = existingEntry.path;
        const affectedKeys = Array.from(dirs.keys()).filter(
          (k) => k === targetKey || k.startsWith(`${targetKey}\\`),
        );
        const movedNodes: Array<[string, MockDirNode]> = [];
        for (const k of affectedKeys) {
          const node = dirs.get(k);
          if (!node) continue;
          dirs.delete(k);
          const nextCanonical = `${newPath}${node.canonicalPath.slice(oldPrefix.length)}`;
          const nextEntries = node.entries.map((child) => ({
            ...child,
            path: `${newPath}${child.path.slice(oldPrefix.length)}`,
          }));
          movedNodes.push([
            mockLocalKey(nextCanonical),
            { canonicalPath: nextCanonical, entries: nextEntries },
          ]);
        }
        for (const [k, node] of movedNodes) {
          dirs.set(k, node);
        }
      }

      await get().refreshLocalDir();
      return updatedEntry;
    }

    const renamed = await invoke<RemoteFileEntryDto>('rename_local_entry', {
      path,
      newName: cleanName,
    });
    await get().refreshLocalDir();
    return renamed;
  },

  deleteLocalEntry: async (path) => {
    if (!isTauriRuntime()) {
      const dirs = ensureMockLocalFs();
      const targetCanonical = normalizeMockLocalPath(path);
      const targetKey = mockLocalKey(targetCanonical);
      if (
        !targetCanonical ||
        /^[a-z]:\\$/i.test(targetCanonical) ||
        targetKey === mockLocalKey(MOCK_LOCAL_HOME)
      ) {
        throw new Error('루트 디렉터리 또는 사용자 홈 폴더는 삭제할 수 없습니다.');
      }
      const parentPath = getParentLocalDir(targetCanonical);
      if (!parentPath) {
        throw new Error('상위 폴더를 찾을 수 없습니다.');
      }
      const parentNode = dirs.get(mockLocalKey(parentPath));
      const existingEntry = parentNode?.entries.find((e) => mockLocalKey(e.path) === targetKey);
      if (!parentNode || !existingEntry) {
        throw new Error('삭제할 항목을 찾을 수 없습니다.');
      }
      parentNode.entries = parentNode.entries.filter((e) => mockLocalKey(e.path) !== targetKey);

      if (existingEntry.isDir) {
        for (const k of Array.from(dirs.keys())) {
          if (k === targetKey || k.startsWith(`${targetKey}\\`)) {
            dirs.delete(k);
          }
        }
      }

      await get().refreshLocalDir();
      return;
    }

    await invoke('delete_local_entry', { path });
    await get().refreshLocalDir();
  },

  pickAndUploadFiles: async (hostId, remoteDir) => {
    set({ actionError: null });

    if (!isTauriRuntime()) {
      const sep = remoteDir.includes('\\') ? '\\' : '/';
      const sampleName = `upload-sample-${Date.now() % 10000}.bin`;
      const remotePath = remoteDir.endsWith(sep)
        ? `${remoteDir}${sampleName}`
        : `${remoteDir}${sep}${sampleName}`;
      startMockBrowserTransfer({
        hostId,
        direction: 'upload',
        fileName: sampleName,
        localPath: `C:\\Users\\Demo\\Desktop\\${sampleName}`,
        remotePath,
        totalBytes: 16_777_216,
      });
      return;
    }

    try {
      const picked = await open({
        multiple: true,
        directory: false,
        title: '업로드할 파일 선택',
      });
      if (!picked) return;
      const paths = Array.isArray(picked) ? picked : [picked];
      if (paths.length === 0) return;
      await get().uploadLocalPaths(hostId, paths, remoteDir);
    } catch (err) {
      set({
        actionError: err instanceof Error ? err.message : String(err),
      });
    }
  },

  uploadLocalPaths: async (hostId, localPaths, remoteDir) => {
    if (localPaths.length === 0) return;
    set({ actionError: null });
    const conflictPolicy = get().conflictPolicy;

    if (!isTauriRuntime()) {
      const sep = remoteDir.includes('\\') ? '\\' : '/';
      for (const lp of localPaths) {
        const name = extractBaseName(lp) || 'dropped-file.dat';
        const remotePath = remoteDir.endsWith(sep)
          ? `${remoteDir}${name}`
          : `${remoteDir}${sep}${name}`;
        const mockSize = findMockLocalFileSize(lp) ?? 24_576_000;
        startMockBrowserTransfer({
          hostId,
          direction: 'upload',
          fileName: name,
          localPath: lp,
          remotePath,
          totalBytes: mockSize,
        });
      }
      return;
    }

    const errors: string[] = [];
    for (const localPath of localPaths) {
      try {
        const job = await invoke<TransferJobDto>('start_file_upload', {
          hostId,
          localPath,
          remoteDir,
          conflictPolicy,
        });
        maybeSwitchToUniverseOnTransfer();
        ingestTransferProgress(job);
      } catch (err) {
        const name = extractBaseName(localPath);
        errors.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    if (errors.length > 0) {
      set({ actionError: errors.join(' · ') });
    }
  },

  uploadSelectedLocalFiles: async (hostId, entries, remoteDir) => {
    const files = entries.filter((e) => !e.isDir);
    if (files.length === 0) return;

    set({ actionError: null, skippedNotice: null });
    const { uiConflictPolicy, currentListing } = get();

    let remaining = files;
    if (
      uiConflictPolicy === 'skip' &&
      currentListing &&
      currentListing.hostId === hostId &&
      normalizeDirCompare(currentListing.currentPath) === normalizeDirCompare(remoteDir)
    ) {
      const isWinRemote = currentListing.separator === '\\' || /^[A-Za-z]:/.test(remoteDir);
      const filtered = filterSkippedExisting(files, currentListing.entries, isWinRemote);
      remaining = filtered.remaining;
      if (filtered.skippedNames.length > 0) {
        set({ skippedNotice: formatSkippedNotice('원격 폴더', filtered.skippedNames) });
      }
    }

    if (remaining.length === 0) return;
    await get().uploadLocalPaths(
      hostId,
      remaining.map((e) => e.path),
      remoteDir,
    );
  },

  downloadFile: async (hostId, entry) => {
    if (entry.isDir) return;
    set({ actionError: null });
    const conflictPolicy = get().conflictPolicy;

    if (!isTauriRuntime()) {
      const fallbackDir = get().lastDownloadDir ?? `C:\\Users\\Demo\\Downloads\\NetworkPrism\\${hostId}`;
      const localSavePath = joinLocalPath(fallbackDir, entry.name);
      set({ lastDownloadDir: fallbackDir });
      startMockBrowserTransfer({
        hostId,
        direction: 'download',
        fileName: entry.name,
        localPath: localSavePath,
        remotePath: entry.path,
        totalBytes: Math.max(4096, entry.size),
      });
      return;
    }

    try {
      const defaultDir = await invoke<string>('get_default_download_dir', { hostId });
      set({ lastDownloadDir: defaultDir });

      const chosenPath = await save({
        defaultPath: joinLocalPath(defaultDir, entry.name),
        title: '파일 저장 위치 선택',
      });
      if (!chosenPath) return;

      const chosenParent = getParentLocalDir(chosenPath);
      if (chosenParent && normalizeDirCompare(chosenParent) !== normalizeDirCompare(defaultDir)) {
        try {
          await invoke('set_default_download_dir', { dirPath: chosenParent });
          set({ lastDownloadDir: chosenParent });
        } catch {
          // Non-fatal: still proceed with the chosen save path.
        }
      }

      const job = await invoke<TransferJobDto>('start_file_download', {
        hostId,
        remotePath: entry.path,
        localSavePath: chosenPath,
        conflictPolicy,
      });
      maybeSwitchToUniverseOnTransfer();
      ingestTransferProgress(job);
    } catch (err) {
      set({
        actionError: err instanceof Error ? err.message : String(err),
      });
    }
  },

  downloadFiles: async (hostId, entries) => {
    const files = entries.filter((e) => !e.isDir);
    if (files.length === 0) return;
    if (files.length === 1) {
      await get().downloadFile(hostId, files[0]);
      return;
    }

    set({ actionError: null });
    const conflictPolicy = get().conflictPolicy;

    if (!isTauriRuntime()) {
      const fallbackDir = get().lastDownloadDir ?? `C:\\Users\\Demo\\Downloads\\NetworkPrism\\${hostId}`;
      set({ lastDownloadDir: fallbackDir });
      for (const file of files) {
        startMockBrowserTransfer({
          hostId,
          direction: 'download',
          fileName: file.name,
          localPath: joinLocalPath(fallbackDir, file.name),
          remotePath: file.path,
          totalBytes: Math.max(4096, file.size),
        });
      }
      return;
    }

    try {
      const defaultDir = await invoke<string>('get_default_download_dir', { hostId });
      set({ lastDownloadDir: defaultDir });

      const picked = await open({
        directory: true,
        multiple: false,
        defaultPath: defaultDir,
        title: '일괄 다운로드 폴더 선택',
      });
      if (!picked) return;
      const targetDir = Array.isArray(picked) ? picked[0] : picked;
      if (!targetDir) return;

      if (normalizeDirCompare(targetDir) !== normalizeDirCompare(defaultDir)) {
        try {
          await invoke('set_default_download_dir', { dirPath: targetDir });
          set({ lastDownloadDir: targetDir });
        } catch {
          // Non-fatal
        }
      }

      const errors: string[] = [];
      for (const file of files) {
        try {
          const job = await invoke<TransferJobDto>('start_file_download', {
            hostId,
            remotePath: file.path,
            localSavePath: joinLocalPath(targetDir, file.name),
            conflictPolicy,
          });
          maybeSwitchToUniverseOnTransfer();
          ingestTransferProgress(job);
        } catch (err) {
          errors.push(`${file.name}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      if (errors.length > 0) {
        set({ actionError: errors.join(' · ') });
      }
    } catch (err) {
      set({
        actionError: err instanceof Error ? err.message : String(err),
      });
    }
  },

  downloadRemoteFilesToDir: async (hostId, entries, localDir) => {
    const files = entries.filter((e) => !e.isDir);
    if (files.length === 0) return;

    set({ actionError: null, skippedNotice: null });
    const { uiConflictPolicy, conflictPolicy, localListing } = get();

    let remaining = files;
    if (
      uiConflictPolicy === 'skip' &&
      localListing &&
      normalizeDirCompare(localListing.currentPath) === normalizeDirCompare(localDir)
    ) {
      const isWinLocal = localListing.separator === '\\' || /^[A-Za-z]:/.test(localDir);
      const filtered = filterSkippedExisting(files, localListing.entries, isWinLocal);
      remaining = filtered.remaining;
      if (filtered.skippedNames.length > 0) {
        set({ skippedNotice: formatSkippedNotice('내 PC 폴더', filtered.skippedNames) });
      }
    }

    if (remaining.length === 0) return;

    set({ lastDownloadDir: localDir });

    if (!isTauriRuntime()) {
      for (const entry of remaining) {
        startMockBrowserTransfer({
          hostId,
          direction: 'download',
          fileName: entry.name,
          localPath: joinLocalPath(localDir, entry.name),
          remotePath: entry.path,
          totalBytes: Math.max(4096, entry.size),
        });
      }
      return;
    }

    const errors: string[] = [];
    for (const entry of remaining) {
      try {
        const job = await invoke<TransferJobDto>('start_file_download', {
          hostId,
          remotePath: entry.path,
          localSavePath: joinLocalPath(localDir, entry.name),
          conflictPolicy,
        });
        maybeSwitchToUniverseOnTransfer();
        ingestTransferProgress(job);
      } catch (err) {
        errors.push(`${entry.name}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (errors.length > 0) {
      set({ actionError: errors.join(' · ') });
    }
  },

  cancelTransfer: async (transferId) => {
    if (!isTauriRuntime()) {
      const timer = mockTimers.get(transferId);
      if (timer) {
        clearInterval(timer);
        mockTimers.delete(transferId);
      }
      const existing = get().transfers[transferId];
      if (existing && !isTerminalStatus(existing.status)) {
        ingestTransferProgress({
          ...existing,
          status: 'cancelled',
          bytesPerSec: 0,
          etaSeconds: null,
          error: '사용자에 의해 취소되었습니다.',
          updatedAtMs: Date.now(),
        });
      }
      return;
    }

    try {
      await invoke('cancel_file_transfer', { transferId });
    } catch (err) {
      set({
        actionError: err instanceof Error ? err.message : String(err),
      });
    }
  },

  retryTransfer: async (job) => {
    set({ actionError: null });
    const conflictPolicy = get().conflictPolicy;

    if (!isTauriRuntime()) {
      startMockBrowserTransfer({
        hostId: job.hostId,
        direction: job.direction,
        fileName: job.fileName,
        localPath: job.localPath,
        remotePath: job.remotePath,
        totalBytes: Math.max(4096, job.totalBytes),
      });
      return;
    }

    try {
      if (job.direction === 'upload') {
        const remoteDir = getParentLocalDir(job.remotePath) ?? '/';
        const nextJob = await invoke<TransferJobDto>('start_file_upload', {
          hostId: job.hostId,
          localPath: job.localPath,
          remoteDir,
          conflictPolicy,
        });
        maybeSwitchToUniverseOnTransfer();
        ingestTransferProgress(nextJob);
      } else {
        const nextJob = await invoke<TransferJobDto>('start_file_download', {
          hostId: job.hostId,
          remotePath: job.remotePath,
          localSavePath: job.localPath,
          conflictPolicy,
        });
        maybeSwitchToUniverseOnTransfer();
        ingestTransferProgress(nextJob);
      }
    } catch (err) {
      set({
        actionError: err instanceof Error ? err.message : String(err),
      });
    }
  },

  dismissTransfer: (transferId) => {
    set((state) => {
      const job = state.transfers[transferId];
      if (!job || isActiveStatus(job.status)) return state;
      const nextTransfers = { ...state.transfers };
      delete nextTransfers[transferId];
      return {
        transfers: nextTransfers,
        transferOrder: state.transferOrder.filter((id) => id !== transferId),
      };
    });
  },

  clearFinishedTransfers: () => {
    set((state) => {
      const nextTransfers: Record<string, TransferJobDto> = {};
      const nextOrder: string[] = [];
      for (const id of state.transferOrder) {
        const job = state.transfers[id];
        if (job && isActiveStatus(job.status)) {
          nextTransfers[id] = job;
          nextOrder.push(id);
        }
      }
      return {
        transfers: nextTransfers,
        transferOrder: nextOrder,
      };
    });
  },

  openLocalFolder: async (path) => {
    if (!isTauriRuntime()) return;
    try {
      await invoke('open_local_folder', { path });
    } catch (err) {
      set({
        actionError: err instanceof Error ? err.message : String(err),
      });
    }
  },
}));

export function cleanupTransferListener(): void {
  if (unlistenProgress) {
    unlistenProgress();
    unlistenProgress = null;
  }
  listenerInitialized = false;
}

// Keep runtime conflictPolicy & uiConflictPolicy synced when the user updates
// defaultConflictPolicy in Settings (or resets settings to defaults).
let lastDefaultConflictPolicy = useSettingsStore.getState().defaultConflictPolicy;
useSettingsStore.subscribe((state) => {
  if (state.defaultConflictPolicy !== lastDefaultConflictPolicy) {
    lastDefaultConflictPolicy = state.defaultConflictPolicy;
    useFileTransferStore.setState({
      conflictPolicy: state.defaultConflictPolicy,
      uiConflictPolicy: state.defaultConflictPolicy,
    });
  }
});
