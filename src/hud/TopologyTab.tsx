import {
  ArrowDown,
  ChevronRight,
  Cpu,
  Crosshair,
  GitBranch,
  Globe,
  Layers,
  ListTree,
  Maximize2,
  Network,
  Router,
  Share2,
  Sparkles,
} from 'lucide-react';
import type { SelectedNodeRef } from '../store/ringBuffer';
import type {
  TopologyCurrentNode,
  TopologyGraph,
  TopologyNodeItem,
  TopologyNodeKind,
} from '../store/topologyIndex';
import { formatBytesPerSec, PROTOCOL_META } from './hudUtils';
import { TopologyDiagram } from './TopologyDiagram';

export interface TopologyListViewProps {
  graph: TopologyGraph;
  onSelectNode: (node: SelectedNodeRef) => void;
  onSelectSubnet?: (subnetQuery: string) => void;
  expanded?: boolean;
}

export interface TopologyTabProps {
  graph: TopologyGraph;
  focusMode: boolean;
  onToggleFocusMode: () => void;
  onSelectNode: (node: SelectedNodeRef) => void;
  onSelectSubnet?: (subnetQuery: string) => void;
  viewMode: 'diagram' | 'list';
  onChangeViewMode: (mode: 'diagram' | 'list') => void;
  floatingOpen: boolean;
  onOpenFloating: () => void;
}

function getKindIcon(kind: TopologyNodeKind): JSX.Element {
  switch (kind) {
    case 'core':
      return <Sparkles className="h-3.5 w-3.5 shrink-0" />;
    case 'process':
      return <Cpu className="h-3.5 w-3.5 shrink-0" />;
    case 'remote':
      return <Globe className="h-3.5 w-3.5 shrink-0" />;
    case 'gateway':
      return <Router className="h-3.5 w-3.5 shrink-0" />;
    case 'subnet':
    default:
      return <Layers className="h-3.5 w-3.5 shrink-0" />;
  }
}

function getKindLabel(kind: TopologyNodeKind): string {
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
    default:
      return 'SUBNET';
  }
}

function getHealthBadge(health: string | null): { text: string; className: string } | null {
  if (!health) return null;
  switch (health) {
    case 'blocked':
      return {
        text: '차단됨',
        className: 'border-amber-400/50 bg-amber-500/15 text-amber-200',
      };
    case 'connected':
    case 'active':
      return {
        text: '활성',
        className: 'border-emerald-400/40 bg-emerald-500/15 text-emerald-200',
      };
    case 'simulated':
      return {
        text: '시뮬',
        className: 'border-cyan-400/40 bg-cyan-500/15 text-cyan-200',
      };
    case 'connecting':
      return {
        text: '연결 중',
        className: 'border-amber-400/40 bg-amber-500/15 text-amber-200',
      };
    case 'error':
    case 'auth-failed':
      return {
        text: '오류',
        className: 'border-rose-400/45 bg-rose-500/15 text-rose-200',
      };
    case 'disconnected':
    case 'idle':
      return {
        text: '대기',
        className: 'border-slate-600/60 bg-slate-800/70 text-slate-300',
      };
    default:
      return {
        text: health.toUpperCase(),
        className: 'border-slate-600/60 bg-slate-800/70 text-slate-300',
      };
  }
}

interface TopologyRowProps {
  item: TopologyNodeItem;
  accentClass: string;
  iconBgClass: string;
  onSelectNode: (node: SelectedNodeRef) => void;
  onSelectSubnet?: (subnetQuery: string) => void;
}

