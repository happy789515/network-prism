import { create } from 'zustand';
import { createJSONStorage, persist, type StateStorage } from 'zustand/middleware';
import type { FileConflictPolicy } from '../types/fileTransfer';

export type DraggablePanelId = 'filterPanel' | 'fileTransferDrawer' | 'topologyPanel';

export interface PanelPosition {
  x: number;
  y: number;
}

export interface PanelSize {
  width: number;
  height: number;
}

export interface SettingsState {
  // Visual & Performance
  bloomEnabled: boolean;
  bloomIntensity: number;
  maxDpr: number;
  keepFpsWhenUnfocused: boolean;
  transferVfxEnabled: boolean;
  // HUD & Layout
  cinematicAutoHide: boolean;
  cinematicIdleSec: number;
  settingsOpen: boolean;
  panelPositions: Record<DraggablePanelId, PanelPosition | null>;
  panelSizes: Record<DraggablePanelId, PanelSize | null>;
  // File Transfer
  defaultConflictPolicy: FileConflictPolicy;
  autoUniverseOnTransfer: boolean;
  // Background & Anomaly Notifications
  minimizeToTrayOnClose: boolean;
  anomalyNotificationsEnabled: boolean;
  // Actions
  setBloomEnabled: (v: boolean) => void;
  setBloomIntensity: (v: number) => void;
  setMaxDpr: (v: number) => void;
  setKeepFpsWhenUnfocused: (v: boolean) => void;
  setTransferVfxEnabled: (v: boolean) => void;
  setCinematicAutoHide: (v: boolean) => void;
  setCinematicIdleSec: (v: number) => void;
  setSettingsOpen: (v: boolean) => void;
  toggleSettingsOpen: () => void;
  setPanelPosition: (id: DraggablePanelId, pos: PanelPosition | null) => void;
  setPanelSize: (id: DraggablePanelId, size: PanelSize | null) => void;
  resetPanelPositions: () => void;
  setDefaultConflictPolicy: (p: FileConflictPolicy) => void;
  setAutoUniverseOnTransfer: (v: boolean) => void;
  setMinimizeToTrayOnClose: (v: boolean) => void;
  setAnomalyNotificationsEnabled: (v: boolean) => void;
  resetAllSettings: () => void;
}

export const SETTINGS_STORAGE_KEY = 'network-prism.settings.v1';

export const DEFAULT_PANEL_POSITIONS: Record<DraggablePanelId, PanelPosition | null> = {
  filterPanel: null,
  fileTransferDrawer: null,
  topologyPanel: null,
};

export const DEFAULT_PANEL_SIZES: Record<DraggablePanelId, PanelSize | null> = {
  filterPanel: null,
  fileTransferDrawer: null,
  topologyPanel: null,
};

type PersistedSettings = Pick<
  SettingsState,
  | 'bloomEnabled'
  | 'bloomIntensity'
  | 'maxDpr'
  | 'keepFpsWhenUnfocused'
  | 'transferVfxEnabled'
  | 'cinematicAutoHide'
  | 'cinematicIdleSec'
  | 'panelPositions'
  | 'panelSizes'
  | 'defaultConflictPolicy'
  | 'autoUniverseOnTransfer'
  | 'minimizeToTrayOnClose'
  | 'anomalyNotificationsEnabled'
>;

export const DEFAULT_SETTINGS: PersistedSettings = {
  bloomEnabled: true,
  bloomIntensity: 1.0,
  maxDpr: 2,
  keepFpsWhenUnfocused: true,
  transferVfxEnabled: true,
  cinematicAutoHide: true,
  cinematicIdleSec: 12,
  panelPositions: { ...DEFAULT_PANEL_POSITIONS },
  panelSizes: { ...DEFAULT_PANEL_SIZES },
  defaultConflictPolicy: 'rename',
  autoUniverseOnTransfer: false,
  minimizeToTrayOnClose: true,
  anomalyNotificationsEnabled: true,
};

const VALID_BLOOM_INTENSITIES = new Set([0.5, 1.0, 1.5]);
const VALID_MAX_DPRS = new Set([1, 1.5, 2]);
const VALID_CINEMATIC_IDLE_SECS = new Set([6, 12, 20, 30]);

