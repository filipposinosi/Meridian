// Purpose-based dependency bundles shown as big cards in the first-run wizard.
// Same set as the desktop setup window (electron/setup-runtime.cjs SETUP_BUNDLES).
// Docker is listed wherever a bundle's tools run in containers (FastSurfer for segmentation).
export interface DependencyBundle {
  id: 'core' | 'tractography' | 'segmentation';
  icon: string;
  deps: string[];
}

export const DEPENDENCY_BUNDLES: DependencyBundle[] = [
  { id: 'core', icon: 'solar:layers-minimalistic-bold-duotone', deps: ['docker', 'synthstrip'] },
  { id: 'tractography', icon: 'solar:branching-paths-up-bold-duotone', deps: ['docker', 'scilpy', 'tractseg'] },
  { id: 'segmentation', icon: 'solar:brain-bold-duotone', deps: ['docker', 'gliomoda', 'synthseg'] },
];

/** '~1.5 GB Docker image' / '~150 MB' -> bytes (decimal). Unparseable -> 0. */
export function sizeBytes(estimate?: string): number {
  const m = /~?\s*(\d+(?:\.\d+)?)\s*(GB|MB)/i.exec(estimate ?? '');
  if (!m) return 0;
  return Number(m[1]) * (m[2].toUpperCase() === 'GB' ? 1e9 : 1e6);
}

export function formatBytes(bytes: number): string {
  return bytes >= 1e9 ? `~${Math.round(bytes / 1e9)} GB` : `~${Math.max(1, Math.round(bytes / 1e6))} MB`;
}

/** Install order: Docker before anything that runs in it; otherwise keep the given order. */
export function installOrder(keys: string[], requires: (key: string) => string[] | undefined): string[] {
  const set = new Set(keys);
  const out: string[] = [];
  const visit = (k: string) => {
    if (out.includes(k)) return;
    (requires(k) ?? []).filter((r) => set.has(r)).forEach(visit);
    out.push(k);
  };
  keys.forEach(visit);
  return out;
}
