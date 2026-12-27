# Tract Editor (DSI-Studio-style 3D selection)

A self-contained extension layer that adds interactive tractography editing to
the existing Niivue-based viewer in `Visualization.tsx`. Mirrors DSI Studio's
3D-window workflow: draw a primitive, preview intersecting streamlines, commit
deletion, undo / redo, export.

## Files

- `screenSpace.ts` — 2D screen-space hit tests (Liang–Barsky segment-vs-rect, segment-vs-capsule with pixel radius).
- `projection.ts` — Mat4 helpers + reconstruction of Niivue's 3D orbital-orthographic MVP from `nv.scene` state. Used to project streamline mm-points to canvas CSS pixels.
- `tckWriter.ts` — MRtrix `.tck` writer for exporting the edited tractogram.
- `useTractEditor.ts` — controller hook. Owns mode, primitive params, per-mesh original snapshots, deleted / preview sets, undo / redo stacks, mesh rebuild, export.
- `TractEditorOverlay.tsx` — transparent canvas overlay capturing pointer events, drawing the primitive, and rendering the floating control bar. Wires up keyboard shortcuts.
- `TractEditor.css` — styling for the overlay + bar; reuses the app's button visual idiom.

## Integration points in `Visualization.tsx`

1. Imports `useTractEditor` and `TractEditorOverlay`.
2. Instantiates the hook with `{ nvRef, meshOverlayMap, notify }`.
3. Renders `<TractEditorOverlay>` inside `.viz-canvas-wrapper` (the existing positioned parent of the Niivue canvas).
4. Adds a single toggle button in the existing floating tools panel.

No existing behaviour is modified. Tracts are loaded by the existing
`overlayTractMesh()` path; the editor merely *snapshots* the resulting NVMesh
when edit mode is entered and rebuilds `mesh.pts` / `mesh.offsetPt0` via
`updateFibers(gl)` after each edit.

## Coordinate-space strategy

- **Canonical space = world / mm.** Niivue loads both TCK (already mm) and TRK (converted on load) so `NVMesh.pts` is mm in both cases; primitives and intersection live in the same frame at all times.
- **Screen-space selection** is implemented on top: streamlines are projected to canvas CSS pixels using the recomputed Niivue 3D MVP (orbital ortho from `renderAzimuth`, `renderElevation`, scene center, `volScaleMultiplier`) and tested against the 2D primitive the user drew. This matches DSI Studio's "select what you see" UX in the 3D window, and is robust to TRK header quirks because we never touch streamline coordinates directly.
- All transforms are explicit in `projection.ts` (no hidden offsets). If a future Niivue version changes its 3D camera, only `buildNiivue3DProjection` needs updating.

## UI

Toggle button in the floating tools box opens edit mode. While active:

- Toolbar at the bottom of the 3D view: primitive picker (Box / Tube), tube radius slider, counts (`total → preview → remaining`), Commit / Cancel / Undo / Redo / Reset / Export.
- Click-drag in the 3D pane draws the primitive (box rectangle or tube line). Preview is recomputed on every drag step (RAF-coalesced).
- The editor automatically switches Niivue to full 3D render (`sliceTypeRender`) so the overlay maps unambiguously onto the 3D view. Previous slice type is restored when exiting edit mode.

### Keyboard shortcuts

| Key | Action |
| --- | --- |
| `B` / `L`           | Switch primitive to Box / Line |
| Drag                | Place / size primitive |
| `Esc`               | Cancel current primitive (clear preview) |
| `Enter`             | Commit deletion of preview-selected streamlines |
| `Ctrl/Cmd+Z`        | Undo |
| `Ctrl/Cmd+Shift+Z`  | Redo |
| `Ctrl/Cmd+Y`        | Redo (alt) |

## Non-destructive editing

Original `pts` / `offsetPt0` for each loaded tract mesh are snapshotted in
`originalsRef` when edit mode is first entered. All deletions are bookkept as
`Set<streamlineIndex>` per mesh; each commit pushes the delta onto the undo
stack. Undo / redo move ids between deleted / not-deleted and rebuild the
mesh. `Reset` clears all history and restores the original tractogram.

## Export

`Export` writes each loaded tract's current visible streamlines (excluding
deletions, ignoring preview) to a fresh `.tck` file via `tckWriter.ts` and
triggers a browser download named `<basename>_edited.tck`. TCK export is
chosen as the lowest-common-denominator format (TCK is always in mm); TRK
export could be added later if needed.

## Known limitations

- The MVP reconstruction targets Niivue 0.57's 3D camera. Other minor versions may differ slightly; visual alignment of the primitive with the 3D scene may need micro-tuning. Because the user always sees the projected streamlines (rebuilt on each preview), selection remains self-consistent regardless.
- Streamline `colors` arrays are not regenerated when present — Niivue's `updateFibers` regenerates per-vertex colors from `pts` for fiber meshes.
- Currently exports as `.tck` only. Source-format export (`.trk`) is a future enhancement.
