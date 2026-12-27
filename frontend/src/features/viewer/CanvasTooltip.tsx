import { forwardRef, useImperativeHandle, useState } from 'react';

export interface CanvasTooltipHandle {
  setLabel: (name: string | null) => void;
  setPos: (pos: { x: number; y: number } | null) => void;
}

/** Parcellation hover tooltip. Owns its own state so canvas hover never re-renders the viewer. */
export const CanvasTooltip = forwardRef<CanvasTooltipHandle>(function CanvasTooltip(_, ref) {
  const [name, setName] = useState<string | null>(null);
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null);
  useImperativeHandle(ref, () => ({ setLabel: setName, setPos }), []);
  if (!name || !pos) return null;
  return <div className="recap-canvas-tooltip" style={{ left: pos.x + 14, top: pos.y + 14 }}>{name}</div>;
});
