import React, { useEffect, useLayoutEffect, useRef, useState, useCallback, useMemo } from 'react';
import { createPortal } from 'react-dom';
import { motion, AnimatePresence } from 'motion/react';
import { Icon } from '@iconify/react/offline';
import axios from 'axios';
import { useTranslation } from '../locales/useTranslation';
import { useSettings } from '../contexts/SettingsContext';
import { springPresets } from '../config/motion-variants';
import { useRuns } from './RunContext';
import { useNotifications } from './Notifications';
import TractometryBox from './TractometryBox';
import SurgicalComparison from './SurgicalComparison';
import LesionRiskPanel from './LesionRiskPanel';
import { useTractEditor } from './tractEditor/useTractEditor';
import TractEditorOverlay, { TractEditorTools } from './tractEditor/TractEditorOverlay';
import { buildNiivue3DProjection, buildSliceProjection, getAllPanes, getVolumeExtents, readSceneInfo } from './tractEditor/projection';
import { Button, Input, LoadingState, EmptyState, Modal, Select, Combobox, Popover } from './ui';
import type { ComboOption } from './ui';
import { useResection, ResectionPanel, WandErasePanel } from './resection';
import {
  collectBitmapIndices,
  growWandRegion,
  isIn3DPane,
  pickWandSeedFrom3D,
} from './resection';
import { Tooltip } from './animations/Tooltip';
import { getLabelInfo, formatFsLabelName } from './freesurferLut';
import { API_BASE as API, apiUrl, getApiErrorMessage } from '../lib/apiBase';
import { formatNumber } from '../lib/format';
import { isBinaryMaskLayer, createStencilContext, installViewerDepth, nextZoomScale } from '../lib/viewerDepth';
import { FloatingCard } from '../features/viewer/FloatingCard';
import { PATCHED_SLICE_FRAG } from '../features/viewer/sliceShader';
import { heroLayoutFor } from '../features/viewer/heroLayout';
import { RoiHistory } from '../features/viewer/roiHistory';
import { applyRenderPreset, canLayerHaveTissue, DARK_BACK_COLOR, getAppliedRenderPreset, getRenderPreset, LIGHT_BACK_COLOR } from '../features/viewer/renderPresets';
import { CINE_SLIDERS, OBSIDIAN_BACK_COLOR, RENDER_LOOK, useCineBackdrop, useCineProgressive, useClipPrefs, useRenderPrefs, viewerPixelRatio, type CineOverrides, type CineSlider } from '../features/viewer/renderPrefs';
import { restoreTissue } from '../features/viewer/tissuePersist';
import { subscribeTissueLook } from '../features/viewer/tissue';
import { useGateMask } from '../features/viewer/useGateMask';
import { ContrastPanel } from '../features/viewer/ContrastPanel';
import { getCineParams, getCineStatus, markCineVolumeDirty, setCineParams, setCineProgressive, subscribeCineStatus, type CineStatus } from '../lib/cineProgram';
import { RenderPresetPicker } from '../features/viewer/RenderPresetPicker';
import { SlicePlanesOverlay } from '../features/viewer/SlicePlanesOverlay';
import { volumeRange } from '../features/viewer/contrastWindows';
import { volumeStats } from '../features/viewer/modality';
import { ViewDock } from '../features/viewer/ViewDock';
import { CrosshairToggle } from '../features/viewer/CrosshairToggle';
import { ClipPlaneToggle } from '../features/viewer/ClipPlaneToggle';
import type { ViewAngles } from '../features/viewer/cameraViews';
import { useGlossySurfaces, type GlossyVolumeSource } from '../features/viewer/useGlossySurfaces';
import { syncMeshLighting } from '../features/viewer/meshLighting';
import {
  SKIN_LAYER_PATH, MERIDIAN_MASK_COLORMAPS, PALETTE_CHOICES, TRACT_PALETTE, paletteSlug,
  SOLID_COLOR_COLORMAPS, FALLBACK_COLORMAPS, ALLOWED_COLORMAPS, isDecLayerPath,
  inferDefaultVolumeColormap, formatColormapLabel, getColormapPreviewColor,
} from '../features/viewer/colormaps';
import type { NiiVueColorMap } from '../features/viewer/colormaps';
import {
  cleanLayerDisplayName, groupTractEntries, isBaselineDirectional, getBaselineTractColor, isVirtualTractPath,
  sanitizeInputSpaces, sanitizeEntityName,
} from '../features/viewer/tractNames';
import type { TreeNode } from '../features/viewer/fileTree';
import { findPreferredAcpcFile, flattenNiftiFiles, pathDir } from '../features/viewer/fileTree';
import {
  rgbaToCss, buildFileSearchOptions, buildTractSearchOptions, buildNetworkSearchOptions,
  encodeNetworkOption, parseNetworkOption,
} from '../features/viewer/searchOptions';
import { visibilityAction } from '../features/viewer/layerVisibility';
import { isLiveRegistrationEligible } from '../features/viewer/liveRegistration';
import type { LiveRegistrationPlan } from '../features/viewer/liveRegistrationController';
import { useLiveRegistration } from '../features/viewer/useLiveRegistration';
import { classifyVolume } from '../features/viewer/glassPlan';
import { applyCompactParcellationLut } from '../features/viewer/parcellationLut';
import { useSkullStrip } from '../features/viewer/useSkullStrip';
import { ConnectedRegistrationPanel } from '../features/viewer/RegistrationPanel';
import { effectiveReference, referenceOptionsFor } from '../features/viewer/referenceStar';
import { gridOf, isFollowableMask, loadMaskFollowingParent } from '../features/viewer/maskFollow';
import { addLayerFromList } from '../features/viewer/layerAdd';
import { LayerActions } from '../features/viewer/LayerActions';
import { ExportPopover } from '../features/viewer/ExportPopover';
import { ImportPopover, type ImportedItem } from '../features/viewer/ImportPopover';
import { TractActions } from '../features/viewer/TractActions';
import type { LabelDef } from '../features/viewer/TractActions';
import { NetworkActions } from '../features/viewer/NetworkActions';
import { StructureActions } from '../features/viewer/StructureActions';
import { Act, InspectorGroup, Wide } from '../features/viewer/InspectorParts';
import { IndexPanel, useStableRows, type IndexCategory, type IndexCategoryData, type IndexRow } from '../features/viewer/IndexPanel';
import { groupLabelIds, STRUCTURE_ORDER, type StructureGroup } from '../features/viewer/structureGroups';
import { CanvasTooltip, type CanvasTooltipHandle } from '../features/viewer/CanvasTooltip';
import { FocusChip } from '../features/viewer/FocusChip';
import { effectiveOpacity, modeOf, nextMode, pruneGhost } from '../features/viewer/layerDisplayMode';
import { applyTractFocus, bindCanvasFocusClicks, bindEscapeClear, focusRgb, type LabelFocus, type SavedLooks } from '../features/viewer/focusSelection';
import { installTrackballAzimuth } from '../features/viewer/cameraDrag';
import './Visualization.css';

const PENDING_PLAN = '__pending__';
// Direction-encoded colour axes (x red, y green, z blue).
const DEC_GRADIENT = 'linear-gradient(90deg, #ff0000 0%, #00ff00 50%, #0000ff 100%)';

type DrawTool = 'none' | 'brush' | 'fill' | 'erase' | 'wand' | 'box' | 'sphere';
type RoiPrimitive = {
  id: number;
  kind: 'box' | 'sphere';
  label: number;
  center: [number, number, number];
  radiiMM: [number, number, number];
  radiusMM: number;
};
type RoiPrimitiveHandle =
  | { kind: 'move' }
  | { kind: 'box-face'; axis: 0 | 1 | 2; sign: -1 | 1 }
  | { kind: 'sphere-radius'; axis: 0 | 1 | 2; sign: -1 | 1 };
type RoiPrimitiveDrag = {
  handle: RoiPrimitiveHandle;
  paneType: 0 | 1 | 2 | 4 | null;
  startX: number;
  startY: number;
  startVoxel: [number, number, number] | null;
  startPrimitive: RoiPrimitive;
};
interface Props { 
  subject: string; 
  onProceed: () => void;
  onOpenStats?: () => void;
  onBack: () => void;
}

/**
 * Watch for display pixel-ratio changes (e.g. the window moving to a monitor
 * with a different scale factor) and nudge NiiVue to re-resolve its backing
 * store via resizeListener. ResizeObserver cannot catch these because the
 * canvas CSS size doesn't change. Re-arms itself for the new ratio on fire.
 * Returns a cleanup function.
 */
function installDprWatcher(getNv: () => any, getHiDpi: () => boolean): () => void {
  let mq: MediaQueryList | null = null;
  const onChange = () => {
    try {
      const nv = getNv();
      if (nv?.opts) nv.opts.forceDevicePixelRatio = viewerPixelRatio(getHiDpi());
      nv?.resizeListener?.();
    } catch { /* non-fatal */ }
    arm();
  };
  const arm = () => {
    try { mq?.removeEventListener?.('change', onChange); } catch { /* non-fatal */ }
    try {
      mq = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
      mq.addEventListener?.('change', onChange);
    } catch { mq = null; }
  };
  arm();
  return () => { try { mq?.removeEventListener?.('change', onChange); } catch { /* non-fatal */ } };
}

// Skin layer: outer-skin mesh generated on demand from the original (not
// skull-stripped) preprocessed T1w — backend SimpleITK segmentation + nii2mesh.
// It registers as a regular mesh layer under this virtual path so opacity,
// visibility and removal work through the standard layer controls.
const SKIN_MESH_NAME = 'outer_skin.ply';
const SKIN_COLOR: [number, number, number, number] = [65, 66, 72, 255]; // light gray
const SKIN_OPACITY = 0.4;
const SKIN_CSS_COLOR = 'rgb(65, 66, 72)';

// Keep the native raycaster's voxel depth and share it with every mesh/fiber.
// This replaces asynchronous isosurface proxies and global WebGL patches.
const ensureViewerDepthPatches = (nv?: any) => {
  if (nv) installViewerDepth(nv, SKIN_MESH_NAME);
};

// DEC (directionally-encoded color) volumes are 3-frame float images (fod2dec
// output). NiiVue only auto-converts them to RGBA when intent_code is
// 1007/2003. For files without that header (existing data), detect by
// filename and convert manually via the same float32V1asRGBA path NiiVue uses
// internally for V1 tensors.
const isRgbVolume = (v: any): boolean => v?.colormap === 'rgb' || v?.hdr?.datatypeCode === 2304 || v?.hdr?.datatypeCode === 128;
const isBackgroundCapable = (v: any): boolean => !v?.colormapLabel && !isRgbVolume(v);
const maybeConvertDecToRgb = (image: any, path: string): boolean => {
  if (!isDecLayerPath(path)) return false;
  // Already RGB/RGBA – just ensure the colormap reflects it
  const dt = image.hdr?.datatypeCode;
  if (dt === 128 || dt === 2304) {
    image.colormap = 'rgb';
    return true;
  }
  // 3-frame float vector field (mrview DEC) – use NiiVue's V1→RGBA converter.
  // This handles both 0-1 and 0-255 scaled data via internal max-scaling.
  const isThreeFrameFloat =
    image.nFrame4D === 3 &&
    image.img &&
    (image.img.constructor === Float32Array || image.img.constructor === Float64Array);
  if (isThreeFrameFloat && typeof image.loadImgV1 === 'function') {
    try {
      const ok = image.loadImgV1();
      if (ok) {
        image.colormap = 'rgb';
        // DEC is already contrast-modulated (fod2dec -contrast), so keep
        // full opacity and no extra calibration.
        image.opacity = 1;
        return true;
      }
    } catch { /* best-effort, safe to ignore */ }
  }
  // Fallback: if loadImgV1 failed but we know it's a DEC, force rgb anyway
  // so at least the first volume isn't shown as grayscale with a gray LUT.
  if (isThreeFrameFloat) {
    image.colormap = 'rgb';
    return true;
  }
  return false;
};

type ToolboxId = 'roi' | 'tract' | 'resection' | 'wandErase' | 'peel' | 'contrast' | 'render';

/**
 * A toolbox panel anchored below a toolbar icon, centered on it. Portal-rendered
 * to document.body so no overflow/transform ancestor can clip or offset it.
 * Centering is measured (anchor center minus half the panel's own width) rather
 * than transform-based, so the popover's entrance animation stays intact.
 */
const ToolboxPopover: React.FC<{
  open: boolean;
  anchorEl: HTMLElement | null;
  onClose: () => void;
  children: React.ReactNode;
}> = ({ open, anchorEl, onClose, children }) => {
  const { t } = useTranslation();
  const ref = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const [dragPos, setDragPos] = useState<{ top: number; left: number } | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const dragStartRef = useRef<{ x: number; y: number; top: number; left: number } | null>(null);
  const isDraggingRef = useRef(false);
  useEffect(() => { isDraggingRef.current = isDragging; }, [isDragging]);

  useEffect(() => {
    if (!open) {
      setDragPos(null);
      setIsDragging(false);
      dragStartRef.current = null;
    }
  }, [open]);

  useLayoutEffect(() => {
    if (!open || !anchorEl) { setPos(null); return; }
    if (dragPos) return;
    const update = () => {
      const r = anchorEl.getBoundingClientRect();
      setPos({ top: r.top - 8, left: r.left + r.width / 2 });
    };
    update();
    window.addEventListener('scroll', update, true);
    window.addEventListener('resize', update);
    return () => {
      window.removeEventListener('scroll', update, true);
      window.removeEventListener('resize', update);
    };
  }, [open, anchorEl, dragPos]);

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (isDraggingRef.current) return;
      const t = e.target as Element | null;
      // Keep the toolbox open while interacting with the viewer canvas
      // (drawing ROIs / carving). Those clicks are not “outside”.
      if (t && (t.closest('.niivue-container') || t.closest('canvas'))) return;
      if (ref.current && !ref.current.contains(t as Node) && anchorEl && !anchorEl.contains(t as Node)) onClose();
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('mousedown', onDoc);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDoc);
      document.removeEventListener('keydown', onKey);
    };
  }, [open, anchorEl, onClose]);

  const onDragStart = useCallback((e: React.MouseEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const rect = ref.current?.getBoundingClientRect();
    if (!rect) return;
    dragStartRef.current = { x: e.clientX, y: e.clientY, top: rect.top, left: rect.left };
    setIsDragging(true);
  }, []);

  useEffect(() => {
    if (!isDragging) return;
    const onMove = (e: MouseEvent) => {
      const start = dragStartRef.current;
      const el = ref.current;
      if (!start || !el) return;
      const dx = e.clientX - start.x;
      const dy = e.clientY - start.y;
      let newTop = start.top + dy;
      let newLeft = start.left + dx;
      const rect = el.getBoundingClientRect();
      const pad = 8;
      const maxLeft = window.innerWidth - rect.width - pad;
      const maxTop = window.innerHeight - rect.height - pad;
      newLeft = Math.max(pad, Math.min(maxLeft, newLeft));
      newTop = Math.max(pad, Math.min(maxTop, newTop));
      setDragPos({ top: newTop, left: newLeft });
    };
    const onUp = () => {
      setIsDragging(false);
      dragStartRef.current = null;
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    document.body.style.userSelect = 'none';
    document.body.style.cursor = 'grabbing';
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      document.body.style.userSelect = '';
      document.body.style.cursor = '';
    };
  }, [isDragging]);

  const onHandleDoubleClick = useCallback(() => {
    setDragPos(null);
  }, []);

  if (!open || (!pos && !dragPos)) return null;
  const activePos = dragPos ?? pos;
  if (!activePos) return null;
  const isFloating = !!dragPos;
  const anchorTop = anchorEl ? anchorEl.getBoundingClientRect().top : window.innerHeight;
  const availH = Math.max(280, Math.min(window.innerHeight - 24, anchorTop - 20));

  return createPortal(
    <div
      ref={ref}
      className={`lat-popover glass-toolbox${isDragging ? ' is-dragging' : ''}${isFloating ? ' is-floating' : ''}`}
      style={{
        position: 'fixed',
        top: activePos.top,
        left: activePos.left,
        bottom: 'auto',
        right: 'auto',
        transform: isFloating ? 'none' : 'translate(-50%, -100%)',
        cursor: isDragging ? 'grabbing' : undefined,
        ['--toolbox-max-h' as any]: isFloating ? `${window.innerHeight - 32}px` : `${availH}px`,
      }}
    >
      <div
        className="toolbox-drag-handle"
        onMouseDown={onDragStart}
        onDoubleClick={onHandleDoubleClick}
        title={isFloating ? t('subjectRecap.dragToMoveSnap') : t('subjectRecap.dragToMove')}
        aria-label={t('subjectRecap.dragPopover')}
        role="button"
        tabIndex={-1}
      >
        <span className="toolbox-drag-grip" aria-hidden>
          <span />
          <span />
          <span />
        </span>
        <span className="toolbox-drag-label">{t('subjectRecap.dragHandle')}</span>
      </div>
      {children}
    </div>,
    (document.fullscreenElement as HTMLElement | null) ?? document.body, // fullscreen hides everything outside its element
  );
};

const SubjectRecap: React.FC<Props> = ({ subject, onProceed, onOpenStats, onBack }) => {
  const { t } = useTranslation();
  const { settings, updateSetting } = useSettings();
  const { runs, addRun, addSyntheticRun, updateSyntheticRun } = useRuns();
  const { addNotification } = useNotifications();

  // File tree state
  const [activeFile, setActiveFile] = useState('');
  const activeFileRef = useRef<string>('');
  useEffect(() => { activeFileRef.current = activeFile; }, [activeFile]);
  const [volumeOverlayMap, setVolumeOverlayMap] = useState<Record<string, string>>({});
  const [volumeSources, setVolumeSources] = useState<{ url: string; name: string; path: string }[]>([]);
  const [listedFiles, setListedFiles] = useState<{ label: string; path: string }[]>([]);
  // Stable insertion-order for the Layers rail so hiding a layer doesn't bump it
  const layerOrderRef = useRef<Map<string, number>>(new Map());
  const nextLayerOrderRef = useRef<number>(0);
  const ensureLayerOrder = useCallback((path: string) => {
    if (!layerOrderRef.current.has(path)) {
      layerOrderRef.current.set(path, nextLayerOrderRef.current++);
    }
  }, []);
  const [availableColormaps, setAvailableColormaps] = useState<string[]>(FALLBACK_COLORMAPS);
  const [volumeColormap, setVolumeColormap] = useState<Record<string, string>>({});
  const [openColormapDropdown, setOpenColormapDropdown] = useState<string | null>(null);
  const [colormapAnchor, setColormapAnchor] = useState<HTMLElement | null>(null);

  // ROI builder state
  const [drawTool, setDrawTool] = useState<DrawTool>('none');
  const [labels, setLabels] = useState<LabelDef[]>([]);
  const labelsRef = useRef<LabelDef[]>(labels);
  labelsRef.current = labels;
  const [selectedLabel, setSelectedLabel] = useState<number>(1);
  const selectedLabelRef = useRef<number>(selectedLabel);
  selectedLabelRef.current = selectedLabel;
  const [hiddenLabels, setHiddenLabels] = useState<Set<number>>(new Set());
  const hiddenLabelsRef = useRef<Set<number>>(hiddenLabels);
  useEffect(() => { hiddenLabelsRef.current = hiddenLabels; }, [hiddenLabels]);
  const [wandIntensity, setWandIntensity] = useState<number>(0.17);
  const [wandDistance, setWandDistance] = useState<number>(200);
  const [expandedTractROI, setExpandedTractROI] = useState<string | null>(null);
  const tractEditModeRef = useRef<boolean>(false);
  const fullDrawBitmapRef = useRef<Uint8Array | null>(null);
  const autosaveTimerRef = useRef<number | null>(null);
  const pendingAutosaveLabelRef = useRef<number | null>(null);
  const [roiPrimitive, setRoiPrimitive] = useState<RoiPrimitive | null>(null);
  const roiPrimitiveBaseBitmapRef = useRef<Uint8Array | null>(null);
  const roiHistoryRef = useRef(new RoiHistory());
  const roiHistoryCur = () => fullDrawBitmapRef.current ?? (nvRef.current?.drawBitmap as Uint8Array | undefined) ?? null;
  const roiHistoryPrime = () => { const c = roiHistoryCur(); if (c) roiHistoryRef.current.prime(c); };
  const roiHistoryPush = () => { const c = roiHistoryCur(); if (c) roiHistoryRef.current.push(c); };
  const roiPrimitiveDragRef = useRef<RoiPrimitiveDrag | null>(null);
  const [roiOverlayTick, setRoiOverlayTick] = useState(0);

  // Wand-erase: reuse the wand grow to *delete* voxels via resection masks.
  // ROI wand behaviour is untouched — when armed, wand commits become a
  // preview (shown in the drawing layer) that Confirm applies as a carve.
  type EraseScope = 'selected' | 'all';
  const [wandEraseArmed, setWandEraseArmed] = useState(false);
  const [eraseScope, setEraseScope] = useState<EraseScope>(() => (
    typeof localStorage !== 'undefined' && localStorage.getItem('wand-erase-scope') === 'all' ? 'all' : 'selected'
  ));
  const wandEraseArmedRef = useRef(false);
  const eraseScopeRef = useRef<EraseScope>('selected');
  // ROI drawing stashed while erase mode owns drawBitmap.
  const eraseDrawBackupRef = useRef<Uint8Array | null>(null);
  // Active 3D-hover preview (seed voxel + layer). Display lives in drawBitmap.
  const eraseHoverRef = useRef<{ seedIdx: number; seedPath: string } | null>(null);
  useEffect(() => { wandEraseArmedRef.current = wandEraseArmed; }, [wandEraseArmed]);
  useEffect(() => {
    eraseScopeRef.current = eraseScope;
    try { localStorage.setItem('wand-erase-scope', eraseScope); } catch { /* best-effort, safe to ignore */ }
  }, [eraseScope]);

  const [tree, setTree] = useState<TreeNode | null>(null);
  const treeRef = useRef<TreeNode | null>(null);
  const [firstAnatVolume, setFirstAnatVolume] = useState<string | null>(null);
  const [asegVolume, setAsegVolume] = useState<string | null>(null);
  const [lesionVolume, setLesionVolume] = useState<string | null>(null);
  // Auto-select the main volume on first load so the per-layer contrast has a target immediately
  const hasAutoSelectedRef = useRef(false);
  useEffect(() => {
    if (firstAnatVolume && !activeFile && !hasAutoSelectedRef.current) {
      setActiveFile(firstAnatVolume);
      hasAutoSelectedRef.current = true;
    }
    if (!firstAnatVolume) hasAutoSelectedRef.current = false;
  }, [firstAnatVolume, activeFile]);
  const [lesionMasks, setLesionMasks] = useState<{ name: string; path: string }[]>([]);
  const [loading, setLoading] = useState(true);
  // False from viewer creation until the main volume is on screen (the canvas is blank meanwhile).
  const [mainVolumeShown, setMainVolumeShown] = useState(false);
  const [registeringFile, setRegisteringFile] = useState<Record<string, boolean>>({});
  const [warpingFile, setWarpingFile] = useState<Set<string>>(new Set());
  const sessionIdRef = useRef<string>(crypto.randomUUID());
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [canvasEl, setCanvasEl] = useState<HTMLCanvasElement | null>(null);
  const setCanvasNode = useCallback((node: HTMLCanvasElement | null) => {
    canvasRef.current = node;
    setCanvasEl(node);
  }, []);
  const nvRef = useRef<any>(null);
  // Viewer instance as state (ViewDock stops its spin when it changes) and the default 3D view for Reset.
  const [viewerNv, setViewerNv] = useState<any>(null);
  const homeViewRef = useRef<ViewAngles | null>(null);
  const getHomeView = useCallback(() => homeViewRef.current, []);
  const modRef = useRef<any>(null);
  // Live registration: raw volumes are shown immediately and moved into place as the optimizer iterates.
  const volumeMovedRef = useRef<(image: any) => void>(() => {});
  const { states: liveRegStates, controller: liveReg } = useLiveRegistration({
    subject,
    sessionId: sessionIdRef.current,
    getReferenceOptions: (p) => referenceOptionsFor(p, referencePathRef.current, firstAnatVolume, (q) => liveReg.getDisplayMatrix(q)),
    cancelledMessage: () => t('subjectRecap.liveReg.cancelledUnexpectedly', { defaultValue: 'Registration was cancelled' }),
    applyAffine: (_path, image, affine) => {
      image.setAffine(affine);
      volumeMovedRef.current(image);
      nvRef.current?.updateGLVolume?.(); // re-uploads the volumes and ends with drawScene()
    },
  });
  // Starred reference volume (null = main anatomical volume).
  const [starredReference, setStarredReference] = useState<string | null>(null);
  const starredReferenceRef = useRef<string | null>(null);
  const referencePathRef = useRef<string | null>(null);
  // Derived volumes (skull-stripped brain) -> the live-registered layer whose display matrix they follow.
  const followParentRef = useRef<Record<string, string>>({});
  starredReferenceRef.current = starredReference;
  const [dsiStudioInstalled, setDsiStudioInstalled] = useState(false);
  const [openingDSIStudio, setOpeningDSIStudio] = useState(false);
  const [launchingDefaultPipeline, setLaunchingDefaultPipeline] = useState(false);
  
  // Per-layer opacity map: key = volume index (as string)
  const [layerOpacity, setLayerOpacity] = useState<Record<string, number>>({});
  const layerOpacityRef = useRef<Record<string, number>>({});
  // Track paths loaded as volume meshes (separate from tract meshes)
  const [volumeMeshSources, setVolumeMeshSources] = useState<{ name: string; path: string }[]>([]);

  // Skin layer: source T1w resolved at load time; the mesh registers through the
  // standard layer machinery (volumeMeshSources / volumeMeshMapRef) once loaded.
  const [skinSourceVolume, setSkinSourceVolume] = useState<string | null>(null);
  const skinObjectUrlRef = useRef<string | null>(null);

  // Parcellation (aparc+aseg) per-label visibility
  const [asegLabels, setAsegLabels] = useState<Record<string, number[]>>({});
  const [asegSelected, setAsegSelected] = useState<Record<string, Set<number>>>({});
  const [labelPickerOpen, setLabelPickerOpen] = useState(false);
  const [labelFilter, setLabelFilter] = useState('');
  const asegLabelsRef = useRef<Record<string, number[]>>({});
  const asegSelectedRef = useRef<Record<string, Set<number>>>({});
  const asegBackupRef = useRef<Record<string, { img: Float32Array }>>({});

  // Tract selection
  const [tractFiles, setTractFiles] = useState<{ name: string; path: string }[]>([]);
  const [tractFilesError, setTractFilesError] = useState<string | null>(null);
  const [isRefreshingTracts, setIsRefreshingTracts] = useState(false);
  const [selectedTracts, setSelectedTracts] = useState<Set<string>>(new Set());
  const selectedTractsRef = useRef<Set<string>>(new Set());
  // Ghost layers (dimmed). Hidden is derived from the existing hide state, so only ghost needs its own set.
  const [ghostPaths, setGhostPaths] = useState<ReadonlySet<string>>(new Set());
  const ghostPathsRef = useRef<ReadonlySet<string>>(ghostPaths);
  ghostPathsRef.current = ghostPaths;
  const [hiddenTracts, setHiddenTracts] = useState<Set<string>>(new Set());
  const hiddenTractsRef = useRef<Set<string>>(new Set());
  const getEffectiveHiddenLabelValues = useCallback((
    labelList: LabelDef[] = labelsRef.current,
    hiddenLabelSet: ReadonlySet<number> = hiddenLabelsRef.current,
    hiddenTractSet: ReadonlySet<string> = hiddenTractsRef.current,
  ): Set<number> => {
    const blocked = new Set<number>(hiddenLabelSet);
    for (const l of labelList) {
      if (hiddenTractSet.has(l.tractPath)) blocked.add(l.value);
    }
    return blocked;
  }, []);
  const syncVisibleDrawingFromFull = useCallback((opts?: {
    labels?: LabelDef[];
    hiddenLabels?: ReadonlySet<number>;
    hiddenTracts?: ReadonlySet<string>;
    forceRefresh?: boolean;
  }) => {
    const nv = nvRef.current;
    if (!nv?.drawBitmap) return;
    // While wand-erase or tract-edit owns nv.drawBitmap, never overwrite it with ROI pixels.
    if (wandEraseArmedRef.current || tractEditModeRef.current) return;
    let full = fullDrawBitmapRef.current;
    if (!full || full.length !== nv.drawBitmap.length) {
      full = new Uint8Array(nv.drawBitmap);
      fullDrawBitmapRef.current = full;
    }
    const hidden = getEffectiveHiddenLabelValues(opts?.labels, opts?.hiddenLabels, opts?.hiddenTracts);
    let changed = false;
    for (let i = 0; i < full.length; i++) {
      const v = full[i];
      const nextV = v > 0 && hidden.has(v) ? 0 : v;
      if (nv.drawBitmap[i] !== nextV) {
        nv.drawBitmap[i] = nextV;
        changed = true;
      }
    }
    if (changed || opts?.forceRefresh) {
      nv.refreshDrawing?.();
    }
  }, [getEffectiveHiddenLabelValues]);
  const [activeTractPath, setActiveTractPath] = useState<string | null>(null);
  // Keep a ref mirror of tractFiles for the auto-refresh effect (avoids stale closure)
  const tractFilesRef = useRef<{ name: string; path: string }[]>([]);
  useEffect(() => { tractFilesRef.current = tractFiles; }, [tractFiles]);
  const prevRunStatusesRef = useRef<Record<string, string>>({});
  const handledTractRunsRef = useRef<Set<string>>(new Set());
  const tractFilesLoadedRef = useRef(false);
  const launchedTrackRunsRef = useRef<Record<string, { tractPath: string; targetBase: string }>>({});
  const [deleteConfirmTract, setDeleteConfirmTract] = useState<string | null>(null);
  const [menuAnchor, setMenuAnchor] = useState<HTMLElement | null>(null);
  const [exportAnchor, setExportAnchor] = useState<HTMLElement | null>(null);
  const [importAnchor, setImportAnchor] = useState<HTMLElement | null>(null);
  const [showImport, setShowImport] = useState(false);
  const [indexCat, setIndexCat] = useState<IndexCategory>('layers');
  // Which category's selected item the right-hand inspector shows (null = closed, nothing selected).
  // Switching the rail category deliberately leaves it on the current selection; only x or a new selection changes it.
  const [inspectCat, setInspectCat] = useState<IndexCategory | null>(null);
  const [inspectedStruct, setInspectedStruct] = useState<string | null>(null);
  const lesionPanelRef = useRef<HTMLElement>(null);
  const [selectedNetworkKey, setSelectedNetworkKey] = useState<string | null>(null);
  const [selectedPlanName, setSelectedPlanName] = useState<string | null>(null);
  const [showExportDropdown, setShowExportDropdown] = useState(false);
  const [selectedFormats, setSelectedFormats] = useState<Set<string>>(new Set(['tck', 'trk']));
  const [selectedMeshFormat, setSelectedMeshFormat] = useState<string>('stl');
  const [selectedVolumeMode, setSelectedVolumeMode] = useState<string>('mesh');
  const [isExporting, setIsExporting] = useState(false);

  // Resection plans state
  const [resectionPlans, setResectionPlans] = useState<ResectionPlan[]>([]);
  const [activePlanName, setActivePlanName] = useState<string | null>(null);
  const [editingPlanName, setEditingPlanName] = useState<{ old: string; current: string } | null>(null);
  const [pendingNewPlan, setPendingNewPlan] = useState<{ name: string } | null>(null);
  const [planDiscardConfirm, setPlanDiscardConfirm] = useState<string | null>(null);
  const [savingPlan, setSavingPlan] = useState<string | null>(null);
  const [deletePlanConfirm, setDeletePlanConfirm] = useState<string | null>(null);

  // Resection plan types
  interface ResectionPlan {
    name: string;
    maskPath: string;
    historyPath: string;
    volumePath: string;
    /** Layers the deletion was applied to (same voxels, same grid). */
    appliedPaths?: string[];
  }

  // Network / parcellation atlas state
  interface AtlasInfo {
    atlas_id: string;
    dseg_path: string;
    networks_7: string[];
    networks_17: string[];
    networks_7_indices: Record<string, number[]>;
    networks_17_indices: Record<string, number[]>;
  }
  const [parcellationAtlases, setParcellationAtlases] = useState<AtlasInfo[]>([]);
  const [selectedAtlasId, setSelectedAtlasId] = useState<string | null>(null);
  const [networkType, setNetworkType] = useState<'7networks' | '17networks'>('7networks');
  const [selectedNetworks, setSelectedNetworks] = useState<Set<string>>(new Set());
  const [hiddenNetworks, setHiddenNetworks] = useState<Set<string>>(new Set());
  const [networkLoading, setNetworkLoading] = useState<Set<string>>(new Set());
  const [networkError, setNetworkError] = useState<Record<string, string>>({});
  const networkOverlayUrlRef = useRef<Record<string, string>>({});
  const networkVolumeIndexRef = useRef<Record<string, number>>({});
  const networkVolumeRef = useRef<Record<string, any>>({});
  const networkMeshRef = useRef<Record<string, any>>({}); // Streamline meshes
  const networkDesiredRef = useRef<Record<string, boolean>>({});
  const networkOverlayTokenRef = useRef<Record<string, number>>({});
  const networkStreamlineDesiredRef = useRef<Record<string, boolean>>({});
  const networkStreamlineTokenRef = useRef<Record<string, number>>({});
  const volumeRef = useRef<Record<string, any>>({});
  const networkStreamlineUrlRef = useRef<Record<string, string>>({});
  const [networkStreamlinesVisible, setNetworkStreamlinesVisible] = useState<Record<string, boolean>>({});
  const reorderVolumesToMatchOrder = useCallback(() => {
    const nv = nvRef.current;
    if (!nv || !nv.volumes || nv.volumes.length <= 1) return;
    const idToPath = new Map<string, string>();
    Object.entries(volumeRef.current).forEach(([p, vol]: any) => {
      if (vol?.id) idToPath.set(vol.id, p);
    });
    const getOrder = (vol: any) => {
      const path = idToPath.get(vol.id) ?? '';
      if (path) return layerOrderRef.current.get(path) ?? Infinity;
      for (const [pp, vv] of Object.entries(volumeRef.current)) {
        if ((vv as any)?.name === vol.name) return layerOrderRef.current.get(pp) ?? Infinity;
      }
      return Infinity;
    };
    nv.volumes.sort((a: any, b: any) => getOrder(a) - getOrder(b));
    // A label map (aparc+aseg) is never the background while an image volume is loaded: cinematic needs a
    // recolourable background, and the anatomy belongs under the labels.
    // A direction-colour (DEC/RGB) layer can't be the background either: selectCineLayers returns null for a
    // non-scalar background and the whole cinematic look silently falls back to native.
    const firstImage = nv.volumes.findIndex((v: any) => isBackgroundCapable(v));
    if (firstImage > 0) nv.volumes.unshift(nv.volumes.splice(firstImage, 1)[0]);
    if (nv.volumes[0]) (nv as any).back = nv.volumes[0];
    nv.updateGLVolume?.();
    nv.drawScene?.();
    reapplyRenderPresetRef.current();
  }, []);
  const [loadedTracts, setLoadedTracts] = useState<string[]>([]);
  const [meshSources, setMeshSources] = useState<{ url: string; name: string; path: string }[]>([]);
  const [meshOverlayMap, setMeshOverlayMap] = useState<Record<string, any>>({});
  const [hoveredTractPath, setHoveredTractPath] = useState<string | null>(null);
  const tooltipRef = useRef<CanvasTooltipHandle>(null);
  // Parcellation label hover: brightened label + tooltip content
  const lastAsegHoverRef = useRef<{ path: string; label: number } | null>(null);
  const asegPickTsRef = useRef(0);
  // Select focus: one parcellation label OR one tract keeps its colour, the rest fade.
  const labelFocusRef = useRef<LabelFocus | null>(null);
  const [labelFocus, setLabelFocusState] = useState<LabelFocus | null>(null);
  const [tractFocus, setTractFocus] = useState<string | null>(null);
  const tractFocusSavedRef = useRef<SavedLooks>(new Map());
  // A raw repaint (recolour, directional, ROI) supersedes the dimmed look: put the raw one back on the
  // mesh object and forget it, so the focus effect dims from the new colour instead of restoring the old.
  const forgetFocusLook = (meshObj: any) => {
    const saved = tractFocusSavedRef.current;
    for (const [path, look] of saved) {
      if (meshOverlayMapRef.current[path] !== meshObj) continue;
      meshObj.fiberColor = look.fiberColor;
      meshObj.rgba255 = look.rgba255;
      saved.delete(path);
    }
  };
  const focusGuardRef = useRef({ toolActive: false, popoverOpen: false });
  const [tractColorMap, setTractColorMap] = useState<Record<string, [number, number, number, number]>>({});
  const [thresholdLow, setThresholdLow] = useState<number>(0);   // 0-1 lower intensity cutoff (for active layer)
  const [thresholdHigh, setThresholdHigh] = useState<number>(1);  // 0-1 upper intensity cutoff (for active layer)
  const volRangeRef = useRef<{ min: number; max: number } | null>(null); // legacy global range (kept for compat, now per-volume via volRangeMapRef)
  const volRangeMapRef = useRef<Record<string, { min: number; max: number }>>({}); // per-volume intensity range
  const contrastMapRef = useRef<Record<string, { low: number; high: number }>>({}); // per-volume contrast windowing
  const desiredScaleRef = useRef<number>(1); // user's intended 3D zoom; re-applied if NiiVue resets it
  // 3D render look: cinematic, or planning-safe when the switch is on (persisted); applied in place, no volume reload.
  const [clipPrefs, setClipPrefs] = useClipPrefs();
  const { planningSafe, cine: cineSaved, slicePlanes, hiDpi, setPlanningSafe, setSlicePlanes, setHiDpi, setCine, resetCine } = useRenderPrefs();
  const [cineProgressive, setCineProgressivePref] = useCineProgressive();
  const cineProgressiveRef = useRef(cineProgressive);
  cineProgressiveRef.current = cineProgressive;
  const hiDpiRef = useRef(hiDpi);
  hiDpiRef.current = hiDpi;
  const cineSavedRef = useRef(cineSaved);
  cineSavedRef.current = cineSaved;
  const effectiveRenderPreset = planningSafe ? 'planning-safe' : RENDER_LOOK;
  const isDarkTheme = settings.general.theme === 'dark';
  const isDarkThemeRef = useRef(isDarkTheme);
  isDarkThemeRef.current = isDarkTheme;
  // What is actually on screen (not what was asked for), and whether the last apply failed.
  const [appliedRenderPreset, setAppliedRenderPreset] = useState('planning-safe');
  const [renderApplyFailed, setRenderApplyFailed] = useState(false);
  const [cineStatus, setCineStatus] = useState<CineStatus | null>(null);
  // The cine settings of the look on screen (null: NiiVue's own shaders, i.e. planning-safe).
  const appliedCine = appliedRenderPreset === RENDER_LOOK ? getRenderPreset(RENDER_LOOK).cine : null;
  const reapplyRenderPresetRef = useRef<() => void>(() => {});
  reapplyRenderPresetRef.current = () => {
    const nv = nvRef.current;
    if (!nv) return;
    const isCurrent = () => nvRef.current === nv;
    applyRenderPreset(nv, effectiveRenderPreset, { planningSafe, isCurrent })
      .then(() => {
        if (!isCurrent()) return;
        // An apply that fell back to planning-safe resolves too: the fallback is the failure.
        setRenderApplyFailed(getCineStatus(nv).state === 'fallback');
        if (!planningSafe && Object.keys(cineSavedRef.current).length) setCineParams(nv, cineSavedRef.current);
        try { setCineProgressive(nv, !planningSafe && cineProgressiveRef.current); } catch {}
        setCineStatus(getCineStatus(nv));
      })
      .catch((error) => {
        console.error('[render-preset] failed to apply', effectiveRenderPreset, error);
        if (isCurrent()) setRenderApplyFailed(true);
      })
      .finally(() => { if (isCurrent()) setAppliedRenderPreset(getAppliedRenderPreset(nv)); });
  };
  const cineValues = (): Record<CineSlider, number> => {
    const cur = nvRef.current ? getCineParams(nvRef.current) : getRenderPreset(RENDER_LOOK).cine!;
    return Object.fromEntries((Object.keys(CINE_SLIDERS) as CineSlider[]).map(k => [k, cineSaved[k] ?? cur[k]])) as Record<CineSlider, number>;
  };
  const onCineChange = (patch: Partial<Record<CineSlider, number>>) => {
    setCine(patch);
    if (nvRef.current) setCineParams(nvRef.current, patch);
  };
  const onCineReset = () => {
    cineSavedRef.current = {};
    resetCine();
    const d = getRenderPreset(RENDER_LOOK).cine!;
    const az = (d as any).lightAzimuth ?? 35;
    const el = (d as any).lightElevation ?? 40;
    setLightAngles({ azimuth: az, elevation: el });
    if (nvRef.current) {
      setCineParams(nvRef.current, {
        ...Object.fromEntries((Object.keys(CINE_SLIDERS) as CineSlider[]).map(k => [k, d[k]])),
        lightAzimuth: az,
        lightElevation: el,
      } as any);
    }
  };
  const [backdrop, setBackdrop] = useCineBackdrop();
  const [lightAngles, setLightAngles] = useState(() => ({
    azimuth: cineSaved.lightAzimuth ?? 35,
    elevation: cineSaved.lightElevation ?? 40,
  }));
  // Persist + push a cine patch (sliders and/or light). The ref is updated now: a re-apply already in flight
  // reads it after activateCine and must not restore the previous values over this patch.
  const commitCinePatch = (patch: CineOverrides) => {
    cineSavedRef.current = { ...cineSavedRef.current, ...patch };
    setCine(patch);
    if (nvRef.current) {
      try { setCineParams(nvRef.current, patch as any); } catch { /* best-effort */ }
    }
  };
  const onLightAnglesChange = (azimuth: number, elevation: number) => {
    setLightAngles({ azimuth, elevation });
    commitCinePatch({ lightAzimuth: azimuth, lightElevation: elevation });
  };
  const onLightingPreset = (patch: Record<string, number>) => {
    const { lightAzimuth, lightElevation } = patch;
    if (typeof lightAzimuth === 'number' && typeof lightElevation === 'number') {
      setLightAngles({ azimuth: lightAzimuth, elevation: lightElevation });
    }
    commitCinePatch(patch as CineOverrides);
  };
  // A tissue preset that carries a look (e.g. Brain) brings its sliders and light when chosen.
  const applyTissueLookRef = useRef(onLightingPreset);
  applyTissueLookRef.current = onLightingPreset;
  useEffect(() => subscribeTissueLook((nv, look) => {
    if (nv === nvRef.current) applyTissueLookRef.current(look as Record<string, number>);
  }), []);
  // Re-apply each volume's saved tissue preset / modality once it is loaded.
  const tissueRestoredRef = useRef(new WeakSet<object>());
  const [tissueVer, setTissueVer] = useState(0); // bumps when a layer's tissue preset changes (gate mask re-evaluation)
  useEffect(() => {
    const nv = nvRef.current;
    if (!nv) return;
    for (const src of volumeSources) {
      const vol = volumeRef.current[src.path];
      if (!vol || !nv.volumes?.includes(vol) || tissueRestoredRef.current.has(vol)) continue;
      tissueRestoredRef.current.add(vol);
      restoreTissue(nv, vol.id, subject, src.path);
      setTissueVer(n => n + 1);
    }
  }, [volumeSources, subject]);
  const renderShaded = appliedRenderPreset !== 'planning-safe';
  // The tissue tab edits the layer picked in its switch, else the selected layer when it can have tissue, else the background.
  const [tissueLayerPath, setTissueLayerPath] = useState<string | null>(null);
  useEffect(() => {
    if (activeFile && canLayerHaveTissue(nvRef.current, volumeRef.current[activeFile])) {
      setTissueLayerPath(activeFile);
    }
  }, [activeFile]);
  const tissueTarget = (() => {
    const nv = nvRef.current;
    const bgPath = volumeSources[0]?.path ?? firstAnatVolume ?? activeFile ?? '';
    const layers = volumeSources.flatMap(s => {
      const v = volumeRef.current[s.path];
      return v && nv?.volumes?.includes(v) && canLayerHaveTissue(nv, v) ? [{ path: s.path, name: s.name, volume: v }] : [];
    });
    const pick = layers.find(l => l.path === tissueLayerPath) ?? layers.find(l => l.path === activeFile);
    if (pick) return { path: pick.path, volume: pick.volume, layers };
    return { path: bgPath, volume: nv?.volumes?.[0], layers };
  })();
  const [peelDepth, setPeelDepth] = useState<number>(0);     // 0 = no peel, 1 = clipped to isocenter
  const peelThrottleRef = useRef<number>(0);
  const [showSaveTractDialog, setShowSaveTractDialog] = useState(false);
  const [tractName, setTractName] = useState('');
  const [savingTract, setSavingTract] = useState(false);
  const [saveTractParentPath, setSaveTractParentPath] = useState<string | null>(null);
  const [confirmOverwriteTract, setConfirmOverwriteTract] = useState(false);
  const [showTractometryModal, setShowTractometryModal] = useState(false);
  const [filteringTracts, setFilteringTracts] = useState<Set<string>>(new Set());

  // Viewer toolbar flyouts: which toolbox is anchored below its icon.
  // ROI / tract-edit / resection are modes (mutually exclusive); peel and
  // contrast are independent overlays that can coexist with any mode.
  const [activeToolbox, setActiveToolbox] = useState<ToolboxId | null>(null);
  const toggleToolbox = useCallback((id: ToolboxId) => {
    setActiveToolbox(prev => (prev === id ? null : id));
  }, []);
  const toolAnchorRefs = useRef<Record<ToolboxId, HTMLElement | null>>({
    roi: null, tract: null, resection: null, wandErase: null, peel: null, contrast: null, render: null,
  });

  // ROI mode: mutually exclusive with tract edit & resection. Activating it
  // creates a fresh ROI group ("new tract") with one ROI in the tracts sidebar.
  const [roiMode, setRoiMode] = useState(false);
  const [roiGroups, setRoiGroups] = useState<{ name: string; path: string }[]>([]);
  const roiGroupCounterRef = useRef(0);

  // Inline tract rename (double-click on a tract name).
  const [renamingTract, setRenamingTract] = useState<{ path: string; value: string } | null>(null);
  const renameCancelledRef = useRef(false);

  // Per-network color overrides (key = atlas::type::net).
  const networkColorOverridesRef = useRef<Record<string, [number, number, number, number]>>({});

  // Tract / network color picker popover.
  const [colorPickerAnchor, setColorPickerAnchor] = useState<HTMLElement | null>(null);
  const [colorPickerTarget, setColorPickerTarget] = useState<{ kind: 'tract' | 'network'; id: string } | null>(null);
  // Tract directional (RGB) mode — when true the tract is colored by local orientation instead of a fixed palette color.
  const [directionalTracts, setDirectionalTracts] = useState<Set<string>>(new Set());
  const directionalTractsRef = useRef<Set<string>>(new Set());
  useEffect(() => { directionalTractsRef.current = directionalTracts; }, [directionalTracts]);
  const baselineDirectionalInitializedRef = useRef<Set<string>>(new Set());

  // Close the render toolbox when its button becomes disabled (no volumes left).
  useEffect(() => {
    if (volumeSources.length === 0) setActiveToolbox(a => (a === 'render' ? null : a));
  }, [volumeSources.length]);
  // Hero vs grid layout follows the stage orientation; `--hero-frac` places the inspector (Visualization.css).
  const stageRef = useRef<HTMLDivElement>(null);
  const startLayoutRef = useRef<'hero' | 'grid'>(settings?.general?.startLayout === 'grid' ? 'grid' : 'hero');
  startLayoutRef.current = settings?.general?.startLayout === 'grid' ? 'grid' : 'hero';
  const stageLayout = () => {
    const r = stageRef.current?.getBoundingClientRect();
    const l = heroLayoutFor(r?.width ?? 0, r?.height ?? 0, startLayoutRef.current);
    stageRef.current?.style.setProperty('--hero-frac', String(l.heroFrac));
    return l;
  };
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      const l = stageLayout();
      const nv = nvRef.current;
      if (!nv?.opts || (nv.opts.heroImageFraction === l.heroImageFraction && nv.opts.multiplanarLayout === l.multiplanarLayout)) return;
      nv.opts.heroImageFraction = l.heroImageFraction;
      nv.opts.multiplanarLayout = l.multiplanarLayout;
      nv.drawScene?.();
    });
    ro.observe(stage);
    return () => ro.disconnect();
  }, []);
  const startLayoutSetting = startLayoutRef.current;
  useEffect(() => {
    const l = stageLayout();
    const nv = nvRef.current;
    if (!nv?.opts) return;
    nv.opts.heroImageFraction = l.heroImageFraction;
    nv.opts.multiplanarLayout = l.multiplanarLayout;
    nv.drawScene?.();
  }, [startLayoutSetting]);
  // Full-screen viewer: native Fullscreen API on the stage, `.is-fullscreen` CSS fallback. Key `F` toggles.
  const [isFullscreen, setIsFullscreen] = useState(false);
  const fsFallbackRef = useRef(false);
  const toggleFullscreen = useCallback(() => {
    const stage = stageRef.current;
    if (!stage) return;
    if (document.fullscreenElement) { void document.exitFullscreen?.(); return; }
    if (fsFallbackRef.current) {
      fsFallbackRef.current = false;
      stage.classList.remove('is-fullscreen');
      setIsFullscreen(false);
    } else if (stage.requestFullscreen) {
      stage.requestFullscreen().catch(() => { fsFallbackRef.current = true; stage.classList.add('is-fullscreen'); setIsFullscreen(true); });
    } else {
      fsFallbackRef.current = true;
      stage.classList.add('is-fullscreen');
      setIsFullscreen(true);
    }
  }, []);
  useEffect(() => {
    const onChange = () => {
      setIsFullscreen(!!document.fullscreenElement || fsFallbackRef.current);
      requestAnimationFrame(() => { try { nvRef.current?.resizeListener?.(); } catch { /* non-fatal */ } });
    };
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      if (e.key === 'Escape' && fsFallbackRef.current) { toggleFullscreen(); return; }
      if ((e.key !== 'f' && e.key !== 'F') || e.metaKey || e.ctrlKey || e.altKey) return;
      if (el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName))) return;
      toggleFullscreen();
    };
    document.addEventListener('fullscreenchange', onChange);
    window.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('fullscreenchange', onChange);
      window.removeEventListener('keydown', onKey);
    };
  }, [toggleFullscreen]);
  useEffect(() => {
    requestAnimationFrame(() => { try { nvRef.current?.resizeListener?.(); } catch { /* non-fatal */ } });
  }, [isFullscreen]);
  // Theme- and backdrop-following 3D background (live, no reload).
  useEffect(() => {
    const nv = nvRef.current;
    if (!nv?.opts) return;
    if (!planningSafe) {
      nv.opts.backColor = backdrop === 'obsidian' ? OBSIDIAN_BACK_COLOR : backdrop === 'slate' ? DARK_BACK_COLOR : (isDarkTheme ? DARK_BACK_COLOR : LIGHT_BACK_COLOR);
    } else {
      nv.opts.backColor = isDarkTheme ? DARK_BACK_COLOR : LIGHT_BACK_COLOR;
    }
    nv.drawScene?.();
  }, [planningSafe, backdrop, isDarkTheme, canvasEl]);
  // High-resolution pref: re-resolve NiiVue's backing store in place (no volume reload).
  useEffect(() => {
    const nv = nvRef.current;
    if (!nv?.opts) return;
    nv.opts.forceDevicePixelRatio = viewerPixelRatio(hiDpi);
    try { nv.resizeListener?.(); } catch { /* non-fatal */ }
  }, [hiDpi, canvasEl]);
  // Render preset: re-applied when the choice changes or the loaded volumes change
  // (the preset acts on the background volume). Idempotent; never reloads layers.
  useEffect(() => {
    reapplyRenderPresetRef.current();
  }, [effectiveRenderPreset, planningSafe, volumeSources, canvasEl, viewerNv]);
  // A cinematic look can also fall back mid-session (textures, GL error): surface it like a failed apply.
  useEffect(() => {
    const nv = nvRef.current;
    if (!nv?.gl) return;
    try { setCineProgressive(nv, !planningSafe && cineProgressive); } catch {}
    setCineStatus(getCineStatus(nv));
    return subscribeCineStatus(nv, s => {
      setCineStatus(s);
      if (s.state !== 'fallback') return;
      setRenderApplyFailed(true);
      setAppliedRenderPreset(getAppliedRenderPreset(nv));
    });
  }, [volumeSources, canvasEl, planningSafe, viewerNv, cineProgressive]);
  const [networkVolTick, setNetworkVolTick] = useState(0);
  const allGlassSources = useMemo<GlossyVolumeSource[]>(() => {
    const netSources: GlossyVolumeSource[] = [];
    for (const key of selectedNetworks) {
      if (hiddenNetworks.has(key) || !networkVolumeRef.current[key]) continue;
      const parts = key.split('::');
      const atlasId = parts[0];
      const netType = parts[1];
      const netName = parts.slice(2).join('::');
      const atlas = parcellationAtlases.find(a => a.atlas_id === atlasId);
      if (!atlas) continue;
      const q = `dseg_path=${encodeURIComponent(atlas.dseg_path)}&network_type=${netType}&network_name=${encodeURIComponent(netName)}`;
      netSources.push({
        path: `__network__:${key}`,
        url: apiUrl(`/subjects/${subject}/parcellation-network?${q}`),
        meshUrl: apiUrl(`/subjects/${subject}/parcellation-network-mesh?${q}`),
      });
    }
    return [...volumeSources, ...netSources];
  }, [volumeSources, selectedNetworks, hiddenNetworks, parcellationAtlases, subject, networkVolTick]);
  const glassKeepPaths = useMemo(
    () => [...listedFiles.map(f => f.path), ...Array.from(selectedNetworks, k => `__network__:${k}`)],
    [listedFiles, selectedNetworks],
  );
  // Glass surfaces for every binary / label layer and network (3D only, every look); refresh() re-applies opacity, label visibility and focus.
  const glassSurfaces = useGlossySurfaces({
    nvRef, modRef, subject, volumeRef,
    getVolume: path => (path.startsWith('__network__:')
      ? networkVolumeRef.current[path.slice('__network__:'.length)]
      : volumeRef.current[path]),
    volumeSources: allGlassSources,
    canvasEl,
    keepPaths: glassKeepPaths,
    getLabelState: path => ({
      visible: asegSelectedRef.current[path],
      focus: labelFocusRef.current?.path === path ? labelFocusRef.current.id : null,
    }),
  });
  volumeMovedRef.current = glassSurfaces.volumeMoved;
  const objectUrlRef = useRef<string | null>(null);
  const asegObjectUrlRef = useRef<string | null>(null);
  const lesionObjectUrlRef = useRef<string | null>(null);
  const meshOverlayMapRef = useRef<Record<string, any>>({});
  const tractColorMapRef = useRef<Record<string, [number, number, number, number]>>({});
  const volumeColormapRef = useRef<Record<string, string>>({});
  const customColormapsRegisteredRef = useRef<Set<string>>(new Set());
  // Tracks paths loaded as meshes (via nii2mesh or skin-mesh) instead of NVImage volumes
  const volumeMeshMapRef = useRef<Record<string, any>>({});
  // Studio lighting on skin meshes while a shaded look is on screen;
  // planning-safe (or a failed apply) restores each mesh's previous shader exactly.
  const meshLightingOn = renderShaded && !renderApplyFailed && !planningSafe;
  useEffect(() => {
    const nv = nvRef.current;
    if (!nv?.gl) return;
    try {
      syncMeshLighting(nv, Object.values(volumeMeshMapRef.current), meshLightingOn);
    } catch (error) {
      console.error('[mesh-lighting]', error);
    }
  }, [meshLightingOn, volumeMeshSources, canvasEl]);
  const tractMeshLoadingRef = useRef<Set<string>>(new Set());
  const tractObjectUrlRef = useRef<Record<string, string>>({});
  // Per-path load generation. Bumped on every unload so an in-flight async load
  // that has since been superseded aborts deterministically, rather than relying
  // on selected/hidden refs that are synced by a separate post-render effect.
  const tractLoadTokenRef = useRef<Record<string, number>>({});
  // Tract edit mode: tracks which tracts were visible before entering edit mode so they can be restored
  const tractModeHiddenRef = useRef<Set<string>>(new Set());
  const tractModeDrawBitmapRef = useRef<Uint8Array | null>(null);
  const viewerLoadSeqRef = useRef(0);
  const hoverListenerAttachedRef = useRef<boolean>(false);
  const ignoreNextClickOutsideRef = useRef(false);
  const panKeyCleanupRef = useRef<(() => void) | null>(null);
  const dprWatcherCleanupRef = useRef<(() => void) | null>(null);

  const tractEditor = useTractEditor({
    nvRef,
    meshOverlayMap: meshOverlayMapRef.current,
    notify: (msg, kind, ttl) => addNotification(msg, kind ?? 'info', ttl ?? 3000),
    isDisplaced: () => resectionRef.current.isDisplaced(),
  });
  tractEditModeRef.current = tractEditor.editMode;

  // The resection engine (brush + wand-erase commit path) needs a loaded
  // volume — any layer, not just the main anatomy (lesion-only sessions have
  // no firstAnatVolume but are still erasable).
  const resectionVolumeReady = !!firstAnatVolume || volumeSources.length > 0;
  const resection = useResection(nvRef, canvasRef, resectionVolumeReady, {}, viewerNv);
  // Live mirror: erase-mode canvas handlers subscribe once but must always
  // see the current controller (same pattern as addLabelRef).
  const resectionRef = useRef(resection);
  useEffect(() => { resectionRef.current = resection; });

  // Categorical tract palette — see PALETTE_CHOICES at module scope.
  const tractPalette = TRACT_PALETTE;

  // Get or assign a consistent color for a tract — baseline bundles have fixed
  // colors (FAT/Cerulean, AF/Crimson, IFOF/Olive, OR_ML/Amber); others use hashed random.
  const getTractColor = (tractPath: string): [number, number, number, number] => {
    if (tractColorMapRef.current[tractPath]) {
      return tractColorMapRef.current[tractPath];
    }
    const baseline = getBaselineTractColor(tractPath);
    if (baseline) {
      tractColorMapRef.current[tractPath] = baseline;
      setTractColorMap(prev => ({ ...prev, [tractPath]: baseline }));
      return baseline;
    }
    let hash = 0;
    for (let i = 0; i < tractPath.length; i++) {
      hash = ((hash << 5) - hash) + tractPath.charCodeAt(i);
      hash = hash & hash;
    }
    const colorIndex = Math.abs(hash) % tractPalette.length;
    const color = tractPalette[colorIndex];
    tractColorMapRef.current[tractPath] = color;
    setTractColorMap(prev => ({ ...prev, [tractPath]: color }));
    return color;
  };

  const isTractDirectional = (tractPath: string) => directionalTractsRef.current.has(tractPath);

  const applyMeshDirectional = (meshObj: any) => {
    const nv = nvRef.current;
    if (!nv || !meshObj) return;
    try {
      forgetFocusLook(meshObj);
      // setMeshProperty rebuilds both the fibers and every volume texture.
      // Change the mesh itself, then upload its geometry once.
      meshObj.fiberColor = 'local';
      const gl = (nv.gl ?? nv.canvas?.gl ?? nv.canvas?.getContext?.('webgl2')) as any;
      if (gl && typeof meshObj.updateFibers === 'function') meshObj.updateFibers(gl);
      else if (gl && typeof meshObj.updateMesh === 'function') meshObj.updateMesh(gl);
      ensureTractDepth(meshObj);
    } catch { /* best-effort, safe to ignore */ }
  };

  const ensureTractDepth = (_meshObj: any) => {
    // no-op: previous tube conversion (fiberRadius/fiberSides) was extremely slow for large tractograms.
    // Shared raycast and geometry depth requires no tract geometry expansion.
  };

  const setTractDirectional = (tractPath: string, directional: boolean) => {
    if (directional) {
      const next = new Set(directionalTractsRef.current);
      next.add(tractPath);
      directionalTractsRef.current = next;
      setDirectionalTracts(new Set(next));
      const meshObj = meshOverlayMapRef.current[tractPath];
      if (meshObj) {
        applyMeshDirectional(meshObj);
        ensureTractDepth(meshObj);
        nvRef.current?.updateGLVolume?.();
        nvRef.current?.drawScene?.();
      }
    } else {
      const next = new Set(directionalTractsRef.current);
      next.delete(tractPath);
      directionalTractsRef.current = next;
      setDirectionalTracts(new Set(next));
      const meshObj = meshOverlayMapRef.current[tractPath];
      if (meshObj) {
        const color = tractColorMapRef.current[tractPath] ?? getTractColor(tractPath);
        applyMeshColor(meshObj, color);
        ensureTractDepth(meshObj);
        nvRef.current?.updateGLVolume?.();
        nvRef.current?.drawScene?.();
      }
    }
  };

  // Explicitly recolor a tract (palette picker): persist in the color map and
  // restyle the live mesh when loaded.
  const setTractColor = (tractPath: string, color: [number, number, number, number]) => {
    // switching to a fixed color leaves directional mode
    if (directionalTractsRef.current.has(tractPath)) {
      const next = new Set(directionalTractsRef.current);
      next.delete(tractPath);
      directionalTractsRef.current = next;
      setDirectionalTracts(new Set(next));
    }
    tractColorMapRef.current[tractPath] = color;
    setTractColorMap(prev => ({ ...prev, [tractPath]: color }));
    const meshObj = meshOverlayMapRef.current[tractPath];
    if (meshObj) {
      applyMeshColor(meshObj, color);
      ensureTractDepth(meshObj);
      nvRef.current?.updateGLVolume?.();
      nvRef.current?.drawScene?.();
    }
  };

  // Auto-apply baseline directional mode for CST/PYT tracts when they are discovered.
  // Only runs once per path so a user turning directional off is not fought.
  useEffect(() => {
    if (tractFiles.length === 0) return;
    const next = new Set(directionalTractsRef.current);
    let changed = false;
    for (const t of tractFiles) {
      if (baselineDirectionalInitializedRef.current.has(t.path)) continue;
      if (isBaselineDirectional(t.path)) {
        if (!next.has(t.path)) {
          next.add(t.path);
          changed = true;
        }
        baselineDirectionalInitializedRef.current.add(t.path);
        const meshObj = meshOverlayMapRef.current[t.path];
        if (meshObj && changed) {
          try { applyMeshDirectional(meshObj); } catch { /* best-effort, safe to ignore */ }
        }
      }
    }
    if (changed) {
      directionalTractsRef.current = next;
      setDirectionalTracts(new Set(next));
      nvRef.current?.updateGLVolume?.();
      nvRef.current?.drawScene?.();
    }
  }, [tractFiles]);

  // Also seed baseline colors into the color map on discovery (so dots show correct
  // baseline before the tract is ever loaded — otherwise the dot briefly shows a
  // hash-random color until getTractColor is called on render).
  useEffect(() => {
    if (tractFiles.length === 0) return;
    let seeded = false;
    for (const t of tractFiles) {
      if (tractColorMapRef.current[t.path]) continue;
      if (isBaselineDirectional(t.path)) continue;
      const baseline = getBaselineTractColor(t.path);
      if (baseline) {
        tractColorMapRef.current[t.path] = baseline;
        seeded = true;
      }
    }
    if (seeded) setTractColorMap(prev => ({ ...prev, ...tractColorMapRef.current }));
  }, [tractFiles]);

  const rememberVolumeColormap = (path: string, colormap: string) => {
    volumeColormapRef.current = { ...volumeColormapRef.current, [path]: colormap };
    setVolumeColormap(prev => prev[path] === colormap ? prev : { ...prev, [path]: colormap });
  };

  const getVolumeColormapForPath = (path: string, fallback = 'gray') => {
    const colormap = volumeColormapRef.current[path] ?? inferDefaultVolumeColormap(path, fallback);
    rememberVolumeColormap(path, colormap);
    return colormap;
  };

  const registerMeridianColormaps = (nv: any) => {
    if (!nv || typeof nv.addColormap !== 'function') return;
    const solids: Record<string, NiiVueColorMap> = Object.fromEntries(
      Object.entries(SOLID_COLOR_COLORMAPS).map(([key, def]) => [key, {
        R: [def.rgba[0], def.rgba[0]],
        G: [def.rgba[1], def.rgba[1]],
        B: [def.rgba[2], def.rgba[2]],
        A: [0, 255],
        I: [0, 255],
        labels: ['background', def.label],
      }])
    );
    for (const [key, cmap] of Object.entries({ ...solids, ...MERIDIAN_MASK_COLORMAPS })) {
      if (customColormapsRegisteredRef.current.has(key)) continue;
      try {
        nv.addColormap(key, cmap);
        nv.refreshColormaps?.();
        customColormapsRegisteredRef.current.add(key);
      } catch { /* best-effort, safe to ignore */ }
    }
  };

  const refreshAvailableColormaps = (nv: any) => {
    try {
      registerMeridianColormaps(nv);
      const maps = typeof nv?.colormaps === 'function' ? nv.colormaps() : FALLBACK_COLORMAPS;
      // Whitelist: shed the long tail of NiiVue colormaps (ct_*, afni_*, cet_*,
      // kry_*, nih_*, rocket, turbo, …) down to the curated set + solid palette
      // colors + Meridian customs.
      const ordered = Array.from(new Set([
        ...Object.keys(SOLID_COLOR_COLORMAPS),
        ...maps.filter((m: string) => ALLOWED_COLORMAPS.has(m)),
        ...FALLBACK_COLORMAPS,
      ]));
      setAvailableColormaps(ordered);
    } catch (e) {
      setAvailableColormaps(FALLBACK_COLORMAPS);
    }
  };

  const handleVolumeColormapChange = (_nvIndex: number, path: string, colormap: string) => {
    rememberVolumeColormap(path, colormap);
    const nv = nvRef.current;
    if (!nv) return;
    const meshObj = volumeMeshMapRef.current[path];
    if (meshObj) {
      applyMeshColor(meshObj, getColormapPreviewColor(colormap));
      nv.updateGLVolume?.();
      nv.drawScene?.();
      return;
    }
    const volumeObj = volumeRef.current[path];
    const overlayId = volumeOverlayMap[path];
    const liveIndex = nv.volumes?.findIndex((v: any) => v === volumeObj || (volumeObj && v?.id === volumeObj?.id) || (overlayId && v?.id === overlayId)) ?? -1;
    try {
      if (volumeObj) volumeObj.colormap = colormap;
      const liveVolume = liveIndex >= 0 ? nv.volumes?.[liveIndex] : volumeObj;
      if (liveVolume) liveVolume.colormap = colormap;
      if (liveVolume?.id && typeof nv.setColormap === 'function') nv.setColormap(liveVolume.id, colormap);
      glassSurfaces.recolor(false);
      nv.updateGLVolume?.();
      nv.drawScene?.();
    } catch { /* best-effort, safe to ignore */ }
  };

  // ── Parcellation (aparc+aseg) label filtering ─────────────────────────────
  // Uses NVImage.setColormapLabel: NiiVue builds one exact LUT entry per label
  // id (uniforms cal_min=min-0.5 / cal_max=max+0.5 discretely sample it), so
  // raw aparc+aseg ids (up to ~2035) render correctly and toggling visibility
  // never shifts other labels' colors. Voxel data is never modified.
  const isParcellationLayer = useCallback((p: string) => {
    const lower = p.toLowerCase();
    return lower.includes('aseg') || lower.includes('aparc');
  }, []);

  const scanAsegLabels = (path: string, vol: any = volumeRef.current[path], initiallyVisible = true): number[] | null => {
    if (!vol?.img || typeof vol.img.length !== 'number') return null;
    const seen = new Set<number>();
    const img = vol.img as ArrayLike<number>;
    for (let i = 0; i < img.length; i++) {
      const v = img[i];
      if (v > 0 && v <= 100000 && Number.isFinite(v)) seen.add(v);
    }
    const labels = Array.from(seen).sort((a, b) => a - b);
    asegLabelsRef.current = { ...asegLabelsRef.current, [path]: labels };
    setAsegLabels(prev => ({ ...prev, [path]: labels }));
    if (!asegSelectedRef.current[path]) {
      const all = new Set(initiallyVisible ? labels : []);
      asegSelectedRef.current[path] = all;
      setAsegSelected(prev => ({ ...prev, [path]: all }));
    }
    return labels;
  };

  // Fills the Structures list for a parcellation that stays hidden: the volume is
  // fetched and scanned but never added to NiiVue, and every label starts hidden.
  const prefetchAsegLabels = async (path: string) => {
    if (asegLabelsRef.current[path]) return;
    try {
      const mod = modRef.current ?? (modRef.current = await import('@niivue/niivue') as any);
      const url = apiUrl(`/subjects/${subject}/nifti-file?path=${encodeURIComponent(path)}`);
      const resp = await fetch(url);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const img = await mod.NVImage.loadFromUrl({ url, name: path.split('/').pop() || path, buffer: await resp.arrayBuffer() });
      if (!asegLabelsRef.current[path]) scanAsegLabels(path, img, false);
    } catch (e) {
      console.warn('[viewer] structure label prefetch failed:', path, e);
    }
  };

  // Selecting a structure reveals it: add the label to the visible set and load the layer if hidden.
  const revealStructure = async (path: string, id: number) => {
    const sel = asegSelectedRef.current[path];
    if (!sel || !sel.has(id)) {
      const next = new Set(sel ?? []);
      next.add(id);
      updateAsegSelection(path, next);
    }
    if (!volumeRef.current[path] && !volumeMeshMapRef.current[path]) await handleFileClick(path);
    else applyAsegColormapForPath(path);
  };

  // Build the label LUT: entry per present id, alpha 0 for hidden labels and
  // background. Unknown ids (not in the FreeSurfer LUT) fall back gracefully.
  const asegCmapName = (path: string) => {
    let hash = 5381;
    for (let i = 0; i < path.length; i++) hash = ((hash << 5) + hash + path.charCodeAt(i)) >>> 0;
    return `meridian_aseg_${hash.toString(36)}`;
  };

  const focusFadedRgb = (path: string, id: number, rgb: [number, number, number]) =>
    focusRgb(labelFocusRef.current, path, id, rgb, nvRef.current?.opts?.backColor ?? [1, 1, 1, 1]);

  const captureAsegBackup = (path: string, vol: any) => {
    let backup = asegBackupRef.current[path];
    if (!backup || backup.img.length !== vol.img.length) {
      backup = { img: new Float32Array(vol.img as ArrayLike<number>) };
      asegBackupRef.current[path] = backup;
    }
    return backup;
  };

  const applyAsegOverlayLut = (path: string) => {
    const nv = nvRef.current;
    const vol = volumeRef.current[path];
    if (!vol?.img || typeof vol.setColormapLabel !== 'function') return;
    const labels = asegLabelsRef.current[path] ?? [];
    const selected = asegSelectedRef.current[path];
    const backup = captureAsegBackup(path, vol);
    try {
      const res = applyCompactParcellationLut(vol, backup.img, {
        labels,
        selected,
        getRgb: (id) => focusFadedRgb(path, id, getLabelInfo(id).rgb),
        formatName: (id) => formatFsLabelName(getLabelInfo(id).name),
      });
      if (res && nv) markCineVolumeDirty(nv, vol);
    } catch { /* best-effort, safe to ignore */ }
  };

  // The background (first) volume bypasses NiiVue's label-LUT pipeline — applying
  // one there blanks the whole viewer. Main-volume parcellations are therefore
  // rendered by compacting visible ids onto exact integer LUT bins instead
  // (voxel value == bin index => zero interpolation/quantization error).
  const isMainAsegVolume = (path: string) => {
    const nv = nvRef.current;
    return !!nv?.volumes?.length && volumeRef.current[path] === nv.volumes[0];
  };

  // Compact-cmap builder shared by rendering and hover-tinting of main-volume
  // parcellations. brightId brightens one entry for the hover highlight.
  const buildAsegMainCmap = (path: string, brightId?: number) => {
    const labels = asegLabelsRef.current[path] ?? [];
    const selected = asegSelectedRef.current[path];
    const ordered = (selected ? labels.filter(id => selected.has(id)) : labels).slice(0, 253);
    const K = Math.max(1, ordered.length);
    const seqOf = new Map<number, number>();
    let prev = 1;
    ordered.forEach((id, i) => {
      const target = 2 + Math.round(((i + 1) * 252) / K);
      const bin = Math.min(254, Math.max(prev + 1, target));
      seqOf.set(id, bin);
      prev = bin;
    });
    const cmapName = asegCmapName(path);
    const cmap: NiiVueColorMap = { R: [0], G: [0], B: [0], A: [0], I: [0], labels: ['background'] };
    for (const id of ordered) {
      let rgb = focusFadedRgb(path, id, getLabelInfo(id).rgb);
      if (brightId != null && id === brightId) {
        rgb = [
          Math.min(255, Math.round(rgb[0] + (255 - rgb[0]) * 0.6)),
          Math.min(255, Math.round(rgb[1] + (255 - rgb[1]) * 0.6)),
          Math.min(255, Math.round(rgb[2] + (255 - rgb[2]) * 0.6)),
        ];
      }
      cmap.I.push(seqOf.get(id)!);
      cmap.R.push(rgb[0]);
      cmap.G.push(rgb[1]);
      cmap.B.push(rgb[2]);
      cmap.A.push(255);
      cmap.labels!.push(`${id} ${formatFsLabelName(getLabelInfo(id).name)}`);
    }
    return { cmapName, cmap, seqOf, overLimit: (selected ? ordered.length : labels.length) > ordered.length && ordered.length >= 253 };
  };

  const applyAsegMainCmap = (path: string, cmapName: string, cmap: NiiVueColorMap) => {
    const nv = nvRef.current;
    const vol = volumeRef.current[path];
    if (!nv || !vol) return;
    try {
      nv.addColormap(cmapName, cmap);
      nv.refreshColormaps?.();
    } catch { /* best-effort, safe to ignore */ }
    vol.colormap = cmapName;
    try {
      if (vol.id && typeof nv.setColormap === 'function') nv.setColormap(vol.id, cmapName);
    } catch { /* best-effort, safe to ignore */ }
    // setColormap re-runs calMinMax (percentiles), which would shift every stop
    // off its bin — enforce the exact display range afterwards and pin it.
    vol.trustCalMinMax = false;
    vol.colormapType = 0;
    vol.cal_min = 0;
    vol.cal_max = 255;
  };

  const applyAsegMainRemap = (path: string) => {
    const nv = nvRef.current;
    const vol = volumeRef.current[path];
    if (!nv || !vol?.img) return;
    classifyVolume(vol);
    const backup = captureAsegBackup(path, vol);
    const { cmapName, cmap, seqOf, overLimit } = buildAsegMainCmap(path);
    if (overLimit && !warnedLabelCapRef.current.has(path)) {
      warnedLabelCapRef.current.add(path);
      addNotification(t('subjectRecap.parcellationLabelCap'), 'warning');
    }
    const labels = asegLabelsRef.current[path] ?? [];
    (vol as any).__meridianLabelColors = new Map(labels.map(id => [id, focusFadedRgb(path, id, getLabelInfo(id).rgb)]));
    const src = backup.img;
    const img = vol.img as Float32Array;
    for (let i = 0; i < img.length; i++) {
      const v = src[i];
      img[i] = v === 0 ? 0 : (seqOf.get(v) ?? 0);
    }
    markCineVolumeDirty(nv, vol);
    applyAsegMainCmap(path, cmapName, cmap);
  };

  // One update often renders a stale composite right after a LUT change; a
  // second pass on the next frame guarantees the new state is on screen.
  const doubleUpdateGL = () => {
    const nv = nvRef.current;
    nv?.updateGLVolume?.();
    requestAnimationFrame(() => {
      const nvNext = nvRef.current;
      if (!nvNext) return;
      nvNext.updateGLVolume?.();
      nvNext.drawScene?.();
    });
  };

  const applyAsegColormapForPath = (path: string) => {
    const nv = nvRef.current;
    const vol = volumeRef.current[path];
    if (!nv || !vol?.img) return;
    const labels = asegLabelsRef.current[path] ?? [];
    if (labels.length === 0) return;
    if (isMainAsegVolume(path)) applyAsegMainRemap(path);
    else applyAsegOverlayLut(path);
    doubleUpdateGL();
  };

  // ── Parcellation label hover (all viewer panes) ───────────────────────────
  // Identification reads the RENDERED pixel under the cursor and matches it
  // against the label palette — immune to NiiVue's internal frac/mm conventions
  // (flips, obliques, transposes), and identical for slice and 3D panes.
  // The highlight brightens only the hovered label's LUT entry, so every other
  // structure stays visible and identifiable while the cursor moves.
  const ensureLiveAsegVol = (nv: any, targetPath: string) => {
    const stored = volumeRef.current[targetPath];
    return stored ? (nv.volumes?.find((v: any) => v === stored || v?.id === stored?.id) ?? stored) : null;
  };

  const pickAsegLabel = (nv: any, cssX: number, cssY: number): { path: string; label: number } | null => {
    const targetPaths = volumeSources
      .map(v => v.path)
      .filter(p => isParcellationLayer(p) && volumeRef.current[p]);
    if (targetPaths.length === 0) return null;

    const c = nv.canvas as HTMLCanvasElement;
    const dpr = c.clientWidth > 0 ? c.width / c.clientWidth : (window.devicePixelRatio || 1);
    const gl = nv.gl;
    if (!gl) return null;
    const bw = gl.drawingBufferWidth;
    const bh = gl.drawingBufferHeight;
    const devX = Math.min(bw - 1, Math.max(0, Math.round(cssX * dpr)));
    const devY = Math.min(bh - 1, Math.max(0, Math.round(cssY * dpr)));

    // Fresh frame — the drawing buffer is cleared after compositing.
    try { nv.drawScene(); } catch { /* best-effort, safe to ignore */ }

    // Sample a 3x3 block centered on the cursor: crosshair lines and thin
    // boundaries can cover the exact pixel, neighbors rescue identification.
    const block = new Uint8Array(9 * 4);
    const ox = Math.min(Math.max(devX - 1, 0), Math.max(0, bw - 3));
    const rowFlipped = bh - 1 - devY;
    const oy = Math.min(Math.max(rowFlipped - 1, 0), Math.max(0, bh - 3));
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.readPixels(ox, oy, 3, 3, gl.RGBA, gl.UNSIGNED_BYTE, block);
    const sx = devX - ox;
    const sy = rowFlipped - oy;

    const tol = 14;
    const near = (a: number[], b: number[]) =>
      Math.abs(a[0] - b[0]) <= tol && Math.abs(a[1] - b[1]) <= tol && Math.abs(a[2] - b[2]) <= tol;

    const hover = lastAsegHoverRef.current;
    const visibleIds = (p: string): number[] => {
      const labels = asegLabelsRef.current[p] ?? [];
      const sel = asegSelectedRef.current[p];
      return sel ? labels.filter(id => sel.has(id)) : labels;
    };

    // Topmost drawn layer first (later volumes composite over earlier ones).
    const order: string[] = [];
    for (const v of nv.volumes ?? []) {
      const match = targetPaths.find(p => {
        const stored = volumeRef.current[p] as any;
        return stored && (v === stored || v?.id === stored.id);
      });
      if (match) order.unshift(match); // later volumes draw on top
    }

    let fallback: { path: string; label: number } | null = null;
    let fallbackDist = Infinity;
    const matchColor = (pr: number, pg: number, pb: number): { path: string; label: number } | null => {
      let localBest: { path: string; label: number } | null = null;
      let localBestD = Infinity;
      for (const p of order) {
        const vis = visibleIds(p);
        // If currently highlighting this layer, the hovered entry renders
        // brightened — recognize it first.
        if (hover && hover.path === p && vis.includes(hover.label)) {
          const hot = getLabelInfo(hover.label).rgb.map(ch => Math.min(255, Math.round(ch + (255 - ch) * 0.6)));
          if (near(hot, [pr, pg, pb])) return { path: p, label: hover.label };
        }
        for (const id of vis) {
          const rgb = getLabelInfo(id).rgb;
          const d = Math.abs(rgb[0] - pr) + Math.abs(rgb[1] - pg) + Math.abs(rgb[2] - pb);
          if (d <= tol) return { path: p, label: id };
          if (d < localBestD) { localBestD = d; localBest = { path: p, label: id }; }
        }
      }
      if (localBestD < fallbackDist) { fallbackDist = localBestD; fallback = localBest; }
      return null;
    };

    // Center first, then 4-adjacent, then corners
    const SAMPLES = [[1, 1], [0, 1], [2, 1], [1, 0], [1, 2], [0, 0], [2, 2], [0, 2], [2, 0]];
    for (const [oxi, oyi] of SAMPLES) {
      const bx = sx + (oxi - 1);
      const by = sy + (oyi - 1);
      if (bx < 0 || by < 0 || bx > 2 || by > 2) continue;
      const i = (by * 3 + bx) * 4;
      if (block[i + 3] === 0) continue;
      const hit = matchColor(block[i], block[i + 1], block[i + 2]);
      if (hit) return hit;
    }
    // No exact match (e.g., mild blending): fall back to the closest palette color.
    return fallback && fallbackDist <= 120 ? fallback : null;
  };

  // Brighten (or restore) one label's entry in the overlay's label LUT. All
  // other structures keep their colors, so identification keeps working.
  const tintAsegLabel = (path: string, id: number, on: boolean) => {
    const nv = nvRef.current;
    if (!nv) return;
    const vol = ensureLiveAsegVol(nv, path);
    // Preferred: label-LUT path (overlay volumes)
    const cl = vol?.colormapLabel;
    if (cl?.lut && typeof cl.min === 'number') {
      const slot = ((vol as any).__meridianLabelSlot as ReadonlyMap<number, number> | undefined)?.get(id) ?? id;
      const idx = (slot - cl.min) * 4;
      if (idx < 0 || idx + 2 >= cl.lut.length) return;
      const raw = getLabelInfo(id).rgb;
      const c = focusFadedRgb(path, id, raw);
      const v = on
        ? [Math.min(255, Math.round(raw[0] + (255 - raw[0]) * 0.6)), Math.min(255, Math.round(raw[1] + (255 - raw[1]) * 0.6)), Math.min(255, Math.round(raw[2] + (255 - raw[2]) * 0.6))]
        : c;
      try {
        cl.lut[idx] = v[0];
        cl.lut[idx + 1] = v[1];
        cl.lut[idx + 2] = v[2];
        nv.updateGLVolume();
      } catch { /* best-effort, safe to ignore */ }
      return;
    }
    // Main-volume remap path has no label LUT — rebuild the regular colormap
    // with the hovered entry brightened instead.
    if (isMainAsegVolume(path)) {
      const { cmapName, cmap } = buildAsegMainCmap(path, on ? id : undefined);
      applyAsegMainCmap(path, cmapName, cmap);
      nv.updateGLVolume();
    }
  };

  const updateAsegHover = (hit: { path: string; label: number } | null) => {
    const prev = lastAsegHoverRef.current;
    if (prev?.path === hit?.path && prev?.label === hit?.label) return;
    lastAsegHoverRef.current = hit;
    if (prev) tintAsegLabel(prev.path, prev.label, false);
    if (hit) {
      tintAsegLabel(hit.path, hit.label, true);
      tooltipRef.current?.setLabel(getLabelInfo(hit.label).name);
    } else {
      tooltipRef.current?.setLabel(null);
    }
  };

  // Focus a label (or clear it): only the LUT colours change (faded toward the background),
  // never alpha or voxels, so hidden labels stay hidden.
  const setLabelFocus = (next: LabelFocus | null) => {
    const prev = labelFocusRef.current;
    if (prev?.path === next?.path && prev?.id === next?.id) return;
    labelFocusRef.current = next;
    setLabelFocusState(next);
    if (next) setTractFocus(null);
    refreshFocusLut([prev?.path, next?.path]);
    glassSurfaces.refresh();
  };
  const refreshFocusLut = (paths: Array<string | undefined>) => {
    for (const path of new Set(paths)) {
      if (!path || !volumeRef.current[path]) continue;
      if (isMainAsegVolume(path)) {
        const { cmapName, cmap } = buildAsegMainCmap(path);
        applyAsegMainCmap(path, cmapName, cmap);
      } else {
        applyAsegOverlayLut(path);
      }
    }
    doubleUpdateGL();
  };
  // Theme switch while a label is focused: faded colours follow the new background
  // (the raw label colours stay the source of truth). The tract effect below also depends on isDarkTheme.
  useEffect(() => {
    if (labelFocusRef.current) refreshFocusLut([labelFocusRef.current.path]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isDarkTheme]);
  const clearFocus = () => { setLabelFocus(null); setTractFocus(null); };
  const clearFocusRef = useRef(clearFocus);
  clearFocusRef.current = clearFocus;
  const focusClickRef = useRef<{ click: (x: number, y: number) => void; dbl: (x: number, y: number) => void }>(
    { click: () => {}, dbl: () => {} });
  focusClickRef.current = {
    click: (x, y) => {
      const nv = nvRef.current;
      if (!nv) return;
      const dpr = (nv.uiData?.dpr ?? window.devicePixelRatio ?? 1) as number;
      if (typeof nv.inRenderTile !== 'function' || nv.inRenderTile(x * dpr, y * dpr) === -1) return;
      let hit: { path: string; label: number } | null = null;
      try { hit = pickAsegLabel(nv, x, y); } catch { /* never break pointer handling */ }
      if (hit) {
        setLabelFocus({ path: hit.path, id: hit.label, name: getLabelInfo(hit.label).name });
        setInspectCat('structures');
        setInspectedStruct(structKey(hit.path, hit.label));
      }
    },
    dbl: (x, y) => {
      const nv = nvRef.current;
      let hit = null;
      try { hit = nv ? pickAsegLabel(nv, x, y) : null; } catch { /* treat as empty */ }
      if (!hit) clearFocus();
    },
  };
  focusGuardRef.current = {
    toolActive: roiMode || resection.enabled || tractEditor.editMode || drawTool !== 'none' || wandEraseArmed,
    popoverOpen: activeToolbox !== null || labelPickerOpen || openColormapDropdown !== null || colorPickerAnchor !== null || deleteConfirmTract !== null
      || !!document.querySelector('.view-dock [aria-expanded="true"]'),
  };
  const anyFocus = !!(labelFocus || tractFocus);
  const anyFocusRef = useRef(false);
  anyFocusRef.current = anyFocus;
  useEffect(() => {
    const canvas = viewerNv?.canvas as HTMLElement | undefined;
    if (!canvas) return;
    const offClicks = bindCanvasFocusClicks(canvas, {
      toolActive: () => focusGuardRef.current.toolActive,
      onClick: (x, y) => focusClickRef.current.click(x, y),
      onDoubleClick: (x, y) => focusClickRef.current.dbl(x, y),
    });
    const offEsc = bindEscapeClear(document, {
      isActive: () => anyFocusRef.current,
      popoverOpen: () => focusGuardRef.current.popoverOpen,
      clear: () => clearFocusRef.current(),
    });
    return () => { offClicks(); offEsc(); };
  }, [viewerNv]);
  // Tract focus: fade every other loaded tract, restoring exact opacities on clear.
  useEffect(() => {
    const nv = nvRef.current;
    if (tractFocus && (!selectedTracts.has(tractFocus) || hiddenTracts.has(tractFocus))) { setTractFocus(null); return; }
    // Fibres ignore mesh opacity in NiiVue 0.69: fade by blending colour toward the background.
    applyTractFocus(meshOverlayMap, tractFocus, tractFocusSavedRef.current, nv?.opts?.backColor ?? [1, 1, 1, 1], paintFibers, ghostPaths);
    nv?.drawScene?.();
  }, [tractFocus, meshOverlayMap, selectedTracts, hiddenTracts, isDarkTheme, ghostPaths, tractColorMap, directionalTracts]);

  // Resection mode suppresses 3D tooltips/hover highlights; clear any active
  // ones the moment it turns on.
  const resectionEnabledRef = useRef(false);
  // True while resection is enabled or any voxel has been carved: depth
  // proxies are static isosurfaces of the ORIGINAL files, so they must not
  // exist then (they would leave an invisible cast occluding tracts).
  // Toast dedupe / retry guards, all reset on subject change.
  const failedTractsRef = useRef<Set<string>>(new Set());
  const warnedWarpRef = useRef<Set<string>>(new Set());
  const warnedLabelCapRef = useRef<Set<string>>(new Set());
  const backgroundPathRef = useRef<string | null>(null);
  const [meshMapsVersion, setMeshMapsVersion] = useState(0);
  const bumpMeshMaps = () => setMeshMapsVersion(v => v + 1);
  useEffect(() => {
    backgroundPathRef.current = volumeSources[0]?.path ?? firstAnatVolume;
  }, [volumeSources, firstAnatVolume]);
  useEffect(() => {
    failedTractsRef.current = new Set();
    warnedWarpRef.current = new Set();
    warnedLabelCapRef.current = new Set();
    viewerLoadSeqRef.current += 1;
  }, [subject]);
  useEffect(() => {
    resectionEnabledRef.current = resection.enabled;
    if (resection.enabled) {
      if (lastAsegHoverRef.current) updateAsegHover(null);
      tooltipRef.current?.setPos(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resection.enabled]);

  // Scan + render a freshly loaded parcellation layer in FreeSurfer colors,
  const prepareAsegImageBeforeAdd = (path: string, image: any) => {
    if (!isParcellationLayer(path) || !image?.img) return;
    delete asegBackupRef.current[path];
    classifyVolume(image);
    volumeRef.current[path] = image;
    captureAsegBackup(path, image);
    if (!asegLabelsRef.current[path]) scanAsegLabels(path, image);
    if (nvRef.current?.volumes?.length) applyAsegOverlayLut(path);
  };

  // re-applying any previously stored label selection.
  const setupAsegLayer = (path: string) => {
    if (!isParcellationLayer(path)) return;
    if (labelFocusRef.current?.path === path) { labelFocusRef.current = null; setLabelFocusState(null); }
    const vol = volumeRef.current[path];
    if (!vol?.img) return;
    classifyVolume(vol);
    captureAsegBackup(path, vol);
    if (!asegLabelsRef.current[path]) scanAsegLabels(path);
    applyAsegColormapForPath(path);
  };

  // Drop everything for an explicitly removed layer (backup, scan, selection).
  const clearAsegState = (path: string) => {
    if (labelFocusRef.current?.path === path) { labelFocusRef.current = null; setLabelFocusState(null); }
    delete asegBackupRef.current[path];
    delete asegLabelsRef.current[path];
    delete asegSelectedRef.current[path];
    setAsegLabels(prev => {
      if (!(path in prev)) return prev;
      const next = { ...prev };
      delete next[path];
      return next;
    });
    setAsegSelected(prev => {
      if (!(path in prev)) return prev;
      const next = { ...prev };
      delete next[path];
      return next;
    });
    setLabelFilter('');
  };

  const updateAsegSelection = (path: string, next: Set<number>) => {
    // Hiding the focused label ends the focus (callers re-apply the LUT right after).
    const f = labelFocusRef.current;
    if (f && f.path === path && !next.has(f.id)) { labelFocusRef.current = null; setLabelFocusState(null); }
    asegSelectedRef.current[path] = next;
    setAsegSelected(prev => ({ ...prev, [path]: next }));
    glassSurfaces.refresh();
  };

  const toggleAsegLabel = (path: string, id: number) => {
    const current = asegSelectedRef.current[path] ?? new Set(asegLabelsRef.current[path] ?? []);
    const next = new Set(current);
    if (next.has(id)) next.delete(id); else next.add(id);
    updateAsegSelection(path, next);
    applyAsegColormapForPath(path);
  };

  const setAllAsegLabels = (path: string, visible: boolean) => {
    updateAsegSelection(path, visible ? new Set(asegLabelsRef.current[path] ?? []) : new Set());
    applyAsegColormapForPath(path);
  };

  const toggleLabelPicker = (path: string) => {
    const open = !labelPickerOpen;
    setLabelPickerOpen(open);
    if (open && !asegLabelsRef.current[path]) {
      const found = scanAsegLabels(path);
      if (found && found.length > 0) applyAsegColormapForPath(path);
    }
  };

  const revealFileInTree = useCallback((path: string, sourceTree?: TreeNode | null) => {
    setActiveFile(path);
    setLayerOpacity(prev => ({ ...prev, [path]: prev[path] ?? (path.toLowerCase().includes('lesion') ? 0.6 : 1.0) }));
  }, []);

  const removeMeshFromNiivue = useCallback((meshObj: any) => {
    const nv = nvRef.current;
    if (!nv || !meshObj) return;
    try {
      if (typeof nv.removeMesh === 'function') {
        nv.removeMesh(meshObj);
      } else if (nv.meshes) {
        nv.meshes = nv.meshes.filter((m: any) => m !== meshObj && m.id !== meshObj.id);
      }
    } catch {
      if (nv.meshes) nv.meshes = nv.meshes.filter((m: any) => m !== meshObj && m.id !== meshObj.id);
    }
  }, []);

  const removeVolumeFromNiivue = useCallback((volumeObj: any) => {
    const nv = nvRef.current;
    if (!nv || !volumeObj) return;
    try {
      if (typeof nv.removeVolume === 'function') {
        nv.removeVolume(volumeObj);
      } else if (nv.volumes) {
        nv.volumes = nv.volumes.filter((v: any) => v !== volumeObj && v.id !== volumeObj.id);
      }
    } catch {
      if (nv.volumes) nv.volumes = nv.volumes.filter((v: any) => v !== volumeObj && v.id !== volumeObj.id);
    }
    // NiiVue bug: when the last overlay is removed, the overlay GPU texture
    // retains stale data from the previous overlay. The 3D renderer always
    // samples this texture, so the removed overlay re-appears as a ghost.
    // Fix: if no overlays remain, reinitialize the overlay texture to a tiny
    // empty 2×2×2 cube (same as NiiVue does at GL init).
    if (nv.volumes && nv.volumes.length <= 1 && typeof nv.rgbaTex === 'function') {
      try {
        // TEXTURE2_OVERLAY_VOL = gl.TEXTURE2 (33986)
        nv.overlayTexture = nv.rgbaTex(nv.overlayTexture, 33986, [2, 2, 2, 2], true);
        nv.overlayTextureID = nv.overlayTexture;
      } catch { /* non-fatal */ }
    }
    // Removing the bottom layer must not leave a label/RGB layer as the background while others remain.
    if (nv.volumes && nv.volumes.length > 1 && !isBackgroundCapable(nv.volumes[0]) && nv.volumes.some((v: any) => isBackgroundCapable(v))) {
      reorderVolumesToMatchOrder();
    }
  }, [reorderVolumesToMatchOrder]);

  // Apply a color to a single mesh
  const applyMeshColor = (meshObj: any, color: [number, number, number, number]) => {
    forgetFocusLook(meshObj);
    paintFibers(meshObj, { fiberColor: 'fixed', rgba255: new Uint8Array(color) });
  };
  const paintFibers = (meshObj: any, look: { fiberColor: string; rgba255: Uint8Array }) => {
    const nv = nvRef.current;
    if (!nv || !meshObj) return;
    try {
      // For fiber tracts, 'fixed' mode reads from rgba255 on the mesh object itself
      meshObj.fiberColor = look.fiberColor;
      meshObj.rgba255 = look.rgba255;
      // updateMesh rebuilds per-vertex colors from rgba255 and dispatches to
      // updateFibers for tracts. Every NVMesh has updateFibers, but it is a
      // no-op on triangle meshes (nii2mesh masks, network parcellations).
      const gl = nv.gl ?? nv.canvas?.getContext?.('webgl2');
      if (gl && typeof meshObj.updateMesh === 'function') {
        meshObj.updateMesh(gl);
      } else if (gl && typeof meshObj.updateFibers === 'function') {
        meshObj.updateFibers(gl);
      }
      // Depth is handled by the shared 3D depth buffer.
      ensureTractDepth(meshObj);
    } catch (e) {
      // Ignore stale ID errors
    }
  };

  // Apply independent low/high intensity thresholds to the *currently selected* volume/layer.
  // cal_min → transparent below (colormapType 2 = ZERO_TO_MAX_TRANSLUCENT_BELOW_MIN)
  // cal_max → clips above; standard windowing behaviour in the NiiVue volume shader.
  // Each layer keeps its own low/high and intensity range so switching selection restores its windowing.
  const getActiveVolumeForContrast = useCallback((): { vol: any; path: string } | null => {
    const nv = nvRef.current;
    if (!nv?.volumes || nv.volumes.length === 0) return null;
    const activePath = activeFileRef.current;
    if (activePath && volumeRef.current[activePath]) {
      const stored = volumeRef.current[activePath];
      const live = (nv.volumes as any[]).find((v: any) => v === stored || v?.id === stored?.id) ?? stored;
      if (live) return { vol: live, path: activePath };
    }
    return null;
  }, []);

  const applyVolumeThreshold = useCallback((low: number, high: number, targetPath?: string) => {
    const nv = nvRef.current;
    if (!nv?.volumes || nv.volumes.length === 0) return;
    let vol: any | null = null;
    let path: string | null = targetPath ?? null;
    if (path && volumeRef.current[path]) {
      const stored = volumeRef.current[path];
      vol = (nv.volumes as any[]).find((v: any) => v === stored || v?.id === stored?.id) ?? stored;
    } else {
      const active = getActiveVolumeForContrast();
      if (active) { vol = active.vol; path = active.path; }
      else return;
    }
    if (!vol || !path) return;
    if (isParcellationLayer(path) || (vol as any).colormapLabel || isRgbVolume(vol)) return;
    // Per-volume intensity range (cached on first use)
    if (!volRangeMapRef.current[path]) {
      const { min, max } = volumeRange(vol, () => { try { return volumeStats(vol); } catch { return null; } });
      volRangeMapRef.current[path] = { min, max };
      // Keep legacy ref in sync for compat
      volRangeRef.current = { min, max };
    }
    const { min, max } = volRangeMapRef.current[path];
    const range = max - min || 1;
    vol.cal_min = min + low  * range;
    vol.cal_max = min + high * range;
    (vol as any).colormapType = 2; // transparent below cal_min
    // Persist per-volume windowing
    contrastMapRef.current[path] = { low, high };
    try { nv.updateGLVolume(); } catch { /* best-effort, safe to ignore */ }
    try { nv.drawScene?.(); } catch { /* best-effort, safe to ignore */ }
  }, [getActiveVolumeForContrast]);

  // When sliders change, apply to the active layer only
  useEffect(() => {
    const active = getActiveVolumeForContrast();
    if (!active) return;
    applyVolumeThreshold(thresholdLow, thresholdHigh, active.path);
  }, [thresholdLow, thresholdHigh, applyVolumeThreshold, getActiveVolumeForContrast]);

  // When selection changes, restore that layer's windowing into the sliders
  useEffect(() => {
    const path = activeFile;
    if (!path || !volumeRef.current[path]) return;
    const stored = contrastMapRef.current[path];
    if (stored) {
      // Avoid feedback loop if already correct
      if (stored.low !== thresholdLow) setThresholdLow(stored.low);
      if (stored.high !== thresholdHigh) setThresholdHigh(stored.high);
    } else {
      // First time selecting this layer – initialize from its current cal or defaults
      const nv = nvRef.current;
      const vol = volumeRef.current[path];
      const live = nv?.volumes ? (nv.volumes as any[]).find((v: any) => v === vol || v?.id === vol?.id) ?? vol : vol;
      if (live) {
        const range = volRangeMapRef.current[path];
        if (range) {
          const low = range.max !== range.min ? (live.cal_min - range.min) / (range.max - range.min) : 0;
          const high = range.max !== range.min ? (live.cal_max - range.min) / (range.max - range.min) : 1;
          const clampedLow = Math.max(0, Math.min(1, low));
          const clampedHigh = Math.max(0, Math.min(1, high));
          contrastMapRef.current[path] = { low: clampedLow, high: clampedHigh };
          setThresholdLow(clampedLow);
          setThresholdHigh(clampedHigh);
        } else {
          // No range yet – will be created on next apply, use defaults
          contrastMapRef.current[path] = { low: 0, high: 1 };
          setThresholdLow(0);
          setThresholdHigh(1);
        }
      }
    }
  }, [activeFile]);

  // Peeling depth: zero voxels whose surface-distance is below the slider threshold,
  // so the peel follows actual tissue geometry rather than a geometric sphere.
  // Distance map is precomputed once via 6-connected chamfer DT (forward + backward pass).
  const peelOriginalDataRef = useRef<Float32Array | null>(null);
  const peelDistMapRef      = useRef<Float32Array | null>(null);

  const restorePeelData = useCallback(() => {
    const nv = nvRef.current;
    if (!nv?.volumes?.[0] || !peelOriginalDataRef.current) return;
    const img = nv.volumes[0].img as Float32Array | null;
    if (img && img.length === peelOriginalDataRef.current.length) img.set(peelOriginalDataRef.current);
    markCineVolumeDirty(nv, nv.volumes[0]);
    peelOriginalDataRef.current = null;
    peelDistMapRef.current      = null;
    try { (nv as any).updateGLVolume?.(); } catch { /* non-critical */ }
  }, []);

  // 6-connected chamfer DT: returns normalized [0,1] depth per voxel.
  // 0 = background or surface, 1 = deepest point from any surface.
  const buildDistMap = useCallback((orig: Float32Array, dx: number, dy: number, dz: number): Float32Array => {
    const n  = dx * dy * dz;
    const sl = dx * dy;          // slice stride
    const INF = n + 1;
    const dist = new Float32Array(n);

    // Init: foreground gets INF, background stays 0
    for (let i = 0; i < n; i++) dist[i] = orig[i] > 0 ? INF : 0;

    // Forward pass (x,y,z increasing) — 3 face neighbors
    for (let z = 0; z < dz; z++) {
      for (let y = 0; y < dy; y++) {
        for (let x = 0; x < dx; x++) {
          const i = x + y * dx + z * sl;
          if (dist[i] === 0) continue;
          let d = dist[i];
          if (x > 0)  d = Math.min(d, dist[i - 1]  + 1);
          if (y > 0)  d = Math.min(d, dist[i - dx]  + 1);
          if (z > 0)  d = Math.min(d, dist[i - sl]  + 1);
          dist[i] = d;
        }
      }
    }

    // Backward pass (x,y,z decreasing) — 3 face neighbors; track max
    let maxD = 0;
    for (let z = dz - 1; z >= 0; z--) {
      for (let y = dy - 1; y >= 0; y--) {
        for (let x = dx - 1; x >= 0; x--) {
          const i = x + y * dx + z * sl;
          if (dist[i] === 0) continue;
          let d = dist[i];
          if (x < dx - 1) d = Math.min(d, dist[i + 1]  + 1);
          if (y < dy - 1) d = Math.min(d, dist[i + dx]  + 1);
          if (z < dz - 1) d = Math.min(d, dist[i + sl]  + 1);
          dist[i] = d;
          if (d > maxD) maxD = d;
        }
      }
    }

    // Normalize foreground to (0, 1]
    if (maxD > 0) for (let i = 0; i < n; i++) if (dist[i] > 0) dist[i] /= maxD;
    return dist;
  }, []);

  const applyPeelDepth = useCallback((depth: number) => {
    const nv = nvRef.current;
    if (!nv?.volumes?.[0]) return;
    const vol = nv.volumes[0];
    const img = vol.img as Float32Array | null;
    if (!img) return;

    if (depth <= 0) { restorePeelData(); return; }

    // First call: save original + precompute distance map
    if (!peelOriginalDataRef.current) {
      peelOriginalDataRef.current = new Float32Array(img);
      const dx = vol.dims[1], dy = vol.dims[2], dz = vol.dims[3];
      peelDistMapRef.current = buildDistMap(peelOriginalDataRef.current, dx, dy, dz);
    }

    const orig    = peelOriginalDataRef.current;
    const distMap = peelDistMapRef.current!;
    // Show voxels with normalized depth >= depth (deeper voxels remain as we peel more).
    for (let i = 0; i < img.length; i++) {
      img[i] = distMap[i] >= depth ? orig[i] : 0;
    }
    markCineVolumeDirty(nv, vol);

    try { (nv as any).updateGLVolume?.(); } catch { /* non-critical */ }
    try { (nv as any).drawScene?.(); } catch { /* non-critical */ }
  }, [buildDistMap, restorePeelData]);

  // When the peeling toolbox is closed: restore original volume data.
  useEffect(() => {
    if (activeToolbox !== 'peel') restorePeelData();
  }, [activeToolbox, restorePeelData]);

  // Reset peel when main volume changes.
  useEffect(() => {
    restorePeelData();
    setPeelDepth(0);
    setActiveToolbox(prev => (prev === 'peel' ? null : prev));
  }, [firstAnatVolume, restorePeelData]);

  // Every overlay and mesh uses the shared depth buffer. The raycaster makes
  // only a faded anatomical background see-through; no X-ray redraw may paint
  // geometry over a closer lesion, network, surface, or tract.
  const syncMeshXRay = useCallback(() => {
    const nv = nvRef.current;
    if (!nv) return;
    ensureViewerDepthPatches(nv);
    if (nv.opts.meshXRay !== 0) {
      nv.opts.meshXRay = 0;
      nv.drawScene?.();
    }
  }, []);

  useEffect(() => {
    syncMeshXRay();
  }, [syncMeshXRay]);

  // Stable mousemove handler installed once on the canvas
  const onCanvasMouseMove = useCallback((event: MouseEvent) => {
    const nv = nvRef.current;
    if (!nv || !nv.canvas) return;
    // Skip hover picking while any button is held (rotate/pan/scroll-drag):
    // pickAsegLabel forces an extra drawScene + readPixels stall per pick.
    if (event.buttons !== 0) return;

    const rect = nv.canvas.getBoundingClientRect();
    const mouseX = event.clientX - rect.left;
    const mouseY = event.clientY - rect.top;

    // 3D tract hover/highlight/tooltip removed: the per-move projection of every
    // streamline was expensive and the recoloring was distracting. Only the
    // parcellation label hover remains.

    // Resection mode: suppress parcellation hover too
    if (resectionEnabledRef.current) {
      updateAsegHover(null);
      tooltipRef.current?.setPos(null);
      return;
    }

    // Parcellation label hover in any pane (rendered-color identification)
    const now = performance.now();
    if (now - asegPickTsRef.current >= 40) {
      asegPickTsRef.current = now;
      let asegHit: { path: string; label: number } | null = null;
      try {
        asegHit = pickAsegLabel(nv, mouseX, mouseY);
      } catch { /* never break pointer handling */ }
      updateAsegHover(asegHit);
      tooltipRef.current?.setPos(asegHit ? { x: mouseX, y: mouseY } : null);
    } else if (!lastAsegHoverRef.current) {
      tooltipRef.current?.setPos(null);
    }
  }, []);

  const onCanvasMouseLeave = useCallback(() => {
    updateAsegHover(null);
    tooltipRef.current?.setPos(null);
  }, []);

  // Intercept scroll on the 3D render tile to bypass NiiVue's [0.5, 2] zoom clamp (no upper limit).
  const onCanvasWheel = useCallback((e: WheelEvent) => {
    const nv = nvRef.current;
    const canvas = canvasRef.current;
    if (!nv || !canvas) return;
    const rect = canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const dpr = (nv.uiData?.dpr ?? window.devicePixelRatio ?? 1) as number;
    if (typeof nv.inRenderTile === 'function' && nv.inRenderTile(x * dpr, y * dpr) !== -1) {
      // Proportional to the wheel delta, centred on the pivot, effectively unlimited (lib/viewerDepth endoscope).
      const newScale = nextZoomScale((nv.volScaleMultiplier as number) ?? 1, e.deltaY, e.deltaMode);
      desiredScaleRef.current = newScale;
      nv.setScale(newScale);
      e.stopPropagation();
      e.preventDefault();
    }
  }, []);

  const collectTractFilesFromTree = useCallback((node: TreeNode | null): { name: string; path: string }[] => {
    const tracts: { name: string; path: string }[] = [];
    const walk = (item: TreeNode | null) => {
      if (!item) return;
      if (item.type === 'file') {
        const lowerName = item.name.toLowerCase();
        const lowerPath = item.path.replace(/\\/g, '/').toLowerCase();
        if ((lowerName.endsWith('.tck') || lowerName.endsWith('.trk')) && lowerPath.includes('processed/tracts/')) {
          tracts.push({ name: item.name, path: item.path });
        }
        return;
      }
      item.children?.forEach(walk);
    };
    walk(node);

    const byBase = new Map<string, { name: string; path: string }>();
    tracts.forEach(tract => {
      const baseName = tract.name.replace(/\.(tck|trk)$/i, '');
      const existing = byBase.get(baseName);
      if (!existing || (tract.name.toLowerCase().endsWith('.tck') && existing.name.toLowerCase().endsWith('.trk'))) {
        byBase.set(baseName, tract);
      }
    });
    return Array.from(byBase.values()).sort((a, b) => a.name.localeCompare(b.name));
  }, []);

  // Live subject, for dropping responses that arrive after a subject switch.
  const liveSubjectRef = useRef(subject);
  liveSubjectRef.current = subject;

  const refreshTractFiles = useCallback(async () => {
    const forSubject = subject;
    const isStale = () => liveSubjectRef.current !== forSubject;
    setIsRefreshingTracts(true);
    setTractFilesError(null);
    try {
      const resp = await axios.get(`${API}/subjects/${subject}/tract-files`);
      if (isStale()) return;
      if (Array.isArray(resp.data?.tracts)) {
        tractFilesLoadedRef.current = true;
        setTractFiles(resp.data.tracts);
        setIsRefreshingTracts(false);
        return;
      }
    } catch (e: any) {
      if (isStale()) return;
      // Fallback to tree; keep error for fallback path
      if (e?.response?.status === 404) {
        // No tracts yet — not an error, just empty
        tractFilesLoadedRef.current = true;
        setTractFiles([]);
        setIsRefreshingTracts(false);
        return;
      }
    }
    try {
      const resp = await axios.get(`${API}/subjects/${subject}/nifti-tree`, { timeout: 8000 });
      if (isStale()) return;
      tractFilesLoadedRef.current = true;
      setTractFiles(collectTractFilesFromTree(resp.data));
      setTractFilesError(null);
    } catch (e: any) {
      if (isStale()) return;
      const msg = t('subjectRecap.tractsLoadFailed', { error: getApiErrorMessage(e) });
      console.error('Failed to load tracts:', e);
      setTractFiles([]);
      setTractFilesError(msg);
      // Hardened: surface error via inline banner, not just silent empty, but don't spam on initial mount
      if (tractFilesRef.current.length > 0) addNotification(msg, 'error', 5000);
    } finally {
      if (!isStale()) setIsRefreshingTracts(false);
    }
  }, [collectTractFilesFromTree, subject, addNotification, t]);

  const loadResectionPlans = useCallback(async () => {
    if (!subject) return;
    const forSubject = subject;
    try {
      const resp = await axios.get(`${API}/subjects/${subject}/resection-plans`);
      if (liveSubjectRef.current !== forSubject) return;
      if (Array.isArray(resp.data)) setResectionPlans(resp.data as ResectionPlan[]);
      else {
        console.warn('resection-plans: unexpected reply', resp.data);
        addNotification(t('subjectRecap.planLoadFailed', { error: 'unexpected reply' }), 'error');
      }
    } catch (e) {
      // non-fatal: plans folder may not exist yet
      console.debug('resection-plans unavailable:', e);
    }
  }, [subject, t, addNotification]);

  const handleSavePlan = useCallback(async (planName: string) => {
    if (!subject) {
      addNotification(t('subjectRecap.loadVolumeBeforeSave'), 'warning');
      return;
    }
    const nv = nvRef.current;
    if (!nv?.volumes?.[0]) {
      addNotification(t('subjectRecap.noAnatomyLoaded'), 'warning');
      return;
    }
    // Collect every layer with a non-empty mask. Primary = most voxels.
    // (Brush carves all loaded volumes at once; wand-erase carves the seed
    // layer or all same-grid visible layers — either way the save reflects
    // what is actually hidden, keyed by layer path instead of volumes[0].)
    const countMask = (mask: Uint8Array): number => {
      let n = 0;
      for (let i = 0; i < mask.length; i++) if (mask[i]) n++;
      return n;
    };
    const candidates: { path: string; model: any; count: number }[] = [];
    const seen = new Set<unknown>();
    const consider = (path: string | null | undefined) => {
      if (!path || candidates.some((c) => c.path === path)) return;
      const nvVol = volumeRef.current[path];
      if (!nvVol) return;
      const m = resection.getModelForVolume(nvVol);
      if (!m || seen.has(m)) return;
      seen.add(m);
      const n = countMask(m.mask as Uint8Array);
      if (n > 0) candidates.push({ path, model: m, count: n });
    };
    if (firstAnatVolume) consider(firstAnatVolume);
    for (const s of volumeSources) consider(s.path);
    if (candidates.length === 0) {
      const legacy = resection.getFirstModel();
      if (legacy && firstAnatVolume) {
        const n = countMask(legacy.mask as Uint8Array);
        if (n > 0) candidates.push({ path: firstAnatVolume, model: legacy, count: n });
      }
    }
    if (candidates.length === 0) {
      addNotification(t('subjectRecap.nothingCarved'), 'warning');
      return;
    }
    candidates.sort((a, b) => b.count - a.count);
    const primary = candidates[0];
    const dims = primary.model.vol.dims;
    const sameGrid = (d: { nx: number; ny: number; nz: number }) =>
      d.nx === dims.nx && d.ny === dims.ny && d.nz === dims.nz;
    const appliedPaths = candidates.filter((c) => sameGrid(c.model.vol.dims)).map((c) => c.path);

    setSavingPlan(planName);
    try {
      const { serializeHistory, maskToBlob } = await import('./resection');
      const historyPayload = serializeHistory(primary.model, planName, primary.path, { appliedPaths });
      const formData = new FormData();
      formData.append('name', planName);
      formData.append('mask', maskToBlob(primary.model.mask), 'mask.bin');
      formData.append('ref_volume', primary.path);
      formData.append('draw_dims', JSON.stringify([dims.nx, dims.ny, dims.nz]));
      formData.append('history', new Blob([JSON.stringify(historyPayload)], { type: 'application/json' }), 'history.json');

      const resp = await axios.post(
        apiUrl(`/subjects/${subject}/save-resection-plan`),
        formData,
        { headers: { 'Content-Type': 'multipart/form-data' } },
      );
      const saved: ResectionPlan = {
        name: resp.data.name,
        maskPath: resp.data.maskPath,
        historyPath: resp.data.historyPath,
        volumePath: primary.path,
        appliedPaths,
      };
      setResectionPlans((prev) => {
        const oldName = editingPlanName?.old;
        const filtered = prev.filter((p) => p.name !== saved.name && p.name !== oldName);
        return [...filtered, saved];
      });
      if (pendingNewPlan && pendingNewPlan.name === planName) {
        setPendingNewPlan(null);
      }
      setActivePlanName(saved.name);
      setSelectedPlanName(saved.name);
      setEditingPlanName(null);
      addNotification(t('subjectRecap.planSaved', { name: saved.name }), 'success');
    } catch (err) {
      console.error('Failed to save plan:', err);
      addNotification(t('subjectRecap.planSaveFailed', { error: getApiErrorMessage(err) }), 'error');
    } finally {
      setSavingPlan(null);
    }
  }, [subject, firstAnatVolume, volumeSources, nvRef, resection, pendingNewPlan, addNotification, editingPlanName, t]);

  const handleLoadPlan = useCallback(async (plan: ResectionPlan) => {
    const nv = nvRef.current;
    if (!nv?.volumes?.[0] || !subject) {
      addNotification(t('subjectRecap.loadVolumeBeforeActivate'), 'warning');
      return;
    }

    try {
      const { VolumeResectionModel, wrapVolume, applyHistoryToModel } = await import('./resection');

      // Fetch flat RAS mask from backend
      const maskResp = await fetch(
        apiUrl(`/subjects/${subject}/resection-plans/${encodeURIComponent(plan.name)}/mask-ras`),
      );
      if (!maskResp.ok) throw new Error(`mask fetch failed: ${maskResp.status}`);
      const maskBuffer = await maskResp.arrayBuffer();
      const maskRas = new Uint8Array(maskBuffer);

      // Fetch history JSON from backend
      const histResp = await fetch(
        apiUrl(`/subjects/${subject}/resection-plans/${encodeURIComponent(plan.name)}/history`),
      );
      const historyPayload = histResp.ok ? await histResp.json() : null;
      const savedPath: string | undefined = historyPayload?.volumePath || plan.volumePath;
      const savedDims = historyPayload?.volumeDims as { nx: number; ny: number; nz: number } | undefined;

      // Volume mismatch warning (non-blocking)
      if (firstAnatVolume && savedPath && savedPath !== firstAnatVolume) {
        addNotification(
          t('subjectRecap.resectionPlanVolumeMismatch', {
            defaultValue: 'Plan was saved with a different volume — geometry may not align',
          }),
          'warning',
        );
      }

      const planModels = new Set<InstanceType<typeof VolumeResectionModel>>();
      const applyToPath = (path: string, withHistory: boolean): boolean => {
        const nvVol = volumeRef.current[path];
        if (!nvVol?.img) return false;
        const idx = (nv.volumes as unknown[]).indexOf(nvVol);
        if (idx < 0) return false;
        const vol = wrapVolume(nv, idx);
        if (!vol) return false;
        const total = vol.dims.nx * vol.dims.ny * vol.dims.nz;
        if (maskRas.length !== total) return false;
        if (savedDims && (vol.dims.nx !== savedDims.nx || vol.dims.ny !== savedDims.ny || vol.dims.nz !== savedDims.nz)) {
          return false;
        }
        const model = new VolumeResectionModel(vol);
        model.applyMask(maskRas);
        if (withHistory && historyPayload) applyHistoryToModel(model, historyPayload);
        resection.loadModelForVolume(nvVol, model);
        planModels.add(model);
        return true;
      };

      // Primary layer: the saved path when loaded, else main, else volumes[0].
      let primaryPath: string | null = null;
      if (savedPath && volumeRef.current[savedPath]?.img) primaryPath = savedPath;
      else if (firstAnatVolume && volumeRef.current[firstAnatVolume]?.img) primaryPath = firstAnatVolume;
      else {
        const v0 = nv.volumes[0];
        const found = Object.entries(volumeRef.current).find(([, v]: [string, any]) => v === v0);
        if (found) primaryPath = found[0];
      }
      if (!primaryPath) throw new Error('No matching layer loaded for this plan');
      if (!applyToPath(primaryPath, true)) {
        throw new Error('Plan geometry does not match the loaded layer');
      }

      // Wand-erase plans may carry the same deletion for sibling layers.
      // Those get the mask (visible carve) without undo history, which only
      // the seed layer's originals can restore exactly.
      let extra = 0;
      const applied: string[] = historyPayload?.appliedPaths ?? plan.appliedPaths ?? [];
      for (const p of applied) {
        if (p === primaryPath) continue;
        if (applyToPath(p, false)) extra++;
      }
      // Layers the plan does not cover must not keep an earlier carve.
      resection.resetExcept(planModels);

      // Inject into controller and enable
      resection.setEnabled(true);
      setActivePlanName(plan.name);
      setPlanDiscardConfirm(null);
      if (extra > 0) {
        addNotification(
          t('subjectRecap.resectionPlanLoadedLayers', {
            defaultValue: `Plan loaded on ${extra + 1} layers`,
            count: extra + 1,
          }) as string,
          'success',
        );
      }
    } catch (err) {
      console.error('Failed to load plan:', err);
      addNotification(t('subjectRecap.planLoadFailed', { error: getApiErrorMessage(err) }), 'error');
    }
  }, [subject, firstAnatVolume, nvRef, resection, addNotification, t]);

  const handleDeletePlan = useCallback(async (planName: string) => {
    if (!subject) return;
    try {
      await axios.delete(`${API}/subjects/${subject}/resection-plans/${encodeURIComponent(planName)}`);
      setResectionPlans((prev) => prev.filter((p) => p.name !== planName));
      if (activePlanName === planName) {
        setActivePlanName(null);
        resection.reset();
      }
      setDeletePlanConfirm(null);
      setSelectedPlanName(prev => (prev === planName ? null : prev));
      addNotification(t('subjectRecap.planDeleted', { name: planName }), 'success');
    } catch (err) {
      console.error('Failed to delete plan:', err);
      addNotification(t('subjectRecap.planDeleteFailed', { error: getApiErrorMessage(err) }), 'error');
    }
  }, [subject, activePlanName, resection, addNotification, t]);

  // ── Wand-erase (wand grow → resection delete) ─────────────────────────────
  // Shared body of the ROI autosave timer: fold the current drawing into the
  // accumulated ROI bitmap and export. MUST only run while the drawing holds
  // ROI art — never while a wand-erase preview occupies drawBitmap.
  const runRoiAutosaveBody = (labelValue: number, labelName: string) => {
    if (!labelsRef.current.some(l => l.value === labelValue)) return;
    const nvbm = nvRef.current?.drawBitmap as Uint8Array | undefined;
    if (nvbm && !getEffectiveHiddenLabelValues().has(labelValue)) {
      let full = fullDrawBitmapRef.current;
      if (!full) full = new Uint8Array(nvbm);
      for (let i = 0; i < nvbm.length; i++) {
        if (nvbm[i] === labelValue) full[i] = labelValue;
        else if (full[i] === labelValue) full[i] = 0;
      }
      fullDrawBitmapRef.current = full;
    }
    void exportLabel(labelValue, labelName, { silent: true });
  };

  // Flush a pending ROI autosave immediately (exports legit pre-erase ROI
  // state). Call BEFORE repurposing drawBitmap for erase previews.
  const flushPendingRoiAutosave = useCallback(() => {
    const labelValue = pendingAutosaveLabelRef.current;
    if (autosaveTimerRef.current) {
      window.clearTimeout(autosaveTimerRef.current);
      autosaveTimerRef.current = null;
    }
    pendingAutosaveLabelRef.current = null;
    if (labelValue == null) return;
    const labelObj = labelsRef.current.find(l => l.value === labelValue);
    if (!labelObj) return;
    runRoiAutosaveBody(labelValue, labelObj.name);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Drop a pending ROI autosave WITHOUT exporting. Use when drawBitmap holds
  // an erase preview — merging/exporting it would corrupt ROI data.
  const cancelPendingRoiAutosave = useCallback(() => {
    if (autosaveTimerRef.current) {
      window.clearTimeout(autosaveTimerRef.current);
      autosaveTimerRef.current = null;
    }
    pendingAutosaveLabelRef.current = null;
  }, []);

  const cancelPendingTractRoiAutosave = useCallback((tractPath: string) => {
    const pending = pendingAutosaveLabelRef.current;
    if (pending == null) return;
    if (labelsRef.current.some(l => l.tractPath === tractPath && l.value === pending)) {
      cancelPendingRoiAutosave();
    }
  }, [cancelPendingRoiAutosave]);

  // Seed layer = selected layer (activeFile), falling back to the main volume.
  const resolveEraseSeed = useCallback((): { path: string; nvVolume: any } | null => {
    const nv = nvRef.current;
    if (!nv) return null;
    const path = activeFileRef.current || firstAnatVolume;
    if (!path) return null;
    const nvVolume = volumeRef.current[path] ?? nv.volumes?.[0] ?? null;
    if (!nvVolume?.img) return null;
    return { path, nvVolume };
  }, [firstAnatVolume]);

  // The seed layer must be a real volume on the same grid as the background
  // (mirrors the drawFloodFill intensity-swap guard): otherwise the wand
  // would silently grow on the wrong layer's intensities.
  const isEraseSeedUsable = useCallback((): boolean => {
    const nv = nvRef.current;
    const seed = resolveEraseSeed();
    if (!nv || !seed) return false;
    const hdr = seed.nvVolume.hdr;
    if (hdr?.datatypeCode === 128 || hdr?.datatypeCode === 2304) return false;
    const back = (nv as any).back;
    const d = seed.nvVolume.dims;
    const bd = back?.dims;
    if (!d || !bd) return false;
    return d[1] === bd[1] && d[2] === bd[2] && d[3] === bd[3];
  }, [resolveEraseSeed]);

  // Target layers for a confirmed erase. 'all' reuses the SAME grown voxels
  // on every visible volume sharing the seed grid (no per-layer regrow).
  const resolveEraseTargets = useCallback((seedPath: string): { paths: string[]; skipped: string[] } => {
    const scope = eraseScopeRef.current;
    if (scope === 'selected') return { paths: [seedPath], skipped: [] };
    const seedVol = volumeRef.current[seedPath];
    const sd = seedVol?.dims;
    if (!seedVol || !sd) return { paths: [seedPath], skipped: [] };
    const paths: string[] = [];
    const skipped: string[] = [];
    const consider = (p: string) => {
      if (paths.includes(p)) return;
      const v = volumeRef.current[p];
      if (!v?.img) { skipped.push(p); return; }
      if (v.hdr?.datatypeCode === 128 || v.hdr?.datatypeCode === 2304) { skipped.push(p); return; }
      const d = v.dims;
      if (!d || d[1] !== sd[1] || d[2] !== sd[2] || d[3] !== sd[3]) { skipped.push(p); return; }
      paths.push(p);
    };
    consider(seedPath);
    for (const s of volumeSources) consider(s.path);
    return { paths, skipped };
  }, [volumeSources]);

  // ── Wand-erase mode: one click deletes (hover previews, undo restores) ──
  // Each click's grown region is a session "erase ROI" committed straight to
  // the resection masks — one undoable stroke per target layer. Mask bits are
  // authoritative: re-clicking hidden tissue is a silent no-op.
  const exitWandEraseMode = useCallback(() => {
    if (!wandEraseArmedRef.current) return;
    cancelPendingRoiAutosave();
    // Restore stashed ROI drawing.
    const nv = nvRef.current;
    const bmp = nv?.drawBitmap as Uint8Array | undefined;
    const backup = eraseDrawBackupRef.current;
    if (bmp) {
      if (backup && backup.length === bmp.length) bmp.set(backup);
      else bmp.fill(0);
      try { nv.refreshDrawing?.(); nv.drawScene?.(); } catch { /* best-effort, safe to ignore */ }
    }
    eraseDrawBackupRef.current = null;
    eraseHoverRef.current = null;
    wandEraseArmedRef.current = false;
    setWandEraseArmed(false);
    setDrawTool('none');
  }, [cancelPendingRoiAutosave]);

  const enterWandEraseMode = useCallback(() => {
    const nv = nvRef.current;
    const api = resectionRef.current;
    if (!nv || !api.ready) {
      addNotification(
        t('subjectRecap.wandEraseNotReady', { defaultValue: 'Resection engine is not ready yet — wait a moment and retry' }),
        'warning',
      );
      return;
    }
    if (!isEraseSeedUsable()) {
      addNotification(
        t('subjectRecap.wandEraseUnavailable', { defaultValue: 'Select a volume layer first — meshes and grid-mismatched layers cannot seed the wand' }),
        'warning',
      );
      return;
    }
    if (api.enabled) api.setEnabled(false);
    if (tractEditor.editMode) tractEditor.toggleEditMode();
    setRoiMode(false);
    setDrawTool('wand');
    // Flush any pending ROI autosave FIRST: its timer body merges the current
    // drawing, which is still ROI art at this point. After this, drawBitmap
    // belongs to erase mode and must never be autosaved.
    flushPendingRoiAutosave();
    // Stash ROI drawing; erase grows reuse drawBitmap starting from empty.
    const bmp = nv.drawBitmap as Uint8Array | undefined;
    eraseDrawBackupRef.current = bmp ? bmp.slice() : null;
    if (bmp) {
      bmp.fill(0);
      try { nv.refreshDrawing?.(); } catch { /* best-effort, safe to ignore */ }
    }
    wandEraseArmedRef.current = true;
    setWandEraseArmed(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [flushPendingRoiAutosave, isEraseSeedUsable, addNotification, t]);

  const toggleWandEraseMode = useCallback(() => {
    if (wandEraseArmedRef.current) exitWandEraseMode();
    else enterWandEraseMode();
  }, [enterWandEraseMode, exitWandEraseMode]);

  // Commit one click's grown region. Silent on success (the popover counter
  // updates) and on already-hidden tissue; warns only on real failures.
  const applyEraseGrown = useCallback((seedPath: string, grown: Uint32Array) => {
    const nv = nvRef.current;
    const api = resectionRef.current;
    if (!nv || grown.length === 0) return;
    if (!api.ready) {
      addNotification(
        t('subjectRecap.wandEraseNotReady', { defaultValue: 'Resection engine is not ready yet — wait a moment and retry' }),
        'warning',
      );
      return;
    }
    const seedModel = api.ensureModelForVolume(volumeRef.current[seedPath]);
    if (!seedModel) {
      addNotification(
        t('subjectRecap.wandEraseSeedGone', { defaultValue: 'The erase layer changed or was unloaded — click again to reseed' }),
        'warning',
      );
      return;
    }
    const seedDims = seedModel.vol.dims;
    const sameGrid = (d: { nx: number; ny: number; nz: number }) =>
      d.nx === seedDims.nx && d.ny === seedDims.ny && d.nz === seedDims.nz;
    const { paths } = resolveEraseTargets(seedPath);
    const targetVols: unknown[] = [];
    for (const p of paths) {
      const m = api.ensureModelForVolume(volumeRef.current[p]);
      if (m && sameGrid(m.vol.dims)) targetVols.push(volumeRef.current[p]);
    }
    if (targetVols.length === 0) {
      addNotification(
        t('subjectRecap.wandEraseNoTarget', { defaultValue: 'No matching volume layer to erase from' }),
        'warning',
      );
      return;
    }
    const { models } = api.commitWandErase(targetVols, grown);
    if (models === 0) {
      // Commit clears the drawing only on success — drop the stale grow here.
      const bmp = nv.drawBitmap as Uint8Array | undefined;
      if (bmp) {
        bmp.fill(0);
        try { nv.refreshDrawing?.(); } catch { /* best-effort, safe to ignore */ }
      }
      addNotification(
        t('subjectRecap.wandEraseNoAccess', { defaultValue: 'Could not write the deletion to any layer' }) as string,
        'error',
      );
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [addNotification, resolveEraseTargets, t]);

  // Load file tree and find first anat volume
  useEffect(() => {
    const loadData = async () => {
      try {
        const resp = await axios.get(`${API}/subjects/${subject}/nifti-tree`);
        treeRef.current = resp.data;
        setTree(resp.data);

        // Find preprocessed T1w file first, then fall back to native T1w
        const isPreprocessedT1 = (name: string) =>
          (name.includes('t1w') || name.includes('t1_')) &&
          (name.includes('preproc') || name.includes('processed')) &&
          /\.nii(\.gz)?$/.test(name);
        const volumePath = findPreferredAcpcFile(resp.data, isPreprocessedT1);

        const findNativeT1 = (node: TreeNode): string | null => {
          const targetPattern = `sub-${subject}_T1w.nii.gz`;
          if (node.type === 'file' && node.name === targetPattern) {
            return node.path;
          }
          if (node.type === 'dir' && node.children) {
            for (const child of node.children) {
              const result = findNativeT1(child);
              if (result) return result;
            }
          }
          return null;
        };

        const skinPath = findPreferredAcpcFile(resp.data, name =>
          isPreprocessedT1(name) && !['brain', 'strip', 'mask', 'seg'].some(token => name.includes(token)),
        );
        const skullStrippedPath = findPreferredAcpcFile(resp.data, (name, path) =>
          name.includes('strip') && /\.nii(\.gz)?$/.test(name) && path.includes('processed/'),
        );
        const asegPath = findPreferredAcpcFile(resp.data, (name, path) =>
          name.includes('aseg') && /\.nii(\.gz)?$/.test(name) &&
          path.includes('processed/') && !path.includes('cache/aseg/'),
        );

        // Find lesion file in processed folder
        // mode: 'tumorcore' = qsiprep tumorcore only, 'qsiprep' = any qsiprep lesion (backwards compat), 'any' = any lesion
        const findLesionFile = (node: TreeNode, mode: 'tumorcore' | 'qsiprep' | 'any' = 'tumorcore'): string | null => {
          if (node.type === 'file') {
            const name = node.name.toLowerCase();
            const isNifti = name.endsWith('.nii') || name.endsWith('.nii.gz');
            if (!isNifti || !node.path.includes('processed/')) return null;
            if (mode === 'tumorcore') {
              if (name.includes('tumorcore')) return node.path;
            } else if (mode === 'qsiprep') {
              if (name.includes('lesion') && name.includes('qsiprep')) return node.path;
            } else {
              if (name.includes('lesion')) return node.path;
            }
            return null;
          }
          if (node.children) {
            for (const child of node.children) {
              const result = findLesionFile(child, mode);
              if (result) return result;
            }
          }
          return null;
        };

        const t1Path = volumePath || findNativeT1(resp.data);
        setSkinSourceVolume(skinPath || t1Path);

        // FreeSurfer aparc+aseg anywhere in the tree (derivatives/freesurfer/.../mri), cache excluded.
        const findAparcAseg = (node: TreeNode): string | null => {
          if (node.type === 'file') {
            const name = node.name.toLowerCase();
            return name.includes('aparc+aseg') && (name.endsWith('.nii') || name.endsWith('.nii.gz') || name.endsWith('.mgz'))
              && !/(^|\/)cache\//i.test(node.path) ? node.path : null;
          }
          for (const child of node.children ?? []) {
            const result = findAparcAseg(child);
            if (result) return result;
          }
          return null;
        };
        const aparcAsegPath = findAparcAseg(resp.data);

        // An anatomical image wins the main slot; a parcellation is the main volume only when nothing else exists.
        const initialVolumePath = skullStrippedPath || t1Path || asegPath || aparcAsegPath;
        if (initialVolumePath) {
          setFirstAnatVolume(initialVolumePath);
          revealFileInTree(initialVolumePath, resp.data);
        }

        // aparc+aseg goes on the rail as a hidden "Segmentations" layer; its structures are listed (all hidden) right away.
        if (aparcAsegPath && aparcAsegPath !== initialVolumePath) {
          // The main volume takes the first rail slot (rail order is volume order), so Segmentations lists below it.
          if (initialVolumePath) ensureLayerOrder(initialVolumePath);
          const label = t('subjectRecap.segmentationsLayer', { defaultValue: 'Segmentations' });
          setListedFiles(prev => prev.some(f => f.path === aparcAsegPath) ? prev : [...prev, { path: aparcAsegPath, label }]);
          void prefetchAsegLabels(aparcAsegPath);
        }

        if (asegPath) {
          setAsegVolume(asegPath);
        }

        // Priority: tumorcore (new split masks) > qsiprep lesion (old unsplit, backwards compat) > any lesion file
        let lesionPath = findLesionFile(resp.data, 'tumorcore');
        const qsiprepLesionPath = findLesionFile(resp.data, 'qsiprep');
        
        // If no tumorcore but qsiprep lesion exists, split it automatically
        if (!lesionPath && qsiprepLesionPath) {
          try {
            const splitResp = await axios.post(`${API}/subjects/${subject}/split-lesion`, null, {
              params: { path: qsiprepLesionPath }
            });
            if (splitResp.data.created && splitResp.data.created.length > 0) {
              // Reload tree to find newly created tumorcore
              const treeResp = await axios.get(`${API}/subjects/${subject}/nifti-tree`);
              treeRef.current = treeResp.data;
              setTree(treeResp.data);
              lesionPath = findLesionFile(treeResp.data, 'tumorcore');
            }
          } catch (e) {
            console.error('Failed to split lesion mask:', e);
            // Fall back to unsplit lesion if split fails
            lesionPath = qsiprepLesionPath;
          }
        }
        
        // Final fallback to any lesion file
        if (!lesionPath) {
          lesionPath = findLesionFile(resp.data, 'any');
        }
        
        if (lesionPath) {
          setLesionVolume(lesionPath);
        }

        // Collect all lesion NIfTI files for SurgicalComparison
        const collectLesionMasks = (node: TreeNode): { name: string; path: string }[] => {
          const masks: { name: string; path: string }[] = [];
          const walk = (n: TreeNode) => {
            if (n.type === 'file') {
              const lower = n.name.toLowerCase();
              if ((lower.includes('lesion') || lower.includes('tumorcore') || lower.includes('tumor_core') || lower.includes('edema') || lower.includes('enhancing') || lower.includes('necrosis'))
                && (lower.endsWith('.nii') || lower.endsWith('.nii.gz'))
                && n.path.includes('processed/')) {
                masks.push({ name: cleanLayerDisplayName(n.name), path: n.path });
              }
            }
            n.children?.forEach(walk);
          };
          walk(node);
          return masks;
        };
        setLesionMasks(collectLesionMasks(resp.data));

        setTractFiles(collectTractFilesFromTree(resp.data));
      } catch { /* best-effort, safe to ignore */ } finally {
        setLoading(false);
      }
    };

    loadData();
  }, [subject, revealFileInTree, collectTractFilesFromTree]);

  useEffect(() => {
    tractFilesLoadedRef.current = false;
    prevRunStatusesRef.current = {};
    launchedTrackRunsRef.current = {};
  }, [subject]);

  useEffect(() => {
    void refreshTractFiles();
  }, [refreshTractFiles]);

  const activeTractPathRef = useRef(activeTractPath);
  activeTractPathRef.current = activeTractPath;
  const expandedTractROIRef = useRef(expandedTractROI);
  expandedTractROIRef.current = expandedTractROI;
  const unloadTractMeshRef = useRef<(p: string, opts?: { removeRois?: boolean }) => Promise<void>>(async () => {});

  // When a tract is traced (trackBundles completes), refresh and reload/show only the relevant tract(s).
  useEffect(() => {
    let cancelled = false;
    const isTerminalStatus = (s?: string) => s === 'completed' || s === 'failed' || s === 'cancelled' || s === 'error';
    const checkAndAutoShow = async () => {
      for (const [runId, runInfo] of Object.entries(runs)) {
        const data: any = runInfo.data;
        const runSubject = data.subject ?? data.subject_id ?? (data as any).subjectId;
        if (runSubject !== subject) continue;
        const status: string = data.status;
        const prevStatus = prevRunStatusesRef.current[runId];
        const launched = launchedTrackRunsRef.current[runId];
        const modules: string[] = data.modules ?? [];
        const hasTrackBundles = modules.includes('trackBundles') || Boolean(launched);
        if (!hasTrackBundles) {
          prevRunStatusesRef.current[runId] = status;
          continue;
        }
        const progress: any[] = data.module_progress ?? [];
        const tbProgress = progress.find((p: any) => p.name === 'trackBundles');
        const tbStatus: string | undefined = tbProgress?.status;
        const prevTbStatus = prevRunStatusesRef.current[runId + '_tb'];

        // Never retroactively bulk-load tracts from runs that were already completed before this viewer observed them.
        if (prevStatus === undefined && prevTbStatus === undefined && !launched && (tbStatus === 'completed' || status === 'completed')) {
          handledTractRunsRef.current.add(runId);
          handledTractRunsRef.current.add(runId + '_tb');
          prevRunStatusesRef.current[runId] = status;
          if (tbStatus) prevRunStatusesRef.current[runId + '_tb'] = tbStatus;
          continue;
        }
        if (launched && (status === 'failed' || status === 'cancelled' || status === 'error' || tbStatus === 'failed')) {
          delete launchedTrackRunsRef.current[runId];
        }

        // Trigger when trackBundles completes (for targeted UI runs, or live external transitions after initial list loaded).
        const alreadyHandled = handledTractRunsRef.current.has(runId) || handledTractRunsRef.current.has(runId + '_tb');
        const canTriggerExternal = !launched && tractFilesLoadedRef.current && (prevStatus !== undefined || prevTbStatus !== undefined);
        const justCompleted = (tbStatus === 'completed' && prevTbStatus !== 'completed')
          || (status === 'completed' && prevStatus !== 'completed');
        let triggerKey: string | null = null;
        if (!alreadyHandled && justCompleted && (launched || canTriggerExternal || (launched && isTerminalStatus(status)))) {
          triggerKey = tbStatus === 'completed' ? runId + '_tb' : runId;
        }
        if (triggerKey) {
          handledTractRunsRef.current.add(runId);
          handledTractRunsRef.current.add(runId + '_tb');
          const launchedTarget = launched;
          if (launchedTarget) delete launchedTrackRunsRef.current[runId];
          const prevPaths = new Set(tractFilesRef.current.map(t => t.path));
          try {
            const resp = await axios.get(`${API}/subjects/${subject}/tract-files`);
            if (cancelled) return;
            let newTracts: { name: string; path: string }[] = [];
            if (Array.isArray(resp.data?.tracts)) newTracts = resp.data.tracts;
            else {
              const treeResp = await axios.get(`${API}/subjects/${subject}/nifti-tree`, { timeout: 8000 });
              if (cancelled) return;
              newTracts = collectTractFilesFromTree(treeResp.data);
            }
            tractFilesLoadedRef.current = true;
            setTractFiles(newTracts);

            let toShow: { name: string; path: string }[] = [];
            if (launchedTarget) {
              const targetBase = launchedTarget.targetBase;
              const match =
                newTracts.find(t => t.path === `processed/tracts/${targetBase}.tck`) ??
                newTracts.find(t => t.path.endsWith(`/${targetBase}.tck`)) ??
                newTracts.find(t => {
                  const stem = t.name.replace(/\.(tck|trk)$/i, '');
                  return stem === targetBase || sanitizeEntityName(stem) === targetBase;
                });
              if (match) {
                // Force reload existing mesh geometry when overwriting a bundle with updated ROI filtering.
                if (meshOverlayMapRef.current[match.path]) {
                  await unloadTractMeshRef.current(match.path, { removeRois: false });
                  if (cancelled) return;
                }
                if (isVirtualTractPath(launchedTarget.tractPath) && launchedTarget.tractPath !== match.path) {
                  const oldVirtual = launchedTarget.tractPath;
                  const carriedColor = getTractColor(oldVirtual);
                  tractColorMapRef.current[match.path] = carriedColor;
                  setTractColorMap(prev => ({ ...prev, [match.path]: carriedColor }));
                  setLabels(prev => prev.map(l => (l.tractPath === oldVirtual ? { ...l, tractPath: match.path } : l)));
                  setRoiGroups(prev => prev.filter(g => g.path !== oldVirtual));
                  if (expandedTractROIRef.current === oldVirtual) setExpandedTractROI(match.path);
                }
                toShow = [match];
              }
            } else {
              toShow = newTracts.filter(t => !prevPaths.has(t.path));
            }

            if (toShow.length > 0) {
              setSelectedTracts(prev => {
                const next = new Set(prev);
                if (launchedTarget && isVirtualTractPath(launchedTarget.tractPath) && !toShow.some(s => s.path === launchedTarget.tractPath)) {
                  next.delete(launchedTarget.tractPath);
                }
                toShow.forEach(n => next.add(n.path));
                return next;
              });
              setHiddenTracts(prev => {
                const next = new Set(prev);
                if (launchedTarget && isVirtualTractPath(launchedTarget.tractPath)) {
                  next.delete(launchedTarget.tractPath);
                }
                toShow.forEach(n => next.delete(n.path));
                return next;
              });
              if (launchedTarget || !activeTractPathRef.current) {
                setActiveTractPath(toShow[0].path);
              }
              try {
                const treeResp2 = await axios.get(`${API}/subjects/${subject}/nifti-tree`);
                if (!cancelled) {
                  treeRef.current = treeResp2.data;
                  setTree(treeResp2.data);
                }
              } catch (e) { console.debug('nifti-tree refresh failed (non-fatal):', e); }
              addNotification(
                toShow.length === 1
                  ? t('subjectRecap.newTractReady', { name: toShow[0].name.replace(/\.(tck|trk)$/i, '') })
                  : t('subjectRecap.newTractsReady', { count: toShow.length }),
                'success'
              );
            }
          } catch (e) {
            try { await refreshTractFiles(); } catch (e2) { console.debug('refreshTractFiles failed:', e2); }
            if (!launchedTarget) {
              setTimeout(() => {
                if (cancelled) return;
                const after = tractFilesRef.current;
                const diff = after.filter(t => !prevPaths.has(t.path));
                if (diff.length > 0) {
                  setSelectedTracts(prev => {
                    const next = new Set(prev);
                    diff.forEach(d => next.add(d.path));
                    return next;
                  });
                }
              }, 300);
            }
          }
        }
        // Update prev trackers after handling
        prevRunStatusesRef.current[runId] = status;
        if (tbStatus) prevRunStatusesRef.current[runId + '_tb'] = tbStatus;
      }
      // Cleanup prev statuses for runs that no longer exist (avoid unbounded growth, keep last 100)
      const liveIds = new Set(Object.keys(runs));
      for (const key of Object.keys(prevRunStatusesRef.current)) {
        const base = key.replace(/_tb$/, '');
        if (!liveIds.has(base) && !liveIds.has(key)) {
          if (Object.keys(prevRunStatusesRef.current).length > 100) delete prevRunStatusesRef.current[key];
        }
      }
    };
    void checkAndAutoShow();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runs, subject, collectTractFilesFromTree, refreshTractFiles, addNotification]);

  // Fetch available parcellation atlases on mount
  useEffect(() => {
    const fetchAtlases = async () => {
      try {
        const resp = await axios.get(`${API}/subjects/${subject}/parcellation-atlases`);
        if (liveSubjectRef.current !== subject) return;
        setParcellationAtlases(resp.data.atlases || []);
      } catch { /* best-effort, safe to ignore */ }
    };
    fetchAtlases();
  }, [subject]);

  useEffect(() => {
    void loadResectionPlans();
  }, [loadResectionPlans]);

  // Check if DSI Studio is installed
  useEffect(() => {
    const checkDSIStudio = async () => {
      try {
        const resp = await axios.get(`${API}/dependencies/dsi_studio`);
        setDsiStudioInstalled(resp.data.installed);
      } catch (e) {
        setDsiStudioInstalled(false);
      }
    };

    checkDSIStudio();
  }, []);

  const openDSIStudio = async () => {
    setOpeningDSIStudio(true);
    try {
      await axios.post(`${API}/dsi-studio/open`, { subject_id: subject, tract_paths: loadedTracts.filter(p => !hiddenTracts.has(p)) });
    } catch (e) {
      console.error('Failed to open DSI Studio:', e);
      addNotification(t('subjectRecap.dsiOpenFailed'), 'error');
    } finally {
      setOpeningDSIStudio(false);
    }
  };

  const launchDefaultPipeline = async () => {
    const savedPipelines = settings.user_preferences?.saved_pipelines || [];
    const defaultPipelineId = settings.user_preferences?.default_pipeline_id;
    
    if (!defaultPipelineId || savedPipelines.length === 0) {
      addNotification(t('subjectRecap.noDefaultPipeline'), 'error');
      return;
    }

    const defaultPipeline = savedPipelines.find(p => p.id === defaultPipelineId);
    if (!defaultPipeline) {
      addNotification(t('subjectRecap.defaultPipelineMissing'), 'error');
      return;
    }

    setLaunchingDefaultPipeline(true);
    try {
      const response = await axios.post(`${API}/run`, {
        selection: {
          subject_id: subject,
          modules: defaultPipeline.modules,
          algorithm: null,
          module_options: defaultPipeline.module_settings
        }
      });
      const runId = response.data.run_id;
      if (runId) {
        addRun(runId, subject);
      }
      // Don't navigate - let FloatingRunStatus show the progress
    } catch (e) {
      console.error('Failed to launch default pipeline:', e);
      addNotification(t('subjectRecap.launchPipelineFailed', { error: getApiErrorMessage(e) }), 'error');
    } finally {
      setLaunchingDefaultPipeline(false);
    }
  };

  const findExistingTractForSave = useCallback((cleanStem: string, preferredParent: string | null): string | null => {
    if (!cleanStem) return null;
    const matchesStem = (p: string) => {
      const rawStem = (p.split('/').pop() || p).replace(/\.(tck|trk)$/i, '');
      return rawStem === cleanStem || sanitizeEntityName(rawStem) === cleanStem;
    };
    if (preferredParent && !isVirtualTractPath(preferredParent) && matchesStem(preferredParent)) {
      return preferredParent;
    }
    const fromFiles = tractFilesRef.current.find(item => matchesStem(item.path));
    if (fromFiles) return fromFiles.path;
    for (const p of selectedTractsRef.current) {
      if (!isVirtualTractPath(p) && matchesStem(p)) return p;
    }
    return null;
  }, []);

  const handleSaveTract = async () => {
    const cleanName = sanitizeEntityName(tractName.replace(/\.(tck|trk)$/i, ''));
    if (!cleanName) {
      addNotification(t('subjectRecap.enterTractName'), 'error');
      return;
    }

    const editedPaths = Object.keys(tractEditor.counts);
    const parentPath = saveTractParentPath
      ?? (activeTractPath && !isVirtualTractPath(activeTractPath) ? activeTractPath : null)
      ?? editedPaths.find(p => !isVirtualTractPath(p))
      ?? loadedTracts.find(p => !isVirtualTractPath(p))
      ?? null;

    const matchedExistingPath = findExistingTractForSave(cleanName, parentPath);
    if (matchedExistingPath && !confirmOverwriteTract) {
      setConfirmOverwriteTract(true);
      addNotification(t('subjectRecap.tractOverwriteWarning', { name: cleanName }), 'warning');
      return;
    }

    const blob = tractEditor.getEditedBlob(parentPath ?? undefined);
    if (!blob) {
      addNotification(t('subjectRecap.noEditedTract'), 'warning');
      return;
    }

    setSavingTract(true);
    try {
      const formData = new FormData();
      const filename = `${cleanName}.tck`;
      formData.append('file', blob, filename);
      if (matchedExistingPath) {
        formData.append('overwrite_path', matchedExistingPath);
      }

      const resp = await axios.post(`${API}/subjects/${subject}/save-tract`, formData, {
        headers: { 'Content-Type': 'multipart/form-data' }
      });

      const savedPath: string = resp.data?.path || `processed/tracts/tck/${filename}`;
      const savedFilename: string = resp.data?.filename || savedPath.split('/').pop() || filename;
      const replacedPath: string | undefined = resp.data?.replaced_path;

      setTractName('');
      setConfirmOverwriteTract(false);
      setSaveTractParentPath(null);
      setShowSaveTractDialog(false);

      if (matchedExistingPath) {
        const overwrittenPath = matchedExistingPath;
        if (parentPath) tractEditor.clearMeshState(parentPath);
        tractEditor.clearMeshState(overwrittenPath);
        tractEditor.clearMeshState(savedPath);

        if (savedPath !== overwrittenPath) {
          if (isTractDirectional(overwrittenPath)) {
            const nextDir = new Set(directionalTractsRef.current);
            nextDir.delete(overwrittenPath);
            nextDir.add(savedPath);
            directionalTractsRef.current = nextDir;
            setDirectionalTracts(new Set(nextDir));
          } else if (tractColorMapRef.current[overwrittenPath]) {
            const inheritedColor = tractColorMapRef.current[overwrittenPath];
            tractColorMapRef.current[savedPath] = inheritedColor;
            setTractColorMap(prev => ({ ...prev, [savedPath]: inheritedColor }));
          }
        }

        const nextSelected = new Set(selectedTractsRef.current);
        if (replacedPath || savedPath !== overwrittenPath) nextSelected.delete(overwrittenPath);
        nextSelected.add(savedPath);
        selectedTractsRef.current = nextSelected;
        setSelectedTracts(nextSelected);

        tractModeHiddenRef.current.delete(savedPath);
        const nextHidden = new Set(hiddenTractsRef.current);
        nextHidden.delete(savedPath);
        hiddenTractsRef.current = nextHidden;
        setHiddenTracts(nextHidden);
        setActiveTractPath(savedPath);

        setTractFiles(prev => {
          const filtered = replacedPath ? prev.filter(item => item.path !== replacedPath) : prev;
          return filtered.some(item => item.path === savedPath)
            ? filtered
            : [...filtered, { name: savedFilename, path: savedPath }];
        });

        await unloadTractMesh(overwrittenPath, { removeRois: false });
        if (savedPath !== overwrittenPath) {
          await unloadTractMesh(savedPath, { removeRois: false });
          if (parentPath && parentPath !== overwrittenPath && !nextHidden.has(parentPath)) {
            await unloadTractMesh(parentPath, { removeRois: false });
            failedTractsRef.current.delete(parentPath);
          }
        }
        failedTractsRef.current.delete(savedPath);
        tractEditor.setEditMode(false);
        await loadTractMesh(savedPath);
        if (parentPath && parentPath !== savedPath && parentPath !== overwrittenPath && nextSelected.has(parentPath) && !nextHidden.has(parentPath)) {
          await loadTractMesh(parentPath);
        }
      } else {
        if (parentPath) {
          tractEditor.clearMeshState(parentPath);
          tractModeHiddenRef.current.delete(parentPath);
        }
        tractModeHiddenRef.current.delete(savedPath);

        const nextHidden = new Set(hiddenTractsRef.current);
        if (parentPath && parentPath !== savedPath) {
          nextHidden.add(parentPath);
        }
        nextHidden.delete(savedPath);
        hiddenTractsRef.current = nextHidden;
        setHiddenTracts(nextHidden);

        const nextSelected = new Set(selectedTractsRef.current);
        nextSelected.add(savedPath);
        selectedTractsRef.current = nextSelected;
        setSelectedTracts(nextSelected);
        setActiveTractPath(savedPath);

        setTractFiles(prev => prev.some(item => item.path === savedPath)
          ? prev
          : [...prev, { name: savedFilename, path: savedPath }]);

        if (parentPath && parentPath !== savedPath) {
          await unloadTractMesh(parentPath, { removeRois: false });
        }
        tractModeDrawBitmapRef.current = null;
        syncVisibleDrawingFromFull({ hiddenTracts: nextHidden, forceRefresh: true });

        failedTractsRef.current.delete(savedPath);
        tractEditor.setEditMode(false);
        await loadTractMesh(savedPath);
      }

      void refreshTractFiles();
      addNotification(t('subjectRecap.tractSaved'), 'success');
    } catch (e) {
      console.error('Failed to save tract:', e);
      addNotification(t('subjectRecap.tractSaveFailed', { error: getApiErrorMessage(e) }), 'error');
    } finally {
      setSavingTract(false);
    }
  };

  const openSaveTractDialog = () => {
    const editedPaths = Object.keys(tractEditor.counts);
    const parentPath =
      (activeTractPath && !isVirtualTractPath(activeTractPath) && (editedPaths.includes(activeTractPath) || loadedTracts.includes(activeTractPath))
        ? activeTractPath
        : null)
      ?? editedPaths.find(p => !isVirtualTractPath(p))
      ?? loadedTracts.find(p => !isVirtualTractPath(p))
      ?? null;
    const rawStem = parentPath ? (parentPath.split('/').pop()?.replace(/\.(tck|trk)$/i, '') || '') : '';
    const defaultName = sanitizeEntityName(rawStem) || rawStem;
    setSaveTractParentPath(parentPath);
    setTractName(defaultName);
    setConfirmOverwriteTract(false);
    setShowSaveTractDialog(true);
  };

  const handleFilterTract = async (tractPath: string) => {
    const tractBase = tractPath.split('/').pop()?.replace(/\.(tck|trk)$/i, '') || tractPath;
    const filterRunId = `filter-${tractBase.replace(/[^a-zA-Z0-9_-]/g, '_')}-${Date.now()}`;
    const started = Date.now() / 1000;
    setFilteringTracts(prev => new Set(prev).add(tractPath));
    // Show progress in FloatingRunStatus via synthetic run
    addSyntheticRun(filterRunId, subject, {
      status: 'running',
      message: t('subjectRecap.filteringTract', { name: tractBase }),
      module_progress: [{ name: 'filterTract', status: 'running', progress: 5, started }],
      logs: [`[${new Date().toLocaleTimeString()}] filterTract: Filtering ${tractBase} (outlier rejection + smoothing)…`],
    } as any);
    const pushFilterLog = (msg: string) => {
      updateSyntheticRun(filterRunId, { appendLogs: [`[${new Date().toLocaleTimeString()}] filterTract: ${msg}`] } as any);
    };
    let _filterProgressTimer: ReturnType<typeof setInterval> | null = null;
    let _progress = 5;
    // Indeterminate progress bump until backend responds (hardened for slow backend)
    _filterProgressTimer = setInterval(() => {
      _progress = Math.min(90, _progress + Math.random() * 8 + 2);
      updateSyntheticRun(filterRunId, { module_progress: [{ name: 'filterTract', status: 'running', progress: Math.round(_progress), started }] } as any);
    }, 600);
    const clearFilterProgress = () => { if (_filterProgressTimer) clearInterval(_filterProgressTimer); _filterProgressTimer = null; };
    try {
      const filterSettings = settings.modules?.filterTractograms || {};
      pushFilterLog(`Parameters: outlier=${filterSettings.outlier_threshold ?? 0.5}, gaussian=${filterSettings.gaussian ?? 5}`);
      const response = await axios.post(`${API}/subjects/${subject}/filter-tract`, {
        tract_path: tractPath,
        outlier_threshold: filterSettings.outlier_threshold ?? 0.5,
        gaussian: filterSettings.gaussian ?? 5
      });

      if (response.data.status === 'ok') {
        const filteredPath = response.data.filtered_path;
        // Optimistic tractFiles update so the new filtered version appears in grouping immediately
        setTractFiles(prev => prev.some(t => t.path === filteredPath) ? prev : [...prev, { name: filteredPath.split('/').pop() || filteredPath, path: filteredPath }]);
        
        // Replace this tract alone; loadMeshes would discard every other mesh.
        if (selectedTractsRef.current.has(tractPath)) {
          const originalColor = getTractColor(tractPath);
          if (isTractDirectional(tractPath)) {
            const nextDir = new Set(directionalTractsRef.current);
            nextDir.add(filteredPath);
            directionalTractsRef.current = nextDir;
            setDirectionalTracts(new Set(nextDir));
          } else {
            tractColorMapRef.current[filteredPath] = originalColor;
            setTractColorMap(prev => ({ ...prev, [filteredPath]: originalColor }));
          }
          const nextSelection = new Set(selectedTractsRef.current);
          nextSelection.delete(tractPath);
          nextSelection.add(filteredPath);
          selectedTractsRef.current = nextSelection;
          setSelectedTracts(nextSelection);
          setActiveTractPath(filteredPath);
          await unloadTractMesh(tractPath);
          await loadTractMesh(filteredPath);
        }

        clearFilterProgress();
        const isAlready = !!response.data.already_exists;
        updateSyntheticRun(filterRunId, {
          status: 'completed',
          message: isAlready ? t('subjectRecap.filterDoneExists', { name: tractBase }) : t('subjectRecap.filterDone', { name: tractBase }),
          module_progress: [{ name: 'filterTract', status: 'completed', progress: 100, started, elapsed: (Date.now() / 1000) - started }],
          appendLogs: [`[${new Date().toLocaleTimeString()}] filterTract: ${isAlready ? 'Already exists' : 'Done'} — ${filteredPath}`],
        } as any);
        addNotification(isAlready ? t('subjectRecap.filteredExists') : t('subjectRecap.filteredOk'), 'success');
        
        // Refresh tract list to show filtered version
        try {
          const resp = await axios.get(`${API}/subjects/${subject}/nifti-tree`);
          treeRef.current = resp.data;
          setTree(resp.data);
          await refreshTractFiles();
        } catch (e) {
          console.error('Failed to refresh tract list:', e);
        }
      }
    } catch (e: any) {
      clearFilterProgress();
      const msg = getApiErrorMessage(e);
      console.error('Failed to filter tract:', e);
      updateSyntheticRun(filterRunId, {
        status: 'error',
        message: t('subjectRecap.filterFailed', { name: tractBase, error: msg }),
        module_progress: [{ name: 'filterTract', status: 'error', progress: _progress, started, elapsed: (Date.now() / 1000) - started }],
        appendLogs: [`[${new Date().toLocaleTimeString()}] filterTract: ERROR — ${msg}`],
      } as any);
      addNotification(msg, 'error');
    } finally {
      clearFilterProgress();
      setFilteringTracts(prev => {
        const next = new Set(prev);
        next.delete(tractPath);
        return next;
      });
    }
  };

  const handleRegisterFile = async (sourcePath: string, targetSpace: string) => {
    setRegisteringFile(prev => ({ ...prev, [sourcePath]: true }));
    try {
      await axios.post(`${API}/subjects/${subject}/register-file`, {
        source_path: sourcePath,
        target_space: targetSpace,
      });
      const resp = await axios.get(`${API}/subjects/${subject}/nifti-tree`);
      treeRef.current = resp.data;
      setTree(resp.data);
      addNotification(t('subjectRecap.fileRegistered'), 'success');
    } catch (e: any) {
      addNotification(e.response?.data?.detail || t('subjectRecap.registrationFailed'), 'error');
    } finally {
      setRegisteringFile(prev => {
        const next = { ...prev };
        delete next[sourcePath];
        return next;
      });
    }
  };

  // Initialize Niivue
  useEffect(() => {
    if (!canvasRef.current || !firstAnatVolume) return;
    let disposed = false;
    setMainVolumeShown(false);

    const initNiivue = async () => {
      try {
        viewerLoadSeqRef.current += 1;
        // New viewer instance — any previous skin/mask meshes died with the old GL
        // context, so drop stale references and reflect that in the UI.
        purgeSkinLayerRefs();

        setVolumeMeshSources(prev => prev.filter(s => s.path !== SKIN_LAYER_PATH));
        let mod = modRef.current;
        if (!mod) {
          mod = await import('@niivue/niivue') as any;
          modRef.current = mod;
        }

        const opts: any = {
          logging: false,
          dragAndDropEnabled: false,
          isRadiologicalConvention: false,
          // Hero layout (landscape): 3D big on the left, the slices in one column on the right.
          ...(({ multiplanarLayout, heroImageFraction }) => ({ multiplanarLayout, heroImageFraction }))(stageLayout()),
          multiplanarEqualSize: true,
          show3D: true,
          meshXRay: 0.0,
          backColor: isDarkThemeRef.current ? DARK_BACK_COLOR : LIGHT_BACK_COLOR,
          isSliceMM: true,
          loadingText: "",
          dragMode: 8,
          isAlphaClipDark: true,
          // Display ratio capped at 2 (the pref can turn it off); live changes go through the effect below and the DPR watcher.
          forceDevicePixelRatio: viewerPixelRatio(hiDpiRef.current),
          crosshairWidth: 0,
          crosshairColor: [0, 0, 0, 0] as any,
          show3Dcrosshair: false,
        };

        const nv = new mod.Niivue(opts);
        // Ensure crosshair is fully hidden (2D + 3D) even if defaults/theme override opts
        try { (nv as any).opts.crosshairWidth = 0; } catch { /* best-effort, safe to ignore */ }
        try { (nv as any).opts.show3Dcrosshair = false; } catch { /* best-effort, safe to ignore */ }
        try { (nv as any).opts.crosshairColor = [0, 0, 0, 0]; } catch { /* best-effort, safe to ignore */ }
        try { (nv as any).setCrosshairWidth?.(0); } catch { /* best-effort, safe to ignore */ }
        try { (nv as any).setCrosshairColor?.([0, 0, 0, 0]); } catch { /* best-effort, safe to ignore */ }
        nvRef.current = nv;
        setViewerNv(nv);
        if ((import.meta as any).env?.DEV) (window as any).__nv = nv; // dev-only debug handle; the render harness sets its own
        customColormapsRegisteredRef.current = new Set();
        createStencilContext(canvasRef.current);
        nv.attachToCanvas(canvasRef.current);
        installTrackballAzimuth(nv);
        homeViewRef.current = { azimuth: nv.scene.renderAzimuth, elevation: nv.scene.renderElevation };
        // Shared raycast/mesh/fiber depth handling
        // and the 2D skin filter (see ensureViewerDepthPatches). Must run
        // after attachToCanvas which creates nv.gl.
        try { ensureViewerDepthPatches(nv); } catch { /* best-effort, safe to ignore */ }
        // Drawing (ROIs) must be fully opaque and always on top of volume overlays
        // (DEC, lesion, etc) so the user sees the brush while painting regardless
        // of load order. Default is 0.8 which made semi-transparent overlays hide
        // the stroke.
        try { (nv as any).setDrawOpacity?.(1.0); } catch { /* best-effort, safe to ignore */ }
        (nv as any).drawOpacity = 1.0;
        // Keep the backing store at display resolution when the window moves
        // across monitors with different pixel ratios.
        try { dprWatcherCleanupRef.current?.(); } catch { /* non-fatal */ }
        try { dprWatcherCleanupRef.current = installDprWatcher(() => nvRef.current, () => hiDpiRef.current); } catch { /* non-fatal */ }
        // Tracts / network meshes should be visible on 2D slice views in front
        // of volume overlays. Global thickness 1 means they appear on the nearest
        // slice only, not as a cloud.
        try { (nv as any).setMeshThicknessOn2D?.(1); } catch { /* best-effort, safe to ignore */ }
        try { (nv as any).opts.meshThicknessOn2D = 1; } catch { /* best-effort, safe to ignore */ }
        // ROIs must render on top of all overlays in slice views. The stock shader
        // composites drawing *before* the overlay, so an opaque DEC (alpha≈1) hides
        // the brush. This patched fragment draws the overlay first, then the
        // drawing, guaranteeing the ROI stroke is always visible.
        try { (nv as any).setCustomSliceShader?.(PATCHED_SLICE_FRAG); } catch { /* best-effort, safe to ignore */ }
        // ROI tools (wand/fill) should use the *active* layer's intensity, not
        // always volumes[0] (the main T1w). NiiVue's drawFloodFill hardcodes
        // this.volumes[0].img2RAS() as the intensity source. Patch it to use
        // the activeFile's volume when it exists and shares the same grid.
        try {
          const nvAny: any = nv as any;
          if (!nvAny.__meridianDrawPatched) {
            const origDrawFloodFill = nvAny.drawFloodFill.bind(nvAny);
            nvAny.__meridianDrawPatched = true;
            nvAny.drawFloodFill = function(...args: any[]) {
              const activePath: string = activeFileRef.current;
              const activeVol: any = activePath ? volumeRef.current[activePath] : null;
              const origBack: any = (this as any).back;
              const origVol0: any = (this as any).volumes?.[0];
              let didSwap = false;
              const isRGB = activeVol && (activeVol.hdr?.datatypeCode === 128 || activeVol.hdr?.datatypeCode === 2304);
              if (
                activeVol &&
                !isRGB &&
                activeVol.img &&
                origBack &&
                activeVol.dims &&
                origBack.dims &&
                activeVol.dims[1] === origBack.dims[1] &&
                activeVol.dims[2] === origBack.dims[2] &&
                activeVol.dims[3] === origBack.dims[3] &&
                activeVol !== origBack
              ) {
                (this as any).back = activeVol;
                if ((this as any).volumes) (this as any).volumes[0] = activeVol;
                didSwap = true;
              }
              try {
                return origDrawFloodFill(...args);
              } finally {
                if (didSwap) {
                  (this as any).back = origBack;
                  if ((this as any).volumes) (this as any).volumes[0] = origVol0;
                }
              }
            };
          }
        } catch { /* best-effort, safe to ignore */ }

        // NiiVue has no per-mesh 2D visibility (meshThicknessOn2D is global and
        // would also hide tracts from slice views). The skin hull is skipped
        // in 2D slice passes by the composed depth wrapper installed below
        // (see ensureViewerDepthPatches), so it still renders in the 3D pane.

        nv.setMouseEventConfig({
          leftButton: { primary: 8 /* crosshair */, withShift: 3 /* pan */ },
          rightButton: 1 /* contrast */,
          centerButton: 3 /* pan */,
        });
        // Pan: Shift+left-drag or middle-drag (2D native, 3D custom via nv.position); holding 'p' turns plain left-drag into pan.
        try { panKeyCleanupRef.current?.(); } catch { /* best-effort, safe to ignore */ }
        {
          const baseMouseConfig: any = {
            leftButton: { primary: 8, withShift: 3 },
            rightButton: 1,
            centerButton: 3,
          };
          const panMouseConfig: any = {
            leftButton: { primary: 3 },
            rightButton: 1,
            centerButton: 3,
          };
          let pHeld = false;
          let is3DPanning = false;
          let positionAtStart: number[] = [0, 0, 0];
          let panTileLtwh: number[] | null = null;
          let panRaf = 0;
          let dragStart3D: [number, number] | null = null;
          const isTypingTarget = (t: EventTarget | null) =>
            t instanceof HTMLElement &&
            (t.tagName === 'INPUT' ||
              t.tagName === 'TEXTAREA' ||
              (t as HTMLElement).isContentEditable ||
              !!(t as HTMLElement).closest?.('[contenteditable="true"]') ||
              !!(t as HTMLElement).closest?.('input, textarea, select'));
          const isPanKey = (e: KeyboardEvent) =>
            e.code === 'KeyP' || e.key.toLowerCase() === 'p';
          const onPanKeyDown = (e: KeyboardEvent) => {
            if (isPanKey(e) && !e.repeat && !pHeld && !isTypingTarget(e.target)) {
              pHeld = true;
              try { nv.setMouseEventConfig(panMouseConfig); } catch { /* best-effort, safe to ignore */ }
              if (canvasRef.current) canvasRef.current.style.cursor = 'grab';
              e.preventDefault();
            }
          };
          const onPanKeyUp = (e: KeyboardEvent) => {
            if (isPanKey(e) && pHeld) {
              pHeld = false;
              try { nv.setMouseEventConfig(baseMouseConfig); } catch { /* best-effort, safe to ignore */ }
              if (canvasRef.current) canvasRef.current.style.cursor = '';
              is3DPanning = false;
              dragStart3D = null;
              panTileLtwh = null;
              e.preventDefault();
            }
          };
          const onWindowBlur = () => {
            if (pHeld) {
              pHeld = false;
              try { nv.setMouseEventConfig(baseMouseConfig); } catch { /* best-effort, safe to ignore */ }
              if (canvasRef.current) canvasRef.current.style.cursor = '';
              is3DPanning = false;
              dragStart3D = null;
              panTileLtwh = null;
            }
          };
          const onCanvasDown3D = (e: MouseEvent) => {
            const wantsPan = (e.button === 0 && (pHeld || e.shiftKey)) || e.button === 1;
            if (!wantsPan) return;
            const canvas = canvasRef.current;
            if (!canvas) return;
            const rect = canvas.getBoundingClientRect();
            const dpr = (nv as any).uiData?.dpr || window.devicePixelRatio || 1;
            const x = (e.clientX - rect.left) * dpr;
            const y = (e.clientY - rect.top) * dpr;
            let inRender = -1;
            try { inRender = (nv as any).inRenderTile?.(x, y) ?? -1; } catch { /* best-effort, safe to ignore */ }
            if (inRender < 0) return;
            is3DPanning = true;
            positionAtStart = Array.from((nv as any).position ?? [0, 0, 0]);
            panTileLtwh = (nv as any).screenSlices?.[inRender]?.leftTopWidthHeight ?? null;
            dragStart3D = [e.clientX, e.clientY];
            e.stopImmediatePropagation();
            e.preventDefault();
            if (canvas) canvas.style.cursor = 'grabbing';
          };
          const onCanvasMove3D = (e: MouseEvent) => {
            if (!is3DPanning || !dragStart3D) return;
            const dx = e.clientX - dragStart3D[0];
            const dy = e.clientY - dragStart3D[1];
            const dpr = (nv as any).uiData?.dpr || window.devicePixelRatio || 1;
            const furthest = (nv as any).furthestFromPivot || 100;
            const volScale = (nv as any).scene?.volScaleMultiplier || 1;
            const halfExtent = (0.8 * furthest) / volScale;
            const tileMin = panTileLtwh ? Math.min(panTileLtwh[2], panTileLtwh[3]) : 0;
            const mmPerPx = tileMin > 0 ? (2 * halfExtent * dpr) / tileMin : 0.42 / Math.max(0.35, volScale);
            (nv as any).position = [positionAtStart[0] - dx * mmPerPx, positionAtStart[1] - dy * mmPerPx, positionAtStart[2] || 0];
            // Coalesce to one render per frame; mice fire far faster than vsync.
            if (!panRaf) {
              panRaf = requestAnimationFrame(() => {
                panRaf = 0;
                try { (nv as any).drawScene?.(); } catch { /* best-effort, safe to ignore */ }
              });
            }
            e.stopImmediatePropagation();
            e.preventDefault();
          };
          const onCanvasUp3D = () => {
            if (is3DPanning) {
              is3DPanning = false;
              dragStart3D = null;
              panTileLtwh = null;
              if (canvasRef.current) {
                canvasRef.current.style.cursor = pHeld ? 'grab' : '';
              }
            }
          };
          window.addEventListener('keydown', onPanKeyDown);
          window.addEventListener('keyup', onPanKeyUp);
          window.addEventListener('blur', onWindowBlur);
          const canvas = canvasRef.current;
          if (canvas) {
            canvas.addEventListener('mousedown', onCanvasDown3D, true);
            window.addEventListener('mousemove', onCanvasMove3D, true);
            window.addEventListener('mouseup', onCanvasUp3D, true);
          }
          panKeyCleanupRef.current = () => {
            window.removeEventListener('keydown', onPanKeyDown);
            window.removeEventListener('keyup', onPanKeyUp);
            window.removeEventListener('blur', onWindowBlur);
            if (canvas) {
              canvas.removeEventListener('mousedown', onCanvasDown3D, true);
              window.removeEventListener('mousemove', onCanvasMove3D, true);
              window.removeEventListener('mouseup', onCanvasUp3D, true);
            } else if (canvasRef.current) {
              try { canvasRef.current.removeEventListener('mousedown', onCanvasDown3D, true); } catch { /* best-effort, safe to ignore */ }
              try { window.removeEventListener('mousemove', onCanvasMove3D, true); } catch { /* best-effort, safe to ignore */ }
              try { window.removeEventListener('mouseup', onCanvasUp3D, true); } catch { /* best-effort, safe to ignore */ }
            }
            pHeld = false;
            is3DPanning = false;
            dragStart3D = null;
            panTileLtwh = null;
            try { nv.setMouseEventConfig(baseMouseConfig); } catch { /* best-effort, safe to ignore */ }
            if (canvasRef.current) canvasRef.current.style.cursor = '';
          };
          (nv as any).__meridianPanKeyCleanup = panKeyCleanupRef.current;
        }
        refreshAvailableColormaps(nv);

        // Attach hover listeners to the canvas (only once)
        if (canvasRef.current && !hoverListenerAttachedRef.current) {
          canvasRef.current.addEventListener('mousemove', onCanvasMouseMove);
          canvasRef.current.addEventListener('mouseleave', onCanvasMouseLeave);
          canvasRef.current.addEventListener('wheel', onCanvasWheel, { capture: true, passive: false });
          hoverListenerAttachedRef.current = true;
        }

        // Load main volume: use aseg-specific loading if it's an aseg file, otherwise regular loading
        const isAseg = firstAnatVolume.toLowerCase().includes('aseg');
        if (isAseg) {
          await loadAsegAsMainVolume(firstAnatVolume);
        } else {
          await loadMainVolume(firstAnatVolume);
        }
        if (!disposed) setMainVolumeShown(true);
        // Lesion is loaded independently of the main volume's representation —
        // it always tries to load as a mesh first, falling back to a volume overlay.
        if (lesionVolume) {
          // Isolated: a lesion failure must never affect the already-loaded main volume.
          try {
            await loadLesionLayer(lesionVolume);
          } catch (err) {
            console.error('[viewer] lesion auto-load failed; main volume kept:', err);
          }
        }
      } catch (e) {
        console.error('[viewer] initNiivue failed:', e);
        if (!disposed) setMainVolumeShown(true); // nothing more is coming: never leave the preloader running
      }
    };

    initNiivue();

    return () => {
      disposed = true;
      const c = canvasRef.current;
      if (c && hoverListenerAttachedRef.current) {
        c.removeEventListener('mousemove', onCanvasMouseMove);
        c.removeEventListener('mouseleave', onCanvasMouseLeave);
        c.removeEventListener('wheel', onCanvasWheel, { capture: true });
        hoverListenerAttachedRef.current = false;
      }
      try { panKeyCleanupRef.current?.(); panKeyCleanupRef.current = null; } catch { /* best-effort, safe to ignore */ }
      try { dprWatcherCleanupRef.current?.(); dprWatcherCleanupRef.current = null; } catch { /* best-effort, safe to ignore */ }
      try { (nvRef.current as any)?.__meridianPanKeyCleanup?.(); } catch { /* best-effort, safe to ignore */ }
      try { (nvRef.current as any)?.__meridianVoxelDepthDispose?.(); } catch (error) { console.warn('[viewer-depth] cleanup failed', error); }
      purgeSkinLayerRefs();

    };
  }, [firstAnatVolume, loading, canvasRef, onCanvasMouseMove, onCanvasMouseLeave, onCanvasWheel]); // `loading`: the canvas mounts only when it ends

  const unloadNiftiMesh = (relPath: string) => {
    const nv = nvRef.current;
    if (!nv) return;
    const meshObj = volumeMeshMapRef.current[relPath];
    if (!meshObj) return;
    try {
      removeMeshFromNiivue(meshObj);
    } catch { /* best-effort, safe to ignore */ }
    delete volumeMeshMapRef.current[relPath];
    setVolumeMeshSources(prev => prev.filter(s => s.path !== relPath));
    nv.updateGLVolume?.();
      nv.drawScene?.();
  };

  // ── Skin layer ──────────────────────────────────────────────────────────────
  // Picked from the Layers search like any file. Selecting it generates an
  // outer-skin surface from the original (not skull-stripped) preprocessed T1w
  // via backend SimpleITK segmentation + nii2mesh, and registers the result as
  // a regular mesh layer (light pink, 50% opacity) — so the standard visibility
  // toggle, inline opacity slider, colormap picker and remove button all work.
  const purgeSkinLayerRefs = () => {
    if (skinObjectUrlRef.current) {
      URL.revokeObjectURL(skinObjectUrlRef.current);
      skinObjectUrlRef.current = null;
    }
    delete volumeMeshMapRef.current[SKIN_LAYER_PATH];
  };

  const loadSkinLayer = async () => {
    const nv = nvRef.current;
    if (!nv || !modRef.current?.NVMesh || typeof nv.addMesh !== 'function') return;
    if (volumeMeshMapRef.current[SKIN_LAYER_PATH]) return; // already loaded
    if (!skinSourceVolume) {
      addNotification(t('subjectRecap.skinNoT1', { defaultValue: 'No original (non skull-stripped) T1w available to generate skin' }), 'warning');
      return;
    }
    setWarpingFile(prev => new Set(prev).add(SKIN_LAYER_PATH));
    try {
      // Align to the shared display space so skin lines up with loaded volumes
      const alignedPath = await resolveDisplayPath(skinSourceVolume);
      const meshUrl = apiUrl(`/subjects/${subject}/skin-mesh?path=${encodeURIComponent(alignedPath)}`);
      const resp = await fetch(meshUrl);
      if (!resp.ok) {
        let detail = `HTTP ${resp.status}`;
        try { detail = (await resp.json())?.detail ?? detail; } catch { /* best-effort, safe to ignore */ }
        throw new Error(detail);
      }
      const ab = await resp.arrayBuffer();
      if (!nv.canvas) {
        nv.attachToCanvas(canvasRef.current);
        try { ensureViewerDepthPatches(nv); } catch { /* best-effort, safe to ignore */ }
      }
      if (!nv.canvas.gl) {
        nv.canvas.gl = nv.canvas.getContext('webgl2') || nv.canvas.getContext('webgl');
        try { ensureViewerDepthPatches(nv); } catch { /* best-effort, safe to ignore */ }
      } else {
        try { ensureViewerDepthPatches(nv); } catch { /* best-effort, safe to ignore */ }
      }

      const NVMesh = modRef.current.NVMesh;
      const meshObj = await NVMesh.loadFromUrl({
        url: meshUrl,
        buffer: ab,
        name: SKIN_MESH_NAME,
        path: SKIN_LAYER_PATH,
        rgba255: new Uint8Array(SKIN_COLOR),
        gl: nv.canvas.gl,
      });
      await nv.addMesh(meshObj);
      const registered = nv.meshes?.find((m: any) => m.name === SKIN_MESH_NAME) ?? meshObj;
      nv.setMeshProperty?.(registered.id, 'opacity', SKIN_OPACITY);

      volumeMeshMapRef.current[SKIN_LAYER_PATH] = registered;
      rememberVolumeColormap(SKIN_LAYER_PATH, 'meridian_skin');
      ensureLayerOrder(SKIN_LAYER_PATH);
      setVolumeMeshSources(prev => {
        if (prev.some(s => s.path === SKIN_LAYER_PATH)) return prev;
        const next = [...prev, { name: 'Skin', path: SKIN_LAYER_PATH }];
        next.sort((a, b) => (layerOrderRef.current.get(a.path) ?? Infinity) - (layerOrderRef.current.get(b.path) ?? Infinity));
        return next;
      });
      setLayerOpacity(prev => ({ ...prev, [SKIN_LAYER_PATH]: prev[SKIN_LAYER_PATH] ?? SKIN_OPACITY }));
      nv.updateGLVolume?.();
      nv.drawScene?.();
    } catch (err) {
      console.error('Skin layer failed:', err);
      addNotification(t('subjectRecap.skinFailed') + `: ${getApiErrorMessage(err)}`, 'error');
    } finally {
      setWarpingFile(prev => { const s = new Set(prev); s.delete(SKIN_LAYER_PATH); return s; });
    }
  };

  const loadMainVolume = async (relPath: string) => {
    if (!nvRef.current || !modRef.current) return;
    const loadSeq = viewerLoadSeqRef.current;
    let livePlan: LiveRegistrationPlan | null = null;
    try {
      // Load as NIfTI volume — shown raw immediately while live registration aligns it to the reference space
      const resolved = await resolveLiveDisplay(relPath);
      const alignedPath = resolved.alignedPath;
      livePlan = resolved.plan;
      if (loadSeq !== viewerLoadSeqRef.current) { if (livePlan) liveReg.discard(livePlan); return; }
      const url = apiUrl(`/subjects/${subject}/nifti-file?path=${encodeURIComponent(alignedPath)}`);
      const resp = await fetch(url);
      if (!resp.ok) throw new Error('Download failed');
      const ab = await resp.arrayBuffer();

      if (objectUrlRef.current) {
        URL.revokeObjectURL(objectUrlRef.current);
        objectUrlRef.current = null;
      }

      const nv = nvRef.current;
      const NVImage = modRef.current.NVImage;

      const filename = relPath.split('/').pop() || relPath;
      const mainImage = await NVImage.loadFromUrl({ url, buffer: ab, name: filename });
      mainImage.url = url;
      if (!maybeConvertDecToRgb(mainImage, relPath)) {
        mainImage.colormap = getVolumeColormapForPath(relPath, 'gray');
      }
      if (loadSeq !== viewerLoadSeqRef.current) { if (livePlan) liveReg.discard(livePlan); return; }

      ensureLayerOrder(relPath);
      liveReg.forgetAllExcept(relPath);
      await nv.loadVolumes([]);
      await nv.addVolume(mainImage);
      // Add the parsed image directly: loadVolumes([image]) would parse it again.
      volumeRef.current[relPath] = nv.volumes?.[0] ?? mainImage;
      if (livePlan) { liveReg.attach(relPath, volumeRef.current[relPath], livePlan); livePlan = null; }
      setVolumeSources(prev => {
        const next = [...prev.filter(v => v.path !== relPath), { url, name: filename, path: relPath }];
        next.sort((a, b) => (layerOrderRef.current.get(a.path) ?? Infinity) - (layerOrderRef.current.get(b.path) ?? Infinity));
        return next;
      });

      revealFileInTree(relPath);
    } catch (e) {
      console.error('[viewer] main volume load failed:', relPath, e);
      if (livePlan) liveReg.discard(livePlan);
    }
  };

  const loadVolume = async (relPath: string) => {
    if (!nvRef.current || !modRef.current?.NVImage) return;
    try {
      const alignedPath = await resolveDisplayPath(relPath);
      const url = apiUrl(`/subjects/${subject}/nifti-file?path=${encodeURIComponent(alignedPath)}`);
      const resp = await fetch(url);
      if (!resp.ok) throw new Error('Download failed');
      const ab = await resp.arrayBuffer();

      if (objectUrlRef.current) {
        URL.revokeObjectURL(objectUrlRef.current);
        objectUrlRef.current = null;
      }

      if (isDecLayerPath(relPath) && modRef.current?.NVImage) {
        const NVImage = modRef.current.NVImage;
        const decImg = await NVImage.loadFromUrl({ url, buffer: ab, name: relPath.split('/').pop() || relPath });
        decImg.url = url;
        maybeConvertDecToRgb(decImg, relPath);
        ensureLayerOrder(relPath);
        liveReg.forgetAllExcept(relPath);
        await nvRef.current.loadVolumes([]);
        await nvRef.current.addVolume(decImg);
        volumeRef.current[relPath] = nvRef.current.volumes?.[0] ?? decImg;
        setVolumeSources(prev => {
          const next = [...prev.filter(v => v.path !== relPath), { url, name: relPath.split('/').pop() || relPath, path: relPath }];
          next.sort((a, b) => (layerOrderRef.current.get(a.path) ?? Infinity) - (layerOrderRef.current.get(b.path) ?? Infinity));
          return next;
        });
        return;
      }

      ensureLayerOrder(relPath);
      const volume = await modRef.current.NVImage.loadFromUrl({
        url, buffer: ab,
        name: relPath.split('/').pop() || relPath,
        colormap: getVolumeColormapForPath(relPath, 'gray'),
      });
      volume.url = url;
      liveReg.forgetAllExcept(relPath);
      await nvRef.current.loadVolumes([]);
      await nvRef.current.addVolume(volume);
      if (volume) {
        volumeRef.current[relPath] = volume;
        setVolumeSources(prev => {
          const next = [...prev.filter(v => v.path !== relPath), { url, name: relPath.split('/').pop() || relPath, path: relPath }];
          next.sort((a, b) => (layerOrderRef.current.get(a.path) ?? Infinity) - (layerOrderRef.current.get(b.path) ?? Infinity));
          return next;
        });
      }
    } catch { /* best-effort, safe to ignore */ }
  };

  const loadAsegAsMainVolume = async (relPath: string) => {
    if (!nvRef.current || !modRef.current) return;
    const loadSeq = viewerLoadSeqRef.current;
    try {
      // Load as NIfTI volume via the label-24-stripped endpoint — align first
      const alignedPath = await resolveDisplayPath(relPath);
      if (loadSeq !== viewerLoadSeqRef.current) return;
      const url = apiUrl(`/subjects/${subject}/aseg-without-label24?path=${encodeURIComponent(alignedPath)}`);
      const resp = await fetch(url);
      if (!resp.ok) throw new Error('Download failed');
      const ab = await resp.arrayBuffer();

      if (asegObjectUrlRef.current) {
        URL.revokeObjectURL(asegObjectUrlRef.current);
        asegObjectUrlRef.current = null;
      }

      const nv = nvRef.current;
      const NVImage = modRef.current.NVImage;

      // Extract filename from Content-Disposition header or use a default with extension
      const contentDisposition = resp.headers.get('Content-Disposition');
      let filename = 'aseg_no24.nii.gz';
      if (contentDisposition) {
        const match = contentDisposition.match(/filename[^;=\n]*=((['"]).*?\2|[^;\n]*)/);
        if (match && match[1]) {
          filename = match[1].replace(/['"]/g, '');
        }
      }

      // Load processed aseg as the main volume with proper filename
      const asegImage = await NVImage.loadFromUrl({ url, buffer: ab, name: filename });
      asegImage.url = url;
      asegImage.colormap = getVolumeColormapForPath(relPath, 'jet');
      asegImage.opacity = 1;
      if (loadSeq !== viewerLoadSeqRef.current) return;

      ensureLayerOrder(relPath);
      liveReg.forgetAllExcept(relPath);
      await nv.loadVolumes([]);
      prepareAsegImageBeforeAdd(relPath, asegImage);
      await nv.addVolume(asegImage);
      volumeRef.current[relPath] = nv.volumes?.[0] ?? asegImage;
      setVolumeSources(prev => {
        const next = [...prev.filter(v => v.path !== relPath), { url, name: filename, path: relPath }];
        next.sort((a, b) => (layerOrderRef.current.get(a.path) ?? Infinity) - (layerOrderRef.current.get(b.path) ?? Infinity));
        return next;
      });

      revealFileInTree(relPath);
      setupAsegLayer(relPath);
    } catch { /* best-effort, safe to ignore */ }
  };

  const loadLesionAsOverlay = async (relPath: string) => {
    if (!nvRef.current || !modRef.current) return;
    try {
      const alignedPath = await resolveDisplayPath(relPath);
      const url = apiUrl(`/subjects/${subject}/nifti-file?path=${encodeURIComponent(alignedPath)}`);
      const resp = await fetch(url);
      if (!resp.ok) throw new Error('Download failed');
      const ab = await resp.arrayBuffer();

      if (lesionObjectUrlRef.current) {
        URL.revokeObjectURL(lesionObjectUrlRef.current);
        lesionObjectUrlRef.current = null;
      }

      const nv = nvRef.current;
      const NVImage = modRef.current.NVImage;

      const filename = relPath.split('/').pop() || 'lesion.nii.gz';

      // Load lesion as an overlay volume with colormap
      const lesionImage = await NVImage.loadFromUrl({ url, buffer: ab, name: filename });
      lesionImage.url = url;
      // Set lesion as a colored overlay - use a distinct color
      lesionImage.colormap = getVolumeColormapForPath(relPath, 'meridian_mask_red');
      lesionImage.opacity = layerOpacity[relPath] ?? 0.6;
      ensureLayerOrder(relPath);
      liveReg.forgetAllExcept(relPath);
      await nv.loadVolumes([]);
      await nv.addVolume(lesionImage);
      volumeRef.current[relPath] = nv.volumes?.[0] ?? lesionImage;
      setVolumeSources(prev => {
        const next = prev.some(v => v.path === relPath) ? prev : [...prev, { url, name: filename, path: relPath }];
        next.sort((a, b) => (layerOrderRef.current.get(a.path) ?? Infinity) - (layerOrderRef.current.get(b.path) ?? Infinity));
        return next;
      });
      revealFileInTree(relPath);
    } catch { /* best-effort, safe to ignore */ }
  };

  // Add the lesion as an overlay volume alongside an already-loaded main volume,
  // without disturbing other loaded layers (uses addVolume, not loadVolumes).
  const loadLesionOverlayVolume = async (relPath: string) => {
    if (!nvRef.current || !modRef.current) return;
    try {
      const NVImage = modRef.current.NVImage;
      const filename = relPath.split('/').pop() || 'lesion.nii.gz';
      const fetchImage = async (p: string) => {
        const u = apiUrl(`/subjects/${subject}/nifti-file?path=${encodeURIComponent(p)}`);
        const resp = await fetch(u);
        if (!resp.ok) throw new Error('Download failed');
        const ab = await resp.arrayBuffer();
        const img = await NVImage.loadFromUrl({ url: u, buffer: ab, name: filename });
        img.url = u;
        return { image: img, url: u };
      };
      // A native lesion on a live-registered parent's grid loads raw and follows the parent's display matrix.
      let maskParent: string | null = null;
      let loaded: { image: any; url: string };
      if (isFollowableMask(relPath) && liveReg.hasFollowCandidates()) {
        const r = await loadMaskFollowingParent(relPath, {
          loadImage: fetchImage,
          findParent: (l) => liveReg.findGridParent(gridOf(l.image)),
          resolveAligned: (p) => resolveDisplayPath(p),
        });
        loaded = r.loaded;
        maskParent = r.parent;
      } else {
        loaded = await fetchImage(await resolveDisplayPath(relPath));
      }

      if (lesionObjectUrlRef.current) {
        URL.revokeObjectURL(lesionObjectUrlRef.current);
        lesionObjectUrlRef.current = null;
      }

      const nv = nvRef.current;
      const { image: lesionImage, url } = loaded;

      lesionImage.colormap = getVolumeColormapForPath(relPath, 'meridian_mask_red');
      lesionImage.opacity = layerOpacity[relPath] ?? 0.6;
      ensureLayerOrder(relPath);
      if (typeof nv.addVolume !== 'function') return;
      await nv.addVolume(lesionImage);
      volumeRef.current[relPath] = lesionImage;
      if (maskParent) liveReg.follow(relPath, lesionImage, maskParent);
      setVolumeOverlayMap(prev => ({ ...prev, [relPath]: lesionImage.id }));
      setVolumeSources(prev => {
        const next = prev.some(v => v.path === relPath) ? prev : [...prev, { url, name: filename, path: relPath }];
        next.sort((a, b) => (layerOrderRef.current.get(a.path) ?? Infinity) - (layerOrderRef.current.get(b.path) ?? Infinity));
        return next;
      });
      revealFileInTree(relPath);
      reorderVolumesToMatchOrder();

    } catch (e) {
      console.error('[loadLesionOverlayVolume] failed to add lesion overlay:', e);
    }
  };

// Lesion layers load as volume overlays with true 3D depth sorting against tracts.
// Depth comes from the same voxel samples that supply the visible color.
  const loadLesionLayer = async (relPath: string) => {
    if (!nvRef.current || !modRef.current) return;
    // Empty / unreadable masks must never reach NiiVue: an all-zero volume
    // (cal_min == cal_max == 0) poisons the GL volume state and can blank the
    // main image too. A failed precheck counts as "skip", not "proceed".
    const checkNonzero = async () => {
      const r = await axios.get(`${API}/subjects/${subject}/nifti-nonzero`, { params: { path: relPath } });
      return r.data.has_nonzero as boolean;
    };
    let hasNonzero: boolean;
    try {
      try {
        hasNonzero = await checkNonzero();
      } catch {
        await new Promise(res => setTimeout(res, 500));
        hasNonzero = await checkNonzero();
      }
    } catch (err) {
      // Never load an unverified lesion.
      console.warn(`[lesion] skipped ${relPath}: nifti-nonzero precheck failed`, err);
      addNotification(t('subjectRecap.lesionCheckFailed'), 'warning');
      return;
    }
    if (hasNonzero === false) {
      console.warn(`[lesion] skipped ${relPath}: mask has no nonzero voxels`);
      addNotification(t('subjectRecap.emptyLesionMask'), 'warning');
      return;
    }
    if (firstAnatVolume && firstAnatVolume !== relPath) {
      await loadLesionOverlayVolume(relPath);
    } else {
      await loadLesionAsOverlay(relPath);
    }
  };

  const selectedAtlas = parcellationAtlases.find(a => a.atlas_id === selectedAtlasId) ?? null;
  const selectedNetworksArray = Array.from(selectedNetworks).sort();

  // Direct network name to colormap mapping
  const networkColormapMap: Record<string, string> = {
    // 7-network Yeo
    'Visual': 'bone',
    'Somatomotor': 'blue',
    'SomMot': 'blue',
    'DorsalAttention': 'green',
    'DorsAtt': 'green',
    'VentralAttention': 'violet',
    'SalVenAttn': 'violet',
    'Limbic': 'warm',
    'Frontoparietal': 'red',
    'Cont': 'red',
    'DefaultMode': 'mako',
    'Default': 'mako',
    // 17-network Yeo (subnetworks inherit parent colors)
    'VisualPeriphery': 'bone',
    'VisualCentral': 'bone',
    'SomatomotorHand': 'blue',
    'SomatomotorMouth': 'blue',
    'SomatomotorTrunk': 'blue',
    'DorsalAttentionA': 'green',
    'DorsalAttentionB': 'green',
    'VentralAttentionA': 'violet',
    'VentralAttentionB': 'violet',
    'LimbicOFC': 'warm',
    'LimbicTempPole': 'warm',
    'FrontoparietalA': 'red',
    'FrontoparietalB': 'red',
    'DefaultModeA': 'mako',
    'DefaultModeB': 'mako',
    'DefaultModeC': 'mako',
    // Fallback
    'n/a': 'gold',
  };

  // Get colormap for a network with fallback
  const getNetworkColormap = (netName: string): string => {
    // Try exact match first
    if (networkColormapMap[netName]) {
      return networkColormapMap[netName];
    }
    // Try partial match for variations
    for (const [key, cmap] of Object.entries(networkColormapMap)) {
      if (netName.includes(key) || key.includes(netName)) {
        return cmap;
      }
    }
    // Fallback to gold for unmapped networks
    return 'gold';
  };

  // Network base color: per-network user override first (palette picker),
  // then the default family mapping.
  const getNetworkBaseColor = (netName: string, key?: string): [number, number, number, number] => {
    if (key) {
      const override = networkColorOverridesRef.current[key];
      if (override) return override;
    }
    const colorMap: Record<string, [number, number, number, number]> = {
      green: [0, 190, 90, 255],
      blue: [40, 105, 255, 255],
      mako: [0, 150, 200, 255],
      red: [245, 45, 55, 255],
      violet: [150, 65, 245, 255],
      warm: [255, 150, 0, 255],
      bone: [200, 180, 150, 255],
      gold: [255, 200, 0, 255],
    };
    return colorMap[getNetworkColormap(netName)] || [255, 255, 255, 255];
  };

  const registerNetworkLabelColormap = (
    nv: any,
    atlas: AtlasInfo,
    netType: '7networks' | '17networks',
    netName: string,
    key?: string,
    colorOverride?: [number, number, number, number],
  ): string => {
    const safeName = `${atlas.atlas_id}_${netType}_${netName}`.replace(/[^A-Za-z0-9_-]/g, '_');
    const baseColor = colorOverride ?? getNetworkBaseColor(netName, key);
    // Include the base color in the cache key so a recolor re-registers a fresh
    // colormap instead of hitting the stale cached one.
    const colormapName = `meridian_network_${safeName}_${baseColor.slice(0, 3).join('_')}`;
    if (!customColormapsRegisteredRef.current.has(colormapName)) {
      const [baseR, baseG, baseB] = baseColor;
      const cmap: NiiVueColorMap = {
        R: [baseR, baseR, baseR],
        G: [baseG, baseG, baseG],
        B: [baseB, baseB, baseB],
        A: [0, 255, 255],
        I: [0, 1, 255],
        labels: ['background', netName, netName],
      };
      try {
        nv.addColormap?.(colormapName, cmap);
        nv.refreshColormaps?.();
        customColormapsRegisteredRef.current.add(colormapName);
      } catch (e) {
        return getNetworkColormap(netName);
      }
    }
    return colormapName;
  };

  // Get display name for a network (convert abbreviations to full names)
  const getNetworkDisplayName = (netName: string): string => {
    // 7-network Yeo mapping
    const sevenNetworkMap: Record<string, string> = {
      'Cont': 'Control',
      'SalVentAttn': 'Ventral Attention',
      'DorsAttn': 'Dorsal Attention',
      'Default': 'Default Mode',
      'Vis': 'Visual',
      'SomMot': 'Somatomotor',
      'Limbic': 'Limbic',
      'n/a': 'Subcortical',
      'N/a': 'Subcortical',
      'N/A': 'Subcortical',
    };

    // 17-network Yeo mapping (subnetworks)
    const seventeenNetworkMap: Record<string, string> = {
      'VisPeri': 'Visual Periphery',
      'VisCent': 'Visual Central',
      'SomMotA': 'Somatomotor A',
      'SomMotB': 'Somatomotor B',
      'DorsAttnA': 'Dorsal Attention A',
      'DorsAttnB': 'Dorsal Attention B',
      'VentAttnA': 'Ventral Attention A',
      'VentAttnB': 'Ventral Attention B',
      'SalVentAttnA': 'Ventral Attention A',
      'SalVentAttnB': 'Ventral Attention B',
      'LimbicA': 'Limbic A',
      'LimbicB': 'Limbic B',
      'LimbicOFC': 'Limbic OFC',
      'LimbicTempPole': 'Limbic Temporal Pole',
      'TempPar': 'Temporo-parietal',
      'ContA': 'Control A',
      'ContB': 'Control B',
      'ContC': 'Control C',
      'DefaultA': 'Default Mode A',
      'DefaultB': 'Default Mode B',
      'DefaultC': 'Default Mode C',
    };

    // Check 7-network map first
    if (sevenNetworkMap[netName]) {
      return sevenNetworkMap[netName];
    }

    // Check 17-network map
    if (seventeenNetworkMap[netName]) {
      return seventeenNetworkMap[netName];
    }

    // Return original name if no mapping found
    return netName;
  };

  // Load a Yeo network parcellation overlay into Niivue (volumetric in 2D, automatic glass surface in 3D)
  const loadNetworkOverlay = async (atlas: AtlasInfo, netType: '7networks' | '17networks', netName: string) => {
    if (!nvRef.current || !modRef.current) return;
    const key = `${atlas.atlas_id}::${netType}::${netName}`;
    const token = (networkOverlayTokenRef.current[key] ?? 0) + 1;
    networkOverlayTokenRef.current[key] = token;
    networkDesiredRef.current[key] = true;
    setHiddenNetworks(prev => {
      const next = new Set(prev);
      next.delete(key);
      return next;
    });
    setNetworkLoading(prev => new Set(prev).add(key));
    setNetworkError(prev => ({ ...prev, [key]: '' }));
    try {
      const url = apiUrl(`/subjects/${subject}/parcellation-network?dseg_path=${encodeURIComponent(atlas.dseg_path)}&network_type=${netType}&network_name=${encodeURIComponent(netName)}`);
      const resp = await fetch(url);
      if (!resp.ok) {
        const err = await resp.json().catch(() => ({ detail: resp.statusText }));
        throw new Error(err.detail || resp.statusText);
      }
      const ab = await resp.arrayBuffer();
      if (!networkDesiredRef.current[key] || networkOverlayTokenRef.current[key] !== token) return;

      const nv = nvRef.current;
      const colormapName = registerNetworkLabelColormap(nv, atlas, netType, netName, key);
      const NVImage = modRef.current.NVImage;
      const filename = `${atlas.atlas_id}_${netType}_${netName}.nii.gz`;
      const netImage = await NVImage.loadFromUrl({ url, buffer: ab, name: filename });
      netImage.url = url;
      netImage.colormap = colormapName;
      netImage.cal_min = 0;
      netImage.cal_max = 1;
      netImage.opacity = 0.75;
      if (!networkDesiredRef.current[key] || networkOverlayTokenRef.current[key] !== token) {
        return;
      }
      nv.addVolume?.(netImage);
      networkVolumeIndexRef.current[key] = (nv.volumes?.length ?? 1) - 1;
      networkVolumeRef.current[key] = netImage;
      setNetworkVolTick(t => t + 1);
      setSelectedNetworks(prev => new Set(prev).add(key));
      nv.updateGLVolume?.();
    } catch (e: any) {
      console.error('Failed to load network overlay:', e);
      setNetworkError(prev => ({ ...prev, [key]: getApiErrorMessage(e) }));
    } finally {
      setNetworkLoading(prev => {
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
    }
  };

  // Remove a specific network overlay from Niivue
  const unloadNetworkOverlay = (key: string, opts?: { keepInList?: boolean }) => {
    const nv = nvRef.current;
    if (!nv) return;
    networkDesiredRef.current[key] = false;
    networkOverlayTokenRef.current[key] = (networkOverlayTokenRef.current[key] ?? 0) + 1;
    networkStreamlineDesiredRef.current[key] = false;
    networkStreamlineTokenRef.current[key] = (networkStreamlineTokenRef.current[key] ?? 0) + 1;
    // Remove volume by object identity. The previously-used networkVolumeIndexRef
    // fallback removed by stored index, which goes stale the moment any earlier
    // volume is removed, deleting the wrong layer. Identity is always correct.
    const volumeObj = networkVolumeRef.current[key];
    if (volumeObj) {
      removeVolumeFromNiivue(volumeObj);
      delete networkVolumeRef.current[key];
      setNetworkVolTick(t => t + 1);
    }
    // Remove streamline mesh
    const streamlineMeshObj = networkMeshRef.current[key];
    if (streamlineMeshObj) {
      removeMeshFromNiivue(streamlineMeshObj);
      delete networkMeshRef.current[key];
      bumpMeshMaps();
    }
    if (networkOverlayUrlRef.current[key]) {
      URL.revokeObjectURL(networkOverlayUrlRef.current[key]);
      delete networkOverlayUrlRef.current[key];
    }
    delete networkVolumeIndexRef.current[key];
    if (!opts?.keepInList) {
      setSelectedNetworks(prev => {
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
      setHiddenNetworks(prev => {
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
    }
    setNetworkError(prev => {
      const next = { ...prev };
      delete next[key];
      return next;
    });
    setNetworkStreamlinesVisible(prev => {
      const next = { ...prev };
      delete next[key];
      return next;
    });
    nv.updateGLVolume?.();
    nv.drawScene?.();
  };

  const toggleNetworkOverlayVisibility = (key: string) => {
    if (networkLoading.has(key)) return;
    const parts = key.split('::');
    const atlasId = parts[0];
    const netType = parts[1] as '7networks' | '17networks';
    const netName = parts.slice(2).join('::');
    const atlas = parcellationAtlases.find(a => a.atlas_id === atlasId);
    if (!atlas) return;
    if (hiddenNetworks.has(key)) {
      setHiddenNetworks(prev => {
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
      void loadNetworkOverlay(atlas, netType, netName);
    } else {
      unloadNetworkOverlay(key, { keepInList: true });
      setHiddenNetworks(prev => new Set(prev).add(key));
    }
  };

  // Toggle streamline visibility for a specific network
  const toggleNetworkStreamlines = async (key: string) => {
    const nv = nvRef.current;
    if (!nv || !modRef.current?.NVMesh) return;
    const isVisible = networkStreamlinesVisible[key];
    const parts = key.split('::');
    const atlasId = parts[0];
    const netType = parts[1];
    const netName = parts[2];
    const selectedAtlas = parcellationAtlases.find(a => a.atlas_id === atlasId);
    if (!selectedAtlas) return;
    try {
      if (isVisible) {
        networkStreamlineDesiredRef.current[key] = false;
        networkStreamlineTokenRef.current[key] = (networkStreamlineTokenRef.current[key] ?? 0) + 1;
        const meshObj = networkMeshRef.current[key];
        if (meshObj) {
          removeMeshFromNiivue(meshObj);
          delete networkMeshRef.current[key];
          bumpMeshMaps();
        }
        nv.updateGLVolume?.();
      nv.drawScene?.();
      } else {
        const token = (networkStreamlineTokenRef.current[key] ?? 0) + 1;
        networkStreamlineTokenRef.current[key] = token;
        networkStreamlineDesiredRef.current[key] = true;
        // Ensure canvas and gl context are initialized
        if (!nv.canvas) {
          nv.attachToCanvas(canvasRef.current);
          try { ensureViewerDepthPatches(nv); } catch { /* best-effort, safe to ignore */ }
        }
        if (!nv.canvas.gl) {
          nv.canvas.gl = nv.canvas.getContext('webgl2') || nv.canvas.getContext('webgl');
          if (!nv.canvas.gl) {
            return;
          }
          try { ensureViewerDepthPatches(nv); } catch { /* best-effort, safe to ignore */ }
        } else {
          try { ensureViewerDepthPatches(nv); } catch { /* best-effort, safe to ignore */ }
        }

        // Get or construct streamline URL
        let streamlineUrl = networkStreamlineUrlRef.current[key];
        if (!streamlineUrl) {
          streamlineUrl = apiUrl(`/subjects/${subject}/network-streamlines?atlas_id=${encodeURIComponent(selectedAtlas.atlas_id)}&network_type=${encodeURIComponent(netType)}&network_name=${encodeURIComponent(netName)}`);
          networkStreamlineUrlRef.current[key] = streamlineUrl;
        }

        const NVMesh = modRef.current.NVMesh;
        const streamlineMesh = {
          url: streamlineUrl,
          name: `streamlines_${key}.tck`,
          path: `streamlines_${key}.tck`,
          gl: nv.canvas.gl
        };
        const newMeshObj = await NVMesh.loadFromUrl(streamlineMesh);
        if (!networkStreamlineDesiredRef.current[key] || networkStreamlineTokenRef.current[key] !== token) {
          return;
        }
        newMeshObj.name = `streamlines_${key}.tck`;
        await nv.addMesh(newMeshObj);
        applyMeshColor(newMeshObj, getNetworkBaseColor(netName, key));
        const registeredMesh = nv.meshes?.find((m: any) => m.id === (newMeshObj as any).id) ?? newMeshObj;
        if (!networkStreamlineDesiredRef.current[key] || networkStreamlineTokenRef.current[key] !== token) {
          removeMeshFromNiivue(registeredMesh);
          nv.updateGLVolume?.();
      nv.drawScene?.();
          return;
        }
        nv.setMeshProperty(registeredMesh.id, 'fiberDecimationStride', 10);
        networkMeshRef.current[key] = registeredMesh;
        bumpMeshMaps();
        nv.updateGLVolume?.();
      nv.drawScene?.();
      }
      setNetworkStreamlinesVisible(prev => ({ ...prev, [key]: !isVisible }));
    } catch { /* best-effort, safe to ignore */ }
  };

  // Unload all network overlays
  const unloadAllNetworkOverlays = () => {
    const nv = nvRef.current;
    if (!nv) return;
    for (const key of Array.from(selectedNetworks)) {
      networkDesiredRef.current[key] = false;
      networkOverlayTokenRef.current[key] = (networkOverlayTokenRef.current[key] ?? 0) + 1;
      networkStreamlineDesiredRef.current[key] = false;
      networkStreamlineTokenRef.current[key] = (networkStreamlineTokenRef.current[key] ?? 0) + 1;
      const volumeObj = networkVolumeRef.current[key];
      if (volumeObj) removeVolumeFromNiivue(volumeObj);
      const meshObj = networkMeshRef.current[key];
      if (meshObj) {
        removeMeshFromNiivue(meshObj);
        delete networkMeshRef.current[key];
        bumpMeshMaps();
      }
      if (networkOverlayUrlRef.current[key]) {
        URL.revokeObjectURL(networkOverlayUrlRef.current[key]);
        delete networkOverlayUrlRef.current[key];
      }
      delete networkVolumeRef.current[key];
      delete networkVolumeIndexRef.current[key];
    }
    networkMeshRef.current = {};
    bumpMeshMaps();
    networkVolumeRef.current = {};
    setNetworkVolTick(t => t + 1);
    setSelectedNetworks(new Set());
    setHiddenNetworks(new Set());
    setNetworkError({});
    setNetworkStreamlinesVisible({});
    nv.updateGLVolume?.();
    nv.drawScene?.();
  };

  // Recolor a network (palette picker): update override, restyle streamline mesh,
  // re-register the solid colormap for the network volume, and re-tint 3D glass.
  const [networkColorTick, setNetworkColorTick] = useState(0);
  const setNetworkColor = (key: string, color: [number, number, number, number]) => {
    networkColorOverridesRef.current[key] = color;
    setNetworkColorTick(t => t + 1);
    const parts = key.split('::');
    const atlasId = parts[0];
    const netType = parts[1] as '7networks' | '17networks';
    const netName = parts[2];
    const atlas = parcellationAtlases.find(a => a.atlas_id === atlasId);
    const nv = nvRef.current;

    const streamlineMeshObj = networkMeshRef.current[key];
    if (streamlineMeshObj) applyMeshColor(streamlineMeshObj, color);

    const volumeObj = networkVolumeRef.current[key];
    if (nv && volumeObj && atlas) {
      try {
        const cmapName = registerNetworkLabelColormap(nv, atlas, netType, netName, key, color);
        volumeObj.colormap = cmapName;
        if (volumeObj.id && typeof nv.setColormap === 'function') nv.setColormap(volumeObj.id, cmapName);
      } catch { /* best-effort, safe to ignore */ }
    }
    glassSurfaces.recolor(false);
    nv?.updateGLVolume?.();
    nv?.drawScene?.();
  };

  const handleLayerOpacityChange = (nvIndex: number, path: string, userValue: number) => {
    layerOpacityRef.current[path] = userValue;
    setLayerOpacity(prev => ({ ...prev, [path]: userValue }));
    applyLayerOpacity(nvIndex, path, effectiveOpacity(userValue, ghostPaths.has(path)));
  };

  // Draws a layer at `value` without touching the user's chosen opacity.
  const applyLayerOpacity = (nvIndex: number, path: string, value: number) => {
    const nv = nvRef.current;
    // Update mesh opacity if this path is loaded as a mesh
    const meshObj = volumeMeshMapRef.current[path];
    if (meshObj) {
      try {
        nv.setMeshProperty?.(meshObj.id, 'opacity', value);
        syncMeshXRay();
        nv.updateGLVolume?.();
        nv.drawScene?.();
        return;
      } catch { /* best-effort, safe to ignore */ }
    }
    // Resolve the live nv.volumes index by object identity. The nvIndex passed
    // from the tree row is a volumeSources index, whose order does NOT match
    // nv.volumes, so trusting it dims the wrong layer (e.g. hiding the lesion
    // instead of the skull-stripped volume). Mirrors handleVolumeColormapChange.
    if (nv && nv.setOpacity) {
      const volObj = volumeRef.current[path];
      const overlayId = volumeOverlayMap[path];
      const liveIndex = nv.volumes?.findIndex(
        (v: any) => v === volObj || (volObj && v?.id === volObj?.id) || (overlayId && v?.id === overlayId)
      ) ?? -1;
      const targetIndex = liveIndex >= 0 ? liveIndex : nvIndex;
      // Only apply if we found the correct volume; never fall back to a name-based guess that could hit another layer
      if (targetIndex >= 0) {
        try { nv.setOpacity(targetIndex, value); } catch { /* best-effort, safe to ignore */ }
      }
    }
    glassSurfaces.refresh(false);
    syncMeshXRay();
    nv.updateGLVolume?.();
    nv.drawScene?.();
  };

  const setGhost = (path: string, on: boolean) =>
    setGhostPaths(prev => {
      if (prev.has(path) === on) return prev;
      const next = new Set(prev);
      if (on) next.add(path); else next.delete(path);
      return next;
    });

  // solid -> ghost -> hidden -> solid. Hidden reuses the existing hide paths.
  const cycleFileMode = (path: string) => {
    const mode = modeOf(!loadedLayerPaths.has(path), ghostPaths.has(path));
    const next = nextMode(mode);
    if (next === 'ghost') {
      setGhost(path, true);
      // Glass surfaces follow the ghost opacity through applyLayerOpacity.
      applyLayerOpacity(-1, path, effectiveOpacity(layerOpacityRef.current[path] ?? layerOpacity[path] ?? 1.0, true));
    } else {
      setGhost(path, false);
      toggleFileVisibility(path);
    }
  };

  const cycleTractMode = (path: string) => {
    if (isVirtualTractPath(path)) {
      setGhost(path, false);
      toggleTractVisibility(path);
      return;
    }
    const next = nextMode(modeOf(hiddenTractsRef.current.has(path), ghostPaths.has(path)));
    setGhost(path, next === 'ghost');
    if (next !== 'ghost') toggleTractVisibility(path);
  };

  // Toggle tract selection and manage expansion state
  const toggleTractSelection = async (path: string) => {
    // Virtual ROI groups have no mesh — selecting just activates/expands them.
    if (isVirtualTractPath(path)) {
      if (selectedTractsRef.current.has(path)) {
        const nextSel = new Set(selectedTractsRef.current);
        nextSel.delete(path);
        selectedTractsRef.current = nextSel;
        setSelectedTracts(nextSel);
        if (hiddenTractsRef.current.has(path)) {
          const nextHid = new Set(hiddenTractsRef.current);
          nextHid.delete(path);
          hiddenTractsRef.current = nextHid;
          setHiddenTracts(nextHid);
        }
        removeTractROIs(path);
        if (expandedTractROI === path) setExpandedTractROI(null);
        if (activeTractPath === path) setActiveTractPath(null);
      } else {
        const nextSel = new Set(selectedTractsRef.current);
        nextSel.add(path);
        selectedTractsRef.current = nextSel;
        setSelectedTracts(nextSel);
        if (hiddenTractsRef.current.has(path)) {
          const nextHid = new Set(hiddenTractsRef.current);
          nextHid.delete(path);
          hiddenTractsRef.current = nextHid;
          setHiddenTracts(nextHid);
        }
        setExpandedTractROI(path);
        setActiveTractPath(path);
        void loadTractROIs(path);
      }
      return;
    }
    if (selectedTractsRef.current.has(path)) {
      const nextSel = new Set(selectedTractsRef.current);
      nextSel.delete(path);
      selectedTractsRef.current = nextSel;
      setSelectedTracts(nextSel);
      if (hiddenTractsRef.current.has(path)) {
        const nextHid = new Set(hiddenTractsRef.current);
        nextHid.delete(path);
        hiddenTractsRef.current = nextHid;
        setHiddenTracts(nextHid);
      }
      removeTractROIs(path);
      if (expandedTractROI === path) setExpandedTractROI(null);
      if (activeTractPath === path) setActiveTractPath(null);
    } else {
      const nextSel = new Set(selectedTractsRef.current);
      nextSel.add(path);
      selectedTractsRef.current = nextSel;
      setSelectedTracts(nextSel);
      if (hiddenTractsRef.current.has(path)) {
        const nextHid = new Set(hiddenTractsRef.current);
        nextHid.delete(path);
        hiddenTractsRef.current = nextHid;
        setHiddenTracts(nextHid);
      }
      setExpandedTractROI(path);
      setActiveTractPath(path);
      void loadTractROIs(path);
    }
  };

  const toggleTractVisibility = (path: string) => {
    const next = new Set(hiddenTractsRef.current);
    const hiding = !next.has(path);
    if (hiding) next.add(path); else next.delete(path);
    hiddenTractsRef.current = next;
    setHiddenTracts(next);
    syncVisibleDrawingFromFull({ hiddenTracts: next });
    if (hiding) {
      const curLbl = labelsRef.current.find(l => l.value === selectedLabelRef.current);
      if (curLbl?.tractPath === path) {
        const nextVisible = labelsRef.current.find(
          l => !next.has(l.tractPath) && !hiddenLabelsRef.current.has(l.value)
        );
        if (nextVisible) {
          setSelectedLabel(nextVisible.value);
          if (nvRef.current?.setPenValue && drawTool !== 'erase') nvRef.current.setPenValue(nextVisible.value);
        }
      }
    }
  };

  // ── ROI mode & mutual exclusivity ─────────────────────────────────────────
  // ROI, tract-edit and resection are exclusive modes; peel/contrast overlays
  // can stay active alongside any of them.

  // Create a fresh sidebar "tract" group for ROIs (backed on disk by
  // segmentations/roi/<base> once masks are drawn) plus its first ROI.
  const addLabelRef = useRef<(tractPath: string) => void>(() => {});
  const createRoiGroup = (prefix = 'Untitled') => {
    roiGroupCounterRef.current += 1;
    const n = roiGroupCounterRef.current;
    const safeBase = sanitizeEntityName(`${prefix}_${n}`) || `Untitled_${n}`;
    const group = { name: safeBase, path: `generated/roi_groups/${safeBase}` };
    setRoiGroups(prev => (prev.some(g => g.path === group.path) ? prev : [...prev, group]));
    const nextSel = new Set(selectedTractsRef.current);
    nextSel.add(group.path);
    selectedTractsRef.current = nextSel;
    setSelectedTracts(nextSel);
    if (hiddenTractsRef.current.has(group.path)) {
      const nextHid = new Set(hiddenTractsRef.current);
      nextHid.delete(group.path);
      hiddenTractsRef.current = nextHid;
      setHiddenTracts(nextHid);
    }
    setExpandedTractROI(group.path);
    setActiveTractPath(group.path);
    setInspectCat('tracts');
    addNotification(t('visualization.roiGroupCreated', { name: group.name }), 'success', 2500);
    // Seed the group with one ROI so drawing has an immediate target.
    window.setTimeout(() => addLabelRef.current(group.path), 0);
    return group;
  };

  const removeRoiGroup = (path: string) => {
    const groupName = path.split('/').pop() || path;
    cancelPendingTractRoiAutosave(path);
    removeTractROIs(path);
    const nextSel = new Set(selectedTractsRef.current);
    nextSel.delete(path);
    selectedTractsRef.current = nextSel;
    setSelectedTracts(nextSel);
    if (hiddenTractsRef.current.has(path)) {
      const nextHid = new Set(hiddenTractsRef.current);
      nextHid.delete(path);
      hiddenTractsRef.current = nextHid;
      setHiddenTracts(nextHid);
    }
    setGhost(path, false);
    setRoiGroups(prev => prev.filter(g => g.path !== path));
    if (expandedTractROI === path) setExpandedTractROI(null);
    if (activeTractPath === path) setActiveTractPath(null);
    void axios.delete(`${API}/subjects/${subject}/delete-tract`, {
      params: { tract_path: path },
    }).then(() =>
      axios.get(`${API}/subjects/${subject}/nifti-tree`).then((treeResp) => {
        treeRef.current = treeResp.data;
        setTree(treeResp.data);
      }).catch(() => {})
    ).catch(() => {});
    addNotification(t('visualization.roiGroupRemoved', { groupName }), 'info', 3000);
  };

  // Toolbox bookkeeping for mode toggles: turning a mode off closes only its
  // own flyout; turning one on never closes the independent peel/contrast
  // overlays (they may coexist with any mode).
  const swapModeToolbox = (turningOff: boolean, id: ToolboxId) => {
    setActiveToolbox(prev => {
      if (prev === 'peel' || prev === 'contrast') return prev;
      if (turningOff) return prev === id ? null : prev;
      return prev === id ? null : id;
    });
  };

  const toggleRoiMode = () => {
    swapModeToolbox(roiMode, 'roi');
    if (roiMode) {
      setRoiMode(false);
      return;
    }
    // Exclusive with the other modes.
    if (resection.enabled) resection.setEnabled(false);
    if (tractEditor.editMode) tractEditor.toggleEditMode();
    exitWandEraseMode();
    setDrawTool(prevTool => (prevTool === 'none' ? 'brush' : prevTool));
    setRoiMode(true);
    // Attach to the active tract when one is selected; otherwise mint a new
    // tract with its first ROI.
    const targetPath = activeTractPath;
    if (targetPath && selectedTractsRef.current.has(targetPath)) {
      setExpandedTractROI(targetPath);
      setActiveTractPath(targetPath);
      const tractROIList = labels.filter(l => l.tractPath === targetPath);
      if (tractROIList.length === 0) {
        // Selected tract has no ROIs yet — seed one so drawing has a target.
        window.setTimeout(() => addLabelRef.current(targetPath), 0);
      } else if (!tractROIList.some(l => l.value === selectedLabel)) {
        selectRoiLabel(tractROIList[0].value);
      }
    } else {
      createRoiGroup('Untitled');
    }
  };

  const toggleTractEditSafe = useCallback(() => {
    if (!tractEditor.editMode && resection.isDisplaced()) {
      tractEditor.toggleEditMode(); // refuses and says why; leave the current mode as it is
      return;
    }
    swapModeToolbox(tractEditor.editMode, 'tract');
    if (!tractEditor.editMode) {
      if (resection.enabled) resection.setEnabled(false);
      setRoiMode(false);
      exitWandEraseMode();
    }
    tractEditor.toggleEditMode();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tractEditor.editMode, resection.enabled, exitWandEraseMode]);

  const toggleResectionSafe = useCallback(() => {
    if (!resection.ready) return;
    const next = !resection.enabled;
    swapModeToolbox(!next, 'resection');
    if (next) {
      if (tractEditor.editMode) tractEditor.toggleEditMode();
      setRoiMode(false);
      exitWandEraseMode();
    }
    resection.setEnabled(next);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resection.enabled, resection.ready, tractEditor.editMode, exitWandEraseMode]);

  // Leaving ROI mode disarms the drawing tool — unless wand-erase mode owns it.
  useEffect(() => {
    if (!roiMode && !wandEraseArmedRef.current) setDrawTool('none');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [roiMode]);

  // ── Inline tract rename (double-click) ────────────────────────────────────
  const commitTractRename = async (oldPath: string, rawNewName: string) => {
    const clean = sanitizeEntityName(rawNewName);
    if (!clean) return;
    const isVirtual = isVirtualTractPath(oldPath);
    const oldBase = (oldPath.split('/').pop() || '').replace(/\.(tck|trk)$/i, '');
    const currentGroupName = isVirtual ? roiGroups.find(g => g.path === oldPath)?.name : oldBase;
    if (clean === oldBase && (!isVirtual || clean === currentGroupName)) return;
    try {
      const resp = await axios.put(`${API}/subjects/${subject}/rename-tract`, {
        tract_path: oldPath,
        new_name: clean,
      });
      const newPath: string | undefined = resp.data?.new_path;
      if (!newPath) throw new Error('Rename returned no path');
      const savedBase = (newPath.split('/').pop() || clean).replace(/\.(tck|trk)$/i, '');
      // Carry over color + selection state under the new path.
      const color = getTractColor(oldPath);
      tractColorMapRef.current[newPath] = color;
      setTractColorMap(prev => ({ ...prev, [newPath]: color }));
      const nextSel = new Set(selectedTractsRef.current);
      if (nextSel.delete(oldPath)) nextSel.add(newPath);
      selectedTractsRef.current = nextSel;
      setSelectedTracts(nextSel);
      const nextHid = new Set(hiddenTractsRef.current);
      if (nextHid.delete(oldPath)) nextHid.add(newPath);
      hiddenTractsRef.current = nextHid;
      setHiddenTracts(nextHid);
      const nextLabels = labelsRef.current.map(l => (l.tractPath === oldPath ? { ...l, tractPath: newPath } : l));
      labelsRef.current = nextLabels;
      setLabels(nextLabels);
      if (activeTractPath === oldPath) setActiveTractPath(newPath);
      if (expandedTractROI === oldPath) setExpandedTractROI(newPath);
      if (isVirtual) {
        // Virtual ROI-group: keep local group display & path sanitized without whitespace
        setRoiGroups(prev => prev.map(g => g.path === oldPath ? { ...g, path: newPath, name: savedBase } : g));
      } else {
        // Optimistic tractFiles update so grouping reflects the new name immediately
        setTractFiles(prev => prev.map(t => t.path === oldPath ? { ...t, path: newPath, name: newPath.split('/').pop() || t.name } : t));
      }
      try {
        const treeResp = await axios.get(`${API}/subjects/${subject}/nifti-tree`);
        treeRef.current = treeResp.data;
        setTree(treeResp.data);
      } catch (e) { console.debug('nifti-tree refresh failed (non-fatal):', e); }
      if (!isVirtual) await refreshTractFiles();
      addNotification(t('subjectRecap.tractRenamed', { name: savedBase }), 'success', 3500);
    } catch (e: any) {
      console.error('Failed to rename tract:', e);
      addNotification(t('subjectRecap.tractRenameFailed', { error: getApiErrorMessage(e) }), 'error', 5000);
    }
  };

  // Load tract as mesh in Niivue
  const loadTractMesh = useCallback(async (relPath: string) => {
    if (!nvRef.current) {
      return;
    }
    try {
      // Check if already loaded using ref
      if (meshOverlayMapRef.current[relPath] || tractMeshLoadingRef.current.has(relPath)) {
        return;
      }
      tractMeshLoadingRef.current.add(relPath);
      const token = (tractLoadTokenRef.current[relPath] ?? 0) + 1;
      tractLoadTokenRef.current[relPath] = token;
      // True once this load has been superseded by an unload or de-selection.
      const isStale = () =>
        tractLoadTokenRef.current[relPath] !== token ||
        !selectedTractsRef.current.has(relPath) ||
        hiddenTractsRef.current.has(relPath);
      const url = apiUrl(`/subjects/${subject}/nifti-file?path=${encodeURIComponent(relPath)}`);
      const resp = await fetch(url);
      if (!resp.ok) throw new Error('Download failed');
      const ab = await resp.arrayBuffer();
      // Bail before touching the GL scene if the user already deselected.
      if (isStale()) return;
      const nv = nvRef.current;
      
      // Ensure canvas and gl context are initialized
      if (!nv.canvas) {
        nv.attachToCanvas(canvasRef.current);
        try { ensureViewerDepthPatches(nv); } catch { /* best-effort, safe to ignore */ }
      }
      if (!nv.canvas.gl) {
        nv.canvas.gl = nv.canvas.getContext('webgl2') || nv.canvas.getContext('webgl');
        if (!nv.canvas.gl) {
          throw new Error('WebGL context could not be initialized');
        }
        try { ensureViewerDepthPatches(nv); } catch { /* best-effort, safe to ignore */ }
      } else {
        try { ensureViewerDepthPatches(nv); } catch { /* best-effort, safe to ignore */ }
      }
      
      // Parse the downloaded buffer directly. Routing it through Chromium's
      // Blob store copies large tractograms to disk and fetches them again.
      const mesh = { url, name: relPath.split('/').pop() || relPath, path: relPath, gl: nv.canvas.gl };
      
      if (typeof nv.addMesh === 'function' && modRef.current?.NVMesh) {
        const NVMesh = modRef.current.NVMesh;
        let meshObj = await NVMesh.loadFromUrl({ ...mesh, buffer: ab });
        // Parsing can finish after the user has switched subjects or hidden
        // the layer. Never register that geometry in the new scene.
        if (isStale() || nvRef.current !== nv) {
          meshObj.unloadMesh(nv.gl ?? nv.canvas.gl);
          return;
        }
        await nv.addMesh(meshObj);
        if (isStale()) {
          removeMeshFromNiivue(meshObj);
          return;
        }
        // Apply pastel color to the tract after adding to Niivue – independent per path (id, not bare filename)
        const registeredMesh = nv.meshes?.find((m: any) => m.id === (meshObj as any).id) ?? meshObj;
        if (isTractDirectional(relPath)) applyMeshDirectional(registeredMesh);
        else applyMeshColor(registeredMesh, getTractColor(relPath));
        ensureTractDepth(registeredMesh);
        // Mesh color changes do not change volume textures. Redraw instead
        // of rebuilding every loaded NIfTI volume for each tract.
        nv.drawScene();
        // Store the registered mesh in the overlay map
        meshObj = registeredMesh;
        setMeshSources(prev => [...prev, mesh]);
        bumpMeshMaps();
        setMeshOverlayMap(prev => {
          const next = { ...prev, [relPath]: meshObj };
          meshOverlayMapRef.current = next;
          return next;
        });
      } else {
        throw new Error('NiiVue mesh loader is unavailable');
      }
      setLoadedTracts(prev => prev.includes(relPath) ? prev : [...prev, relPath]);
    } catch (e) {
      console.error('Failed to load tract:', relPath, e);
      if (!failedTractsRef.current.has(relPath)) {
        failedTractsRef.current.add(relPath);
        addNotification(t('subjectRecap.tractLoadFailed', { error: getApiErrorMessage(e) }), 'error', 5000);
      }
    } finally {
      tractMeshLoadingRef.current.delete(relPath);
    }
  }, [subject, nvRef, modRef, canvasRef, removeMeshFromNiivue, lesionVolume, tree, addNotification, t]);

  // Unload tract mesh from Niivue using efficient filtering – each tract is
  // independent (keyed by full relPath / mesh id, never by bare filename).
  const unloadTractMesh = useCallback(async (relPath: string, opts?: { removeRois?: boolean }) => {
    if (!nvRef.current) {
      return;
    }
    // Supersede any in-flight load of this path so it aborts and self-cleans
    // instead of re-adding the mesh after we remove it.
    tractLoadTokenRef.current[relPath] = (tractLoadTokenRef.current[relPath] ?? 0) + 1;
    try {
      const nv = nvRef.current;
      const meshObj = meshOverlayMapRef.current[relPath];
      if (!meshObj) return;
      removeMeshFromNiivue(meshObj);
      // Remove from overlay map
      delete meshOverlayMapRef.current[relPath];
      bumpMeshMaps();
      if (tractObjectUrlRef.current[relPath]) {
        URL.revokeObjectURL(tractObjectUrlRef.current[relPath]);
        delete tractObjectUrlRef.current[relPath];
      }
      setMeshOverlayMap(prev => {
        const next = { ...prev };
        delete next[relPath];
        return next;
      });
      setMeshSources(prev => prev.filter(s => s.path !== relPath));
      setLoadedTracts(prev => prev.filter(p => p !== relPath));
      if (opts?.removeRois !== false) {
        removeTractROIs(relPath);
      }
      // Force Niivue to redraw
      nv.updateGLVolume?.();
      nv.drawScene?.();
      // Clear tract editor state for this path
      tractEditor.clearMeshState(relPath);
    } catch { /* best-effort, safe to ignore */ }
  }, [nvRef, tractEditor]);
  unloadTractMeshRef.current = unloadTractMesh;

  useEffect(() => {
    selectedTractsRef.current = selectedTracts;
    hiddenTractsRef.current = hiddenTracts;
    if (activeTractPath && !selectedTracts.has(activeTractPath)) {
      setActiveTractPath(null);
    }
  }, [activeTractPath, hiddenTracts, selectedTracts]);

  // When tract edit mode is toggled: isolate the active tract and hide ROIs on enter; restore on exit
  useEffect(() => {
    tractEditModeRef.current = tractEditor.editMode;
    if (tractEditor.editMode) {
      const toHide = new Set(
        Array.from(selectedTractsRef.current).filter(
          p => p !== activeTractPath && !hiddenTractsRef.current.has(p)
        )
      );
      tractModeHiddenRef.current = toHide;
      if (toHide.size > 0) {
        const nextHidden = new Set([...hiddenTractsRef.current, ...toHide]);
        hiddenTractsRef.current = nextHidden;
        setHiddenTracts(nextHidden);
      }
      const nv = nvRef.current;
      if (nv?.drawBitmap?.some((v: number) => v > 0)) {
        tractModeDrawBitmapRef.current = new Uint8Array(nv.drawBitmap);
        nv.drawBitmap.fill(0);
        nv.refreshDrawing?.();
      }
    } else {
      let nextHidden = hiddenTractsRef.current;
      if (tractModeHiddenRef.current.size > 0) {
        const toRestore = tractModeHiddenRef.current;
        nextHidden = new Set(hiddenTractsRef.current);
        toRestore.forEach(p => nextHidden.delete(p));
        hiddenTractsRef.current = nextHidden;
        setHiddenTracts(nextHidden);
        tractModeHiddenRef.current = new Set();
      }
      if (tractModeDrawBitmapRef.current) {
        tractModeDrawBitmapRef.current = null;
        syncVisibleDrawingFromFull({ hiddenTracts: nextHidden, forceRefresh: true });
      }
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tractEditor.editMode]);

  // Load/unload tracts when selection changes
  useEffect(() => {
    selectedTracts.forEach(tractPath => {
      if (isVirtualTractPath(tractPath)) return;
      if (!hiddenTracts.has(tractPath) && !loadedTracts.includes(tractPath) && !failedTractsRef.current.has(tractPath)) {
        loadTractMesh(tractPath);
      }
    });

    // Deselected tracts forget their failure so re-selecting retries.
    for (const failed of Array.from(failedTractsRef.current)) {
      if (!selectedTracts.has(failed)) failedTractsRef.current.delete(failed);
    }
    loadedTracts.forEach(tractPath => {
      if (isVirtualTractPath(tractPath)) return;
      if (!selectedTracts.has(tractPath) || hiddenTracts.has(tractPath)) {
        unloadTractMesh(tractPath, { removeRois: !selectedTracts.has(tractPath) });
      }
    });
    // loadedTracts is a dependency so reconciliation re-runs when an async load
    // finally commits, catching a tract that was deselected mid-load.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hiddenTracts, selectedTracts, loadedTracts, loadTractMesh, unloadTractMesh]);

  // Reset cached intensity range when volumes change – clear stale per-volume entries
  // Each layer keeps its own cal window so switching selection restores its contrast.
  useEffect(() => {
    const livePaths = new Set(volumeSources.map(v => v.path));
    for (const key of Object.keys(volRangeMapRef.current)) {
      if (!livePaths.has(key)) delete volRangeMapRef.current[key];
    }
    for (const key of Object.keys(contrastMapRef.current)) {
      if (!livePaths.has(key)) delete contrastMapRef.current[key];
    }
    // Legacy global range – clear when main volume changes for backward compat
    volRangeRef.current = null;
  }, [volumeSources]);

  // Re-apply the user's desired 3D zoom after resection mode toggle or stroke commit,
  // since NiiVue's internal handlers can clamp volScaleMultiplier back to [0.5, 2].
  useEffect(() => {
    if (desiredScaleRef.current === 1) return;
    nvRef.current?.setScale?.(desiredScaleRef.current);
  }, [resection.enabled, resection.hasUndo]);

  // Resolve a subject-relative volume path to one aligned with the qsiprep/MNI
  // reference space, registering it server-side (and caching the warp) when needed.
  // Tracts/meshes have no NIfTI affine to compare, so they pass through unchanged.
  // Anything under processed/ (mrtrix*, preprocessing, …) is already output in
  // the display space (same as the preprocessed T1w) — never register it.
  const resolveDisplayPath = async (relPath: string, opts?: { silent?: boolean }): Promise<string> => {
    if (/\.(tck|trk|mif)$/i.test(relPath)) return relPath;
    const normPath = relPath.replace(/\\/g, '/').toLowerCase();
    if (normPath.includes('processed/')) return relPath;
    setWarpingFile(prev => new Set(prev).add(relPath));
    try {
      const resp = await axios.post(`${API}/subjects/${subject}/warp-to-mni`, {
        source_path: relPath,
        session_id: sessionIdRef.current,
      });
      return resp.data.display_path as string;
    } catch (e) {
      // Fall back to the unaligned file but tell the user it is not registered.
      console.error('warp-to-mni failed:', e);
      // Silent alignment callers never toast; others toast once per path.
      if (!opts?.silent && !warnedWarpRef.current.has(relPath)) {
        warnedWarpRef.current.add(relPath);
        addNotification(t('subjectRecap.warpFailed', { name: relPath.split('/').pop() || relPath, error: getApiErrorMessage(e) }), 'warning', 5000);
      }
      return relPath;
    } finally {
      setWarpingFile(prev => { const s = new Set(prev); s.delete(relPath); return s; });
    }
  };

  // Like resolveDisplayPath for volumes, but starts a streamed live registration instead of blocking:
  // returns the raw path to show now (plus a plan to attach once displayed), or the cached display path.
  const resolveLiveDisplay = async (relPath: string): Promise<{ alignedPath: string; plan: LiveRegistrationPlan | null }> => {
    if (!isLiveRegistrationEligible(relPath)) return { alignedPath: await resolveDisplayPath(relPath), plan: null };
    try {
      const ref = referencePathRef.current ?? firstAnatVolume;
      const plan = await liveReg.plan(relPath, referenceOptionsFor(relPath, ref, firstAnatVolume, (q) => liveReg.getDisplayMatrix(q)));
      return { alignedPath: plan.loadPath, plan };
    } catch (e) {
      console.error('live-registration failed to start, falling back to warp-to-mni:', e);
      return { alignedPath: await resolveDisplayPath(relPath), plan: null };
    }
  };

  const handleFileClick = async (relPath: string) => {
    const nv = nvRef.current;
    if (!nv) return;

    // Check if loaded as a mesh (via nii2mesh)
    if (volumeMeshMapRef.current[relPath]) {
      unloadNiftiMesh(relPath);
      if (activeFile === relPath) setActiveFile('');
      return;
    }

    const volumeToRemove = volumeRef.current[relPath];
    if (volumeToRemove) {
      liveReg.forget(relPath);
      removeVolumeFromNiivue(volumeToRemove);
      delete volumeRef.current[relPath];
      delete asegBackupRef.current[relPath];
      if (lastAsegHoverRef.current?.path === relPath) updateAsegHover(null);
      setVolumeOverlayMap(prev => { const next = { ...prev }; delete next[relPath]; return next; });
      setVolumeSources(prev => prev.filter(v => v.path !== relPath));

      if (activeFile === relPath) {
        setActiveFile('');
      }
      nv.updateGLVolume?.();
      nv.drawScene?.();
    } else {
      // Track by the original subject-relative path; loaders resolve alignment internally.
      await fetchAndDisplayFile(relPath);
    }
  };

  const fetchAndDisplayFile = async (relPath: string) => {
    if (!nvRef.current) return;
    let livePlan: LiveRegistrationPlan | null = null;
    try {
      // Always add as overlay if main volume exists
      if (firstAnatVolume) {
        await overlayNiftiFile(relPath);
        return;
      }

      // If no main volume, load as main — shown raw while live registration aligns it to the reference space
      const isAseg = relPath.toLowerCase().includes('aseg');
      const isLesion = relPath.toLowerCase().includes('lesion');
      // The lesion branch resolves its own path (loadLesionLayer), so it never starts a live job here.
      const resolved = isLesion ? { alignedPath: relPath, plan: null } : await resolveLiveDisplay(relPath);
      const alignedPath = resolved.alignedPath;
      livePlan = resolved.plan;
      const url = apiUrl(`/subjects/${subject}/nifti-file?path=${encodeURIComponent(alignedPath)}`);
      const resp = await fetch(url);
      if (!resp.ok) throw new Error('Download failed');
      const ab = await resp.arrayBuffer();
      const NVImage = modRef.current.NVImage;
      const filename = relPath.split('/').pop() || 'volume.nii.gz';

      if (isDecLayerPath(relPath)) {
        const decImage = await NVImage.loadFromUrl({ url, buffer: ab, name: filename });
        decImage.url = url;
        maybeConvertDecToRgb(decImage, relPath);
        liveReg.forgetAllExcept(relPath);
        await nvRef.current.loadVolumes([]);
        await nvRef.current.addVolume(decImage);
        volumeRef.current[relPath] = nvRef.current.volumes?.[0] ?? decImage;
        setVolumeSources([{ url, name: filename, path: relPath }]);
        setVolumeOverlayMap({});
        revealFileInTree(relPath);
      } else if (isAseg) {
        const asegImage = await NVImage.loadFromUrl({ url, buffer: ab, name: filename });
        asegImage.url = url;
        asegImage.colormap = getVolumeColormapForPath(relPath, 'jet');
        asegImage.opacity = 1;
        liveReg.forgetAllExcept(relPath);
        await nvRef.current.loadVolumes([]);
        prepareAsegImageBeforeAdd(relPath, asegImage);
        await nvRef.current.addVolume(asegImage);
        volumeRef.current[relPath] = nvRef.current.volumes?.[0] ?? asegImage;
        setAsegVolume(relPath);
        setVolumeSources([{ url, name: filename, path: relPath }]);
        setVolumeOverlayMap({});
        setupAsegLayer(relPath);
      } else if (isLesion) {
        await loadLesionLayer(relPath);
        setLesionVolume(relPath);
      } else if (isBinaryMaskLayer(relPath)) {
        // Other binary masks (edema, necrosis, tumorcore) when no main volume — load as volume.
        // This becomes the background volume, whose depth IS the raycast depth,
        // so its visible voxels supply the depth directly.
        const mainImage = await NVImage.loadFromUrl({ url, buffer: ab, name: filename });
        mainImage.url = url;
        mainImage.colormap = getVolumeColormapForPath(relPath, 'gray');
        liveReg.forgetAllExcept(relPath);
        await nvRef.current.loadVolumes([]);
        await nvRef.current.addVolume(mainImage);
        volumeRef.current[relPath] = nvRef.current.volumes?.[0] ?? mainImage;
        setFirstAnatVolume(relPath);
        setVolumeSources([{ url, name: filename, path: relPath }]);
        setVolumeOverlayMap({});
      } else {
        const mainImage = await NVImage.loadFromUrl({ url, buffer: ab, name: filename });
        mainImage.url = url;
        if (!maybeConvertDecToRgb(mainImage, relPath)) {
          mainImage.colormap = getVolumeColormapForPath(relPath, 'gray');
        }
        liveReg.forgetAllExcept(relPath);
        await nvRef.current.loadVolumes([]);
        await nvRef.current.addVolume(mainImage);
        volumeRef.current[relPath] = nvRef.current.volumes?.[0] ?? mainImage;
        setFirstAnatVolume(relPath);
        setVolumeSources([{ url, name: filename, path: relPath }]);
        setVolumeOverlayMap({});
      }
      if (livePlan && volumeRef.current[relPath]) { liveReg.attach(relPath, volumeRef.current[relPath], livePlan); livePlan = null; }
    } catch (e) {
      if (livePlan) liveReg.discard(livePlan);
      console.error('Failed to load file:', relPath, e);
      addNotification(t('subjectRecap.loadFileFailed', { name: relPath.split('/').pop() || relPath, error: getApiErrorMessage(e) }), 'error', 5000);
    }
  };

  const overlayNiftiFile = async (relPath: string, forceReload: boolean = false) => {
    if (!nvRef.current) return;
    if (!forceReload && (volumeRef.current[relPath] || volumeMeshMapRef.current[relPath])) return;
    let livePlan: LiveRegistrationPlan | null = null;
    try {
      // Load as a NIfTI overlay volume by default — shown raw while live registration aligns it to the reference space.
      // Mesh representation is opt-in per layer via the toggle button (see toggleLayerRepresentation).
      if (forceReload) liveReg.forget(relPath); // before planning so the new job/state is not wiped
      const nv = nvRef.current;
      const name = relPath.split('/').pop() || relPath;
      if (typeof nv.addVolume === 'function' && modRef.current?.NVImage) {
        const NVImage = modRef.current.NVImage;
        const fetchImage = async (p: string) => {
          const u = apiUrl(`/subjects/${subject}/nifti-file?path=${encodeURIComponent(p)}`);
          const resp = await fetch(u);
          if (!resp.ok) throw new Error('Download failed');
          const ab = await resp.arrayBuffer();
          const img = await NVImage.loadFromUrl({ url: u, name, path: relPath, buffer: ab });
          img.url = u;
          return { image: img, url: u };
        };
        // Native masks on a live-registered parent's grid load raw and follow the parent's display matrix.
        let maskParent: string | null = null;
        let loaded: { image: any; url: string };
        const forcedParent = followParentRef.current[relPath];
        if (forcedParent && liveReg.canFollow(forcedParent)) {
          loaded = await fetchImage(relPath);
          maskParent = forcedParent;
        } else if (isFollowableMask(relPath) && liveReg.hasFollowCandidates()) {
          const r = await loadMaskFollowingParent(relPath, {
            loadImage: fetchImage,
            findParent: (l) => liveReg.findGridParent(gridOf(l.image)),
            resolveAligned: (p) => resolveDisplayPath(p),
          });
          loaded = r.loaded;
          maskParent = r.parent;
        } else {
          const resolved = await resolveLiveDisplay(relPath);
          livePlan = resolved.plan;
          loaded = await fetchImage(resolved.alignedPath);
        }
        const { image, url } = loaded;
        const volDef = { url, name, path: relPath };
        if (!maybeConvertDecToRgb(image, relPath)) {
          image.colormap = getVolumeColormapForPath(relPath, 'gray');
        }
        // Respect the opacity slider's stored value when the layer is re-shown
        // after being hidden; default to solid (1) for overlays. Parcellations
        // hover identification prefers solid, but the user can still dial it down.
        const storedOpacity = layerOpacity[relPath];
        if (storedOpacity !== undefined) image.opacity = effectiveOpacity(storedOpacity, ghostPathsRef.current.has(relPath));
        else if (isParcellationLayer(relPath) || isDecLayerPath(relPath)) image.opacity = 1;
        else image.opacity = 1;
        ensureLayerOrder(relPath);
        prepareAsegImageBeforeAdd(relPath, image);
        await nv.addVolume(image);
        volumeRef.current[relPath] = image;
        if (livePlan) { liveReg.attach(relPath, image, livePlan); livePlan = null; }
        if (maskParent) liveReg.follow(relPath, image, maskParent);
        setVolumeSources(prev => {
          const next = [...prev.filter(v => v.path !== relPath), volDef];
          next.sort((a, b) => (layerOrderRef.current.get(a.path) ?? Infinity) - (layerOrderRef.current.get(b.path) ?? Infinity));
          return next;
        });
        setVolumeOverlayMap(prev => ({ ...prev, [relPath]: image.id }));
        revealFileInTree(relPath);
        setupAsegLayer(relPath);
        // Keep nv.volumes order in sync with UI order so the background stays
        // the first layer in the rail and toggling one layer never reorders the
        // others. Without this, addVolume always appends, so re-showing a hidden
        // main layer would end up on top of the lesion.
        reorderVolumesToMatchOrder();
      }
    } catch (e) {
      if (livePlan) liveReg.discard(livePlan);
      console.error('Failed to load overlay:', relPath, e);
      addNotification(t('subjectRecap.loadFileFailed', { name: relPath.split('/').pop() || relPath, error: getApiErrorMessage(e) }), 'error', 5000);
    }
  };

  // Returns an appropriate color for binary mask layers based on their type
  const getBinaryMaskColor = (relPath: string): [number, number, number, number] => {
    const lower = relPath.toLowerCase();
    if (lower.includes('edema') || lower.includes('oedema')) return [176, 128, 0, 255]; // Amber
    if (lower.includes('necrosis') || lower.includes('necrotic')) return [64, 66, 72, 255]; // Coal
    if (/gliomoda[_-]enhancing/.test(lower)) return [225, 112, 0, 255]; // Orange
    if (lower.includes('tumorcore') || lower.includes('tumor_core') || lower.includes('tumour_core') || lower.includes('tumor-core') || lower.includes('tumour-core')) return [196, 52, 126, 255]; // Magenta
    if (lower.includes('lesion')) return [220, 50, 50, 255]; // Red
    return [255, 255, 255, 255]; // White fallback
  };

  const toggleFileOverlay = async (relPath: string) => {
    const nv = nvRef.current;
    if (!nv) return;

    // Check if loaded as a mesh (via nii2mesh)
    if (volumeMeshMapRef.current[relPath]) {
      unloadNiftiMesh(relPath);
      return;
    }

    const mappedId = volumeOverlayMap[relPath];
    if (mappedId) {
      const volumeToRemove = nv.volumes?.find((v: any) => v.id === mappedId);
      liveReg.forget(relPath);
      if (volumeToRemove) {
        removeVolumeFromNiivue(volumeToRemove);
      }
      delete volumeRef.current[relPath];
      setVolumeOverlayMap(prev => { const next = { ...prev }; delete next[relPath]; return next; });
      setVolumeSources(prev => prev.filter(v => v.path !== relPath));

      nv.updateGLVolume?.();
      nv.drawScene?.();
    } else {
      await overlayNiftiFile(relPath);
    }
  };

  const getDrawDims = useCallback((): [number, number, number] | null => {
    const nv = nvRef.current;
    const baseVolume = nv?.volumes?.[0];
    const dimsSource = nv?.back?.dims || baseVolume?.dimsRAS || baseVolume?.dims || baseVolume?.hdr?.dims;
    if (!(Array.isArray(dimsSource) || ArrayBuffer.isView(dimsSource))) return null;
    const dims = Array.from(dimsSource as ArrayLike<number>).slice(1, 4).map(Number);
    if (dims.length !== 3 || dims.some(d => !Number.isFinite(d) || d <= 0)) return null;
    return [dims[0], dims[1], dims[2]];
  }, []);

  const getDrawPixDims = useCallback((): [number, number, number] => {
    const nv = nvRef.current;
    const baseVolume = nv?.volumes?.[0];
    const pixSource = baseVolume?.pixDimsRAS || baseVolume?.pixDims || baseVolume?.hdr?.pixDims;
    if (Array.isArray(pixSource) || ArrayBuffer.isView(pixSource)) {
      const vals = Array.from(pixSource as ArrayLike<number>).slice(1, 4).map(v => Math.abs(Number(v)) || 1);
      if (vals.length === 3) return [vals[0], vals[1], vals[2]];
    }
    return [1, 1, 1];
  }, []);

  const clampVoxel = useCallback((v: [number, number, number], dims: [number, number, number]): [number, number, number] => [
    Math.max(0, Math.min(dims[0] - 1, v[0])),
    Math.max(0, Math.min(dims[1] - 1, v[1])),
    Math.max(0, Math.min(dims[2] - 1, v[2])),
  ], []);

  const voxelToMM = useCallback((vox: [number, number, number]): [number, number, number] => {
    const baseVolume = nvRef.current?.volumes?.[0];
    try {
      const mm = baseVolume?.vox2mm?.(vox, baseVolume.matRAS);
      if (mm && mm.length >= 3) return [Number(mm[0]), Number(mm[1]), Number(mm[2])];
    } catch { /* best-effort, safe to ignore */ }
    const m = baseVolume?.matRAS || baseVolume?.hdr?.affine;
    if (m && m.length >= 16) {
      return [
        m[0] * vox[0] + m[4] * vox[1] + m[8] * vox[2] + m[12],
        m[1] * vox[0] + m[5] * vox[1] + m[9] * vox[2] + m[13],
        m[2] * vox[0] + m[6] * vox[1] + m[10] * vox[2] + m[14],
      ];
    }
    return vox;
  }, []);

  const canvasCssToDevice = useCallback((x: number, y: number): [number, number] => {
    const c = nvRef.current?.canvas as HTMLCanvasElement | undefined;
    if (!c) return [x, y];
    const sx = c.clientWidth > 0 ? c.width / c.clientWidth : (window.devicePixelRatio || 1);
    const sy = c.clientHeight > 0 ? c.height / c.clientHeight : (window.devicePixelRatio || 1);
    return [x * sx, y * sy];
  }, []);

  const eventToCanvasCss = useCallback((event: React.PointerEvent): [number, number] => {
    const rect = (nvRef.current?.canvas as HTMLCanvasElement | undefined)?.getBoundingClientRect();
    if (!rect) return [0, 0];
    return [event.clientX - rect.left, event.clientY - rect.top];
  }, []);

  const canvasCssToVoxel = useCallback((x: number, y: number): [number, number, number] | null => {
    const nv = nvRef.current;
    const dims = getDrawDims();
    if (!nv || !dims || typeof nv.canvasPos2frac !== 'function') return null;
    const [dx, dy] = canvasCssToDevice(x, y);
    const frac = nv.canvasPos2frac([dx, dy]);
    if (!frac || frac.length < 3 || frac[0] < 0) return null;
    return clampVoxel([
      Math.round(frac[0] * dims[0] - 0.5),
      Math.round(frac[1] * dims[1] - 0.5),
      Math.round(frac[2] * dims[2] - 0.5),
    ], dims);
  }, [canvasCssToDevice, clampVoxel, getDrawDims]);

  const getPrimitiveBaseBitmap = useCallback((labelValue: number): Uint8Array | null => {
    const nv = nvRef.current;
    if (!nv?.drawBitmap) return null;
    const source = fullDrawBitmapRef.current && fullDrawBitmapRef.current.length === nv.drawBitmap.length
      ? fullDrawBitmapRef.current
      : nv.drawBitmap;
    const base = new Uint8Array(source);
    for (let i = 0; i < base.length; i++) {
      if (base[i] === labelValue) base[i] = 0;
    }
    return base;
  }, []);

  const applyHiddenLabelsToDrawing = useCallback((nextHidden: Set<number>) => {
    hiddenLabelsRef.current = nextHidden;
    setHiddenLabels(nextHidden);
    syncVisibleDrawingFromFull({ hiddenLabels: nextHidden });
  }, [syncVisibleDrawingFromFull]);

  // Keep ROI visibility in NiiVue strictly linked to both tract visibility and per-ROI visibility.
  useEffect(() => {
    syncVisibleDrawingFromFull();
  }, [hiddenTracts, hiddenLabels, labels, syncVisibleDrawingFromFull]);

  const rasterizePrimitive = useCallback((primitive: RoiPrimitive) => {
    const nv = nvRef.current;
    const dims = getDrawDims();
    if (!nv?.drawBitmap || !dims) return;
    const pix = getDrawPixDims();
    const base = roiPrimitiveBaseBitmapRef.current && roiPrimitiveBaseBitmapRef.current.length === nv.drawBitmap.length
      ? new Uint8Array(roiPrimitiveBaseBitmapRef.current)
      : (getPrimitiveBaseBitmap(primitive.label) ?? new Uint8Array(nv.drawBitmap.length));
    const cx = primitive.center[0], cy = primitive.center[1], cz = primitive.center[2];
    const rx = Math.max(1, primitive.kind === 'sphere' ? primitive.radiusMM : primitive.radiiMM[0]);
    const ry = Math.max(1, primitive.kind === 'sphere' ? primitive.radiusMM : primitive.radiiMM[1]);
    const rz = Math.max(1, primitive.kind === 'sphere' ? primitive.radiusMM : primitive.radiiMM[2]);
    const x0 = Math.max(0, Math.floor(cx - rx / pix[0] - 1));
    const x1 = Math.min(dims[0] - 1, Math.ceil(cx + rx / pix[0] + 1));
    const y0 = Math.max(0, Math.floor(cy - ry / pix[1] - 1));
    const y1 = Math.min(dims[1] - 1, Math.ceil(cy + ry / pix[1] + 1));
    const z0 = Math.max(0, Math.floor(cz - rz / pix[2] - 1));
    const z1 = Math.min(dims[2] - 1, Math.ceil(cz + rz / pix[2] + 1));
    for (let z = z0; z <= z1; z++) {
      const dz = (z - cz) * pix[2];
      for (let y = y0; y <= y1; y++) {
        const dy = (y - cy) * pix[1];
        for (let x = x0; x <= x1; x++) {
          const dx = (x - cx) * pix[0];
          const inside = primitive.kind === 'sphere'
            ? (dx * dx + dy * dy + dz * dz) <= primitive.radiusMM * primitive.radiusMM
            : Math.abs(dx) <= primitive.radiiMM[0] && Math.abs(dy) <= primitive.radiiMM[1] && Math.abs(dz) <= primitive.radiiMM[2];
          if (inside) base[x + y * dims[0] + z * dims[0] * dims[1]] = primitive.label;
        }
      }
    }
    fullDrawBitmapRef.current = base;
    syncVisibleDrawingFromFull({ forceRefresh: true });
  }, [getDrawDims, getDrawPixDims, getPrimitiveBaseBitmap, syncVisibleDrawingFromFull]);

  const createRoiPrimitive = useCallback((kind: 'box' | 'sphere', centerOverride?: [number, number, number]) => {
    const nv = nvRef.current;
    const dims = getDrawDims();
    if (nv && !nv.drawBitmap) {
      nv.createEmptyDrawing?.();
    }
    if (!nv?.drawBitmap || !dims) {
      addNotification(t('subjectRecap.loadVolumeBeforeROI'), 'warning');
      return;
    }
    const pix = getDrawPixDims();
    const frac = nv.scene?.crosshairPos;
    const fallbackCenter: [number, number, number] = frac && frac.length >= 3
      ? clampVoxel([
        Math.round(frac[0] * dims[0] - 0.5),
        Math.round(frac[1] * dims[1] - 0.5),
        Math.round(frac[2] * dims[2] - 0.5),
      ], dims)
      : [Math.round((dims[0] - 1) / 2), Math.round((dims[1] - 1) / 2), Math.round((dims[2] - 1) / 2)];
    const center = centerOverride ?? fallbackCenter;
    roiPrimitiveBaseBitmapRef.current = getPrimitiveBaseBitmap(selectedLabel);
    roiHistoryPrime();
    const radiusMM = Math.max(6, Math.min(dims[0] * pix[0], dims[1] * pix[1], dims[2] * pix[2]) * 0.04);
    const next: RoiPrimitive = {
      id: Date.now(),
      kind,
      label: selectedLabel,
      center,
      radiiMM: [radiusMM, radiusMM, radiusMM],
      radiusMM,
    };
    setRoiPrimitive(next);
    rasterizePrimitive(next);
    setRoiOverlayTick(t => t + 1);
    roiHistoryPush();
    window.setTimeout(() => scheduleAutosave(next.label), 0);
  }, [addNotification, clampVoxel, getDrawDims, getDrawPixDims, getPrimitiveBaseBitmap, rasterizePrimitive, selectedLabel]);

  const updateRoiPrimitive = useCallback((next: RoiPrimitive) => {
    const dims = getDrawDims();
    if (!dims) return;
    const bounded = { ...next, center: clampVoxel(next.center, dims) };
    setRoiPrimitive(bounded);
    rasterizePrimitive(bounded);
    setRoiOverlayTick(t => t + 1);
  }, [clampVoxel, getDrawDims, rasterizePrimitive]);

  const paneAtCanvasPoint = useCallback((x: number, y: number): 0 | 1 | 2 | 4 | null => {
    const panes = getAllPanes(nvRef.current);
    const pane = panes.find(p => x >= p.rect.left && x <= p.rect.left + p.rect.width && y >= p.rect.top && y <= p.rect.top + p.rect.height);
    return pane?.axCorSag ?? null;
  }, []);

  const projectPrimitivePoint = useCallback((pointMM: [number, number, number], preferred3D = false): { x: number; y: number } | null => {
    const nv = nvRef.current;
    if (!nv) return null;
    if (preferred3D) {
      const pane = getAllPanes(nv).find(p => p.axCorSag === 4);
      const scene = readSceneInfo(nv, pane?.rect);
      if (!pane || !scene) return null;
      const proj = buildNiivue3DProjection(scene);
      const p = proj.project(pointMM[0], pointMM[1], pointMM[2]);
      return { x: pane.rect.left + p.sx, y: pane.rect.top + p.sy };
    }
    try {
      const baseVolume = nv.volumes?.[0];
      const frac = baseVolume?.convertMM2Frac?.(pointMM, nv.opts?.isSliceMM) ?? null;
      const pos = frac && typeof nv.frac2canvasPos === 'function' ? nv.frac2canvasPos(frac) : null;
      if (pos && pos.length >= 2 && Number.isFinite(pos[0]) && Number.isFinite(pos[1])) {
        const c = nv.canvas as HTMLCanvasElement;
        const sx = c.width > 0 ? (c.clientWidth || c.width) / c.width : 1;
        const sy = c.height > 0 ? (c.clientHeight || c.height) / c.height : 1;
        return { x: pos[0] * sx, y: pos[1] * sy };
      }
    } catch { /* best-effort, safe to ignore */ }
    return null;
  }, []);

  const getAxisScreenVector3D = useCallback((primitive: RoiPrimitive, axis: 0 | 1 | 2, sign: -1 | 1 = 1): { dx: number; dy: number; stepMM: number } | null => {
    const pix = getDrawPixDims();
    const centerMM = voxelToMM(primitive.center);
    const stepMM = Math.max(8, pix[axis] * 8);
    const voxel: [number, number, number] = [...primitive.center] as [number, number, number];
    voxel[axis] += sign * (stepMM / pix[axis]);
    const endMM = voxelToMM(voxel);
    const c = projectPrimitivePoint(centerMM, true);
    const e = projectPrimitivePoint(endMM, true);
    if (!c || !e) return null;
    return { dx: e.x - c.x, dy: e.y - c.y, stepMM };
  }, [getDrawPixDims, projectPrimitivePoint, voxelToMM]);

  const handleRoiPrimitivePointerDown = useCallback((event: React.PointerEvent, handle: RoiPrimitiveHandle) => {
    if (!roiPrimitive) return;
    event.preventDefault();
    event.stopPropagation();
    (event.currentTarget as SVGElement).setPointerCapture?.(event.pointerId);
    const [x, y] = eventToCanvasCss(event);
    roiPrimitiveDragRef.current = {
      handle,
      paneType: paneAtCanvasPoint(x, y),
      startX: x,
      startY: y,
      startVoxel: canvasCssToVoxel(x, y),
      startPrimitive: { ...roiPrimitive, center: [...roiPrimitive.center] as [number, number, number], radiiMM: [...roiPrimitive.radiiMM] as [number, number, number] },
    };
  }, [canvasCssToVoxel, eventToCanvasCss, paneAtCanvasPoint, roiPrimitive]);

  const handleRoiPrimitivePointerMove = useCallback((event: React.PointerEvent) => {
    const drag = roiPrimitiveDragRef.current;
    if (!drag) return;
    event.preventDefault();
    event.stopPropagation();
    const [x, y] = eventToCanvasCss(event);
    const dims = getDrawDims();
    if (!dims) return;
    const pix = getDrawPixDims();
    const start = drag.startPrimitive;
    const next: RoiPrimitive = { ...start, center: [...start.center] as [number, number, number], radiiMM: [...start.radiiMM] as [number, number, number] };
    const currentVoxel = canvasCssToVoxel(x, y);
    if (drag.paneType !== 4 && currentVoxel && drag.startVoxel) {
      const deltaVoxel: [number, number, number] = [
        currentVoxel[0] - drag.startVoxel[0],
        currentVoxel[1] - drag.startVoxel[1],
        currentVoxel[2] - drag.startVoxel[2],
      ];
      if (drag.handle.kind === 'move') {
        next.center = clampVoxel([
          start.center[0] + deltaVoxel[0],
          start.center[1] + deltaVoxel[1],
          start.center[2] + deltaVoxel[2],
        ], dims);
      } else if (drag.handle.kind === 'box-face') {
        const a = drag.handle.axis;
        next.radiiMM[a] = Math.max(pix[a], start.radiiMM[a] + drag.handle.sign * deltaVoxel[a] * pix[a]);
      } else {
        const dx = (currentVoxel[0] - start.center[0]) * pix[0];
        const dy = (currentVoxel[1] - start.center[1]) * pix[1];
        const dz = (currentVoxel[2] - start.center[2]) * pix[2];
        next.radiusMM = Math.max(Math.min(...pix), Math.sqrt(dx * dx + dy * dy + dz * dz));
      }
    } else {
      const dx = x - drag.startX;
      const dy = y - drag.startY;
      if (drag.handle.kind === 'move') {
        const axes = ([0, 1, 2] as const).map(axis => ({ axis, vec: getAxisScreenVector3D(start, axis, 1) })).filter(x => x.vec);
        const ranked = axes.sort((a, b) => ((b.vec!.dx ** 2 + b.vec!.dy ** 2) - (a.vec!.dx ** 2 + a.vec!.dy ** 2))).slice(0, 2);
        const moved: [number, number, number] = [...start.center] as [number, number, number];
        for (const item of ranked) {
          const vec = item.vec!;
          const len2 = vec.dx * vec.dx + vec.dy * vec.dy;
          if (len2 < 1e-6) continue;
          const deltaMM = ((dx * vec.dx + dy * vec.dy) / len2) * vec.stepMM;
          moved[item.axis] += deltaMM / pix[item.axis];
        }
        next.center = clampVoxel(moved, dims);
      } else {
        const axis = drag.handle.kind === 'box-face' ? drag.handle.axis : drag.handle.axis;
        const sign = drag.handle.kind === 'box-face' ? drag.handle.sign : drag.handle.sign;
        const vec = getAxisScreenVector3D(start, axis, sign);
        if (vec) {
          const len2 = vec.dx * vec.dx + vec.dy * vec.dy;
          const deltaMM = len2 > 1e-6 ? ((dx * vec.dx + dy * vec.dy) / len2) * vec.stepMM : 0;
          if (drag.handle.kind === 'box-face') next.radiiMM[axis] = Math.max(pix[axis], start.radiiMM[axis] + deltaMM);
          else next.radiusMM = Math.max(Math.min(...pix), start.radiusMM + deltaMM);
        }
      }
    }
    updateRoiPrimitive(next);
  }, [canvasCssToVoxel, clampVoxel, eventToCanvasCss, getAxisScreenVector3D, getDrawDims, getDrawPixDims, updateRoiPrimitive]);

  const handleRoiPrimitivePointerUp = useCallback((event: React.PointerEvent) => {
    if (!roiPrimitiveDragRef.current) return;
    event.preventDefault();
    event.stopPropagation();
    roiPrimitiveDragRef.current = null;
    roiHistoryPush();
    if (roiPrimitive) scheduleAutosave(roiPrimitive.label);
  }, [roiPrimitive]);

  useEffect(() => {
    if (!roiPrimitive) return;
    const id = window.setInterval(() => setRoiOverlayTick(t => t + 1), 120);
    return () => window.clearInterval(id);
  }, [roiPrimitive]);

// ── ROI Builder ────────────────────────────────────────────────────────────
  const setTractROIVisible = useCallback((tractPath: string) => {
    const prev = hiddenLabelsRef.current;
    const next = new Set<number>();
    for (const l of labels) {
      if (l.tractPath !== tractPath) next.add(l.value);
      else if (prev.has(l.value)) next.add(l.value);
    }
    applyHiddenLabelsToDrawing(next);
  }, [applyHiddenLabelsToDrawing, labels]);

  const searchROIFiles = async (tractName: string): Promise<{ name: string; path: string }[]> => {
    try {
      const rawBase = tractName.replace(/\.(tck|trk)$/i, '');
      const cleanBase = sanitizeEntityName(rawBase) || rawBase;
      const candidates = Array.from(new Set([`segmentations/roi/${cleanBase}`, `segmentations/roi/${rawBase}`]));
      const resp = await axios.get(`${API}/subjects/${subject}/nifti-tree`);
      const findROIFolder = (node: TreeNode): TreeNode | null => {
        if (node.type === 'dir' && candidates.some(cand => node.path.endsWith(cand))) return node;
        if (node.children) { for (const child of node.children) { const r = findROIFolder(child); if (r) return r; } }
        return null;
      };
      const roiFolder = findROIFolder(resp.data);
      if (!roiFolder?.children) return [];
      return roiFolder.children
        .filter(c => c.type === 'file' && !c.name.startsWith('.') && /\.(nii|nii\.gz)$/i.test(c.name))
        .map(c => ({ name: sanitizeEntityName(c.name.replace(/\.(nii|nii\.gz)$/i, '')) || c.name.replace(/\.(nii|nii\.gz)$/i, ''), path: c.path }));
    } catch (e) {
      // Optional lookup: no ROI folder simply means no saved ROIs for this tract.
      console.debug('ROI search failed:', e);
      return [];
    }
  };

  const loadROIDrawing = async (roiPath: string, labelValue: number): Promise<boolean> => {
    try {
      if (!nvRef.current) return false;
      const nv = nvRef.current;
      const url = apiUrl(`/subjects/${subject}/nifti-file?path=${encodeURIComponent(roiPath)}`);
      const resp = await fetch(url);
      if (!resp.ok) throw new Error('Download failed');
      const ab = await resp.arrayBuffer();
      try {
        if (!modRef.current?.NVImage) return false;
        const NVImage = modRef.current.NVImage;
        const roiImage = await NVImage.loadFromUrl({ url, buffer: ab, name: roiPath.split('/').pop() || `roi_${labelValue}.nii.gz` });
        if (typeof nv.loadDrawing === 'function') {
          await nv.loadDrawing(roiImage);
        } else { return false; }
        return true;
      } catch (e) { console.error('Failed to load ROI drawing:', roiPath, e); return false; }
    } catch (e) {
      console.error('Failed to download ROI:', roiPath, e);
      addNotification(t('subjectRecap.roiLoadFailed', { name: roiPath.split('/').pop() || roiPath, error: getApiErrorMessage(e) }), 'warning', 5000);
      return false;
    }
  };

  const loadMultipleROIs = async (roiFiles: { name: string; path: string }[], roiLabels: LabelDef[]): Promise<void> => {
    if (!nvRef.current) return;
    const nv = nvRef.current;
    const initialFull = fullDrawBitmapRef.current
      ? new Uint8Array(fullDrawBitmapRef.current)
      : (nv.drawBitmap ? new Uint8Array(nv.drawBitmap) : null);
    let accumulatedBitmap: Uint8Array | null = initialFull ? new Uint8Array(initialFull) : null;
    let anyLoaded = false;
    for (let i = 0; i < roiFiles.length; i++) {
      const success = await loadROIDrawing(roiFiles[i].path, roiLabels[i].value);
      if (!success) continue;
      anyLoaded = true;
      if (nv.drawBitmap) {
        if (!accumulatedBitmap || accumulatedBitmap.length !== nv.drawBitmap.length) {
          accumulatedBitmap = new Uint8Array(nv.drawBitmap.length);
        }
        const val = roiLabels[i].value;
        for (let j = 0; j < nv.drawBitmap.length; j++) {
          if (nv.drawBitmap[j] > 0) accumulatedBitmap[j] = val;
          else if (accumulatedBitmap[j] === val) accumulatedBitmap[j] = 0;
        }
      }
    }
    if (anyLoaded && accumulatedBitmap && nv.drawBitmap) {
      fullDrawBitmapRef.current = accumulatedBitmap;
      syncVisibleDrawingFromFull({ labels: labelsRef.current, forceRefresh: true });
    } else if (initialFull && nv.drawBitmap) {
      fullDrawBitmapRef.current = initialFull;
      syncVisibleDrawingFromFull({ labels: labelsRef.current, forceRefresh: true });
    }
  };

  const removeTractROIs = (tractPath: string): void => {
    const nv = nvRef.current;
    const curLabels = labelsRef.current;
    const labelsToDelete = curLabels.filter(l => l.tractPath === tractPath);
    if (labelsToDelete.length === 0) return;
    const deleteValues = new Set(labelsToDelete.map(l => l.value));

    if (fullDrawBitmapRef.current) {
      const full = fullDrawBitmapRef.current;
      for (let i = 0; i < full.length; i++) {
        if (deleteValues.has(full[i])) full[i] = 0;
      }
    }
    if (nv?.drawBitmap) {
      const bitmap = nv.drawBitmap;
      for (let i = 0; i < bitmap.length; i++) {
        if (deleteValues.has(bitmap[i])) bitmap[i] = 0;
      }
      if (!fullDrawBitmapRef.current) fullDrawBitmapRef.current = new Uint8Array(nv.drawBitmap);
    }
    if (roiPrimitive && deleteValues.has(roiPrimitive.label)) {
      setRoiPrimitive(null);
      roiPrimitiveBaseBitmapRef.current = null;
    }

    const remaining = curLabels.filter(l => l.tractPath !== tractPath);
    labelsRef.current = remaining;
    setLabels(remaining);

    const nextHidden = new Set(hiddenLabelsRef.current);
    for (const l of labelsToDelete) nextHidden.delete(l.value);
    hiddenLabelsRef.current = nextHidden;
    setHiddenLabels(nextHidden);

    if (deleteValues.has(selectedLabelRef.current)) {
      const nextActive = remaining.find(
        l => !hiddenTractsRef.current.has(l.tractPath) && !nextHidden.has(l.value)
      ) ?? remaining[0];
      if (nextActive) {
        setSelectedLabel(nextActive.value);
        if (nvRef.current?.setPenValue && drawTool !== 'erase') nvRef.current.setPenValue(nextActive.value);
      }
    }
    syncVisibleDrawingFromFull({ labels: remaining, hiddenLabels: nextHidden, forceRefresh: true });
  };

  const handleExportScene = async () => {
    // Virtual ROI groups have no streamline file — never export them as tracts.
    const visibleSelectedTracts = Array.from(selectedTracts).filter(p => !hiddenTracts.has(p) && !isVirtualTractPath(p));
    const layerPaths = Array.from(new Set([...volumeSources.map(v => v.path), ...volumeMeshSources.map(v => v.path)]));
    const visibleNetworkKeys = Array.from(selectedNetworks).filter(k => !hiddenNetworks.has(k));

    const meshes = [
      ...layerPaths.map(p => {
        // Parcellation layers with a label subset selection export only the
        // selected labels (merged file + one binary mask per label)
        const allLabels = asegLabelsRef.current[p];
        const selected = asegSelectedRef.current[p];
        const labels = (allLabels && selected && selected.size > 0 && selected.size < allLabels.length)
          ? Array.from(selected).sort((a, b) => a - b)
          : undefined;
        return {
          kind: 'layer',
          path: p,
          name: (p.split('/').pop() || p).replace(/\.(nii(\.gz)?|mgz)$/i, ''),
          ...(labels ? { labels } : {}),
        };
      }),
      ...visibleNetworkKeys.map(k => {
        const parsed = parseNetworkOption(k);
        if (!parsed) return null;
        const atlas = parcellationAtlases.find(a => a.atlas_id === parsed.atlasId);
        return {
          kind: 'network',
          path: atlas?.dseg_path ?? '',
          network_type: parsed.netType as string,
          network_name: parsed.net,
          name: getNetworkDisplayName(parsed.net),
        };
      }).filter((m): m is { kind: string; path: string; network_type: string; network_name: string; name: string } => !!m && !!m.path),
    ];

    if (visibleSelectedTracts.length === 0 && meshes.length === 0) {
      addNotification(t('subjectRecap.nothingToExport'), 'warning');
      return;
    }
    if (meshes.length > 0 && selectedVolumeMode === 'mesh' && !selectedMeshFormat) return;
    if (visibleSelectedTracts.length > 0 && selectedFormats.size === 0 && meshes.length === 0) return;

    setIsExporting(true);
    setShowExportDropdown(false);

    // Build initial module_progress so FloatingRunStatus shows items immediately
    const initialModules = [
      ...visibleSelectedTracts.map(p => ({ name: (p.split('/').pop() || p).replace(/\.(tck|trk)$/i, ''), status: 'pending' as const, progress: 0 })),
      ...meshes.map(m => ({ name: m.name, status: 'pending' as const, progress: 0 })),
    ];

    let exportId: string | null = null;
    let pollStopped = false;
    const stopPolling = () => { pollStopped = true; };

    try {
      const createResp = await axios.post(`${API}/subjects/${subject}/export-scene/jobs`, {
        subject_id: subject,
        session_id: sessionIdRef.current,
        tract_paths: visibleSelectedTracts,
        formats: Array.from(selectedFormats),
        mesh_format: selectedMeshFormat,
        volume_mode: selectedVolumeMode,
        meshes,
      });
      exportId = createResp.data.export_id as string;
      if (!exportId) throw new Error('No export id returned');

      addSyntheticRun(exportId, subject, {
        status: 'running',
        message: t('subjectRecap.exportingStart', { total: initialModules.length }),
        module_progress: initialModules,
        logs: [],
      } as any);

      let lastLogLen = 0;
      // Sequential polling: one request in flight at a time (no overlapping or
      // out-of-order responses); gives up after a few consecutive failures so a
      // dead backend cannot leave the export spinning forever.
      const MAX_POLL_FAILURES = 5;
      let pollFailures = 0;
      for (;;) {
        if (pollStopped) throw new Error('Export job polling stopped');
        let job: any;
        try {
          const r = await axios.get(`${API}/subjects/${subject}/export-scene/jobs/${exportId}`);
          job = r.data;
          pollFailures = 0;
        } catch (e: any) {
          if (e?.response?.status === 404) throw new Error('Export job not found');
          pollFailures += 1;
          if (pollFailures >= MAX_POLL_FAILURES) throw new Error('Export job status unavailable');
          await new Promise(res => setTimeout(res, 350));
          continue;
        }
        const done = job.done ?? 0;
        const total = job.total ?? initialModules.length;
        const pct = total ? Math.round((done / total) * 100) : 0;
        const newLogs: string[] = Array.isArray(job.logs) ? job.logs.slice(lastLogLen) : [];
        lastLogLen = Array.isArray(job.logs) ? job.logs.length : lastLogLen;

        const patch: any = {
          status: job.status === 'completed' ? 'running' : job.status === 'error' ? 'error' : job.status === 'cancelled' ? 'cancelled' : 'running',
          message: job.status === 'completed' ? t('subjectRecap.exportPacking') : t('subjectRecap.exportingProgress', { done, total, pct }),
          module_progress: job.module_progress ?? initialModules,
        };
        if (newLogs.length) patch.appendLogs = newLogs;
        // keep the run visible as running even when backend says completed until we download
        if (job.status !== 'completed' && job.status !== 'error' && job.status !== 'cancelled') {
          updateSyntheticRun(exportId!, patch);
        } else if (job.status === 'completed') {
          updateSyntheticRun(exportId!, { ...patch, message: t('subjectRecap.exportReady') });
          break;
        } else {
          updateSyntheticRun(exportId!, { status: job.status, message: job.message || t('subjectRecap.exportFailedShort'), module_progress: job.module_progress });
          throw new Error(job.message || t('subjectRecap.exportFailedShort'));
        }
        await new Promise(res => setTimeout(res, 350));
      }

      // Download the finished archive
      const dlResp = await axios.get(`${API}/subjects/${subject}/export-scene/jobs/${exportId}/download`, {
        responseType: 'blob',
        timeout: 600000,
      });
      const url = window.URL.createObjectURL(new Blob([dlResp.data]));
      const link = document.createElement('a');
      link.href = url;
      link.setAttribute('download', `${subject}_scene.zip`);
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      window.URL.revokeObjectURL(url);

      updateSyntheticRun(exportId, { status: 'completed', message: t('subjectRecap.exportDone'), module_progress: undefined } as any);
      // leave completed run in FloatingRunStatus for user to dismiss; auto-clear the synthetic run's server job on download already handled
      addNotification(t('subjectRecap.sceneExported'), 'success');
    } catch (error: any) {
      if (exportId) {
        try { updateSyntheticRun(exportId, { status: 'error', message: error?.message || t('subjectRecap.exportFailedShort') } as any); } catch { /* best-effort, safe to ignore */ }
      }
      console.error('Failed to export scene:', error);
      let message = t('subjectRecap.exportFailed', { error: getApiErrorMessage(error) });
      if (error.response?.data) {
        if (error.response.data instanceof Blob) {
          try {
            const text = await error.response.data.text();
            const data = JSON.parse(text);
            if (data.detail) message = data.detail;
          } catch { /* best-effort, safe to ignore */ }
        } else if (error.response.data?.detail) {
          message = error.response.data.detail;
        } else if (typeof error.response.data === 'string') {
          message = error.response.data;
        }
      } else if (error.message && !error.message.includes('Export job')) {
        message = error.message;
      }
      // don't double-notify if we already surfaced job error via synthetic run
      if (!exportId || error.response) addNotification(message, 'error', 6000);
    } finally {
      stopPolling();
      setIsExporting(false);
    }
  };

  const handleDeleteTract = async (tractPath: string, tractName: string): Promise<void> => {
    cancelPendingTractRoiAutosave(tractPath);
    try {
      const resp = await axios.delete(`${API}/subjects/${subject}/delete-tract`, {
        params: { tract_path: tractPath }
      });
      if (resp.data.status === 'ok') {
        const nextSel = new Set(selectedTractsRef.current);
        nextSel.delete(tractPath);
        selectedTractsRef.current = nextSel;
        setSelectedTracts(nextSel);
        if (hiddenTractsRef.current.has(tractPath)) {
          const nextHid = new Set(hiddenTractsRef.current);
          nextHid.delete(tractPath);
          hiddenTractsRef.current = nextHid;
          setHiddenTracts(nextHid);
        }
        setGhost(tractPath, false);
        if (activeTractPathRef.current === tractPath) {
          setActiveTractPath(null);
        }
        if (expandedTractROIRef.current === tractPath) {
          setExpandedTractROI(null);
        }
        await unloadTractMesh(tractPath, { removeRois: false });
        // Remove ROIs for this tract (even when tract mesh was hidden/unloaded)
        removeTractROIs(tractPath);
        setTractFiles(prev => prev.filter(t => t.path !== tractPath));
        // Refresh the file tree to update tract and ROI lists
        const treeResp = await axios.get(`${API}/subjects/${subject}/nifti-tree`);
        treeRef.current = treeResp.data;
        setTree(treeResp.data);
        await refreshTractFiles();
        addNotification(t('visualization.tractDeleted', { name: tractName }), 'success', 3000);
      }
    } catch (error) {
      addNotification(t('visualization.deleteFailed'), 'error');
    } finally {
      setDeleteConfirmTract(null);
    }
  };

  const exportLabel = async (label: number, name: string, opts?: { silent?: boolean; tractPath?: string }): Promise<boolean> => {
    if (!nvRef.current) return false;
    const nv = nvRef.current;
    const drawBitmap: Uint8Array | undefined = nv.drawBitmap;
    if (!drawBitmap) { if (!opts?.silent) addNotification(t('visualization.noDrawingBitmap'), 'error'); return false; }
    const labelObj = labels.find(l => l.value === label);
    const tractPath = opts?.tractPath ?? labelObj?.tractPath;
    let tractName: string | null = null;
    if (tractPath) {
      tractName = tractPath.split('/').pop()?.replace(/\.(tck|trk)$/i, '') || null;
    }
    try {
      const safe = sanitizeEntityName(name) || 'label';
      const filename = `${safe}.nii.gz`;
      const baseVolume = nv.volumes?.[0];
      if (!baseVolume || !baseVolume.hdr) { addNotification(t('visualization.baseVolumeMissingHeader'), 'error'); return false; }
      const baseVolumePath = volumeSources[0]?.path;
      if (!baseVolumePath) { addNotification(t('visualization.baseVolumeMissingHeader'), 'error'); return false; }
      const dimsSource = nv.back?.dims || baseVolume.dimsRAS || baseVolume.dims || baseVolume.hdr?.dims;
      const drawDims = Array.isArray(dimsSource) || ArrayBuffer.isView(dimsSource)
        ? Array.from(dimsSource as ArrayLike<number>).slice(1, 4).map(Number)
        : [];
      if (drawDims.length !== 3 || drawDims.some(d => !Number.isFinite(d) || d <= 0)) {
        throw new Error('Could not determine drawing dimensions');
      }
      const sourceBitmap = fullDrawBitmapRef.current && fullDrawBitmapRef.current.length === drawBitmap.length
        ? fullDrawBitmapRef.current
        : drawBitmap;
      const labelBitmap = new Uint8Array(sourceBitmap.length);
      for (let i = 0; i < sourceBitmap.length; i++) labelBitmap[i] = sourceBitmap[i] === label ? 1 : 0;
      const formData = new FormData();
      formData.append('file', new Blob([labelBitmap], { type: 'application/octet-stream' }), filename);
      formData.append('label_name', safe);
      formData.append('label_value', label.toString());
      formData.append('source_space', 'niivue_draw_ras');
      formData.append('draw_dims', JSON.stringify(drawDims));
      if (tractName) formData.append('tract_name', tractName);
      formData.append('ref_volume', baseVolumePath);
      const response = await fetch(apiUrl(`/subjects/${subject}/save-roi`), { method: 'POST', body: formData });
      if (!response.ok) {
        let detail = `Server error: ${response.status}`;
        try {
          const body = await response.json();
          if (body?.detail) detail = body.detail;
        } catch { /* best-effort, safe to ignore */ }
        throw new Error(detail);
      }
      if (!opts?.silent) addNotification(t('visualization.roiSavedSuccessfully', { name: safe, folderInfo: '' }), 'success', 4000);
      return true;
    } catch (e) {
      if (!opts?.silent) addNotification(t('visualization.exportFailed', { error: e instanceof Error ? e.message : '' }), 'error', 6000);
      return false;
    }
  };

  const scheduleAutosave = (labelValue: number) => {
    const labelObj = labelsRef.current.find(l => l.value === labelValue);
    if (!labelObj) return;
    if (autosaveTimerRef.current) window.clearTimeout(autosaveTimerRef.current);
    pendingAutosaveLabelRef.current = labelValue;
    autosaveTimerRef.current = window.setTimeout(() => {
      pendingAutosaveLabelRef.current = null;
      runRoiAutosaveBody(labelValue, labelObj.name);
    }, 800);
  };

  const addLabel = (tractPath: string) => {
    const curLabels = labelsRef.current;
    const id = curLabels.length ? Math.max(...curLabels.map(l => l.id)) + 1 : 1;
    const val = curLabels.length ? Math.max(...curLabels.map(l => l.value)) + 1 : 1;
    const defaultName = sanitizeEntityName(t('visualization.defaultROIName', { id })) || `ROI_${id}`;
    const next = [...curLabels, { id, name: defaultName, value: val, editing: true, tractPath }];
    labelsRef.current = next;
    setLabels(next);
    setSelectedLabel(val);
    if (nvRef.current?.setPenValue && drawTool !== 'erase') nvRef.current.setPenValue(val);
    void exportLabel(val, defaultName, { silent: true, tractPath });
  };
  // Keep a stable ref so memoized mode toggles always seed ROIs with fresh state.
  useEffect(() => { addLabelRef.current = addLabel; });

  const launchBundleTracking = async (tractPath: string, tractName: string) => {
    const rawBase = (tractPath.split('/').pop() || tractName).replace(/\.(tck|trk)$/i, '');
    const baseName = sanitizeEntityName(rawBase) || rawBase;
    cancelPendingRoiAutosave();

    const tractLabels = labels.filter(l => l.tractPath === tractPath);
    let roiFilesToSend: string[] | undefined;
    if (tractLabels.length > 0) {
      const visibleLabels = tractLabels.filter(l => !hiddenLabelsRef.current.has(l.value));
      if (visibleLabels.length === 0) {
        addNotification(t('subjectRecap.noVisibleRoisToTrack'), 'warning', 4000);
        return;
      }
      const nv = nvRef.current;
      const bitmap = (
        fullDrawBitmapRef.current && fullDrawBitmapRef.current.length === nv?.drawBitmap?.length
          ? fullDrawBitmapRef.current
          : nv?.drawBitmap
      ) as Uint8Array | undefined;
      if (bitmap) {
        const nonEmptyNames: string[] = [];
        for (const lbl of visibleLabels) {
          let hasVoxels = false;
          for (let i = 0; i < bitmap.length; i++) {
            if (bitmap[i] === lbl.value) {
              hasVoxels = true;
              break;
            }
          }
          if (!hasVoxels) continue;
          const cleanName = sanitizeEntityName(lbl.name) || lbl.name;
          await exportLabel(lbl.value, cleanName, { silent: true, tractPath });
          nonEmptyNames.push(cleanName);
        }
        if (nonEmptyNames.length === 0) {
          addNotification(t('subjectRecap.noVisibleRoisToTrack'), 'warning', 4000);
          return;
        }
        roiFilesToSend = nonEmptyNames;
      } else {
        roiFilesToSend = visibleLabels.map(l => sanitizeEntityName(l.name) || l.name);
      }
    }

    try {
      const trackOpts: Record<string, any> = { bundle: baseName, force: true };
      if (roiFilesToSend && roiFilesToSend.length > 0) {
        trackOpts.roi_files = roiFilesToSend;
      }
      const response = await axios.post(`${API}/run`, {
        selection: {
          subject_id: subject,
          modules: ['trackBundles'],
          algorithm: null,
          module_options: { trackBundles: trackOpts },
        }
      });
      const runId = response.data?.run_id;
      if (runId) {
        launchedTrackRunsRef.current[runId] = { tractPath, targetBase: baseName };
        addRun(runId, subject);
      }
    } catch (e) {
      addNotification(t('subjectRecap.launchBundleTrackingFailed') || 'Failed to launch bundle tracking', 'error');
    }
  };

  const loadTractROIs = async (tractPath: string) => {
    const tractName = tractPath.split('/').pop()?.replace(/\.(tck|trk)$/i, '') || '';
    const roiFiles = await searchROIFiles(tractName);
    if (roiFiles.length === 0) return;

    const curLabels = labelsRef.current;
    const existingLabels = curLabels.filter(l => l.tractPath === tractPath);
    const newLabels: LabelDef[] = [];
    const roiLabels: LabelDef[] = [];
    const renamedExisting = new Map<number, string>();
    let maxValue = curLabels.length ? Math.max(...curLabels.map(l => l.value)) : 0;
    let maxId = curLabels.length ? Math.max(...curLabels.map(l => l.id)) : 0;

    for (const roiFile of roiFiles) {
      const normalizedName = sanitizeEntityName(roiFile.name) || roiFile.name;
      const existingLabel = existingLabels.find(
        l => l.name === normalizedName || sanitizeEntityName(l.name) === normalizedName
      );
      if (existingLabel) {
        if (existingLabel.name !== normalizedName) {
          renamedExisting.set(existingLabel.id, normalizedName);
          roiLabels.push({ ...existingLabel, name: normalizedName });
        } else {
          roiLabels.push(existingLabel);
        }
        continue;
      }

      maxValue++;
      maxId++;
      const newLabel = {
        id: maxId,
        name: normalizedName,
        value: maxValue,
        tractPath
      };
      newLabels.push(newLabel);
      roiLabels.push(newLabel);
    }

    if (renamedExisting.size > 0 || newLabels.length > 0) {
      const nextLabels = [
        ...curLabels.map(l => renamedExisting.has(l.id) ? { ...l, name: renamedExisting.get(l.id)! } : l),
        ...newLabels,
      ];
      labelsRef.current = nextLabels;
      setLabels(nextLabels);
    }
    if (newLabels.length > 0 && !hiddenTractsRef.current.has(tractPath)) {
      setSelectedLabel(newLabels[0].value);
      if (nvRef.current?.setPenValue && drawTool !== 'erase') nvRef.current.setPenValue(newLabels[0].value);
    }
    await loadMultipleROIs(roiFiles, roiLabels);
    const tractMesh = meshOverlayMapRef.current[tractPath];
    if (tractMesh) {
      applyMeshColor(tractMesh, getTractColor(tractPath));
      nvRef.current?.updateGLVolume?.();
      nvRef.current?.drawScene?.();
    }
  };

  const selectRoiLabel = (val: number) => {
    setSelectedLabel(val);
    if (hiddenLabelsRef.current.has(val)) {
      const next = new Set(hiddenLabelsRef.current);
      next.delete(val);
      applyHiddenLabelsToDrawing(next);
    }
    if (nvRef.current?.setPenValue && drawTool !== 'erase') nvRef.current.setPenValue(val);
  };

  const renameROIFile = async (labelId: number, oldName: string, newName: string) => {
    const label = labels.find(l => l.id === labelId);
    if (!label) return;
    const cleanNew = sanitizeEntityName(newName);
    if (!cleanNew || cleanNew === oldName) return;
    const tractPath = label.tractPath;
    let tractName: string | null = null;
    if (tractPath) {
      tractName = tractPath.split('/').pop()?.replace(/\.(tck|trk)$/i, '') || null;
    }
    try {
      const params = new URLSearchParams();
      params.append('old_name', oldName);
      params.append('new_name', cleanNew);
      if (tractName) params.append('tract_name', tractName);
      const resp = await fetch(apiUrl(`/subjects/${subject}/rename-roi?${params}`), { method: 'PUT' });
      if (!resp.ok) {
        let detail = `Server error: ${resp.status}`;
        try { const body = await resp.json(); if (body?.detail) detail = body.detail; } catch { /* best-effort, safe to ignore */ }
        throw new Error(detail);
      }
      setLabels(prev => prev.map(l => l.id === labelId ? { ...l, name: cleanNew } : l));
      addNotification(t('visualization.roiRenamed', { oldName, newName: cleanNew }), 'success', 3000);
    } catch (e: any) {
      console.error('Failed to rename ROI:', e);
      addNotification(`${t('visualization.renameROIFailed')}: ${getApiErrorMessage(e)}`, 'error', 5000);
      // rollback optimistic label change
      setLabels(prev => prev.map(l => l.id === labelId ? { ...l, name: oldName } : l));
    }
  };

  const deleteLabel = async (labelId: number) => {
    const labelToDelete = labelsRef.current.find(l => l.id === labelId);
    if (!labelToDelete) return;
    if (pendingAutosaveLabelRef.current === labelToDelete.value) {
      cancelPendingRoiAutosave();
    }
    if (roiPrimitive && roiPrimitive.label === labelToDelete.value) {
      setRoiPrimitive(null);
      roiPrimitiveBaseBitmapRef.current = null;
    }
    const tractPath = labelToDelete.tractPath;
    let tractName: string | null = null;
    if (tractPath) {
      tractName = tractPath.split('/').pop()?.replace(/\.(tck|trk)$/i, '') || null;
    }
    const nv = nvRef.current;
    if (fullDrawBitmapRef.current) {
      const full = fullDrawBitmapRef.current;
      for (let i = 0; i < full.length; i++) { if (full[i] === labelToDelete.value) full[i] = 0; }
    }
    if (nv?.drawBitmap) {
      const bitmap = nv.drawBitmap;
      for (let i = 0; i < bitmap.length; i++) { if (bitmap[i] === labelToDelete.value) bitmap[i] = 0; }
      if (!fullDrawBitmapRef.current) fullDrawBitmapRef.current = new Uint8Array(nv.drawBitmap);
      nv.refreshDrawing?.();
    }
    let backendOk = false;
    try {
      const params = new URLSearchParams();
      params.append('roi_name', labelToDelete.name);
      if (tractName) params.append('tract_name', tractName);
      const resp = await fetch(apiUrl(`/subjects/${subject}/delete-roi?${params}`), { method: 'DELETE' });
      if (!resp.ok) {
        let detail = `Server error: ${resp.status}`;
        try { const body = await resp.json(); if (body?.detail) detail = body.detail; } catch { /* best-effort, safe to ignore */ }
        throw new Error(detail);
      }
      backendOk = true;
    } catch (e: any) {
      console.error('Failed to delete ROI:', e);
      addNotification(`${t('visualization.deleteROIFailed')}: ${getApiErrorMessage(e)}`, 'error', 5000);
    }
    const newLabels = labelsRef.current.filter(l => l.id !== labelId);
    labelsRef.current = newLabels;
    setLabels(newLabels);
    const nextHidden = new Set(hiddenLabelsRef.current);
    nextHidden.delete(labelToDelete.value);
    hiddenLabelsRef.current = nextHidden;
    setHiddenLabels(nextHidden);
    if (selectedLabelRef.current === labelToDelete.value && newLabels.length > 0) {
      const nextActive = newLabels.find(
        l => !hiddenTractsRef.current.has(l.tractPath) && !nextHidden.has(l.value)
      ) ?? newLabels[0];
      setSelectedLabel(nextActive.value);
      if (nvRef.current?.setPenValue && drawTool !== 'erase') nvRef.current.setPenValue(nextActive.value);
    }
    syncVisibleDrawingFromFull({ labels: newLabels, hiddenLabels: nextHidden });
    if (backendOk) addNotification(t('visualization.roiDeleted', { name: labelToDelete.name }), 'success', 3000);
  };

  const toggleLabelVisibility = (labelValue: number) => {
    const nv = nvRef.current;
    if (!nv?.drawBitmap) return;
    const next = new Set(hiddenLabelsRef.current);
    if (next.has(labelValue)) next.delete(labelValue); else next.add(labelValue);
    applyHiddenLabelsToDrawing(next);
  };

  // Sync drawing tool changes with Niivue
  useEffect(() => {
    if (!nvRef.current) return;
    const nv = nvRef.current;
    if (drawTool === 'wand') {
      nv.opts.clickToSegment = true;
      nv.opts.clickToSegmentIs2D = false;
      nv.opts.clickToSegmentAutoIntensity = true;
      nv.opts.clickToSegmentPercent = wandIntensity;
      nv.opts.clickToSegmentMaxDistanceMM = wandDistance;
    } else {
      nv.opts.clickToSegment = false;
      nv.opts.clickToSegmentIs2D = false;
      nv.opts.clickToSegmentAutoIntensity = false;
    }
    if (drawTool === 'none' || drawTool === 'box' || drawTool === 'sphere') { nv.setDrawingEnabled?.(false); }
    else {
      nv.setDrawingEnabled?.(true);
      if (drawTool === 'erase') nv.setPenValue?.(-0);
      else if (drawTool === 'fill') nv.setPenValue?.(selectedLabel, true);
      else nv.setPenValue?.(selectedLabel);
    }
  }, [drawTool, selectedLabel, wandIntensity, wandDistance]);

  // When the active layer changes while wand is armed, clear the preview so
  // the next hover recomputes from the new layer's intensities.
  useEffect(() => {
    if (drawTool !== 'wand' || !nvRef.current) return;
    const nv: any = nvRef.current;
    if (nv.clickToSegmentIsGrowing) {
      nv.clickToSegmentIsGrowing = false;
      if (nv.drawBitmap && nv.clickToSegmentGrowingBitmap) {
        try { nv.clickToSegmentGrowingBitmap.set(nv.drawBitmap); } catch { /* best-effort, safe to ignore */ }
      }
      nv.refreshDrawing?.(true, true);
      nv.drawScene?.();
    } else {
      nv.refreshDrawing?.(true, true);
      nv.drawScene?.();
    }
  }, [activeFile, drawTool]);

  // Re-arm fill on mousedown
  useEffect(() => {
    const canvas = viewerNv?.canvas as HTMLElement | undefined;
    if (!canvas) return;
    // Read the live instance at event time; the effect re-binds when the viewer is rebuilt.
    const preFill = () => {
      if (drawTool !== 'none' && !wandEraseArmedRef.current && !tractEditModeRef.current) roiHistoryPrime();
      if (drawTool === 'fill') nvRef.current?.setPenValue?.(selectedLabel, true);
    };
    canvas.addEventListener('mousedown', preFill, true);
    return () => { canvas.removeEventListener('mousedown', preFill, true); };
  }, [drawTool, selectedLabel, viewerNv]);

  // Autosave on drawing end
  useEffect(() => {
    const nv = nvRef.current;
    const canvas = nv?.canvas as HTMLCanvasElement | undefined;
    if (!canvas) return;
    const onEnd = () => {
      if (!nvRef.current?.drawBitmap) return;
      const nvbm = nvRef.current.drawBitmap as Uint8Array;
      // Wand-erase mode: every wand commit deletes immediately — never ROI.
      // (commit clears the drawing, so each click starts fresh.)
      if (wandEraseArmedRef.current && drawTool === 'wand') {
        const grown = collectBitmapIndices(nvbm, selectedLabel);
        if (grown.length === 0) return; // clicked empty area: silent no-op
        const seedPath = activeFileRef.current || firstAnatVolume || '';
        applyEraseGrown(seedPath, grown);
        return;
      }
      if (getEffectiveHiddenLabelValues().has(selectedLabel)) return;
      let full = fullDrawBitmapRef.current;
      if (!full) full = new Uint8Array(nvbm);
      for (let i = 0; i < nvbm.length; i++) {
        if (nvbm[i] === selectedLabel) full[i] = selectedLabel;
        else if (full[i] === selectedLabel) full[i] = 0;
      }
      fullDrawBitmapRef.current = full;
      if (drawTool !== 'none') roiHistoryPush();
      if (drawTool !== 'none') scheduleAutosave(selectedLabel);
    };
    canvas.addEventListener('mouseup', onEnd, true);
    canvas.addEventListener('touchend', onEnd, true);
    return () => {
      canvas.removeEventListener('mouseup', onEnd, true);
      canvas.removeEventListener('touchend', onEnd, true);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [drawTool, selectedLabel, nvRef.current?.canvas, applyEraseGrown]);

  // Leaving the wand tool exits erase mode (its grow depends on wand opts).
  useEffect(() => {
    if (drawTool !== 'wand' && wandEraseArmedRef.current) {
      exitWandEraseMode();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [drawTool]);

  // Wand-erase 3D: click a structure in the 3D render to grow the same
  // intensity-matched tissue the 2D wand would select, and delete it
  // immediately. NiiVue's clickToSegment ignores the 3D pane, so this path
  // grows with the shared kernel instead. The event is NOT swallowed — NiiVue
  // still moves the crosshair to the clicked point. 2D clicks need no
  // handling here: NiiVue grows on mousedown and mouseup applies.
  useEffect(() => {
    if (!wandEraseArmed || drawTool !== 'wand') return;
    const nv = nvRef.current;
    const canvas = nv?.canvas as HTMLCanvasElement | undefined;
    if (!canvas) return;
    const onDown = (e: MouseEvent) => {
      if (e.button !== 0 || !wandEraseArmedRef.current) return;
      const rect = canvas.getBoundingClientRect();
      const cssX = e.clientX - rect.left;
      const cssY = e.clientY - rect.top;
      if (!isIn3DPane(nv, cssX, cssY)) return;
      const seed = resolveEraseSeed();
      if (!seed) return;
      const model = resectionRef.current.ensureModelForVolume(seed.nvVolume);
      if (!model) {
        addNotification(
          t('subjectRecap.wandEraseNoSeed', { defaultValue: 'Could not seed the wand on this layer' }),
          'warning',
        );
        return;
      }
      const pick = pickWandSeedFrom3D(nv, canvas, cssX, cssY, model.vol);
      if (!pick) {
        addNotification(
          t('subjectRecap.wandEraseMiss', { defaultValue: 'No tissue under the 3D cursor' }),
          'info',
        );
        return;
      }
      const grown = growWandRegion(model.vol, pick.rasIdx, wandIntensity, wandDistance);
      if (grown.length === 0) {
        addNotification(
          t('subjectRecap.wandEraseNoMatch', { defaultValue: 'Wand found no matching tissue there' }),
          'info',
        );
        return;
      }
      // A hover preview may be on screen — the commit below clears it.
      eraseHoverRef.current = null;
      applyEraseGrown(seed.path, grown);
    };
    canvas.addEventListener('mousedown', onDown, true);
    return () => { canvas.removeEventListener('mousedown', onDown, true); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wandEraseArmed, drawTool, wandIntensity, wandDistance, applyEraseGrown]);

  // Wand-erase 3D hover: moving over the 3D render previews the very voxels a
  // click would remove, painted into the 2D slices via the drawing layer.
  // Throttled to one recompute per frame AND only when the hovered seed voxel
  // changes, so steady hovering costs nothing and sweeps stay interactive.
  useEffect(() => {
    if (!wandEraseArmed || drawTool !== 'wand') return;
    const nv = nvRef.current;
    const canvas = nv?.canvas as HTMLCanvasElement | undefined;
    if (!canvas) return;
    let raf = 0;
    let lastClientX = 0;
    let lastClientY = 0;
    const clearHover = () => {
      if (!eraseHoverRef.current) return;
      eraseHoverRef.current = null;
      const bmp = nv.drawBitmap as Uint8Array | undefined;
      if (bmp) {
        bmp.fill(0);
        try { nv.refreshDrawing?.(); nv.drawScene?.(); } catch { /* non-fatal */ }
      }
    };
    const fire = () => {
      raf = 0;
      if (!wandEraseArmedRef.current) return;
      const rect = canvas.getBoundingClientRect();
      const cssX = lastClientX - rect.left;
      const cssY = lastClientY - rect.top;
      if (!isIn3DPane(nv, cssX, cssY) || !isEraseSeedUsable()) {
        clearHover();
        return;
      }
      const seed = resolveEraseSeed();
      if (!seed) {
        clearHover();
        return;
      }
      const api = resectionRef.current;
      const model = api.ensureModelForVolume(seed.nvVolume);
      if (!model) {
        clearHover();
        return;
      }
      const pick = pickWandSeedFrom3D(nv, canvas, cssX, cssY, model.vol);
      if (!pick) {
        clearHover();
        return;
      }
      const prev = eraseHoverRef.current;
      if (prev && prev.seedIdx === pick.rasIdx && prev.seedPath === seed.path) return;
      const grown = growWandRegion(model.vol, pick.rasIdx, wandIntensity, wandDistance);
      const bmp = nv.drawBitmap as Uint8Array | undefined;
      const total = model.vol.dims.nx * model.vol.dims.ny * model.vol.dims.nz;
      if (!bmp || bmp.length !== total || grown.length === 0) {
        clearHover();
        return;
      }
      bmp.fill(0);
      for (let n = 0; n < grown.length; n++) bmp[grown[n]] = selectedLabel;
      eraseHoverRef.current = { seedIdx: pick.rasIdx, seedPath: seed.path };
      try { nv.refreshDrawing?.(true, false); nv.drawScene?.(); } catch { /* non-fatal */ }
    };
    const onMove = (e: MouseEvent) => {
      if (!wandEraseArmedRef.current || e.buttons !== 0) return;
      lastClientX = e.clientX;
      lastClientY = e.clientY;
      if (raf) return;
      raf = requestAnimationFrame(fire);
    };
    const onLeave = () => {
      if (raf) {
        cancelAnimationFrame(raf);
        raf = 0;
      }
      clearHover();
    };
    canvas.addEventListener('mousemove', onMove, true);
    canvas.addEventListener('mouseleave', onLeave, true);
    return () => {
      if (raf) cancelAnimationFrame(raf);
      canvas.removeEventListener('mousemove', onMove, true);
      canvas.removeEventListener('mouseleave', onLeave, true);
      eraseHoverRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wandEraseArmed, drawTool, wandIntensity, wandDistance, selectedLabel, resolveEraseSeed, isEraseSeedUsable]);

  // ROI undo/redo: restores a snapshot of the full ROI bitmap. Returns true when handled.
  const roiHistoryStepRef = useRef<(redo: boolean) => boolean>(() => false);
  roiHistoryStepRef.current = (redo: boolean) => {
    const nv = nvRef.current;
    const cur = roiHistoryCur();
    if (!nv?.drawBitmap || !cur) return false;
    const snap = redo ? roiHistoryRef.current.redo() : roiHistoryRef.current.undo(cur);
    if (!snap || snap.length !== nv.drawBitmap.length) return false;
    // Every label the step touched must be re-saved, or disk and screen disagree.
    for (let i = 0; i < snap.length; i++) {
      if (snap[i] === cur[i]) continue;
      if (snap[i]) roiUndoDirtyRef.current.add(snap[i]);
      if (cur[i]) roiUndoDirtyRef.current.add(cur[i]);
    }
    fullDrawBitmapRef.current = snap;
    roiPrimitiveBaseBitmapRef.current = null;
    syncVisibleDrawingFromFull({ labels: labelsRef.current, forceRefresh: true });
    if (pendingAutosaveLabelRef.current != null) roiUndoDirtyRef.current.add(pendingAutosaveLabelRef.current);
    cancelPendingRoiAutosave();
    if (roiUndoTimerRef.current) window.clearTimeout(roiUndoTimerRef.current);
    roiUndoTimerRef.current = window.setTimeout(() => {
      const dirty = [...roiUndoDirtyRef.current];
      roiUndoDirtyRef.current.clear();
      for (const v of dirty) {
        const l = labelsRef.current.find(x => x.value === v);
        if (l) runRoiAutosaveBody(v, l.name);
      }
    }, 800);
    return true;
  };
  const roiUndoDirtyRef = useRef(new Set<number>());
  const roiUndoTimerRef = useRef<number | null>(null);
  useEffect(() => { roiHistoryRef.current.reset(); }, [subject]);

  // Tract editor, resection and wand-erase key bindings (toggle mode for reliability on all platforms)
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      // Ignore if user is typing in an input field
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLSelectElement) return;
      if (e.target instanceof HTMLElement && e.target.isContentEditable) return;
      const mod = e.ctrlKey || e.metaKey;
      const lower = e.key.toLowerCase();
      if (mod && !e.altKey && (lower === 'z' || lower === 'y')) {
        const redo = lower === 'y' || e.shiftKey;
        if (tractEditModeRef.current) {
          e.preventDefault();
          if (redo) tractEditor.redo(); else tractEditor.undo();
        } else if (!wandEraseArmedRef.current && roiHistoryStepRef.current(redo)) {
          e.preventDefault();
          e.stopPropagation();
        }
        return;
      }
      if (e.key === 'd' || e.key === 'D') {
        e.preventDefault();
        e.stopPropagation();
        toggleTractEditSafe();
      }
      if (e.key === 't' || e.key === 'T') {
        e.preventDefault();
        e.stopPropagation();
        toggleResectionSafe();
      }
      if (e.key === 'e' || e.key === 'E') {
        e.preventDefault();
        e.stopPropagation();
        toggleWandEraseMode();
      }
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => { window.removeEventListener('keydown', handleKeyDown, true); };
  }, [tractEditor, resection, toggleTractEditSafe, toggleResectionSafe, toggleWandEraseMode]);

  // Close colormap dropdown when clicking outside
  useEffect(() => {
    if (!openColormapDropdown) return;
    const handleClickOutside = (e: MouseEvent) => {
      if (ignoreNextClickOutsideRef.current) {
        ignoreNextClickOutsideRef.current = false;
        return;
      }
      const target = e.target as HTMLElement;
      if (!target.closest('.colormap-dropdown-container')) {
        setOpenColormapDropdown(null);
      }
    };
    document.addEventListener('click', handleClickOutside);
    return () => document.removeEventListener('click', handleClickOutside);
  }, [openColormapDropdown]);

  // Session temp cleanup on unmount and tab close
  useEffect(() => {
    const sessionId = sessionIdRef.current;
    const cleanup = () => {
      // The route is DELETE-only (sendBeacon would POST); keepalive lets it outlive the page.
      // apiUrl carries the loopback token as a query parameter.
      try {
        void fetch(
          apiUrl(`/subjects/${subject}/cleanup-session-temps?session_id=${encodeURIComponent(sessionId)}`),
          { method: 'DELETE', keepalive: true },
        ).catch(() => { /* best effort */ });
      } catch { /* best effort */ }
    };
    window.addEventListener('beforeunload', cleanup);
    return () => {
      window.removeEventListener('beforeunload', cleanup);
      void axios.delete(`${API}/subjects/${subject}/cleanup-session-temps`, {
        params: { session_id: sessionId },
      }).catch((e) => { console.debug('cleanup-session-temps failed (best effort):', e); });
    };
  }, [subject]);

  // Collect file metadata (display, space) from tree
  const collectFileMeta = useCallback((node: TreeNode | null, acc: Record<string, { display?: string; space?: string }> = {}): Record<string, { display?: string; space?: string }> => {
    if (!node) return acc;
    if (node.type === 'file' && (node.display || node.space)) {
      acc[node.path] = { display: node.display, space: node.space };
    }
    node.children?.forEach(c => collectFileMeta(c, acc));
    return acc;
  }, []);
  const fileMetaMap = useMemo(() => collectFileMeta(tree), [tree, collectFileMeta]);

  const getLayerDisplay = useCallback((path: string, fallback: string) => {
    const raw = fileMetaMap[path]?.display ?? fallback;
    const cleaned = raw.replace(/\bscalar\b/gi, ' ').replace(/\s+/g, ' ').trim();
    return cleaned || raw;
  }, [fileMetaMap]);

  const getLayerSpace = useCallback((path: string): string | null => {
    const s = fileMetaMap[path]?.space;
    return s && s !== 'unknown' ? s : null;
  }, [fileMetaMap]);

  // One warning per path when a live registration fails (parity with warp-to-mni failures).
  useEffect(() => {
    Object.entries(liveRegStates).forEach(([path, st]) => {
      // A new run re-arms the warning; a deliberate Stop (failed without error) never warns.
      if (st.status === 'registering') { warnedWarpRef.current.delete(path); return; }
      if (st.status !== 'failed' || !st.error || warnedWarpRef.current.has(path)) return;
      warnedWarpRef.current.add(path);
      addNotification(t('subjectRecap.warpFailed', { name: path.split('/').pop() || path, error: st.error ?? '' }), 'warning', 5000);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [liveRegStates]);

  const renderSpaceTag = useCallback((path: string) => {
    const space = getLayerSpace(path);
    const reg = liveRegStates[path];
    const label = space ? (space === 'freesurfer' ? 'FS' : space === 'mni' ? 'MNI' : space.charAt(0).toUpperCase() + space.slice(1)) : null;
    const regBadge = reg && (reg.status === 'registering' ? (
      <span className="reg-status is-registering" style={{ flexShrink: 0 }} title={t('subjectRecap.liveReg.registering', { defaultValue: 'Registering…' })}>
        <Icon icon="solar:loader-bold" width={11} className="spin" />
        {reg.levels > 0 && <span>{`L${reg.level + 1}/${reg.levels}`}</span>}
      </span>
    ) : reg.status === 'registered' ? (
      <span className="reg-status is-registered" style={{ flexShrink: 0 }} title={t('subjectRecap.liveReg.registered', { defaultValue: 'Registered to reference' })}>
        <Icon icon="solar:check-circle-bold" width={12} />
      </span>
    ) : reg.status === 'failed' && !reg.error ? (
      <span className="reg-status is-stopped" style={{ flexShrink: 0 }} title={t('subjectRecap.liveReg.stopped', { defaultValue: 'Stopped' })}>
        <Icon icon="solar:stop-circle-linear" width={12} />
      </span>
    ) : reg.status === 'failed' ? (
      <span className="reg-status is-failed" style={{ flexShrink: 0 }} title={t('subjectRecap.liveReg.failed', { defaultValue: 'Registration failed: {{error}}', error: reg.error ?? '' })}>
        <Icon icon="solar:danger-triangle-bold" width={12} />
      </span>
    ) : null);
    if (!label && !regBadge) return null;
    return (
      <>
        {label && <span className={`space-tag space-${space}`} style={{ flexShrink: 0 }}>{label}</span>}
        {regBadge}
      </>
    );
  }, [getLayerSpace, liveRegStates, t]);

  // Build layers list for Files tab from loaded volumes and pinned hidden files.
  // Include volumeMeshSources so mesh-mode NIfTIs appear in the panel too.
  // Hidden layers stay where they were inserted instead of bumping to the top
  // (stable insertion-order via layerOrderRef). Order is assigned the first time
  // a path appears in either listedFiles or volumeSources/meshes.
  const allKnownPathsForOrder = useMemo(() => {
    const s = new Set<string>();
    listedFiles.forEach(f => s.add(f.path));
    volumeSources.forEach(v => s.add(v.path));
    volumeMeshSources.forEach(v => s.add(v.path));
    return Array.from(s);
  }, [listedFiles, volumeSources, volumeMeshSources]);

  const layers: { label: string; path: string }[] = useMemo(() => {
    allKnownPathsForOrder.forEach(p => {
      if (!layerOrderRef.current.has(p)) {
        layerOrderRef.current.set(p, nextLayerOrderRef.current++);
      }
    });
    const labelByPath = new Map<string, string>();
    listedFiles.forEach(f => labelByPath.set(f.path, f.label));
    volumeSources.forEach(v => {
      if (!labelByPath.has(v.path)) {
        labelByPath.set(v.path, getLayerDisplay(v.path, cleanLayerDisplayName(v.name)));
      }
    });
    volumeMeshSources.forEach(v => {
      if (!labelByPath.has(v.path)) {
        labelByPath.set(v.path, getLayerDisplay(v.path, cleanLayerDisplayName(v.name)));
      }
    });
    const sorted = Array.from(allKnownPathsForOrder).sort((a, b) => {
      return (layerOrderRef.current.get(a) ?? 0) - (layerOrderRef.current.get(b) ?? 0);
    });
    return sorted.map(p => ({
      path: p,
      label: labelByPath.get(p) ?? getLayerDisplay(p, cleanLayerDisplayName(p.split('/').pop() || p)),
    }));
  }, [allKnownPathsForOrder, listedFiles, volumeSources, volumeMeshSources, fileMetaMap, getLayerDisplay]);

  // Effective reference volume (star): the starred layer while it is on the rail, else the main anatomical volume.
  const referencePath = effectiveReference(starredReference, layers.map(l => l.path), firstAnatVolume);
  referencePathRef.current = referencePath;
  // A row that left the rail can no longer be a reference: drop its display matrix.
  const railPathsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    const now = new Set(layers.map(l => l.path));
    railPathsRef.current.forEach(p => { if (!now.has(p)) liveReg.clearDisplay(p); });
    railPathsRef.current = now;
  }, [layers, liveReg]);
  const setReference = useCallback((path: string) => {
    const prev = referencePathRef.current;
    if (prev && prev !== path) liveReg.unmarkReference(prev);
    setStarredReference(path);
    referencePathRef.current = path;
    liveReg.markReference(path);
  }, [liveReg]);

  // ── Viewer rail data (stacked, no tabs) ──
  const isAddingFile = warpingFile.size > 0; // block concurrent adds while a file warps/loads

  // Ghost only applies to what is still loaded or selected; also covers removal, swaps and tract deselect.
  const ghostLive = useMemo(() => [...volumeSources.map(v => v.path), ...volumeMeshSources.map(v => v.path), ...selectedTracts], [volumeSources, volumeMeshSources, selectedTracts]);
  useEffect(() => { setGhostPaths(prev => pruneGhost(prev, ghostLive)); }, [ghostLive]);
  useEffect(() => { setGhostPaths(new Set()); }, [subject]);
  const loadedLayerPaths = useMemo(() => new Set<string>([
    ...volumeSources.map(v => v.path),
    ...volumeMeshSources.map(v => v.path),
  ]), [volumeSources, volumeMeshSources]);

  const skinPickerAvailable = !!skinSourceVolume && !loadedLayerPaths.has(SKIN_LAYER_PATH) && !isAddingFile;
  const fileSearchOptions: ComboOption[] = buildFileSearchOptions(treeRef.current, layers, {
    available: skinPickerAvailable,
    path: SKIN_LAYER_PATH,
    label: t('subjectRecap.skin', { defaultValue: 'Skin' }),
    color: SKIN_CSS_COLOR,
  });

  // Import popover: refresh file lists, then load everything that was imported into the viewer.
  const loadImportedMesh = async (relPath: string) => {
    const nv = nvRef.current;
    if (!nv || !modRef.current?.NVMesh || volumeMeshMapRef.current[relPath]) return;
    const meshUrl = apiUrl(`/subjects/${subject}/imported-mesh?path=${encodeURIComponent(relPath)}`);
    const resp = await fetch(meshUrl);
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const ab = await resp.arrayBuffer();
    if (!nv.canvas) nv.attachToCanvas(canvasRef.current);
    if (!nv.canvas.gl) nv.canvas.gl = nv.canvas.getContext('webgl2') || nv.canvas.getContext('webgl');
    try { ensureViewerDepthPatches(nv); } catch { /* best-effort */ }
    const name = relPath.split('/').pop() || relPath;
    const meshObj = await modRef.current.NVMesh.loadFromUrl({ url: meshUrl, buffer: ab, name, path: relPath, rgba255: new Uint8Array([200, 200, 210, 255]), gl: nv.canvas.gl });
    await nv.addMesh(meshObj);
    const registered = nv.meshes?.find((m: any) => m.id === (meshObj as any).id) ?? meshObj;
    volumeMeshMapRef.current[relPath] = registered;
    ensureLayerOrder(relPath);
    setVolumeMeshSources(prev => prev.some(x => x.path === relPath) ? prev : [...prev, { name, path: relPath }]);
    setLayerOpacity(prev => ({ ...prev, [relPath]: prev[relPath] ?? 1 }));
    setListedFiles(prev => prev.some(f => f.path === relPath) ? prev : [...prev, { path: relPath, label: name }]);
    nv.updateGLVolume?.();
    nv.drawScene?.();
  };

  const handleImported = async (items: ImportedItem[]) => {
    try {
      const resp = await axios.get(`${API}/subjects/${subject}/nifti-tree`);
      treeRef.current = resp.data;
      setTree(resp.data);
    } catch (e) { console.debug('nifti-tree refresh failed (non-fatal):', e); }
    await refreshTractFiles();
    let failed = false;
    for (const it of items) {
      try {
        if (it.kind === 'tract') {
          setSelectedTracts(prev => new Set(prev).add(it.path));
        } else if (it.kind === 'mesh') {
          await loadImportedMesh(it.path);
        } else if (!volumeRef.current[it.path] && !volumeMeshMapRef.current[it.path]) {
          setListedFiles(prev => prev.some(f => f.path === it.path) ? prev : [...prev, { path: it.path, label: cleanLayerDisplayName(it.path.split('/').pop() || it.path) }]);
          await handleFileClick(it.path);
        }
      } catch (e) {
        console.error('Imported item failed to load:', it.path, e);
        failed = true;
      }
    }
    addNotification(t('subjectRecap.importDone', { count: items.length }), 'success');
    if (failed) addNotification(t('subjectRecap.importLoadFailed'), 'error', 5000);
  };

  const addFileToRail = (path: string) => {
    const option = flattenNiftiFiles(treeRef.current).find(f => f.path === path);
    const label = cleanLayerDisplayName(option?.name || path.split('/').pop() || path);
    setListedFiles(prev => prev.some(file => file.path === path) ? prev : [...prev, { path, label }]);
    if (!loadedLayerPaths.has(path) && !isAddingFile) {
      runLayerVisibility(path);
    }
    setActiveFile(path);
  };

  // SynthStrip: on done, refresh the tree and load the brain image, then its mask (binary layer, glass).
  const skullStrip = useSkullStrip({
    subject,
    // Only the brain is shown; the mask stays on disk (reachable from Files) and the source is hidden but kept on the rail.
    onDone: async ({ brain, source }) => {
      const resp = await axios.get(`${API}/subjects/${subject}/nifti-tree`);
      treeRef.current = resp.data;
      setTree(resp.data);
      const listed = (path: string) => setListedFiles(prev => prev.some(file => file.path === path) ? prev : [...prev, { path, label: cleanLayerDisplayName(path.split('/').pop() || path) }]);
      listed(brain);
      // The brain sits on the SOURCE's native grid (and under processed/, which is never live-registered itself):
      // load it raw and make it follow the source's display matrix, so it stays aligned even while registering.
      if (!volumeRef.current[brain]) {
        if (volumeRef.current[source] && liveReg.canFollow(source)) followParentRef.current[brain] = source;
        await handleFileClick(brain);
        delete followParentRef.current[brain];
      }
      // Hiding the source would cancel its running registration (and freeze the brain mid-way): keep it then.
      const sourceRegistering = liveReg.getStates()[source]?.status === 'registering';
      if (source !== brain && !sourceRegistering && (volumeRef.current[source] || volumeMeshMapRef.current[source])) {
        listed(source);
        await handleFileClick(source);
      }
      setActiveFile(brain);
    },
    notify: (msg, kind) => addNotification(msg, kind),
    doneMsg: t('subjectRecap.inspector.skullStripDone'),
    failedMsg: t('subjectRecap.inspector.skullStripFailed'),
    missingMsg: t('subjectRecap.inspector.skullStripMissing'),
  });

  // Brain mask for gated tissue presets (vessel / tumour / edema): found in the subject tree, loaded off-scene, handed to the renderer.
  const gateMask = useGateMask({
    nv: nvRef.current,
    subject,
    tree,
    layers: volumeSources.flatMap(s => {
      const v = volumeRef.current[s.path];
      return v && nvRef.current?.volumes?.includes(v) ? [{ path: s.path, volume: v }] : [];
    }),
    loadMask: async (path) => {
      const mod = modRef.current ?? (modRef.current = await import('@niivue/niivue') as any);
      const url = apiUrl(`/subjects/${subject}/nifti-file?path=${encodeURIComponent(path)}`);
      const resp = await fetch(url);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      return mod.NVImage.loadFromUrl({ url, name: path.split('/').pop() || path, buffer: await resp.arrayBuffer() });
    },
    version: tissueVer,
    cineKey: cineStatus?.state ?? '',
  });

  // Show/hide routing for rail layers; the skin is regenerated, not fetched (see layerVisibility.ts).
  const runLayerVisibility = (path: string) => {
    const action = visibilityAction(path, {
      meshLoaded: !!volumeMeshMapRef.current[path],
      volumeLoaded: !!volumeRef.current[path],
    });
    if (action === 'loadSkin') { void loadSkinLayer(); return; }
    void handleFileClick(path);
  };

  const toggleFileVisibility = (path: string) => {
    const layer = layers.find(l => l.path === path);
    if (layer) {
      setListedFiles(prev => prev.some(file => file.path === path) ? prev : [...prev, layer]);
    }
    if (!isAddingFile) runLayerVisibility(path);
  };

  // "Find in files": show the layer's file in the OS file manager (Finder / Explorer).
  const revealInFileManager = async (path: string) => {
    setActiveFile(path);
    try {
      await axios.post(`${API}/subjects/${subject}/reveal-file`, null, { params: { path } });
    } catch (e) {
      addNotification(t('subjectRecap.inspector.revealFailed', { name: path.split('/').pop() || path, error: getApiErrorMessage(e) }), 'error', 5000);
    }
  };

  // Deletes the layer's file on disk, then drops it from the rail and refreshes the tree.
  const deleteLayerFile = async (path: string) => {
    const name = path.split('/').pop() || path;
    try {
      await axios.delete(`${API}/subjects/${subject}/nifti-file`, { params: { path } });
    } catch (e) {
      addNotification(t('subjectRecap.inspector.deleteFileFailed', { name, error: getApiErrorMessage(e) }), 'error', 5000);
      return;
    }
    removeFileFromRail(path);
    addNotification(t('subjectRecap.inspector.deleteFileDone', { name }), 'success');
    try {
      const resp = await axios.get(`${API}/subjects/${subject}/nifti-tree`);
      treeRef.current = resp.data;
      setTree(resp.data);
    } catch (e) { console.debug('nifti-tree refresh failed (non-fatal):', e); }
  };

  const removeFileFromRail = (path: string) => {
    setListedFiles(prev => prev.filter(file => file.path !== path));
    if (loadedLayerPaths.has(path) && !isAddingFile) void handleFileClick(path);
    // Forget its insertion order so a future re-add appends at the end
    layerOrderRef.current.delete(path);
    clearAsegState(path);
    if (activeFile === path) setActiveFile('');
  };

  // Group available tracts (dropdown) by stem: IFOF_R, IFOF_right, IFOF_R_filtered → one group
  // Main determination is global (across all files), so a selected main still
  // marks remaining variants as variants in the dropdown.
  const allTractGroupsForSearch = useMemo(() => groupTractEntries(tractFiles), [tractFiles]);
  const tractSearchOptions: ComboOption[] = useMemo(
    () => buildTractSearchOptions(allTractGroupsForSearch, selectedTracts, getTractColor),
    [allTractGroupsForSearch, selectedTracts],
  );

  // All sidebar entries: real tract files + session ROI groups.
  // Include synthetic entries for newly-filtered / renamed tracts that are in
  // selectedTracts but not yet reflected in tractFiles (refresh is async).
  const allTractEntries = useMemo(() => {
    const base = [...tractFiles, ...roiGroups.filter(g => !tractFiles.some(t => t.path === g.path))];
    const existing = new Set(base.map(t => t.path));
    const missingSelected = Array.from(selectedTracts)
      .filter(p => !existing.has(p))
      .map(p => ({ name: p.split('/').pop() || p, path: p }));
    return [...base, ...missingSelected];
  }, [tractFiles, roiGroups, selectedTracts]);
  const selectedTractList = allTractEntries.filter(t => selectedTracts.has(t.path));

  const networkSearchOptions: ComboOption[] = buildNetworkSearchOptions(
    parcellationAtlases, selectedNetworks, networkLoading, getNetworkDisplayName, getNetworkBaseColor,
  );

  const handleNetworkSearchSelect = (value: string) => {
    const parsed = parseNetworkOption(value);
    if (!parsed) return;
    const atlas = parcellationAtlases.find(a => a.atlas_id === parsed.atlasId);
    if (!atlas) return;
    setSelectedAtlasId(parsed.atlasId);
    setNetworkType(parsed.netType);
    void loadNetworkOverlay(atlas, parsed.netType, parsed.net);
  };

  const getLayerControlTarget = (p: string) => {
    const volIdx = volumeSources.findIndex(v => v.path === p);
    const refVolIdx = volIdx >= 0 ? volIdx : (nvRef.current?.volumes?.findIndex((v: any) => v === volumeRef.current[p]) ?? -1);
    const meshIdx = volumeMeshSources.findIndex(v => v.path === p);
    return { volIdx, refVolIdx, meshIdx };
  };

  const renderInlineLayerOpacity = (p: string) => {
    if (!loadedLayerPaths.has(p)) {
      return <span className="recap-layer-hidden-label">{t('common.hidden', { defaultValue: 'Hidden' })}</span>;
    }
    const { refVolIdx, meshIdx } = getLayerControlTarget(p);
    const opacity = layerOpacity[p] ?? 1.0;
    return (
      <div className="recap-layer-inline-opacity" onClick={e => e.stopPropagation()}>
        <input
          type="range"
          min="0"
          max="1"
          step="0.01"
          value={opacity}
          onChange={e => handleLayerOpacityChange(meshIdx >= 0 ? -1 : refVolIdx, p, parseFloat(e.target.value))}
          className="wand-slider"
          aria-label={t('subjectRecap.layerOpacity')}
        />
        <span>{Math.round(opacity * 100)}%</span>
      </div>
    );
  };

  // Inline per-layer color trigger: a palette icon showing the current color;
  // opens the shared palette (solid colors) plus the curated colormap list.
  const renderLayerColormapPicker = (p: string) => {
    const isDec = isDecLayerPath(p);
    const { refVolIdx, meshIdx } = getLayerControlTarget(p);
    const currentCmap = volumeColormap[p] ?? inferDefaultVolumeColormap(p);
    const pick = (cmap: string) => {
      handleVolumeColormapChange(meshIdx >= 0 ? -1 : refVolIdx, p, cmap);
      setOpenColormapDropdown(null);
    };
    if (isDec) {
      return (
        <div className="colormap-dropdown-container" onClick={e => e.stopPropagation()}>
          <span
            className="recap-layer-cmap-btn"
            title={t('subjectRecap.dirColorTitle')}
            aria-label={t('subjectRecap.dirColorAria')}
            style={{ cursor: 'default', opacity: 1 }}
          >
            <span
              className="colormap-swatch"
              style={{
                background: DEC_GRADIENT,
                border: '1px solid var(--border-hairline)',
              }}
            />
            <span style={{ fontSize: '0.62rem', fontWeight: 600, letterSpacing: '0.06em', color: 'var(--text-dim)' }}>RGB</span>
          </span>
        </div>
      );
    }
    return (
      <div className="colormap-dropdown-container" onClick={e => e.stopPropagation()}>
        <button
          className="insp-act"
          title={t('subjectRecap.layerColorTitle', { name: formatColormapLabel(currentCmap) })}
          aria-label={t('subjectRecap.changeLayerColor')}
          onClick={(e) => {
            setColormapAnchor(e.currentTarget);
            setOpenColormapDropdown(openColormapDropdown === p ? null : p);
          }}
        >
          <span className="colormap-swatch" style={{ background: `rgba(${getColormapPreviewColor(currentCmap).join(',')})` }} />
          <span>{t('subjectRecap.inspector.color')}</span>
        </button>
        <Popover open={openColormapDropdown === p} anchorEl={colormapAnchor} onClose={() => setOpenColormapDropdown(null)} align="right" width={196}>
          <div className="lat-popover__body layer-color-pop">
            <span className="layer-color-pop__title">{t('subjectRecap.colorHeading')}</span>
            <div className="layer-color-grid">
              {PALETTE_CHOICES.map(choice => {
                const solidKey = `meridian_solid_${paletteSlug(choice.name)}`;
                const active = currentCmap === solidKey;
                return (
                  <button
                    key={choice.name}
                    className={`layer-color-swatch${active ? ' active' : ''}`}
                    title={choice.name}
                    aria-label={t('subjectRecap.colorChoice', { name: choice.name })}
                    onClick={() => pick(solidKey)}
                  >
                    <span style={{ background: rgbaToCss(choice.rgba) }} />
                  </button>
                );
              })}
            </div>
            <span className="layer-color-pop__title">{t('subjectRecap.colormapHeading')}</span>
            <div className="layer-cmap-list">
              {availableColormaps.filter(c => !c.startsWith('meridian_solid_')).map(cmap => (
                <button
                  key={cmap}
                  className={`colormap-dropdown-item ${cmap === currentCmap ? 'active' : ''}`}
                  onClick={() => pick(cmap)}
                >
                  <span className="colormap-swatch" style={{ background: `rgba(${getColormapPreviewColor(cmap).join(',')})` }} />
                  <span className="colormap-item-label">{formatColormapLabel(cmap)}</span>
                  {cmap === currentCmap && <Icon icon="solar:check-circle-bold-duotone" width={16} style={{ color: 'var(--primary-text)', marginLeft: 'auto' }} />}
                </button>
              ))}
            </div>
            {glassSurfaces.limited.has(p) && <span className="render-picker__hint">{t('viewer.glassLimit')}</span>}
          </div>
        </Popover>
      </div>
    );
  };

  // Per-layer extra controls (parcellation label filtering).
  // Only rendered when there is actually something to show (currently aseg label picker).
  // This avoids an empty .tree-file-volume-controls container that would otherwise
  // add margin/padding and make the selected row appear bulky.
  const renderLayerControls = (p: string) => {
    const { meshIdx } = getLayerControlTarget(p);
    if (meshIdx >= 0 || !isParcellationLayer(p)) return null;
    return (
      <div className='tree-file-volume-controls' style={{ paddingLeft: 0 }}>
        {(() => {
          const allLabels = asegLabels[p] ?? [];
          const selected = asegSelected[p];
          const visibleCount = selected ? allLabels.filter(id => selected.has(id)).length : allLabels.length;
          const q = labelFilter.trim().toLowerCase();
          const filtered = q
            ? allLabels.filter(id => formatFsLabelName(getLabelInfo(id).name).toLowerCase().includes(q) || getLabelInfo(id).name.toLowerCase().includes(q) || String(id).includes(q))
            : allLabels;
          return (
            <div className="recap-label-picker" onClick={e => e.stopPropagation()}>
              <button type="button" className="recap-label-picker-head" onClick={() => toggleLabelPicker(p)}>
                <span>{t('subjectRecap.labels', { defaultValue: 'Labels' })}</span>
                <span className="recap-label-picker-count">{visibleCount}/{allLabels.length}</span>
                <Icon icon={labelPickerOpen ? 'solar:alt-arrow-up-bold' : 'solar:alt-arrow-down-bold'} width={12} />
              </button>
              {labelPickerOpen && (
                <>
                  <input
                    className="recap-label-filter"
                    placeholder={t('subjectRecap.filterLabels', { defaultValue: 'Filter labels…' })}
                    value={labelFilter}
                    onChange={e => setLabelFilter(e.target.value)}
                  />
                  <div className="recap-label-picker-actions">
                    <button type="button" onClick={() => setAllAsegLabels(p, true)}>{t('common.all', { defaultValue: 'All' })}</button>
                    <button type="button" onClick={() => setAllAsegLabels(p, false)}>{t('common.none', { defaultValue: 'None' })}</button>
                  </div>
                  <div className="recap-label-list">
                    {filtered.map(id => {
                      const info = getLabelInfo(id);
                      const checked = selected ? selected.has(id) : true;
                      const prettyName = formatFsLabelName(info.name);
                      return (
                        <label key={id} className={`recap-label-item${checked ? '' : ' off'}`}>
                          <input type="checkbox" checked={checked} onChange={() => toggleAsegLabel(p, id)} />
                          <span className="recap-label-swatch" style={{ background: `rgb(${info.rgb.join(',')})` }} />
                          <span className="recap-label-name" title={`${id} · ${info.name}`}>{prettyName}</span>
                          <span className="recap-label-id">{id}</span>
                        </label>
                      );
                    })}
                    {allLabels.length === 0 && (
                      <div className="viz-tree-empty">{t('subjectRecap.noLabelsFound', { defaultValue: 'No labels found in volume' })}</div>
                    )}
                  </div>
                </>
              )}
            </div>
          );
        })()}
      </div>
    );
  };

  const roiPrimitiveOverlay = (() => {
    void roiOverlayTick;
    const nv = nvRef.current;
    const dims = getDrawDims();
    if (!canvasEl || !nv || !roiPrimitive || !(drawTool === 'box' || drawTool === 'sphere') || !dims) return null;
    if (getEffectiveHiddenLabelValues().has(roiPrimitive.label)) return null;
    const pix = getDrawPixDims();
    const width = canvasEl.clientWidth || canvasEl.width || 1;
    const height = canvasEl.clientHeight || canvasEl.height || 1;
    const panes = getAllPanes(nv);
    const extents = getVolumeExtents(nv) ?? { min: voxelToMM([0, 0, 0]), max: voxelToMM([dims[0] - 1, dims[1] - 1, dims[2] - 1]) };
    const handles: Array<{ x: number; y: number; handle: RoiPrimitiveHandle; key: string }> = [];
    const lines: JSX.Element[] = [];
    const circles: JSX.Element[] = [];
    const centerMM = voxelToMM(roiPrimitive.center);
    const axisForPane = (axCorSag: 0 | 1 | 2): { ui: 0 | 1 | 2; vi: 0 | 1 | 2; di: 0 | 1 | 2 } => {
      if (axCorSag === 1) return { ui: 0, vi: 2, di: 1 };
      if (axCorSag === 2) return { ui: 1, vi: 2, di: 0 };
      return { ui: 0, vi: 1, di: 2 };
    };
    const pointForVoxel = (pane: any, vox: [number, number, number]) => {
      const p = buildSliceProjection(pane, extents.min, extents.max).project(...voxelToMM(vox));
      return { x: pane.rect.left + p.sx, y: pane.rect.top + p.sy };
    };
    const addHandle = (x: number, y: number, handle: RoiPrimitiveHandle, key: string) => {
      handles.push({ x, y, handle, key });
    };
    const addPolyline = (pts: Array<{ x: number; y: number }>, key: string, close = false) => {
      if (pts.length < 2) return;
      const d = pts.map(p => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
      lines.push(<polyline key={key} points={d} fill="none" stroke="rgba(14, 165, 233, 0.95)" strokeWidth={2} strokeDasharray={close ? undefined : "4 3"} />);
    };
    for (const pane of panes) {
      if (pane.axCorSag === 4) {
        const scene = readSceneInfo(nv, pane.rect);
        if (!scene) continue;
        const proj = buildNiivue3DProjection(scene);
        const project3D = (vox: [number, number, number]) => {
          const mm = voxelToMM(vox);
          const p = proj.project(mm[0], mm[1], mm[2]);
          return { x: pane.rect.left + p.sx, y: pane.rect.top + p.sy };
        };
        if (roiPrimitive.kind === 'box') {
          const rv: [number, number, number] = [
            roiPrimitive.radiiMM[0] / pix[0],
            roiPrimitive.radiiMM[1] / pix[1],
            roiPrimitive.radiiMM[2] / pix[2],
          ];
          const corners: Array<[number, number, number]> = [];
          for (const sx of [-1, 1]) for (const sy of [-1, 1]) for (const sz of [-1, 1]) {
            corners.push([roiPrimitive.center[0] + sx * rv[0], roiPrimitive.center[1] + sy * rv[1], roiPrimitive.center[2] + sz * rv[2]]);
          }
          const p = corners.map(project3D);
          const edgePairs = [[0,1],[0,2],[0,4],[3,1],[3,2],[3,7],[5,1],[5,4],[5,7],[6,2],[6,4],[6,7]];
          edgePairs.forEach(([a, b], i) => addPolyline([p[a], p[b]], `box3d-${i}`));
          ([0, 1, 2] as const).forEach(axis => ([-1, 1] as const).forEach(sign => {
            const vox: [number, number, number] = [...roiPrimitive.center] as [number, number, number];
            vox[axis] += sign * rv[axis];
            const hp = project3D(vox);
            addHandle(hp.x, hp.y, { kind: 'box-face', axis, sign }, `boxh3d-${axis}-${sign}`);
          }));
        } else {
          ([0, 1, 2] as const).forEach((a, ci) => {
            const b = ((a + 1) % 3) as 0 | 1 | 2;
            const pts: Array<{ x: number; y: number }> = [];
            for (let i = 0; i <= 48; i++) {
              const theta = (i / 48) * Math.PI * 2;
              const vox: [number, number, number] = [...roiPrimitive.center] as [number, number, number];
              vox[a] += Math.cos(theta) * roiPrimitive.radiusMM / pix[a];
              vox[b] += Math.sin(theta) * roiPrimitive.radiusMM / pix[b];
              pts.push(project3D(vox));
            }
            addPolyline(pts, `sphere3d-${ci}`, true);
          });
          const vox: [number, number, number] = [roiPrimitive.center[0] + roiPrimitive.radiusMM / pix[0], roiPrimitive.center[1], roiPrimitive.center[2]];
          const hp = project3D(vox);
          addHandle(hp.x, hp.y, { kind: 'sphere-radius', axis: 0, sign: 1 }, 'sphereh3d');
        }
        const cp = project3D(roiPrimitive.center);
        addHandle(cp.x, cp.y, { kind: 'move' }, 'move3d');
        continue;
      }
      const { ui, vi, di } = axisForPane(pane.axCorSag);
      const frac = nv.scene?.crosshairPos;
      const slice = frac && frac.length >= 3 ? Math.round(frac[di] * dims[di] - 0.5) : Math.round(roiPrimitive.center[di]);
      const depthMM = Math.abs((slice - roiPrimitive.center[di]) * pix[di]);
      if (roiPrimitive.kind === 'box') {
        if (depthMM > roiPrimitive.radiiMM[di]) continue;
        const rv = [roiPrimitive.radiiMM[0] / pix[0], roiPrimitive.radiiMM[1] / pix[1], roiPrimitive.radiiMM[2] / pix[2]];
        const c = roiPrimitive.center;
        const v1: [number, number, number] = [...c] as [number, number, number];
        const v2: [number, number, number] = [...c] as [number, number, number];
        const v3: [number, number, number] = [...c] as [number, number, number];
        const v4: [number, number, number] = [...c] as [number, number, number];
        v1[ui] -= rv[ui]; v1[vi] -= rv[vi]; v1[di] = slice;
        v2[ui] += rv[ui]; v2[vi] -= rv[vi]; v2[di] = slice;
        v3[ui] += rv[ui]; v3[vi] += rv[vi]; v3[di] = slice;
        v4[ui] -= rv[ui]; v4[vi] += rv[vi]; v4[di] = slice;
        const pts = [pointForVoxel(pane, v1), pointForVoxel(pane, v2), pointForVoxel(pane, v3), pointForVoxel(pane, v4), pointForVoxel(pane, v1)];
        addPolyline(pts, `box2d-${pane.axCorSag}`, true);
        ([ui, vi] as Array<0 | 1 | 2>).forEach(axis => ([-1, 1] as const).forEach(sign => {
          const vox: [number, number, number] = [...c] as [number, number, number];
          vox[axis] += sign * rv[axis]; vox[di] = slice;
          const hp = pointForVoxel(pane, vox);
          addHandle(hp.x, hp.y, { kind: 'box-face', axis, sign }, `boxh2d-${pane.axCorSag}-${axis}-${sign}`);
        }));
      } else {
        if (depthMM > roiPrimitive.radiusMM) continue;
        const rSlice = Math.sqrt(Math.max(0, roiPrimitive.radiusMM * roiPrimitive.radiusMM - depthMM * depthMM));
        const c = roiPrimitive.center;
        const pts: Array<{ x: number; y: number }> = [];
        for (let i = 0; i <= 64; i++) {
          const theta = (i / 64) * Math.PI * 2;
          const vox: [number, number, number] = [...c] as [number, number, number];
          vox[ui] += Math.cos(theta) * rSlice / pix[ui];
          vox[vi] += Math.sin(theta) * rSlice / pix[vi];
          vox[di] = slice;
          pts.push(pointForVoxel(pane, vox));
        }
        addPolyline(pts, `sphere2d-${pane.axCorSag}`, true);
        const vox: [number, number, number] = [...c] as [number, number, number];
        vox[ui] += rSlice / pix[ui]; vox[di] = slice;
        const hp = pointForVoxel(pane, vox);
        addHandle(hp.x, hp.y, { kind: 'sphere-radius', axis: ui, sign: 1 }, `sphereh2d-${pane.axCorSag}`);
      }
      const cv: [number, number, number] = [...roiPrimitive.center] as [number, number, number];
      cv[di] = slice;
      const cp = pointForVoxel(pane, cv);
      addHandle(cp.x, cp.y, { kind: 'move' }, `move2d-${pane.axCorSag}`);
    }
    for (const h of handles) {
      const isMove = h.handle.kind === 'move';
      circles.push(
        <circle
          key={h.key}
          cx={h.x}
          cy={h.y}
          r={isMove ? 6 : 5}
          fill={isMove ? 'rgba(14, 165, 233, 0.9)' : 'rgba(255, 255, 255, 0.96)'}
          stroke="rgba(14, 116, 144, 0.95)"
          strokeWidth={2}
          style={{ cursor: isMove ? 'move' : 'grab' }}
          onPointerDown={e => handleRoiPrimitivePointerDown(e, h.handle)}
        />
      );
    }
    return (
      <svg
        className="roi-primitive-overlay"
        aria-hidden="true"
        width={width}
        height={height}
        viewBox={`0 0 ${width} ${height}`}
        onPointerMove={handleRoiPrimitivePointerMove}
        onPointerUp={handleRoiPrimitivePointerUp}
        onPointerCancel={handleRoiPrimitivePointerUp}
      >
        {lines}
        {circles}
      </svg>
    );
  })();

  // ── Left rail + index panel data. Rows are plain data; row components memoise on primitives. ──
  const structKey = (path: string, id: number) => `${path}::${id}`;
  const parseStructKey = (key: string) => {
    const i = key.lastIndexOf('::');
    return { path: key.slice(0, i), id: Number(key.slice(i + 2)) };
  };
  // Rail parcellations list their structures even while hidden (e.g. the auto-listed aparc+aseg).
  const railLayerPaths = new Set(layers.map(l => l.path));
  const structurePaths = Object.keys(asegLabels).filter(p => railLayerPaths.has(p) && isParcellationLayer(p));
  const structureCount = structurePaths.reduce((n, p) => n + (asegLabels[p]?.length ?? 0), 0);
  const planRowsRaw: IndexRow[] = [
    ...resectionPlans.map(plan => ({
      id: plan.name,
      label: plan.name,
      color: activePlanName === plan.name ? 'var(--primary-accent)' : 'var(--text-light)',
      meta: activePlanName === plan.name ? t('subjectRecap.activePlan') : undefined,
    })),
    ...(pendingNewPlan ? [{ id: PENDING_PLAN, label: pendingNewPlan.name || t('subjectRecap.planNamePlaceholder'), color: 'var(--primary-accent)' }] : []),
  ];
  const rawIndex = {
    layers: {
      loaded: layers.map(l => {
        const dec = isDecLayerPath(l.path);
        const c = `rgb(${getColormapPreviewColor(volumeColormap[l.path] ?? inferDefaultVolumeColormap(l.path)).slice(0, 3).join(',')})`;
        const space = getLayerSpace(l.path);
        const reg = liveRegStates[l.path];
        return {
          id: l.path, label: l.label, sub: pathDir(l.path) || undefined, color: dec ? DEC_GRADIENT : c, outline: dec ? 'var(--danger)' : c,
          meta: space ? (space === 'freesurfer' ? 'FS' : space === 'mni' ? 'MNI' : space.charAt(0).toUpperCase() + space.slice(1)) : undefined,
          mode: modeOf(!loadedLayerPaths.has(l.path), ghostPaths.has(l.path)),
          loading: reg?.status === 'registering', warn: reg?.status === 'failed' && !!reg.error,
          reference: l.path === referencePath,
        };
      }),
      available: fileSearchOptions.map(o => ({ id: o.value, label: o.label, sub: pathDir(o.value) || undefined, color: o.color })),
      selectedId: inspectCat === 'layers' ? activeFile || null : null,
    },
    tracts: {
      loaded: selectedTractList.map(tr => {
        const virtual = isVirtualTractPath(tr.path);
        const dir = isTractDirectional(tr.path);
        const col = rgbaToCss(getTractColor(tr.path));
        return {
          id: tr.path, label: tr.name.replace(/\.(tck|trk)$/i, ''), color: dir ? DEC_GRADIENT : col, outline: dir ? 'var(--danger)' : col,
          mode: virtual ? (hiddenTracts.has(tr.path) ? 'hidden' : 'solid') : modeOf(hiddenTracts.has(tr.path), ghostPaths.has(tr.path)), loading: filteringTracts.has(tr.path),
        };
      }),
      available: tractSearchOptions.map(o => ({ id: o.value, label: o.label, color: o.color })),
      selectedId: inspectCat === 'tracts' ? activeTractPath : null,
    },
    structures: {
      loaded: indexCat !== 'structures' ? [] : structurePaths
        .flatMap(path => groupLabelIds(asegLabels[path] ?? [], id => getLabelInfo(id).name).map(({ id, group }) => {
          const info = getLabelInfo(id);
          const sel = asegSelected[path];
          return {
            id: structKey(path, id), label: formatFsLabelName(info.name), color: `rgb(${info.rgb.join(',')})`, meta: String(id),
            group, dim: !!sel && !sel.has(id),
          } as IndexRow;
        }))
        .sort((a, b) => STRUCTURE_ORDER.indexOf(a.group as StructureGroup) - STRUCTURE_ORDER.indexOf(b.group as StructureGroup)),
      selectedId: labelFocus ? structKey(labelFocus.path, labelFocus.id) : null,
    },
    networks: {
      loaded: [
        ...selectedNetworksArray.map(key => {
          const netName = key.split('::')[2] ?? key;
          const col = rgbaToCss(getNetworkBaseColor(netName, key));
          const [atlasId, netType] = key.split('::');
          const atlas = parcellationAtlases.find(a => a.atlas_id === atlasId);
          const size = (netType === '17networks' ? atlas?.networks_17_indices : atlas?.networks_7_indices)?.[netName]?.length;
          return { id: key, label: getNetworkDisplayName(netName), color: col, meta: size ? String(size) : undefined, mode: modeOf(hiddenNetworks.has(key), false) };
        }),
        ...Array.from(networkLoading).filter(k => !selectedNetworks.has(k)).map(key => ({
          id: key, label: getNetworkDisplayName(key.split('::')[2] ?? key), loading: true,
        })),
      ],
      available: networkSearchOptions.map(o => ({ id: o.value, label: o.label, meta: o.meta, color: o.color })),
      selectedId: inspectCat === 'networks' ? selectedNetworkKey : null,
    },
    plans: { loaded: planRowsRaw, selectedId: inspectCat === 'plans' ? selectedPlanName : null },
  };
  const stableRows = {
    layers: useStableRows(rawIndex.layers.loaded),
    layersAvail: useStableRows(rawIndex.layers.available),
    tracts: useStableRows(rawIndex.tracts.loaded),
    tractsAvail: useStableRows(rawIndex.tracts.available),
    structures: useStableRows(rawIndex.structures.loaded),
    networks: useStableRows(rawIndex.networks.loaded),
    networksAvail: useStableRows(rawIndex.networks.available),
    plans: useStableRows(rawIndex.plans.loaded),
  };
  const indexData: Record<IndexCategory, IndexCategoryData> = useMemo(() => ({
    layers: { loaded: stableRows.layers, available: stableRows.layersAvail, selectedId: rawIndex.layers.selectedId },
    tracts: { loaded: stableRows.tracts, available: stableRows.tractsAvail, selectedId: rawIndex.tracts.selectedId },
    structures: { loaded: stableRows.structures, selectedId: rawIndex.structures.selectedId },
    networks: { loaded: stableRows.networks, available: stableRows.networksAvail, selectedId: rawIndex.networks.selectedId },
    plans: { loaded: stableRows.plans, selectedId: rawIndex.plans.selectedId },
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [...Object.values(stableRows), rawIndex.layers.selectedId, rawIndex.tracts.selectedId, rawIndex.structures.selectedId, rawIndex.networks.selectedId, rawIndex.plans.selectedId]);
  const indexCounts: Record<IndexCategory, number> = useMemo(() => ({
    layers: layers.length, tracts: selectedTractList.length, structures: structureCount,
    networks: selectedNetworksArray.length, plans: planRowsRaw.length,
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [layers.length, selectedTractList.length, structureCount, selectedNetworksArray.length, planRowsRaw.length]);
  const onIndexSelect = (c: IndexCategory, id: string) => {
    setInspectCat(c);
    if (c === 'layers') setActiveFile(id);
    else if (c === 'tracts') {
      setActiveTractPath(id);
      if (!isVirtualTractPath(id)) setTractFocus(id);
      setLabelFocus(null);
      const tractRois = labelsRef.current.filter(l => l.tractPath === id);
      if (tractRois.length > 0 && !tractRois.some(l => l.value === selectedLabelRef.current)) {
        const firstVisible = tractRois.find(l => !hiddenLabelsRef.current.has(l.value)) ?? tractRois[0];
        setSelectedLabel(firstVisible.value);
        if (nvRef.current?.setPenValue && drawTool !== 'erase' && !hiddenTractsRef.current.has(id)) {
          nvRef.current.setPenValue(firstVisible.value);
        }
      }
      if (roiMode) setExpandedTractROI(id);
    }
    else if (c === 'networks') setSelectedNetworkKey(id);
    else if (c === 'plans') setSelectedPlanName(id);
    else {
      setInspectedStruct(id);
      const { path, id: label } = parseStructKey(id);
      const same = labelFocus?.path === path && labelFocus.id === label;
      if (same) { setLabelFocus(null); return; }
      // Focus after the reveal: loading the layer resets focus on it (setupAsegLayer).
      void revealStructure(path, label).then(() => setLabelFocus({ path, id: label, name: getLabelInfo(label).name }));
    }
  };
  const onIndexAdd = (c: IndexCategory, id: string) => {
    if (c === 'layers') addLayerFromList(id, { isAddingFile, loadSkinLayer, addFileToRail }); else if (c === 'tracts') void toggleTractSelection(id);
    else if (c === 'networks') { setSelectedNetworkKey(id); handleNetworkSearchSelect(id); }
  };
  const onIndexCycle = (c: IndexCategory, id: string) => {
    if (c === 'layers') cycleFileMode(id);
    else if (c === 'tracts') cycleTractMode(id);
    else if (c === 'networks') toggleNetworkOverlayVisibility(id);
  };
  const onIndexHover = (c: IndexCategory, id: string | null) => {
    if (c !== 'structures') return;
    if (!id) { updateAsegHover(null); return; }
    const { path, id: label } = parseStructKey(id);
    updateAsegHover({ path, label });
  };
  // Stable handler identities for the memoised panel; they always call the latest closures.
  const indexCb = useRef({ onIndexSelect, onIndexAdd, onIndexCycle, onIndexHover });
  indexCb.current = { onIndexSelect, onIndexAdd, onIndexCycle, onIndexHover };
  const indexHandlers = useMemo(() => ({
    onSelect: (c: IndexCategory, id: string) => indexCb.current.onIndexSelect(c, id),
    onAdd: (c: IndexCategory, id: string) => indexCb.current.onIndexAdd(c, id),
    onCycle: (c: IndexCategory, id: string) => indexCb.current.onIndexCycle(c, id),
    onHover: (c: IndexCategory, id: string | null) => indexCb.current.onIndexHover(c, id),
  }), []);
  const addPlanRef = useRef(() => {});
  addPlanRef.current = () => {
    setPendingNewPlan({ name: `Plan_${resectionPlans.length + 1}` });
    setSelectedPlanName(PENDING_PLAN);
    setInspectCat('plans');
    setActivePlanName(null);
    resection.reset();
  };
  const hasPending = !!pendingNewPlan;
  const planFooter = useMemo(() => hasPending ? null : (
    <div className="index-footer">
      <button
        className="resection-plan-add-row"
        onClick={() => addPlanRef.current()}
        aria-label={t('subjectRecap.addResectionPlan', { defaultValue: 'Add a new resection plan' })}
      >
        <Icon icon="solar:add-circle-bold-duotone" width={13} />
        <span>{t('subjectRecap.addResectionPlan', { defaultValue: 'Add a new resection plan' })}</span>
      </button>
    </div>
  ), [hasPending, t]);
  const newTractRef = useRef(() => {});
  newTractRef.current = () => { createRoiGroup('Untitled'); };
  const refreshTractsRef = useRef(() => {});
  refreshTractsRef.current = () => { void refreshTractFiles(); };
  const tractFooter = useMemo(() => (
    <div className="index-footer">
      {tractFilesError && (
        <div className="tract-list-error" role="alert" aria-live="polite">
          <Icon icon="solar:danger-circle-bold-duotone" width={14} aria-hidden="true" />
          <span className="tract-error-msg" title={tractFilesError}>{tractFilesError}</span>
          <button className="tract-error-retry" onClick={() => refreshTractsRef.current()}>{t('common.retry', { defaultValue: 'Retry' })}</button>
        </div>
      )}
      <button className="resection-plan-add-row" onClick={() => newTractRef.current()}>
        <Icon icon="solar:add-circle-bold-duotone" width={13} />
        <span>{t('subjectRecap.createTract')}</span>
      </button>
    </div>
  ), [tractFilesError, t]);
  const indexFooter = useMemo(() => ({ plans: planFooter, tracts: tractFooter }), [planFooter, tractFooter]);
  const indexHeaderExtra = useMemo(() => ({
    tracts: isRefreshingTracts
      ? <Icon icon="solar:loader-bold-duotone" width={12} className="spin" aria-label={t('subjectRecap.refreshingTracts', { defaultValue: 'Refreshing' })} />
      : null,
  }), [isRefreshingTracts, t]);
  const noTractFiles = tractFiles.length === 0;
  const noAtlases = parcellationAtlases.length === 0;
  const indexEmpty = useMemo(() => ({
    layers: { loaded: t('subjectRecap.noLayers', { defaultValue: 'No layers loaded.' }), available: t('subjectRecap.noFiles', { defaultValue: 'No files' }) },
    tracts: {
      loaded: t('subjectRecap.noTractsAdded', { defaultValue: 'No tracts added.' }),
      available: noTractFiles ? t('subjectRecap.noTractsTitle', { defaultValue: 'No tracts available' }) : t('subjectRecap.allTractsAdded', { defaultValue: 'All tracts added' }),
    },
    networks: {
      loaded: noAtlases ? t('subjectRecap.noAtlases') : t('subjectRecap.noNetworksAdded', { defaultValue: 'No networks added.' }),
      available: noAtlases ? t('subjectRecap.noAtlases') : t('subjectRecap.allNetworksAdded', { defaultValue: 'All networks added' }),
    },
    plans: { loaded: t('subjectRecap.noResectionPlans', { defaultValue: 'No plans. Add one below.' }) },
  }), [t, noTractFiles, noAtlases]);
  const selectedNetKey = selectedNetworkKey && selectedNetworks.has(selectedNetworkKey) ? selectedNetworkKey : null;
  const selectedTract = selectedTractList.find(tr => tr.path === activeTractPath) ?? null;

  // Selected plan's actions, grouped for the inspector.
  const renderPlanActions = () => {
    const ti = (k: string) => t(`subjectRecap.inspector.${k}`);
    const plan = resectionPlans.find(pl => pl.name === selectedPlanName);
    if (selectedPlanName === PENDING_PLAN && pendingNewPlan) {
      return (
        <InspectorGroup title={ti('manage')}>
          <Wide>
              <input
                className="resection-plan-name-input"
                aria-label={ti('rename')}
                value={pendingNewPlan.name}
                autoFocus
                onChange={(e) => setPendingNewPlan({ name: sanitizeInputSpaces(e.target.value) })}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
                  if (e.key === 'Escape') setPendingNewPlan(null);
                }}
                onBlur={() => {
                  const clean = sanitizeEntityName(pendingNewPlan.name);
                  if (!clean) setPendingNewPlan(null);
                  else if (clean !== pendingNewPlan.name) setPendingNewPlan({ name: clean });
                }}
                placeholder={t('subjectRecap.planNamePlaceholder')}
              />
            </Wide>
            <Act
              icon="solar:diskette-bold"
              label={ti('save')}
              title={t('subjectRecap.saveResectionPlan')}
              busy={savingPlan === sanitizeEntityName(pendingNewPlan.name)}
              disabled={!sanitizeEntityName(pendingNewPlan.name) || savingPlan === sanitizeEntityName(pendingNewPlan.name)}
              onClick={() => {
                const clean = sanitizeEntityName(pendingNewPlan.name);
                if (clean) void handleSavePlan(clean);
              }}
            />
        </InspectorGroup>
      );
    }
    if (!plan) return null;
    const isActive = activePlanName === plan.name;
    const isEditing = editingPlanName?.old === plan.name;
    const isSaving = savingPlan === plan.name;
    if (planDiscardConfirm === plan.name) {
      return (
        <InspectorGroup title={ti('manage')}>
          <Wide><span className="resection-plan-confirm-text">{t('subjectRecap.resectionPlanDiscardConfirm', { defaultValue: 'Unsaved edits will be lost' })}</span></Wide>
          <Act icon="solar:upload-minimalistic-linear" label={t('subjectRecap.load')} onClick={() => handleLoadPlan(plan)} />
          <Act icon="solar:close-circle-linear" label={t('common.cancel')} onClick={() => setPlanDiscardConfirm(null)} />
        </InspectorGroup>
      );
    }
    if (deletePlanConfirm === plan.name) {
      return (
        <InspectorGroup title={ti('manage')}>
          <Wide><span className="resection-plan-confirm-text">{t('subjectRecap.resectionPlanDeleteConfirm', { defaultValue: 'Delete plan?' })}</span></Wide>
          <Act icon="solar:close-circle-linear" label={t('common.cancel')} onClick={() => setDeletePlanConfirm(null)} />
          <Act danger icon="solar:trash-bin-minimalistic-bold" label={t('common.delete')} onClick={() => handleDeletePlan(plan.name)} />
        </InspectorGroup>
      );
    }
    return (
      <>
        <InspectorGroup title={ti('analyse')}>
          {!isActive && (
            <Act
              icon="solar:upload-minimalistic-linear"
              label={t('subjectRecap.loadPlan')}
              onClick={() => {
                if (resection.maskedVoxels > 0 && activePlanName !== plan.name) setPlanDiscardConfirm(plan.name);
                else void handleLoadPlan(plan);
              }}
            />
          )}
        </InspectorGroup>
        <InspectorGroup title={ti('manage')}>
          {isEditing ? (
            <Wide>
              <input
                className="resection-plan-name-input"
                aria-label={ti('rename')}
                value={editingPlanName.current}
                autoFocus
                onChange={(e) => setEditingPlanName({ old: plan.name, current: sanitizeInputSpaces(e.target.value) })}
                onBlur={() => {
                  const next = sanitizeEntityName(editingPlanName?.current || '');
                  if (next) {
                    setResectionPlans((prev) => prev.map((p) => p.name === plan.name ? { ...p, name: next } : p));
                    setSelectedPlanName(next);
                  }
                  setEditingPlanName(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
                  if (e.key === 'Escape') setEditingPlanName(null);
                }}
              />
            </Wide>
          ) : (
            <Act icon="solar:pen-linear" label={ti('rename')} title={t('subjectRecap.clickToRename')} onClick={() => setEditingPlanName({ old: plan.name, current: plan.name })} />
          )}
          <Act
            icon="solar:diskette-bold"
            label={ti('save')}
            title={t('subjectRecap.saveResectionPlan', { defaultValue: 'Save plan' })}
            busy={isSaving}
            disabled={isSaving}
            onClick={() => {
              const rawName = editingPlanName?.old === plan.name ? editingPlanName?.current : plan.name;
              void handleSavePlan(sanitizeEntityName(rawName || plan.name) || plan.name);
            }}
          />
          <Act danger icon="solar:trash-bin-minimalistic-bold" label={ti('delete')} title={t('subjectRecap.deletePlan')} onClick={() => setDeletePlanConfirm(plan.name)} />
        </InspectorGroup>
      </>
    );
  };

  const scrollToLesionPanel = () => {
    const reduce = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    lesionPanelRef.current?.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'start' });
  };
  // Inspector header + body for the selected item of the open category (null = nothing to show).
  const inspected = (() => {
    const ti = (k: string) => t(`subjectRecap.inspector.${k}`);
    const base = (path: string) => path.split('/').pop() || path;
    if (inspectCat === 'layers') {
      const l = layers.find(x => x.path === activeFile);
      if (!l) return null;
      const c = getColormapPreviewColor(volumeColormap[l.path] ?? inferDefaultVolumeColormap(l.path)).slice(0, 3).join(',');
      const liveVol = volumeRef.current[l.path];
      return {
        title: l.label, dot: isDecLayerPath(l.path) ? DEC_GRADIENT : `rgb(${c})`,
        meta: <>{base(l.path)} {renderSpaceTag(l.path)}</>,
        body: (
          <LayerActions
            path={l.path}
            isVisible={loadedLayerPaths.has(l.path)}
            isAddingFile={isAddingFile}
            firstAnatVolume={firstAnatVolume}
            referencePath={referencePath}
            onSetReference={setReference}
            isRegistering={(p) => liveRegStates[p]?.status === 'registering'}
            registrationStatus={(p) => liveRegStates[p]?.status}
            isMesh={volumeMeshSources.some(v => v.path === l.path)}
            mode={modeOf(!loadedLayerPaths.has(l.path), ghostPaths.has(l.path))}
            onCycleMode={() => cycleFileMode(l.path)}
            removeFileFromRail={removeFileFromRail}
            onDeleteFile={(p) => { void deleteLayerFile(p); }}
            renderInlineLayerOpacity={renderInlineLayerOpacity}
            renderLayerColormapPicker={renderLayerColormapPicker}
            renderLayerControls={renderLayerControls}
            revealFileInTree={(p) => { void revealInFileManager(p); }}
            registration={{ canRun: liveReg.canRerun(l.path), onRun: () => { void liveReg.rerun(l.path, { transform: 'affine', metric: 'mi' }); } }}
            skullStrip={{ continuous: !!liveVol && classifyVolume(liveVol).kind === 'continuous', available: skullStrip.available, reason: skullStrip.reason, running: !!skullStrip.running[l.path], onRun: () => { void skullStrip.run(l.path); } }}
            tissue={nvRef.current && liveVol ? { nv: nvRef.current, volume: liveVol, subject, path: l.path, planningSafe, gateMissing: gateMask.gateMissing(l.path), gateBound: gateMask.gateBound(l.path), gateMask: gateMask.gateMaskFor(l.path), onSkullStrip: () => { void skullStrip.run(l.path); }, skullStripDisabledReason: skullStrip.available ? undefined : (skullStrip.reason ?? ''), onPresetChange: () => setTissueVer(n => n + 1) } : null}
          />
        ),
      };
    }
    if (inspectCat === 'tracts') {
      const tr = selectedTractList.find(x => x.path === activeTractPath);
      if (!tr) return null;
      const virtual = isVirtualTractPath(tr.path);
      return {
        title: tr.name.replace(/\.(tck|trk)$/i, ''),
        dot: isTractDirectional(tr.path) ? DEC_GRADIENT : rgbaToCss(getTractColor(tr.path)),
        meta: virtual ? ti('roiGroup') : tr.path,
        body: (
          <TractActions
            tract={tr}
            mode={virtual ? (hiddenTracts.has(tr.path) ? 'hidden' : 'solid') : modeOf(hiddenTracts.has(tr.path), ghostPaths.has(tr.path))}
            onCycleMode={() => cycleTractMode(tr.path)}
            onLesionDistance={lesionVolume ? scrollToLesionPanel : undefined}
            addLabel={addLabel}
            commitTractRename={commitTractRename}
            deleteConfirmTract={deleteConfirmTract}
            deleteLabel={deleteLabel}
            expandedTractROI={expandedTractROI}
            filteringTracts={filteringTracts}
            getTractColor={getTractColor}
            handleDeleteTract={handleDeleteTract}
            handleFilterTract={handleFilterTract}
            hiddenLabels={hiddenLabels}
            isTractDirectional={isTractDirectional}
            labels={labels}
            launchBundleTracking={launchBundleTracking}
            loadTractROIs={loadTractROIs}
            menuAnchor={menuAnchor}
            removeRoiGroup={removeRoiGroup}
            renameCancelledRef={renameCancelledRef}
            renameROIFile={renameROIFile}
            renamingTract={renamingTract}
            selectRoiLabel={selectRoiLabel}
            selectedLabel={selectedLabel}
            setColorPickerAnchor={setColorPickerAnchor}
            setColorPickerTarget={setColorPickerTarget}
            setDeleteConfirmTract={setDeleteConfirmTract}
            setExpandedTractROI={setExpandedTractROI}
            setHoveredTractPath={setHoveredTractPath}
            setLabels={setLabels}
            setMenuAnchor={setMenuAnchor}
            setRenamingTract={setRenamingTract}
            setShowTractometryModal={setShowTractometryModal}
            toggleLabelVisibility={toggleLabelVisibility}
          />
        ),
      };
    }
    if (inspectCat === 'networks') {
      if (!selectedNetKey) return null;
      const name = selectedNetKey.split('::')[2] ?? '';
      const color = getNetworkBaseColor(name, selectedNetKey);
      return {
        title: getNetworkDisplayName(name), dot: rgbaToCss(color), meta: selectedNetKey.split('::').slice(0, 2).join(' · '),
        body: (
          <NetworkActions
            netKey={selectedNetKey}
            color={color}
            isVisible={!hiddenNetworks.has(selectedNetKey)}
            streamlinesOn={!!networkStreamlinesVisible[selectedNetKey]}
            mode={modeOf(hiddenNetworks.has(selectedNetKey), false)}
            onCycleMode={() => toggleNetworkOverlayVisibility(selectedNetKey)}
            onColor={(anchor) => { setColorPickerAnchor(anchor); setColorPickerTarget({ kind: 'network', id: selectedNetKey }); }}
            toggleStreamlines={() => { void toggleNetworkStreamlines(selectedNetKey); }}
            remove={() => unloadNetworkOverlay(selectedNetKey)}
          />
        ),
      };
    }
    if (inspectCat === 'structures') {
      if (!inspectedStruct) return null;
      const { path, id } = parseStructKey(inspectedStruct);
      if (!structurePaths.includes(path)) return null; // its parcellation was unloaded
      const info = getLabelInfo(id);
      const sel = asegSelected[path];
      return {
        title: formatFsLabelName(info.name), dot: `rgb(${info.rgb.join(',')})`,
        meta: `${ti('labelId')} ${id} · ${path.split('/').pop() ?? path}`,
        body: (
          <StructureActions
            focused={labelFocus?.path === path && labelFocus.id === id}
            shown={!sel || sel.has(id)}
            onFocus={() => setLabelFocus({ path, id, name: info.name })}
            onClearFocus={() => setLabelFocus(null)}
            onToggleShown={() => toggleAsegLabel(path, id)}
          />
        ),
      };
    }
    if (inspectCat === 'plans') {
      const name = selectedPlanName === PENDING_PLAN ? pendingNewPlan?.name : selectedPlanName;
      const body = renderPlanActions();
      const applied = resectionPlans.find(pl => pl.name === name)?.appliedPaths ?? [];
      const meta = applied.length ? `${applied[0].split('/').pop()}${applied.length > 1 ? ` +${applied.length - 1}` : ''}` : ti('plan');
      return body ? { title: name || ti('newPlan'), dot: undefined, meta, body } : null;
    }
    return null;
  })();
  const closeInspector = () => {
    if (inspectCat === 'tracts' || inspectCat === 'structures') clearFocus();
    setInspectCat(null);
  };

  return (
    <div className="subject-recap">
      <div className="recap-content">
        {/* Header */}
        <div className="recap-header__row">
          <h1 className="subject-title-large">{subject}</h1>
          <div className="recap-header-actions">
            {dsiStudioInstalled && (
              <Button variant="secondary" size="sm" onClick={openDSIStudio} disabled={openingDSIStudio} loading={openingDSIStudio}>
                <Icon icon="solar:monitor-bold" width={16} />
                <span>DSI Studio</span>
              </Button>
            )}
            <Button variant="secondary" size="sm" onClick={launchDefaultPipeline} disabled={launchingDefaultPipeline} loading={launchingDefaultPipeline}>
              <Icon icon="solar:play-circle-bold" width={16} />
              <span>{t('subjectRecap.defaultPipeline')}</span>
            </Button>
            <Button variant="secondary" size="sm" onClick={(e: React.MouseEvent<HTMLButtonElement>) => { setImportAnchor(e.currentTarget); setShowImport(v => !v); }}>
              <Icon icon="solar:import-bold-duotone" width={16} />
              <span>{t('subjectRecap.importBtn')}</span>
            </Button>
            <ImportPopover open={showImport} anchorEl={importAnchor} onClose={() => setShowImport(false)} subject={subject} onImported={handleImported} />
            {(() => {
              const visibleTractCount = Array.from(selectedTracts).filter(p => !hiddenTracts.has(p) && !isVirtualTractPath(p)).length;
              const layerCount = new Set([...volumeSources.map(v => v.path), ...volumeMeshSources.map(v => v.path)]).size;
              const networkCount = Array.from(selectedNetworks).filter(k => !hiddenNetworks.has(k)).length;
              const surfaceCount = layerCount + networkCount;
                            return (
                <>
                  <ExportPopover
                    open={showExportDropdown}
                    anchorEl={exportAnchor}
                    onClose={() => setShowExportDropdown(false)}
                    tractCount={visibleTractCount}
                    surfaceCount={surfaceCount}
                    formats={selectedFormats}
                    onFormatsChange={setSelectedFormats}
                    volumeMode={selectedVolumeMode}
                    onVolumeModeChange={setSelectedVolumeMode}
                    meshFormat={selectedMeshFormat}
                    onMeshFormatChange={setSelectedMeshFormat}
                    onExport={handleExportScene}
                  />
                  <Button
                    variant="secondary"
                    size="sm"
                    loading={isExporting}
                    onClick={(e: React.MouseEvent<HTMLButtonElement>) => { setExportAnchor(e.currentTarget); setShowExportDropdown(!showExportDropdown); }}
                  >
                    <Icon icon="solar:export-bold-duotone" width={16} />
                    <span>{isExporting ? '' : t('subjectRecap.export')}</span>
                  </Button>
                </>
              );
            })()}
            {onOpenStats && (
              <Button variant="secondary" size="sm" onClick={onOpenStats}>
                <Icon icon="solar:chart-2-bold" width={16} />
                <span>{t('subjectRecap.connectomicsStats')}</span>
              </Button>
            )}
            <Button variant="primary" size="sm" onClick={onProceed}>
              <Icon icon="solar:branching-paths-up-bold" width={16} />
              <span>{t('subjectRecap.runPipeline')}</span>
            </Button>
          </div>
        </div>

        {/* Resizable split layout */}
        <div className="recap-stage" ref={stageRef}>

          {/* ── Left panel: Niivue with glass toolbar ── */}
          <div className="niivue-tile recap-niivue-main">
            <AnimatePresence>
              {(loading || (firstAnatVolume && !mainVolumeShown)) && (
                <motion.div key="preload" className="viewer-preload" exit={{ opacity: 0 }} transition={{ duration: 0.18 }}>
                  <LoadingState variant="ripple" message={t('subjectRecap.loadingSubjectData')} />
                </motion.div>
              )}
            </AnimatePresence>
            {loading ? null : firstAnatVolume ? (
              <div className="niivue-container">
                <canvas ref={setCanvasNode} role="img" aria-label={t('common.viewerCanvas')} />
                <SlicePlanesOverlay nv={viewerNv} enabled={slicePlanes} crosshair={slicePlanes} />
                <TractEditorOverlay api={tractEditor} niivueCanvas={canvasEl} hideBar onExport={openSaveTractDialog} />
                {roiPrimitiveOverlay}
                <ConnectedRegistrationPanel
                  controller={liveReg}
                  activeFile={activeFile}
                  referenceLabel={referencePath ?? firstAnatVolume}
                  canRerun={(p) => liveReg.canRerun(p)}
                  onStop={(p) => liveReg.stop(p)}
                  onRerun={(p, opts) => { void liveReg.rerun(p, opts); }}
                />

                {/* Hover tooltip: parcellation label name only (3D tract
                    tooltip removed — hover picking was slow and distracting) */}
                <CanvasTooltip ref={tooltipRef} />

                {anyFocus && (
                  <FocusChip
                    name={labelFocus ? labelFocus.name : (tractFocus!.split('/').pop() ?? tractFocus!).replace(/\.(tck|trk)$/i, '')}
                    onClear={clearFocus}
                  />
                )}

                {/* On-canvas GPU progressive convergence HUD */}
                {cineProgressive && !planningSafe && !renderApplyFailed && renderShaded && (cineStatus?.maxSamples ?? 0) > 1 && (
                  <div
                    className={`cine-gpu-hud${cineStatus?.converged || (cineStatus?.sample ?? 1) >= (cineStatus?.maxSamples ?? 12) ? ' is-converged' : ' is-refining'}`}
                    role="status"
                    aria-live="polite"
                  >
                    <div className="cine-gpu-hud__row">
                      <span className="cine-gpu-hud__dot" aria-hidden="true" />
                      <span className="cine-gpu-hud__spp">
                        GPU · {cineStatus?.sample ?? 1}/{cineStatus?.maxSamples ?? 12} SPP
                      </span>
                      <span className="cine-gpu-hud__state">
                        {(cineStatus?.converged || (cineStatus?.sample ?? 1) >= (cineStatus?.maxSamples ?? 12))
                          ? t('viewer.renderPicker.gpuConverged')
                          : t('viewer.renderPicker.gpuRefining')}
                      </span>
                      <button
                        type="button"
                        className="cine-gpu-hud__close"
                        onClick={() => setCineProgressivePref(false)}
                        aria-label={t('viewer.renderPicker.gpuPathTracing')}
                        title={t('viewer.renderPicker.gpuPathTracing')}
                      >
                        ×
                      </button>
                    </div>
                    <div className="render-picker__gpu-track">
                      <div
                        className="render-picker__gpu-fill"
                        style={{
                          transform: `scaleX(${Math.min(100, Math.round(((cineStatus?.sample ?? 1) / (cineStatus?.maxSamples ?? 12)) * 100)) / 100})`,
                        }}
                      />
                    </div>
                  </div>
                )}

                {/* Glass toolbar centered at top — one icon per mode; each
                    mode's tools open in an anchored toolbox below its icon. */}
                <div className="recap-glass-toolbar">
                  <ViewDock nv={viewerNv} getHomeView={getHomeView} />
                  <div className="glass-toolbar-divider" />
                  <CrosshairToggle nv={viewerNv} on={slicePlanes} onChange={setSlicePlanes} />
                  <ClipPlaneToggle nv={viewerNv} prefs={clipPrefs} onChange={setClipPrefs} />
                  {/* Region of Interest (ROI mode) */}
                  <div className="glass-tool-anchor">
                    <button
                      ref={el => { toolAnchorRefs.current.roi = el; }}
                      className={`glass-tool-btn ${roiMode ? 'active' : ''}`}
                      onClick={toggleRoiMode}
                      data-tooltip={roiMode ? undefined : t('subjectRecap.tipRoi')}
                      aria-label={t('subjectRecap.tipRoi')}
                      aria-pressed={roiMode}
                    >
                      <Icon icon="solar:square-top-down-bold-duotone" width={16} />
                    </button>
                    <ToolboxPopover open={roiMode} anchorEl={toolAnchorRefs.current.roi} onClose={() => setRoiMode(false)}>
                      <div className="glass-toolbox-row">
                        {(['none', 'brush', 'fill', 'erase', 'wand', 'box', 'sphere'] as const).map(tool => (
                          <button key={tool} onClick={() => {
                            setDrawTool(tool);
                            if (tool === 'box' || tool === 'sphere') createRoiPrimitive(tool);
                          }} className={`glass-tool-btn ${drawTool === tool ? 'active' : ''}`} data-tooltip={tool === 'box' ? t('subjectRecap.tipBoxRoi') : tool === 'sphere' ? t('subjectRecap.tipSphereRoi') : t(`visualization.tool.${tool}`)} aria-label={tool === 'box' ? t('subjectRecap.tipBoxRoi') : tool === 'sphere' ? t('subjectRecap.tipSphereRoi') : t(`visualization.tool.${tool}`)}>
                            {tool === 'none' && <Icon icon="solar:mouse-circle-bold-duotone" width={16} />}
                            {tool === 'brush' && <Icon icon="solar:pen-new-square-bold-duotone" width={16} />}
                            {tool === 'fill' && <Icon icon="solar:paint-roller-bold-duotone" width={16} />}
                            {tool === 'erase' && <Icon icon="solar:eraser-bold-duotone" width={16} />}
                            {tool === 'wand' && <Icon icon="solar:magic-stick-3-bold-duotone" width={16} />}
                            {tool === 'box' && <Icon icon="solar:box-bold-duotone" width={16} />}
                            {tool === 'sphere' && <Icon icon="solar:record-circle-bold-duotone" width={16} />}
                          </button>
                        ))}
                        <div className="glass-toolbar-divider" />
                        <button className="glass-tool-btn" onClick={() => {
                          const nv = nvRef.current;
                          if (nv?.drawBitmap) { roiHistoryPrime(); nv.drawBitmap.fill(0); fullDrawBitmapRef.current = new Uint8Array(nv.drawBitmap); roiHistoryPush(); nv.refreshDrawing?.(); }
                          const emptyHidden = new Set<number>();
                          hiddenLabelsRef.current = emptyHidden;
                          setHiddenLabels(emptyHidden);
                        }} data-tooltip={t('visualization.clear')} aria-label={t('visualization.clear')}>
                          <Icon icon="solar:trash-bin-trash-bold-duotone" width={16} />
                        </button>
                      </div>
                      {drawTool === 'wand' && (
                        <>
                          <div className="glass-toolbox-row glass-wand-group">
                            <span className="glass-label">{t('subjectRecap.wandIntensity')}</span>
                            <input type="range" min="0" max="1" step="0.01" value={wandIntensity} onChange={e => setWandIntensity(parseFloat(e.target.value))} className="glass-slider glass-slider--sm" />
                            <span className="glass-value">{formatNumber(wandIntensity, { style: 'percent', maximumFractionDigits: 0 })}</span>
                            <span className="glass-label">{t('subjectRecap.wandDistance')}</span>
                            <input type="range" min="10" max="200" step="5" value={wandDistance} onChange={e => setWandDistance(parseFloat(e.target.value))} className="glass-slider glass-slider--sm" />
                            <span className="glass-value">{formatNumber(wandDistance, { maximumFractionDigits: 0 })} mm</span>
                          </div>
                          <div className="glass-toolbox-hint">
                            Wand on: {activeFile ? getLayerDisplay(activeFile, cleanLayerDisplayName(activeFile.split('/').pop() || activeFile)) : (firstAnatVolume ? getLayerDisplay(firstAnatVolume, cleanLayerDisplayName(firstAnatVolume.split('/').pop() || 'Main')) : 'Main')}
                            {activeFile && !volumeRef.current[activeFile] ? ' — no intensity, using Main' : ''}
                          </div>
                        </>
                      )}
                      {(drawTool === 'box' || drawTool === 'sphere') && (
                        <div className="glass-toolbox-hint">{t('subjectRecap.toolboxHint')}</div>
                      )}
                    </ToolboxPopover>
                  </div>

                  <div className="glass-toolbar-divider" />

                  {/* Wand erase mode — one click deletes hover-previewed tissue */}
                  <div className="glass-tool-anchor">
                    <button
                      ref={el => { toolAnchorRefs.current.wandErase = el; }}
                      className={`glass-tool-btn ${wandEraseArmed ? 'active' : ''}`}
                      onClick={toggleWandEraseMode}
                      disabled={!resection.ready}
                      data-tooltip={wandEraseArmed ? undefined : resection.ready ? t('subjectRecap.tipWandErase') : t('subjectRecap.tipWaitingVolume')}
                      aria-label={t('subjectRecap.tipWandErase')}
                      aria-pressed={wandEraseArmed}
                    >
                      <Icon icon="solar:magic-stick-3-bold-duotone" width={16} />
                    </button>
                    <ToolboxPopover open={wandEraseArmed} anchorEl={toolAnchorRefs.current.wandErase} onClose={() => exitWandEraseMode()}>
                      <div className="glass-toolbox-row glass-wand-group">
                        <span className="glass-label">{t('subjectRecap.wandIntensity')}</span>
                        <input type="range" min="0" max="1" step="0.01" value={wandIntensity} onChange={e => setWandIntensity(parseFloat(e.target.value))} className="glass-slider glass-slider--sm" />
                        <span className="glass-value">{formatNumber(wandIntensity, { style: 'percent', maximumFractionDigits: 0 })}</span>
                        <span className="glass-label">{t('subjectRecap.wandDistance')}</span>
                        <input type="range" min="10" max="200" step="5" value={wandDistance} onChange={e => setWandDistance(parseFloat(e.target.value))} className="glass-slider glass-slider--sm" />
                        <span className="glass-value">{formatNumber(wandDistance, { maximumFractionDigits: 0 })} mm</span>
                      </div>
                      <div className="glass-toolbox-row glass-wand-group">
                        <span className="glass-label">{t('subjectRecap.eraseFrom')}</span>
                        {(['selected', 'all'] as const).map((scope) => (
                          <button
                            key={scope}
                            className={`glass-tool-btn ${eraseScope === scope ? 'active' : ''}`}
                            onClick={() => setEraseScope(scope)}
                            data-tooltip={scope === 'selected'
                              ? t('subjectRecap.tipEraseSelected')
                              : t('subjectRecap.tipEraseAll')}
                            aria-pressed={eraseScope === scope}
                            style={scope === 'selected' ? undefined : { fontSize: 10, width: 'auto', padding: '0 6px' }}
                          >
                            {scope === 'selected'
                              ? <Icon icon="solar:layers-minimalistic-bold-duotone" width={14} />
                              : <span style={{ fontSize: 10, fontWeight: 600 }}>{t('common.all').toUpperCase()}</span>}
                          </button>
                        ))}
                      </div>
                      <div className="glass-toolbox--resection">
                        <WandErasePanel api={resection} onClose={() => exitWandEraseMode()} />
                      </div>
                      <div className="glass-toolbox-hint">
                        {eraseScope === 'all'
                          ? 'Hover 3D to preview in 2D · click to erase — same voxels, all visible layers'
                          : 'Hover 3D to preview in 2D · click to erase — selected layer only · each click undoes separately'}
                      </div>
                    </ToolboxPopover>
                  </div>

                  <div className="glass-toolbar-divider" />

                  {/* Tract edit mode */}
                  <div className="glass-tool-anchor">
                    <button
                      ref={el => { toolAnchorRefs.current.tract = el; }}
                      className={`glass-tool-btn ${tractEditor.editMode ? 'active' : ''}`}
                      onClick={toggleTractEditSafe}
                      data-tooltip={!tractEditor.editMode ? t('subjectRecap.tipTractEdit') : undefined}
                      aria-label={t('subjectRecap.tipTractEdit')}
                      aria-pressed={tractEditor.editMode}
                    >
                      <Icon icon="solar:scissors-square-bold-duotone" width={16} />
                    </button>
                    <ToolboxPopover open={tractEditor.editMode} anchorEl={toolAnchorRefs.current.tract} onClose={() => { if (tractEditor.editMode) tractEditor.toggleEditMode(); }}>
                      <div className="tract-editor-bar glass-toolbox-inner">
                        <TractEditorTools api={tractEditor} onExport={openSaveTractDialog} />
                      </div>
                    </ToolboxPopover>
                  </div>

                  <div className="glass-toolbar-divider" />

                  {/* Resection mode */}
                  <div className="glass-tool-anchor">
                    <button
                      ref={el => { toolAnchorRefs.current.resection = el; }}
                      className={`glass-tool-btn ${resection.enabled ? 'active' : ''}`}
                      onClick={toggleResectionSafe}
                      disabled={!resection.ready}
                      data-tooltip={resection.enabled ? undefined : resection.ready ? t('subjectRecap.tipResection') : t('subjectRecap.tipWaitingVolume')}
                      aria-label={t('subjectRecap.tipResection')}
                      aria-pressed={resection.enabled}
                    >
                      <Icon icon="solar:scissors-bold-duotone" width={16} />
                    </button>
                    <ToolboxPopover open={resection.enabled} anchorEl={toolAnchorRefs.current.resection} onClose={() => resection.setEnabled(false)}>
                      <div className="glass-toolbox--resection">
                        <ResectionPanel api={resection} />
                      </div>
                    </ToolboxPopover>
                  </div>

                  <div className="glass-toolbar-divider" />

                  {/* Peeling depth */}
                  <div className="glass-tool-anchor">
                    <button
                      ref={el => { toolAnchorRefs.current.peel = el; }}
                      className={`glass-tool-btn ${activeToolbox === 'peel' ? 'active' : ''}`}
                      onClick={() => toggleToolbox('peel')}
                      disabled={volumeSources.length === 0}
                      data-tooltip={activeToolbox === 'peel' ? undefined : t('subjectRecap.tipPeel')}
                      aria-label={t('subjectRecap.tipPeel')}
                    >
                      <Icon icon="solar:target-bold-duotone" width={16} />
                    </button>
                    <ToolboxPopover open={activeToolbox === 'peel'} anchorEl={toolAnchorRefs.current.peel} onClose={() => setActiveToolbox(a => (a === 'peel' ? null : a))}>
                      {volumeSources.length > 0 && (
                        <div className="glass-toolbox-row glass-wand-group">
                          <Icon icon="solar:layers-minimalistic-bold-duotone" width={15} className="glass-icon-dim" />
                          <span className="glass-label">{t('subjectRecap.peelDepth')}</span>
                          <input
                            type="range"
                            min="0"
                            max="1"
                            step="0.005"
                            value={peelDepth}
                            onChange={e => {
                              const v = parseFloat(e.target.value);
                              setPeelDepth(v);
                              const now = performance.now();
                              if (now - peelThrottleRef.current >= 50) {
                                peelThrottleRef.current = now;
                                applyPeelDepth(v);
                              }
                            }}
                            className="glass-slider glass-slider--md"
                          />
                          <span className="glass-value">{formatNumber(peelDepth, { style: 'percent', maximumFractionDigits: 0 })}</span>
                          <button
                            className="glass-tool-btn"
                            onClick={() => { setPeelDepth(0); applyPeelDepth(0); }}
                            data-tooltip={t('subjectRecap.tipResetPeel')}
                            aria-label={t('subjectRecap.tipResetPeel')}
                          >
                            <Icon icon="solar:restart-bold-duotone" width={14} />
                          </button>
                        </div>
                      )}
                    </ToolboxPopover>
                  </div>

                  {/* 3D render look: cinematic + Planning-safe */}
                  <div className="glass-tool-anchor">
                    <button
                      ref={el => { toolAnchorRefs.current.render = el; }}
                      className={`glass-tool-btn ${activeToolbox === 'render' ? 'active' : ''}`}
                      onClick={() => toggleToolbox('render')}
                      disabled={volumeSources.length === 0}
                      data-tooltip={activeToolbox === 'render' ? undefined : t(renderShaded ? 'viewer.renderPicker.buttonShaded' : 'viewer.renderPicker.button')}
                      aria-label={t(renderShaded ? 'viewer.renderPicker.buttonShaded' : 'viewer.renderPicker.button')}
                      aria-haspopup="dialog"
                      aria-expanded={activeToolbox === 'render'}
                    >
                      <Icon icon="solar:lightbulb-bolt-bold-duotone" width={16} />
                      {renderShaded && volumeSources.length > 0 && <span className="glass-tool-btn__dot" aria-hidden="true" />}
                    </button>
                    <ToolboxPopover open={activeToolbox === 'render'} anchorEl={toolAnchorRefs.current.render} onClose={() => setActiveToolbox(a => (a === 'render' ? null : a))}>
                      <RenderPresetPicker
                        planningSafe={planningSafe}
                        onPlanningSafeChange={setPlanningSafe}
                        hiDpi={hiDpi}
                        onHiDpiChange={setHiDpi}
                        applyFailed={renderApplyFailed}
                        fallbackReason={cineStatus?.state === 'fallback' ? cineStatus.reason : null}
                        aoFailed={!!cineStatus?.aoFailed}
                        cineStatus={cineStatus}
                        progressive={cineProgressive}
                        onProgressiveChange={setCineProgressivePref}
                        cine={appliedCine ? cineValues() : undefined}
                        onCineChange={onCineChange}
                        onCineReset={onCineReset}
                        layerCount={nvRef.current?.volumes?.filter((v: any) => v.opacity > 0).length ?? 0}
                        backdrop={backdrop}
                        onBackdropChange={setBackdrop}
                        lightAngles={lightAngles}
                        onLightAnglesChange={onLightAnglesChange}
                        onLightingPreset={onLightingPreset}
                        nv={nvRef.current}
                        volume={tissueTarget.volume}
                        subject={subject}
                        path={tissueTarget.path}
                        tissueLayers={tissueTarget.layers}
                        onTissueLayerChange={setTissueLayerPath}
                      />
                    </ToolboxPopover>
                  </div>

                  {/* Contrast (cal_min / cal_max) – per selected layer */}
                  {(() => {
                    const activePath = activeFile && volumeRef.current[activeFile] ? activeFile : null;
                    const activeLabel = activePath ? (volumeSources.find(v => v.path === activePath)?.name ?? activePath.split('/').pop() ?? activePath) : null;
                    const isAvailable = !!activePath;
                    const contrastNa = isAvailable && (isDecLayerPath(activePath!) || isRgbVolume(volumeRef.current[activePath!]));
                    return (
                  <div className="glass-tool-anchor">
                    <button
                      ref={el => { toolAnchorRefs.current.contrast = el; }}
                      className={`glass-tool-btn ${activeToolbox === 'contrast' ? 'active' : ''}`}
                      onClick={() => toggleToolbox('contrast')}
                      disabled={!isAvailable || contrastNa}
                      data-tooltip={activeToolbox === 'contrast' ? undefined : contrastNa ? t('subjectRecap.tipContrastRgb') : isAvailable ? t('subjectRecap.tipContrast') : t('subjectRecap.tipSelectLayerWindow')}
                      aria-label={t('subjectRecap.tipContrast')}
                    >
                      <Icon icon="solar:sun-bold-duotone" width={16} />
                    </button>
                    <ToolboxPopover open={activeToolbox === 'contrast'} anchorEl={toolAnchorRefs.current.contrast} onClose={() => setActiveToolbox(a => (a === 'contrast' ? null : a))}>
                      {!isAvailable ? (
                        <div className="glass-toolbox-row">
                          <span className="glass-toolbox-hint">{t('subjectRecap.contrastHint')}</span>
                        </div>
                      ) : (
                        (() => {
                          const stored = volumeRef.current[activePath!];
                          const live = (nvRef.current?.volumes as any[] | undefined)?.find((v: any) => v === stored || v?.id === stored?.id) ?? stored;
                          const rng = volRangeMapRef.current[activePath!] ?? volumeRange(live, () => { try { return volumeStats(live); } catch { return null; } });
                          return (
                            <ContrastPanel
                              nv={nvRef.current}
                              volume={live}
                              path={activePath!}
                              subject={subject}
                              name={activeLabel ?? ''}
                              low={thresholdLow}
                              high={thresholdHigh}
                              range={rng}
                              onWindow={(l, h) => { if (!volRangeMapRef.current[activePath!]) volRangeMapRef.current[activePath!] = rng; setThresholdLow(l); setThresholdHigh(h); }}
                              onReset={() => {
                                const path = activeFileRef.current;
                                if (path) {
                                  contrastMapRef.current[path] = { low: 0, high: 1 };
                                  delete volRangeMapRef.current[path];
                                }
                                setThresholdLow(0); setThresholdHigh(1);
                              }}
                              planningSafe={planningSafe}
                              tissueEnabled={(appliedCine?.tissue ?? 0) > 0}
                            />
                          );
                        })()
                      )}
                    </ToolboxPopover>
                  </div>
                    );
                  })()}
                  <div className="glass-toolbar-divider" />
                  <button
                    className={`glass-tool-btn ${isFullscreen ? 'active' : ''}`}
                    onClick={toggleFullscreen}
                    data-tooltip={isFullscreen ? t('subjectRecap.tipExitFullscreen') : t('subjectRecap.tipFullscreen')}
                    aria-label={isFullscreen ? t('subjectRecap.tipExitFullscreen') : t('subjectRecap.tipFullscreen')}
                    aria-pressed={isFullscreen}
                  >
                    <Icon icon={isFullscreen ? 'solar:quit-full-screen-bold-duotone' : 'solar:full-screen-bold-duotone'} width={16} />
                  </button>
                </div>

                {/* Save Tract Dialog */}
                <AnimatePresence>
                  {showSaveTractDialog && (() => {
                    const cleanSaveTractName = sanitizeEntityName(tractName.replace(/\.(tck|trk)$/i, ''));
                    const existingSaveTractPath = findExistingTractForSave(cleanSaveTractName, saveTractParentPath);
                    return (
                    <motion.div
                      className="lat-popover"
                      style={{ position: 'absolute', right: 10, bottom: 70, zIndex: 1000, width: 296 }}
                      initial={{ opacity: 0, y: 6 }}
                      animate={{ opacity: 1, y: 0 }}
                      exit={{ opacity: 0, y: 6 }}
                      transition={springPresets.snappy}
                    >
                      <div className="lat-popover__header">
                        <span className="lat-popover__header-title">{t('subjectRecap.saveTract')}</span>
                        <Button
                          variant="icon"
                          size="sm"
                          onClick={(e) => { e.stopPropagation(); setConfirmOverwriteTract(false); setShowSaveTractDialog(false); }}
                        >
                          <Icon icon="solar:close-circle-bold" width={14} />
                        </Button>
                      </div>
                      <div className="lat-popover__body">
                        <Input
                          type="text"
                          value={tractName}
                          onChange={(e) => { setTractName(sanitizeInputSpaces(e.target.value)); setConfirmOverwriteTract(false); }}
                          placeholder={t('subjectRecap.tractNamePlaceholder')}
                          disabled={savingTract}
                          onKeyDown={e => {
                            if (e.key === 'Enter' && !savingTract) {
                              handleSaveTract();
                            }
                          }}
                        />
                        {existingSaveTractPath && (
                          <div className="lat-popover__warn" role="alert" data-testid="save-tract-overwrite-warning">
                            <Icon icon="solar:danger-triangle-bold" width={14} style={{ flexShrink: 0, marginTop: 1 }} />
                            <div>
                              <div>{t('subjectRecap.tractOverwriteWarning', { name: cleanSaveTractName })}</div>
                              {confirmOverwriteTract && (
                                <div style={{ marginTop: 3, fontWeight: 600 }}>{t('subjectRecap.tractOverwriteConfirm')}</div>
                              )}
                            </div>
                          </div>
                        )}
                      </div>
                      <div className="lat-popover__footer lat-popover__footer--end">
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={(e) => { e.stopPropagation(); setConfirmOverwriteTract(false); setShowSaveTractDialog(false); }}
                          disabled={savingTract}
                        >
                          {t('common.cancel', { defaultValue: 'Cancel' })}
                        </Button>
                        <Button
                          variant={existingSaveTractPath && confirmOverwriteTract ? 'danger' : 'primary'}
                          size="sm"
                          data-testid="save-tract-submit"
                          onClick={(e) => { e.stopPropagation(); handleSaveTract(); }}
                          disabled={savingTract || !cleanSaveTractName}
                          loading={savingTract}
                        >
                          {existingSaveTractPath && confirmOverwriteTract
                            ? t('subjectRecap.overwriteTract')
                            : t('common.save', { defaultValue: 'Save' })}
                        </Button>
                      </div>
                    </motion.div>
                    );
                  })()}
                </AnimatePresence>
              </div>
            ) : (
              <EmptyState
                icon="solar:file-corrupted-bold"
                title={t('subjectRecap.noAnatomicalVolume')}
              />
            )}
          </div>

          <IndexPanel
            category={indexCat}
            onCategory={setIndexCat}
            data={indexData}
            counts={indexCounts}
            {...indexHandlers}
            isParcellationPath={isParcellationLayer}
            footer={indexFooter}
            headerExtra={indexHeaderExtra}
            emptyText={indexEmpty}
          />

          {/* ── Inspector: the selected item's actions, hidden while nothing is selected ── */}
          <FloatingCard open={!!inspected} onClose={closeInspector} title={inspected?.title} meta={inspected?.meta} dot={inspected?.dot}>
            {inspected?.body}
          </FloatingCard>
            {/* Tractometry Modal */}
            <Modal
              key="tractometry-modal"
              isOpen={showTractometryModal}
              onClose={() => setShowTractometryModal(false)}
              title={t('tractometry.title')}
              size="lg"
            >
              <TractometryBox
                subject={subject}
                selectedTracts={Array.from(selectedTracts).map(p => tractFiles.find(t => t.path === p)).filter((t): t is { name: string; path: string } => !!t)}
                tractColorMap={tractColorMap}
                hoveredTractPath={hoveredTractPath}
                onHoverTract={setHoveredTractPath}
              />
            </Modal>

            {/* Tract / network color palette picker */}
            <Popover
              key="tract-color-picker"
              open={!!colorPickerTarget}
              anchorEl={colorPickerAnchor}
              onClose={() => setColorPickerTarget(null)}
              align="right"
              width={170}
            >
              <div className="lat-popover__body color-choice-pop">
                {colorPickerTarget?.kind === 'tract' && (
                  <>
                    <button
                      className={`color-choice-item${isTractDirectional(colorPickerTarget.id) ? ' active' : ''}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        if (!colorPickerTarget) return;
                        setTractDirectional(colorPickerTarget.id, !isTractDirectional(colorPickerTarget.id));
                        setColorPickerTarget(null);
                      }}
                    >
                      <span
                        className="color-choice-swatch"
                        style={{
                          background: DEC_GRADIENT,
                          border: '1px solid var(--border-hairline)',
                        }}
                      />
                      <span>{t('subjectRecap.directional')}</span>
                      {isTractDirectional(colorPickerTarget.id) && (
                        <Icon icon="solar:check-circle-bold-duotone" width={15} style={{ marginLeft: 'auto', color: 'var(--primary-text)' }} />
                      )}
                    </button>
                    <div style={{ height: 1, background: 'var(--border-hairline)', margin: '6px 0' }} />
                  </>
                )}
                {PALETTE_CHOICES.map(choice => {
                  const isDir = colorPickerTarget?.kind === 'tract' && isTractDirectional(colorPickerTarget.id);
                  const current = !colorPickerTarget
                    ? null
                    : colorPickerTarget.kind === 'tract'
                      ? getTractColor(colorPickerTarget.id)
                      : getNetworkBaseColor(colorPickerTarget.id.split('::')[2] ?? '', colorPickerTarget.id);
                  const active = !isDir && !!current && current.join(',') === choice.rgba.join(',');
                  return (
                    <button
                      key={choice.name}
                      className={`color-choice-item${active ? ' active' : ''}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        if (!colorPickerTarget) return;
                        if (colorPickerTarget.kind === 'tract') setTractColor(colorPickerTarget.id, choice.rgba);
                        else setNetworkColor(colorPickerTarget.id, choice.rgba);
                        setColorPickerTarget(null);
                      }}
                    >
                      <span className="color-choice-swatch" style={{ background: rgbaToCss(choice.rgba) }} />
                      <span>{choice.name}</span>
                      {active && <Icon icon="solar:check-circle-bold-duotone" width={15} style={{ marginLeft: 'auto', color: 'var(--primary-text)' }} />}
                    </button>
                  );
                })}
              </div>
            </Popover>

        </div>

        {/* ── Below viewer: surgical comparison + lesion analysis ── */}
        <div className="recap-below-split">
          <section className="recap-analysis-section">
            <div className="recap-analysis-head">
              <h2 className="recap-analysis-title">{t('subjectRecap.surgicalTitle')}</h2>
              <p className="recap-analysis-caption">{t('subjectRecap.surgicalCaption')}</p>
            </div>
            <SurgicalComparison subject={subject} lesionMasks={lesionMasks} />
          </section>

          {lesionVolume && (
            <section className="recap-analysis-section" ref={lesionPanelRef}>
              <div className="recap-analysis-head">
                <h2 className="recap-analysis-title">{t('subjectRecap.lesionProximity')}</h2>
                <p className="recap-analysis-caption">{t('subjectRecap.lesionProximityCaption', { mm: settings.modules?.lesionDistanceThresholdMm ?? 10 })}</p>
              </div>
              <LesionRiskPanel subject={subject} />
            </section>
          )}

        </div>

      </div>
    </div>
  );
};

export default SubjectRecap;
