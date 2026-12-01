import { ControlDock } from './ControlDock';
import { ElevationBanner } from './ElevationBanner';
import { FilterPanel } from './FilterPanel';
import { NodeInspector } from './NodeInspector';
import { TopTelemetryBar } from './TopTelemetryBar';

export function PrismHud(): JSX.Element {
  return (
    <div className="pointer-events-none fixed inset-0 z-30 flex flex-col justify-between p-3 sm:p-4">
      {/* Top Telemetry + Elevation Fallback Notice */}
      <div className="flex flex-col">
        <TopTelemetryBar />
        <ElevationBanner />
      </div>

      {/* Middle Floating Panels: Left Filter & Warp, Right Slide-in Node Inspector */}
      <div className="flex-1 min-h-0 flex items-start justify-between gap-3 py-3">
        <FilterPanel />
        <NodeInspector />
      </div>

      {/* Bottom Capture Mode & Simulation Preset Dock */}
      <div className="flex justify-center">
        <ControlDock />
      </div>
    </div>
  );
}
