import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import {
  useSettingsStore,
  type DraggablePanelId,
  type PanelPosition,
  type PanelSize,
} from '../store/useSettingsStore';

const VIEWPORT_MARGIN = 12;
const DOCKED_HORIZONTAL_PADDING = 32;
const MAX_HEIGHT_VIEWPORT_PADDING = 32;
const DRAG_THRESHOLD_PX = 3;
const RESIZE_THRESHOLD_PX = 2;
const DBLCLICK_SUPPRESS_AFTER_GESTURE_MS = 600;
const MIN_FLOATING_MAX_HEIGHT = 180;

const INTERACTIVE_TARGET_SELECTOR =
  'button, input, select, textarea, a, [role="button"], [data-no-drag]';

// Keep floating HUD panels stacked cleanly above base HUD (z-30) and below modals (z-50).
const FLOATING_BASE_Z = 35;
const FLOATING_ACTIVE_Z = 36;
const FLOATING_DRAGGING_Z = 42;

export type ResizeEdge = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw';

export interface PanelSizeBounds {
  minWidth: number;
  maxWidth: number;
  minHeight: number;
  maxHeight?: number;
}

export const DEFAULT_PANEL_BOUNDS: Record<DraggablePanelId, PanelSizeBounds> = {
  filterPanel: {
    minWidth: 260,
    maxWidth: 520,
    minHeight: 220,
  },
  fileTransferDrawer: {
    minWidth: 420,
    maxWidth: 1320,
    minHeight: 360,
  },
};

export const RESIZE_EDGE_CURSOR: Record<ResizeEdge, string> = {
  e: 'cursor-ew-resize',
  w: 'cursor-ew-resize',
  n: 'cursor-ns-resize',
  s: 'cursor-ns-resize',
  nw: 'cursor-nwse-resize',
  se: 'cursor-nwse-resize',
  ne: 'cursor-nesw-resize',
  sw: 'cursor-nesw-resize',
};

const RESIZE_EDGE_LABEL: Record<ResizeEdge, string> = {
  e: '오른쪽 가장자리 크기 조절',
  w: '왼쪽 가장자리 크기 조절',
  n: '위쪽 가장자리 크기 조절',
  s: '아래쪽 가장자리 크기 조절',
  ne: '오른쪽 위 모서리 크기 조절',
  nw: '왼쪽 위 모서리 크기 조절',
  se: '오른쪽 아래 모서리 크기 조절',
  sw: '왼쪽 아래 모서리 크기 조절',
};

let activeFloatingPanelId: DraggablePanelId | null = null;
const activePanelListeners = new Set<() => void>();

function setActiveFloatingPanel(panelId: DraggablePanelId): void {
  if (activeFloatingPanelId === panelId) return;
  activeFloatingPanelId = panelId;
  for (const listener of activePanelListeners) {
    listener();
  }
}

function isInteractiveTarget(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest(INTERACTIVE_TARGET_SELECTOR) !== null;
}

