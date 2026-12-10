import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import * as THREE from 'three';
import {
  ArrowDownWideNarrow,
  ChevronDown,
  ChevronUp,
  ChevronsDownUp,
  ChevronsUpDown,
  Crosshair,
  GitFork,
  LocateFixed,
  Maximize2,
  Minus,
  Orbit,
  Plus,
  Search,
  ShieldAlert,
  X,
} from 'lucide-react';
import type { ProtocolKind } from '../types/network';
import { clearHoverTarget, setHoverTarget } from '../scene/hoverTargetState';
import { computeSatellitePosition, PROTOCOL_HEX } from '../scene/prismPalette';
import { satKey, sceneBuffer, starKey, type SelectedNodeRef } from '../store/ringBuffer';
import type {
  FullTopologyGraph,
  TopologyGraph,
  TopologyNodeKind,
  TopologyRelation,
} from '../store/topologyIndex';
import { formatBytesPerSec, PROTOCOL_META, PROTOCOL_ORDER } from './hudUtils';
import {
  computeDefaultCollapsedFullClusters,
  computeFullTopologyDiagramLayout,
  computeTopologyDiagramLayout,
  estimateSvgTextWidth,
  RELATION_COLORS,
  type DiagramEdge,
  type DiagramLayoutMode,
  type DiagramNode,
  type TopologyDiagramLayoutResult,
} from './topologyDiagramLayout';

export interface TopologyDiagramProps {
  graph?: TopologyGraph | null;
  fullGraph?: FullTopologyGraph | null;
  scope?: 'ego' | 'full';
  selectedNode?: SelectedNodeRef | null;
  variant: 'compact' | 'expanded';
  onSelectNode: (node: SelectedNodeRef) => void;
  onDrillDownNode?: (node: SelectedNodeRef) => void;
  onSelectSubnet?: (subnetQuery: string) => void;
  onOpenExpanded?: () => void;
  focusMode?: boolean;
  onToggleFocusMode?: () => void;
}

interface ViewportTransform {
  tx: number;
  ty: number;
  scale: number;
}

interface PanSession {
  pointerId: number;
  startClientX: number;
  startClientY: number;
  startTx: number;
  startTy: number;
  moved: boolean;
}

interface FilterableItemFields {
  label: string;
  sublabel: string;
  ip?: string | null;
  hostname?: string | null;
  pid?: number | null;
  subnetQuery?: string | null;
  protocol: ProtocolKind | null;
  health: string | null;
}

const MIN_SCALE = 0.35;
const MAX_SCALE = 2.5;
const PAN_DRAG_THRESHOLD_PX = 5;
const ZOOM_STEP_FACTOR = 1.2;

// Pre-allocated scratch vector for Zero-GC 2D -> 3D satellite hover sync (Rule 1).
const _hoverSatPos = new THREE.Vector3();

const EMPTY_LAYOUT: TopologyDiagramLayoutResult = {
  nodes: [],
  edges: [],
  hulls: [],
  clusters: [],
  bounds: {
    minX: -200,
    minY: -150,
    maxX: 200,
    maxY: 150,
    width: 400,
    height: 300,
  },
};

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function truncateSvgText(text: string, maxWidthPx: number, fontSize: number): string {
  if (!text) return '';
  if (estimateSvgTextWidth(text, fontSize) <= maxWidthPx) return text;
  const ellipsisW = estimateSvgTextWidth('…', fontSize);
  const limit = Math.max(0, maxWidthPx - ellipsisW);
  let acc = 0;
  let end = 0;
  for (let i = 0; i < text.length; i += 1) {
    const chW = estimateSvgTextWidth(text[i], fontSize);
    if (acc + chW > limit) break;
    acc += chW;
    end = i + 1;
  }
  return end <= 0 ? '…' : `${text.slice(0, end)}…`;
}

function getKindBadge(kind: TopologyNodeKind | 'cluster'): string {
  switch (kind) {
    case 'core':
      return 'CORE';
    case 'process':
      return 'PROC';
    case 'remote':
      return 'STAR';
    case 'gateway':
      return 'GW';
    case 'subnet':
      return 'SUBNET';
    case 'cluster':
      return 'GROUP';
  }
}

function getRelationBadgeMeta(relation: 'current' | TopologyRelation): {
  label: string;
  color: string;
  pillClass: string;
} {
  switch (relation) {
    case 'current':
      return {
        label: '현재 노드',
        color: '#00F0FF',
        pillClass: 'border-cyan-400/55 bg-cyan-500/20 text-cyan-100',
      };
    case 'parent':
      return {
        label: '부모',
        color: RELATION_COLORS.parent,
        pillClass: 'border-indigo-400/50 bg-indigo-500/20 text-indigo-200',
      };
    case 'sibling':
      return {
        label: '형제',
        color: RELATION_COLORS.sibling,
        pillClass: 'border-amber-400/50 bg-amber-500/20 text-amber-200',
      };
    case 'child':
      return {
        label: '자식',
        color: RELATION_COLORS.child,
        pillClass: 'border-emerald-400/50 bg-emerald-500/20 text-emerald-200',
      };
  }
}

function getHealthInfo(health: string | null): {
  label: string;
  color: string;
  pillClass: string;
} {
  switch (health) {
    case 'blocked':
      return {
        label: '차단됨',
        color: '#fbbf24',
        pillClass: 'border-amber-400/60 bg-amber-500/20 text-amber-200',
      };
    case 'connected':
    case 'active':
    case 'simulated':
      return {
        label: '활성',
        color: '#34d399',
        pillClass: 'border-emerald-400/45 bg-emerald-500/15 text-emerald-200',
      };
    case 'connecting':
      return {
        label: '연결 중',
        color: '#fbbf24',
        pillClass: 'border-amber-400/45 bg-amber-500/15 text-amber-200',
      };
    case 'error':
    case 'auth-failed':
      return {
        label: '오류',
        color: '#fb7185',
        pillClass: 'border-rose-400/50 bg-rose-500/15 text-rose-200',
      };
    case 'gateway':
      return {
        label: '게이트웨이',
        color: '#818cf8',
        pillClass: 'border-indigo-400/45 bg-indigo-500/15 text-indigo-200',
      };
    case 'disconnected':
    case 'idle':
    default:
      return {
        label: '대기',
        color: '#94a3b8',
        pillClass: 'border-slate-600/70 bg-slate-800/80 text-slate-300',
      };
  }
}

function getInteractionHint(
  node: DiagramNode,
  hasSubnetHandler: boolean,
  isFullScope: boolean,
): string | null {
  if (node.isCluster) {
    return '클릭하여 클러스터 펼치기';
  }
  if (node.targetNodeRef) {
    return isFullScope
      ? '클릭: 선택·경로 강조·3D 워프 · 더블클릭: 1-홉 상세'
      : '클릭하여 선택 및 3D 카메라 워프';
  }
  if (node.subnetQuery && hasSubnetHandler) {
    return '클릭하여 서브넷 필터 적용';
  }
  return null;
}

function matchesSearchText(
  normalizedQuery: string,
  fields: ReadonlyArray<string | number | null | undefined>,
): boolean {
  if (!normalizedQuery) return true;
  for (let i = 0; i < fields.length; i += 1) {
    const val = fields[i];
    if (val === null || val === undefined) continue;
    if (String(val).toLowerCase().includes(normalizedQuery)) {
      return true;
    }
  }
  return false;
}

function itemMatchesFilter(
  item: FilterableItemFields,
  normalizedQuery: string,
  protocolFilter: ProtocolKind | null,
  blockedOnly: boolean,
): boolean {
  if (protocolFilter && item.protocol !== protocolFilter) {
    return false;
  }
  if (blockedOnly && item.health !== 'blocked') {
    return false;
  }
  if (normalizedQuery) {
    return matchesSearchText(normalizedQuery, [
      item.label,
      item.sublabel,
      item.ip,
      item.hostname,
      item.pid,
      item.subnetQuery,
    ]);
  }
  return true;
}

function diagramNodeMatchesFilter(
  node: DiagramNode,
  normalizedQuery: string,
  protocolFilter: ProtocolKind | null,
  blockedOnly: boolean,
): boolean {
  if (protocolFilter) {
    const protoMatch =
      node.protocol === protocolFilter ||
      Boolean(node.clusterMemberProtocols?.includes(protocolFilter));
    if (!protoMatch) return false;
  }
  if (blockedOnly) {
    const blockedMatch = node.health === 'blocked' || Boolean(node.clusterHasBlocked);
    if (!blockedMatch) return false;
  }
  if (normalizedQuery) {
    return matchesSearchText(normalizedQuery, [
      node.label,
      node.sublabel,
      node.ip,
      node.hostname,
      node.pid,
      node.subnetQuery,
      node.clusterMemberSearchText,
    ]);
  }
  return true;
}

/**
 * Collects upstream + downstream end-to-end paths from `seedKeys` across directed `edges`.
 */
