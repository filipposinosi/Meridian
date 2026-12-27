// Dev-only render harness (see render-tests/). Not part of the production build:
// vite build only bundles index.html.
import { syncMeshLighting } from '../features/viewer/meshLighting';
import { Niivue, NVImage, NVMesh } from '@niivue/niivue';
import { ResectionController } from '../components/resection/ResectionController';
import { createStencilContext, installViewerDepth, setGlassMeshes } from '../lib/viewerDepth';
import { PATCHED_SLICE_FRAG } from '../features/viewer/sliceShader';
import { GlassSurfaces, refreshGlass, type GlassLabelState, type PlannedGlass } from '../features/viewer/glassSurfaces';
import { planGlassLayer } from '../features/viewer/glassPlan';
import {
  applyRenderPreset, canLayerHaveTissue, DARK_BACK_COLOR, getAppliedRenderPreset, getLayerTissue, LIGHT_BACK_COLOR, RENDER_PRESET_IDS,
  setLayerModality, setLayerTissueCustomStops, setLayerTissuePreset,
} from '../features/viewer/renderPresets';
import { detectModality, type Modality } from '../features/viewer/modality';
import { getCineStatus, setCineGateMask, setCineParams } from '../lib/cineProgram';
import { registerTissuePreset } from '../features/viewer/tissue';

const q = new URLSearchParams(location.search);
const caseId = q.get('case') ?? 'case-a';
const preset = q.get('preset') ?? RENDER_PRESET_IDS[0];
const view = q.get('view') ?? 'render';
const theme = q.get('theme') === 'dark' ? 'dark' : 'light';
const base = `/render-tests/.fixtures/${caseId}`;

const SLICE_TYPES: Record<string, number> = { axial: 0, coronal: 1, sagittal: 2, render: 4 };
const nextFrame = () => new Promise<void>(r => requestAnimationFrame(() => r()));

const w = window as any;
w.__renderReady = false;