function TopologyItemRow({
  item,
  accentClass,
  iconBgClass,
  onSelectNode,
  onSelectSubnet,
}: TopologyRowProps): JSX.Element {
  const canNavigate =
    item.clickable && (item.targetNodeRef !== null || (item.subnetQuery !== null && Boolean(onSelectSubnet)));
  const protoMeta = item.protocol ? PROTOCOL_META[item.protocol] : null;
  const healthBadge = getHealthBadge(item.health);

  const handleClick = () => {
    if (item.targetNodeRef) {
      onSelectNode(item.targetNodeRef);
      return;
    }
    if (item.subnetQuery && onSelectSubnet) {
      onSelectSubnet(item.subnetQuery);
    }
  };

  const inner = (
    <div className="flex items-center justify-between gap-2 w-full min-w-0">
      <div className="flex items-center gap-2 min-w-0">
        <span className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border ${iconBgClass}`}>
          {getKindIcon(item.kind)}
        </span>
        <div className="min-w-0 text-left">
          <div className="flex items-center gap-1.5 min-w-0">
            <span className="truncate text-xs font-semibold text-slate-100">{item.label}</span>
            <span className="shrink-0 rounded border border-slate-700/80 bg-slate-900/90 px-1 py-0 font-mono text-[9px] text-slate-400">
              {getKindLabel(item.kind)}
            </span>
          </div>
          <div className="truncate font-mono text-[10px] text-slate-400">{item.sublabel}</div>
        </div>
      </div>

      <div className="flex flex-col items-end gap-1 shrink-0">
        <div className="flex items-center gap-1">
          {protoMeta && (
            <span
              className={`inline-flex items-center gap-1 rounded border px-1.5 py-0 font-mono text-[9px] font-semibold ${protoMeta.badgeClass}`}
            >
              <span className={`h-1.5 w-1.5 rounded-full ${protoMeta.dotClass}`} />
              {protoMeta.label}
            </span>
          )}
          {!protoMeta && healthBadge && (
            <span
              className={`rounded border px-1.5 py-0 font-mono text-[9px] font-semibold ${healthBadge.className}`}
            >
              {healthBadge.text}
            </span>
          )}
          {canNavigate && <ChevronRight className="h-3.5 w-3.5 text-slate-500 group-hover:text-cyan-300 transition" />}
        </div>
        {item.bytesPerSec > 0 && (
          <span className="font-mono text-[10px] font-medium tabular-nums text-cyan-200/90">
            {formatBytesPerSec(item.bytesPerSec)}
          </span>
        )}
      </div>
    </div>
  );

  if (!canNavigate) {
    return (
      <div className={`rounded-xl border bg-slate-900/55 px-2.5 py-2 ${accentClass}`}>
        {inner}
      </div>
    );
  }

  return (
    <button
      type="button"
      onClick={handleClick}
      className={`group w-full rounded-xl border bg-slate-900/60 px-2.5 py-2 transition hover:bg-slate-800/80 hover:border-cyan-400/55 focus:outline-none ${accentClass}`}
    >
      {inner}
    </button>
  );
}

function CurrentNodeCard({ current }: { current: TopologyCurrentNode }): JSX.Element {
  const protoMeta = current.protocol ? PROTOCOL_META[current.protocol] : null;
  const healthBadge = getHealthBadge(current.health);

  return (
    <div className="rounded-xl border border-cyan-400/60 bg-gradient-to-br from-cyan-950/45 via-slate-900/85 to-slate-950/90 p-2.5 shadow-[0_0_18px_rgba(0,240,255,0.16)]">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-cyan-400/55 bg-cyan-500/20 text-cyan-200">
            {getKindIcon(current.kind)}
          </span>
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <span className="rounded bg-cyan-500/20 border border-cyan-400/40 px-1.5 py-0 font-mono text-[9px] font-bold text-cyan-200">
                현재 노드
              </span>
              <span className="font-mono text-[9px] text-slate-400">
                {getKindLabel(current.kind)}
              </span>
            </div>
            <div className="truncate text-xs font-bold text-cyan-50 mt-0.5">{current.label}</div>
            <div className="truncate font-mono text-[10px] text-cyan-300/75">{current.sublabel}</div>
          </div>
        </div>
        <div className="flex flex-col items-end gap-1 shrink-0">
          {protoMeta ? (
            <span
              className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 font-mono text-[9px] font-semibold ${protoMeta.badgeClass}`}
            >
              <span className={`h-1.5 w-1.5 rounded-full ${protoMeta.dotClass}`} />
              {protoMeta.label}
            </span>
          ) : (
            healthBadge && (
              <span
                className={`rounded-full border px-2 py-0.5 font-mono text-[9px] font-semibold ${healthBadge.className}`}
              >
                {healthBadge.text}
              </span>
            )
          )}
          <span className="font-mono text-[11px] font-semibold tabular-nums text-cyan-100">
            {formatBytesPerSec(current.bytesPerSec)}
          </span>
        </div>
      </div>
    </div>
  );
}

