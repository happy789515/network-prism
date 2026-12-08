import {
  LOCAL_HOST_ID,
  type HostInfoDto,
  type ProcessNodeDto,
  type ProtocolKind,
  type RemoteStarDto,
} from '../types/network';
import { hasRecentLink } from '../scene/prismPalette';
import {
  starKey,
  type BlackHoleRuntime,
  type RemoteStarRuntime,
  type SatelliteRuntime,
  type SelectedNodeRef,
} from './ringBuffer';

export type TopologyRelation = 'parent' | 'sibling' | 'child';

export type TopologyNodeKind = 'core' | 'process' | 'remote' | 'subnet' | 'gateway';

export interface TopologyNodeItem {
  kind: TopologyNodeKind;
  id: string;
  hostId: string;
  label: string;
  sublabel: string;
  relation: TopologyRelation;
  bytesPerSec: number;
  protocol: ProtocolKind | null;
  health: string | null;
  clickable: boolean;
  targetNodeRef: SelectedNodeRef | null;
  subnetQuery: string | null;
}

export type TopologyCurrentNode = Omit<TopologyNodeItem, 'relation'> & {
  relation: 'current';
};

export interface TopologyGraph {
  current: TopologyCurrentNode | null;
  parents: TopologyNodeItem[];
  siblings: TopologyNodeItem[];
  children: TopologyNodeItem[];
  summaryText: string;
}

export interface TopologyHighlightState {
  active: boolean;
  selectedKey: string | null;
  parentKeys: Set<string>;
  siblingKeys: Set<string>;
  childKeys: Set<string>;
}

export const EMPTY_TOPOLOGY_HIGHLIGHT: TopologyHighlightState = {
  active: false,
  selectedKey: null,
  parentKeys: new Set<string>(),
  siblingKeys: new Set<string>(),
  childKeys: new Set<string>(),
};

export interface BuildTopologyGraphInput {
  selectedNode: SelectedNodeRef | null;
  activeHostId: string;
  hosts: HostInfoDto[];
  processes: ProcessNodeDto[];
  remoteStars: RemoteStarDto[];
  satMap: Map<string, SatelliteRuntime>;
  starMap: Map<string, RemoteStarRuntime>;
  blackHoleMap?: Map<string, BlackHoleRuntime>;
  nowMs?: number;
}

const MAX_SIBLINGS = 16;
const MAX_CHILDREN = 24;

interface StarSnapshot {
  ip: string;
  hostname: string | null;
  subnetGroup: string;
  primaryProtocol: ProtocolKind;
  bytesPerSec: number;
  blocked: boolean;
}

/** Formats a canonical O(1) lookup key for 3D scene nodes (`core:`, `sat:`, `star:`). */
export function toTopologyNodeKey(
  kind: 'core' | 'process' | 'remote',
  hostId: string,
  id: string,
): string {
  if (kind === 'core') return `core:${hostId}`;
  if (kind === 'process') return `sat:${hostId}:${id}`;
  return `star:${hostId}:${id}`;
}

/** Resolves the owning hostId for any SelectedNodeRef. */
export function resolveTopologyHostId(
  selectedNode: SelectedNodeRef,
  activeHostId: string,
): string {
  if (selectedNode.hostId) return selectedNode.hostId;
  if (selectedNode.kind === 'core' && selectedNode.id !== 'core') {
    return selectedNode.id;
  }
  return activeHostId || LOCAL_HOST_ID;
}

function deriveSubnetGroup(ip: string): string {
  const parts = ip.trim().split('.');
  if (parts.length === 4) {
    return `${parts[0]}.${parts[1]}.0.0/16`;
  }
  return '0.0.0.0/16';
}

function collectHostProcesses(
  hostId: string,
  activeHostId: string,
  processes: ProcessNodeDto[],
  satMap: Map<string, SatelliteRuntime>,
): ProcessNodeDto[] {
  const byPid = new Map<number, ProcessNodeDto>();
  for (const sat of satMap.values()) {
    if (sat.hostId === hostId) {
      byPid.set(sat.pid, sat);
    }
  }
  if (hostId === activeHostId) {
    for (let i = 0; i < processes.length; i += 1) {
      const proc = processes[i];
      if (!byPid.has(proc.pid)) {
        byPid.set(proc.pid, proc);
      }
    }
  }
  return Array.from(byPid.values()).sort(
    (a, b) => b.bytesInPerSec + b.bytesOutPerSec - (a.bytesInPerSec + a.bytesOutPerSec),
  );
}

