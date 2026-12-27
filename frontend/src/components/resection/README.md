# Resection Tool — Technical Design (v1)

A custom virtual-resection tool layered on top of NiiVue. Designed for
neurosurgical simulation: the user drags in the 3D pane and a spherical
brush "drills" tissue away from the rendered anatomical volume in real time.
Volume editing is the source of truth; mesh carving is **out of scope for
v1** (see Roadmap).

## Goals & non-goals

**In v1**

- Spherical brush on mouse drag in the 3D pane.
- Real-time carve of the displayed volume render.
- Undo / redo / reset.
- Toggle between *carve rendered volume* and *mark only* (mask-only) modes.
- Mirror mask into NiiVue's drawing layer so 2D slices stay consistent and
  the user gets NiiVue's segmentation save path for free.
- Preserve the original loaded volume buffer untouched.

**Not in v1**

- True topology-editing mesh booleans / remeshing.
- Production-grade mesh sculpting (SculptGL-style).
- Destructive edits to the source NIfTI / NVImage.
- Any feature that depends on undocumented NiiVue internals without a
  documented fallback.

## Architecture

```
+-------------------+        +-------------------------+
| ResectionPanel    |  React UI (radius, mode, undo)  |
| (.tsx)            |        +-----------+-------------+
+---------+---------+                    |
          |                              |
          v                              v
+-------------------+        +-------------------------+
| useResection      | <----- | ResectionController     |
| (React hook)      |        | (imperative orchestrator)|
+-------------------+        +-----+---------------+---+
                                   |               |
                                   v               v
                       +-------------------+   +--------------------+
                       | VolumeResection   |   | niivueAdapter      |
                       | Model (mask +     |   | (NVImage / MVP /   |
                       | undo + delta hist)|   |  drawBitmap shim)  |
                       +---------+---------+   +----------+---------+
                                 |                        |
                                 v                        v
                         +-----------------+      +-----------------+
                         | voxelMath       |      | NiiVue instance |
                         | (mm <-> vox,    |      | (canvas, GL,    |
                         | sphere stamp,   |      |  drawing layer) |
                         | ray cast)       |      +-----------------+
                         +-----------------+
```

### Module responsibilities

| File | Responsibility |
|------|----------------|
| [types.ts](types.ts) | Public types, coordinate-space contract. |
| [voxelMath.ts](voxelMath.ts) | Pure math: mm↔vox, sphere enumeration, ray cast, MVP unproject, 4×4 invert. |
| [niivueAdapter.ts](niivueAdapter.ts) | Single point of contact with NiiVue's `any` surface. All fragile field names live here. |
| [VolumeResectionModel.ts](VolumeResectionModel.ts) | Mask + derived buffer + undo/redo. No DOM, no NiiVue. |
| [ResectionController.ts](ResectionController.ts) | Tool state, pointer handlers, drag lifecycle, redraw scheduling. |
| [useResection.ts](useResection.ts) | React glue, lifecycle, force re-render on change. |
| [ResectionPanel.tsx](ResectionPanel.tsx) | Minimal UI. |

### Data flow on a single carve stroke

1. User presses pointer in the 3D pane while resection is enabled.
2. Controller captures the pointer, calls `model.beginStroke()`.
3. On each `pointermove` (rAF-throttled):
   1. Adapter finds the 3D pane (`screenSlices[i].axCorSag === 4`).
   2. Adapter pulls the MVP from `nv.calculateMvpMatrix`.
   3. `voxelMath.unprojectMouseToRay` produces a world ray.
   4. `voxelMath.firstHitAlongRay` marches into the volume and stops at the
      first voxel above `tissueThreshold`, using the **current** live
      buffer — so previously-carved regions are transparent to the ray and
      the brush naturally drills deeper.
   5. `model.applyBrush(centreMm, radiusMm)` stamps a sphere into the mask
      and zeroes the matching voxels in the live buffer, recording originals.
   6. `nv.updateGLVolume()` re-uploads the 3D texture; `nv.drawScene()` paints.
4. On `pointerup`, `model.endStroke()` packages the deltas into a stack
   entry, and the mask is mirrored into `nv.drawBitmap` for 2D-slice
   display and NiiVue-native save.

### Coordinate spaces

All conversions go through the `VolumeRef.mm2frac` / `frac2mm` callbacks,
which preferentially delegate to NiiVue's own `NVImage.mm2frac` /
`frac2mm`. The fallback assumes axis-aligned headers and is good enough
for typical pre-processed MR / CT, but oblique-acquisition data must rely
on NiiVue's helpers being present.

### Why store originals as deltas (and not snapshot the whole buffer)?

For a 256³ uint8 volume, a full snapshot is 16 MB per undo step — fine
once, painful at 50 strokes. Deltas store only the voxels each stroke
actually changed (typically a few thousand). Memory cost scales with
the total resected volume, not with history length.

## Integration in this codebase

Wired into [SubjectRecap.tsx](../SubjectRecap.tsx):

```ts
import { useResection, ResectionPanel } from './resection';
// ...
const resection = useResection(nvRef, canvasRef, !!firstAnatVolume);
// ...
<ResectionPanel api={resection} />
```

