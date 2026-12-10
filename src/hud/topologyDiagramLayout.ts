import type { ProtocolKind } from '../types/network';
import type { SelectedNodeRef } from '../store/ringBuffer';
import type {
  FullTopologyGraph,
  FullTopologyNode,
  FullTopologyTier,
  TopologyGraph,
  TopologyNodeItem,
  TopologyNodeKind,
  TopologyRelation,
} from '../store/topologyIndex';

export type DiagramLayoutMode = 'hierarchical' | 'radial';

export const RELATION_COLORS: Record<TopologyRelation, string> = {
  parent: '#818cf8',
  sibling: '#fbbf24',
  child: '#34d399',
};

export interface DiagramNode {
  key: string;
  relation: 'current' | TopologyRelation;
  kind: TopologyNodeKind | 'cluster';
  label: string;
  sublabel: string;
  bytesPerSec: number;
  protocol: ProtocolKind | null;
  health: string | null;
  clickable: boolean;
  targetNodeRef: SelectedNodeRef | null;
  subnetQuery: string | null;
  ip: string | null;
  hostname: string | null;
  pid: number | null;
  activeConnections: number | null;
  isCluster: boolean;
  clusterId: string | null;
  clusterMemberCount: number;
  clusterMembers: string[];
  tier?: FullTopologyTier;
  isSelected?: boolean;
  clusterMemberSearchText?: string;
  clusterMemberProtocols?: ProtocolKind[];
  clusterHasBlocked?: boolean;
  clusterMemberRefs?: SelectedNodeRef[];
  /** Center X coordinate in SVG diagram space. */
  x: number;
  /** Center Y coordinate in SVG diagram space. */
  y: number;
  width: number;
  height: number;
}

export interface DiagramEdge {
  key: string;
  fromKey: string;
  toKey: string;
  relation: TopologyRelation;
  color: string;
  bytesPerSec: number;
  protocol: ProtocolKind | null;
  strokeWidth: number;
  flowDurationSec: number;
  dashed: boolean;
  pathD: string;
  labelX: number;
  labelY: number;
}

export interface DiagramClusterHull {
  clusterId: string;
  relation: TopologyRelation;
  label: string;
  memberCount: number;
  bytesPerSec: number;
  color: string;
  /** Top-left X coordinate of the hull rectangle. */
  x: number;
  /** Top-left Y coordinate of the hull rectangle. */
  y: number;
  width: number;
  height: number;
}

export interface DiagramClusterSummary {
  clusterId: string;
  relation: TopologyRelation;
  label: string;
  memberCount: number;
  bytesPerSec: number;
  protocol: ProtocolKind | null;
  collapsed: boolean;
}

export interface DiagramBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  width: number;
  height: number;
}

export interface ComputeTopologyDiagramLayoutOptions {
  graph: TopologyGraph;
  layoutMode: DiagramLayoutMode;
  collapsedClusterIds: ReadonlySet<string>;
  clusteringEnabled?: boolean;
  compact?: boolean;
  stickyOrderMap?: Map<string, number>;
}

export interface ComputeFullTopologyDiagramLayoutOptions {
  graph: FullTopologyGraph;
  layoutMode: DiagramLayoutMode;
  collapsedClusterIds: ReadonlySet<string>;
  clusteringEnabled?: boolean;
  compact?: boolean;
  stickyOrderMap?: Map<string, number>;
}

export interface TopologyDiagramLayoutResult {
  nodes: DiagramNode[];
  edges: DiagramEdge[];
  hulls: DiagramClusterHull[];
  clusters: DiagramClusterSummary[];
  bounds: DiagramBounds;
}

const BOUNDS_PADDING = 48;
const HULL_PAD_X = 14;
const HULL_PAD_TOP = 28;
const HULL_PAD_BOTTOM = 14;

const DEFAULT_EMPTY_BOUNDS: DiagramBounds = {
  minX: -200,
  minY: -150,
  maxX: 200,
  maxY: 150,
  width: 400,
  height: 300,
};

interface CardDimensions {
  currentW: number;
  currentH: number;
  nodeW: number;
  nodeH: number;
  clusterW: number;
  clusterH: number;
  gapX: number;
  gapY: number;
  tierGapX: number;
  tierGapY: number;
}

function getCardDimensions(compact: boolean): CardDimensions {
  if (compact) {
    return {
      currentW: 180,
      currentH: 64,
      nodeW: 152,
      nodeH: 56,
      clusterW: 160,
      clusterH: 60,
      gapX: 18,
      gapY: 20,
      tierGapX: 54,
      tierGapY: 66,
    };
  }
  return {
    currentW: 204,
    currentH: 70,
    nodeW: 172,
    nodeH: 62,
    clusterW: 180,
    clusterH: 66,
    gapX: 24,
    gapY: 26,
    tierGapX: 74,
    tierGapY: 86,
  };
}

interface LayoutUnit {
  kind: 'single' | 'cluster-expanded';
  clusterId: string | null;
  clusterLabel: string;
  clusterBytesPerSec: number;
  nodes: DiagramNode[];
}

interface PreparedRelation {
  units: LayoutUnit[];
  clusters: DiagramClusterSummary[];
}

const CJK_FULLWIDTH_RE = /[\u1100-\u11FF\u3000-\u9FFF\uAC00-\uD7AF\uFF00-\uFFEF]/;
const WIDE_ASCII_RE = /[A-Z@%&#]/;

/**
 * Estimates rendered SVG text width in pixels for card truncation and layout sizing.
 */
export function estimateSvgTextWidth(text: string, fontSize: number): number {
  if (!text) return 0;
  let total = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (CJK_FULLWIDTH_RE.test(ch)) {
      total += fontSize * 1.02;
    } else if (WIDE_ASCII_RE.test(ch)) {
      total += fontSize * 0.66;
    } else {
      total += fontSize * 0.58;
    }
  }
  return total;
}

/**
 * Returns default collapsed cluster IDs (`full:remote:<subnetGroup>`) for Full Multi-hop graphs
 * when Tier 3 remote count exceeds 12 and a cluster group has at least 2 members.
 */
export function computeDefaultCollapsedFullClusters(graph: FullTopologyGraph): Set<string> {
  const tier3Nodes = graph.nodes.filter((n) => n.tier === 3);
  if (tier3Nodes.length <= 12) {
    return new Set<string>();
  }
  const counts = new Map<string, number>();
  for (let i = 0; i < tier3Nodes.length; i += 1) {
    const groupKey = tier3Nodes[i].clusterGroup?.trim();
    if (!groupKey) continue;
    counts.set(groupKey, (counts.get(groupKey) ?? 0) + 1);
  }
  const collapsed = new Set<string>();
  for (const [groupKey, count] of counts.entries()) {
    if (count >= 2) {
      collapsed.add(`full:remote:${groupKey}`);
    }
  }
  return collapsed;
}

function applyStickyOrdering<T>(
  items: readonly T[],
  getKey: (item: T) => string,
  stickyOrderMap?: Map<string, number>,
): T[] {
  if (!stickyOrderMap || items.length === 0) {
    return [...items];
  }
  let nextIndex = 0;
  for (const v of stickyOrderMap.values()) {
    if (v >= nextIndex) {
      nextIndex = v + 1;
    }
  }
  for (let i = 0; i < items.length; i += 1) {
    const key = getKey(items[i]);
    if (!stickyOrderMap.has(key)) {
      stickyOrderMap.set(key, nextIndex);
      nextIndex += 1;
    }
  }
  if (items.length <= 1) {
    return [...items];
  }
  return [...items].sort((a, b) => {
    const idxA = stickyOrderMap.get(getKey(a)) ?? 0;
    const idxB = stickyOrderMap.get(getKey(b)) ?? 0;
    return idxA - idxB;
  });
}

interface ClusterMemberMetaInput {
  label: string;
  sublabel: string;
  ip?: string | null;
  hostname?: string | null;
  protocol: ProtocolKind | null;
  health: string | null;
  targetNodeRef: SelectedNodeRef | null;
}

function buildClusterMetadata(members: readonly ClusterMemberMetaInput[]): {
  clusterMemberSearchText: string;
  clusterMemberProtocols: ProtocolKind[];
  clusterHasBlocked: boolean;
  clusterMemberRefs: SelectedNodeRef[];
} {
  const searchParts: string[] = [];
  const protoSet = new Set<ProtocolKind>();
  const refs: SelectedNodeRef[] = [];
  let hasBlocked = false;

  for (let i = 0; i < members.length; i += 1) {
    const m = members[i];
    if (m.label) searchParts.push(m.label);
    if (m.ip) searchParts.push(m.ip);
    if (m.hostname) searchParts.push(m.hostname);
    if (m.sublabel) searchParts.push(m.sublabel);
    if (m.protocol) protoSet.add(m.protocol);
    if (m.health === 'blocked') hasBlocked = true;
    if (m.targetNodeRef) refs.push(m.targetNodeRef);
  }

  return {
    clusterMemberSearchText: searchParts.join(' ').toLowerCase(),
    clusterMemberProtocols: Array.from(protoSet),
    clusterHasBlocked: hasBlocked,
    clusterMemberRefs: refs,
  };
}

