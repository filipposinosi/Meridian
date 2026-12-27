import { vi } from 'vitest';

/**
 * Shared Niivue mock for jsdom tests (no WebGL).
 *
 * Usage (vi.mock is hoisted, so import the helper dynamically inside the factory):
 *
 *   vi.mock('@niivue/niivue', async () =>
 *     (await import('../test/mocks/niivue')).niivueModuleMock());
 *   ...
 *   const nv = lastNiivueInstance();
 *
 * Covers every member SubjectRecap.tsx / BrainCanvas.tsx / resection / tractEditor
 * touch on a Niivue instance, plus NVImage / NVMesh statics and enum constants.
 */

type Fn = ReturnType<typeof vi.fn>;

const instances: NiivueMock[] = [];

export class NiivueMock {
  opts: Record<string, unknown>;
  volumes: any[] = [];
  meshes: any[] = [];
  colormaps: string[] = [];
  canvas: any = null;
  gl: any = {};
  scene: Record<string, unknown> = { crosshairPos: [0.5, 0.5, 0.5], pan2Dxyzmm: [0, 0, 0, 1] };
  uiData: Record<string, unknown> = {};
  drawBitmap: Uint8Array | null = null;
  drawOpacity = 0.8;
  screenSlices: any[] = [];
  back: any = null;
  onLocationChange: ((...a: unknown[]) => void) | null = null;
  onImageLoaded: ((...a: unknown[]) => void) | null = null;

  attachToCanvas: Fn;
  loadVolumes: Fn;
  loadMeshes: Fn;
  addVolume: Fn;
  addMesh: Fn;
  removeVolume: Fn;
  removeMesh: Fn;
  setOpacity: Fn;
  setColormap: Fn;
  setColormapLabel: Fn;
  addColormap: Fn;
  refreshColormaps: Fn;
  refreshLayers: Fn;
  refreshDrawing: Fn;
  updateGLVolume: Fn;
  drawScene: Fn;
  setMeshProperty: Fn;
  setScale: Fn;
  setPenValue: Fn;
  setDrawingEnabled: Fn;
  setDrawOpacity: Fn;
  setMouseEventConfig: Fn;
  setCustomSliceShader: Fn;
  setCrosshairWidth: Fn;
  setCrosshairColor: Fn;
  setMeshThicknessOn2D: Fn;
  setSliceType: Fn;
  createEmptyDrawing: Fn;
  loadDrawing: Fn;
  calculateMvpMatrix: Fn;
  inRenderTile: Fn;
  rgbaTex: Fn;
  closeDrawing: Fn;
  resizeListener: Fn;
  destroy: Fn;

  constructor(opts: Record<string, unknown> = {}) {
    this.opts = { ...opts };
    this.attachToCanvas = vi.fn(async (canvas: unknown) => {
      this.canvas = canvas;
      return this;
    });
    this.loadVolumes = vi.fn(async (list: any[] = []) => {
      this.volumes = list.map((v) => ({ ...v }));
      return this;
    });
    this.loadMeshes = vi.fn(async (list: any[] = []) => {
      this.meshes = list.map((m) => ({ ...m }));
      return this;
    });
    this.addVolume = vi.fn((v: any) => {
      this.volumes.push(v);
    });
    this.addMesh = vi.fn((m: any) => {
      this.meshes.push(m);
    });
    this.removeVolume = vi.fn((v: any) => {
      this.volumes = this.volumes.filter((x) => x !== v);
    });
    this.removeMesh = vi.fn((m: any) => {
      this.meshes = this.meshes.filter((x) => x !== m);
    });
    this.setOpacity = vi.fn();
    this.setColormap = vi.fn();
    this.setColormapLabel = vi.fn();
    this.addColormap = vi.fn((name: string) => {
      this.colormaps.push(name);
    });
    this.refreshColormaps = vi.fn();
    this.refreshLayers = vi.fn();
    this.refreshDrawing = vi.fn();
    this.updateGLVolume = vi.fn();
    this.drawScene = vi.fn();
    this.setMeshProperty = vi.fn();
    this.setScale = vi.fn();
    this.setPenValue = vi.fn();
    this.setDrawingEnabled = vi.fn();
    this.setDrawOpacity = vi.fn();
    this.setMouseEventConfig = vi.fn();
    this.setCustomSliceShader = vi.fn();
    this.setCrosshairWidth = vi.fn();
    this.setCrosshairColor = vi.fn();
    this.setMeshThicknessOn2D = vi.fn();
    this.setSliceType = vi.fn();
    this.createEmptyDrawing = vi.fn();
    this.loadDrawing = vi.fn();
    this.calculateMvpMatrix = vi.fn(() => [new Float32Array(16), new Float32Array(16), new Float32Array(16)]);
    this.inRenderTile = vi.fn(() => -1);
    this.rgbaTex = vi.fn();
    this.closeDrawing = vi.fn();
    this.resizeListener = vi.fn();
    this.destroy = vi.fn();
    instances.push(this);
  }
}

export class NVImageMock {
  static loadFromUrl: Fn = vi.fn(async (opts: Record<string, unknown> = {}) => new NVImageMock(opts));
  static loadFromFile: Fn = vi.fn(async (opts: Record<string, unknown> = {}) => new NVImageMock(opts));
  name: string;
  url?: string;
  opacity: number;
  colormap: string;
  img: Float32Array = new Float32Array(0);
  dims: number[] = [3, 1, 1, 1];
  hdr: Record<string, unknown> = {};
  setColormap = vi.fn((c: string) => {
    this.colormap = c;
  });
  setColormapLabel = vi.fn();
  constructor(opts: Record<string, any> = {}) {
    this.name = opts.name ?? opts.url ?? '';
    this.url = opts.url;
    this.opacity = opts.opacity ?? 1;
    this.colormap = opts.colormap ?? 'gray';
  }
}

export class NVMeshMock {
  static loadFromUrl: Fn = vi.fn(async (opts: Record<string, unknown> = {}) => new NVMeshMock(opts));
  name: string;
  url?: string;
  rgba255: unknown;
  updateFibers = vi.fn();
  updateMesh = vi.fn();
  setProperty = vi.fn();
  constructor(opts: Record<string, any> = {}) {
    this.name = opts.name ?? opts.url ?? '';
    this.url = opts.url;
    this.rgba255 = opts.rgba255;
  }
}

export const SLICE_TYPE = { AXIAL: 0, CORONAL: 1, SAGITTAL: 2, MULTIPLANAR: 3, RENDER: 4 } as const;
export const DRAG_MODE = { none: 0, contrast: 1, measurement: 2, pan: 3, slicer3D: 4, callbackOnly: 5, roiSelection: 6, angle: 7 } as const;

/** Most recently constructed Niivue mock instance, or undefined if none yet. */
export function lastNiivueInstance(): NiivueMock | undefined {
  return instances[instances.length - 1];
}

/** Forget constructed instances and reset static loader mocks. Call in beforeEach. */
export function resetNiivueMock(): void {
  instances.length = 0;
  NVImageMock.loadFromUrl.mockClear();
  NVImageMock.loadFromFile.mockClear();
  NVMeshMock.loadFromUrl.mockClear();
}

/** Module shape for `vi.mock('@niivue/niivue', ...)`. */
export function niivueModuleMock() {
  return {
    Niivue: NiivueMock,
    NVImage: NVImageMock,
    NVMesh: NVMeshMock,
    SLICE_TYPE,
    DRAG_MODE,
  };
}
