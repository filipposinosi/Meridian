import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { TractActions, type TractActionsProps } from './TractActions';
import { NetworkActions } from './NetworkActions';
import { LayerActions } from './LayerActions';
import { en } from '../../locales/en';
import { addLayerFromList } from './layerAdd';
import { SKIN_LAYER_PATH } from './colormaps';

afterEach(cleanup);
// The Tooltip wrapper is itself role=button; target the real <button>.
const btn = (name: string) => screen.getAllByRole('button', { name }).find(e => e.tagName === 'BUTTON')!;

const tractProps = (over: Partial<TractActionsProps> = {}): TractActionsProps => ({
  tract: { name: 'CST_L.tck', path: 'processed/tracts/CST_L.tck' },
  mode: 'solid' as const, onCycleMode: vi.fn(), addLabel: vi.fn(), commitTractRename: vi.fn(async () => {}),
  deleteConfirmTract: null, deleteLabel: vi.fn(async () => {}), expandedTractROI: null, filteringTracts: new Set(),
  getTractColor: () => [255, 0, 0, 255], handleDeleteTract: vi.fn(async () => {}), handleFilterTract: vi.fn(async () => {}),
  hiddenLabels: new Set(), isTractDirectional: () => false, labels: [],
  launchBundleTracking: vi.fn(async () => {}), loadTractROIs: vi.fn(async () => {}), menuAnchor: null, removeRoiGroup: vi.fn(),
  renameCancelledRef: { current: false }, renameROIFile: vi.fn(async () => {}), renamingTract: null, selectRoiLabel: vi.fn(),
  selectedLabel: 0, setColorPickerAnchor: vi.fn(), setColorPickerTarget: vi.fn(), setDeleteConfirmTract: vi.fn(),
  setExpandedTractROI: vi.fn(), setHoveredTractPath: vi.fn(), setLabels: vi.fn(), setMenuAnchor: vi.fn(), setRenamingTract: vi.fn(),
  setShowTractometryModal: vi.fn(), toggleLabelVisibility: vi.fn(), ...over,
});