function pickDominantProtocol(
  items: ReadonlyArray<{ protocol: ProtocolKind | null; bytesPerSec: number }>,
): ProtocolKind | null {
  const weights = new Map<ProtocolKind, number>();
  const counts = new Map<ProtocolKind, number>();
  for (let i = 0; i < items.length; i += 1) {
    const proto = items[i].protocol;
    if (!proto) continue;
    weights.set(proto, (weights.get(proto) ?? 0) + items[i].bytesPerSec);
    counts.set(proto, (counts.get(proto) ?? 0) + 1);
  }
  let best: ProtocolKind | null = null;
  let bestWeight = -1;
  let bestCount = -1;
  for (const [proto, count] of counts.entries()) {
    const weight = weights.get(proto) ?? 0;
    if (weight > bestWeight || (weight === bestWeight && count > bestCount)) {
      best = proto;
      bestWeight = weight;
      bestCount = count;
    }
  }
  return best;
}

function pickClusterHealth(items: ReadonlyArray<{ health: string | null }>): string | null {
  let anyBlocked = false;
  let allBlocked = items.length > 0;
  let anyActive = false;
  for (let i = 0; i < items.length; i += 1) {
    const h = items[i].health;
    if (h === 'blocked') {
      anyBlocked = true;
    } else {
      allBlocked = false;
    }
    if (h === 'active' || h === 'connected') {
      anyActive = true;
    }
  }
  if (allBlocked) return 'blocked';
  if (anyActive) return 'active';
  if (anyBlocked) return 'blocked';
  return items[0]?.health ?? null;
}

function makeUniqueKey(baseKey: string, usedKeys: Set<string>): string {
  if (!usedKeys.has(baseKey)) {
    usedKeys.add(baseKey);
    return baseKey;
  }
  let suffix = 2;
  while (usedKeys.has(`${baseKey}#${suffix}`)) {
    suffix += 1;
  }
  const unique = `${baseKey}#${suffix}`;
  usedKeys.add(unique);
  return unique;
}

function itemToDiagramNode(
  item: TopologyNodeItem,
  clusterId: string | null,
  dims: CardDimensions,
  usedKeys: Set<string>,
): DiagramNode {
  const key = makeUniqueKey(`${item.relation}:${item.kind}:${item.hostId}:${item.id}`, usedKeys);
  return {
    key,
    relation: item.relation,
    kind: item.kind,
    label: item.label,
    sublabel: item.sublabel,
    bytesPerSec: item.bytesPerSec,
    protocol: item.protocol,
    health: item.health,
    clickable: item.clickable,
    targetNodeRef: item.targetNodeRef,
    subnetQuery: item.subnetQuery,
    ip: item.ip ?? null,
    hostname: item.hostname ?? null,
    pid: item.pid ?? null,
    activeConnections: item.activeConnections ?? null,
    isCluster: false,
    clusterId,
    clusterMemberCount: 0,
    clusterMembers: [],
    x: 0,
    y: 0,
    width: dims.nodeW,
    height: dims.nodeH,
  };
}

function prepareRelationUnits(
  items: TopologyNodeItem[],
  relation: TopologyRelation,
  collapsedClusterIds: ReadonlySet<string>,
  clusteringEnabled: boolean,
  dims: CardDimensions,
  usedKeys: Set<string>,
): PreparedRelation {
  if (items.length === 0) {
    return { units: [], clusters: [] };
  }

  const groupMap = new Map<string, TopologyNodeItem[]>();
  if (clusteringEnabled) {
    for (let i = 0; i < items.length; i += 1) {
      const groupKey = items[i].clusterGroup?.trim();
      if (!groupKey) continue;
      let list = groupMap.get(groupKey);
      if (!list) {
        list = [];
        groupMap.set(groupKey, list);
      }
      list.push(items[i]);
    }
  }

  const units: LayoutUnit[] = [];
  const clusters: DiagramClusterSummary[] = [];
  const emittedGroups = new Set<string>();

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    const groupKey = clusteringEnabled ? item.clusterGroup?.trim() : undefined;
    const groupItems = groupKey ? groupMap.get(groupKey) : undefined;

    if (groupKey && groupItems && groupItems.length >= 2) {
      if (emittedGroups.has(groupKey)) continue;
      emittedGroups.add(groupKey);

      const clusterId = `${relation}:${groupKey}`;
      const collapsed = collapsedClusterIds.has(clusterId);
      const totalBytes = groupItems.reduce((sum, m) => sum + m.bytesPerSec, 0);
      const dominantProto = pickDominantProtocol(groupItems);

      clusters.push({
        clusterId,
        relation,
        label: groupKey,
        memberCount: groupItems.length,
        bytesPerSec: totalBytes,
        protocol: dominantProto,
        collapsed,
      });

      if (collapsed) {
        const sharedSubnet =
          groupItems.every((m) => m.subnetQuery && m.subnetQuery === groupItems[0].subnetQuery)
            ? (groupItems[0].subnetQuery ?? null)
            : null;
        const clusterMeta = buildClusterMetadata(groupItems);
        const clusterNode: DiagramNode = {
          key: makeUniqueKey(`cluster:${clusterId}`, usedKeys),
          relation,
          kind: 'cluster',
          label: groupKey,
          sublabel: `+${groupItems.length}개 노드 그룹`,
          bytesPerSec: totalBytes,
          protocol: dominantProto,
          health: pickClusterHealth(groupItems),
          clickable: true,
          targetNodeRef: null,
          subnetQuery: sharedSubnet,
          ip: null,
          hostname: null,
          pid: null,
          activeConnections: null,
          isCluster: true,
          clusterId,
          clusterMemberCount: groupItems.length,
          clusterMembers: groupItems.slice(0, 8).map((m) => m.label),
          ...clusterMeta,
          x: 0,
          y: 0,
          width: dims.clusterW,
          height: dims.clusterH,
        };
        units.push({
          kind: 'single',
          clusterId,
          clusterLabel: groupKey,
          clusterBytesPerSec: totalBytes,
          nodes: [clusterNode],
        });
      } else {
        units.push({
          kind: 'cluster-expanded',
          clusterId,
          clusterLabel: groupKey,
          clusterBytesPerSec: totalBytes,
          nodes: groupItems.map((m) => itemToDiagramNode(m, clusterId, dims, usedKeys)),
        });
      }
    } else {
      units.push({
        kind: 'single',
        clusterId: null,
        clusterLabel: item.label,
        clusterBytesPerSec: item.bytesPerSec,
        nodes: [itemToDiagramNode(item, null, dims, usedKeys)],
      });
    }
  }

  return { units, clusters };
}

interface PlacedBlock {
  unit: LayoutUnit;
  relation: TopologyRelation;
  /** Width of the whole block (including hull padding if expanded cluster). */
  width: number;
  /** Height of the whole block (including hull padding if expanded cluster). */
  height: number;
  /** Relative node centers from the block's top-left corner `(0, 0)`. */
  relPositions: Array<{ x: number; y: number }>;
  /** Top-left X when placed in world space. */
  worldLeft: number;
  /** Top-left Y when placed in world space. */
  worldTop: number;
}

function buildBlock(
  unit: LayoutUnit,
  relation: TopologyRelation,
  maxCols: number,
  dims: CardDimensions,
): PlacedBlock {
  if (unit.kind === 'single') {
    const node = unit.nodes[0];
    return {
      unit,
      relation,
      width: node.width,
      height: node.height,
      relPositions: [{ x: node.width / 2, y: node.height / 2 }],
      worldLeft: 0,
      worldTop: 0,
    };
  }

  const count = unit.nodes.length;
  const cols = Math.max(1, Math.min(maxCols, count));
  const rows = Math.ceil(count / cols);
  const nodeW = unit.nodes[0].width;
  const nodeH = unit.nodes[0].height;
  const innerGapX = Math.max(12, dims.gapX - 4);
  const innerGapY = Math.max(12, dims.gapY - 6);

  const contentW = cols * nodeW + (cols - 1) * innerGapX;
  const contentH = rows * nodeH + (rows - 1) * innerGapY;

  const relPositions: Array<{ x: number; y: number }> = [];
  for (let i = 0; i < count; i += 1) {
    const row = Math.floor(i / cols);
    const col = i % cols;
    const itemsInRow = row === rows - 1 ? count - row * cols : cols;
    const rowW = itemsInRow * nodeW + (itemsInRow - 1) * innerGapX;
    const rowOffsetX = (contentW - rowW) / 2;

    relPositions.push({
      x: HULL_PAD_X + rowOffsetX + col * (nodeW + innerGapX) + nodeW / 2,
      y: HULL_PAD_TOP + row * (nodeH + innerGapY) + nodeH / 2,
    });
  }

  return {
    unit,
    relation,
    width: contentW + HULL_PAD_X * 2,
    height: contentH + HULL_PAD_TOP + HULL_PAD_BOTTOM,
    relPositions,
    worldLeft: 0,
    worldTop: 0,
  };
}