function collectHostStars(
  hostId: string,
  activeHostId: string,
  remoteStars: RemoteStarDto[],
  starMap: Map<string, RemoteStarRuntime>,
  blackHoleMap?: Map<string, BlackHoleRuntime>,
): StarSnapshot[] {
  const byIp = new Map<string, StarSnapshot>();

  for (const star of starMap.values()) {
    if (star.hostId !== hostId) continue;
    const bh = blackHoleMap?.get(starKey(hostId, star.ip));
    byIp.set(star.ip, {
      ip: star.ip,
      hostname: star.hostname,
      subnetGroup: star.subnetGroup,
      primaryProtocol: star.primaryProtocol,
      bytesPerSec: star.bytesPerSec,
      blocked: Boolean(bh && bh.dissolvingAtSec === null),
    });
  }

  if (hostId === activeHostId) {
    for (let i = 0; i < remoteStars.length; i += 1) {
      const star = remoteStars[i];
      if (byIp.has(star.ip)) continue;
      const bh = blackHoleMap?.get(starKey(hostId, star.ip));
      byIp.set(star.ip, {
        ip: star.ip,
        hostname: star.hostname,
        subnetGroup: star.subnetGroup,
        primaryProtocol: star.primaryProtocol,
        bytesPerSec: star.bytesPerSec,
        blocked: Boolean(bh && bh.dissolvingAtSec === null),
      });
    }
  }

  if (blackHoleMap) {
    for (const bh of blackHoleMap.values()) {
      if (bh.hostId !== hostId || bh.dissolvingAtSec !== null || byIp.has(bh.ip)) continue;
      byIp.set(bh.ip, {
        ip: bh.ip,
        hostname: bh.hostname,
        subnetGroup: bh.subnetGroup,
        primaryProtocol: bh.primaryProtocol,
        bytesPerSec: 0,
        blocked: true,
      });
    }
  }

  return Array.from(byIp.values()).sort((a, b) => b.bytesPerSec - a.bytesPerSec);
}

function makeCoreItem(
  host: HostInfoDto | undefined,
  hostId: string,
  relation: TopologyRelation,
  sublabelOverride?: string,
  bytesPerSec = 0,
): TopologyNodeItem {
  const label = host?.label ?? (hostId === LOCAL_HOST_ID ? 'My PC' : hostId);
  const ipText = host?.hostIps[0] ?? hostId;
  const sublabel =
    sublabelOverride ??
    `${host?.os.toUpperCase() ?? 'HOST'} · ${host?.topology?.subnetCidr ?? ipText}`;
  return {
    kind: 'core',
    id: hostId,
    hostId,
    label,
    sublabel,
    relation,
    bytesPerSec,
    protocol: null,
    health: host?.health ?? 'connected',
    clickable: true,
    targetNodeRef: { kind: 'core', id: hostId, hostId },
    subnetQuery: host?.topology?.subnetCidr ?? null,
  };
}

function makeProcessItem(
  proc: ProcessNodeDto,
  hostId: string,
  relation: TopologyRelation,
  sublabelOverride?: string,
): TopologyNodeItem {
  return {
    kind: 'process',
    id: String(proc.pid),
    hostId,
    label: proc.name,
    sublabel: sublabelOverride ?? `PID ${proc.pid} · ${proc.activeConnections} conn`,
    relation,
    bytesPerSec: proc.bytesInPerSec + proc.bytesOutPerSec,
    protocol: null,
    health: 'active',
    clickable: true,
    targetNodeRef: { kind: 'process', id: String(proc.pid), hostId },
    subnetQuery: null,
  };
}

function makeRemoteItem(
  star: StarSnapshot,
  hostId: string,
  relation: TopologyRelation,
  sublabelOverride?: string,
): TopologyNodeItem {
  return {
    kind: 'remote',
    id: star.ip,
    hostId,
    label: star.hostname ?? star.ip,
    sublabel:
      sublabelOverride ??
      (star.hostname ? `${star.ip} · ${star.subnetGroup}` : star.subnetGroup),
    relation,
    bytesPerSec: star.bytesPerSec,
    protocol: star.primaryProtocol,
    health: star.blocked ? 'blocked' : 'active',
    clickable: true,
    targetNodeRef: { kind: 'remote', id: star.ip, hostId },
    subnetQuery: star.subnetGroup,
  };
}

