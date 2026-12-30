# Meridian user guide

Meridian takes a patient's MRI from DICOM to a 3D surgical plan: import the scans, run the processing, explore the tracts, simulate a resection, and compare plans.

To install the app, see [Installing Meridian](install.md). The screenshots show anonymized subjects with demo IDs and illustrative dates. The face has been removed from the scan used for the 3D skin.

- [Quick start](#quick-start)
- [Home](#home)
- [Add a subject](#add-a-subject)
- [Subjects](#subjects)
- [Workflow](#workflow)
- [Viewer](#viewer)
- [Cinematic rendering](#cinematic-rendering)
- [Resection planning](#resection-planning)
- [Import and export](#import-and-export)
- [Analysis](#analysis)
- [Patients](#patients)
- [Settings](#settings)
- [Keyboard shortcuts](#keyboard-shortcuts)
- [Troubleshooting](#troubleshooting)

## Quick start

1. In **Settings → Dependencies**, install the tools you need. The onboarding setup guides you to download the appropriate dependencies based on what you are interested in.
2. In **Add Subject**, import a DICOM folder and label the scans.
3. In **Workflow**, choose the subject, add **Preprocessing**, **Reconstruction** and **Automatic Tracking**, then click **Run Pipeline**.
4. In **Subjects**, click the subject to open the viewer, and load its tracts.
5. Press <kbd>T</kbd>, carve a resection and save it as a plan.
6. Scroll below the viewer to see which tracts the plan cuts.

## Home

Shows how many subjects are processed, the runs and failures of the last 7 days, and the subjects changed most recently.

![Home, with subject counts, recent activity and recently modified subjects](images/home.png)

## Add a subject

1. Enter a **Subject ID**. It becomes the folder name, so use a code, never the patient's name.
2. Optionally enter a **Patient ID**. Subjects with the same Patient ID are sessions of one patient.
3. Choose the DICOM folder that contains all the series, then click **Load**.
4. On the **Review** step, label each scan Meridian found. It then organizes them into the [BIDS](https://bids.neuroimaging.io) folder structure.

Your original DICOM files are not changed.

![Add Subject, with fields for subject ID, patient ID and DICOM folder](images/add-subject.png)

## Subjects

Search by ID, filter by status, or sort by date or name. Click a row to open the subject in the viewer. To process several subjects together, tick their boxes and click **Run pipeline**.

![Subjects list with status, pipeline and date for each subject](images/subjects.png)

## Workflow

Choose the subjects, click the modules you want, and check the **Execution order** on the right. Use the arrows to reorder.

![Workflow Designer with three modules selected and the reconstruction settings open](images/workflow.png)

| Module | What it does |
| --- | --- |
| **Preprocessing** | Cleans and corrects the diffusion MRI |
| **Reconstruction** | Builds the whole-brain tractogram |
| **Brain Structures** | Segments the brain into anatomical regions |
| **Automatic Tracking** | Extracts named tracts, such as the arcuate fasciculus |
| **Lesion Segmentation** | Outlines a glioma. Needs at least a T1 image |
| **Lesion Inpainting** | Fills the lesion using the healthy side |

- **Settings** on a module shows its main options. **Advanced** and **Expert** hold the rest; the defaults are a sensible start.
- A **padlock** means a required tool is missing. Install it in **Settings → Dependencies**.
- **Save as template** keeps the module list for reuse.

Subjects run one at a time; the others wait in the queue. The run panel shows progress and logs, and lets you skip a module or cancel a run.

## Viewer

The large pane is 3D. The three small panes are axial, coronal and sagittal slices.

![Viewer with the brain and tumor in 3D under translucent skin, and slices on the right](images/viewer.png)

### Find and show items

The rail on the left lists everything you can display. Click a category to open its panel, and click it again to close it.

| Category | Contents |
| --- | --- |
| **Layers** | MRI volumes, maps and masks |
| **Tracts** | White matter bundles |
| **Structures** | Regions from Brain Structures |
| **Networks** | Functional networks |
| **Plans** | Saved resections |

In **Tracts**, **Loaded** lists what is on screen and **Available** lists what you can add. The dot beside an item switches it between solid, ghost (translucent) and hidden. Ghost the brain to see the tracts inside it.

![Three tracts passing around the tumor inside a ghosted brain](images/tracts.png)

To add the patient's skin, open **Layers → Files** and add **Skin**. It loads at 40% opacity.

### Inspect a tract

Click a tract's name to open its inspector.

![Inspector for the left arcuate fasciculus](images/tract-inspector.png)

- **Display:** visibility and color.
- **Analyse:** filter streamlines, plot a profile along the tract, measure its distance to the lesion, or track it again from regions of interest (ROIs).
- **Manage:** rename or delete.

### Toolbar

From left to right:

| Tool | Use |
| --- | --- |
| **Views**, **Reset view**, **Auto-rotate** | Move the 3D camera |
| **Crosshair** | Show the slice position in every pane |
| **Clip plane** | Cut through the 3D brain |
| **Region of Interest** | Draw an ROI |
| **Wand erase** | Click tissue to remove similar connected tissue |
| **Tract edit mode** | Cut streamlines with a box or a line |
| **Resection mode** | Simulate a resection |
| **Peeling depth** | Remove outer layers to look deeper |
| **Render preset** | Choose the 3D look. See [Cinematic rendering](#cinematic-rendering) |
| **Contrast** | Adjust the selected layer |
| **Full screen** | Fill the screen |

Tract edits never change the original file. Export the result as a new `.tck` file.

## Cinematic rendering

Cinematic rendering lights the 3D brain with soft shadows and realistic tissue, so folds and depth are easier to read. It is on by default. **Planning-safe** switches to a plain render without these effects.

| Cinematic | Planning-safe |
| --- | --- |
| ![Brain with cinematic lighting](images/cinematic.png) | ![The same brain and view in planning-safe rendering](images/planning-safe.png) |

Both change only how the 3D view looks. The 2D slices and the image data stay the same. Check any finding on the slices before you rely on it.

Click **Render preset** in the toolbar to open the options.

### Quality

| Option | Effect |
| --- | --- |
| **Planning-safe** | Turns off cinematic lighting, tissue fading and the sliders below |
| **High resolution** | Sharper slices, tracts and surfaces |
| **Progressive shading** | Refines the soft shadows while the camera is still |

### Optics & light

| Option | Effect |
| --- | --- |
| **3D backdrop** | Background color: **Obsidian**, **Slate** or **Theme** |
| **Lighting rig** | Light direction: **Studio**, **Raking**, **OR light** or **Backlit** |
| **Contrast** | Difference between light and dark areas |
| **Ambient occlusion** | Darkens grooves such as the sulci |
| **Shadow** | Strength of cast shadows |
| **Subsurface scattering** | Soft glow of light passing through tissue |
| **Specular** | Shiny highlights, as on a wet surface |
| **Rim light** | Brightens the outer edge |
| **Boundary emphasis** | Makes the borders between tissues stand out |
| **Scalp / hull peel** | Removes outer layers, by depth in millimeters |
| **Depth cue** | Fades distant parts into the background |
| **Exposure** | Overall brightness |

**Reset to defaults** restores the sliders.

### Tissue & TF

These options choose which tissue is visible and how solid it looks. They apply to one layer at a time.

| Option | Effect |
| --- | --- |
| **Layer** | The layer you are changing |
| **Brain**, **Skin** and other presets | Ready-made looks. The choice depends on the scan type. **Layer colormap** turns them off |
| **Modality** | Scan type. Meridian detects it; change it if it is wrong |
| **Transfer function curve** | Sets color and opacity for each intensity |
| **Threshold shift** | Moves the point where tissue becomes visible |
| **Tissue density** | Makes tissue more solid or more transparent |

For a clean cortex, use a skull-stripped T1 with the **Brain** preset.

## Resection planning

### Carve a plan

1. Open **Plans** and add a new resection plan.
2. Press <kbd>T</kbd> to turn on resection mode.
3. Set the **Brush radius** and **Force**, then drag in the 3D pane.
4. Save the plan from the **Plans** panel.

![A carved resection exposing the left arcuate fasciculus, with the brush controls open](images/resection.png)

**Carve** removes tissue from view. **Mark only** records the area and leaves the tissue visible. The panel counts the voxels removed.

**Displace** pushes tissue aside, as a retractor would. It is a visual aid only: it does not model real brain shift.

### Compare plans

Scroll below the viewer to **Surgical plan comparison**. Choose a plan or a lesion mask for **A** and another for **B**.

![Two plans compared by tracts resected and by disconnection index](images/plan-comparison.png)

In this example, the wider Plan_2 cuts 34.8% of the left arcuate fasciculus (AF_L). Plan_1 cuts 8.8%.

- **Tracts resected:** the share of each tract that is cut, with streamline counts.
- **Disconnection index:** the connections lost between brain regions. Each cell is a pair of regions, and a darker red means a greater loss. The color scale is logarithmic and set separately for each plan, so compare the **max loss** values too.

The whole-brain connectivity results can take a minute or more. A tract with few streamlines gives an unreliable percentage: 1 of 29 already reads as 3.5%.

**Lesion proximity**, in the same area, lists the tracts within 10 mm of the lesion.

## Import and export

Both buttons are at the top of the viewer.

| | Formats |
| --- | --- |
| **Import** a layer | NIfTI, MGZ, or a DICOM folder (desktop app only) |
| **Import** tracts | TCK, TRK |
| **Import** a 3D object | OBJ, STL, GII, VTK, MZ3, PLY, OFF |
| **Export** tracts | TCK, TRK, VTK, NIfTI mask, DICOM |
| **Export** layers and networks | 3D mesh, NIfTI, DICOM |

Before you use an exported DICOM series in another system, check there that its position and left-right orientation are correct.

## Analysis

Compares results across subjects.

### Tractometry

Pick a tract and click **Compute tractometry** to plot a diffusion measure (FA, AD, RD or MD) along its length. The line is the group mean. With several subjects, a band shows one standard deviation. Expand the skipped-subjects note to see why a subject was left out.

![FA profile along the left arcuate fasciculus, with the reasons three subjects were skipped](images/tractometry.png)

Each subject needs the tract and the diffusion maps from **Reconstruction**.

### Connectivity

Choose an atlas, a matrix type, and optionally a network or hemisphere, then click **Compute metrics**. The result is a group matrix with graph measures. Hover over an info icon for a definition.

![Group connectivity matrix with its graph measures](images/connectivity.png)

Each subject needs a whole-brain tractogram, and **Scilpy** must be installed.

## Patients

Follows one patient over time. Create a patient, then use **Add Session** for each scan date.

![Timeline of three sessions with volume and connectivity changes](images/patients.png)

**Summary** shows the largest changes. **Volumes** and **Connectivity** give the detail. Changes can come from the scan or the segmentation as well as the brain, so check the images before you interpret them.

## Settings

Open Settings with the gear at the bottom left.

![Dependencies page listing installed and missing tools](images/settings.png)

- **General:** language, light or dark theme, viewer layout, FreeSurfer license.
- **Library & Storage:** the folder that holds your subjects. A new folder takes effect after a restart, and existing data is not moved.
- **User Preferences:** includes the pipeline started by the viewer's **Default Pipeline** button.
- **Modules:** default options for each module.
- **Dependencies:** install or remove tools.

The **Storage** button next to the gear shows the space used by cached and temporary files, and can delete them.

## Keyboard shortcuts

| Keys | Action |
| --- | --- |
| <kbd>⌘/Ctrl</kbd> <kbd>K</kbd> | Command palette |
| <kbd>⌘/Ctrl</kbd> <kbd>,</kbd> | Settings |
| <kbd>F</kbd> | Full screen viewer |
| <kbd>T</kbd> | Resection mode |
| <kbd>D</kbd> | Tract edit mode |
| <kbd>E</kbd> | Wand erase |
| <kbd>⌘/Ctrl</kbd> <kbd>Z</kbd> | Undo a tract edit or ROI drawing |
| <kbd>⌘/Ctrl</kbd> <kbd>Shift</kbd> <kbd>Z</kbd> | Redo |

In tract edit mode: <kbd>B</kbd> box, <kbd>L</kbd> line, <kbd>Enter</kbd> apply, <kbd>Esc</kbd> cancel.

## Troubleshooting

| Problem | Try |
| --- | --- |
| A module has a padlock | Install its tool in **Settings → Dependencies** |
| A run fails | Open its logs. For Docker tools, check that Docker is running and has [enough memory](install.md) |
| No tracts to load | Run **Reconstruction**, then **Automatic Tracking** |
| Tractometry skips a subject | Check that it has the tract and the diffusion maps |
| Something else | **Help → Open Logs Folder**, or **Help → Copy Diagnostics** for a bug report |