function commitBlock(block: PlacedBlock, hullsOut: DiagramClusterHull[]): void {
  for (let i = 0; i < block.unit.nodes.length; i += 1) {
    const node = block.unit.nodes[i];
    const rel = block.relPositions[i];
    node.x = block.worldLeft + rel.x;
    node.y = block.worldTop + rel.y;
  }
  if (block.unit.kind === 'cluster-expanded' && block.unit.clusterId) {
    hullsOut.push({
      clusterId: block.unit.clusterId,
      relation: block.relation,
      label: block.unit.clusterLabel,
      memberCount: block.unit.nodes.length,
      bytesPerSec: block.unit.clusterBytesPerSec,
      color: RELATION_COLORS[block.relation],
      x: block.worldLeft,
      y: block.worldTop,
      width: block.width,
      height: block.height,
    });
  }
}

function packBlocksIntoRows(
  blocks: PlacedBlock[],
  maxRowWidth: number,
  maxBlocksPerRow: number,
  gapX: number,
): PlacedBlock[][] {
  if (blocks.length === 0) return [];
  const rows: PlacedBlock[][] = [];
  let currentRow: PlacedBlock[] = [];
  let currentWidth = 0;
  let currentCardCount = 0;

  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i];
    const blockCards = block.unit.kind === 'single' ? 1 : Math.min(3, block.unit.nodes.length);
    const addedWidth = currentRow.length === 0 ? block.width : gapX + block.width;

    if (
      currentRow.length > 0 &&
      (currentWidth + addedWidth > maxRowWidth || currentCardCount + blockCards > maxBlocksPerRow)
    ) {
      rows.push(currentRow);
      currentRow = [block];
      currentWidth = block.width;
      currentCardCount = blockCards;
    } else {
      currentRow.push(block);
      currentWidth += addedWidth;
      currentCardCount += blockCards;
    }
  }
  if (currentRow.length > 0) {
    rows.push(currentRow);
  }
  return rows;
}

function placeTierRows(
  rows: PlacedBlock[][],
  anchorY: number,
  direction: 'up' | 'down',
  gapX: number,
  gapY: number,
  hullsOut: DiagramClusterHull[],
): void {
  if (rows.length === 0) return;

  const rowHeights = rows.map((row) => Math.max(...row.map((b) => b.height)));
  const rowWidths = rows.map(
    (row) => row.reduce((sum, b) => sum + b.width, 0) + Math.max(0, row.length - 1) * gapX,
  );

  // Order rows so row 0 is closest to the anchor if going up, or top if going down.
  let cursorY = anchorY;
  for (let r = 0; r < rows.length; r += 1) {
    const rowIdx = direction === 'up' ? rows.length - 1 - r : r;
    const row = rows[rowIdx];
    const rowH = rowHeights[rowIdx];
    const rowW = rowWidths[rowIdx];

    const rowTop = direction === 'up' ? cursorY - rowH : cursorY;
    let cursorX = -rowW / 2;

    for (let c = 0; c < row.length; c += 1) {
      const block = row[c];
      block.worldLeft = cursorX;
      block.worldTop = rowTop + (rowH - block.height) / 2;
      commitBlock(block, hullsOut);
      cursorX += block.width + gapX;
    }

    cursorY = direction === 'up' ? rowTop - gapY : rowTop + rowH + gapY;
  }
}

function placeSiblingColumns(
  blocks: PlacedBlock[],
  side: 'left' | 'right',
  innerEdgeX: number,
  gapX: number,
  gapY: number,
  hullsOut: DiagramClusterHull[],
): { minY: number; maxY: number } {
  if (blocks.length === 0) {
    return { minY: 0, maxY: 0 };
  }

  const maxPerCol = 3;
  const cols: PlacedBlock[][] = [];
  for (let i = 0; i < blocks.length; i += maxPerCol) {
    cols.push(blocks.slice(i, i + maxPerCol));
  }

  let cursorX = innerEdgeX;
  let globalMinY = Number.POSITIVE_INFINITY;
  let globalMaxY = Number.NEGATIVE_INFINITY;

  for (let c = 0; c < cols.length; c += 1) {
    const col = cols[c];
    const colW = Math.max(...col.map((b) => b.width));
    const colH = col.reduce((sum, b) => sum + b.height, 0) + Math.max(0, col.length - 1) * gapY;
    const colLeft = side === 'right' ? cursorX : cursorX - colW;

    let cursorY = -colH / 2;
    for (let r = 0; r < col.length; r += 1) {
      const block = col[r];
      block.worldLeft = colLeft + (side === 'right' ? 0 : colW - block.width);
      block.worldTop = cursorY;
      commitBlock(block, hullsOut);
      globalMinY = Math.min(globalMinY, block.worldTop);
      globalMaxY = Math.max(globalMaxY, block.worldTop + block.height);
      cursorY += block.height + gapY;
    }

    cursorX = side === 'right' ? colLeft + colW + gapX : colLeft - gapX;
  }

  return { minY: globalMinY, maxY: globalMaxY };
}

function layoutHierarchical(
  currentNode: DiagramNode,
  parentsPrep: PreparedRelation,
  siblingsPrep: PreparedRelation,
  childrenPrep: PreparedRelation,
  dims: CardDimensions,
): { nodes: DiagramNode[]; hulls: DiagramClusterHull[] } {
  const hulls: DiagramClusterHull[] = [];
  currentNode.x = 0;
  currentNode.y = 0;

  // 1. Place Siblings flanking left and right of Current around y = 0.
  const siblingBlocks = siblingsPrep.units.map((u) => buildBlock(u, 'sibling', 2, dims));
  const rightBlocks: PlacedBlock[] = [];
  const leftBlocks: PlacedBlock[] = [];
  for (let i = 0; i < siblingBlocks.length; i += 1) {
    if (i % 2 === 0) {
      rightBlocks.push(siblingBlocks[i]);
    } else {
      leftBlocks.push(siblingBlocks[i]);
    }
  }

  const rightSpan = placeSiblingColumns(
    rightBlocks,
    'right',
    dims.currentW / 2 + dims.tierGapX,
    dims.gapX,
    dims.gapY,
    hulls,
  );
  const leftSpan = placeSiblingColumns(
    leftBlocks,
    'left',
    -(dims.currentW / 2 + dims.tierGapX),
    dims.gapX,
    dims.gapY,
    hulls,
  );

  const middleMinY = Math.min(-currentNode.height / 2, rightSpan.minY, leftSpan.minY);
  const middleMaxY = Math.max(currentNode.height / 2, rightSpan.maxY, leftSpan.maxY);

  // 2. Place Parents in top tier (strictly above Current + Siblings).
  const parentBlocks = parentsPrep.units.map((u) => buildBlock(u, 'parent', 3, dims));
  const parentMaxRowW = 5 * dims.nodeW + 4 * dims.gapX + HULL_PAD_X * 2;
  const parentRows = packBlocksIntoRows(parentBlocks, parentMaxRowW, 5, dims.gapX);
  placeTierRows(parentRows, middleMinY - dims.tierGapY, 'up', dims.gapX, dims.gapY, hulls);

  // 3. Place Children in bottom tier (strictly below Current + Siblings).
  const childBlocks = childrenPrep.units.map((u) => buildBlock(u, 'child', 3, dims));
  const childMaxRowW = 6 * dims.nodeW + 5 * dims.gapX + HULL_PAD_X * 2;
  const childRows = packBlocksIntoRows(childBlocks, childMaxRowW, 6, dims.gapX);
  placeTierRows(childRows, middleMaxY + dims.tierGapY, 'down', dims.gapX, dims.gapY, hulls);

  const nodes: DiagramNode[] = [
    currentNode,
    ...parentsPrep.units.flatMap((u) => u.nodes),
    ...siblingsPrep.units.flatMap((u) => u.nodes),
    ...childrenPrep.units.flatMap((u) => u.nodes),
  ];

  return { nodes, hulls };
}

interface RadialEntry {
  node: DiagramNode;
  angle: number;
  ring: number;
}

