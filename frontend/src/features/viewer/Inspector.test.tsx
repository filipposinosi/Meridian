import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { StructureActions } from './StructureActions';
import { NetworkActions } from './NetworkActions';
import { LayerActions } from './LayerActions';
import { ModeAct } from './InspectorParts';
import { SKIN_LAYER_PATH } from './colormaps';
import { getLayerTissue } from './renderPresets';
import { en } from '../../locales/en';
import { es } from '../../locales/es';
import { it as itLocale } from '../../locales/it';
import { pt } from '../../locales/pt';
import { zh } from '../../locales/zh';

afterEach(cleanup);
const insp = en.subjectRecap.inspector;
const captions = () => screen.getAllByRole('heading', { level: 3 }).map(h => h.textContent);

describe('inspector', () => {
  it('structures: Focus then Clear focus, and Hide then Show', () => {
    const f = { onFocus: vi.fn(), onClearFocus: vi.fn(), onToggleShown: vi.fn() };
    const { rerender } = render(<StructureActions focused={false} shown {...f} />);
    fireEvent.click(screen.getByRole('button', { name: insp.focus }));
    fireEvent.click(screen.getByRole('button', { name: insp.hide }));
    expect(f.onFocus).toHaveBeenCalled();
    expect(f.onToggleShown).toHaveBeenCalled();
    rerender(<StructureActions focused shown={false} {...f} />);
    fireEvent.click(screen.getByRole('button', { name: insp.clearFocus }));
    expect(f.onClearFocus).toHaveBeenCalled();
    expect(screen.getByRole('button', { name: insp.show })).toBeTruthy();
    expect(captions()).toEqual([insp.display]);
  });

  it('networks: Display then Manage, with Remove last', () => {
    const f = { cycle: vi.fn(), toggleStreamlines: vi.fn(), remove: vi.fn(), onColor: vi.fn() };
    const { container } = render(
      <NetworkActions netKey="a::7networks::Vis" color={[0, 1, 2, 255]} isVisible streamlinesOn={false} mode="solid" onCycleMode={f.cycle} {...f} />,
    );
    expect(captions()).toEqual([insp.display, insp.manage]);
    fireEvent.click(screen.getByRole('button', { name: insp.mode.solid }));
    expect(f.cycle).toHaveBeenCalled();
    const all = Array.from(container.querySelectorAll('button'));
    expect(all[all.length - 1].textContent).toBe(en.common.remove);
  });

  it('layers: Analyse is omitted when there is nothing to analyse; every action has text', () => {
    const base = {
      isVisible: true, isAddingFile: false, firstAnatVolume: 'T1.nii.gz', referencePath: 'T1.nii.gz',
      onSetReference: vi.fn(), isMesh: false, mode: 'solid' as const, onCycleMode: vi.fn(), removeFileFromRail: vi.fn(),
      renderInlineLayerOpacity: () => <input type="range" aria-label="op" />,
      renderLayerColormapPicker: () => <button className="insp-act"><span>{insp.color}</span></button>,
      renderLayerControls: () => null, revealFileInTree: vi.fn(),
    };
    render(<LayerActions {...base} path="processed/lesion_mask.nii.gz" />);
    expect(captions()).toEqual([insp.display, insp.manage]);
    for (const b of screen.getAllByRole('button')) expect((b.textContent ?? '').trim().length).toBeGreaterThan(0);
  });

  it('the mode action carries its state as text, not colour', () => {
    render(<ModeAct mode="ghost" onCycle={() => {}} />);
    expect(screen.getByRole('button', { name: insp.mode.ghost })).toBeTruthy();
  });

  it('network actions never use the danger style (remove is an unload)', () => {
    // Network remove is an unload, not a destructive action.
    render(<NetworkActions netKey="a::7networks::Vis" color={[0, 1, 2, 255]} isVisible streamlinesOn mode="solid" onCycleMode={() => {}} onColor={() => {}} toggleStreamlines={() => {}} remove={() => {}} />);
    expect(document.querySelector('.insp-act--danger')).toBeNull();
  });

  it('has the inspector strings in every locale', () => {
    const keys = Object.keys(insp).sort();
    for (const l of [es, itLocale, pt, zh]) {
      expect(Object.keys((l as typeof en).subjectRecap.inspector).sort()).toEqual(keys);
      expect(Object.keys((l as typeof en).subjectRecap.inspector.mode).sort()).toEqual(['ghost', 'hidden', 'solid']);
    }
  });

  describe('layer tissue section', () => {
    const makeVol = (id: string, name: string, img: Float32Array | Uint8Array) => ({
      id,
      name,
      img,
      nVox3D: img.length,
      hdr: {},
      dimsRAS: [2, 2, 1],
      img2RASstep: [1, 1, 1],
      img2RASstart: [0, 0, 0],
    });
    const baseLayerProps = {
      isVisible: true,
      isAddingFile: false,
      firstAnatVolume: 'anat/sub-01_T1w.nii.gz',
      referencePath: 'anat/sub-01_T1w.nii.gz',
      onSetReference: vi.fn(),
      isMesh: false,
      mode: 'solid' as const,
      onCycleMode: vi.fn(),
      removeFileFromRail: vi.fn(),
      renderInlineLayerOpacity: () => <input type="range" aria-label="op" />,
      renderLayerColormapPicker: () => <button className="insp-act"><span>{insp.color}</span></button>,
      renderLayerControls: () => null,
      revealFileInTree: vi.fn(),
    };

    it('renders preset chips, applies a preset, and expands/collapses the curve editor for tissue-capable layers', () => {
      const vol = makeVol('v-t1', 'sub-01_T1w.nii.gz', new Float32Array([0, 120, 240, 360]));
      const nv = { volumes: [vol], updateGLVolume: vi.fn(), drawScene: vi.fn() };
      render(
        <LayerActions
          {...baseLayerProps}
          path="anat/sub-01_T1w.nii.gz"
          tissue={{ nv, volume: vol, subject: 'sub-01', path: 'anat/sub-01_T1w.nii.gz', planningSafe: false }}
        />,
      );

      expect(screen.getByText(en.viewer.tissue.group)).toBeTruthy();
      const noneBtn = screen.getByRole('button', { name: en.viewer.tissue.none });
      const brainBtn = screen.getByRole('button', { name: en.viewer.tissue.preset.t1Brain });
      expect(noneBtn).toHaveAttribute('aria-pressed', 'true');
      expect(brainBtn).toHaveAttribute('aria-pressed', 'false');

      for (const b of screen.getAllByRole('button')) {
        expect((b.textContent ?? '').trim().length).toBeGreaterThan(0);
      }

      fireEvent.click(brainBtn);
      expect(getLayerTissue(nv, 'v-t1')?.preset).toBe('t1-brain');
      expect(brainBtn).toHaveAttribute('aria-pressed', 'true');

      const toggleBtn = screen.getByRole('button', { name: en.viewer.tissue.editCurve });
      fireEvent.click(toggleBtn);
      expect(document.querySelector('.layer-tissue__curve-wrap')).toBeTruthy();
      expect(screen.getByText(en.viewer.tissue.tfCurve)).toBeTruthy();

      fireEvent.click(screen.getByRole('button', { name: en.viewer.tissue.hideCurve }));
      expect(document.querySelector('.layer-tissue__curve-wrap')).toBeNull();
    });

    it('disables tissue controls and shows notice under planning-safe', () => {
      const vol = makeVol('v-t1', 'sub-01_T1w.nii.gz', new Float32Array([0, 120, 240, 360]));
      const nv = { volumes: [vol], updateGLVolume: vi.fn(), drawScene: vi.fn() };
      render(
        <LayerActions
          {...baseLayerProps}
          path="anat/sub-01_T1w.nii.gz"
          tissue={{ nv, volume: vol, subject: 'sub-01', path: 'anat/sub-01_T1w.nii.gz', planningSafe: true }}
        />,
      );

      expect(screen.getByText(en.viewer.tissue.planningSafeDisabled)).toBeTruthy();
      expect(screen.getByRole('button', { name: en.viewer.tissue.none })).toBeDisabled();
      expect(screen.getByRole('button', { name: en.viewer.tissue.preset.t1Brain })).toBeDisabled();
      expect(screen.getByRole('button', { name: en.viewer.tissue.editCurve })).toBeDisabled();
      expect(document.querySelector('.layer-tissue__curve-wrap')).toBeNull();
    });

    it('shows the 3D glass surface note for label/mask layers and hides tissue for skin or meshes', () => {
      const maskVol = makeVol('v-mask', 'lesion_mask.nii.gz', new Uint8Array([0, 1, 0, 1]));
      const nv = { volumes: [maskVol], updateGLVolume: vi.fn(), drawScene: vi.fn() };
      const { rerender } = render(
        <LayerActions
          {...baseLayerProps}
          path="processed/lesion_mask.nii.gz"
          tissue={{ nv, volume: maskVol, subject: 'sub-01', path: 'processed/lesion_mask.nii.gz', planningSafe: false }}
        />,
      );

      expect(screen.getByText(en.viewer.tissue.glassLayerNote)).toBeTruthy();
      expect(screen.queryByRole('button', { name: en.viewer.tissue.none })).toBeNull();

      const t1Vol = makeVol('v-t1', 'sub-01_T1w.nii.gz', new Float32Array([0, 120, 240, 360]));
      rerender(
        <LayerActions
          {...baseLayerProps}
          isMesh
          path="processed/surf.gii"
          tissue={{ nv: { volumes: [t1Vol] }, volume: t1Vol, subject: 'sub-01', path: 'processed/surf.gii', planningSafe: false }}
        />,
      );
      expect(screen.queryByText(en.viewer.tissue.group)).toBeNull();

      rerender(
        <LayerActions
          {...baseLayerProps}
          path={SKIN_LAYER_PATH}
          tissue={{ nv: { volumes: [t1Vol] }, volume: t1Vol, subject: 'sub-01', path: SKIN_LAYER_PATH, planningSafe: false }}
        />,
      );
      expect(screen.queryByText(en.viewer.tissue.group)).toBeNull();
    });
  });
});
