import {
  useCallback,
  useEffect,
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
const FALLBACK_PANEL_WIDTH = 360;
const FALLBACK_PANEL_HEIGHT = 320;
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
  wasFloating: boolean;
  dockedMaxHeight?: number;
  moved: boolean;
}

export interface ResizeHandleProps {
  onPointerDown: (e: ReactPointerEvent<HTMLElement>) => void;
  onPointerMove: (e: ReactPointerEvent<HTMLElement>) => void;
  onPointerUp: (e: ReactPointerEvent<HTMLElement>) => void;
  onPointerCancel: (e: ReactPointerEvent<HTMLElement>) => void;
  onDoubleClick: (e: ReactMouseEvent<HTMLElement>) => void;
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

  const panelElRef = useRef<HTMLElement | null>(null);
  const [panelNode, setPanelNode] = useState<HTMLElement | null>(null);

  const dragSessionRef = useRef<DragSession | null>(null);
  const liveDragPosRef = useRef<PanelPosition | null>(null);

  const resizeSessionRef = useRef<ResizeSession | null>(null);
  const liveSizeRef = useRef<PanelSize | null>(null);
  const liveResizePosRef = useRef<PanelPosition | null>(null);

  const [liveDragPos, setLiveDragPos] = useState<PanelPosition | null>(null);
  const [liveResizePos, setLiveResizePos] = useState<PanelPosition | null>(null);
  const [liveSize, setLiveSize] = useState<PanelSize | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [isResizing, setIsResizing] = useState(false);
  const [activeResizeEdge, setActiveResizeEdge] = useState<ResizeEdge | null>(null);

  const [viewport, setViewport] = useState(getViewportSize);
  const [measuredSize, setMeasuredSize] = useState<PanelSize>({
    width: FALLBACK_PANEL_WIDTH,
    height: FALLBACK_PANEL_HEIGHT,
  });
  const [isFrontPanel, setIsFrontPanel] = useState<boolean>(
    () => activeFloatingPanelId === panelId,
  );

  const panelRef = useCallback((node: HTMLElement | null) => {
    panelElRef.current = node;
    setPanelNode(node);
  }, []);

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

  const resetLayout = useCallback(() => {
    dragSessionRef.current = null;
    liveDragPosRef.current = null;
    resizeSessionRef.current = null;
    liveSizeRef.current = null;
    liveResizePosRef.current = null;

    setLiveDragPos(null);
    setLiveResizePos(null);
    setLiveSize(null);
    setIsDragging(false);
    setIsResizing(false);
    setActiveResizeEdge(null);

    setPanelPosition(panelId, null);
    setPanelSize(panelId, null);
  }, [panelId, setPanelPosition, setPanelSize]);