function splitUnitsIntoTwoRings(units: LayoutUnit[]): [DiagramNode[], DiagramNode[]] {
  const totalNodes = units.reduce((sum, u) => sum + u.nodes.length, 0);
  if (totalNodes <= 7) {
    return [units.flatMap((u) => u.nodes), []];
  }

  const targetInner = Math.ceil(totalNodes * 0.45);
  const inner: DiagramNode[] = [];
  const outer: DiagramNode[] = [];

  for (let i = 0; i < units.length; i += 1) {
    const uNodes = units[i].nodes;
    if (uNodes.length > 7) {
      // Oversized single expanded cluster: split smoothly across both rings.
      for (let j = 0; j < uNodes.length; j += 1) {
        if (inner.length < targetInner) {
          inner.push(uNodes[j]);
        } else {
          outer.push(uNodes[j]);
        }
      }
    } else if (inner.length < targetInner && inner.length + uNodes.length <= targetInner + 2) {
      inner.push(...uNodes);
    } else {
      outer.push(...uNodes);
    }
  }

  if (inner.length === 0 && outer.length > 0) {
    const half = Math.ceil(outer.length / 2);
    return [outer.slice(0, half), outer.slice(half)];
  }
  return [inner, outer];
}

function distributeArcAngles(
  count: number,
  centerAngle: number,
  maxHalfSpan: number,
  stepAngle: number,
  stagger = false,
): number[] {
  if (count <= 0) return [];
  if (count === 1) {
    return [stagger ? centerAngle + stepAngle * 0.35 : centerAngle];
  }
  const halfSpan = Math.min(maxHalfSpan, (stepAngle * (count - 1)) / 2);
  const angles: number[] = [];
  for (let i = 0; i < count; i += 1) {
    const t = count === 1 ? 0.5 : i / (count - 1);
    angles.push(centerAngle - halfSpan + t * halfSpan * 2);
  }
  return angles;
}

function computeMinimumRingRadius(
  angles: number[],
  nodes: DiagramNode[],
  baseRadius: number,
  gap: number,
): number {
  if (angles.length <= 1) return baseRadius;
  let minDelta = Math.PI * 2;
  for (let i = 1; i < angles.length; i += 1) {
    minDelta = Math.min(minDelta, Math.abs(angles[i] - angles[i - 1]));
  }
  if (minDelta <= 0.01) return baseRadius + 140;

  // Estimate maximum card chord required along the arc tangent.
  let maxNeeded = 0;
  for (let i = 0; i < nodes.length; i += 1) {
    const angle = angles[i];
    const tangentX = Math.abs(-Math.sin(angle));
    const tangentY = Math.abs(Math.cos(angle));
    const projSize =
      tangentX * (nodes[i].width + gap) + tangentY * (nodes[i].height + gap);
    maxNeeded = Math.max(maxNeeded, projSize);
  }
  const chordDenominator = 2 * Math.sin(minDelta / 2);
  const requiredRadius = chordDenominator > 0.05 ? maxNeeded / chordDenominator : baseRadius;
  return Math.max(baseRadius, requiredRadius);
}

function placeArcSector(
  units: LayoutUnit[],
  centerAngle: number,
  maxHalfSpan: number,
  stepAngle: number,
  baseInnerRadius: number,
  ringStep: number,
  gap: number,
): RadialEntry[] {
  const [innerNodes, outerNodes] = splitUnitsIntoTwoRings(units);
  const innerAngles = distributeArcAngles(innerNodes.length, centerAngle, maxHalfSpan, stepAngle);
  const innerR = computeMinimumRingRadius(innerAngles, innerNodes, baseInnerRadius, gap);

  const entries: RadialEntry[] = [];
  for (let i = 0; i < innerNodes.length; i += 1) {
    const angle = innerAngles[i];
    innerNodes[i].x = Math.cos(angle) * innerR;
    innerNodes[i].y = Math.sin(angle) * innerR;
    entries.push({ node: innerNodes[i], angle, ring: 0 });
  }

  if (outerNodes.length > 0) {
    const outerAngles = distributeArcAngles(
      outerNodes.length,
      centerAngle,
      Math.min(Math.PI * 0.44, maxHalfSpan + 0.14),
      stepAngle * 0.9,
      outerNodes.length === innerNodes.length,
    );
    const outerR = computeMinimumRingRadius(
      outerAngles,
      outerNodes,
      innerR + ringStep,
      gap,
    );
    for (let i = 0; i < outerNodes.length; i += 1) {
      const angle = outerAngles[i];
      outerNodes[i].x = Math.cos(angle) * outerR;
      outerNodes[i].y = Math.sin(angle) * outerR;
      entries.push({ node: outerNodes[i], angle, ring: 1 });
    }
  }

  return entries;
}

function resolveRadialOverlaps(
  currentNode: DiagramNode,
  entries: RadialEntry[],
  padX: number,
  padY: number,
): void {
  const all = [currentNode, ...entries.map((e) => e.node)];
  const entryByNode = new Map<DiagramNode, RadialEntry>();
  for (let i = 0; i < entries.length; i += 1) {
    entryByNode.set(entries[i].node, entries[i]);
  }

  for (let iter = 0; iter < 48; iter += 1) {
    let moved = false;
    for (let i = 0; i < all.length; i += 1) {
      for (let j = i + 1; j < all.length; j += 1) {
        const a = all[i];
        const b = all[j];
        const extraClusterPadX =
          a.clusterId !== b.clusterId && (a.clusterId !== null || b.clusterId !== null)
            ? HULL_PAD_X + 6
            : 0;
        const extraClusterPadY =
          a.clusterId !== b.clusterId && (a.clusterId !== null || b.clusterId !== null)
            ? HULL_PAD_TOP + 6
            : 0;
        const reqX = (a.width + b.width) / 2 + padX + extraClusterPadX;
        const reqY = (a.height + b.height) / 2 + padY + extraClusterPadY;
        const dx = Math.abs(a.x - b.x);
        const dy = Math.abs(a.y - b.y);
        if (dx < reqX && dy < reqY) {
          const overlapX = reqX - dx;
          const overlapY = reqY - dy;
          const pushDist = Math.min(overlapX, overlapY) + 10;

          // Never move Current (index 0); otherwise push whichever is farther from origin.
          const distA = a === currentNode ? -1 : a.x * a.x + a.y * a.y;
          const distB = b === currentNode ? -1 : b.x * b.x + b.y * b.y;
          const target = distB >= distA ? b : a;
          const entry = entryByNode.get(target);
          const angle = entry ? entry.angle : Math.atan2(target.y, target.x);
          target.x += Math.cos(angle) * pushDist;
          target.y += Math.sin(angle) * pushDist;
          moved = true;
        }
      }
    }
    if (!moved) break;
  }
}

function layoutRadial(
  currentNode: DiagramNode,
  parentsPrep: PreparedRelation,
  siblingsPrep: PreparedRelation,
  childrenPrep: PreparedRelation,
  dims: CardDimensions,
): { nodes: DiagramNode[]; hulls: DiagramClusterHull[] } {
  currentNode.x = 0;
  currentNode.y = 0;

  const baseR = dims.nodeH === 56 ? 190 : 230;
  const sideBaseR = dims.nodeW === 152 ? 235 : 280;
  const ringStep = dims.nodeH + HULL_PAD_TOP + HULL_PAD_BOTTOM + (dims.nodeH === 56 ? 34 : 46);
  const gap = dims.gapX;

  const parentEntries = placeArcSector(
    parentsPrep.units,
    -Math.PI / 2,
    Math.PI * 0.34,
    0.34,
    baseR,
    ringStep,
    gap,
  );

  const childEntries = placeArcSector(
    childrenPrep.units,
    Math.PI / 2,
    Math.PI * 0.36,
    0.32,
    baseR + 10,
    ringStep,
    gap,
  );

  // Split sibling units across right (0) and left (PI) flanks without breaking clusters.
  const rightUnits: LayoutUnit[] = [];
  const leftUnits: LayoutUnit[] = [];
  let rightCount = 0;
  let leftCount = 0;
  for (let i = 0; i < siblingsPrep.units.length; i += 1) {
    const unit = siblingsPrep.units[i];
    if (rightCount <= leftCount) {
      rightUnits.push(unit);
      rightCount += unit.nodes.length;
    } else {
      leftUnits.push(unit);
      leftCount += unit.nodes.length;
    }
  }

  const rightEntries = placeArcSector(
    rightUnits,
    0,
    Math.PI * 0.14,
    0.22,
    sideBaseR,
    dims.nodeW + gap + 24,
    gap,
  );
  const leftEntries = placeArcSector(
    leftUnits,
    Math.PI,
    Math.PI * 0.14,
    0.22,
    sideBaseR,
    dims.nodeW + gap + 24,
    gap,
  );

  const allEntries = [...parentEntries, ...rightEntries, ...leftEntries, ...childEntries];
  resolveRadialOverlaps(currentNode, allEntries, Math.max(16, dims.gapX - 2), Math.max(14, dims.gapY - 4));

  const nodes: DiagramNode[] = [currentNode, ...allEntries.map((e) => e.node)];

  // Build cluster hulls around expanded cluster members in radial space.
  const hulls: DiagramClusterHull[] = [];
  collectExpandedHulls(parentsPrep, 'parent', hulls);
  collectExpandedHulls(siblingsPrep, 'sibling', hulls);
  collectExpandedHulls(childrenPrep, 'child', hulls);

  return { nodes, hulls };
}