describe('inspector actions', () => {
  it('keeps every tract action reachable for the selected tract', () => {
    const p = tractProps();
    render(<TractActions {...p} />);
    fireEvent.click(btn(en.subjectRecap.inspector.filter));
    expect(p.handleFilterTract).toHaveBeenCalledWith('processed/tracts/CST_L.tck');
    fireEvent.click(btn(en.subjectRecap.inspector.tracking));
    expect(p.launchBundleTracking).toHaveBeenCalled();
    fireEvent.click(btn(en.subjectRecap.inspector.profile));
    expect(p.setShowTractometryModal).toHaveBeenCalledWith(true);
    fireEvent.click(btn(en.subjectRecap.inspector.color));
    expect(p.setColorPickerTarget).toHaveBeenCalledWith({ kind: 'tract', id: 'processed/tracts/CST_L.tck' });
    fireEvent.click(btn(en.subjectRecap.inspector.rois));
    expect(p.setExpandedTractROI).toHaveBeenCalledWith('processed/tracts/CST_L.tck');
    fireEvent.click(btn(en.subjectRecap.inspector.delete));
    expect(p.setDeleteConfirmTract).toHaveBeenCalledWith('processed/tracts/CST_L.tck');
  });

  it('exposes network streamlines, colour and remove without a manual mesh toggle', () => {
    const f = { cycle: vi.fn(), onColor: vi.fn(), toggleStreamlines: vi.fn(), remove: vi.fn() };
    render(<NetworkActions netKey="a::7networks::Vis" color={[0, 1, 2, 255]} isVisible streamlinesOn={false} mode="solid" onCycleMode={f.cycle} {...f} />);
    fireEvent.click(btn(en.subjectRecap.inspector.streamlines));
    fireEvent.click(btn(en.subjectRecap.inspector.color));
    expect(screen.queryAllByRole('button', { name: /as mesh|as volume/i })).toHaveLength(0);
    fireEvent.click(btn(en.common.remove));
    expect(f.toggleStreamlines).toHaveBeenCalled();
    expect(f.onColor).toHaveBeenCalled();
    expect(f.remove).toHaveBeenCalled();
  });

  it('exposes layer reference and remove without a manual mesh toggle; the star is hidden for label volumes', () => {
    const base = {
      label: 'FA', isVisible: true, isAddingFile: false, firstAnatVolume: 'T1.nii.gz', referencePath: 'T1.nii.gz',
      onSetReference: vi.fn(), isMesh: false, removeFileFromRail: vi.fn(),
      renderInlineLayerOpacity: () => <span />, renderLayerColormapPicker: () => <span />, renderLayerControls: () => <div data-testid="controls" />,
      mode: 'solid' as const, onCycleMode: vi.fn(), revealFileInTree: vi.fn(),
    };
    const { rerender } = render(<LayerActions {...base} path="processed/FA.nii.gz" />);
    fireEvent.click(btn(en.subjectRecap.inspector.setReference));
    expect(base.onSetReference).toHaveBeenCalledWith('processed/FA.nii.gz');
    expect(screen.queryAllByRole('button', { name: /as mesh|as volume/i })).toHaveLength(0);
    fireEvent.click(btn(en.common.remove));
    expect(base.removeFileFromRail).toHaveBeenCalledWith('processed/FA.nii.gz');
    expect(screen.getByTestId('controls')).toBeTruthy();
    rerender(<LayerActions {...base} path="processed/lesion_mask.nii.gz" />);
    expect(screen.queryAllByRole('button', { name: en.subjectRecap.liveReg.setReference }).find(e => e.tagName === 'BUTTON')).toBeUndefined();
  });

  it('deletes a layer file only after the inline confirm, never for the main volume or skin', () => {
    const onDeleteFile = vi.fn();
    const base = {
      isVisible: true, isAddingFile: false, firstAnatVolume: 'T1.nii.gz', referencePath: 'T1.nii.gz',
      onSetReference: vi.fn(), isMesh: false, removeFileFromRail: vi.fn(),
      renderInlineLayerOpacity: () => <span />, renderLayerColormapPicker: () => <span />, renderLayerControls: () => null,
      mode: 'solid' as const, onCycleMode: vi.fn(), revealFileInTree: vi.fn(), onDeleteFile,
    };
    const { rerender } = render(<LayerActions {...base} path="processed/FA.nii.gz" />);
    fireEvent.click(btn(en.subjectRecap.inspector.deleteFile));
    expect(onDeleteFile).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: en.visualization.delete }));
    expect(onDeleteFile).toHaveBeenCalledWith('processed/FA.nii.gz');
    rerender(<LayerActions {...base} path="T1.nii.gz" />);
    expect(screen.queryAllByRole('button', { name: en.subjectRecap.inspector.deleteFile })).toHaveLength(0);
    rerender(<LayerActions {...base} path={SKIN_LAYER_PATH} />);
    expect(screen.queryAllByRole('button', { name: en.subjectRecap.inspector.deleteFile })).toHaveLength(0);
  });

  it('routes the skin to loadSkinLayer, files to addFileToRail, and ignores adds while a layer loads', () => {
    const h = { isAddingFile: false, loadSkinLayer: vi.fn(async () => {}), addFileToRail: vi.fn() };
    addLayerFromList(SKIN_LAYER_PATH, h);
    expect(h.loadSkinLayer).toHaveBeenCalledTimes(1);
    expect(h.addFileToRail).not.toHaveBeenCalled();
    addLayerFromList('sub/anat/lesion.nii.gz', h);
    expect(h.addFileToRail).toHaveBeenCalledWith('sub/anat/lesion.nii.gz');
    addLayerFromList('x.nii.gz', { ...h, isAddingFile: true });
    addLayerFromList(SKIN_LAYER_PATH, { ...h, isAddingFile: true });
    expect(h.addFileToRail).toHaveBeenCalledTimes(1);
    expect(h.loadSkinLayer).toHaveBeenCalledTimes(1);
  });

  describe('layer star and detail gating', () => {
    const base = {
      label: 'FA', isVisible: true, isAddingFile: false, firstAnatVolume: 'T1.nii.gz', referencePath: 'T1.nii.gz',
      onSetReference: vi.fn(), isMesh: false, removeFileFromRail: vi.fn(),
      renderInlineLayerOpacity: () => <span />, renderLayerColormapPicker: () => <span data-testid="cmap" />,
      renderLayerControls: () => <div data-testid="controls" />, mode: 'solid' as const, onCycleMode: vi.fn(), revealFileInTree: vi.fn(),
    };
    const star = () => screen.queryAllByRole('button', { name: /reference/i }).find(e => e.tagName === 'BUTTON');

    it('disables the star while the layer is registering', () => {
      render(<LayerActions {...base} path="processed/FA.nii.gz" isRegistering={() => true} />);
      expect((star() as HTMLButtonElement).disabled).toBe(true);
    });
    it('hides the star for the skin and for mesh layers', () => {
      const { rerender } = render(<LayerActions {...base} path={SKIN_LAYER_PATH} />);
      expect(star()).toBeUndefined();
      rerender(<LayerActions {...base} path="processed/FA.nii.gz" isMesh />);
      expect(star()).toBeUndefined();
    });
    it('a hidden layer shows neither the colormap picker nor the details', () => {
      render(<LayerActions {...base} path="processed/FA.nii.gz" isVisible={false} />);
      expect(screen.queryByTestId('cmap')).toBeNull();
      expect(screen.queryByTestId('controls')).toBeNull();
    });
    it('shows the registration-in-progress message while a file is being added', () => {
      render(<LayerActions {...base} path={null} isAddingFile />);
      expect(screen.getByText(/Aligning/)).toBeTruthy();
    });
  });

  describe('tract action gating', () => {
    const P = 'processed/tracts/CST_L.tck';
    it('hides the filter for an already filtered tract and disables it while filtering', () => {
      const { rerender } = render(<TractActions {...tractProps({ tract: { name: 'CST_L_filtered.tck', path: P } })} />);
      expect(screen.queryAllByRole('button', { name: en.subjectRecap.inspector.filter })).toHaveLength(0);
      rerender(<TractActions {...tractProps({ filteringTracts: new Set([P]) })} />);
      expect((btn(en.subjectRecap.inspector.filter) as HTMLButtonElement).disabled).toBe(true);
    });
    it('ROI groups have no filter, tractometry or colour; removal skips the confirmation', () => {
      const V = 'generated/roi_groups/Untitled';
      const p = tractProps({ tract: { name: 'Untitled', path: V } });
      render(<TractActions {...p} />);
      for (const n of [en.subjectRecap.inspector.filter, en.subjectRecap.inspector.profile, en.subjectRecap.inspector.color, en.subjectRecap.inspector.tracking]) {
        expect(screen.queryAllByRole('button', { name: n })).toHaveLength(0);
      }
      fireEvent.click(btn(en.subjectRecap.inspector.removeGroup));
      expect(p.removeRoiGroup).toHaveBeenCalledWith(V);
      expect(p.setDeleteConfirmTract).not.toHaveBeenCalled();
    });
    it('ROI group removal is a ghost button, not danger', () => {
      render(<TractActions {...tractProps({ tract: { name: 'Untitled', path: 'generated/roi_groups/Untitled' } })} />);
      expect(btn(en.subjectRecap.inspector.removeGroup).className).not.toContain('danger');
    });
    it('Distance to lesion scrolls to the panel only when the subject has a lesion', () => {
      const go = vi.fn();
      const { unmount } = render(<TractActions {...tractProps({ onLesionDistance: go })} />);
      fireEvent.click(btn(en.subjectRecap.inspector.lesionDistance));
      expect(go).toHaveBeenCalled();
      unmount();
      render(<TractActions {...tractProps()} />);
      expect(screen.queryAllByRole('button', { name: en.subjectRecap.inspector.lesionDistance })).toHaveLength(0);
    });
    it('an ROI group with labels can launch bundle tracking', () => {
      const V = 'generated/roi_groups/Untitled';
      render(<TractActions {...tractProps({ tract: { name: 'Untitled', path: V }, labels: [{ id: 1, name: 'include', value: 1, tractPath: V }] })} />);
      expect(btn(en.subjectRecap.inspector.tracking)).toBeTruthy();
    });
    it('delete asks for confirmation, then deletes', () => {
      const P2 = P;
      const p = tractProps({ deleteConfirmTract: P2 });
      render(<TractActions {...p} />);
      fireEvent.click(btn(en.subjectRecap.inspector.delete));
      expect(p.setDeleteConfirmTract).toHaveBeenCalled();
      const anchor = document.createElement('button');
      document.body.appendChild(anchor);
      cleanup();
      render(<TractActions {...tractProps({ deleteConfirmTract: P2, menuAnchor: anchor, handleDeleteTract: p.handleDeleteTract })} />);
      fireEvent.click(document.querySelector('.tract-delete-action')!);
      expect(p.handleDeleteTract).toHaveBeenCalledWith(P2, 'CST_L.tck');
    });
    it('the ROI box lists labels and wires add, select, hide and delete', () => {
      const labels = [{ id: 7, name: 'include_a', value: 3, tractPath: P }, { id: 8, name: 'other', value: 4, tractPath: 'x.tck' }];
      const p = tractProps({ expandedTractROI: P, labels });
      render(<TractActions {...p} />);
      expect(screen.getByText('include_a')).toBeTruthy();
      expect(screen.queryByText('other')).toBeNull();
      fireEvent.click(btn(en.subjectRecap.addROI));
      expect(p.addLabel).toHaveBeenCalledWith(P);
      fireEvent.click(screen.getByText('include_a').closest('[role="button"]')!);
      expect(p.selectRoiLabel).toHaveBeenCalledWith(3);
      fireEvent.click(btn(en.subjectRecap.hideROI));
      expect(p.toggleLabelVisibility).toHaveBeenCalledWith(3);
      fireEvent.click(btn(en.subjectRecap.deleteROI));
      expect(p.deleteLabel).toHaveBeenCalledWith(7);
    });
    it('linked ROIs appear closed and disabled when their parent tract is hidden', () => {
      const labels = [{ id: 7, name: 'include_a', value: 3, tractPath: P }];
      render(<TractActions {...tractProps({ mode: 'hidden', expandedTractROI: P, labels })} />);
      const toggleBtn = btn(en.subjectRecap.showROI) as HTMLButtonElement;
      expect(toggleBtn.disabled).toBe(true);
    });
  });
});