  // Track viewport resizes so floating & resized panels never overflow off-screen.
  useEffect(() => {
    const onResize = () => {
      setViewport(getViewportSize());
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  // Measure actual rendered panel size whenever the panel mounts or resizes.
  useEffect(() => {
    if (!panelNode) return;

    const measure = () => {
      const rect = panelNode.getBoundingClientRect();
      if (rect.width <= 0 && rect.height <= 0) return;
      setMeasuredSize((prev) => {
        const nextW = Math.round(rect.width);
        const nextH = Math.round(rect.height);
        if (Math.abs(prev.width - nextW) <= 1 && Math.abs(prev.height - nextH) <= 1) {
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
  const onDragPointerDown = useCallback(
    (e: ReactPointerEvent<HTMLElement>) => {
      if (e.button !== 0) return;
      if (isInteractiveTarget(e.target)) return;

      const panelEl = panelElRef.current;
      if (!panelEl) return;

      e.stopPropagation();
      e.preventDefault();

      const rect = panelEl.getBoundingClientRect();
      dragSessionRef.current = {
        pointerId: e.pointerId,
        startClientX: e.clientX,
        startClientY: e.clientY,
        startLeft: rect.left,
        startTop: rect.top,
        width: rect.width || FALLBACK_PANEL_WIDTH,
        height: rect.height || FALLBACK_PANEL_HEIGHT,
        moved: false,
      };
      liveDragPosRef.current = null;

      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // Ignore if pointer capture is unsupported in synthetic events.
      }
      bringToFront();
    },
    [bringToFront],
  );

  const onDragPointerMove = useCallback((e: ReactPointerEvent<HTMLElement>) => {
    const session = dragSessionRef.current;
    if (!session || session.pointerId !== e.pointerId) return;

    e.stopPropagation();

    const dx = e.clientX - session.startClientX;
    const dy = e.clientY - session.startClientY;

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
      0,
    );

    liveDragPosRef.current = clamped;
    setLiveDragPos(clamped);
  }, []);

  const finishDrag = useCallback(
    (e: ReactPointerEvent<HTMLElement>) => {
      const session = dragSessionRef.current;
      if (!session || session.pointerId !== e.pointerId) return;

      e.stopPropagation();

      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        try {
          e.currentTarget.releasePointerCapture(e.pointerId);
        } catch {
          // Ignore release failure.
        }
      }

      const finalPos = session.moved ? liveDragPosRef.current : null;
      dragSessionRef.current = null;
      liveDragPosRef.current = null;
      setIsDragging(false);
      setLiveDragPos(null);

      if (finalPos) {
        setPanelPosition(panelId, finalPos);
      }
    },
    [panelId, setPanelPosition],
  );

  const onDragDoubleClick = useCallback(
    (e: ReactMouseEvent<HTMLElement>) => {
      if (isInteractiveTarget(e.target)) return;
      e.stopPropagation();
      resetLayout();
    },
    [resetLayout],
  );

  // --- Resize handlers ---
  const onResizePointerMove = useCallback((e: ReactPointerEvent<HTMLElement>) => {
    const session = resizeSessionRef.current;
    if (!session || session.pointerId !== e.pointerId) return;

    e.stopPropagation();

    const dx = e.clientX - session.startClientX;
    const dy = e.clientY - session.startClientY;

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
      let nextW = clamp(session.startWidth, limits.minW, limits.maxW);
      if (hasE) {
        nextW = clamp(session.startWidth + dx, limits.minW, limits.maxW);
      } else if (hasW) {
        nextW = clamp(session.startWidth - dx, limits.minW, limits.maxW);
      }

      let nextH = clamp(session.startHeight, limits.minH, limits.maxH);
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

    let nextW = clamp(session.startWidth, limits.minW, limits.maxW);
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

    let nextH = clamp(session.startHeight, limits.minH, limits.maxH);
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
    const nextPos: PanelPosition = {
      x: Math.round(nextLeft),
      y: Math.round(nextTop),
    };

    liveSizeRef.current = nextSize;
    liveResizePosRef.current = nextPos;
    setLiveSize(nextSize);
    setLiveResizePos(nextPos);
  }, []);

  const finishResize = useCallback(
    (e: ReactPointerEvent<HTMLElement>) => {
      const session = resizeSessionRef.current;
      if (!session || session.pointerId !== e.pointerId) return;

      e.stopPropagation();

      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        try {
          e.currentTarget.releasePointerCapture(e.pointerId);
        } catch {
          // Ignore release failure.
        }
      }

      const finalSize = session.moved ? liveSizeRef.current : null;
      const finalPos = session.moved && session.wasFloating ? liveResizePosRef.current : null;

      resizeSessionRef.current = null;
      liveSizeRef.current = null;
      liveResizePosRef.current = null;
      setIsResizing(false);
      setActiveResizeEdge(null);
      setLiveSize(null);
      setLiveResizePos(null);

      if (finalSize) {
        setPanelSize(panelId, finalSize);
      }
      if (finalPos) {
        setPanelPosition(panelId, finalPos);
      }
    },
    [panelId, setPanelPosition, setPanelSize],
  );

  const onResizeDoubleClick = useCallback(
    (e: ReactMouseEvent<HTMLElement>) => {
      e.stopPropagation();
      e.preventDefault();
      resetLayout();
    },
    [resetLayout],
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

        const rect = panelEl.getBoundingClientRect();
        const currentlyFloating = useSettingsStore.getState().panelPositions[panelId] !== null;
        const parentHeight =
          !currentlyFloating && panelEl.parentElement
            ? Math.floor(panelEl.parentElement.clientHeight)
            : 0;

        resizeSessionRef.current = {
          edge,
          pointerId: e.pointerId,
          startClientX: e.clientX,
          startClientY: e.clientY,
          startLeft: rect.left,
          startTop: rect.top,
          startWidth: Math.round(rect.width) || FALLBACK_PANEL_WIDTH,
          startHeight: Math.round(rect.height) || FALLBACK_PANEL_HEIGHT,
          wasFloating: currentlyFloating,
          dockedMaxHeight: parentHeight > 0 ? parentHeight : undefined,
          moved: false,
        };
        liveSizeRef.current = null;
        liveResizePosRef.current = null;

        try {
          e.currentTarget.setPointerCapture(e.pointerId);
        } catch {
          // Ignore if pointer capture is unsupported in synthetic events.
        }
        bringToFront();
      },
      onPointerMove: onResizePointerMove,
      onPointerUp: finishResize,
      onPointerCancel: finishResize,
      onDoubleClick: onResizeDoubleClick,
      onClick: onResizeClick,
      'data-no-drag': true,
      title: '드래그하여 크기 조절 · 더블클릭으로 위치·크기 초기화',
      'aria-label': RESIZE_EDGE_LABEL[edge],
    }),
    [panelId, bringToFront, onResizePointerMove, finishResize, onResizeDoubleClick, onResizeClick],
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

    const effectiveW = clampedSize ? clampedSize.width : measuredSize.width;
    const effectiveH = isCollapsed
      ? measuredSize.height
      : clampedSize
        ? clampedSize.height
        : measuredSize.height;

    const effectiveMinExpanded =
      isDragging || isResizing || isCollapsed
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
    measuredSize.width,
    measuredSize.height,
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
      title: '드래그하여 이동 · 더블클릭으로 위치·크기 초기화',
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
    resetPosition: resetLayout,
    resetLayout,
    bringToFront,
  };
}