function collectExpandedHulls(
  prep: PreparedRelation,
  relation: TopologyRelation,
  hullsOut: DiagramClusterHull[],
): void {
  for (let i = 0; i < prep.units.length; i += 1) {
    const unit = prep.units[i];
    if (unit.kind !== 'cluster-expanded' || !unit.clusterId || unit.nodes.length === 0) continue;
    let minX = Number.POSITIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;
    for (let j = 0; j < unit.nodes.length; j += 1) {
      const n = unit.nodes[j];
      minX = Math.min(minX, n.x - n.width / 2);
      minY = Math.min(minY, n.y - n.height / 2);
      maxX = Math.max(maxX, n.x + n.width / 2);
      maxY = Math.max(maxY, n.y + n.height / 2);
    }
    hullsOut.push({
      clusterId: unit.clusterId,
      relation,
      label: unit.clusterLabel,
      memberCount: unit.nodes.length,
      bytesPerSec: unit.clusterBytesPerSec,
      color: RELATION_COLORS[relation],
      x: minX - HULL_PAD_X,
      y: minY - HULL_PAD_TOP,
      width: maxX - minX + HULL_PAD_X * 2,
      height: maxY - minY + HULL_PAD_TOP + HULL_PAD_BOTTOM,
    });
  }
}

function computeStrokeWidth(bytesPerSec: number): number {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return 1.5;
  const norm = Math.min(1, Math.max(0, Math.log10(Math.max(10, bytesPerSec)) - 1) / 6.5);
  return Number((1.75 + norm * (4.8 - 1.75)).toFixed(2));
}

function computeFlowDuration(bytesPerSec: number): number {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return 0;
  const norm = Math.min(1, Math.max(0, Math.log10(Math.max(10, bytesPerSec)) - 1) / 6.5);
  return Number((3.2 - norm * (3.2 - 0.75)).toFixed(2));
}

function cubicMidpoint(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  x3: number,
  y3: number,
): { x: number; y: number } {
  return {
    x: Number((0.125 * x0 + 0.375 * x1 + 0.375 * x2 + 0.125 * x3).toFixed(1)),
    y: Number((0.125 * y0 + 0.375 * y1 + 0.375 * y2 + 0.125 * y3).toFixed(1)),
  };
}

function rectBoundaryAnchor(
  from: DiagramNode,
  towardX: number,
  towardY: number,
): { x: number; y: number } {
  const dx = towardX - from.x;
  const dy = towardY - from.y;
  if (Math.abs(dx) < 0.001 && Math.abs(dy) < 0.001) {
    return { x: from.x, y: from.y };
  }
  const halfW = from.width / 2;
  const halfH = from.height / 2;
  const scaleX = Math.abs(dx) > 0.001 ? halfW / Math.abs(dx) : Number.POSITIVE_INFINITY;
  const scaleY = Math.abs(dy) > 0.001 ? halfH / Math.abs(dy) : Number.POSITIVE_INFINITY;
  const t = Math.min(scaleX, scaleY);
  return {
    x: Number((from.x + dx * t).toFixed(1)),
    y: Number((from.y + dy * t).toFixed(1)),
  };
}

function buildHorizontalEdgeGeometry(
  from: DiagramNode,
  to: DiagramNode,
  leftToRightOnly = false,
): { pathD: string; labelX: number; labelY: number } {
  const onRight = leftToRightOnly ? true : to.x >= from.x;
  const sx = onRight ? from.x + from.width / 2 : from.x - from.width / 2;
  const sy = from.y;
  const ex = onRight ? to.x - to.width / 2 : to.x + to.width / 2;
  const ey = to.y;
  const midX = sx + (ex - sx) * 0.5;
  const mid = cubicMidpoint(sx, sy, midX, sy, midX, ey, ex, ey);
  return {
    pathD: `M ${sx.toFixed(1)} ${sy.toFixed(1)} C ${midX.toFixed(1)} ${sy.toFixed(1)}, ${midX.toFixed(1)} ${ey.toFixed(1)}, ${ex.toFixed(1)} ${ey.toFixed(1)}`,
    labelX: mid.x,
    labelY: mid.y,
  };
}

function buildRadialEdgeGeometry(
  from: DiagramNode,
  to: DiagramNode,
  relation: TopologyRelation,
): { pathD: string; labelX: number; labelY: number } {
  const start = rectBoundaryAnchor(from, to.x, to.y);
  const end = rectBoundaryAnchor(to, from.x, from.y);
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const len = Math.hypot(dx, dy) || 1;
  const perpX = -dy / len;
  const perpY = dx / len;
  const curveOffset = Math.min(34, len * 0.14) * (relation === 'sibling' ? -1 : 1);

  const c1x = start.x + dx * 0.35 + perpX * curveOffset;
  const c1y = start.y + dy * 0.35 + perpY * curveOffset;
  const c2x = start.x + dx * 0.65 + perpX * curveOffset;
  const c2y = start.y + dy * 0.65 + perpY * curveOffset;
  const mid = cubicMidpoint(start.x, start.y, c1x, c1y, c2x, c2y, end.x, end.y);

  return {
    pathD: `M ${start.x.toFixed(1)} ${start.y.toFixed(1)} C ${c1x.toFixed(1)} ${c1y.toFixed(1)}, ${c2x.toFixed(1)} ${c2y.toFixed(1)}, ${end.x.toFixed(1)} ${end.y.toFixed(1)}`,
    labelX: mid.x,
    labelY: mid.y,
  };
}

function buildEdgeGeometry(
  from: DiagramNode,
  to: DiagramNode,
  relation: TopologyRelation,
  layoutMode: DiagramLayoutMode,
): { pathD: string; labelX: number; labelY: number } {
  if (layoutMode === 'hierarchical') {
    if (relation === 'parent' || relation === 'child') {
      const sx = from.x;
      const sy = from.y + from.height / 2;
      const ex = to.x;
      const ey = to.y - to.height / 2;
      const midY = sy + (ey - sy) * 0.5;
      const mid = cubicMidpoint(sx, sy, sx, midY, ex, midY, ex, ey);
      return {
        pathD: `M ${sx.toFixed(1)} ${sy.toFixed(1)} C ${sx.toFixed(1)} ${midY.toFixed(1)}, ${ex.toFixed(1)} ${midY.toFixed(1)}, ${ex.toFixed(1)} ${ey.toFixed(1)}`,
        labelX: mid.x,
        labelY: mid.y,
      };
    }

    // Sibling: horizontal port anchor between Current and Sibling.
    return buildHorizontalEdgeGeometry(from, to);
  }

  return buildRadialEdgeGeometry(from, to, relation);
}

function buildEdges(
  currentNode: DiagramNode,
  nodes: DiagramNode[],
  layoutMode: DiagramLayoutMode,
): DiagramEdge[] {
  const edges: DiagramEdge[] = [];
  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i];
    if (node === currentNode || node.relation === 'current') continue;

    const relation = node.relation;
    const from = relation === 'parent' ? node : currentNode;
    const to = relation === 'parent' ? currentNode : node;
    const geom = buildEdgeGeometry(from, to, relation, layoutMode);

    edges.push({
      key: `edge:${from.key}->${to.key}`,
      fromKey: from.key,
      toKey: to.key,
      relation,
      color: RELATION_COLORS[relation],
      bytesPerSec: node.bytesPerSec,
      protocol: node.protocol,
      strokeWidth: computeStrokeWidth(node.bytesPerSec),
      flowDurationSec: computeFlowDuration(node.bytesPerSec),
      dashed: relation === 'sibling' || node.bytesPerSec <= 0,
      pathD: geom.pathD,
      labelX: geom.labelX,
      labelY: geom.labelY,
    });
  }
  return edges;
}

function computeUnionBounds(
  nodes: DiagramNode[],
  hulls: DiagramClusterHull[],
): DiagramBounds {
  if (nodes.length === 0 && hulls.length === 0) {
    return { ...DEFAULT_EMPTY_BOUNDS };
  }

  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;

  for (let i = 0; i < nodes.length; i += 1) {
    const n = nodes[i];
    minX = Math.min(minX, n.x - n.width / 2);
    minY = Math.min(minY, n.y - n.height / 2);
    maxX = Math.max(maxX, n.x + n.width / 2);
    maxY = Math.max(maxY, n.y + n.height / 2);
  }

  for (let i = 0; i < hulls.length; i += 1) {
    const h = hulls[i];
    minX = Math.min(minX, h.x);
    minY = Math.min(minY, h.y);
    maxX = Math.max(maxX, h.x + h.width);
    maxY = Math.max(maxY, h.y + h.height);
  }

  minX = Math.floor(minX - BOUNDS_PADDING);
  minY = Math.floor(minY - BOUNDS_PADDING);
  maxX = Math.ceil(maxX + BOUNDS_PADDING);
  maxY = Math.ceil(maxY + BOUNDS_PADDING);

  return {
    minX,
    minY,
    maxX,
    maxY,
    width: Math.max(1, maxX - minX),
    height: Math.max(1, maxY - minY),
  };
}

