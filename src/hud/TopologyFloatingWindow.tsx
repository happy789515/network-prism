import { useCallback, useEffect, useMemo } from 'react';
import {
  Crosshair,
  GitBranch,
  GripVertical,
  ListTree,
  Network,
  RotateCcw,
  Sparkles,
  X,
} from 'lucide-react';
import { sceneBuffer, type SelectedNodeRef } from '../store/ringBuffer';
import { buildFullTopologyGraph, buildTopologyGraph } from '../store/topologyIndex';
import { usePrismStore } from '../store/usePrismStore';
import { useSettingsStore } from '../store/useSettingsStore';
import { TopologyDiagram } from './TopologyDiagram';
import { TopologyListView } from './TopologyTab';
import { RESIZE_EDGE_CURSOR, useDraggablePanel } from './useDraggablePanel';

export function TopologyFloatingWindow(): JSX.Element | null {
  const selectedNode = usePrismStore((s) => s.selectedNode);
  const activeHostId = usePrismStore((s) => s.activeHostId);
  const hosts = usePrismStore((s) => s.hosts);
  const processes = usePrismStore((s) => s.processes);
  const remoteStars = usePrismStore((s) => s.remoteStars);
  const hostRegisterOpen = usePrismStore((s) => s.hostRegisterOpen);
  const topologyFocusMode = usePrismStore((s) => s.topologyFocusMode);
  const toggleTopologyFocusMode = usePrismStore((s) => s.toggleTopologyFocusMode);
  const topologyViewMode = usePrismStore((s) => s.topologyViewMode);
  const setTopologyViewMode = usePrismStore((s) => s.setTopologyViewMode);
  const topologyScope = usePrismStore((s) => s.topologyScope);
  const setTopologyScope = usePrismStore((s) => s.setTopologyScope);
  const topologyFloatingOpen = usePrismStore((s) => s.topologyFloatingOpen);
  const setTopologyFloatingOpen = usePrismStore((s) => s.setTopologyFloatingOpen);
  const selectNode = usePrismStore((s) => s.selectNode);
  const focusGalaxy = usePrismStore((s) => s.focusGalaxy);
  const setProcessSearch = usePrismStore((s) => s.setProcessSearch);
  const setFilterPanelOpen = usePrismStore((s) => s.setFilterPanelOpen);

  const settingsOpen = useSettingsStore((s) => s.settingsOpen);

  const {
    panelRef,
    isFloating,
    isDragging,
    isResizing,
    activeResizeEdge,
    panelStyle,
    dragHandleProps,
    getResizeHandleProps,
    resetLayout,
    bringToFront,
  } = useDraggablePanel('topologyPanel', {
    minExpandedHeight: 380,
    resizeBounds: {
      minWidth: 520,
      maxWidth: 1440,
      minHeight: 380,
    },
  });

  useEffect(() => {
    if (!topologyFloatingOpen) return;

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (settingsOpen || hostRegisterOpen) return;
      e.preventDefault();
      setTopologyFloatingOpen(false);
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [topologyFloatingOpen, settingsOpen, hostRegisterOpen, setTopologyFloatingOpen]);

  const fullGraph = useMemo(() => {
    if (!topologyFloatingOpen || topologyScope !== 'full') {
      return null;
    }
    return buildFullTopologyGraph({
      activeHostId,
      selectedNode,
      hosts,
      processes,
      remoteStars,
      satMap: sceneBuffer.satellites,
      starMap: sceneBuffer.remoteStars,
      blackHoleMap: sceneBuffer.blackHoles,
    });
  }, [
    topologyFloatingOpen,
    topologyScope,
    activeHostId,
    selectedNode,
    hosts,
    processes,
    remoteStars,
  ]);

  const egoGraph = useMemo(() => {
    if (!topologyFloatingOpen || (topologyScope !== 'ego' && topologyViewMode !== 'list')) {
      return null;
    }
    const targetNode: SelectedNodeRef | null =
      selectedNode ??
      (topologyViewMode === 'list'
        ? { kind: 'core', id: activeHostId, hostId: activeHostId }
        : null);
    if (!targetNode) {
      return null;
    }
    return buildTopologyGraph({
      selectedNode: targetNode,
      activeHostId,
      hosts,
      processes,
      remoteStars,
      satMap: sceneBuffer.satellites,
      starMap: sceneBuffer.remoteStars,
      blackHoleMap: sceneBuffer.blackHoles,
    });
  }, [
    topologyFloatingOpen,
    topologyScope,
    topologyViewMode,
    selectedNode,
    activeHostId,
    hosts,
    processes,
    remoteStars,
  ]);

  const handleSelectNode = useCallback(
    (node: SelectedNodeRef) => {
      if (node.kind === 'core') {
        const nextHostId = node.hostId ?? node.id;
        focusGalaxy(nextHostId, { preserveSelection: true });
        selectNode({ kind: 'core', id: nextHostId, hostId: nextHostId });
        return;
      }
      selectNode(node);
    },
    [focusGalaxy, selectNode],
  );

  const handleDrillDownNode = useCallback(
    (node: SelectedNodeRef) => {
      handleSelectNode(node);
      setTopologyScope('ego');
    },
    [handleSelectNode, setTopologyScope],
  );

  const handleSelectSubnet = useCallback(
    (subnetQuery: string) => {
      setProcessSearch(subnetQuery);
      setFilterPanelOpen(true);
    },
    [setFilterPanelOpen, setProcessSearch],
  );

  if (!topologyFloatingOpen) {
    return null;
  }

  const hasCustomWidth = panelStyle?.width !== undefined;
  const hasCustomHeight = panelStyle?.height !== undefined;
  const headerBadgeLabel =
    topologyScope === 'full'
      ? fullGraph?.hostLabel ?? egoGraph?.current?.label ?? null
      : egoGraph?.current?.label ?? null;
  const footerSummaryText =
    (topologyScope === 'full'
      ? fullGraph?.summaryText ?? egoGraph?.summaryText
      : egoGraph?.summaryText) ?? '노드를 선택하면 연결 토폴로지를 표시합니다.';

  return (
    <aside
      ref={panelRef}
      style={panelStyle}
      onWheel={(e) => e.stopPropagation()}
      onPointerDown={bringToFront}
      role="dialog"
      aria-label="네트워크 토폴로지 맵"
      className={`${
        isFloating
          ? ''
          : 'fixed left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 z-[38] '
      }pointer-events-auto ${
        hasCustomWidth ? '' : 'w-[min(860px,calc(100vw-48px))] '
      }${
        hasCustomHeight ? '' : 'h-[min(600px,calc(100vh-96px))] '
      }flex flex-col rounded-2xl bg-slate-950/88 backdrop-blur-md border ${
        isDragging || isResizing
          ? 'border-cyan-300/75 shadow-[0_0_42px_rgba(0,240,255,0.28)]'
          : 'border-cyan-500/30 shadow-[0_0_36px_rgba(0,240,255,0.16)]'
      }`}
    >
      <div className="flex-1 min-h-0 flex flex-col overflow-hidden rounded-[15px]">
        {/* Draggable Window Header */}
        <div
          {...dragHandleProps}
          className={`shrink-0 px-3.5 py-2.5 border-b border-cyan-500/20 bg-slate-900/75 flex flex-wrap items-center justify-between gap-2 select-none touch-none ${
            isDragging ? 'cursor-grabbing' : 'cursor-grab'
          }`}
        >
          <div className="flex items-center gap-2 min-w-0">
            <GripVertical
              className="h-3.5 w-3.5 text-slate-500 shrink-0 -ml-1"
              aria-hidden="true"
            />
            <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-cyan-400/45 bg-cyan-500/15 text-cyan-200 shadow-[0_0_12px_rgba(0,240,255,0.2)]">
              <Network className="h-3.5 w-3.5" />
            </span>
            <span className="font-mono text-xs font-bold tracking-wider text-cyan-100 truncate">
              네트워크 토폴로지 맵
            </span>
            {headerBadgeLabel && (
              <span className="max-w-[200px] truncate rounded-full border border-cyan-400/45 bg-cyan-500/15 px-2.5 py-0.5 font-mono text-[10px] font-semibold text-cyan-100">
                {headerBadgeLabel}
              </span>
            )}
          </div>

          <div data-no-drag className="flex flex-wrap items-center gap-1.5 shrink-0">
            {/* 3D Topology Focus Toggle */}
            <button
              type="button"
              onClick={toggleTopologyFocusMode}
              aria-pressed={topologyFocusMode}
              className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[11px] font-semibold transition ${
                topologyFocusMode
                  ? 'border-cyan-400/70 bg-cyan-500/20 text-cyan-50 shadow-[0_0_14px_rgba(0,240,255,0.24)]'
                  : 'border-slate-700/80 bg-slate-950/80 text-slate-300 hover:border-cyan-400/50 hover:text-cyan-100'
              }`}
            >
              <Crosshair
                className={`h-3.5 w-3.5 ${
                  topologyFocusMode ? 'text-cyan-300 animate-pulse' : 'text-slate-400'
                }`}
              />
              <span>3D 토폴로지 포커스</span>
              <span
                className={`rounded-full border px-1.5 py-0 font-mono text-[9px] font-bold ${
                  topologyFocusMode
                    ? 'border-cyan-300/60 bg-cyan-400/25 text-cyan-100'
                    : 'border-slate-600/70 bg-slate-800/80 text-slate-400'
                }`}
              >
                {topologyFocusMode ? 'ON' : 'OFF'}
              </span>
            </button>

            {/* Scope Segmented Toggle: Full Multi-hop vs 1-Hop Ego */}
            <div
              role="group"
              aria-label="토폴로지 범위"
              className="inline-flex items-center rounded-lg border border-slate-800 bg-slate-950/85 p-0.5"
            >
              <button
                type="button"
                onClick={() => setTopologyScope('full')}
                aria-pressed={topologyScope === 'full'}
                title="전체 멀티홉 네트워크 맵 보기"
                className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 font-mono text-[10px] font-semibold transition ${
                  topologyScope === 'full'
                    ? 'border border-cyan-400/55 bg-cyan-500/20 text-cyan-100 shadow-[0_0_8px_rgba(0,240,255,0.16)]'
                    : 'border border-transparent text-slate-400 hover:text-slate-200'
                }`}
              >
                <Network className="h-3 w-3" />
                <span>전체 맵</span>
              </button>
              <button
                type="button"
                onClick={() => setTopologyScope('ego')}
                aria-pressed={topologyScope === 'ego'}
                title="선택 노드 중심 1-홉 관계 보기"
                className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 font-mono text-[10px] font-semibold transition ${
                  topologyScope === 'ego'
                    ? 'border border-cyan-400/55 bg-cyan-500/20 text-cyan-100 shadow-[0_0_8px_rgba(0,240,255,0.16)]'
                    : 'border border-transparent text-slate-400 hover:text-slate-200'
                }`}
              >
                <Crosshair className="h-3 w-3" />
                <span>1-홉</span>
              </button>
            </div>

            {/* View Toggle: Diagram vs List */}
            <div className="inline-flex items-center rounded-lg border border-slate-800 bg-slate-950/85 p-0.5">
              <button
                type="button"
                onClick={() => setTopologyViewMode('diagram')}
                className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 font-mono text-[10px] font-semibold transition ${
                  topologyViewMode === 'diagram'
                    ? 'border border-cyan-400/55 bg-cyan-500/20 text-cyan-100'
                    : 'border border-transparent text-slate-400 hover:text-slate-200'
                }`}
              >
                <GitBranch className="h-3 w-3" />
                <span>다이어그램</span>
              </button>
              <button
                type="button"
                onClick={() => setTopologyViewMode('list')}
                className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 font-mono text-[10px] font-semibold transition ${
                  topologyViewMode === 'list'
                    ? 'border border-cyan-400/55 bg-cyan-500/20 text-cyan-100'
                    : 'border border-transparent text-slate-400 hover:text-slate-200'
                }`}
              >
                <ListTree className="h-3 w-3" />
                <span>목록</span>
              </button>
            </div>

            <button
              type="button"
              onClick={resetLayout}
              title="창 위치·크기 초기화"
              aria-label="창 위치·크기 초기화"
              className="rounded-md p-1.5 text-slate-400 hover:bg-slate-800/70 hover:text-cyan-200 transition"
            >
              <RotateCcw className="h-3.5 w-3.5" />
            </button>

            <button
              type="button"
              onClick={() => setTopologyFloatingOpen(false)}
              title="토폴로지 창 닫기 (Esc)"
              aria-label="토폴로지 창 닫기"
              className="rounded-md p-1.5 text-slate-400 hover:bg-slate-800/70 hover:text-cyan-200 transition"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Main Body */}
        <div className="flex-1 min-h-0 flex flex-col p-3 overflow-hidden">
          {topologyViewMode === 'list' ? (
            egoGraph && egoGraph.current ? (
              <div className="flex-1 min-h-0 overflow-y-auto cosmos-scrollbar pr-1">
                <TopologyListView
                  expanded
                  graph={egoGraph}
                  onSelectNode={handleSelectNode}
                  onSelectSubnet={handleSelectSubnet}
                />
              </div>
            ) : (
              <div className="flex-1 flex flex-col items-center justify-center gap-3 rounded-xl border border-slate-800/80 bg-slate-900/45 p-6 text-center">
                <span className="flex h-11 w-11 items-center justify-center rounded-2xl border border-cyan-400/40 bg-cyan-500/15 text-cyan-200">
                  <Network className="h-5 w-5" />
                </span>
                <div className="text-sm font-semibold text-slate-100">
                  표시할 토폴로지 데이터가 없습니다
                </div>
              </div>
            )
          ) : topologyScope === 'full' ? (
            <TopologyDiagram
              variant="expanded"
              scope="full"
              fullGraph={fullGraph}
              selectedNode={selectedNode}
              onSelectNode={handleSelectNode}
              onDrillDownNode={handleDrillDownNode}
              onSelectSubnet={handleSelectSubnet}
              focusMode={topologyFocusMode}
            />
          ) : !selectedNode || !egoGraph || !egoGraph.current ? (
            <div className="flex-1 flex flex-col items-center justify-center gap-3 rounded-xl border border-slate-800/80 bg-slate-900/45 p-6 text-center">
              <span className="flex h-11 w-11 items-center justify-center rounded-2xl border border-cyan-400/40 bg-cyan-500/15 text-cyan-200">
                <Network className="h-5 w-5" />
              </span>
              <div className="space-y-1 max-w-sm">
                <div className="text-sm font-semibold text-slate-100">
                  선택된 노드가 없습니다
                </div>
                <p className="text-xs text-slate-400 leading-relaxed">
                  3D 우주 씬에서 노드를 선택하거나 중심 항성을 선택하면 연결 관계 다이어그램을 탐색할 수 있습니다.
                </p>
              </div>
              <div className="flex flex-wrap items-center justify-center gap-2">
                <button
                  type="button"
                  onClick={() =>
                    selectNode({
                      kind: 'core',
                      id: activeHostId,
                      hostId: activeHostId,
                    })
                  }
                  className="inline-flex items-center gap-1.5 rounded-xl border border-cyan-400/55 bg-cyan-500/20 px-3.5 py-2 text-xs font-semibold text-cyan-100 shadow-[0_0_16px_rgba(0,240,255,0.2)] transition hover:border-cyan-300/80 hover:bg-cyan-500/30"
                >
                  <Sparkles className="h-3.5 w-3.5 text-cyan-300" />
                  <span>My PC 중심 항성 선택</span>
                </button>
                <button
                  type="button"
                  onClick={() => setTopologyScope('full')}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-slate-700/80 bg-slate-900/80 px-3.5 py-2 text-xs font-semibold text-slate-200 transition hover:border-cyan-400/50 hover:bg-slate-800/85 hover:text-cyan-100"
                >
                  <Network className="h-3.5 w-3.5 text-cyan-300" />
                  <span>전체 멀티홉 맵으로 보기</span>
                </button>
              </div>
            </div>
          ) : (
            <TopologyDiagram
              variant="expanded"
              scope="ego"
              graph={egoGraph}
              selectedNode={selectedNode}
              onSelectNode={handleSelectNode}
              onSelectSubnet={handleSelectSubnet}
              focusMode={topologyFocusMode}
            />
          )}
        </div>

        {/* Footer Summary & Relation Legend */}
        <div className="shrink-0 px-3.5 py-2 border-t border-cyan-500/15 bg-slate-900/65 flex flex-wrap items-center justify-between gap-2 text-[10px]">
          <div className="flex items-center gap-1.5 min-w-0 font-mono text-slate-300">
            <Network className="h-3 w-3 text-cyan-300 shrink-0" />
            <span className="truncate">{footerSummaryText}</span>
          </div>

          <div className="flex flex-wrap items-center gap-3 text-slate-300 shrink-0">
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
          </div>
        </div>
      </div>

      {/* Tactile SF Resize Handles */}
      <div
        {...getResizeHandleProps('e')}
        className={`group absolute inset-y-3 -right-1.5 z-20 w-2 select-none touch-none ${RESIZE_EDGE_CURSOR.e}`}
      >
        <span
          className={`pointer-events-none absolute inset-y-2 left-[1px] w-[2px] rounded-full transition-all duration-150 ${
            activeResizeEdge === 'e'
              ? 'bg-cyan-300 opacity-100 shadow-[0_0_10px_rgba(34,211,238,0.85)]'
              : 'bg-cyan-400/75 opacity-0 group-hover:opacity-100 shadow-[0_0_8px_rgba(34,211,238,0.55)]'
          }`}
        />
      </div>

      <div
        {...getResizeHandleProps('s')}
        className={`group absolute inset-x-4 -bottom-1.5 z-20 h-2 select-none touch-none ${RESIZE_EDGE_CURSOR.s}`}
      >
        <span
          className={`pointer-events-none absolute inset-x-2 top-[1px] h-[2px] rounded-full transition-all duration-150 ${
            activeResizeEdge === 's'
              ? 'bg-cyan-300 opacity-100 shadow-[0_0_10px_rgba(34,211,238,0.85)]'
              : 'bg-cyan-400/75 opacity-0 group-hover:opacity-100 shadow-[0_0_8px_rgba(34,211,238,0.55)]'
          }`}
        />
      </div>

      <div
        {...getResizeHandleProps('se')}
        className={`group absolute -bottom-0.5 -right-0.5 z-30 flex h-5 w-5 items-end justify-end p-1 select-none touch-none ${RESIZE_EDGE_CURSOR.se}`}
      >
        <svg
          viewBox="0 0 12 12"
          aria-hidden="true"
          className={`h-2.5 w-2.5 transition-all duration-150 ${
            activeResizeEdge === 'se'
              ? 'text-cyan-200 drop-shadow-[0_0_6px_rgba(34,211,238,0.95)] scale-110'
              : 'text-cyan-400/45 group-hover:text-cyan-200 group-hover:drop-shadow-[0_0_5px_rgba(34,211,238,0.75)]'
          }`}
        >
          <path
            d="M10.5 3.5L3.5 10.5M10.5 7.5L7.5 10.5"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
          />
        </svg>
      </div>

      {isFloating && (
        <>
          <div
            {...getResizeHandleProps('w')}
            className={`group absolute inset-y-3 -left-1.5 z-20 w-2 select-none touch-none ${RESIZE_EDGE_CURSOR.w}`}
          >
            <span
              className={`pointer-events-none absolute inset-y-2 right-[1px] w-[2px] rounded-full transition-all duration-150 ${
                activeResizeEdge === 'w'
                  ? 'bg-cyan-300 opacity-100 shadow-[0_0_10px_rgba(34,211,238,0.85)]'
                  : 'bg-cyan-400/75 opacity-0 group-hover:opacity-100 shadow-[0_0_8px_rgba(34,211,238,0.55)]'
              }`}
            />
          </div>

          <div
            {...getResizeHandleProps('n')}
            className={`group absolute inset-x-4 -top-1.5 z-20 h-2 select-none touch-none ${RESIZE_EDGE_CURSOR.n}`}
          >
            <span
              className={`pointer-events-none absolute inset-x-2 bottom-[1px] h-[2px] rounded-full transition-all duration-150 ${
                activeResizeEdge === 'n'
                  ? 'bg-cyan-300 opacity-100 shadow-[0_0_10px_rgba(34,211,238,0.85)]'
                  : 'bg-cyan-400/75 opacity-0 group-hover:opacity-100 shadow-[0_0_8px_rgba(34,211,238,0.55)]'
              }`}
            />
          </div>

          <div
            {...getResizeHandleProps('sw')}
            className={`group absolute -bottom-0.5 -left-0.5 z-30 flex h-5 w-5 items-end justify-start p-1 select-none touch-none ${RESIZE_EDGE_CURSOR.sw}`}
          >
            <svg
              viewBox="0 0 12 12"
              aria-hidden="true"
              className={`h-2.5 w-2.5 transition-all duration-150 ${
                activeResizeEdge === 'sw'
                  ? 'text-cyan-200 drop-shadow-[0_0_6px_rgba(34,211,238,0.95)] scale-110'
                  : 'text-cyan-400/40 group-hover:text-cyan-200 group-hover:drop-shadow-[0_0_5px_rgba(34,211,238,0.75)]'
              }`}
            >
              <path
                d="M1.5 3.5L8.5 10.5M1.5 7.5L4.5 10.5"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
              />
            </svg>
          </div>

          <div
            {...getResizeHandleProps('nw')}
            className={`group absolute -top-1 -left-1 z-30 h-3.5 w-3.5 select-none touch-none ${RESIZE_EDGE_CURSOR.nw}`}
          >
            <span
              className={`pointer-events-none absolute top-1 left-1 h-2 w-2 rounded-tl-md border-t-2 border-l-2 transition-opacity duration-150 ${
                activeResizeEdge === 'nw'
                  ? 'border-cyan-300 opacity-100'
                  : 'border-cyan-400/80 opacity-0 group-hover:opacity-100'
              }`}
            />
          </div>

          <div
            {...getResizeHandleProps('ne')}
            className={`group absolute -top-1 -right-1 z-30 h-3.5 w-3.5 select-none touch-none ${RESIZE_EDGE_CURSOR.ne}`}
          >
            <span
              className={`pointer-events-none absolute top-1 right-1 h-2 w-2 rounded-tr-md border-t-2 border-r-2 transition-opacity duration-150 ${
                activeResizeEdge === 'ne'
                  ? 'border-cyan-300 opacity-100'
                  : 'border-cyan-400/80 opacity-0 group-hover:opacity-100'
              }`}
            />
          </div>
        </>
      )}
    </aside>
  );
}