The hook attaches a controller bound to the existing `nvRef` / `canvasRef`
without modifying the NiiVue init code. Pointer handlers are installed in
**capture phase** when resection is enabled, so NiiVue's own drag-to-rotate
gesture is suppressed inside the 3D pane while still working everywhere else.

## Limitations

- **Mesh carving is visual-only (and disabled in v1).** NiiVue meshes are
  rendered with built-in shaders; clean topology-changing booleans require
  a real geometry kernel (manifold, libigl, CGAL). The v2 plan below
  outlines two options.
- **NiiVue `calculateMvpMatrix` and `screenSlices` are semi-documented.**
  They are stable through 0.6x but are not guaranteed long-term. The
  adapter is the single chokepoint to update if either changes.
- **Drawing-layer mirror writes `drawBitmap` directly.** The drawing API
  is designed around 2D pen strokes; for full 3D sphere stamping we bypass
  the pen and write the bitmap, then call `refreshDrawing(true)`. This is
  documented usage but the failure mode (drawing layer not allocated) is
  silently swallowed in the adapter — the volume carve still works.
- **Ray-cast uses fixed step size = ½ smallest voxel.** Sub-voxel shells of
  thin tissue may be skipped on extremely anisotropic volumes; a DDA-style
  voxel traversal would be more correct (and is a v2 nice-to-have).
- **Multi-volume carving is volume-only.** Every active `nv.volumes[]`
  entry is wrapped and carved, including overlays added after the tool is
  enabled. NiiVue meshes are still not topology-carved.
- **Original buffer is held in JS memory.** For very large volumes (e.g.
  7T high-res) the extra ~one volume of RAM per active volume matters. A swap-to-IndexedDB
  fallback is a v2 item.

## v2 roadmap

1. **Mesh visual carving via custom shader.** Upload the mask as a 3D
   GL texture; in the mesh fragment shader, sample the mask at the
   fragment's world position and `discard()` if inside. Aligns visually
   with the volume carve; no topology change.
2. **True mesh editing** via an external worker using
   [manifold](https://github.com/elalish/manifold) or three-bvh-csg:
   convert NVMesh → mesh kernel → boolean subtract a sphere swept along
   the brush path → re-tessellate → push back as a new NVMesh. Out-of-
   process via a Web Worker to keep the main thread responsive.
3. **Brush primitives beyond spheres** — cylinder (drill), capsule
   (suction tip), and arbitrary STL tool tip.
4. **Clip-plane assistance** for exposing deep targets. NiiVue exposes
   `clipPlaneChange`; the controller can offer "auto-clip to current
   brush depth".
5. **Resection metrics** — volume removed in cc, distance-to-tract
   queries against the loaded TCK/TRK overlays for safety margins.
6. **Save / load** — export the derived volume as NIfTI, save the mask
   as a NIfTI label map, restore both on session resume.

## Test plan

No test harness exists in this repo yet (see decision above). When one is
added (Vitest recommended), the following are the *minimum* cases. Each
maps to a single pure-function or pure-class call — none of these need a
real NiiVue instance or DOM.

1. **Coordinate mapping accuracy** —
   `VolumeRef.mm2frac(frac2mm(f)) ≈ f` for a grid of `f` values, with
   isotropic and anisotropic spacings. Tolerance: 1e-6.
2. **Sphere stamp correctness** —
   `forEachVoxelInSphere` on a synthetic `VolumeRef` with `pixDimsMm =
   [1, 1, 1]` and centre at `[64, 64, 64]`, radius `5`, must produce
   the canonical 515-voxel ball (or whatever your reference is) and
   nothing outside the bounding box.
3. **Anisotropic isotropy** — the same brush radius in mm on a volume
   with `pixDimsMm = [1, 1, 3]` must mark a region whose physical
   bounding box is still a cube of side `2r`, not stretched in k.
4. **Original-volume immutability** — after 100 random brush strokes,
   `VolumeResectionModel.vol.originalImg` must be byte-identical to a
   snapshot taken at construction.
5. **Undo / redo integrity** — apply N strokes, undo N times, the live
   buffer must byte-equal the original and the mask must be all zero.
   Redo N times, the live buffer must byte-equal the state after stroke N.
6. **Overlapping strokes** — two strokes that both cover voxel X: undoing
   the second must restore X to the value it had after the first stroke,
   not to the pristine original.
7. **Reset wipes history** — after `reset()`, `hasUndo === hasRedo === false`
   and `mask` is all zero.
8. **Drawing-layer mirror parity** — after any operation,
   `(nv.drawBitmap[i] !== 0) === (model.mask[i] !== 0)` for all i. (Run
   against a stub NiiVue object that exposes `drawBitmap` + a no-op
   `refreshDrawing`.)
9. **First-hit ray cast** — a ray aimed at a known voxel in a synthetic
   sphere returns that voxel ±1; a ray that misses returns `null`.
10. **Mask ↔ slice consistency** — pick a voxel `(i, j, k)`, apply a
    brush there with radius 0 (single voxel) in `derivedVolume` mode,
    then read `nv.drawBitmap` at the same index — must be non-zero. This
    is the contract that keeps 2D and 3D in sync.
