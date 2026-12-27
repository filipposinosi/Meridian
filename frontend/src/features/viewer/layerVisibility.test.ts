import { describe, it, expect } from 'vitest';
import { visibilityAction } from './layerVisibility';
import { SKIN_LAYER_PATH } from './colormaps';

const none = { meshLoaded: false, volumeLoaded: false };

describe('visibilityAction', () => {
  it('unloads a loaded mesh regardless of path', () => {
    expect(visibilityAction(SKIN_LAYER_PATH, { meshLoaded: true, volumeLoaded: false })).toBe('unloadMesh');
    expect(visibilityAction('sub/anat/t1.nii.gz', { meshLoaded: true, volumeLoaded: false })).toBe('unloadMesh');
  });

  it('unloads a loaded volume', () => {
    expect(visibilityAction('sub/anat/t1.nii.gz', { meshLoaded: false, volumeLoaded: true })).toBe('unloadVolume');
  });

  it('regenerates the skin layer when hidden, instead of fetching it', () => {
    expect(visibilityAction(SKIN_LAYER_PATH, none)).toBe('loadSkin');
  });

  it('loads a regular file when nothing is loaded', () => {
    expect(visibilityAction('sub/anat/t1.nii.gz', none)).toBe('loadFile');
  });
});
