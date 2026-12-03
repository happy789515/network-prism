export type HoverTargetKind = 'core' | 'process' | 'remote' | 'blackhole';

export interface HoverTargetMeta {
  /** Globally unique hover ID across all cosmic object categories. */
  id: string;
  kind: HoverTargetKind;
  /** Composite lookup key in `sceneBuffer` (hostId / satKey / starKey). */
  bufferKey: string;
  hostId: string;
  /** Primary display title (e.g. 'My PC', 'chrome.exe', 'api.github.com'). */
  label: string;
  /** Secondary metrics line (e.g. '#4120 · 1.2 MB/s', 'HTTPS · 420 KB/s'). */
  sublabel?: string;
  /** Compact uppercase category badge ('CORE STAR', 'PROCESS', 'REMOTE STAR', 'BLACK HOLE'). */
  badge: string;
  /** Accent CSS hex color for the 3D holographic reticle and hover pill. */
  accentHex: string;
  /** Displays a gold favorite star indicator when true. */
  isFavorite?: boolean;
  /** Initial world position when hover begins. */
  x: number;
  y: number;
  z: number;
  /** Approximate visual radius in world units for reticle framing. */
  visualRadius: number;
}

export interface HoverLiveState {
  current: HoverTargetMeta | null;
  liveX: number;
  liveY: number;
  liveZ: number;
  liveRadius: number;
  liveUpdated: boolean;
  /** Monotonic counter bumped whenever the hovered target ID changes (triggers reticle pop-in). */
  changeSeq: number;
}

/**
 * Shared Zero-GC mutable state read directly inside R3F `useFrame` loops
 * without triggering React re-renders per frame.
 */
export const hoverLiveState: HoverLiveState = {
  current: null,
  liveX: 0,
  liveY: 0,
  liveZ: 0,
  liveRadius: 1,
  liveUpdated: false,
  changeSeq: 0,
};

type HoverListener = () => void;
const listeners = new Set<HoverListener>();

function emitHoverChange(): void {
  for (const listener of listeners) {
    listener();
  }
}

function setBodyCursor(pointer: boolean): void {
  if (typeof document === 'undefined') return;
  document.body.style.cursor = pointer ? 'pointer' : '';
}

/**
 * Sets or updates the currently hovered 3D cosmic target.
 * Only notifies React subscribers when the target ID or visible metadata changes.
 */
export function setHoverTarget(target: HoverTargetMeta): void {
  const prev = hoverLiveState.current;
  const sameId = prev !== null && prev.id === target.id;
  const sameMeta =
    sameId &&
    prev.label === target.label &&
    prev.sublabel === target.sublabel &&
    prev.badge === target.badge &&
    prev.accentHex === target.accentHex &&
    prev.isFavorite === target.isFavorite;

  if (!sameId) {
    hoverLiveState.changeSeq += 1;
    hoverLiveState.liveX = target.x;
    hoverLiveState.liveY = target.y;
    hoverLiveState.liveZ = target.z;
    hoverLiveState.liveRadius = target.visualRadius;
    hoverLiveState.liveUpdated = true;
  }

  hoverLiveState.current = target;
  setBodyCursor(true);

  if (!sameMeta) {
    emitHoverChange();
  }
}

/**
 * Zero-GC live world transform writer called inside `useFrame` for the active hovered object
 * so the 3D reticle stays locked to orbiting satellites and scaling nodes at 60fps.
 */
export function updateHoverLiveTransform(
  id: string,
  x: number,
  y: number,
  z: number,
  visualRadius: number,
): void {
  if (hoverLiveState.current?.id !== id) return;
  hoverLiveState.liveX = x;
  hoverLiveState.liveY = y;
  hoverLiveState.liveZ = z;
  hoverLiveState.liveRadius = visualRadius;
  hoverLiveState.liveUpdated = true;
}

/**
 * Clears the hover target. When `expectedId` is provided, clears ONLY if that ID
 * is still active (prevents stale `onPointerOut` from clobbering a newly entered target).
 */
export function clearHoverTarget(expectedId?: string): void {
  const prev = hoverLiveState.current;
  if (prev === null) return;
  if (expectedId !== undefined && prev.id !== expectedId) return;

  hoverLiveState.current = null;
  hoverLiveState.liveUpdated = false;
  setBodyCursor(false);
  emitHoverChange();
}

/**
 * Clears the hover target only if it belongs to the specified category.
 */
export function clearHoverTargetByKind(kind: HoverTargetKind): void {
  const prev = hoverLiveState.current;
  if (prev === null || prev.kind !== kind) return;
  clearHoverTarget(prev.id);
}

/**
 * Unconditionally clears any active hover target and restores default cursor
 * (used on canvas pointer leave and unmount).
 */
export function clearAllHoverTargets(): void {
  const hadTarget = hoverLiveState.current !== null;
  hoverLiveState.current = null;
  hoverLiveState.liveUpdated = false;
  setBodyCursor(false);
  if (hadTarget) {
    emitHoverChange();
  }
}

export function subscribeHoverTarget(listener: HoverListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getHoverTargetSnapshot(): HoverTargetMeta | null {
  return hoverLiveState.current;
}