function traceDirectedPaths(
  seedKeys: ReadonlySet<string>,
  edges: readonly DiagramEdge[],
): { nodeKeys: Set<string>; edgeKeys: Set<string> } {
  const nodeKeys = new Set<string>(seedKeys);
  const edgeKeys = new Set<string>();
  if (seedKeys.size === 0) {
    return { nodeKeys, edgeKeys };
  }

  const incoming = new Map<string, DiagramEdge[]>();
  const outgoing = new Map<string, DiagramEdge[]>();
  for (let i = 0; i < edges.length; i += 1) {
    const edge = edges[i];
    let inList = incoming.get(edge.toKey);
    if (!inList) {
      inList = [];
      incoming.set(edge.toKey, inList);
    }
    inList.push(edge);

    let outList = outgoing.get(edge.fromKey);
    if (!outList) {
      outList = [];
      outgoing.set(edge.fromKey, outList);
    }
    outList.push(edge);
  }

  // Upstream BFS
  const upVisited = new Set<string>(seedKeys);
  const upQueue = Array.from(seedKeys);
  for (let head = 0; head < upQueue.length; head += 1) {
    const cur = upQueue[head];
    const inEdges = incoming.get(cur);
    if (!inEdges) continue;
    for (let i = 0; i < inEdges.length; i += 1) {
      const edge = inEdges[i];
      edgeKeys.add(edge.key);
      nodeKeys.add(edge.fromKey);
      if (!upVisited.has(edge.fromKey)) {
        upVisited.add(edge.fromKey);
        upQueue.push(edge.fromKey);
      }
    }
  }

  // Downstream BFS
  const downVisited = new Set<string>(seedKeys);
  const downQueue = Array.from(seedKeys);
  for (let head = 0; head < downQueue.length; head += 1) {
    const cur = downQueue[head];
    const outEdges = outgoing.get(cur);
    if (!outEdges) continue;
    for (let i = 0; i < outEdges.length; i += 1) {
      const edge = outEdges[i];
      edgeKeys.add(edge.key);
      nodeKeys.add(edge.toKey);
      if (!downVisited.has(edge.toKey)) {
        downVisited.add(edge.toKey);
        downQueue.push(edge.toKey);
      }
    }
  }

  return { nodeKeys, edgeKeys };
}