function sanitizePanelPosition(raw: unknown): PanelPosition | null {
  if (!raw || typeof raw !== 'object') return null;
  const candidate = raw as Record<string, unknown>;
  if (
    typeof candidate.x === 'number' &&
    Number.isFinite(candidate.x) &&
    typeof candidate.y === 'number' &&
    Number.isFinite(candidate.y)
  ) {
    return { x: candidate.x, y: candidate.y };
  }
  return null;
}

function sanitizePanelSize(raw: unknown): PanelSize | null {
  if (!raw || typeof raw !== 'object') return null;
  const candidate = raw as Record<string, unknown>;
  if (
    typeof candidate.width === 'number' &&
    Number.isFinite(candidate.width) &&
    candidate.width >= 120 &&
    candidate.width <= 4096 &&
    typeof candidate.height === 'number' &&
    Number.isFinite(candidate.height) &&
    candidate.height >= 120 &&
    candidate.height <= 4096
  ) {
    return {
      width: Math.round(candidate.width),
      height: Math.round(candidate.height),
    };
  }
  return null;
}

function sanitizePersistedSettings(raw: unknown): Partial<PersistedSettings> {
  if (!raw || typeof raw !== 'object') return {};
  const obj = raw as Record<string, unknown>;
  const out: Partial<PersistedSettings> = {};

  if (typeof obj.bloomEnabled === 'boolean') out.bloomEnabled = obj.bloomEnabled;
  if (typeof obj.bloomIntensity === 'number' && VALID_BLOOM_INTENSITIES.has(obj.bloomIntensity)) {
    out.bloomIntensity = obj.bloomIntensity;
  }
  if (typeof obj.maxDpr === 'number' && VALID_MAX_DPRS.has(obj.maxDpr)) {
    out.maxDpr = obj.maxDpr;
  }
  if (typeof obj.keepFpsWhenUnfocused === 'boolean') {
    out.keepFpsWhenUnfocused = obj.keepFpsWhenUnfocused;
  }
  if (typeof obj.transferVfxEnabled === 'boolean') {
    out.transferVfxEnabled = obj.transferVfxEnabled;
  }
  if (typeof obj.cinematicAutoHide === 'boolean') {
    out.cinematicAutoHide = obj.cinematicAutoHide;
  }
  if (
    typeof obj.cinematicIdleSec === 'number' &&
    VALID_CINEMATIC_IDLE_SECS.has(obj.cinematicIdleSec)
  ) {
    out.cinematicIdleSec = obj.cinematicIdleSec;
  }
  if (obj.defaultConflictPolicy === 'rename' || obj.defaultConflictPolicy === 'overwrite') {
    out.defaultConflictPolicy = obj.defaultConflictPolicy;
  }
  if (typeof obj.autoUniverseOnTransfer === 'boolean') {
    out.autoUniverseOnTransfer = obj.autoUniverseOnTransfer;
  }
  if (typeof obj.minimizeToTrayOnClose === 'boolean') {
    out.minimizeToTrayOnClose = obj.minimizeToTrayOnClose;
  }
  if (typeof obj.anomalyNotificationsEnabled === 'boolean') {
    out.anomalyNotificationsEnabled = obj.anomalyNotificationsEnabled;
  }
  if (obj.panelPositions && typeof obj.panelPositions === 'object') {
    const posObj = obj.panelPositions as Record<string, unknown>;
    out.panelPositions = {
      filterPanel: sanitizePanelPosition(posObj.filterPanel),
      fileTransferDrawer: sanitizePanelPosition(posObj.fileTransferDrawer),
      topologyPanel: sanitizePanelPosition(posObj.topologyPanel),
    };
  }
  if (obj.panelSizes && typeof obj.panelSizes === 'object') {
    const sizeObj = obj.panelSizes as Record<string, unknown>;
    out.panelSizes = {
      filterPanel: sanitizePanelSize(sizeObj.filterPanel),
      fileTransferDrawer: sanitizePanelSize(sizeObj.fileTransferDrawer),
      topologyPanel: sanitizePanelSize(sizeObj.topologyPanel),
    };
  }

  return out;
}

const safeLocalStorage: StateStorage = {
  getItem: (name) => {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    try {
      return window.localStorage.getItem(name);
    } catch {
      return null;
    }
  },
  setItem: (name, value) => {
    if (typeof window === 'undefined' || !window.localStorage) return;
    try {
      window.localStorage.setItem(name, value);
    } catch {
      // Ignore storage quota or sandbox restrictions.
    }
  },
  removeItem: (name) => {
    if (typeof window === 'undefined' || !window.localStorage) return;
    try {
      window.localStorage.removeItem(name);
    } catch {
      // Ignore storage restrictions.
    }
  },
};