function sumHostTraffic(procs: ProcessNodeDto[], stars: StarSnapshot[]): number {
  if (procs.length > 0) {
    let total = 0;
    for (let i = 0; i < procs.length; i += 1) {
      total += procs[i].bytesInPerSec + procs[i].bytesOutPerSec;
    }
    return total;
  }
  let total = 0;
  for (let i = 0; i < stars.length; i += 1) {
    total += stars[i].bytesPerSec;
  }
  return total;
}

function buildCoreTopology(
  hostId: string,
  hosts: HostInfoDto[],
  hostProcs: ProcessNodeDto[],
  hostStars: StarSnapshot[],
  starMap: Map<string, RemoteStarRuntime>,
  satMap: Map<string, SatelliteRuntime>,
): TopologyGraph {
  const host = hosts.find((h) => h.hostId === hostId);
  const topo = host?.topology ?? null;
  const hostBps = sumHostTraffic(hostProcs, hostStars);

  const current: TopologyCurrentNode = {
    kind: 'core',
    id: hostId,
    hostId,
    label: host?.label ?? (hostId === LOCAL_HOST_ID ? 'My PC' : hostId),
    sublabel: `${host?.hostIps[0] ?? '중심 항성'}${topo?.subnetCidr ? ` · ${topo.subnetCidr}` : ''}`,
    relation: 'current',
    bytesPerSec: hostBps,
    protocol: null,
    health: host?.health ?? 'connected',
    clickable: true,
    targetNodeRef: { kind: 'core', id: hostId, hostId },
    subnetQuery: topo?.subnetCidr ?? null,
  };

  const parents: TopologyNodeItem[] = [];
  const seenParentIds = new Set<string>();

  if (topo?.parentHostId && topo.parentHostId !== hostId) {
    const parentHost = hosts.find((h) => h.hostId === topo.parentHostId);
    seenParentIds.add(`core:${topo.parentHostId}`);
    parents.push(
      makeCoreItem(
        parentHost,
        topo.parentHostId,
        'parent',
        `상위 호스트 · ${parentHost?.hostIps[0] ?? topo.parentHostId}`,
      ),
    );
  }

  if (topo?.tunnelViaHost) {
    const viaHost = hosts.find(
      (h) =>
        h.hostId === topo.tunnelViaHost ||
        h.label === topo.tunnelViaHost ||
        h.sshConfig?.sshHost === topo.tunnelViaHost,
    );
    if (viaHost && viaHost.hostId !== hostId && !seenParentIds.has(`core:${viaHost.hostId}`)) {
      seenParentIds.add(`core:${viaHost.hostId}`);
      parents.push(
        makeCoreItem(
          viaHost,
          viaHost.hostId,
          'parent',
          `SSH 터널 경유 · ${viaHost.sshConfig?.sshHost ?? viaHost.hostIps[0] ?? viaHost.hostId}`,
        ),
      );
    } else if (!viaHost) {
      parents.push({
        kind: 'gateway',
        id: topo.tunnelViaHost,
        hostId,
        label: topo.tunnelViaHost,
        sublabel: 'SSH 터널 경유 게이트웨이',
        relation: 'parent',
        bytesPerSec: 0,
        protocol: 'TCP',
        health: host?.health ?? null,
        clickable: false,
        targetNodeRef: null,
        subnetQuery: null,
      });
    }
  }

  if (topo?.gatewayIp) {
    const gwStar = starMap.get(starKey(hostId, topo.gatewayIp));
    parents.push({
      kind: 'gateway',
      id: topo.gatewayIp,
      hostId,
      label: topo.gatewayIp,
      sublabel: `${topo.interfaceName ?? 'NIC'} · 기본 게이트웨이`,
      relation: 'parent',
      bytesPerSec: gwStar?.bytesPerSec ?? 0,
      protocol: gwStar?.primaryProtocol ?? null,
      health: gwStar ? 'active' : 'gateway',
      clickable: Boolean(gwStar),
      targetNodeRef: gwStar ? { kind: 'remote', id: topo.gatewayIp, hostId } : null,
      subnetQuery: deriveSubnetGroup(topo.gatewayIp),
    });
  }

  if (topo?.subnetCidr) {
    parents.push({
      kind: 'subnet',
      id: topo.subnetCidr,
      hostId,
      label: topo.subnetCidr,
      sublabel: `${topo.interfaceName ?? '로컬 인터페이스'}${topo.subnetMask ? ` · ${topo.subnetMask}` : ''}`,
      relation: 'parent',
      bytesPerSec: hostBps,
      protocol: null,
      health: null,
      clickable: true,
      targetNodeRef: null,
      subnetQuery: topo.subnetCidr,
    });
  }

  const siblings: TopologyNodeItem[] = hosts
    .filter((h) => h.hostId !== hostId)
    .sort((a, b) => {
      const aSameParent = Boolean(topo?.parentHostId && a.topology?.parentHostId === topo.parentHostId);
      const bSameParent = Boolean(topo?.parentHostId && b.topology?.parentHostId === topo.parentHostId);
      if (aSameParent !== bSameParent) return aSameParent ? -1 : 1;
      return a.label.localeCompare(b.label);
    })
    .slice(0, MAX_SIBLINGS)
    .map((peer) => {
      let peerBps = 0;
      for (const sat of satMap.values()) {
        if (sat.hostId === peer.hostId) {
          peerBps += sat.bytesInPerSec + sat.bytesOutPerSec;
        }
      }
      return makeCoreItem(
        peer,
        peer.hostId,
        'sibling',
        `${peer.os.toUpperCase()} · ${peer.topology?.subnetCidr ?? peer.hostIps[0] ?? peer.transport}`,
        peerBps,
      );
    });

  const childHosts = hosts
    .filter((h) => h.hostId !== hostId && h.topology?.parentHostId === hostId)
    .map((childHost) =>
      makeCoreItem(
        childHost,
        childHost.hostId,
        'child',
        `하위 호스트 · ${childHost.hostIps[0] ?? childHost.transport}`,
      ),
    );

  const childProcesses = hostProcs
    .slice(0, Math.max(0, MAX_CHILDREN - childHosts.length))
    .map((proc) => makeProcessItem(proc, hostId, 'child'));

  const children = [...childHosts, ...childProcesses];

  return {
    current,
    parents,
    siblings,
    children,
    summaryText: `${current.label} · 부모 ${parents.length} · 형제 ${siblings.length} · 자식 ${children.length}`,
  };
}

