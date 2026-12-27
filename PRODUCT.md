# Product

## Register

product

## Users

Neurosurgeons and neuroscience researchers — used equally, often on the same installation. Surgeons use Meridian for pre-operative white matter mapping: identifying eloquent tracts relative to a tumor or lesion before going to the OR. Researchers run it for study cohorts, iterating pipeline configurations and comparing group-level tractometry results. Both are domain experts who expect the tool to respect their knowledge. Neither needs onboarding hints or explanatory micro-copy. Density is not a problem; ambiguity is.

## Product Purpose

Meridian is a neurosurgical planning suite built around diffusion MRI tractography. It wraps a complex pipeline of neuroimaging tools (QSIPrep, QSIRecon, MRtrix3, ANTs, FSL, FreeSurfer/FastSurfer, SynthSeg, TractSeg, BundleSeg, GlioMODA, LIT) into a single desktop application (Electron, macOS/Linux), letting users move from raw DICOM to validated white matter reconstructions without leaving the interface. The core workflow: DICOM import → preprocessing → reconstruction → automated or manual tractography → (sub)cortical parcellation → lesion segmentation/inpainting → tractometry / connectivity analysis → resection planning → visualization and export. Success looks like a neurosurgeon opening Meridian the morning of a complex resection and trusting what they see.

## Current Functionalities

### Pipeline (Workflow view)
- **DICOM → BIDS import** (AddSubject): `dcm2bids` conversion with scans review and finalize step.
- **Preprocessing**: QSIPrep (Docker) + native→QSIPrep registration (ANTs), lesion-mask warp.
- **Reconstruction**: QSIRecon with 5 specs — DSI Studio GQI (deterministic) and MRtrix3 SS3T variants (probabilistic, with/without ACT, autotrack, ss3tfib); tensor scalars FA/AD/RD/ADC and direction-encoded color (DEC) maps.
- **Automated tractography**: BundleSeg (scilpy clustering) or TractSeg (CNN segmentation + tracking).
- **Manual bundle tracking**: ROI-based `tckedit` filtering of the whole-brain tractogram into `processed/tracts/manual/`.
- **(Sub)cortical parcellation**: FastSurfer (optional surface skip) or SynthSeg (+ optional SynthSR super-resolution); lesion-aware via LIT-inpainted T1.
- **Lesion tools**: GlioMODA segmentation (t1c/t1n/FLAIR/T2w → tumor-core/edema/necrosis masks in QSIPrep space) and LIT deep-learning inpainting for downstream segmentation.
- **Runs**: backend-led sequential queue with per-module progress, live logs, cancel + per-module skip, multi-subject runs, saved/default pipelines, dependency auto-resolution.

### Viewer (`viz`)
NiiVue 3D + slices with an index rail (Layers, Tracts, Structures, Networks, Plans) and per-category search. Anatomical volumes, `.tck`/`.trk` tracts, atlas networks (7/17-network), parcellation label picker (FreeSurfer LUT), DEC-as-RGB, skin and NIfTI meshes. Per-tract actions: filter, save, rename, delete, tract–lesion distance, along-tract profiles, ROI management. Registration (ANTs, warp-to-MNI, cached transforms), split-lesion, tract format conversion (TCK↔TRK↔VTK↔NIfTI↔DICOM), scene-export jobs, DSI Studio handoff.

### Surgical planning
Resection plans with edit history, wand-erase (click-to-delete tissue), tract-impact simulation (streamline counts pre/post resection), connectivity impact matrices, arbitrary-mask impact queries, and side-by-side surgical comparison.

### Analysis
- **Tractometry**: per-tract FA/MD/AD/RD profiles and bundle charts; group comparison across subjects.
- **Connectivity**: on-demand structural matrices from any tractogram + atlas (heatmaps, measures, CSV/NPY/PNG), single-subject and cross-subject.
- **Lesion risk**: tract–lesion distance panel with configurable threshold.
- **Recap**: per-subject clinical data, segmentation stats, lesion volumes, connectivity, tract inventory.

### Longitudinal / Patients
Patient records linking multiple subject timepoints; longitudinal volumes, connectivity, tractometry, and summary endpoints with timeline views.

### Platform
Desktop launchers (macOS `.app`, Linux script), 5-locale i18n (en/es/it/pt/zh), command palette (⌘K), notifications, storage usage + purge, settings (language, theme, module prefs), in-app optional-dependency installer (TractSeg, scilpy, GlioMODA, SynthSeg/SynthSR, LIT), tool-missing graceful degradation.

## Brand Personality

Powerful, focused, fast. Meridian is a precision instrument, not a consumer product. It earns trust through correctness and clarity, not through visual warmth. The aesthetic is editorial-light (the Lattice system): paper-warm neutrals, cobalt accent, hairline borders, sharp radii. Scientific credibility over decoration. The interface gets out of the way of the data.

## Anti-references

- **Generic EHR / EMR software** (Epic, Cerner): cramped tables, gray-on-gray hierarchy, no visual distinction between information levels. Feels like a database form, not a planning tool.
- **Dark SaaS analytics dashboards**: glowing charts, neon accents on black. Looks dramatic, signals a data product — not a clinical instrument where calibration and accuracy matter more than drama.
- **Generic dev-tool aesthetic**: VS Code-adjacent dark UI, accent-on-everything, keyboard-shortcut badges everywhere. Feels like a coding environment, not a medical instrument.
- **Consumer health apps**: rounded cards, pastel blues and greens, motivational copy. Designed for patients. Experts would not take it seriously.

## Design Principles

1. **The tool disappears, the data speaks.** UI chrome is minimal. Visualization surfaces — the viewer, the tract list, the connectivity matrix — are the primary content. Controls exist to serve the data, not the other way around.
2. **Expert density.** Compact, information-rich layouts without clutter. No patronizing empty states, no hand-holding tooltips, no oversized tap targets. Trust that the person using this tool knows what a fasciculus is.
3. **Instrument-grade precision.** Every interaction is intentional: hairline borders, sharp 4px radii, restrained motion, no decorative flourishes. The aesthetic signals calibrated accuracy, not consumer polish.
4. **Data-forward legibility.** Typography and spacing exist to serve information hierarchy. Tract names, subject IDs, metric values, and pipeline status are primary content; they get reading weight and visual prominence. Headers and labels are secondary.
5. **Scientific credibility through restraint.** Nothing should read as "app-ified." No gradient backgrounds, no card-grid dashboards, loading motion only where it holds the place of real content (subject and patient skeletons, the viewer's grid ripple); a simple spinner everywhere else. The restraint is the signal: this was built by people who understand the domain.

## Accessibility & Inclusion

No formal regulatory requirement at this stage (internal research and clinical tool, not a certified medical device UI). Baseline target: keyboard-navigable throughout, focus visible for all interactive elements, WCAG AA contrast ratios for body text and critical labels. Prefers-reduced-motion is already implemented. Color is never the sole signal for state (active, error, success states all carry shape or label changes in addition to color).