export const useSettingsStore = create<SettingsState>()(
  persist(
    (set) => ({
      ...DEFAULT_SETTINGS,
      panelPositions: { ...DEFAULT_PANEL_POSITIONS },
      panelSizes: { ...DEFAULT_PANEL_SIZES },
      settingsOpen: false,

      setBloomEnabled: (v) => set({ bloomEnabled: v }),
      setBloomIntensity: (v) =>
        set({ bloomIntensity: VALID_BLOOM_INTENSITIES.has(v) ? v : DEFAULT_SETTINGS.bloomIntensity }),
      setMaxDpr: (v) => set({ maxDpr: VALID_MAX_DPRS.has(v) ? v : DEFAULT_SETTINGS.maxDpr }),
      setKeepFpsWhenUnfocused: (v) => set({ keepFpsWhenUnfocused: v }),
      setTransferVfxEnabled: (v) => set({ transferVfxEnabled: v }),
      setCinematicAutoHide: (v) => set({ cinematicAutoHide: v }),
      setCinematicIdleSec: (v) =>
        set({
          cinematicIdleSec: VALID_CINEMATIC_IDLE_SECS.has(v)
            ? v
            : DEFAULT_SETTINGS.cinematicIdleSec,
        }),
      setSettingsOpen: (v) => set({ settingsOpen: v }),
      toggleSettingsOpen: () => set((state) => ({ settingsOpen: !state.settingsOpen })),
      setPanelPosition: (id, pos) =>
        set((state) => ({
          panelPositions: {
            ...state.panelPositions,
            [id]: pos ? sanitizePanelPosition(pos) : null,
          },
        })),
      setPanelSize: (id, size) =>
        set((state) => ({
          panelSizes: {
            ...state.panelSizes,
            [id]: size ? sanitizePanelSize(size) : null,
          },
        })),
      resetPanelPositions: () =>
        set({
          panelPositions: { ...DEFAULT_PANEL_POSITIONS },
          panelSizes: { ...DEFAULT_PANEL_SIZES },
        }),
      setDefaultConflictPolicy: (p) => set({ defaultConflictPolicy: p }),
      setAutoUniverseOnTransfer: (v) => set({ autoUniverseOnTransfer: v }),
      setMinimizeToTrayOnClose: (v) => set({ minimizeToTrayOnClose: v }),
      setAnomalyNotificationsEnabled: (v) => set({ anomalyNotificationsEnabled: v }),
      resetAllSettings: () =>
        set((state) => ({
          ...DEFAULT_SETTINGS,
          panelPositions: { ...DEFAULT_PANEL_POSITIONS },
          panelSizes: { ...DEFAULT_PANEL_SIZES },
          settingsOpen: state.settingsOpen,
        })),
    }),
    {
      name: SETTINGS_STORAGE_KEY,
      storage: createJSONStorage(() => safeLocalStorage),
      partialize: (state): PersistedSettings => ({
        bloomEnabled: state.bloomEnabled,
        bloomIntensity: state.bloomIntensity,
        maxDpr: state.maxDpr,
        keepFpsWhenUnfocused: state.keepFpsWhenUnfocused,
        transferVfxEnabled: state.transferVfxEnabled,
        cinematicAutoHide: state.cinematicAutoHide,
        cinematicIdleSec: state.cinematicIdleSec,
        panelPositions: state.panelPositions,
        panelSizes: state.panelSizes,
        defaultConflictPolicy: state.defaultConflictPolicy,
        autoUniverseOnTransfer: state.autoUniverseOnTransfer,
        minimizeToTrayOnClose: state.minimizeToTrayOnClose,
        anomalyNotificationsEnabled: state.anomalyNotificationsEnabled,
      }),
      merge: (persistedState, currentState) => {
        const sanitized = sanitizePersistedSettings(persistedState);
        return {
          ...currentState,
          ...sanitized,
          panelPositions: {
            ...DEFAULT_PANEL_POSITIONS,
            ...(sanitized.panelPositions ?? {}),
          },
          panelSizes: {
            ...DEFAULT_PANEL_SIZES,
            ...(sanitized.panelSizes ?? {}),
          },
          settingsOpen: false,
        };
      },
    },
  ),
);