async function main() {
  // Same options as SubjectRecap's viewer; backColor follows the theme.
  const nv = new Niivue({
    logging: false,
    dragAndDropEnabled: false,
    isRadiologicalConvention: false,
    multiplanarLayout: 2,
    multiplanarEqualSize: true,
    show3D: true,
    meshXRay: 0.0,
    backColor: theme === 'dark' ? DARK_BACK_COLOR : LIGHT_BACK_COLOR,
    isSliceMM: true,
    loadingText: '',
    dragMode: 8,
    isAlphaClipDark: true,
    forceDevicePixelRatio: 1,
    crosshairWidth: 0,
    crosshairColor: [0, 0, 0, 0],
    show3Dcrosshair: false,
  } as any);
  const nva: any = nv;
  createStencilContext(document.getElementById('gl') as HTMLCanvasElement);
  await nv.attachToCanvas(document.getElementById('gl') as HTMLCanvasElement);
  installViewerDepth(nva);
  // Headless SwiftShader only: NiiVue's first overlay layer blends against a 2x2x2 texture it
  // allocates without initialising (setupBlendTexture, layer <= 1), so 2D output picks up ~1%
  // garbage darkening that varies between loads. Real GPUs zero-fill. Force zero-init so the
  // harness is byte-reproducible; this is test-only and does not touch the shipped viewer.
  // ?nozerofill=1 skips it, to check 2D neutrality on a real GPU (npm run test:render:gpu).
  if (q.get('nozerofill') !== '1') {
    const rgbaTex = nva.rgbaTex.bind(nva);
    nva.rgbaTex = (id: unknown, unit: number, dims: number[], isInit = false) => rgbaTex(id, unit, dims, true);
  }
  nva.setDrawOpacity?.(1.0);
  nva.setMeshThicknessOn2D?.(1);
  nva.setCustomSliceShader?.(PATCHED_SLICE_FRAG);

  const t = { start: performance.now(), volumes: 0, meshes: 0, preset: 0 };
  w.__loadTimings = t;
  // ct-* cases are a single synthetic CT (no tract, no overlays); the others are the MRI + labels + tract cases.
  // mri-* cases (local previews only, never generated or committed) are a single T1 too.
  const isCt = caseId.startsWith('ct-') || caseId.startsWith('mri-');
  const ctFile = caseId === 'ct-cta' ? 'cta.nii.gz' : caseId.startsWith('mri-') ? (q.get('file') === 'flair' ? 'flair.nii.gz' : 't1.nii.gz') : 'ct.nii.gz';
  await nv.loadVolumes(isCt ? [
    { url: `${base}/${ctFile}`, name: ctFile, colormap: 'gray' },
  ] : [
    { url: `${base}/t1c.nii.gz`, name: 't1c.nii.gz', colormap: 'gray' },
    { url: `${base}/flair.nii.gz`, name: 'flair.nii.gz', colormap: 'gray', opacity: 0 },
    { url: `${base}/labels.nii.gz`, name: 'labels.nii.gz', colormap: 'actc', opacity: 0.7, cal_min: 0.5, cal_max: 3 },
    ...(q.get('lesion') === '1' ? [{ url: `${base}/lesion.nii.gz`, name: 'lesion.nii.gz', colormap: 'red', opacity: 0.8 }] : []),
  ]);
  t.volumes = performance.now() - t.start;
  if (!isCt) {
    await nv.loadMeshes([{ url: `${base}/bundle.tck`, name: 'bundle.tck', rgba255: [255, 140, 0, 255] } as any]);
    // NiiVue randomises tract colours (fiberDither, Math.random); zero it so renders are byte-reproducible.
    for (const m of nv.meshes) { (m as any).fiberDither = 0; (m as any).updateMesh(nv.gl); }
  }

  t.meshes = performance.now() - t.start;
  nv.setSliceType((SLICE_TYPES[view] ?? 4) as any);
  nv.setRenderAzimuthElevation(120, 20);

  const apply = async (id: string) => {
    await applyRenderPreset(nv, id, {});
    nv.drawScene();
    await nextFrame();
    await nextFrame();
  };
  // Tract-visibility probe: redraw with the volume ray caster writing depth only
  // (no colour), so the frame holds exactly the tract/mesh fragments that pass the
  // depth test against the volume. Shading never reaches it; occlusion does.
  w.__tractPixels = (): string => {
    const gl = nva.gl as WebGL2RenderingContext;
    // The probe must see tracts only: glass is hidden, as it is excluded from depth.
    nva.__meridianHideGlass = true;
    const drawImage3D = nva.drawImage3D;
    nva.drawImage3D = function (this: unknown, ...args: unknown[]) {
      gl.colorMask(false, false, false, false);
      try { return drawImage3D.apply(this, args); } finally { gl.colorMask(true, true, true, true); }
    };
    const { width, height } = gl.canvas;
    const px = new Uint8Array(width * height * 4);
    try {
      nv.drawScene();
      gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, px);
    } finally {
      nva.drawImage3D = drawImage3D;
      nva.__meridianHideGlass = false;
      nv.drawScene();
    }
    let s = '';
    for (let i = 0; i < px.length; i += 0x8000) s += String.fromCharCode(...px.subarray(i, i + 0x8000));
    return btoa(s);
  };
  // Whole 3D frame as drawn, and the tract's visibility: the faded-background see-through gate renders with and without it.
  w.__canvasPixels = (): string => {
    const gl = nva.gl as WebGL2RenderingContext;
    nv.drawScene();
    const { width, height } = gl.canvas;
    const px = new Uint8Array(width * height * 4);
    gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, px);
    let s = '';
    for (let i = 0; i < px.length; i += 0x8000) s += String.fromCharCode(...px.subarray(i, i + 0x8000));
    return btoa(s);
  };
  w.__setTractVisible = (on: boolean) => {
    for (const m of nva.meshes as any[]) if (m.offsetPt0) m.visible = on;
    nv.drawScene();
  };
  // Carve a sphere through the app's own path (ResectionController.commitWandErase: model
  // write + targeted refreshLayers upload) on every loaded volume. withDrawing first toggles
  // the controller to mark-only and back, as the resection panel does; that leaves a NiiVue
  // drawing bitmap allocated, which the lit ray caster must cope with.
  let resection: ResectionController | null = null;
  w.__carveSphere = (fx: number, fy: number, fz: number, radiusVox: number, withDrawing = true): number => {
    resection ??= new ResectionController(nva, nva.canvas as HTMLCanvasElement);
    const [nx, ny, nz] = (nva.volumes[0].dimsRAS as number[]).slice(1, 4);
    const c = [fx * nx, fy * ny, fz * nz];
    const idx: number[] = [];
    for (let k = 0; k < nz; k++) for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
      if ((i - c[0]) ** 2 + (j - c[1]) ** 2 + (k - c[2]) ** 2 <= radiusVox ** 2) idx.push(i + nx * (j + ny * k));
    }
    if (withDrawing) {
      resection.ensureModelForVolume(nva.volumes[0]);
      resection.setMode('displayOnly');
      resection.setMode('derivedVolume');
    }
    const r = resection.commitWandErase(nva.volumes, idx);
    nv.drawScene();
    return r.voxels;
  };
  w.__resection = () => resection;
  // Glass surfaces for binary / label layers through the app's own controller; meshes are the
  // analytic fixtures (what /nifti-mesh would return), so the harness needs no nii2mesh.
  // labelState drives hidden labels and focus (the viewer's asegSelected / label focus).
  const surfaces = new GlassSurfaces(nva, NVMesh);
  const lookup = (name: string) => nva.colormap(name);
  let planned: PlannedGlass[] = [];
  let labelState: GlassLabelState = {};
  w.__setGlass = async (on: boolean) => {
    surfaces.clear();
    planned = [];
    if (on) {
      for (const vol of nva.volumes as any[]) {
        const item = planGlassLayer(vol.name, vol, lookup);
        if (!item) continue;
        planned.push({ key: item.key, sourcePath: vol.name, vol });
        const files = item.kind === 'labels'
          ? item.labels!.map(l => [`glass-L${l}.obj`, item.labelColors![l], l] as const)
          : [['glass-lesion.obj', item.color, undefined] as const];
        for (const [file, rgb, label] of files) {
          const buffer = await (await fetch(`${base}/${file}`)).arrayBuffer();
          await surfaces.add({ key: item.key, label, name: file, buffer, rgb: [...rgb] as [number, number, number], strength: item.strength });
        }
      }
    }
    refreshGlass(surfaces, planned, () => labelState);
    nv.drawScene();
    await nextFrame();
    await nextFrame();
  };
  /** Stop drawing the glass meshes but keep the per-layer raycast flags: isolates what the recolour still draws. */
  w.__hideGlassMeshes = () => { setGlassMeshes(nva, []); nv.drawScene(); };
  /** Hidden labels (visible = ids to keep) and focus for the volume named `name`, then re-apply. */
  w.__setGlassLabels = async (visible: number[] | null, focus: number | null = null) => {
    labelState = { visible: visible ? new Set(visible) : undefined, focus };
    refreshGlass(surfaces, planned, () => labelState);
    await nextFrame();
    await nextFrame();
  };
  /** Layer opacity of the named volume (what the inspector slider / ghost mode do), then re-apply. */
  w.__setLayerOpacity = async (name: string, value: number) => {
    const i = (nva.volumes as any[]).findIndex(v => v.name === name);
    nva.setOpacity(i, value);
    refreshGlass(surfaces, planned, () => labelState);
    await nextFrame();
    await nextFrame();
  };
  // Studio mesh lighting on an opaque head mesh (the analytic fixture), through the app's own sync.
  let litMesh: any = null;
  w.__setLighting = async (on: boolean) => {
    if (!litMesh) {
      const buffer = await (await fetch(`${base}/glass-head.obj`)).arrayBuffer();
      litMesh = await NVMesh.loadFromUrl({ url: 'glass-head.obj', buffer, name: 'glass-head.obj', rgba255: new Uint8Array([214, 170, 150, 255]), gl: nva.gl });
      nva.addMesh(litMesh);
      litMesh = nva.meshes.find((m: any) => m.id === litMesh.id) ?? litMesh;
    }
    syncMeshLighting(nva, [litMesh], on);
    nv.drawScene();
    await nextFrame();
    await nextFrame();
  };
  w.__nv = nv;
  w.__applyPreset = apply;
  w.__cineHost = () => nva.__meridianCine;
  w.__renderStatus = () => ({ applied: getAppliedRenderPreset(nva) });
  w.__setCineParams = (p: Record<string, number>) => { setCineParams(nva, p); };
  w.__harness = { caseId, preset, view, theme };

  // Tissue presets (cinematic look): ?tissue=<id> on the background layer, ?modality=<m> overrides detection.
  // Brain-mask gate: register a (gated) preset at runtime; load a fixture mask (file in the case folder) or clear it.
  w.__registerTissue = (raw: unknown) => registerTissuePreset(raw, { replace: true }).id;
  w.__setGateMask = async (file: string | null) => {
    const img = file ? await NVImage.loadFromUrl({ url: `${base}/${file}`, name: file }) : null;
    setCineGateMask(nva, img);
    await nextFrame();
    await nextFrame();
  };
  // True once the cine host has resampled a brain mask into its AO texture (shots poll this before screenshotting).
  w.__gateBound = () => Boolean(nva.__meridianCine?.gateBound);
  w.__setTissue = (i: number, id: string | null) => { const ok = setLayerTissuePreset(nva, i, id); nv.drawScene(); return ok; };
  // Multimodal: per-layer custom stops (resolved to the preset's own units), capability and the cine status (state, reason, layers).
  w.__setTissueStops = (i: number, stops: any) => { const ok = setLayerTissueCustomStops(nva, i, stops); nv.drawScene(); return ok; };
  w.__canTissue = (i: number) => canLayerHaveTissue(nva, i);
  w.__cineState = () => getCineStatus(nva);
  w.__setModality = (i: number, m: Modality | null) => setLayerModality(nva, i, m);
  w.__layerTissue = (i: number) => getLayerTissue(nva, i);
  w.__detect = (i: number) => detectModality(nva.volumes[i]);
  if (q.get('modality')) setLayerModality(nva, 0, q.get('modality') as Modality);
  if (q.get('tissue')) setLayerTissuePreset(nva, 0, q.get('tissue'));
  await apply(preset);
  t.preset = performance.now() - t.start;
  if (q.get('glass') === '1') await w.__setGlass(true);
  w.__renderReady = true;
}

main().catch(e => { w.__renderError = String(e?.stack ?? e); console.error(e); });