export function TopologyDiagram({
  graph = null,
  fullGraph = null,
  scope = 'ego',
  selectedNode = null,
  variant,
  onSelectNode,
  onDrillDownNode,
  onSelectSubnet,
  onOpenExpanded,
  focusMode = false,
  onToggleFocusMode,
}: TopologyDiagramProps): JSX.Element {
  const uid = useId().replace(/:/g, '');
  const isCompact = variant === 'compact';
  const isFullScope = scope === 'full';

  const currentNodeKey = graph?.current
    ? `${graph.current.kind}:${graph.current.hostId}:${graph.current.id}`
    : null;
  const targetSignature = isFullScope
    ? fullGraph
      ? `full:${fullGraph.hostId}`
      : null
    : currentNodeKey
      ? `ego:${currentNodeKey}`
      : null;

  const [layoutMode, setLayoutMode] = useState<DiagramLayoutMode>('hierarchical');
  const [clusterState, setClusterState] = useState<{
    signature: string | null;
    ids: Set<string>;
  }>(() => ({
    signature: targetSignature,
    ids: isFullScope && fullGraph ? computeDefaultCollapsedFullClusters(fullGraph) : new Set(),
  }));
  const [reorderNonce, setReorderNonce] = useState(0);
  const [hoveredNodeKey, setHoveredNodeKey] = useState<string | null>(null);
  const [hoveredEdgeKey, setHoveredEdgeKey] = useState<string | null>(null);
  const [isPanning, setIsPanning] = useState(false);

  // Expanded search & filter bar state
  const [searchQuery, setSearchQuery] = useState('');
  const [protocolFilter, setProtocolFilter] = useState<ProtocolKind | null>(null);
  const [blockedOnly, setBlockedOnly] = useState(false);
  const [activeMatchIndex, setActiveMatchIndex] = useState(0);

  const canvasContainerRef = useRef<HTMLDivElement | null>(null);
  const [containerSize, setContainerSize] = useState<{ width: number; height: number }>({
    width: 0,
    height: 0,
  });

  const [transform, setTransform] = useState<ViewportTransform>({
    tx: 0,
    ty: 0,
    scale: 1,
  });

  const panSessionRef = useRef<PanSession | null>(null);
  const suppressNextClickRef = useRef(false);
  const fittedSignatureRef = useRef<string | null>(null);
  const stickyOrderRef = useRef<Map<string, number>>(new Map());
  const prevTargetSignatureRef = useRef<string | null>(targetSignature);
  const active3dHoverIdRef = useRef<string | null>(null);

  const fullGraphRef = useRef(fullGraph);
  fullGraphRef.current = fullGraph;

  // Clear sticky ordering synchronously before layout computation when targetSignature changes.
  if (prevTargetSignatureRef.current !== targetSignature) {
    prevTargetSignatureRef.current = targetSignature;
    stickyOrderRef.current.clear();
  }

  const normalizedSearchQuery = searchQuery.trim().toLowerCase();
  const hasSearchFilter =
    !isCompact &&
    (normalizedSearchQuery.length > 0 || protocolFilter !== null || blockedOnly);

  // Identify any collapsed clusters containing matching items so they auto-expand during search/filter.
  const matchingClusterIds = useMemo(() => {
    const ids = new Set<string>();
    if (!hasSearchFilter) return ids;

    if (isFullScope && fullGraph) {
      for (let i = 0; i < fullGraph.nodes.length; i += 1) {
        const node = fullGraph.nodes[i];
        if (node.tier !== 3) continue;
        const groupKey = node.clusterGroup?.trim();
        if (!groupKey) continue;
        if (itemMatchesFilter(node, normalizedSearchQuery, protocolFilter, blockedOnly)) {
          ids.add(`full:remote:${groupKey}`);
        }
      }
      return ids;
    }

    if (graph) {
      const scanRelation = (items: TopologyGraph['parents'], rel: TopologyRelation) => {
        for (let i = 0; i < items.length; i += 1) {
          const item = items[i];
          const groupKey = item.clusterGroup?.trim();
          if (!groupKey) continue;
          if (itemMatchesFilter(item, normalizedSearchQuery, protocolFilter, blockedOnly)) {
            ids.add(`${rel}:${groupKey}`);
          }
        }
      };
      scanRelation(graph.parents, 'parent');
      scanRelation(graph.siblings, 'sibling');
      scanRelation(graph.children, 'child');
    }

    return ids;
  }, [
    hasSearchFilter,
    isFullScope,
    fullGraph,
    graph,
    normalizedSearchQuery,
    protocolFilter,
    blockedOnly,
  ]);

  const effectiveCollapsedClusterIds = useMemo(() => {
    const base = clusterState.ids;
    if (!hasSearchFilter || matchingClusterIds.size === 0) {
      return base;
    }
    let changed = false;
    const next = new Set<string>();
    for (const id of base) {
      if (matchingClusterIds.has(id)) {
        changed = true;
      } else {
        next.add(id);
      }
    }
    return changed ? next : base;
  }, [clusterState.ids, hasSearchFilter, matchingClusterIds]);

  const layout = useMemo(() => {
    void reorderNonce;
    if (isFullScope) {
      if (!fullGraph) return EMPTY_LAYOUT;
      return computeFullTopologyDiagramLayout({
        graph: fullGraph,
        layoutMode,
        collapsedClusterIds: effectiveCollapsedClusterIds,
        clusteringEnabled: true,
        compact: isCompact,
        stickyOrderMap: stickyOrderRef.current,
      });
    }
    if (!graph) return EMPTY_LAYOUT;
    return computeTopologyDiagramLayout({
      graph,
      layoutMode,
      collapsedClusterIds: effectiveCollapsedClusterIds,
      clusteringEnabled: true,
      compact: isCompact,
      stickyOrderMap: stickyOrderRef.current,
    });
  }, [
    isFullScope,
    fullGraph,
    graph,
    layoutMode,
    effectiveCollapsedClusterIds,
    isCompact,
    reorderNonce,
  ]);

  const layoutBoundsRef = useRef(layout.bounds);
  layoutBoundsRef.current = layout.bounds;

  const containerSizeRef = useRef(containerSize);
  containerSizeRef.current = containerSize;

  const fitBoundsToView = useCallback(
    (
      bounds: { minX: number; minY: number; maxX: number; maxY: number; width: number; height: number },
      size: { width: number; height: number },
    ) => {
      if (size.width <= 0 || size.height <= 0) return;
      const pad = isCompact ? 14 : 28;
      const availW = Math.max(80, size.width - pad * 2);
      const availH = Math.max(80, size.height - pad * 2);
      const bw = Math.max(1, bounds.width);
      const bh = Math.max(1, bounds.height);
      const maxFitScale = isCompact ? 1.15 : 1.35;
      const scale = clamp(Math.min(availW / bw, availH / bh), MIN_SCALE, maxFitScale);
      const centerX = (bounds.minX + bounds.maxX) / 2;
      const centerY = (bounds.minY + bounds.maxY) / 2;
      setTransform({
        scale,
        tx: size.width / 2 - centerX * scale,
        ty: size.height / 2 - centerY * scale,
      });
    },
    [isCompact],
  );

  const handleFitToView = useCallback(() => {
    fitBoundsToView(layoutBoundsRef.current, containerSizeRef.current);
  }, [fitBoundsToView]);

  const focusViewportOnNode = useCallback((node: DiagramNode) => {
    const size = containerSizeRef.current;
    if (size.width <= 0 || size.height <= 0) return;
    setTransform((prev) => {
      const nextScale = clamp(Math.max(prev.scale, 0.9), MIN_SCALE, 1.45);
      return {
        scale: nextScale,
        tx: size.width / 2 - node.x * nextScale,
        ty: size.height / 2 - node.y * nextScale,
      };
    });
  }, []);

  const handleResortByTraffic = useCallback(() => {
    stickyOrderRef.current.clear();
    setReorderNonce((n) => n + 1);
  }, []);

  // Measure SVG container size without causing ResizeObserver feedback loops.
  useLayoutEffect(() => {
    const el = canvasContainerRef.current;
    if (!el) return;

    const updateSize = () => {
      const rect = el.getBoundingClientRect();
      const nextW = Math.round(rect.width);
      const nextH = Math.round(rect.height);
      if (nextW <= 0 || nextH <= 0) return;
      setContainerSize((prev) => {
        if (Math.abs(prev.width - nextW) <= 1 && Math.abs(prev.height - nextH) <= 1) {
          return prev;
        }
        return { width: nextW, height: nextH };
      });
    };

    updateSize();

    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(updateSize);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // Initialize adaptive collapsed clusters and clear transient hover state on targetSignature change.
  useEffect(() => {
    const fg = fullGraphRef.current;
    const nextIds =
      isFullScope && fg ? computeDefaultCollapsedFullClusters(fg) : new Set<string>();
    setClusterState({
      signature: targetSignature,
      ids: nextIds,
    });
    setHoveredNodeKey(null);
    setHoveredEdgeKey(null);
  }, [targetSignature, isFullScope]);

  // Reset active match index whenever filter criteria change.
  useEffect(() => {
    setActiveMatchIndex(0);
  }, [normalizedSearchQuery, protocolFilter, blockedOnly]);

  // Auto-fit viewport ONLY when targetSignature, layoutMode, reorderNonce, or container size changes.
  useEffect(() => {
    if (
      !targetSignature ||
      clusterState.signature !== targetSignature ||
      containerSize.width <= 0 ||
      containerSize.height <= 0
    ) {
      return;
    }
    const signature = `${targetSignature}|${layoutMode}|${reorderNonce}`;
    if (fittedSignatureRef.current === signature) {
      return;
    }
    fittedSignatureRef.current = signature;
    fitBoundsToView(layoutBoundsRef.current, containerSize);
  }, [
    targetSignature,
    clusterState.signature,
    layoutMode,
    reorderNonce,
    containerSize,
    fitBoundsToView,
  ]);

  // Attach non-passive wheel listener so zoom centers around cursor and NEVER leaks to Three.js canvas.
  useEffect(() => {
    const el = canvasContainerRef.current;
    if (!el) return;

    const handleWheel = (e: WheelEvent) => {
      e.preventDefault();
      e.stopPropagation();

      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;

      const mx = e.clientX - rect.left;
      const my = e.clientY - rect.top;
      const normalizedDelta =
        e.deltaMode === 1 ? e.deltaY * 16 : e.deltaMode === 2 ? e.deltaY * 120 : e.deltaY;
      const zoomFactor = Math.exp(-normalizedDelta * 0.0015);

      setTransform((prev) => {
        const nextScale = clamp(prev.scale * zoomFactor, MIN_SCALE, MAX_SCALE);
        if (Math.abs(nextScale - prev.scale) < 1e-4) return prev;
        const worldX = (mx - prev.tx) / prev.scale;
        const worldY = (my - prev.ty) / prev.scale;
        return {
          scale: nextScale,
          tx: mx - worldX * nextScale,
          ty: my - worldY * nextScale,
        };
      });
    };

    el.addEventListener('wheel', handleWheel, { passive: false });
    return () => el.removeEventListener('wheel', handleWheel);
  }, []);

  const clearActive3dHover = useCallback(() => {
    const prevId = active3dHoverIdRef.current;
    if (prevId !== null) {
      clearHoverTarget(prevId);
      active3dHoverIdRef.current = null;
    }
  }, []);

  const zoomAtCenter = useCallback((factor: number) => {
    const size = containerSizeRef.current;
    const cx = size.width > 0 ? size.width / 2 : 150;
    const cy = size.height > 0 ? size.height / 2 : 150;

    setTransform((prev) => {
      const nextScale = clamp(prev.scale * factor, MIN_SCALE, MAX_SCALE);
      if (Math.abs(nextScale - prev.scale) < 1e-4) return prev;
      const worldX = (cx - prev.tx) / prev.scale;
      const worldY = (cy - prev.ty) / prev.scale;
      return {
        scale: nextScale,
        tx: cx - worldX * nextScale,
        ty: cy - worldY * nextScale,
      };
    });
  }, []);

  const toggleCluster = useCallback((clusterId: string) => {
    setClusterState((prev) => {
      const next = new Set(prev.ids);
      if (next.has(clusterId)) {
        next.delete(clusterId);
      } else {
        next.add(clusterId);
      }
      return { signature: prev.signature, ids: next };
    });
  }, []);

  const collapseAllClusters = useCallback(() => {
    setClusterState((prev) => ({
      signature: prev.signature,
      ids: new Set(layout.clusters.map((c) => c.clusterId)),
    }));
  }, [layout.clusters]);

  const expandAllClusters = useCallback(() => {
    setClusterState((prev) => ({
      signature: prev.signature,
      ids: new Set(),
    }));
  }, []);

  // Pointer drag panning on SVG canvas, distinguishing click (< 5px) vs drag (>= 5px).
  const handleSvgPointerDown = useCallback(
    (e: ReactPointerEvent<SVGSVGElement>) => {
      if (e.button !== 0) return;
      e.stopPropagation();

      suppressNextClickRef.current = false;
      panSessionRef.current = {
        pointerId: e.pointerId,
        startClientX: e.clientX,
        startClientY: e.clientY,
        startTx: transform.tx,
        startTy: transform.ty,
        moved: false,
      };
    },
    [transform.tx, transform.ty],
  );

  const handleSvgPointerMove = useCallback(
    (e: ReactPointerEvent<SVGSVGElement>) => {
      const session = panSessionRef.current;
      if (!session || session.pointerId !== e.pointerId) return;
      e.stopPropagation();

      const dx = e.clientX - session.startClientX;
      const dy = e.clientY - session.startClientY;

      if (!session.moved) {
        if (Math.hypot(dx, dy) < PAN_DRAG_THRESHOLD_PX) return;
        session.moved = true;
        setIsPanning(true);
        setHoveredNodeKey(null);
        setHoveredEdgeKey(null);
        clearActive3dHover();
        try {
          e.currentTarget.setPointerCapture(e.pointerId);
        } catch {
          // Ignore capture failure in synthetic pointer environments.
        }
      }

      setTransform((prev) => ({
        ...prev,
        tx: session.startTx + dx,
        ty: session.startTy + dy,
      }));
    },
    [clearActive3dHover],
  );

  const endPanSession = useCallback((e: ReactPointerEvent<SVGSVGElement>) => {
    const session = panSessionRef.current;
    if (!session || session.pointerId !== e.pointerId) return;
    e.stopPropagation();

    if (session.moved) {
      suppressNextClickRef.current = true;
      window.setTimeout(() => {
        suppressNextClickRef.current = false;
      }, 0);
    }

    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // Ignore release failure.
    }

    panSessionRef.current = null;
    setIsPanning(false);
  }, []);

  const handleNodeClick = useCallback(
    (node: DiagramNode) => {
      if (suppressNextClickRef.current) {
        suppressNextClickRef.current = false;
        return;
      }
      if (node.isCluster && node.clusterId) {
        toggleCluster(node.clusterId);
        return;
      }
      if (node.targetNodeRef) {
        onSelectNode(node.targetNodeRef);
        return;
      }
      if (node.subnetQuery && onSelectSubnet) {
        onSelectSubnet(node.subnetQuery);
      }
    },
    [onSelectNode, onSelectSubnet, toggleCluster],
  );

  const handleNodeDoubleClick = useCallback(
    (node: DiagramNode) => {
      if (isFullScope && onDrillDownNode && node.targetNodeRef) {
        onDrillDownNode(node.targetNodeRef);
      }
    },
    [isFullScope, onDrillDownNode],
  );

  // Compute End-to-End path highlight for the active selection in Full Multi-hop scope.
  const { selectedPathNodeKeys, selectedPathEdgeKeys, hasSelectedPath } = useMemo(() => {
    if (!isFullScope || !fullGraph) {
      return {
        selectedPathNodeKeys: new Set<string>(),
        selectedPathEdgeKeys: new Set<string>(),
        hasSelectedPath: false,
      };
    }

    const startNode =
      (fullGraph.selectedNodeKey
        ? layout.nodes.find((n) => n.key === fullGraph.selectedNodeKey)
        : undefined) ??
      layout.nodes.find((n) => n.isSelected) ??
      (selectedNode
        ? layout.nodes.find(
            (n) =>
              n.isCluster &&
              n.clusterMemberRefs?.some(
                (ref) =>
                  ref.kind === selectedNode.kind &&
                  ref.id === selectedNode.id &&
                  (ref.hostId ?? fullGraph.hostId) === (selectedNode.hostId ?? fullGraph.hostId),
              ),
          )
        : undefined);

    if (!startNode) {
      return {
        selectedPathNodeKeys: new Set<string>(),
        selectedPathEdgeKeys: new Set<string>(),
        hasSelectedPath: false,
      };
    }

    const { nodeKeys, edgeKeys } = traceDirectedPaths(new Set([startNode.key]), layout.edges);
    return {
      selectedPathNodeKeys: nodeKeys,
      selectedPathEdgeKeys: edgeKeys,
      hasSelectedPath: nodeKeys.size > 0,
    };
  }, [isFullScope, fullGraph, layout.nodes, layout.edges, selectedNode]);

  // Compute matched nodes & connected path highlights for expanded real-time search/filter.
  const {
    matchedNodes,
    matchedNodeKeys,
    searchPathNodeKeys,
    searchPathEdgeKeys,
  } = useMemo(() => {
    if (!hasSearchFilter) {
      return {
        matchedNodes: [] as DiagramNode[],
        matchedNodeKeys: new Set<string>(),
        searchPathNodeKeys: new Set<string>(),
        searchPathEdgeKeys: new Set<string>(),
      };
    }

    const matched: DiagramNode[] = [];
    const matchedKeys = new Set<string>();
    for (let i = 0; i < layout.nodes.length; i += 1) {
      const node = layout.nodes[i];
      if (diagramNodeMatchesFilter(node, normalizedSearchQuery, protocolFilter, blockedOnly)) {
        matched.push(node);
        matchedKeys.add(node.key);
      }
    }

    if (matchedKeys.size === 0) {
      return {
        matchedNodes: matched,
        matchedNodeKeys: matchedKeys,
        searchPathNodeKeys: new Set<string>(),
        searchPathEdgeKeys: new Set<string>(),
      };
    }

    if (isFullScope) {
      const traced = traceDirectedPaths(matchedKeys, layout.edges);
      return {
        matchedNodes: matched,
        matchedNodeKeys: matchedKeys,
        searchPathNodeKeys: traced.nodeKeys,
        searchPathEdgeKeys: traced.edgeKeys,
      };
    }

    const pathNodes = new Set<string>(matchedKeys);
    const pathEdges = new Set<string>();
    for (let i = 0; i < layout.edges.length; i += 1) {
      const edge = layout.edges[i];
      if (matchedKeys.has(edge.fromKey) || matchedKeys.has(edge.toKey)) {
        pathEdges.add(edge.key);
        pathNodes.add(edge.fromKey);
        pathNodes.add(edge.toKey);
      }
    }

    return {
      matchedNodes: matched,
      matchedNodeKeys: matchedKeys,
      searchPathNodeKeys: pathNodes,
      searchPathEdgeKeys: pathEdges,
    };
  }, [
    hasSearchFilter,
    layout.nodes,
    layout.edges,
    normalizedSearchQuery,
    protocolFilter,
    blockedOnly,
    isFullScope,
  ]);

  const safeActiveMatchIndex =
    matchedNodes.length > 0 ? Math.min(activeMatchIndex, matchedNodes.length - 1) : 0;
  const activeMatchedNodeKey =
    hasSearchFilter && matchedNodes.length > 0 ? matchedNodes[safeActiveMatchIndex].key : null;

  const stepMatch = useCallback(
    (delta: 1 | -1) => {
      if (matchedNodes.length === 0) return;
      const nextIdx =
        (safeActiveMatchIndex + delta + matchedNodes.length) % matchedNodes.length;
      setActiveMatchIndex(nextIdx);
      focusViewportOnNode(matchedNodes[nextIdx]);
    },
    [matchedNodes, safeActiveMatchIndex, focusViewportOnNode],
  );

  const clearSearchFilter = useCallback(() => {
    setSearchQuery('');
    setProtocolFilter(null);
    setBlockedOnly(false);
    setActiveMatchIndex(0);
  }, []);

  // Build O(1) hover connection lookups for highlighting connected edges & dimming unrelated items.
  const { connectedNodeKeys, connectedEdgeKeys, hasHoverFilter } = useMemo(() => {
    const nodeKeys = new Set<string>();
    const edgeKeys = new Set<string>();

    if (hoveredNodeKey) {
      nodeKeys.add(hoveredNodeKey);
      for (let i = 0; i < layout.edges.length; i += 1) {
        const edge = layout.edges[i];
        if (edge.fromKey === hoveredNodeKey || edge.toKey === hoveredNodeKey) {
          edgeKeys.add(edge.key);
          nodeKeys.add(edge.fromKey);
          nodeKeys.add(edge.toKey);
        }
      }
      return { connectedNodeKeys: nodeKeys, connectedEdgeKeys: edgeKeys, hasHoverFilter: true };
    }

    if (hoveredEdgeKey) {
      for (let i = 0; i < layout.edges.length; i += 1) {
        const edge = layout.edges[i];
        if (edge.key === hoveredEdgeKey) {
          edgeKeys.add(edge.key);
          nodeKeys.add(edge.fromKey);
          nodeKeys.add(edge.toKey);
          break;
        }
      }
      return { connectedNodeKeys: nodeKeys, connectedEdgeKeys: edgeKeys, hasHoverFilter: true };
    }

    return { connectedNodeKeys: nodeKeys, connectedEdgeKeys: edgeKeys, hasHoverFilter: false };
  }, [hoveredNodeKey, hoveredEdgeKey, layout.edges]);

  // Top active edge keys for expanded view midpoint labels.
  const topExpandedEdgeKeys = useMemo(() => {
    if (isCompact) return new Set<string>();
    const ranked = [...layout.edges]
      .filter((e) => e.bytesPerSec > 0)
      .sort((a, b) => b.bytesPerSec - a.bytesPerSec)
      .slice(0, 4);
    return new Set(ranked.map((e) => e.key));
  }, [isCompact, layout.edges]);

  const hoveredNode = useMemo(
    () => (hoveredNodeKey ? layout.nodes.find((n) => n.key === hoveredNodeKey) ?? null : null),
    [hoveredNodeKey, layout.nodes],
  );

  // 2D -> 3D Zero-GC Hover Sync: mirror hovered 2D diagram node to 3D cosmic hover reticle.
  useEffect(() => {
    clearActive3dHover();
    if (isPanning || !hoveredNode) return;

    if (hoveredNode.kind === 'core') {
      const hostId = hoveredNode.targetNodeRef?.hostId ?? hoveredNode.targetNodeRef?.id;
      if (!hostId) return;
      const origin = sceneBuffer.galaxyOrigins.get(hostId);
      if (!origin) return;
      const id = `core:${hostId}`;
      setHoverTarget({
        id,
        kind: 'core',
        bufferKey: hostId,
        hostId,
        label: hoveredNode.label,
        sublabel: hoveredNode.sublabel,
        badge: 'CORE STAR',
        accentHex: '#00F0FF',
        x: origin[0],
        y: origin[1],
        z: origin[2],
        visualRadius: 2.65,
      });
      active3dHoverIdRef.current = id;
      return;
    }

    if (hoveredNode.kind === 'process') {
      const hostId = hoveredNode.targetNodeRef?.hostId;
      const pid =
        hoveredNode.pid ??
        (hoveredNode.targetNodeRef ? Number(hoveredNode.targetNodeRef.id) : Number.NaN);
      if (!hostId || !Number.isFinite(pid)) return;
      const key = satKey(hostId, pid);
      const sat = sceneBuffer.satellites.get(key);
      if (!sat) return;
      computeSatellitePosition(sat, sceneBuffer.cosmosTimeSec, _hoverSatPos);
      const id = `process:${key}`;
      setHoverTarget({
        id,
        kind: 'process',
        bufferKey: key,
        hostId,
        label: sat.name,
        sublabel: `#${sat.pid} · ${formatBytesPerSec(sat.bytesInPerSec + sat.bytesOutPerSec)}`,
        badge: 'PROCESS',
        accentHex: '#34d399',
        x: _hoverSatPos.x,
        y: _hoverSatPos.y,
        z: _hoverSatPos.z,
        visualRadius: 1.0,
      });
      active3dHoverIdRef.current = id;
      return;
    }

    if (hoveredNode.kind === 'remote') {
      const hostId = hoveredNode.targetNodeRef?.hostId;
      const ip = hoveredNode.ip ?? hoveredNode.targetNodeRef?.id;
      if (!hostId || !ip) return;
      const key = starKey(hostId, ip);
      const bh = sceneBuffer.blackHoles.get(key);
      if (bh && bh.dissolvingAtSec === null) {
        const id = `blackhole:${key}`;
        setHoverTarget({
          id,
          kind: 'blackhole',
          bufferKey: key,
          hostId,
          label: hoveredNode.label,
          sublabel: hoveredNode.sublabel,
          badge: 'BLACK HOLE',
          accentHex: '#a855f7',
          x: bh.x,
          y: bh.y,
          z: bh.z,
          visualRadius: 3.6,
        });
        active3dHoverIdRef.current = id;
        return;
      }

      const star = sceneBuffer.remoteStars.get(key);
      if (!star) return;
      const id = `remote:${key}`;
      setHoverTarget({
        id,
        kind: 'remote',
        bufferKey: key,
        hostId,
        label: hoveredNode.label,
        sublabel: hoveredNode.sublabel,
        badge: 'REMOTE STAR',
        accentHex: PROTOCOL_HEX[star.primaryProtocol],
        x: star.x,
        y: star.y,
        z: star.z,
        visualRadius: 1.1,
      });
      active3dHoverIdRef.current = id;
    }
  }, [hoveredNode, isPanning, clearActive3dHover]);

  // Ensure any active 3D hover state set by this diagram is cleared on unmount.
  useEffect(() => clearActive3dHover, [clearActive3dHover]);

  const tooltipPosition = useMemo(() => {
    if (!hoveredNode || isPanning || containerSize.width <= 0 || containerSize.height <= 0) {
      return null;
    }
    const tooltipW = isCompact ? 236 : 272;
    const tooltipH = 216;
    const margin = 8;

    const screenLeft = (hoveredNode.x - hoveredNode.width / 2) * transform.scale + transform.tx;
    const screenTop = (hoveredNode.y - hoveredNode.height / 2) * transform.scale + transform.ty;
    const screenW = hoveredNode.width * transform.scale;
    const screenH = hoveredNode.height * transform.scale;
    const screenRight = screenLeft + screenW;

    let left = screenRight + 10;
    if (left + tooltipW + margin > containerSize.width) {
      const leftAlt = screenLeft - tooltipW - 10;
      if (leftAlt >= margin) {
        left = leftAlt;
      } else {
        left = screenLeft + screenW / 2 - tooltipW / 2;
      }
    }
    left = clamp(left, margin, Math.max(margin, containerSize.width - tooltipW - margin));

    let top = screenTop;
    if (top + tooltipH + margin > containerSize.height) {
      const aboveTop = screenTop + screenH - tooltipH;
      top = aboveTop >= margin ? aboveTop : containerSize.height - tooltipH - margin;
    }
    top = clamp(top, margin, Math.max(margin, containerSize.height - tooltipH - margin));

    return { left: Math.round(left), top: Math.round(top), width: tooltipW };
  }, [hoveredNode, isPanning, containerSize, transform, isCompact]);

  const hasClusters = layout.clusters.length > 0;
  const allClustersCollapsed =
    hasClusters && layout.clusters.every((c) => effectiveCollapsedClusterIds.has(c.clusterId));
  const allClustersExpanded =
    hasClusters && layout.clusters.every((c) => !effectiveCollapsedClusterIds.has(c.clusterId));

  const zoomPercent = Math.round(transform.scale * 100);

  // Order edges so highlighted/hovered/path edges render above dimmed ones.
  const orderedEdges = useMemo(() => {
    const activeSet = hasHoverFilter
      ? connectedEdgeKeys
      : hasSearchFilter
        ? searchPathEdgeKeys
        : isFullScope && hasSelectedPath
          ? selectedPathEdgeKeys
          : null;
    if (!activeSet) return layout.edges;

    const bg: DiagramEdge[] = [];
    const fg: DiagramEdge[] = [];
    for (let i = 0; i < layout.edges.length; i += 1) {
      const edge = layout.edges[i];
      if (activeSet.has(edge.key)) {
        fg.push(edge);
      } else {
        bg.push(edge);
      }
    }
    return [...bg, ...fg];
  }, [
    hasHoverFilter,
    connectedEdgeKeys,
    hasSearchFilter,
    searchPathEdgeKeys,
    isFullScope,
    hasSelectedPath,
    selectedPathEdgeKeys,
    layout.edges,
  ]);

  const hasData = isFullScope
    ? Boolean(fullGraph && fullGraph.nodes.length > 0)
    : Boolean(graph?.current);

  if (!hasData) {
    return (
      <div
        className={`flex items-center justify-center rounded-xl border border-cyan-500/20 bg-slate-950/85 p-4 text-xs text-slate-400 ${
          isCompact ? 'h-48' : 'h-full min-h-0 flex-1'
        }`}
      >
        {isFullScope
          ? (fullGraph?.summaryText ?? '전체 네트워크 토폴로지 데이터를 불러오는 중입니다.')
          : (graph?.summaryText ?? '노드를 선택하면 연결 토폴로지를 표시합니다.')}
      </div>
    );
  }

  return (
    <div
      className={`relative flex flex-col overflow-hidden rounded-xl border border-cyan-500/25 bg-slate-950/90 shadow-[inset_0_0_28px_rgba(0,240,255,0.06)] ${
        isCompact ? 'h-[330px]' : 'h-full min-h-0 flex-1'
      }`}
    >
      {/* Diagram Controls Toolbar */}
      <div className="shrink-0 flex flex-wrap items-center justify-between gap-1.5 border-b border-cyan-500/15 bg-slate-900/75 px-2 py-1.5">
        {/* Layout Toggle: Hierarchical <-> Radial */}
        <div className="inline-flex items-center rounded-lg border border-slate-800 bg-slate-950/85 p-0.5">
          <button
            type="button"
            onClick={() => setLayoutMode('hierarchical')}
            className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 font-mono text-[10px] font-semibold transition ${
              layoutMode === 'hierarchical'
                ? 'border border-cyan-400/55 bg-cyan-500/20 text-cyan-100'
                : 'border border-transparent text-slate-400 hover:text-slate-200'
            }`}
            title={isFullScope ? '4계층 좌우 파이프라인 레이아웃' : '계층형 트리 레이아웃'}
          >
            <GitFork className="h-3 w-3" />
            <span>계층형</span>
          </button>
          <button
            type="button"
            onClick={() => setLayoutMode('radial')}
            className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 font-mono text-[10px] font-semibold transition ${
              layoutMode === 'radial'
                ? 'border border-cyan-400/55 bg-cyan-500/20 text-cyan-100'
                : 'border border-transparent text-slate-400 hover:text-slate-200'
            }`}
            title="방사형 궤도 레이아웃"
          >
            <Orbit className="h-3 w-3" />
            <span>방사형</span>
          </button>
        </div>

        {/* Cluster Collapse / Expand + Sticky Re-sort + Zoom Controls + Optional Actions */}
        <div className="flex flex-wrap items-center gap-1">
          {hasClusters && (
            <div className="inline-flex items-center rounded-lg border border-slate-800 bg-slate-950/85 p-0.5">
              <button
                type="button"
                disabled={allClustersCollapsed}
                onClick={collapseAllClusters}
                title="클러스터 모두 접기"
                className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 font-mono text-[10px] text-slate-300 hover:bg-slate-800/80 hover:text-cyan-200 disabled:opacity-40 disabled:pointer-events-none transition"
              >
                <ChevronsDownUp className="h-3 w-3" />
                <span>모두 접기</span>
              </button>
              <button
                type="button"
                disabled={allClustersExpanded}
                onClick={expandAllClusters}
                title="클러스터 모두 펼치기"
                className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 font-mono text-[10px] text-slate-300 hover:bg-slate-800/80 hover:text-cyan-200 disabled:opacity-40 disabled:pointer-events-none transition"
              >
                <ChevronsUpDown className="h-3 w-3" />
                <span>모두 펼치기</span>
              </button>
            </div>
          )}

          {/* Manual Traffic Re-sort (clears sticky node order) */}
          <button
            type="button"
            onClick={handleResortByTraffic}
            title="트래픽순 정렬"
            aria-label="트래픽순 정렬"
            className="inline-flex items-center gap-1 rounded-lg border border-slate-800 bg-slate-950/85 px-1.5 py-1 font-mono text-[10px] text-slate-300 hover:border-cyan-400/40 hover:bg-slate-800/80 hover:text-cyan-200 transition"
          >
            <ArrowDownWideNarrow className="h-3 w-3 text-cyan-300" />
            <span>{isCompact ? '정렬' : '트래픽순 정렬'}</span>
          </button>

          {/* Zoom Controls */}
          <div className="inline-flex items-center rounded-lg border border-slate-800 bg-slate-950/85 p-0.5">
            <button
              type="button"
              onClick={() => zoomAtCenter(1 / ZOOM_STEP_FACTOR)}
              aria-label="축소"
              title="축소"
              className="rounded p-0.5 text-slate-300 hover:bg-slate-800/80 hover:text-cyan-200 transition"
            >
              <Minus className="h-3 w-3" />
            </button>
            <span className="min-w-[36px] text-center font-mono text-[10px] tabular-nums text-cyan-200/90">
              {zoomPercent}%
            </span>
            <button
              type="button"
              onClick={() => zoomAtCenter(ZOOM_STEP_FACTOR)}
              aria-label="확대"
              title="확대"
              className="rounded p-0.5 text-slate-300 hover:bg-slate-800/80 hover:text-cyan-200 transition"
            >
              <Plus className="h-3 w-3" />
            </button>
            <button
              type="button"
              onClick={handleFitToView}
              title="화면 맞춤"
              className="ml-0.5 inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 font-mono text-[10px] text-slate-300 hover:bg-slate-800/80 hover:text-cyan-200 transition"
            >
              <LocateFixed className="h-3 w-3 text-cyan-300" />
              <span>화면 맞춤</span>
            </button>
          </div>

          {onToggleFocusMode && (
            <button
              type="button"
              onClick={onToggleFocusMode}
              aria-pressed={focusMode}
              title={focusMode ? '3D 토폴로지 포커스 끄기' : '3D 토폴로지 포커스 켜기'}
              className={`inline-flex items-center gap-1 rounded-lg border px-1.5 py-1 font-mono text-[10px] font-semibold transition ${
                focusMode
                  ? 'border-cyan-400/60 bg-cyan-500/20 text-cyan-100 shadow-[0_0_10px_rgba(0,240,255,0.2)]'
                  : 'border-slate-800 bg-slate-950/85 text-slate-400 hover:border-cyan-400/40 hover:text-cyan-200'
              }`}
            >
              <Crosshair className="h-3 w-3" />
              {!isCompact && <span>3D 포커스</span>}
            </button>
          )}

          {isCompact && onOpenExpanded && (
            <button
              type="button"
              onClick={onOpenExpanded}
              title="독립 플로팅 창에서 크게 보기"
              className="inline-flex items-center gap-1 rounded-lg border border-cyan-400/45 bg-cyan-500/15 px-2 py-1 font-mono text-[10px] font-semibold text-cyan-100 hover:border-cyan-300/75 hover:bg-cyan-500/25 transition"
            >
              <Maximize2 className="h-3 w-3 text-cyan-300" />
              <span>확장 뷰</span>
            </button>
          )}
        </div>
      </div>

      {/* Expanded Real-Time Search & Protocol / Blocked Filter Bar */}
      {!isCompact && (
        <div
          data-no-drag
          className="shrink-0 flex flex-wrap items-center gap-1.5 border-b border-cyan-500/15 bg-slate-950/80 px-2.5 py-1.5"
        >
          <div className="relative flex items-center flex-1 min-w-[180px] max-w-[300px]">
            <Search
              className="pointer-events-none absolute left-2 h-3 w-3 text-slate-400"
              aria-hidden="true"
            />
            <input
              data-no-drag
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  if (searchQuery.length > 0) {
                    e.preventDefault();
                    e.stopPropagation();
                    setSearchQuery('');
                  }
                  return;
                }
                e.stopPropagation();
                if (e.key === 'Enter') {
                  e.preventDefault();
                  stepMatch(e.shiftKey ? -1 : 1);
                }
              }}
              placeholder="프로세스, IP, 호스트명, 서브넷 검색 (Enter 이동)..."
              aria-label="토폴로지 노드 검색"
              className="w-full rounded-lg border border-slate-800 bg-slate-900/90 pl-6 pr-6 py-1 font-mono text-[10px] text-slate-100 placeholder:text-slate-500 focus:border-cyan-400/65 focus:outline-none focus:ring-1 focus:ring-cyan-400/35"
            />
            {searchQuery.length > 0 && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                aria-label="검색어 지우기"
                className="absolute right-1.5 rounded p-0.5 text-slate-400 hover:text-slate-100"
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </div>

          {/* Protocol Chips + Blocked Filter Chip */}
          <div className="flex flex-wrap items-center gap-1">
            {PROTOCOL_ORDER.map((proto) => {
              const meta = PROTOCOL_META[proto];
              const active = protocolFilter === proto;
              return (
                <button
                  key={proto}
                  type="button"
                  onClick={() => setProtocolFilter((prev) => (prev === proto ? null : proto))}
                  aria-pressed={active}
                  className={`inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 font-mono text-[10px] font-semibold transition ${
                    active
                      ? meta.badgeClass
                      : 'border-slate-800 bg-slate-900/75 text-slate-400 hover:border-slate-700 hover:text-slate-200'
                  }`}
                >
                  <span
                    className={`h-1.5 w-1.5 rounded-full ${active ? meta.dotClass : 'bg-slate-500'}`}
                  />
                  <span>{meta.label}</span>
                </button>
              );
            })}

            <button
              type="button"
              onClick={() => setBlockedOnly((prev) => !prev)}
              aria-pressed={blockedOnly}
              className={`inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 font-mono text-[10px] font-semibold transition ${
                blockedOnly
                  ? 'border-amber-400/65 bg-amber-500/20 text-amber-200 shadow-[0_0_10px_rgba(251,191,36,0.18)]'
                  : 'border-slate-800 bg-slate-900/75 text-slate-400 hover:border-amber-400/40 hover:text-amber-200'
              }`}
            >
              <ShieldAlert className="h-3 w-3" />
              <span>차단됨</span>
            </button>
          </div>

          {/* Active Filter Match Counter + Prev / Next / Clear Controls */}
          {hasSearchFilter && (
            <div className="ml-auto inline-flex items-center gap-1 rounded-lg border border-cyan-500/25 bg-slate-900/90 px-1.5 py-0.5">
              <span
                className={`font-mono text-[10px] font-semibold tabular-nums ${
                  matchedNodes.length > 0 ? 'text-cyan-200' : 'text-amber-300'
                }`}
              >
                {matchedNodes.length > 0
                  ? `${safeActiveMatchIndex + 1}/${matchedNodes.length}`
                  : '0건'}
              </span>
              <button
                type="button"
                disabled={matchedNodes.length === 0}
                onClick={() => stepMatch(-1)}
                title="이전 일치 노드 (Shift+Enter)"
                aria-label="이전 일치 노드"
                className="rounded p-0.5 text-slate-300 hover:bg-slate-800 hover:text-cyan-200 disabled:opacity-35 disabled:pointer-events-none transition"
              >
                <ChevronUp className="h-3 w-3" />
              </button>
              <button
                type="button"
                disabled={matchedNodes.length === 0}
                onClick={() => stepMatch(1)}
                title="다음 일치 노드 (Enter)"
                aria-label="다음 일치 노드"
                className="rounded p-0.5 text-slate-300 hover:bg-slate-800 hover:text-cyan-200 disabled:opacity-35 disabled:pointer-events-none transition"
              >
                <ChevronDown className="h-3 w-3" />
              </button>
              <button
                type="button"
                onClick={clearSearchFilter}
                title="검색/필터 초기화"
                aria-label="검색/필터 초기화"
                className="rounded p-0.5 text-slate-400 hover:bg-slate-800 hover:text-rose-300 transition"
              >
                <X className="h-3 w-3" />
              </button>
            </div>
          )}
        </div>
      )}

      {/* Interactive Pan/Zoom SVG Canvas */}
      <div
        ref={canvasContainerRef}
        className="relative flex-1 min-h-0 overflow-hidden select-none"
        style={{
          background:
            'radial-gradient(circle at 50% 45%, rgba(0, 240, 255, 0.08) 0%, rgba(15, 23, 42, 0.45) 55%, rgba(2, 6, 23, 0.96) 100%)',
        }}
      >
        <svg
          width="100%"
          height="100%"
          onPointerDown={handleSvgPointerDown}
          onPointerMove={handleSvgPointerMove}
          onPointerUp={endPanSession}
          onPointerCancel={endPanSession}
          className={`block h-full w-full touch-none ${
            isPanning ? 'cursor-grabbing' : 'cursor-grab'
          }`}
          role="img"
          aria-label="네트워크 토폴로지 다이어그램"
        >
          <defs>
            <filter id={`${uid}-glow`} x="-35%" y="-35%" width="170%" height="170%">
              <feGaussianBlur stdDeviation="3.2" result="blur" />
              <feMerge>
                <feMergeNode in="blur" />
                <feMergeNode in="SourceGraphic" />
              </feMerge>
            </filter>

            <filter id={`${uid}-soft-glow`} x="-25%" y="-25%" width="150%" height="150%">
              <feGaussianBlur stdDeviation="1.8" result="blur" />
              <feMerge>
                <feMergeNode in="blur" />
                <feMergeNode in="SourceGraphic" />
              </feMerge>
            </filter>

            <pattern
              id={`${uid}-dot-grid`}
              width="24"
              height="24"
              patternUnits="userSpaceOnUse"
            >
              <circle cx="12" cy="12" r="0.9" fill="rgba(148, 163, 184, 0.22)" />
            </pattern>

            <radialGradient id={`${uid}-core-aura`} cx="50%" cy="50%" r="50%">
              <stop offset="0%" stopColor="rgba(0, 240, 255, 0.24)" />
              <stop offset="60%" stopColor="rgba(0, 240, 255, 0.06)" />
              <stop offset="100%" stopColor="rgba(0, 240, 255, 0)" />
            </radialGradient>

            {(['parent', 'sibling', 'child'] as const).map((rel) => (
              <marker
                key={rel}
                id={`${uid}-arrow-${rel}`}
                viewBox="0 0 10 10"
                refX="8"
                refY="5"
                markerWidth="5.5"
                markerHeight="5.5"
                orient="auto-start-reverse"
              >
                <path d="M 1 1.5 L 9 5 L 1 8.5 z" fill={RELATION_COLORS[rel]} fillOpacity="0.9" />
              </marker>
            ))}
          </defs>

          {/* Subtle Radial Dot Grid Backdrop */}
          <rect width="100%" height="100%" fill={`url(#${uid}-dot-grid)`} />

          {/* World Transform Group */}
          <g transform={`translate(${transform.tx}, ${transform.ty}) scale(${transform.scale})`}>
            {/* Subtle Cosmic Glow Behind Origin */}
            <circle cx={0} cy={0} r={190} fill={`url(#${uid}-core-aura)`} pointerEvents="none" />

            {/* Cluster Hulls Layer (Behind Edges & Nodes) */}
            <g>
              {layout.hulls.map((hull) => {
                const headerLabel = truncateSvgText(
                  `${hull.label} (${hull.memberCount})`,
                  Math.max(60, hull.width - 42),
                  10,
                );
                const collapseBtnSize = 16;
                const collapseBtnX = hull.x + hull.width - collapseBtnSize - 8;
                const collapseBtnY = hull.y + 6;
                return (
                  <g key={hull.clusterId}>
                    <rect
                      x={hull.x}
                      y={hull.y}
                      width={hull.width}
                      height={hull.height}
                      rx={12}
                      fill={hull.color}
                      fillOpacity={0.055}
                      stroke={hull.color}
                      strokeOpacity={0.48}
                      strokeWidth={1.25}
                      strokeDasharray="5 4"
                    />
                    <text
                      x={hull.x + 10}
                      y={hull.y + 17}
                      fill={hull.color}
                      fontSize={10}
                      fontWeight={700}
                      fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
                    >
                      {headerLabel}
                    </text>

                    {/* Clickable Collapse (-) Button */}
                    <g
                      role="button"
                      tabIndex={0}
                      aria-label={`${hull.label} 클러스터 접기`}
                      onPointerDown={(e) => e.stopPropagation()}
                      onClick={(e) => {
                        e.stopPropagation();
                        toggleCluster(hull.clusterId);
                      }}
                      className="cursor-pointer"
                    >
                      <rect
                        x={collapseBtnX}
                        y={collapseBtnY}
                        width={collapseBtnSize}
                        height={collapseBtnSize}
                        rx={4}
                        fill="rgba(15, 23, 42, 0.9)"
                        stroke={hull.color}
                        strokeOpacity={0.7}
                        strokeWidth={1}
                      />
                      <line
                        x1={collapseBtnX + 4}
                        y1={collapseBtnY + collapseBtnSize / 2}
                        x2={collapseBtnX + collapseBtnSize - 4}
                        y2={collapseBtnY + collapseBtnSize / 2}
                        stroke="#e2e8f0"
                        strokeWidth={1.6}
                        strokeLinecap="round"
                      />
                    </g>
                  </g>
                );
              })}
            </g>

            {/* Edges & Animated Traffic Flow Beams */}
            <g>
              {orderedEdges.map((edge) => {
                const isHoverConnected = connectedEdgeKeys.has(edge.key);
                const isHovered = hoveredEdgeKey === edge.key;
                const isSearchHighlighted = hasSearchFilter && searchPathEdgeKeys.has(edge.key);
                const isSelectedPathEdge =
                  isFullScope && hasSelectedPath && selectedPathEdgeKeys.has(edge.key);

                let edgeOpacity = 1;
                let isEmphasized = isHoverConnected;
                if (hasHoverFilter) {
                  edgeOpacity = isHoverConnected ? 1 : 0.18;
                } else if (hasSearchFilter) {
                  edgeOpacity = isSearchHighlighted ? 1 : 0.14;
                  isEmphasized = isSearchHighlighted;
                } else if (isFullScope && hasSelectedPath) {
                  edgeOpacity = isSelectedPathEdge ? 1 : 0.28;
                  isEmphasized = isSelectedPathEdge;
                }

                const showMidPill =
                  isHovered ||
                  (hoveredNodeKey !== null && isHoverConnected) ||
                  (!hasHoverFilter && !hasSearchFilter && !isCompact && topExpandedEdgeKeys.has(edge.key));
                const protoMeta = edge.protocol ? PROTOCOL_META[edge.protocol] : null;
                const bpsText = edge.bytesPerSec > 0 ? formatBytesPerSec(edge.bytesPerSec) : null;
                const pillText = protoMeta
                  ? bpsText
                    ? `${protoMeta.label} · ${bpsText}`
                    : protoMeta.label
                  : bpsText;

                const pillTextW = pillText ? estimateSvgTextWidth(pillText, 9.5) : 0;
                const pillDotSpace = protoMeta ? 12 : 0;
                const pillW = Math.ceil(pillTextW + 18 + pillDotSpace);
                const pillX = -pillW / 2;

                return (
                  <g
                    key={edge.key}
                    style={{ opacity: edgeOpacity, transition: 'opacity 150ms ease' }}
                    onMouseEnter={() => {
                      if (!isPanning) setHoveredEdgeKey(edge.key);
                    }}
                    onMouseLeave={() => {
                      setHoveredEdgeKey((prev) => (prev === edge.key ? null : prev));
                    }}
                  >
                    {/* Invisible Hit Area */}
                    <path
                      d={edge.pathD}
                      fill="none"
                      stroke="transparent"
                      strokeWidth={Math.max(12, edge.strokeWidth + 8)}
                      className="cursor-pointer"
                    />

                    {/* Subtle Wide Glow Underlay */}
                    <path
                      d={edge.pathD}
                      fill="none"
                      stroke={edge.color}
                      strokeWidth={edge.strokeWidth + (isEmphasized ? 5 : 3.5)}
                      strokeOpacity={isEmphasized ? 0.34 : 0.12}
                      strokeLinecap="round"
                      filter={isEmphasized ? `url(#${uid}-glow)` : undefined}
                      className="pointer-events-none"
                    />

                    {/* Main Colored Bezier Path */}
                    <path
                      d={edge.pathD}
                      fill="none"
                      stroke={edge.color}
                      strokeWidth={isHovered ? edge.strokeWidth + 0.8 : edge.strokeWidth}
                      strokeOpacity={isEmphasized ? 0.98 : 0.78}
                      strokeDasharray={edge.dashed ? '5 4' : undefined}
                      strokeLinecap="round"
                      markerEnd={`url(#${uid}-arrow-${edge.relation})`}
                      className="pointer-events-none"
                    />

                    {/* Animated Flow Dash Overlay */}
                    {edge.flowDurationSec > 0 && (
                      <path
                        d={edge.pathD}
                        fill="none"
                        stroke="#e0f7ff"
                        strokeWidth={Math.max(1.1, edge.strokeWidth * 0.5)}
                        strokeOpacity={isEmphasized ? 0.95 : 0.7}
                        strokeLinecap="round"
                        className="topology-flow-dash pointer-events-none"
                        style={{ animationDuration: `${edge.flowDurationSec}s` }}
                      />
                    )}

                    {/* Edge Midpoint Protocol / BPS Pill (CJK-safe width) */}
                    {showMidPill && pillText && (
                      <g
                        transform={`translate(${edge.labelX}, ${edge.labelY})`}
                        className="pointer-events-none"
                      >
                        <rect
                          x={pillX}
                          y={-10}
                          width={pillW}
                          height={20}
                          rx={10}
                          fill="rgba(2, 6, 23, 0.92)"
                          stroke={protoMeta?.color ?? edge.color}
                          strokeOpacity={0.75}
                          strokeWidth={1}
                        />
                        {protoMeta && (
                          <circle cx={pillX + 9} cy={0} r={2.8} fill={protoMeta.color} />
                        )}
                        <text
                          x={protoMeta ? 5 : 0}
                          y={3.5}
                          textAnchor="middle"
                          fill="#e2e8f0"
                          fontSize={9.5}
                          fontWeight={600}
                          fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
                        >
                          {pillText}
                        </text>
                      </g>
                    )}
                  </g>
                );
              })}
            </g>

            {/* Node Cards Layer */}
            <g>
              {layout.nodes.map((node) => {
                const isCurrent = node.relation === 'current';
                const isSelectedNode = isFullScope ? Boolean(node.isSelected) : isCurrent;
                const isBlocked = node.health === 'blocked';
                const isHovered = hoveredNodeKey === node.key;
                const isHoverConnected = connectedNodeKeys.has(node.key);
                const isSearchMatched = hasSearchFilter && matchedNodeKeys.has(node.key);
                const isSearchPathNode = hasSearchFilter && searchPathNodeKeys.has(node.key);
                const isActiveMatch = activeMatchedNodeKey === node.key;
                const isSelectedPathNode =
                  isFullScope && hasSelectedPath && selectedPathNodeKeys.has(node.key);

                let nodeOpacity = 1;
                if (hasHoverFilter) {
                  nodeOpacity = isHoverConnected ? 1 : 0.22;
                } else if (hasSearchFilter) {
                  nodeOpacity = isSearchPathNode ? 1 : 0.18;
                } else if (isFullScope && hasSelectedPath) {
                  nodeOpacity = isSelectedPathNode ? 1 : 0.42;
                }

                const relationMeta = getRelationBadgeMeta(node.relation);
                const accentColor = isBlocked
                  ? '#fbbf24'
                  : isSelectedNode
                    ? '#00F0FF'
                    : relationMeta.color;
                const protoMeta = node.protocol ? PROTOCOL_META[node.protocol] : null;
                const healthInfo = getHealthInfo(node.health);

                const isInteractive =
                  node.isCluster ||
                  node.targetNodeRef !== null ||
                  (node.subnetQuery !== null && Boolean(onSelectSubnet));

                const cardFill = isCurrent || isSelectedNode
                  ? 'rgba(8, 47, 73, 0.92)'
                  : isBlocked
                    ? 'rgba(30, 14, 46, 0.92)'
                    : node.isCluster
                      ? 'rgba(15, 23, 42, 0.92)'
                      : 'rgba(6, 12, 28, 0.9)';

                const left = node.x - node.width / 2;
                const top = node.y - node.height / 2;
                const kindLabel = getKindBadge(node.kind);
                const kindPillW = Math.ceil(estimateSvgTextWidth(kindLabel, 8.5) + 10);

                const bpsLabel =
                  node.bytesPerSec > 0 ? formatBytesPerSec(node.bytesPerSec) : null;
                const bpsWidth = bpsLabel ? estimateSvgTextWidth(bpsLabel, 9.5) + 8 : 0;
                const maxLabelWidth = node.width - 18;
                const maxSubWidth = Math.max(42, node.width - 18 - bpsWidth);

                const blockedTextW = estimateSvgTextWidth('차단됨', 8);
                const blockedPillW = Math.ceil(blockedTextW + 22);
                const blockedPillX = left + node.width - 8 - blockedPillW;

                const clusterCountLabel = `+${node.clusterMemberCount}`;
                const clusterPillW = Math.max(
                  30,
                  Math.ceil(estimateSvgTextWidth(clusterCountLabel, 8.5) + 12),
                );
                const clusterPillX = left + node.width - 8 - clusterPillW;

                const protoLabelW = protoMeta
                  ? Math.ceil(estimateSvgTextWidth(protoMeta.label, 8.5))
                  : 0;

                const showFocusHalo =
                  focusMode &&
                  (isFullScope
                    ? isSelectedNode || (!fullGraph?.selectedNodeKey && isCurrent)
                    : isCurrent);

                return (
                  <g
                    key={node.key}
                    style={{ opacity: nodeOpacity, transition: 'opacity 150ms ease' }}
                    onMouseEnter={() => {
                      if (!isPanning) setHoveredNodeKey(node.key);
                    }}
                    onMouseLeave={() => {
                      setHoveredNodeKey((prev) => (prev === node.key ? null : prev));
                    }}
                    onClick={(e) => {
                      e.stopPropagation();
                      handleNodeClick(node);
                    }}
                    onDoubleClick={(e) => {
                      if (isFullScope && onDrillDownNode && node.targetNodeRef) {
                        e.stopPropagation();
                        handleNodeDoubleClick(node);
                      }
                    }}
                    className={isInteractive ? 'cursor-pointer' : 'cursor-default'}
                  >
                    {/* Active 3D Focus Halo */}
                    {showFocusHalo && (
                      <rect
                        x={left - 4}
                        y={top - 4}
                        width={node.width + 8}
                        height={node.height + 8}
                        rx={13}
                        fill="none"
                        stroke="#00F0FF"
                        strokeOpacity={0.55}
                        strokeWidth={1.5}
                        strokeDasharray="4 3"
                        filter={`url(#${uid}-glow)`}
                      />
                    )}

                    {/* Search Match Highlight / Active Match Focus Ring */}
                    {isActiveMatch ? (
                      <rect
                        x={left - 5}
                        y={top - 5}
                        width={node.width + 10}
                        height={node.height + 10}
                        rx={14}
                        fill="none"
                        stroke="#facc15"
                        strokeWidth={2.2}
                        className="topology-match-ring"
                        filter={`url(#${uid}-glow)`}
                      />
                    ) : isSearchMatched ? (
                      <rect
                        x={left - 3}
                        y={top - 3}
                        width={node.width + 6}
                        height={node.height + 6}
                        rx={12}
                        fill="none"
                        stroke="#38bdf8"
                        strokeOpacity={0.75}
                        strokeWidth={1.4}
                      />
                    ) : null}

                    {/* Node Glass Card */}
                    <rect
                      x={left}
                      y={top}
                      width={node.width}
                      height={node.height}
                      rx={10}
                      fill={cardFill}
                      stroke={accentColor}
                      strokeOpacity={
                        isCurrent || isSelectedNode || isHovered || isSearchMatched ? 0.98 : 0.65
                      }
                      strokeWidth={
                        isCurrent || isSelectedNode ? 2 : isHovered || isActiveMatch ? 1.8 : 1.2
                      }
                      strokeDasharray={node.isCluster ? '4 2' : undefined}
                      filter={
                        isCurrent || isSelectedNode || isHovered
                          ? `url(#${uid}-soft-glow)`
                          : undefined
                      }
                    />

                    {/* Subtle Top Edge Highlight */}
                    <line
                      x1={left + 10}
                      y1={top + 1.2}
                      x2={left + node.width - 10}
                      y2={top + 1.2}
                      stroke={accentColor}
                      strokeOpacity={0.45}
                      strokeWidth={1}
                    />

                    {/* Kind Badge Pill (top-left, CJK-safe width) */}
                    <rect
                      x={left + 8}
                      y={top + 7}
                      width={kindPillW}
                      height={14}
                      rx={4}
                      fill={accentColor}
                      fillOpacity={0.16}
                      stroke={accentColor}
                      strokeOpacity={0.5}
                      strokeWidth={0.8}
                    />
                    <text
                      x={left + 13}
                      y={top + 17}
                      fill={accentColor}
                      fontSize={8.5}
                      fontWeight={700}
                      fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
                    >
                      {kindLabel}
                    </text>

                    {/* Blocked Black-Hole Badge OR Cluster +N Pill OR Protocol Pill (top-right) */}
                    {isBlocked ? (
                      <g>
                        <rect
                          x={blockedPillX}
                          y={top + 7}
                          width={blockedPillW}
                          height={14}
                          rx={7}
                          fill="rgba(245, 158, 11, 0.2)"
                          stroke="#fbbf24"
                          strokeOpacity={0.75}
                          strokeWidth={0.8}
                        />
                        <circle
                          cx={blockedPillX + 8}
                          cy={top + 14}
                          r={3}
                          fill="#020617"
                          stroke="#fbbf24"
                          strokeWidth={1.3}
                        />
                        <text
                          x={blockedPillX + 15}
                          y={top + 17}
                          fill="#fde68a"
                          fontSize={8}
                          fontWeight={700}
                          fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
                        >
                          차단됨
                        </text>
                      </g>
                    ) : node.isCluster ? (
                      <g>
                        <rect
                          x={clusterPillX}
                          y={top + 7}
                          width={clusterPillW}
                          height={14}
                          rx={7}
                          fill={accentColor}
                          fillOpacity={0.2}
                          stroke={accentColor}
                          strokeOpacity={0.65}
                          strokeWidth={0.8}
                        />
                        <text
                          x={clusterPillX + clusterPillW / 2}
                          y={top + 17}
                          textAnchor="middle"
                          fill="#f8fafc"
                          fontSize={8.5}
                          fontWeight={700}
                          fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
                        >
                          {clusterCountLabel}
                        </text>
                      </g>
                    ) : (
                      <g>
                        {protoMeta && (
                          <g>
                            <circle
                              cx={left + node.width - 17 - protoLabelW - 5}
                              cy={top + 14}
                              r={2.7}
                              fill={protoMeta.color}
                            />
                            <text
                              x={left + node.width - 17}
                              y={top + 17}
                              textAnchor="end"
                              fill="#cbd5e1"
                              fontSize={8.5}
                              fontWeight={600}
                              fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
                            >
                              {protoMeta.label}
                            </text>
                          </g>
                        )}
                        <circle
                          cx={left + node.width - 10}
                          cy={top + 14}
                          r={2.8}
                          fill={healthInfo.color}
                        />
                      </g>
                    )}

                    {/* Node Label */}
                    <text
                      x={left + 9}
                      y={top + Math.round(node.height * 0.58)}
                      fill={isCurrent || isSelectedNode ? '#ecfeff' : '#f1f5f9'}
                      fontSize={11.5}
                      fontWeight={700}
                      fontFamily="ui-sans-serif, system-ui, sans-serif"
                    >
                      {truncateSvgText(node.label, maxLabelWidth, 11.5)}
                    </text>

                    {/* Sublabel & Live BPS Readout */}
                    <text
                      x={left + 9}
                      y={top + node.height - 9}
                      fill="#94a3b8"
                      fontSize={9}
                      fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
                    >
                      {truncateSvgText(node.sublabel, maxSubWidth, 9)}
                    </text>

                    {bpsLabel && (
                      <text
                        x={left + node.width - 9}
                        y={top + node.height - 9}
                        textAnchor="end"
                        fill={isCurrent || isSelectedNode ? '#67e8f9' : '#a5f3fc'}
                        fontSize={9.5}
                        fontWeight={600}
                        fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
                      >
                        {bpsLabel}
                      </text>
                    )}
                  </g>
                );
              })}
            </g>
          </g>
        </svg>

        {/* Floating Rich Hover Tooltip (Clamped Within Diagram Container) */}
        {hoveredNode && tooltipPosition && (
          <div
            style={{
              left: `${tooltipPosition.left}px`,
              top: `${tooltipPosition.top}px`,
              width: `${tooltipPosition.width}px`,
            }}
            className="pointer-events-none absolute z-20 rounded-xl border border-cyan-400/45 bg-slate-950/92 backdrop-blur-md p-2.5 text-[11px] text-slate-200 shadow-[0_0_24px_rgba(0,240,255,0.2)]"
          >
            {(() => {
              const relMeta = getRelationBadgeMeta(hoveredNode.relation);
              const healthInfo = getHealthInfo(hoveredNode.health);
              const protoMeta = hoveredNode.protocol ? PROTOCOL_META[hoveredNode.protocol] : null;
              const hint = getInteractionHint(hoveredNode, Boolean(onSelectSubnet), isFullScope);

              return (
                <div className="space-y-1.5">
                  <div className="flex flex-wrap items-center gap-1">
                    <span className="rounded border border-slate-700 bg-slate-900 px-1.5 py-0 font-mono text-[9px] font-bold text-slate-300">
                      {getKindBadge(hoveredNode.kind)}
                    </span>
                    <span
                      className={`rounded border px-1.5 py-0 font-mono text-[9px] font-bold ${relMeta.pillClass}`}
                    >
                      {relMeta.label}
                    </span>
                    {isFullScope && hoveredNode.isSelected && (
                      <span className="rounded border border-cyan-400/60 bg-cyan-500/20 px-1.5 py-0 font-mono text-[9px] font-bold text-cyan-100">
                        선택됨
                      </span>
                    )}
                    {protoMeta && (
                      <span
                        className={`inline-flex items-center gap-1 rounded border px-1.5 py-0 font-mono text-[9px] font-semibold ${protoMeta.badgeClass}`}
                      >
                        <span className={`h-1.5 w-1.5 rounded-full ${protoMeta.dotClass}`} />
                        {protoMeta.label}
                      </span>
                    )}
                    <span
                      className={`rounded border px-1.5 py-0 font-mono text-[9px] font-semibold ${healthInfo.pillClass}`}
                    >
                      {healthInfo.label}
                    </span>
                  </div>

                  <div className="break-all text-xs font-bold text-cyan-50">
                    {hoveredNode.label}
                  </div>

                  <div className="space-y-0.5 border-t border-slate-800/80 pt-1.5 font-mono text-[10px]">
                    {hoveredNode.ip && (
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-slate-400">IP</span>
                        <span className="truncate text-slate-200">{hoveredNode.ip}</span>
                      </div>
                    )}
                    {hoveredNode.hostname && hoveredNode.hostname !== hoveredNode.label && (
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-slate-400">호스트명</span>
                        <span className="truncate text-slate-200">{hoveredNode.hostname}</span>
                      </div>
                    )}
                    {hoveredNode.pid !== null && (
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-slate-400">PID</span>
                        <span className="tabular-nums text-slate-200">{hoveredNode.pid}</span>
                      </div>
                    )}
                    {hoveredNode.activeConnections !== null && (
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-slate-400">활성 연결</span>
                        <span className="tabular-nums text-cyan-200">
                          {hoveredNode.activeConnections} conn
                        </span>
                      </div>
                    )}
                    {hoveredNode.subnetQuery && (
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-slate-400">서브넷</span>
                        <span className="truncate text-slate-200">{hoveredNode.subnetQuery}</span>
                      </div>
                    )}
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-slate-400">현재 트래픽</span>
                      <span className="font-semibold tabular-nums text-cyan-200">
                        {formatBytesPerSec(hoveredNode.bytesPerSec)}
                      </span>
                    </div>
                  </div>

                  {hoveredNode.isCluster && hoveredNode.clusterMembers.length > 0 && (
                    <div className="border-t border-slate-800/80 pt-1.5">
                      <div className="mb-1 font-mono text-[9px] uppercase tracking-wider text-slate-400">
                        클러스터 멤버 ({hoveredNode.clusterMemberCount})
                      </div>
                      <div className="flex flex-wrap gap-1">
                        {hoveredNode.clusterMembers.slice(0, 6).map((member) => (
                          <span
                            key={member}
                            className="max-w-[115px] truncate rounded border border-slate-700/80 bg-slate-900/90 px-1.5 py-0.5 font-mono text-[9px] text-slate-300"
                          >
                            {member}
                          </span>
                        ))}
                        {hoveredNode.clusterMemberCount > hoveredNode.clusterMembers.slice(0, 6).length && (
                          <span className="rounded border border-slate-800 bg-slate-900/70 px-1.5 py-0.5 font-mono text-[9px] text-slate-400">
                            +{hoveredNode.clusterMemberCount - hoveredNode.clusterMembers.slice(0, 6).length}
                          </span>
                        )}
                      </div>
                    </div>
                  )}

                  {hint && (
                    <div className="border-t border-cyan-500/20 pt-1 text-[10px] font-medium text-cyan-300">
                      {hint}
                    </div>
                  )}
                </div>
              );
            })()}
          </div>
        )}
      </div>
    </div>
  );
}
