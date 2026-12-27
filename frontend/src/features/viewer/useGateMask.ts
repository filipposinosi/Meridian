import { useEffect, useMemo, useRef, useState } from 'react';
import { setCineGateMask } from '../../lib/cineProgram';
import { findBrainMask } from './brainMask';
import { sameGrid } from './gateWindow';
import { resolveTissueLayer } from './tissue';
import type { TreeNode } from './fileTree';

/** Every file path in the subject tree (unfiltered: masks and segmentations are hidden from the Files list). */
export function treeFilePaths(node: TreeNode | null, acc: string[] = []): string[] {
  if (!node) return acc;
  if (node.type === 'file') acc.push(node.path);
  node.children?.forEach(c => treeFilePaths(c, acc));
  return acc;
}

interface Options {
  nv: any;
  subject: string;
  tree: TreeNode | null;
  /** Loaded volume layers (subject-relative path + NiiVue volume). */
  layers: { path: string; volume: any }[];
  /** Fetches the mask as an NVImage that is NOT added to nv.volumes. */
  loadMask: (path: string) => Promise<any>;
  /** Bumped when a layer's preset changes (re-evaluates gating; the mask is only re-applied if its inputs changed). */
  version?: unknown;
  /** The cinematic look's state: the mask is re-applied when the look (re)activates. */
  cineKey?: unknown;
}

/**
 * Hands the subject's brain mask to the cinematic renderer while a layer has a gated tissue preset.
 * Returns `gateMissing(path)`: true when that layer is gated but the subject has no usable brain mask (none found by name,
 * or the one found is on another grid than the layer).
 * ponytail: one loaded mask at a time (the first gated layer's); per-layer masks if two gated layers need different ones.
 */
export function useGateMask({ nv, subject, tree, layers, loadMask, version, cineKey }: Options) {
  const files = useMemo(() => treeFilePaths(tree), [tree]);
  const gatedOf = (volume: any) => {
    try { return nv ? resolveTissueLayer(nv, volume)?.gate ?? null : null; } catch { return null; }
  };
  const gated = layers.flatMap(l => { const g = gatedOf(l.volume); return g ? [{ path: l.path, gate: g }] : []; });
  // A mask found by name but on another grid than the layer it would gate is not used (see sameGrid).
  const [rejected, setRejected] = useState<string | null>(null);
  const found = (path: string) => findBrainMask(path, files);
  const maskFor = (path: string) => { const m = found(path); return m && m === rejected ? null : m; };
  const first = gated[0];
  const maskPath = first ? found(first.path) : null;
  const firstVolume = first ? layers.find(l => l.path === first.path)?.volume : null;

  const loadMaskRef = useRef(loadMask);
  loadMaskRef.current = loadMask;
  const cache = useRef<{ subject: string; path: string; image: any } | null>(null);
  const token = useRef(0);
  // Last successful apply: setCineGateMask permutes + builds the distance field on the CPU, so an unchanged call is skipped.
  // Each layer cuts the one field at its own preset's dilation (layerGates), so dilation is not part of the key.
  const applied = useRef<{ nv: any; path: string; cineKey: unknown } | null>(null);
  const apply = (image: any, path: string) => {
    // ponytail: checked against the first gated layer only; per-layer masks if gated layers sit on different grids.
    if (!sameGrid(firstVolume, image)) {
      setCineGateMask(nv, null);
      applied.current = null;
      setRejected(path);
      return;
    }
    setRejected(r => (r === path ? null : r));
    const a = applied.current;
    if (a && a.nv === nv && a.path === path && a.cineKey === cineKey) return;
    setCineGateMask(nv, image);
    applied.current = { nv, path, cineKey };
  };

  useEffect(() => {
    if (!nv || !maskPath) { if (nv) setCineGateMask(nv, null); applied.current = null; return; }
    const mine = ++token.current;
    const cached = cache.current;
    if (cached && cached.subject === subject && cached.path === maskPath) {
      apply(cached.image, maskPath);
      return;
    }
    loadMaskRef.current(maskPath).then(image => {
      if (token.current !== mine) return; // subject / layer / preset changed while loading: discard
      cache.current = { subject, path: maskPath, image };
      apply(image, maskPath);
    }).catch(() => { if (token.current === mine) { setCineGateMask(nv, null); applied.current = null; } });
    return () => { token.current++; };
  }, [nv, subject, maskPath, firstVolume, version, cineKey]);

  // Subject switch (or unmount): drop the mask and the cached image.
  useEffect(() => () => {
    cache.current = null;
    applied.current = null;
    if (nv) setCineGateMask(nv, null);
  }, [nv, subject]);

  const isGated = (path: string) => gated.some(g => g.path === path);
  return {
    gateMissing: (path: string) => isGated(path) && !maskFor(path),
    gateBound: (path: string) => isGated(path) && !!maskFor(path),
    /** The mask file gating this layer (shown in the inspector, so a wrong pick is visible), or null. */
    gateMaskFor: (path: string) => (isGated(path) ? maskFor(path) : null),
  };
}
