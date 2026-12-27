import { describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useTractEditor } from './useTractEditor';

// Two streamlines of three points each.
const makeMesh = () => ({
  pts: new Float32Array(18).map((_, i) => i),
  offsetPt0: Uint32Array.from([0, 3, 6]),
  updateFibers: vi.fn(),
});

describe('useTractEditor mesh rebuild', () => {
  it('a mesh edit updates the mesh and redraws; it never re-uploads the volumes', () => {
    const mesh = makeMesh();
    const nv: any = { gl: {}, updateGLVolume: vi.fn(), drawScene: vi.fn() };
    const nvRef = { current: nv };
    const meshOverlayMap = { 'a.tck': mesh }; // stable identity: the hook re-snapshots when the map changes
    const { result } = renderHook(() => useTractEditor({ nvRef, meshOverlayMap }));
    act(() => { result.current.setEditMode(true); });
    nv.drawScene.mockClear();
    mesh.updateFibers.mockClear();
    act(() => { result.current.resetAll(); });
    expect(mesh.updateFibers).toHaveBeenCalledTimes(1);
    expect(nv.drawScene).toHaveBeenCalled();
    expect(nv.updateGLVolume).not.toHaveBeenCalled();
    expect(mesh.offsetPt0.length).toBe(3);
  });

  it('getEditedBlob targets a requested tractPath instead of only the first entry', () => {
    const mA = makeMesh();
    const mB = {
      pts: new Float32Array(27).map((_, i) => i + 100),
      offsetPt0: Uint32Array.from([0, 3, 6, 9]),
      updateFibers: vi.fn(),
    };
    const nv: any = { gl: {}, updateGLVolume: vi.fn(), drawScene: vi.fn() };
    const nvRef = { current: nv };
    const meshOverlayMap = { 'a.tck': mA, 'b.tck': mB };
    const { result } = renderHook(() => useTractEditor({ nvRef, meshOverlayMap }));
    act(() => { result.current.setEditMode(true); });
    const blobA = result.current.getEditedBlob('a.tck');
    const blobB = result.current.getEditedBlob('b.tck');
    expect(blobA).not.toBeNull();
    expect(blobB).not.toBeNull();
    expect(blobB!.size).toBeGreaterThan(blobA!.size);
    expect(result.current.getEditedBlob('missing.tck')).toBeNull();
  });
});

describe('useTractEditor and displaced tissue', () => {
  it('refuses to start editing while displaced, so displaced points can never be saved', () => {
    const nv: any = { gl: {}, updateGLVolume: vi.fn(), drawScene: vi.fn() };
    const nvRef = { current: nv };
    const meshOverlayMap = { 'a.tck': makeMesh() };
    const notify = vi.fn();
    let displaced = true;
    const { result } = renderHook(() => useTractEditor({ nvRef, meshOverlayMap, notify, isDisplaced: () => displaced }));
    act(() => { result.current.toggleEditMode(); });
    expect(result.current.editMode).toBe(false);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(result.current.getEditedBlob('a.tck')).toBeNull();
    displaced = false;
    act(() => { result.current.toggleEditMode(); });
    expect(result.current.editMode).toBe(true);
  });
});

describe('useTractEditor preview', () => {
  it('an unchanged preview set does not rebuild the mesh', () => {
    // Streamline 0 lies at x=0.1..0.3, streamline 1 far outside the box.
    const mesh = {
      pts: Float32Array.from([0.1, 0.1, 0, 0.2, 0.1, 0, 0.3, 0.1, 0, 5, 5, 0, 5.1, 5, 0, 5.2, 5, 0]),
      offsetPt0: Uint32Array.from([0, 3, 6]),
      updateFibers: vi.fn(),
    };
    const nv: any = {
      gl: {}, updateGLVolume: vi.fn(), drawScene: vi.fn(),
      volumes: [{ extentsMin: [0, 0, 0], extentsMax: [1, 1, 1] }],
    };
    const nvRef = { current: nv };
    const meshOverlayMap = { 'a.tck': mesh };
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb: FrameRequestCallback) => { cb(0); return 1; });
    // Identity world->screen on a 1x1 pane: x in [0,1] maps to [0.5,1] px.
    const m = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    const pane: any = { axCorSag: 0, rect: { x: 0, y: 0, width: 100, height: 100 }, worldToScreen: m, fovMM: null, leftTopMM: null, sliceFrac: null };
    const { result } = renderHook(() => useTractEditor({ nvRef, meshOverlayMap }));
    act(() => { result.current.setEditMode(true); });
    act(() => { result.current.setPrimitiveType('box'); });
    act(() => { result.current.beginDraw(pane, 0, 0); });
    mesh.updateFibers.mockClear();
    act(() => { result.current.updateDraw(100, 100); }); // streamline 0 enters the preview
    expect(mesh.updateFibers).toHaveBeenCalledTimes(1);
    mesh.updateFibers.mockClear();
    act(() => { result.current.updateDraw(99, 100); }); // same preview set
    act(() => { result.current.updateDraw(98, 100); });
    expect(mesh.updateFibers).not.toHaveBeenCalled();
    raf.mockRestore();
  });
});