function buildProcessTopology(
  hostId: string,
  pidStr: string,
  hosts: HostInfoDto[],
  hostProcs: ProcessNodeDto[],
  hostStars: StarSnapshot[],
  nowMs: number,
): TopologyGraph {
  const pidNum = Number(pidStr);
  const host = hosts.find((h) => h.hostId === hostId);
  const proc = hostProcs.find((p) => p.pid === pidNum);

  const current: TopologyCurrentNode = {
    kind: 'process',
    id: pidStr,
    hostId,
    label: proc?.name ?? `PID ${pidStr}`,
    sublabel: `PID ${pidStr} · ${host?.label ?? hostId}`,
    relation: 'current',
    bytesPerSec: proc ? proc.bytesInPerSec + proc.bytesOutPerSec : 0,
    protocol: null,
    health: proc ? 'active' : 'idle',
    clickable: true,
    targetNodeRef: { kind: 'process', id: pidStr, hostId },
    subnetQuery: null,
  };

  const hostBps = sumHostTraffic(hostProcs, hostStars);
  const parents: TopologyNodeItem[] = [
    makeCoreItem(
      host,
      hostId,
      'parent',
      `소속 호스트 · ${host?.topology?.subnetCidr ?? host?.hostIps[0] ?? hostId}`,
      hostBps,
    ),
  ];

  // Identify all remote IPs currently linked to the selected process.
  const linkedStars: StarSnapshot[] = [];
  const linkedIpSet = new Set<string>();
  for (let i = 0; i < hostStars.length; i += 1) {
    const star = hostStars[i];
    if (hasRecentLink(pidNum, star.ip, nowMs, hostId)) {
      linkedStars.push(star);
      linkedIpSet.add(star.ip);
    }
  }

  // Siblings: other active processes on the same host, prioritizing shared remote peers or same executable name.
  const procNameLower = proc?.name.toLowerCase() ?? '';
  const scoredSiblings = hostProcs
    .filter((other) => other.pid !== pidNum)
    .map((other) => {
      let sharedPeerCount = 0;
      for (const ip of linkedIpSet) {
        if (hasRecentLink(other.pid, ip, nowMs, hostId)) {
          sharedPeerCount += 1;
        }
      }
      const sameExecutable = Boolean(procNameLower && other.name.toLowerCase() === procNameLower);
      return { other, sharedPeerCount, sameExecutable };
    })
    .sort((a, b) => {
      if (a.sharedPeerCount !== b.sharedPeerCount) {
        return b.sharedPeerCount - a.sharedPeerCount;
      }
      if (a.sameExecutable !== b.sameExecutable) {
        return a.sameExecutable ? -1 : 1;
      }
      return (
        b.other.bytesInPerSec +
        b.other.bytesOutPerSec -
        (a.other.bytesInPerSec + a.other.bytesOutPerSec)
      );
    })
    .slice(0, MAX_SIBLINGS);

  const siblings: TopologyNodeItem[] = scoredSiblings.map(({ other, sharedPeerCount, sameExecutable }) => {
    const detail =
      sharedPeerCount > 0
        ? `PID ${other.pid} · 공통 원격지 ${sharedPeerCount}개`
        : sameExecutable
          ? `PID ${other.pid} · 동일 프로세스군`
          : `PID ${other.pid} · 동일 호스트 위성`;
    return makeProcessItem(other, hostId, 'sibling', detail);
  });

  const children: TopologyNodeItem[] = linkedStars
    .slice(0, MAX_CHILDREN)
    .map((star) => makeRemoteItem(star, hostId, 'child'));

  return {
    current,
    parents,
    siblings,
    children,
    summaryText: `${current.label} · 부모 ${parents.length} · 형제 ${siblings.length} · 자식 ${children.length}`,
  };
}

