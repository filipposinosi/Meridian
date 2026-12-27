import { setLayerModality, setLayerTissuePreset } from './renderPresets';
import {
  defaultOverlayTissuePreset,
  defaultTissuePresetFor,
  findVolume,
  getTissuePref,
  requestTissueLook,
  setTissueCustomStops,
  setTissueMacro,
} from './tissue';

export const tissueKey = (subject: string, path: string) => `meridian.viewer.tissue.${subject}:${path}`;

/** Re-applies a layer's saved tissue preset / modality (call once after the volume is loaded). */
export function restoreTissue(nv: any, volume: number | string, subject: string, path: string): void {
  try {
    const raw = localStorage.getItem(tissueKey(subject, path));
    if (raw !== null) {
      const saved = JSON.parse(raw);
      if (!saved || typeof saved !== 'object') return;
      if (saved.modality) setLayerModality(nv, volume, saved.modality);
      if ('preset' in saved) setLayerTissuePreset(nv, volume, saved.preset);
      if (Array.isArray(saved.customStops)) setTissueCustomStops(nv, volume, saved.customStops);
      if (typeof saved.shiftPct === 'number' || typeof saved.density === 'number') {
        setTissueMacro(nv, volume, { shiftPct: saved.shiftPct, density: saved.density });
      }
    } else {
      // First time this volume is loaded, no user override yet. The background takes its modality's default; a
      // continuous gray overlay with a recognised modality (FLAIR over a T1) takes its own; anything else stays plain.
      const v = findVolume(nv, volume);
      if (v) {
        const isBg = nv.volumes?.[0] === v;
        const def = isBg ? defaultTissuePresetFor(nv, volume) : defaultOverlayTissuePreset(nv, volume);
        if (def && setLayerTissuePreset(nv, volume, def)) {
          // Saved right away: the preset's look is applied once, not on every reload over the user's tweaks.
          // A choice of "no preset" is saved too (preset: null), so it is respected on the next load.
          saveTissue(nv, volume, subject, path);
          // Only the background's preset sets the global feel sliders; an overlay's never does.
          if (isBg) requestTissueLook(nv, def, volume);
        }
      }
    }
  } catch { /* storage unavailable or stale preset id: keep defaults */ }
}

/** Remembers the layer's current tissue preset / modality override and custom curve adjustments. */
export function saveTissue(nv: any, volume: number | string, subject: string, path: string): void {
  const cur = getTissuePref(nv, volume);
  try {
    localStorage.setItem(
      tissueKey(subject, path),
      JSON.stringify({
        preset: cur?.preset ?? null,
        modality: cur?.modality ?? null,
        customStops: cur?.customStops ?? null,
        shiftPct: cur?.shiftPct ?? 0,
        density: cur?.density ?? 1,
      })
    );
  } catch { /* best-effort */ }
}