/**
 * Computes deterministic node positions, cluster hulls, curved Bezier edges,
 * and bounding box for the interactive SVG topology diagram.
 */
export function computeTopologyDiagramLayout(
  options: ComputeTopologyDiagramLayoutOptions,
): TopologyDiagramLayoutResult {
  const {
    graph,
    layoutMode,
    collapsedClusterIds,
    clusteringEnabled = true,
    compact = false,
    stickyOrderMap,
  } = options;

  if (!graph.current) {
    return {
      nodes: [],
      edges: [],
      hulls: [],
      clusters: [],
      bounds: { ...DEFAULT_EMPTY_BOUNDS },
    };
  }

  const dims = getCardDimensions(compact);
  const usedKeys = new Set<string>();
  const cur = graph.current;
  const currentNode: DiagramNode = {
    key: makeUniqueKey(`current:${cur.kind}:${cur.hostId}:${cur.id}`, usedKeys),
    relation: 'current',
    kind: cur.kind,
    label: cur.label,
    sublabel: cur.sublabel,
    bytesPerSec: cur.bytesPerSec,
    protocol: cur.protocol,
    health: cur.health,
    clickable: cur.clickable,
    targetNodeRef: cur.targetNodeRef,
    subnetQuery: cur.subnetQuery,
    ip: cur.ip ?? null,
    hostname: cur.hostname ?? null,
    pid: cur.pid ?? null,
    activeConnections: cur.activeConnections ?? null,
    isCluster: false,
    clusterId: null,
    clusterMemberCount: 0,
    clusterMembers: [],
    x: 0,
    y: 0,
    width: dims.currentW,
    height: dims.currentH,
  };

  const orderedParents = applyStickyOrdering(
    graph.parents,
    (item) => `parent:${item.kind}:${item.hostId}:${item.id}`,
    stickyOrderMap,
  );
  const orderedSiblings = applyStickyOrdering(
    graph.siblings,
    (item) => `sibling:${item.kind}:${item.hostId}:${item.id}`,
    stickyOrderMap,
  );
  const orderedChildren = applyStickyOrdering(
    graph.children,
    (item) => `child:${item.kind}:${item.hostId}:${item.id}`,
    stickyOrderMap,
  );

  const parentsPrep = prepareRelationUnits(
    orderedParents,
    'parent',
    collapsedClusterIds,
    clusteringEnabled,
    dims,
    usedKeys,
  );
  const siblingsPrep = prepareRelationUnits(
    orderedSiblings,
    'sibling',
    collapsedClusterIds,
    clusteringEnabled,
    dims,
    usedKeys,
  );
  const childrenPrep = prepareRelationUnits(
    orderedChildren,
    'child',
    collapsedClusterIds,
    clusteringEnabled,
    dims,
    usedKeys,
  );

  const clusters: DiagramClusterSummary[] = [
    ...parentsPrep.clusters,
    ...siblingsPrep.clusters,
    ...childrenPrep.clusters,
  ];

  const { nodes, hulls } =
    layoutMode === 'radial'
      ? layoutRadial(currentNode, parentsPrep, siblingsPrep, childrenPrep, dims)
      : layoutHierarchical(currentNode, parentsPrep, siblingsPrep, childrenPrep, dims);

  const edges = buildEdges(currentNode, nodes, layoutMode);
  const bounds = computeUnionBounds(nodes, hulls);

  return {
    nodes,
    edges,
    hulls,
    clusters,
    bounds,
  };
}

function fullNodeToDiagramNode(
  fullNode: FullTopologyNode,
  relation: 'current' | TopologyRelation,
  clusterId: string | null,
  dims: CardDimensions,
  usedKeys: Set<string>,
): DiagramNode {
  const isCore = fullNode.tier === 1;
  return {
    key: makeUniqueKey(fullNode.key, usedKeys),
    relation,
    kind: fullNode.kind,
    label: fullNode.label,
    sublabel: fullNode.sublabel,
    bytesPerSec: fullNode.bytesPerSec,
    protocol: fullNode.protocol,
    health: fullNode.health,
    clickable: fullNode.clickable,
    targetNodeRef: fullNode.targetNodeRef,
    subnetQuery: fullNode.subnetQuery,
    ip: fullNode.ip,
    hostname: fullNode.hostname,
    pid: fullNode.pid,
    activeConnections: fullNode.activeConnections,
    isCluster: false,
    clusterId,
    clusterMemberCount: 0,
    clusterMembers: [],
    tier: fullNode.tier,
    isSelected: fullNode.isSelected,
    x: 0,
    y: 0,
    width: isCore ? dims.currentW : dims.nodeW,
    height: isCore ? dims.currentH : dims.nodeH,
  };
}

interface FullTier3Unit extends LayoutUnit {
  sourceKeys: string[];
}

interface PreparedFullTier3 {
  units: FullTier3Unit[];
  clusters: DiagramClusterSummary[];
  nodeByFullKey: Map<string, DiagramNode>;
}

function prepareFullTier3Units(
  items: FullTopologyNode[],
  collapsedClusterIds: ReadonlySet<string>,
  clusteringEnabled: boolean,
  dims: CardDimensions,
  usedKeys: Set<string>,
): PreparedFullTier3 {
  const nodeByFullKey = new Map<string, DiagramNode>();
  if (items.length === 0) {
    return { units: [], clusters: [], nodeByFullKey };
  }

  const groupMap = new Map<string, FullTopologyNode[]>();
  if (clusteringEnabled) {
    for (let i = 0; i < items.length; i += 1) {
      const groupKey = items[i].clusterGroup?.trim();
      if (!groupKey) continue;
      let list = groupMap.get(groupKey);
      if (!list) {
        list = [];
        groupMap.set(groupKey, list);
      }
      list.push(items[i]);
    }
  }

  const units: FullTier3Unit[] = [];
  const clusters: DiagramClusterSummary[] = [];
  const emittedGroups = new Set<string>();

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    const groupKey = clusteringEnabled ? item.clusterGroup?.trim() : undefined;
    const groupItems = groupKey ? groupMap.get(groupKey) : undefined;

    if (groupKey && groupItems && groupItems.length >= 2) {
      if (emittedGroups.has(groupKey)) continue;
      emittedGroups.add(groupKey);

      const clusterId = `full:remote:${groupKey}`;
      const collapsed = collapsedClusterIds.has(clusterId);
      const totalBytes = groupItems.reduce((sum, m) => sum + m.bytesPerSec, 0);
      const dominantProto = pickDominantProtocol(groupItems);

      clusters.push({
        clusterId,
        relation: 'child',
        label: groupKey,
        memberCount: groupItems.length,
        bytesPerSec: totalBytes,
        protocol: dominantProto,
        collapsed,
      });

      if (collapsed) {
        const sharedSubnet =
          groupItems.every((m) => m.subnetQuery && m.subnetQuery === groupItems[0].subnetQuery)
            ? (groupItems[0].subnetQuery ?? null)
            : null;
        const clusterMeta = buildClusterMetadata(groupItems);
        const clusterNode: DiagramNode = {
          key: makeUniqueKey(`cluster:${clusterId}`, usedKeys),
          relation: 'child',
          kind: 'cluster',
          label: groupKey,
          sublabel: `+${groupItems.length}개 노드 그룹`,
          bytesPerSec: totalBytes,
          protocol: dominantProto,
          health: pickClusterHealth(groupItems),
          clickable: true,
          targetNodeRef: null,
          subnetQuery: sharedSubnet,
          ip: null,
          hostname: null,
          pid: null,
          activeConnections: null,
          isCluster: true,
          clusterId,
          clusterMemberCount: groupItems.length,
          clusterMembers: groupItems.slice(0, 8).map((m) => m.label),
          tier: 3,
          isSelected: groupItems.some((m) => m.isSelected),
          ...clusterMeta,
          x: 0,
          y: 0,
          width: dims.clusterW,
          height: dims.clusterH,
        };
        for (let j = 0; j < groupItems.length; j += 1) {
          nodeByFullKey.set(groupItems[j].key, clusterNode);
        }
        units.push({
          kind: 'single',
          clusterId,
          clusterLabel: groupKey,
          clusterBytesPerSec: totalBytes,
          nodes: [clusterNode],
          sourceKeys: groupItems.map((m) => m.key),
        });
      } else {
        const memberNodes = groupItems.map((m) => {
          const dNode = fullNodeToDiagramNode(m, 'child', clusterId, dims, usedKeys);
          nodeByFullKey.set(m.key, dNode);
          return dNode;
        });
        units.push({
          kind: 'cluster-expanded',
          clusterId,
          clusterLabel: groupKey,
          clusterBytesPerSec: totalBytes,
          nodes: memberNodes,
          sourceKeys: groupItems.map((m) => m.key),
        });
      }
    } else {
      const dNode = fullNodeToDiagramNode(item, 'child', null, dims, usedKeys);
      nodeByFullKey.set(item.key, dNode);
      units.push({
        kind: 'single',
        clusterId: null,
        clusterLabel: item.label,
        clusterBytesPerSec: item.bytesPerSec,
        nodes: [dNode],
        sourceKeys: [item.key],
      });
    }
  }

  return { units, clusters, nodeByFullKey };
}