function buildRemoteTopology(
  hostId: string,
  remoteIp: string,
  hosts: HostInfoDto[],
  hostProcs: ProcessNodeDto[],
  hostStars: StarSnapshot[],
  nowMs: number,
): TopologyGraph {
  const host = hosts.find((h) => h.hostId === hostId);
  const star = hostStars.find((s) => s.ip === remoteIp);
  const subnetGroup = star?.subnetGroup ?? deriveSubnetGroup(remoteIp);

  const current: TopologyCurrentNode = {
    kind: 'remote',
    id: remoteIp,
    hostId,
    label: star?.hostname ?? remoteIp,
    sublabel: `${remoteIp} · ${subnetGroup}`,
    relation: 'current',
    bytesPerSec: star?.bytesPerSec ?? 0,
    protocol: star?.primaryProtocol ?? null,
    health: star?.blocked ? 'blocked' : star ? 'active' : 'idle',
    clickable: true,
    targetNodeRef: { kind: 'remote', id: remoteIp, hostId },
    subnetQuery: subnetGroup,
  };

  const parents: TopologyNodeItem[] = [];
  for (let i = 0; i < hostProcs.length; i += 1) {
    const proc = hostProcs[i];
    if (hasRecentLink(proc.pid, remoteIp, nowMs, hostId)) {
      parents.push(
        makeProcessItem(proc, hostId, 'parent', `PID ${proc.pid} · 활성 통신 프로세스`),
      );
    }
  }

  // Fallback to host core if no active process link is cached in the recent 26s window.
  if (parents.length === 0) {
    parents.push(
      makeCoreItem(
        host,
        hostId,
        'parent',
        `관측 호스트 · ${host?.hostIps[0] ?? hostId}`,
        sumHostTraffic(hostProcs, hostStars),
      ),
    );
  }

  parents.push({
    kind: 'subnet',
    id: subnetGroup,
    hostId,
    label: subnetGroup,
    sublabel: '/16 원격 서브넷 클러스터',
    relation: 'parent',
    bytesPerSec: hostStars
      .filter((s) => s.subnetGroup === subnetGroup)
      .reduce((acc, s) => acc + s.bytesPerSec, 0),
    protocol: star?.primaryProtocol ?? null,
    health: null,
    clickable: true,
    targetNodeRef: null,
    subnetQuery: subnetGroup,
  });

  const siblings: TopologyNodeItem[] = hostStars
    .filter((s) => s.ip !== remoteIp && s.subnetGroup === subnetGroup)
    .slice(0, MAX_SIBLINGS)
    .map((peer) =>
      makeRemoteItem(
        peer,
        hostId,
        'sibling',
        `${peer.ip} · 동일 서브넷 ${peer.subnetGroup}`,
      ),
    );

  // If this remote IP belongs to a registered peer galaxy host, expose it as a navigable child target.
  const children: TopologyNodeItem[] = hosts
    .filter((h) => h.hostId !== hostId && h.hostIps.includes(remoteIp))
    .map((peerHost) =>
      makeCoreItem(
        peerHost,
        peerHost.hostId,
        'child',
        `연결된 피어 은하 · ${peerHost.os.toUpperCase()}`,
      ),
    );

  return {
    current,
    parents,
    siblings,
    children,
    summaryText: `${current.label} · 부모 ${parents.length} · 형제 ${siblings.length} · 자식 ${children.length}`,
  };
}

