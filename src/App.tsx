import { useEffect } from 'react';
import { PrismHud } from './hud/PrismHud';
import { CosmosCanvas } from './scene/CosmosCanvas';
import { usePrismStore } from './store/usePrismStore';

export default function App(): JSX.Element {
  const startStream = usePrismStore((s) => s.startStream);

  useEffect(() => {
    void startStream();
  }, [startStream]);

  return (
    <div className="relative w-screen h-screen overflow-hidden bg-[#030712] text-slate-100 select-none">
      <CosmosCanvas />
      <PrismHud />
    </div>
  );
}