function getViewportSize(): { width: number; height: number } {
  if (typeof window === 'undefined') {
    return { width: 1280, height: 800 };
  }
  return {
    width: window.innerWidth,
    height: window.innerHeight,
  };
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function resolveSizeBounds(
  bounds: PanelSizeBounds,
  viewport: { width: number; height: number },
  isFloating: boolean,
  extraMaxHeight?: number,
): { minW: number; maxW: number; minH: number; maxH: number } {
  const horizontalPadding = isFloating ? VIEWPORT_MARGIN * 2 : DOCKED_HORIZONTAL_PADDING;
  const viewportMaxW = Math.max(180, viewport.width - horizontalPadding);
  const viewportMaxH = Math.max(160, viewport.height - MAX_HEIGHT_VIEWPORT_PADDING);

  const maxW = Math.min(bounds.maxWidth, viewportMaxW);
  const minW = Math.min(bounds.minWidth, maxW);

  let maxH = Math.min(bounds.maxHeight ?? viewportMaxH, viewportMaxH);
  if (extraMaxHeight !== undefined && extraMaxHeight > 0) {
    maxH = Math.min(maxH, extraMaxHeight);
  }
  const minH = Math.min(bounds.minHeight, maxH);

  return { minW, maxW, minH, maxH };
}

function clampPanelSize(
  size: PanelSize,
  bounds: PanelSizeBounds,
  viewport: { width: number; height: number },
  isFloating: boolean,
): PanelSize {
  const { minW, maxW, minH, maxH } = resolveSizeBounds(bounds, viewport, isFloating);
  return {
    width: Math.round(clamp(size.width, minW, maxW)),
    height: Math.round(clamp(size.height, minH, maxH)),
  };
}

function clampPanelPosition(
  pos: PanelPosition,
  panelWidth: number,
  panelHeight: number,
  viewport: { width: number; height: number },
  minExpandedHeight: number,
): PanelPosition {
  const safeWidth = Math.max(160, Math.min(panelWidth, viewport.width - VIEWPORT_MARGIN * 2));
  const targetHeight = Math.max(panelHeight, minExpandedHeight);
  const safeHeight = Math.max(60, Math.min(targetHeight, viewport.height - VIEWPORT_MARGIN * 2));

  const maxX = Math.max(VIEWPORT_MARGIN, viewport.width - safeWidth - VIEWPORT_MARGIN);
  const maxY = Math.max(VIEWPORT_MARGIN, viewport.height - safeHeight - VIEWPORT_MARGIN);

  return {
    x: Math.round(clamp(pos.x, VIEWPORT_MARGIN, maxX)),
    y: Math.round(clamp(pos.y, VIEWPORT_MARGIN, maxY)),
  };
}

interface DragSession {
  pointerId: number;
  startClientX: number;
  startClientY: number;
  startLeft: number;
  startTop: number;
  width: number;
  height: number;
  minExpandedHeight: number;
  captureTarget: HTMLElement | null;
  moved: boolean;
}

interface ResizeSession {
  edge: ResizeEdge;
  pointerId: number;
  startClientX: number;
  startClientY: number;
  startLeft: number;
  startTop: number;
  startWidth: number;
  startHeight: number;
  storedWidth?: number;
  storedHeight?: number;
  wasFloating: boolean;
  dockedMaxHeight?: number;
  captureTarget: HTMLElement | null;
  moved: boolean;
}

export interface ResizeHandleProps {
  onPointerDown: (e: ReactPointerEvent<HTMLElement>) => void;
  onPointerMove: (e: ReactPointerEvent<HTMLElement>) => void;
  onPointerUp: (e: ReactPointerEvent<HTMLElement>) => void;
  onPointerCancel: (e: ReactPointerEvent<HTMLElement>) => void;
  onClick: (e: ReactMouseEvent<HTMLElement>) => void;
  'data-no-drag': true;
  title: string;
  'aria-label': string;
}

export interface UseDraggablePanelOptions {
  /** Minimum height to preserve inside viewport when floating & expanded (0 when collapsed/minimized). */
  minExpandedHeight?: number;
  /** When true (e.g. collapsed header-only state), stored pixel height is omitted while width is preserved. */
  isCollapsed?: boolean;
  /** Optional per-panel resize bounds override. */
  resizeBounds?: Partial<PanelSizeBounds>;
}

export interface UseDraggablePanelResult {
  panelRef: (node: HTMLElement | null) => void;
  isFloating: boolean;
  isDragging: boolean;
  isResizing: boolean;
  activeResizeEdge: ResizeEdge | null;
  panelStyle: CSSProperties | undefined;
  dragHandleProps: {
    onPointerDown: (e: ReactPointerEvent<HTMLElement>) => void;
    onPointerMove: (e: ReactPointerEvent<HTMLElement>) => void;
    onPointerUp: (e: ReactPointerEvent<HTMLElement>) => void;
    onPointerCancel: (e: ReactPointerEvent<HTMLElement>) => void;
    onDoubleClick: (e: ReactMouseEvent<HTMLElement>) => void;
    title: string;
  };
  getResizeHandleProps: (edge: ResizeEdge) => ResizeHandleProps;
  resetPosition: () => void;
  resetLayout: () => void;
  bringToFront: () => void;
}

export function useDraggablePanel(
  panelId: DraggablePanelId,
  options: UseDraggablePanelOptions = {},
): UseDraggablePanelResult {
  const { minExpandedHeight = 260, isCollapsed = false, resizeBounds } = options;

  const storedPos = useSettingsStore((s) => s.panelPositions[panelId]);
  const storedSize = useSettingsStore((s) => s.panelSizes[panelId]);
  const setPanelPosition = useSettingsStore((s) => s.setPanelPosition);
  const setPanelSize = useSettingsStore((s) => s.setPanelSize);

  const resolvedBounds = useMemo<PanelSizeBounds>(() => {
    const base = DEFAULT_PANEL_BOUNDS[panelId];
    return {
      minWidth: resizeBounds?.minWidth ?? base.minWidth,
      maxWidth: resizeBounds?.maxWidth ?? base.maxWidth,
      minHeight: resizeBounds?.minHeight ?? base.minHeight,
      maxHeight: resizeBounds?.maxHeight ?? base.maxHeight,
    };
  }, [
    panelId,
    resizeBounds?.minWidth,
    resizeBounds?.maxWidth,
    resizeBounds?.minHeight,
    resizeBounds?.maxHeight,
  ]);

  const boundsRef = useRef<PanelSizeBounds>(resolvedBounds);
  boundsRef.current = resolvedBounds;

  const minExpandedHeightRef = useRef(minExpandedHeight);
  minExpandedHeightRef.current = minExpandedHeight;

  const isCollapsedRef = useRef(isCollapsed);
  isCollapsedRef.current = isCollapsed;

  const panelElRef = useRef<HTMLElement | null>(null);
  const [panelNode, setPanelNode] = useState<HTMLElement | null>(null);

  const dragSessionRef = useRef<DragSession | null>(null);
  const liveDragPosRef = useRef<PanelPosition | null>(null);
  const dragWindowCleanupRef = useRef<(() => void) | null>(null);

  const resizeSessionRef = useRef<ResizeSession | null>(null);
  const liveSizeRef = useRef<PanelSize | null>(null);
  const liveResizePosRef = useRef<PanelPosition | null>(null);
  const resizeWindowCleanupRef = useRef<(() => void) | null>(null);

  const lastGestureEndMsRef = useRef<number>(0);

  const [liveDragPos, setLiveDragPos] = useState<PanelPosition | null>(null);
  const [liveResizePos, setLiveResizePos] = useState<PanelPosition | null>(null);
  const [liveSize, setLiveSize] = useState<PanelSize | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [isResizing, setIsResizing] = useState(false);
  const [activeResizeEdge, setActiveResizeEdge] = useState<ResizeEdge | null>(null);

  const [viewport, setViewport] = useState(getViewportSize);
  const [measuredSize, setMeasuredSize] = useState<PanelSize | null>(null);
  const [isFrontPanel, setIsFrontPanel] = useState<boolean>(
    () => activeFloatingPanelId === panelId,
  );

  const panelRef = useCallback((node: HTMLElement | null) => {
    panelElRef.current = node;
    setPanelNode(node);
  }, []);

  const detachDragWindowListeners = useCallback(() => {
    if (dragWindowCleanupRef.current) {
      dragWindowCleanupRef.current();
      dragWindowCleanupRef.current = null;
    }
  }, []);

  const detachResizeWindowListeners = useCallback(() => {
    if (resizeWindowCleanupRef.current) {
      resizeWindowCleanupRef.current();
      resizeWindowCleanupRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      detachDragWindowListeners();
      detachResizeWindowListeners();
    };
  }, [detachDragWindowListeners, detachResizeWindowListeners]);

  useEffect(() => {
    const sync = () => {
      setIsFrontPanel(activeFloatingPanelId === panelId);
    };
    sync();
    activePanelListeners.add(sync);
    return () => {
      activePanelListeners.delete(sync);
    };
  }, [panelId]);

  const bringToFront = useCallback(() => {
    setActiveFloatingPanel(panelId);
  }, [panelId]);

  const resetPosition = useCallback(() => {
    detachDragWindowListeners();
    detachResizeWindowListeners();

    dragSessionRef.current = null;
    liveDragPosRef.current = null;
    resizeSessionRef.current = null;
    liveSizeRef.current = null;
    liveResizePosRef.current = null;

    setPanelPosition(panelId, null);

    setLiveDragPos(null);
    setLiveResizePos(null);
    setLiveSize(null);
    setIsDragging(false);
    setIsResizing(false);
    setActiveResizeEdge(null);
  }, [detachDragWindowListeners, detachResizeWindowListeners, panelId, setPanelPosition]);

  const resetLayout = useCallback(() => {
    detachDragWindowListeners();
    detachResizeWindowListeners();

    dragSessionRef.current = null;
    liveDragPosRef.current = null;
    resizeSessionRef.current = null;
    liveSizeRef.current = null;
    liveResizePosRef.current = null;

    setPanelPosition(panelId, null);
    setPanelSize(panelId, null);

    setLiveDragPos(null);
    setLiveResizePos(null);
    setLiveSize(null);
    setIsDragging(false);
    setIsResizing(false);
    setActiveResizeEdge(null);
  }, [
    detachDragWindowListeners,
    detachResizeWindowListeners,
    panelId,
    setPanelPosition,
    setPanelSize,
  ]);

  // Track viewport resizes so floating & resized panels never overflow off-screen.
  useEffect(() => {
    const onResize = () => {
      setViewport(getViewportSize());
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  // Measure actual rendered panel size synchronously on mount/remount and observe resizes.
  useLayoutEffect(() => {
    if (!panelNode) {
      setMeasuredSize(null);
      return;
    }

    const measure = () => {
      const rect = panelNode.getBoundingClientRect();
      if (rect.width <= 0 && rect.height <= 0) return;
      setMeasuredSize((prev) => {
        const nextW = Math.round(rect.width);
        const nextH = Math.round(rect.height);
        if (prev && Math.abs(prev.width - nextW) <= 1 && Math.abs(prev.height - nextH) <= 1) {
          return prev;
        }
        return { width: nextW, height: nextH };
      });
    };

    measure();

    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(panelNode);
    return () => observer.disconnect();
  }, [panelNode]);

  // --- Drag handlers ---
  const handleDragMove = useCallback((pointerId: number, clientX: number, clientY: number) => {
    const session = dragSessionRef.current;
    if (!session || session.pointerId !== pointerId) return;

    const dx = clientX - session.startClientX;
    const dy = clientY - session.startClientY;

    if (!session.moved) {
      if (Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return;
      session.moved = true;
      setIsDragging(true);
    }

    const currentViewport = getViewportSize();
    const clamped = clampPanelPosition(
      {
        x: session.startLeft + dx,
        y: session.startTop + dy,
      },
      session.width,
      session.height,
      currentViewport,
      session.minExpandedHeight,
    );

    liveDragPosRef.current = clamped;
    setLiveDragPos(clamped);
  }, []);

  const finishDragSession = useCallback(
    (pointerId: number) => {
      const session = dragSessionRef.current;
      if (!session || session.pointerId !== pointerId) return;

      detachDragWindowListeners();

      if (session.captureTarget) {
        try {
          if (session.captureTarget.hasPointerCapture(pointerId)) {
            session.captureTarget.releasePointerCapture(pointerId);
          }
        } catch {
          // Ignore release failure.
        }
      }

      const finalPos = session.moved ? liveDragPosRef.current : null;
      if (session.moved) {
        lastGestureEndMsRef.current = Date.now();
      }

      // Commit to store synchronously before clearing live state to prevent flash/revert.
      if (finalPos) {
        setPanelPosition(panelId, finalPos);
      }

      dragSessionRef.current = null;
      liveDragPosRef.current = null;
      setIsDragging(false);
      setLiveDragPos(null);
    },
    [detachDragWindowListeners, panelId, setPanelPosition],
  );

  const onDragPointerDown = useCallback(
    (e: ReactPointerEvent<HTMLElement>) => {
      if (e.button !== 0) return;
      if (isInteractiveTarget(e.target)) return;

      const panelEl = panelElRef.current;
      if (!panelEl) return;

      e.stopPropagation();
      e.preventDefault();

      detachDragWindowListeners();

      const rect = panelEl.getBoundingClientRect();
      const currentViewport = getViewportSize();
      const currentStoredSize = useSettingsStore.getState().panelSizes[panelId];
      const clampedStoredSize = currentStoredSize
        ? clampPanelSize(currentStoredSize, boundsRef.current, currentViewport, true)
        : null;

      const effectiveWidth = clampedStoredSize
        ? clampedStoredSize.width
        : Math.round(rect.width) || boundsRef.current.minWidth;
      const effectiveHeight = isCollapsedRef.current
        ? Math.round(rect.height) || 48
        : clampedStoredSize
          ? clampedStoredSize.height
          : Math.round(rect.height) || minExpandedHeightRef.current;
      const effectiveMinExpanded = isCollapsedRef.current
        ? 0
        : clampedStoredSize
          ? Math.min(minExpandedHeightRef.current, clampedStoredSize.height)
          : minExpandedHeightRef.current;

      const captureTarget = e.currentTarget;
      dragSessionRef.current = {
        pointerId: e.pointerId,
        startClientX: e.clientX,
        startClientY: e.clientY,
        startLeft: rect.left,
        startTop: rect.top,
        width: effectiveWidth,
        height: effectiveHeight,
        minExpandedHeight: effectiveMinExpanded,
        captureTarget,
        moved: false,
      };
      liveDragPosRef.current = null;

      try {
        captureTarget.setPointerCapture(e.pointerId);
      } catch {
        // Ignore if pointer capture is unsupported in synthetic events.
      }

      const pointerId = e.pointerId;
      const onWindowPointerMove = (ev: PointerEvent) => {
        handleDragMove(ev.pointerId, ev.clientX, ev.clientY);
      };
      const onWindowPointerEnd = (ev: PointerEvent) => {
        if (ev.pointerId !== pointerId) return;
        finishDragSession(ev.pointerId);
      };
      window.addEventListener('pointermove', onWindowPointerMove);
      window.addEventListener('pointerup', onWindowPointerEnd);
      window.addEventListener('pointercancel', onWindowPointerEnd);
      dragWindowCleanupRef.current = () => {
        window.removeEventListener('pointermove', onWindowPointerMove);
        window.removeEventListener('pointerup', onWindowPointerEnd);
        window.removeEventListener('pointercancel', onWindowPointerEnd);
      };

      bringToFront();
    },
    [bringToFront, detachDragWindowListeners, finishDragSession, handleDragMove, panelId],
  );

  const onDragPointerMove = useCallback(
    (e: ReactPointerEvent<HTMLElement>) => {
      if (dragSessionRef.current?.pointerId !== e.pointerId) return;
      e.stopPropagation();
      handleDragMove(e.pointerId, e.clientX, e.clientY);
    },
    [handleDragMove],
  );

  const finishDrag = useCallback(
    (e: ReactPointerEvent<HTMLElement>) => {
      if (dragSessionRef.current?.pointerId !== e.pointerId) return;
      e.stopPropagation();
      finishDragSession(e.pointerId);
    },
    [finishDragSession],
  );

  const onDragDoubleClick = useCallback(
    (e: ReactMouseEvent<HTMLElement>) => {
      if (isInteractiveTarget(e.target)) return;
      e.stopPropagation();
      if (Date.now() - lastGestureEndMsRef.current < DBLCLICK_SUPPRESS_AFTER_GESTURE_MS) {
        return;
      }
      resetPosition();
    },
    [resetPosition],
  );

  // --- Resize handlers ---
  const handleResizeMove = useCallback((pointerId: number, clientX: number, clientY: number) => {
    const session = resizeSessionRef.current;
    if (!session || session.pointerId !== pointerId) return;

    const dx = clientX - session.startClientX;
    const dy = clientY - session.startClientY;

    if (!session.moved) {
      if (Math.hypot(dx, dy) < RESIZE_THRESHOLD_PX) return;
      session.moved = true;
      setIsResizing(true);
      setActiveResizeEdge(session.edge);
    }

    const currentViewport = getViewportSize();
    const limits = resolveSizeBounds(
      boundsRef.current,
      currentViewport,
      session.wasFloating,
      session.wasFloating ? undefined : session.dockedMaxHeight,
    );

    const hasE = session.edge.includes('e');
    const hasW = session.edge.includes('w');
    const hasS = session.edge.includes('s');
    const hasN = session.edge.includes('n');

    if (!session.wasFloating) {
      let nextW = session.storedWidth ?? clamp(session.startWidth, limits.minW, limits.maxW);
      if (hasE) {
        nextW = clamp(session.startWidth + dx, limits.minW, limits.maxW);
      } else if (hasW) {
        nextW = clamp(session.startWidth - dx, limits.minW, limits.maxW);
      }

      let nextH = session.storedHeight ?? clamp(session.startHeight, limits.minH, limits.maxH);
      if (hasS) {
        nextH = clamp(session.startHeight + dy, limits.minH, limits.maxH);
      } else if (hasN) {
        nextH = clamp(session.startHeight - dy, limits.minH, limits.maxH);
      }

      const nextSize: PanelSize = {
        width: Math.round(nextW),
        height: Math.round(nextH),
      };
      liveSizeRef.current = nextSize;
      setLiveSize(nextSize);
      return;
    }

    // Floating resize: anchor the opposite edge cleanly so west/north drags adjust x/y + size together.
    const startRight = session.startLeft + session.startWidth;
    const startBottom = session.startTop + session.startHeight;

    let nextW = session.storedWidth ?? clamp(session.startWidth, limits.minW, limits.maxW);
    let nextLeft = session.startLeft;

    if (hasE) {
      const maxWForEdge = Math.max(
        180,
        Math.min(limits.maxW, currentViewport.width - VIEWPORT_MARGIN - session.startLeft),
      );
      const minWForEdge = Math.min(limits.minW, maxWForEdge);
      nextW = clamp(session.startWidth + dx, minWForEdge, maxWForEdge);
      nextLeft = session.startLeft;
    } else if (hasW) {
      const maxWForEdge = Math.max(
        180,
        Math.min(limits.maxW, startRight - VIEWPORT_MARGIN),
      );
      const minWForEdge = Math.min(limits.minW, maxWForEdge);
      nextW = clamp(session.startWidth - dx, minWForEdge, maxWForEdge);
      nextLeft = startRight - nextW;
    }

    let nextH = session.storedHeight ?? clamp(session.startHeight, limits.minH, limits.maxH);
    let nextTop = session.startTop;

    if (hasS) {
      const maxHForEdge = Math.max(
        160,
        Math.min(limits.maxH, currentViewport.height - VIEWPORT_MARGIN - session.startTop),
      );
      const minHForEdge = Math.min(limits.minH, maxHForEdge);
      nextH = clamp(session.startHeight + dy, minHForEdge, maxHForEdge);
      nextTop = session.startTop;
    } else if (hasN) {
      const maxHForEdge = Math.max(
        160,
        Math.min(limits.maxH, startBottom - VIEWPORT_MARGIN),
      );
      const minHForEdge = Math.min(limits.minH, maxHForEdge);
      nextH = clamp(session.startHeight - dy, minHForEdge, maxHForEdge);
      nextTop = startBottom - nextH;
    }

    const nextSize: PanelSize = {
      width: Math.round(nextW),
      height: Math.round(nextH),
    };
    liveSizeRef.current = nextSize;
    setLiveSize(nextSize);

    if (hasW || hasN) {
      const nextPos: PanelPosition = {
        x: Math.round(nextLeft),
        y: Math.round(nextTop),
      };
      liveResizePosRef.current = nextPos;
      setLiveResizePos(nextPos);
    } else {
      liveResizePosRef.current = null;
      setLiveResizePos(null);
    }
  }, []);

  const finishResizeSession = useCallback(
    (pointerId: number) => {
      const session = resizeSessionRef.current;
      if (!session || session.pointerId !== pointerId) return;

      detachResizeWindowListeners();

      if (session.captureTarget) {
        try {
          if (session.captureTarget.hasPointerCapture(pointerId)) {
            session.captureTarget.releasePointerCapture(pointerId);
          }
        } catch {
          // Ignore release failure.
        }
      }

      const finalSize = session.moved ? liveSizeRef.current : null;
      const finalPos = session.moved && session.wasFloating ? liveResizePosRef.current : null;
      if (session.moved) {
        lastGestureEndMsRef.current = Date.now();
      }

      // Commit to store synchronously before clearing live state to prevent flash/revert.
      if (finalSize) {
        setPanelSize(panelId, finalSize);
      }
      if (finalPos) {
        setPanelPosition(panelId, finalPos);
      }

      resizeSessionRef.current = null;
      liveSizeRef.current = null;
      liveResizePosRef.current = null;
      setIsResizing(false);
      setActiveResizeEdge(null);
      setLiveSize(null);
      setLiveResizePos(null);
    },
    [detachResizeWindowListeners, panelId, setPanelPosition, setPanelSize],
  );

  const onResizePointerMove = useCallback(
    (e: ReactPointerEvent<HTMLElement>) => {
      if (resizeSessionRef.current?.pointerId !== e.pointerId) return;
      e.stopPropagation();
      handleResizeMove(e.pointerId, e.clientX, e.clientY);
    },
    [handleResizeMove],
  );

  const finishResize = useCallback(
    (e: ReactPointerEvent<HTMLElement>) => {
      if (resizeSessionRef.current?.pointerId !== e.pointerId) return;
      e.stopPropagation();
      finishResizeSession(e.pointerId);
    },
    [finishResizeSession],
  );

  const onResizeClick = useCallback((e: ReactMouseEvent<HTMLElement>) => {
    e.stopPropagation();
  }, []);

  const getResizeHandleProps = useCallback(
    (edge: ResizeEdge): ResizeHandleProps => ({
      onPointerDown: (e: ReactPointerEvent<HTMLElement>) => {
        if (e.button !== 0) return;

        const panelEl = panelElRef.current;
        if (!panelEl) return;

        e.stopPropagation();
        e.preventDefault();

        detachResizeWindowListeners();

        const rect = panelEl.getBoundingClientRect();
        const storeState = useSettingsStore.getState();
        const currentlyFloating = storeState.panelPositions[panelId] !== null;
        const currentStoredSize = storeState.panelSizes[panelId];
        const parentHeight =
          !currentlyFloating && panelEl.parentElement
            ? Math.floor(panelEl.parentElement.clientHeight)
            : 0;

        const captureTarget = e.currentTarget;
        resizeSessionRef.current = {
          edge,
          pointerId: e.pointerId,
          startClientX: e.clientX,
          startClientY: e.clientY,
          startLeft: rect.left,
          startTop: rect.top,
          startWidth: Math.round(rect.width) || boundsRef.current.minWidth,
          startHeight: Math.round(rect.height) || minExpandedHeightRef.current,
          storedWidth: currentStoredSize?.width,
          storedHeight: currentStoredSize?.height,
          wasFloating: currentlyFloating,
          dockedMaxHeight: parentHeight > 0 ? parentHeight : undefined,
          captureTarget,
          moved: false,
        };
        liveSizeRef.current = null;
        liveResizePosRef.current = null;

        try {
          captureTarget.setPointerCapture(e.pointerId);
        } catch {
          // Ignore if pointer capture is unsupported in synthetic events.
        }

        const pointerId = e.pointerId;
        const onWindowPointerMove = (ev: PointerEvent) => {
          handleResizeMove(ev.pointerId, ev.clientX, ev.clientY);
        };
        const onWindowPointerEnd = (ev: PointerEvent) => {
          if (ev.pointerId !== pointerId) return;
          finishResizeSession(ev.pointerId);
        };
        window.addEventListener('pointermove', onWindowPointerMove);
        window.addEventListener('pointerup', onWindowPointerEnd);
        window.addEventListener('pointercancel', onWindowPointerEnd);
        resizeWindowCleanupRef.current = () => {
          window.removeEventListener('pointermove', onWindowPointerMove);
          window.removeEventListener('pointerup', onWindowPointerEnd);
          window.removeEventListener('pointercancel', onWindowPointerEnd);
        };

        bringToFront();
      },
      onPointerMove: onResizePointerMove,
      onPointerUp: finishResize,
      onPointerCancel: finishResize,
      onClick: onResizeClick,
      'data-no-drag': true,
      title: '드래그하여 크기 조절',
      'aria-label': RESIZE_EDGE_LABEL[edge],
    }),
    [
      panelId,
      bringToFront,
      detachResizeWindowListeners,
      handleResizeMove,
      finishResizeSession,
      onResizePointerMove,
      finishResize,
      onResizeClick,
    ],
  );

  const activeRawPos = liveResizePos ?? liveDragPos ?? storedPos;
  const activeRawSize = liveSize ?? storedSize;
  const isFloating = activeRawPos !== null;

  const panelStyle = useMemo<CSSProperties | undefined>(() => {
    const clampedSize = activeRawSize
      ? isResizing && liveSize
        ? liveSize
        : clampPanelSize(activeRawSize, resolvedBounds, viewport, isFloating)
      : null;

    if (!activeRawPos) {
      if (!clampedSize) return undefined;

      const dockedStyle: CSSProperties = {
        width: `${clampedSize.width}px`,
        maxWidth: `${Math.max(180, viewport.width - DOCKED_HORIZONTAL_PADDING)}px`,
      };
      if (!isCollapsed) {
        dockedStyle.height = `${clampedSize.height}px`;
      }
      return dockedStyle;
    }

    const effectiveW = clampedSize
      ? clampedSize.width
      : measuredSize
        ? measuredSize.width
        : resolvedBounds.minWidth;
    const effectiveH = isCollapsed
      ? measuredSize?.height ?? 48
      : clampedSize
        ? clampedSize.height
        : measuredSize
          ? measuredSize.height
          : minExpandedHeight;

    const effectiveMinExpanded = isCollapsed
      ? 0
      : clampedSize
        ? Math.min(minExpandedHeight, clampedSize.height)
        : minExpandedHeight;

    const clampedPos =
      isResizing && liveResizePos
        ? liveResizePos
        : clampPanelPosition(
            activeRawPos,
            effectiveW,
            effectiveH,
            viewport,
            effectiveMinExpanded,
          );

    const maxHeight = Math.max(
      MIN_FLOATING_MAX_HEIGHT,
      viewport.height - clampedPos.y - VIEWPORT_MARGIN,
    );

    const floatingStyle: CSSProperties = {
      position: 'fixed',
      left: `${clampedPos.x}px`,
      top: `${clampedPos.y}px`,
      maxHeight: `${maxHeight}px`,
      zIndex:
        isDragging || isResizing
          ? FLOATING_DRAGGING_Z
          : isFrontPanel
            ? FLOATING_ACTIVE_Z
            : FLOATING_BASE_Z,
    };

    if (clampedSize) {
      floatingStyle.width = `${clampedSize.width}px`;
      floatingStyle.maxWidth = `${Math.max(180, viewport.width - VIEWPORT_MARGIN * 2)}px`;
      if (!isCollapsed) {
        floatingStyle.height = `${Math.min(clampedSize.height, maxHeight)}px`;
      }
    }

    return floatingStyle;
  }, [
    activeRawPos,
    activeRawSize,
    isResizing,
    liveSize,
    liveResizePos,
    resolvedBounds,
    viewport,
    isFloating,
    isCollapsed,
    measuredSize,
    isDragging,
    minExpandedHeight,
    isFrontPanel,
  ]);

  const dragHandleProps = useMemo(
    () => ({
      onPointerDown: onDragPointerDown,
      onPointerMove: onDragPointerMove,
      onPointerUp: finishDrag,
      onPointerCancel: finishDrag,
      onDoubleClick: onDragDoubleClick,
      title: '드래그하여 이동 · 더블클릭으로 기본 위치로 복원',
    }),
    [onDragPointerDown, onDragPointerMove, finishDrag, onDragDoubleClick],
  );

  return {
    panelRef,
    isFloating,
    isDragging,
    isResizing,
    activeResizeEdge,
    panelStyle,
    dragHandleProps,
    getResizeHandleProps,
    resetPosition,
    resetLayout,
    bringToFront,
  };
}