/**
 * Derives a Parent / Sibling / Child topology graph around the currently selected node
 * using active process-to-remote links (`hasRecentLink`) and `HostInfoDto.topology`.
 */
export function buildTopologyGraph({
  selectedNode,
  activeHostId,
  hosts,
  processes,
  remoteStars,
  satMap,
  starMap,
  blackHoleMap,
  nowMs = Date.now(),
}: BuildTopologyGraphInput): TopologyGraph {
  if (!selectedNode) {
    return {
      current: null,
      parents: [],
      siblings: [],
      children: [],
      summaryText: '노드를 선택하면 연결 토폴로지를 표시합니다.',
    };
  }

  const hostId = resolveTopologyHostId(selectedNode, activeHostId);
  const hostProcs = collectHostProcesses(hostId, activeHostId, processes, satMap);
  const hostStars = collectHostStars(hostId, activeHostId, remoteStars, starMap, blackHoleMap);

  if (selectedNode.kind === 'core') {
    return buildCoreTopology(hostId, hosts, hostProcs, hostStars, starMap, satMap);
  }
  if (selectedNode.kind === 'process') {
    return buildProcessTopology(hostId, selectedNode.id, hosts, hostProcs, hostStars, nowMs);
  }
  return buildRemoteTopology(hostId, selectedNode.id, hosts, hostProcs, hostStars, nowMs);
}

function addItemKey(item: TopologyNodeItem, out: Set<string>): void {
  const ref = item.targetNodeRef;
  if (!ref) return;
  const hostId = resolveTopologyHostId(ref, item.hostId);
  out.add(toTopologyNodeKey(ref.kind, hostId, ref.id));
}

/**
 * Builds O(1) lookup Sets keyed by `core:<hostId>`, `sat:<hostId>:<pid>`, `star:<hostId>:<ip>`
 * for 3D scene highlighting and link beam rendering.
 */
export function buildTopologyHighlightState(
  selectedNode: SelectedNodeRef | null,
  activeHostId: string,
  graph: TopologyGraph,
  focusMode: boolean,
): TopologyHighlightState {
  if (!focusMode || !selectedNode || !graph.current) {
    return EMPTY_TOPOLOGY_HIGHLIGHT;
  }

  const hostId = resolveTopologyHostId(selectedNode, activeHostId);
  const selectedKey = toTopologyNodeKey(
    selectedNode.kind,
    hostId,
    selectedNode.kind === 'core' ? hostId : selectedNode.id,
  );

  const parentKeys = new Set<string>();
  const siblingKeys = new Set<string>();
  const childKeys = new Set<string>();

  for (let i = 0; i < graph.parents.length; i += 1) {
    addItemKey(graph.parents[i], parentKeys);
  }
  for (let i = 0; i < graph.siblings.length; i += 1) {
    addItemKey(graph.siblings[i], siblingKeys);
  }
  for (let i = 0; i < graph.children.length; i += 1) {
    addItemKey(graph.children[i], childKeys);
  }

  return {
    active: true,
    selectedKey,
    parentKeys,
    siblingKeys,
    childKeys,
  };
}