function placeBlocksColumnCenteredY(
  blocks: PlacedBlock[],
  align: 'left-edge' | 'right-edge',
  edgeX: number,
  gapY: number,
  hullsOut: DiagramClusterHull[],
): { minX: number; maxX: number } {
  if (blocks.length === 0) {
    return { minX: edgeX, maxX: edgeX };
  }
  const totalH =
    blocks.reduce((sum, b) => sum + b.height, 0) + Math.max(0, blocks.length - 1) * gapY;
  let cursorY = -totalH / 2;
  let minX = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;

  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i];
    block.worldLeft = align === 'left-edge' ? edgeX : edgeX - block.width;
    block.worldTop = cursorY;
    commitBlock(block, hullsOut);
    minX = Math.min(minX, block.worldLeft);
    maxX = Math.max(maxX, block.worldLeft + block.width);
    cursorY += block.height + gapY;
  }

  return { minX, maxX };
}

function layoutFullHierarchical(
  tier0Nodes: DiagramNode[],
  coreNode: DiagramNode,
  tier2Nodes: DiagramNode[],
  tier3Prep: PreparedFullTier3,
  dims: CardDimensions,
): { nodes: DiagramNode[]; hulls: DiagramClusterHull[] } {
  const hulls: DiagramClusterHull[] = [];
  const colGapX = dims.tierGapX + 16;

  // Col 1: Core at (0, 0)
  coreNode.x = 0;
  coreNode.y = 0;

  // Col 0: Tier 0 centered at y = 0 left of Core
  const tier0Blocks: PlacedBlock[] = tier0Nodes.map((n) => ({
    unit: {
      kind: 'single',
      clusterId: null,
      clusterLabel: n.label,
      clusterBytesPerSec: n.bytesPerSec,
      nodes: [n],
    },
    relation: n.relation === 'sibling' ? 'sibling' : 'parent',
    width: n.width,
    height: n.height,
    relPositions: [{ x: n.width / 2, y: n.height / 2 }],
    worldLeft: 0,
    worldTop: 0,
  }));
  placeBlocksColumnCenteredY(
    tier0Blocks,
    'right-edge',
    -(dims.currentW / 2 + colGapX),
    dims.gapY,
    hulls,
  );

  // Col 2: Tier 2 processes stacked vertically centered at y = 0 right of Core
  const tier2LeftEdge = dims.currentW / 2 + colGapX;
  const tier2Blocks: PlacedBlock[] = tier2Nodes.map((n) => ({
    unit: {
      kind: 'single',
      clusterId: null,
      clusterLabel: n.label,
      clusterBytesPerSec: n.bytesPerSec,
      nodes: [n],
    },
    relation: 'child',
    width: n.width,
    height: n.height,
    relPositions: [{ x: n.width / 2, y: n.height / 2 }],
    worldLeft: 0,
    worldTop: 0,
  }));
  const tier2Span = placeBlocksColumnCenteredY(
    tier2Blocks,
    'left-edge',
    tier2LeftEdge,
    dims.gapY,
    hulls,
  );

  // Col 3: Tier 3 remote units/clusters/expanded hulls (maxCols=2) stacked vertically centered at y = 0
  const tier3LeftEdge =
    (tier2Nodes.length > 0 ? tier2Span.maxX : dims.currentW / 2) + colGapX;
  const tier3Blocks = tier3Prep.units.map((u) => buildBlock(u, 'child', 2, dims));
  placeBlocksColumnCenteredY(tier3Blocks, 'left-edge', tier3LeftEdge, dims.gapY, hulls);

  const nodes: DiagramNode[] = [
    ...tier0Nodes,
    coreNode,
    ...tier2Nodes,
    ...tier3Prep.units.flatMap((u) => u.nodes),
  ];

  return { nodes, hulls };
}

function layoutFullRadial(
  graph: FullTopologyGraph,
  tier0Nodes: DiagramNode[],
  coreNode: DiagramNode,
  tier2Nodes: DiagramNode[],
  tier3Prep: PreparedFullTier3,
  dims: CardDimensions,
): { nodes: DiagramNode[]; hulls: DiagramClusterHull[] } {
  coreNode.x = 0;
  coreNode.y = 0;

  const baseR = dims.nodeH === 56 ? 190 : 230;
  const ringStep = dims.nodeH + HULL_PAD_TOP + HULL_PAD_BOTTOM + (dims.nodeH === 56 ? 34 : 46);
  const gap = dims.gapX;
  const allEntries: RadialEntry[] = [];

  // Tier 0 on top arc (-PI/2) if any
  let tier0R = baseR;
  let tier0HalfSpan = 0;
  if (tier0Nodes.length > 0) {
    const tier0Angles = distributeArcAngles(tier0Nodes.length, -Math.PI / 2, Math.PI * 0.28, 0.34);
    tier0HalfSpan =
      tier0Angles.length > 1
        ? (tier0Angles[tier0Angles.length - 1] - tier0Angles[0]) / 2
        : 0.2;
    tier0R = computeMinimumRingRadius(tier0Angles, tier0Nodes, baseR, gap);
    for (let i = 0; i < tier0Nodes.length; i += 1) {
      const angle = tier0Angles[i];
      tier0Nodes[i].x = Math.cos(angle) * tier0R;
      tier0Nodes[i].y = Math.sin(angle) * tier0R;
      allEntries.push({ node: tier0Nodes[i], angle, ring: 0 });
    }
  }

  // Tier 2 processes on inner ring (baseR = 230 in normal mode, chord-safe)
  const procAngleByKey = new Map<string, number>();
  let tier2R = baseR;
  let tier2StartAngle = -Math.PI / 2;
  let tier2EndAngle = Math.PI * 1.5;

  if (tier2Nodes.length > 0) {
    let tier2Angles: number[];
    if (tier0Nodes.length > 0) {
      const reservedTop = Math.max(0.45, tier0HalfSpan + 0.34);
      const maxHalfSpan = Math.max(Math.PI * 0.35, Math.PI - reservedTop);
      const stepAngle = tier2Nodes.length > 1 ? (maxHalfSpan * 2) / (tier2Nodes.length - 1) : 0;
      tier2Angles = distributeArcAngles(tier2Nodes.length, Math.PI / 2, maxHalfSpan, stepAngle);
      tier2StartAngle = tier2Angles[0];
      tier2EndAngle = tier2Angles[tier2Angles.length - 1];
    } else {
      const step = (Math.PI * 2) / tier2Nodes.length;
      tier2Angles = tier2Nodes.map((_, idx) => -Math.PI / 2 + idx * step);
      tier2StartAngle = tier2Angles[0];
      tier2EndAngle = tier2Angles[tier2Angles.length - 1];
    }

    tier2R = computeMinimumRingRadius(tier2Angles, tier2Nodes, baseR, gap);
    for (let i = 0; i < tier2Nodes.length; i += 1) {
      const node = tier2Nodes[i];
      const angle = tier2Angles[i];
      node.x = Math.cos(angle) * tier2R;
      node.y = Math.sin(angle) * tier2R;
      procAngleByKey.set(node.key, angle);
      allEntries.push({ node, angle, ring: 0 });
    }
  }

  // Sort Tier 3 remote units near their first connected Tier 2 process angle
  const sortedUnits = tier3Prep.units
    .map((unit, origIdx) => {
      const memberSet = new Set<string>(unit.sourceKeys);
      let firstAngle: number | null = null;
      for (let i = 0; i < graph.links.length; i += 1) {
        const link = graph.links[i];
        if (memberSet.has(link.toKey)) {
          const procAngle = procAngleByKey.get(link.fromKey);
          if (procAngle !== undefined) {
            firstAngle = procAngle;
            break;
          }
        }
      }
      return {
        unit,
        origIdx,
        sortAngle: firstAngle ?? Math.PI / 2 + 1000,
      };
    })
    .sort((a, b) => {
      if (a.sortAngle !== b.sortAngle) return a.sortAngle - b.sortAngle;
      return a.origIdx - b.origIdx;
    })
    .map((entry) => entry.unit);

  const tier3Nodes = sortedUnits.flatMap((u) => u.nodes);
  if (tier3Nodes.length > 0) {
    let tier3Angles: number[];
    if (tier3Nodes.length === 1) {
      const fallbackAngle = tier2Nodes.length > 0 ? tier2StartAngle : Math.PI / 2;
      tier3Angles = [fallbackAngle];
    } else if (tier0Nodes.length > 0 && tier2Nodes.length >= 2) {
      const halfSpan = Math.min(Math.PI * 0.92, (tier2EndAngle - tier2StartAngle) / 2 + 0.14);
      const center = (tier2StartAngle + tier2EndAngle) / 2;
      const step = (halfSpan * 2) / (tier3Nodes.length - 1);
      tier3Angles = distributeArcAngles(tier3Nodes.length, center, halfSpan, step);
    } else if (tier0Nodes.length > 0) {
      const maxHalf = Math.PI * 0.72;
      tier3Angles = distributeArcAngles(
        tier3Nodes.length,
        Math.PI / 2,
        maxHalf,
        (maxHalf * 2) / (tier3Nodes.length - 1),
      );
    } else {
      const step = (Math.PI * 2) / tier3Nodes.length;
      tier3Angles = tier3Nodes.map((_, idx) => -Math.PI / 2 + idx * step);
    }

    const minOuterR =
      tier0Nodes.length > 0 || tier2Nodes.length > 0
        ? Math.max(tier0R, tier2R) + ringStep
        : baseR;
    const tier3R = computeMinimumRingRadius(tier3Angles, tier3Nodes, minOuterR, gap);
    for (let i = 0; i < tier3Nodes.length; i += 1) {
      const node = tier3Nodes[i];
      const angle = tier3Angles[i];
      node.x = Math.cos(angle) * tier3R;
      node.y = Math.sin(angle) * tier3R;
      allEntries.push({ node, angle, ring: 1 });
    }
  }

  resolveRadialOverlaps(
    coreNode,
    allEntries,
    Math.max(16, dims.gapX - 2),
    Math.max(14, dims.gapY - 4),
  );

  const hulls: DiagramClusterHull[] = [];
  collectExpandedHulls({ units: sortedUnits, clusters: tier3Prep.clusters }, 'child', hulls);

  const nodes: DiagramNode[] = [coreNode, ...allEntries.map((e) => e.node)];
  return { nodes, hulls };
}

