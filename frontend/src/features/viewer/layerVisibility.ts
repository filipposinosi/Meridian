import { SKIN_LAYER_PATH } from './colormaps';

export type VisibilityAction = 'unloadMesh' | 'unloadVolume' | 'loadSkin' | 'loadFile';

export interface VisibilityState {
  meshLoaded: boolean;
  volumeLoaded: boolean;
}

// Decides what a show/hide toggle on a rail layer should do. The synthetic skin
// layer has no file on the backend, so when it is not loaded it must be generated
// (loadSkin) rather than fetched (loadFile), which would 404.
export const visibilityAction = (path: string, state: VisibilityState): VisibilityAction => {
  if (state.meshLoaded) return 'unloadMesh';
  if (state.volumeLoaded) return 'unloadVolume';
  if (path === SKIN_LAYER_PATH) return 'loadSkin';
  return 'loadFile';
};
