import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { open, save } from '@tauri-apps/plugin-dialog';
import { create } from 'zustand';
import { LOCAL_HOST_ID } from '../types/network';
import type {
  FileConflictPolicy,
  RemoteDirListingDto,
  RemoteFileEntryDto,
  TransferJobDto,
  TransferStatus,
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
  entries: RemoteFileEntryDto[];
}

const mockFileSystems = new Map<string, Map<string, MockDirNode>>();
let mockTransferSeq = 1;
const mockTimers = new Map<string, ReturnType<typeof setInterval>>();

function ensureMockHostFs(hostId: string): {
  root: string;
  sep: '/' | '\\';
  dirs: Map<string, MockDirNode>;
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
      }
    }

    if (shouldRefreshHostDir) {
      queueMicrotask(() => {
        void useFileTransferStore.getState().refreshCurrentDir();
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
  conflictPolicy: FileConflictPolicy;
  lastDownloadDir: string | null;
  transfers: Record<string, TransferJobDto>;
  transferOrder: string[];
  lastCompletedTransfer: TransferJobDto | null;
  actionError: string | null;

  initTransferListener: () => Promise<void>;
  openDrawerForHost: (hostId?: string | null) => Promise<void>;
  closeDrawer: () => void;
  setDrawerMinimized: (minimized: boolean) => void;
  setConflictPolicy: (policy: FileConflictPolicy) => void;
  clearActionError: () => void;
  clearCompletedToast: () => void;

  loadDir: (hostId: string, path: string | null) => Promise<void>;
  refreshCurrentDir: () => Promise<void>;
  createFolder: (hostId: string, parentPath: string, name: string) => Promise<RemoteFileEntryDto>;

  pickAndUploadFiles: (hostId: string, remoteDir: string) => Promise<void>;
  uploadLocalPaths: (hostId: string, localPaths: string[], remoteDir: string) => Promise<void>;
  downloadFile: (hostId: string, entry: RemoteFileEntryDto) => Promise<void>;
  downloadFiles: (hostId: string, entries: RemoteFileEntryDto[]) => Promise<void>;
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
    const current = useFileTransferStore.getState().transfers[transferId];
    if (!current || current.status === 'cancelled' || current.status === 'failed') {
      clearInterval(timer);
      mockTimers.delete(transferId);
      return;
    }
    transferred = Math.min(initialJob.totalBytes, transferred + stepBytes);
    const speed = stepBytes * 10;
    const remBytes = Math.max(0, initialJob.totalBytes - transferred);
    const done = transferred >= initialJob.totalBytes;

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

export const useFileTransferStore = create<FileTransferStoreState>((set, get) => ({
  drawerOpen: false,
  drawerMinimized: false,
  targetHostId: null,
  currentListing: null,
  listingLoading: false,
  listingError: null,
  conflictPolicy: useSettingsStore.getState().defaultConflictPolicy,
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

    if (!resolved) {
      return;
    }

    const existingListing = get().currentListing;
    const targetPath =
      !hostChanged && existingListing && existingListing.hostId === resolved
        ? existingListing.currentPath
        : null;
    await get().loadDir(resolved, targetPath);
  },

  closeDrawer: () => {
    set({ drawerOpen: false, drawerMinimized: false, actionError: null });
  },

  setDrawerMinimized: (minimized) => {
    set({ drawerMinimized: minimized });
  },

  setConflictPolicy: (policy) => {
    set({ conflictPolicy: policy });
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

  pickAndUploadFiles: async (hostId, remoteDir) => {
    set({ actionError: null });

    if (!isTauriRuntime()) {
      const sep = remoteDir.includes('\\') ? '\\' : '/';
      const sampleName = `upload-sample-${Date.now() % 10000}.bin`;
      const remotePath = remoteDir.endsWith(sep)
        ? `${remoteDir}${sampleName}`
        : `${remoteDir}${sep}${sampleName}`;
      const job = startMockBrowserTransfer({
        hostId,
        direction: 'upload',
        fileName: sampleName,
        localPath: `C:\\Users\\Demo\\Desktop\\${sampleName}`,
        remotePath,
        totalBytes: 16_777_216,
      });
      const { dirs } = ensureMockHostFs(hostId);
      const dirNode = dirs.get(remoteDir);
      if (dirNode) {
        dirNode.entries.push({
          name: sampleName,
          path: remotePath,
          isDir: false,
          size: job.totalBytes,
          modifiedMs: Date.now(),
          readonly: false,
          permissions: '-rw-r--r--',
        });
      }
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
        startMockBrowserTransfer({
          hostId,
          direction: 'upload',
          fileName: name,
          localPath: lp,
          remotePath,
          totalBytes: 24_576_000,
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

// Keep runtime conflictPolicy synced when the user updates defaultConflictPolicy in Settings
// (or resets settings to defaults).
let lastDefaultConflictPolicy = useSettingsStore.getState().defaultConflictPolicy;
useSettingsStore.subscribe((state) => {
  if (state.defaultConflictPolicy !== lastDefaultConflictPolicy) {
    lastDefaultConflictPolicy = state.defaultConflictPolicy;
    useFileTransferStore.setState({ conflictPolicy: state.defaultConflictPolicy });
  }
});