function buildFullEdges(
  graph: FullTopologyGraph,
  nodeByFullKey: Map<string, DiagramNode>,
  layoutMode: DiagramLayoutMode,
): DiagramEdge[] {
  interface AggregatedEdge {
    from: DiagramNode;
    to: DiagramNode;
    relation: TopologyRelation;
    bytesPerSec: number;
    allDashed: boolean;
    protoWeights: Map<ProtocolKind, number>;
    protoCounts: Map<ProtocolKind, number>;
  }

  const aggMap = new Map<string, AggregatedEdge>();

  for (let i = 0; i < graph.links.length; i += 1) {
    const link = graph.links[i];
    const from = nodeByFullKey.get(link.fromKey);
    const to = nodeByFullKey.get(link.toKey);
    if (!from || !to || from.key === to.key) continue;

    const mapKey = `${from.key}->${to.key}`;
    let agg = aggMap.get(mapKey);
    if (!agg) {
      agg = {
        from,
        to,
        relation: link.relation,
        bytesPerSec: 0,
        allDashed: Boolean(link.dashed),
        protoWeights: new Map<ProtocolKind, number>(),
        protoCounts: new Map<ProtocolKind, number>(),
      };
      aggMap.set(mapKey, agg);
    } else {
      agg.allDashed = agg.allDashed && Boolean(link.dashed);
    }

    agg.bytesPerSec += link.bytesPerSec;
    if (link.protocol) {
      agg.protoWeights.set(
        link.protocol,
        (agg.protoWeights.get(link.protocol) ?? 0) + link.bytesPerSec,
      );
      agg.protoCounts.set(link.protocol, (agg.protoCounts.get(link.protocol) ?? 0) + 1);
    }
  }

  const edges: DiagramEdge[] = [];
  for (const agg of aggMap.values()) {
    let dominantProto: ProtocolKind | null = null;
    let bestWeight = -1;
    let bestCount = -1;
    for (const [proto, count] of agg.protoCounts.entries()) {
      const weight = agg.protoWeights.get(proto) ?? 0;
      if (weight > bestWeight || (weight === bestWeight && count > bestCount)) {
        dominantProto = proto;
        bestWeight = weight;
        bestCount = count;
      }
    }

    const geom =
      layoutMode === 'hierarchical'
        ? buildHorizontalEdgeGeometry(agg.from, agg.to, true)
        : buildRadialEdgeGeometry(agg.from, agg.to, agg.relation);

    edges.push({
      key: `edge:${agg.from.key}->${agg.to.key}`,
      fromKey: agg.from.key,
      toKey: agg.to.key,
      relation: agg.relation,
      color: RELATION_COLORS[agg.relation],
      bytesPerSec: agg.bytesPerSec,
      protocol: dominantProto,
      strokeWidth: computeStrokeWidth(agg.bytesPerSec),
      flowDurationSec: computeFlowDuration(agg.bytesPerSec),
      dashed: agg.allDashed || agg.bytesPerSec <= 0,
      pathD: geom.pathD,
      labelX: geom.labelX,
      labelY: geom.labelY,
    });
  }

  return edges;
}

/**
 * Computes deterministic 4-tier layout (hierarchical L->R or concentric radial),
 * Tier 3 subnet clustering, and aggregated curved Bezier edges for Full Multi-hop graphs.
 */
export function computeFullTopologyDiagramLayout(
  options: ComputeFullTopologyDiagramLayoutOptions,
): TopologyDiagramLayoutResult {
  const {
    graph,
    layoutMode,
    collapsedClusterIds,
    clusteringEnabled = true,
    compact = false,
    stickyOrderMap,
  } = options;

  const coreRaw = graph.nodes.find((n) => n.tier === 1 || n.key === graph.coreKey) ?? null;
  if (!coreRaw || graph.nodes.length === 0) {
    return {
      nodes: [],
      edges: [],
      hulls: [],
      clusters: [],
      bounds: { ...DEFAULT_EMPTY_BOUNDS },
    };
  }

  const dims = getCardDimensions(compact);
  const usedKeys = new Set<string>();

  const tier0LinkRelByKey = new Map<string, TopologyRelation>();
  for (let i = 0; i < graph.links.length; i += 1) {
    const link = graph.links[i];
    if (link.toKey === graph.coreKey) {
      tier0LinkRelByKey.set(link.fromKey, link.relation);
    }
  }

  const tier0Ordered = applyStickyOrdering(
    graph.nodes.filter((n) => n.tier === 0),
    (n) => n.key,
    stickyOrderMap,
  );
  const tier2Ordered = applyStickyOrdering(
    graph.nodes.filter((n) => n.tier === 2),
    (n) => n.key,
    stickyOrderMap,
  );
  const tier3Ordered = applyStickyOrdering(
    graph.nodes.filter((n) => n.tier === 3),
    (n) => n.key,
    stickyOrderMap,
  );

  const nodeByFullKey = new Map<string, DiagramNode>();

  const tier0Nodes = tier0Ordered.map((n) => {
    const rel = tier0LinkRelByKey.get(n.key) ?? 'parent';
    const dNode = fullNodeToDiagramNode(n, rel, null, dims, usedKeys);
    nodeByFullKey.set(n.key, dNode);
    return dNode;
  });

  const coreNode = fullNodeToDiagramNode(coreRaw, 'current', null, dims, usedKeys);
  nodeByFullKey.set(coreRaw.key, coreNode);

  const tier2Nodes = tier2Ordered.map((n) => {
    const dNode = fullNodeToDiagramNode(n, 'child', null, dims, usedKeys);
    nodeByFullKey.set(n.key, dNode);
    return dNode;
  });

  const tier3Prep = prepareFullTier3Units(
    tier3Ordered,
    collapsedClusterIds,
    clusteringEnabled,
    dims,
    usedKeys,
  );
  for (const [fullKey, dNode] of tier3Prep.nodeByFullKey.entries()) {
    nodeByFullKey.set(fullKey, dNode);
  }

  const { nodes, hulls } =
    layoutMode === 'radial'
      ? layoutFullRadial(graph, tier0Nodes, coreNode, tier2Nodes, tier3Prep, dims)
      : layoutFullHierarchical(tier0Nodes, coreNode, tier2Nodes, tier3Prep, dims);

  const edges = buildFullEdges(graph, nodeByFullKey, layoutMode);
  const bounds = computeUnionBounds(nodes, hulls);

  return {
    nodes,
    edges,
    hulls,
    clusters: tier3Prep.clusters,
    bounds,
  };
}