/**
 * Hierarchical Parent / Current / Child / Sibling list view for a TopologyGraph.
 */
export function TopologyListView({
  graph,
  onSelectNode,
  onSelectSubnet,
  expanded = false,
}: TopologyListViewProps): JSX.Element {
  if (!graph.current) {
    return (
      <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-3.5 text-xs text-slate-300">
        {graph.summaryText}
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {/* Parent Section */}
      <section className="space-y-1.5">
        <div className="flex items-center justify-between px-0.5">
          <span className="inline-flex items-center gap-1.5 font-mono text-[11px] font-semibold text-indigo-200">
            <span className="h-2 w-2 rounded-full bg-[#818cf8] shadow-[0_0_6px_#818cf8]" />
            부모 (Parent)
          </span>
          <span className="rounded-full border border-indigo-400/35 bg-indigo-500/15 px-1.5 py-0 font-mono text-[10px] tabular-nums text-indigo-200">
            {graph.parents.length}
          </span>
        </div>

        {graph.parents.length === 0 ? (
          <div className="rounded-xl border border-slate-800/80 bg-slate-900/40 px-2.5 py-2 text-[11px] text-slate-500">
            상위 부모 노드가 없습니다.
          </div>
        ) : (
          <div className={expanded ? 'grid grid-cols-1 sm:grid-cols-2 gap-1.5' : 'space-y-1.5'}>
            {graph.parents.map((item) => (
              <TopologyItemRow
                key={`parent:${item.kind}:${item.hostId}:${item.id}`}
                item={item}
                accentClass="border-indigo-500/30"
                iconBgClass="border-indigo-400/45 bg-indigo-500/15 text-indigo-200"
                onSelectNode={onSelectNode}
                onSelectSubnet={onSelectSubnet}
              />
            ))}
          </div>
        )}
      </section>

      <div className="flex justify-center">
        <ArrowDown className="h-3.5 w-3.5 text-cyan-400/60" />
      </div>

      {/* Current Selected Node */}
      <CurrentNodeCard current={graph.current} />

      <div className="flex justify-center">
        <ArrowDown className="h-3.5 w-3.5 text-emerald-400/60" />
      </div>

      {/* Child Section */}
      <section className="space-y-1.5">
        <div className="flex items-center justify-between px-0.5">
          <span className="inline-flex items-center gap-1.5 font-mono text-[11px] font-semibold text-emerald-200">
            <span className="h-2 w-2 rounded-full bg-[#34d399] shadow-[0_0_6px_#34d399]" />
            자식 (Child)
          </span>
          <span className="rounded-full border border-emerald-400/35 bg-emerald-500/15 px-1.5 py-0 font-mono text-[10px] tabular-nums text-emerald-200">
            {graph.children.length}
          </span>
        </div>

        {graph.children.length === 0 ? (
          <div className="rounded-xl border border-slate-800/80 bg-slate-900/40 px-2.5 py-2 text-[11px] text-slate-500">
            연결된 하위 자식 노드가 없습니다.
          </div>
        ) : (
          <div
            className={
              expanded
                ? 'grid grid-cols-1 sm:grid-cols-2 gap-1.5 max-h-[340px] overflow-y-auto cosmos-scrollbar pr-0.5'
                : 'space-y-1.5 max-h-48 overflow-y-auto cosmos-scrollbar pr-0.5'
            }
          >
            {graph.children.map((item) => (
              <TopologyItemRow
                key={`child:${item.kind}:${item.hostId}:${item.id}`}
                item={item}
                accentClass="border-emerald-500/30"
                iconBgClass="border-emerald-400/45 bg-emerald-500/15 text-emerald-200"
                onSelectNode={onSelectNode}
                onSelectSubnet={onSelectSubnet}
              />
            ))}
          </div>
        )}
      </section>

      {/* Sibling Section */}
      <section className="space-y-1.5 pt-1 border-t border-slate-800/80">
        <div className="flex items-center justify-between px-0.5">
          <span className="inline-flex items-center gap-1.5 font-mono text-[11px] font-semibold text-amber-200">
            <GitBranch className="h-3 w-3 text-[#fbbf24]" />
            형제 (Sibling)
          </span>
          <span className="rounded-full border border-amber-400/35 bg-amber-500/15 px-1.5 py-0 font-mono text-[10px] tabular-nums text-amber-200">
            {graph.siblings.length}
          </span>
        </div>

        {graph.siblings.length === 0 ? (
          <div className="rounded-xl border border-slate-800/80 bg-slate-900/40 px-2.5 py-2 text-[11px] text-slate-500">
            동일 계층 형제 노드가 없습니다.
          </div>
        ) : (
          <div
            className={
              expanded
                ? 'grid grid-cols-1 sm:grid-cols-2 gap-1.5 max-h-[300px] overflow-y-auto cosmos-scrollbar pr-0.5'
                : 'space-y-1.5 max-h-44 overflow-y-auto cosmos-scrollbar pr-0.5'
            }
          >
            {graph.siblings.map((item) => (
              <TopologyItemRow
                key={`sibling:${item.kind}:${item.hostId}:${item.id}`}
                item={item}
                accentClass="border-amber-500/30"
                iconBgClass="border-amber-400/45 bg-amber-500/15 text-amber-200"
                onSelectNode={onSelectNode}
                onSelectSubnet={onSelectSubnet}
              />
            ))}
          </div>
        )}
      </section>

      {/* Summary Footer */}
      <div className="flex items-center gap-1.5 rounded-lg border border-slate-800/80 bg-slate-900/45 px-2.5 py-1.5 font-mono text-[10px] text-slate-400">
        <Network className="h-3 w-3 text-cyan-300 shrink-0" />
        <span className="truncate">{graph.summaryText}</span>
      </div>
    </div>
  );
}

/**
 * SF-styled interactive topology panel rendering either an interactive 2D SVG diagram
 * or the hierarchical `부모 (Parent)` -> `현재 노드` -> `형제 (Sibling)` / `자식 (Child)` list,
 * with 3D topology focus toggling and an expandable floating window launcher.
 */
export function TopologyTab({
  graph,
  focusMode,
  onToggleFocusMode,
  onSelectNode,
  onSelectSubnet,
  viewMode,
  onChangeViewMode,
  floatingOpen,
  onOpenFloating,
}: TopologyTabProps): JSX.Element {
  if (!graph.current) {
    return (
      <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-3.5 text-xs text-slate-300">
        {graph.summaryText}
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {/* 3D Topology Focus Toggle */}
      <div className="rounded-xl border border-cyan-500/25 bg-slate-900/65 p-2.5 space-y-2">
        <button
          type="button"
          onClick={onToggleFocusMode}
          aria-pressed={focusMode}
          className={`w-full inline-flex items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs font-bold transition ${
            focusMode
              ? 'border-cyan-400/75 bg-cyan-500/20 text-cyan-50 shadow-[0_0_18px_rgba(0,240,255,0.28)]'
              : 'border-slate-700/80 bg-slate-900/80 text-slate-200 hover:border-cyan-400/50 hover:text-cyan-100'
          }`}
        >
          <span className="inline-flex items-center gap-2">
            <Crosshair className={`h-4 w-4 ${focusMode ? 'text-cyan-300 animate-pulse' : 'text-slate-400'}`} />
            <span>3D 토폴로지 포커스</span>
          </span>
          <span
            className={`rounded-full border px-2 py-0.5 font-mono text-[10px] font-bold ${
              focusMode
                ? 'border-cyan-300/60 bg-cyan-400/25 text-cyan-100'
                : 'border-slate-600/70 bg-slate-800/80 text-slate-400'
            }`}
          >
            {focusMode ? 'ON' : 'OFF'}
          </span>
        </button>

        <div className="flex flex-wrap items-center justify-between gap-2 px-0.5 text-[10px] text-slate-400">
          <span className="inline-flex items-center gap-1">
            <span className="h-2 w-2 rounded-full bg-[#818cf8] shadow-[0_0_6px_#818cf8]" />
            부모
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="h-2 w-2 rounded-full bg-[#fbbf24] shadow-[0_0_6px_#fbbf24]" />
            형제
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="h-2 w-2 rounded-full bg-[#34d399] shadow-[0_0_6px_#34d399]" />
            자식
          </span>
          <span className="font-mono text-[10px] text-slate-500">
            {focusMode ? '3D 관계 광선 활성' : '3D 관계 광선 대기'}
          </span>
        </div>
      </div>

      {/* View Mode Segmented Toggle + Expanded Floating Window Button */}
      <div className="flex items-center justify-between gap-2">
        <div
          role="tablist"
          aria-label="토폴로지 보기 모드"
          className="inline-flex flex-1 items-center rounded-lg border border-slate-700/80 bg-slate-950/75 p-0.5"
        >
          <button
            type="button"
            role="tab"
            aria-selected={viewMode === 'diagram'}
            onClick={() => onChangeViewMode('diagram')}
            className={`flex-1 inline-flex items-center justify-center gap-1.5 rounded-md px-2 py-1 font-mono text-[11px] font-semibold transition ${
              viewMode === 'diagram'
                ? 'border border-cyan-400/45 bg-cyan-500/20 text-cyan-100 shadow-[0_0_10px_rgba(0,240,255,0.16)]'
                : 'border border-transparent text-slate-400 hover:text-slate-200'
            }`}
          >
            <Share2 className="h-3 w-3 shrink-0" />
            <span>다이어그램</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={viewMode === 'list'}
            onClick={() => onChangeViewMode('list')}
            className={`flex-1 inline-flex items-center justify-center gap-1.5 rounded-md px-2 py-1 font-mono text-[11px] font-semibold transition ${
              viewMode === 'list'
                ? 'border border-cyan-400/45 bg-cyan-500/20 text-cyan-100 shadow-[0_0_10px_rgba(0,240,255,0.16)]'
                : 'border border-transparent text-slate-400 hover:text-slate-200'
            }`}
          >
            <ListTree className="h-3 w-3 shrink-0" />
            <span>목록</span>
          </button>
        </div>

        <button
          type="button"
          onClick={onOpenFloating}
          aria-pressed={floatingOpen}
          title="독립 플로팅 토폴로지 창 열기"
          className={`inline-flex items-center gap-1 rounded-lg border px-2.5 py-1.5 font-mono text-[11px] font-semibold transition shrink-0 ${
            floatingOpen
              ? 'border-cyan-400/75 bg-cyan-500/25 text-cyan-50 shadow-[0_0_14px_rgba(0,240,255,0.28)]'
              : 'border-slate-700/80 bg-slate-900/80 text-slate-200 hover:border-cyan-400/50 hover:text-cyan-100'
          }`}
        >
          <Maximize2 className="h-3.5 w-3.5 shrink-0" />
          <span>확장 뷰</span>
        </button>
      </div>

      {viewMode === 'diagram' ? (
        <TopologyDiagram
          variant="compact"
          graph={graph}
          onSelectNode={onSelectNode}
          onSelectSubnet={onSelectSubnet}
          focusMode={focusMode}
        />
      ) : (
        <TopologyListView
          graph={graph}
          onSelectNode={onSelectNode}
          onSelectSubnet={onSelectSubnet}
        />
      )}
    </div>
  );
}
