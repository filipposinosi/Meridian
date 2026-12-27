import { SKIN_LAYER_PATH } from './colormaps';

/** Adding from the Files list: the skin is regenerated, anything else is a file; nothing while a layer is loading. */
export function addLayerFromList(
  path: string,
  h: { isAddingFile: boolean; loadSkinLayer: () => Promise<void>; addFileToRail: (p: string) => void },
): void {
  if (h.isAddingFile) return;
  if (path === SKIN_LAYER_PATH) void h.loadSkinLayer();
  else h.addFileToRail(path);
}
