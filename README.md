# Meridian

<p align="center">
  <a href="https://github.com/filipposinosi/Meridian/actions/workflows/ci.yml"><img src="https://github.com/filipposinosi/Meridian/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <img src="https://img.shields.io/badge/Python-3.12-3776AB?logo=python&logoColor=white" alt="Python 3.12">
  <img src="https://img.shields.io/badge/Backend-FastAPI-009688?logo=fastapi&logoColor=white" alt="Backend: FastAPI">
  <img src="https://img.shields.io/badge/Frontend-React%2018-61DAFB?logo=react&logoColor=white" alt="Frontend: React 18">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-GPL--3.0--or--later-D4B02E" alt="License: GPL-3.0-or-later"></a>
</p>

<p align="center">
  <img src="docs/images/hero.png" alt="Meridian viewer: a simulated resection through a tumor on a 3D brain, with axial, coronal and sagittal slices" width="100%">
</p>

Meridian is a modular desktop app designed to improve planning of glioma surgery. It features a modified NiiVue 3D viewer with cinematic rendering, a surgical resection simulator, an end-to-end tractography pipeline facilitating connectomics analysis of clinical cases, and more.

> [!WARNING]
> Meridian has no regulatory clearance: no FDA clearance, no CE, UKCA marking or MHRA registration. It must not be used for diagnosis, treatment or clinical decisions alone. Any output can be wrong. Qualified professionals must review every result, and no result may be the sole basis for patient care. You use Meridian at your own risk. It is provided "as is", without warranty; see [License](https://github.com/filipposinosi/Meridian#license).

## Install

1. Download Meridian for your system from [Releases](https://github.com/filipposinosi/Meridian/releases/latest). It runs on Macs with Apple Silicon (macOS 14 or later) and on Ubuntu 22.04 or 24.04 (x86_64). Intel Macs are not supported.
2. Install it.
   - **macOS:** open the `.dmg`, drag Meridian into Applications, then follow [First launch on macOS](#first-launch-on-macos).
   - **Ubuntu:** install the `.deb` file, or run the AppImage.
3. On first launch Meridian sets itself up. This takes a few minutes and needs no admin rights. A setup wizard then offers to install Docker, FreeSurfer and the optional analysis tools. You can skip any step and return to it later in **Settings → Dependencies**.
4. FreeSurfer needs a free license. Get one at <https://surfer.nmr.mgh.harvard.edu/registration.html> and select it in the wizard.

### First launch on macOS

Meridian is not notarized by Apple, so macOS blocks it until you allow it once. Only do this for a copy downloaded from the Releases page above. Use either method.

**In Terminal.** Run this command, then open Meridian normally:

```bash
xattr -dr com.apple.quarantine /Applications/Meridian.app
```

**In System Settings.**

1. Open Meridian from Applications. When macOS says it cannot be opened, click **Done**, not **Move to Trash**.
2. Go to **System Settings → Privacy & Security**, scroll to **Security** and click **Open Anyway** next to the message about Meridian.
3. Confirm with your password or Touch ID, then click **Open Anyway** again.

If macOS then asks whether Meridian may access your Documents folder, click **Allow**: the default library is `~/Documents/Meridian`. After installing an update from a new `.dmg`, you may need to allow the app again.

If something fails, **Help → Open Logs Folder** shows what happened, and **Help → Copy Diagnostics** collects details for a bug report. For offline installs, uninstalling, and per-platform notes such as Docker memory and macOS folder access, see [docs/install.md](docs/install.md).

## Documentation

The [user guide](docs/user-guide.md) walks through every main feature with screenshots.

## Development

```bash
git clone https://github.com/filipposinosi/Meridian.git && cd Meridian
python3.12 -m venv .venv && .venv/bin/pip install -e "backend[dev]"
cd frontend && npm install && npm run dev:desktop
```

For tests and environment details, see [docs/development.md](docs/development.md). Coding agents start from [AGENTS.md](AGENTS.md).

## License

Meridian — Copyright © 2026 Filippo Sinosi. Meridian is available under two licensing options.

- **Open source.** You may use and modify Meridian privately, including in research groups and companies, under [GPL-3.0-or-later](LICENSE). When distributing copies, preserve the applicable copyright, licence and warranty notices. Mark modified versions and include the date of the changes. If you distribute binaries, provide corresponding source under the terms of GPL section 6.
- **Commercial.** A separate agreement is available for organisations that want to distribute Meridian as part of a proprietary product. It covers Meridian’s own code only. Contact [@filipposinosi](https://github.com/filipposinosi) for terms.

**Required attribution on redistribution.** Under the [additional term in ATTRIBUTION.txt](ATTRIBUTION.txt), permitted by [GPLv3 section 7(b)](https://www.gnu.org/licenses/gpl-3.0.html#section7), anyone distributing Meridian or a modified version under the GPL must preserve this credit in the covered material or in the work’s appropriate legal notices.

> Meridian — Copyright © 2026 Filippo Sinosi

The external tools Meridian runs (MRtrix3, ANTs, FreeSurfer, QSIPrep, TractSeg, BundleSeg, scilpy, SynthSeg, GlioMODA, ...) keep their own licenses. FreeSurfer, for example, restricts commercial use. The material redistributed with the app, such as NiiVue, fonts and icons, is listed in `THIRD_PARTY_NOTICES.txt`. Contributions are welcome under [CONTRIBUTING.md](CONTRIBUTING.md).

## Acknowledgements and citations

<details>
<summary><sub>Show tool credits and citation links</sub></summary>

<sub>Meridian builds on the work of the teams below. When publishing, cite the tools, models and atlases you used. Record their versions and include the method-specific references from your QSIPrep and QSIRecon reports. Links lead to PubMed where available or to the authors’ citation instructions and software records.</sub>

<sub><strong>Import and preprocessing</strong></sub>

- <sub>**dcm2niix** — Li et al. (2016), [DICOM to NIfTI conversion](https://pubmed.ncbi.nlm.nih.gov/26945974/).</sub>
- <sub>**Dcm2Bids and BIDS** — Boré et al. (2023), [Dcm2Bids software](https://doi.org/10.5281/zenodo.8436509), and Gorgolewski et al. (2016), [Brain Imaging Data Structure](https://pubmed.ncbi.nlm.nih.gov/27326542/).</sub>
- <sub>**QSIPrep and QSIRecon** — Cieslak et al. (2021), [diffusion MRI preprocessing and reconstruction](https://pubmed.ncbi.nlm.nih.gov/34155395/). See also the [QSIRecon software record](https://doi.org/10.5281/zenodo.14193616).</sub>
- <sub>**TORTOISE** — Pierpaoli et al. (2010), ISMRM abstract 1597. See the [TORTOISE team’s method-specific citations](https://tortoise.nibib.nih.gov/).</sub>
- <sub>**FSL** — Jenkinson et al. (2012), [FSL](https://pubmed.ncbi.nlm.nih.gov/21979382/). For distortion and motion correction, cite [TOPUP](https://pubmed.ncbi.nlm.nih.gov/14568458/), [eddy](https://pubmed.ncbi.nlm.nih.gov/26481672/) or [Synb0-DisCo](https://pubmed.ncbi.nlm.nih.gov/31075422/) as applicable.</sub>
- <sub>**Denoising and Gibbs ringing correction** — Veraart et al. (2016), [MP-PCA](https://pubmed.ncbi.nlm.nih.gov/27523449/), Kellner et al. (2016), [local subvoxel shifts](https://pubmed.ncbi.nlm.nih.gov/26745823/), and Lee et al. (2021), [partial Fourier correction](https://pubmed.ncbi.nlm.nih.gov/34227142/).</sub>
- <sub>**ANTs** — Avants et al. (2011), [image registration](https://pubmed.ncbi.nlm.nih.gov/20851191/). For specific methods, see [SyN](https://pubmed.ncbi.nlm.nih.gov/17659998/) and [N4 bias correction](https://pubmed.ncbi.nlm.nih.gov/20378467/).</sub>
- <sub>**SynthStrip** — Hoopes et al. (2022), [skull stripping](https://pubmed.ncbi.nlm.nih.gov/35842095/). For paediatric scans, see [developmental SynthStrip](https://pubmed.ncbi.nlm.nih.gov/39371473/).</sub>

<sub><strong>Anatomy and lesions</strong></sub>

- <sub>**FreeSurfer** — Fischl (2012), [FreeSurfer](https://pubmed.ncbi.nlm.nih.gov/22248573/). Select additional references from the [FreeSurfer citation guide](https://surfer.nmr.mgh.harvard.edu/fswiki/FreeSurferMethodsCitation).</sub>
- <sub>**FastSurfer** — Henschel et al. (2020), [FastSurfer](https://pubmed.ncbi.nlm.nih.gov/32526386/). Cite the modules used, including [FastSurferVINN](https://pubmed.ncbi.nlm.nih.gov/35122967/), [CerebNet](https://pubmed.ncbi.nlm.nih.gov/36349595/) and [HypVINN](https://pubmed.ncbi.nlm.nih.gov/39574480/).</sub>
- <sub>**SynthSR** — Iglesias et al. (2021), [joint super-resolution and synthesis](https://pubmed.ncbi.nlm.nih.gov/34048902/), and Iglesias et al. (2023), [SynthSR](https://pubmed.ncbi.nlm.nih.gov/36724222/).</sub>
- <sub>**SynthSeg** — Billot et al. (2023), [contrast- and resolution-independent segmentation](https://pubmed.ncbi.nlm.nih.gov/36857946/). For cortical parcellation, automated quality control or robust segmentation, also cite [robust segmentation of clinical MRI](https://pubmed.ncbi.nlm.nih.gov/36802420/).</sub>
- <sub>**GlioMODA** — The authors request both Canisius et al. (2025), [GlioMODA](https://doi.org/10.1101/2025.11.12.25339968), and Kofler et al. (2025), [BrainLesion Suite](https://doi.org/10.48550/arXiv.2507.09036). Both are preprints. The underlying segmentation framework is [nnU-Net](https://pubmed.ncbi.nlm.nih.gov/33288961/).</sub>
- <sub>**FastSurfer-LIT** — Pollak et al. (2025), [lesion inpainting for whole-brain MRI segmentation](https://pubmed.ncbi.nlm.nih.gov/40109899/).</sub>

<sub><strong>Tractography and connectivity</strong></sub>

- <sub>**MRtrix3** — Tournier et al. (2019), [MRtrix3](https://pubmed.ncbi.nlm.nih.gov/31473352/). See the [command references](https://userdocs.mrtrix.org/en/latest/reference/commands/tckgen.html) for iFOD2 and cite [anatomically constrained tractography](https://pubmed.ncbi.nlm.nih.gov/22705374/) and [SIFT2](https://pubmed.ncbi.nlm.nih.gov/26163802/) when enabled.</sub>
- <sub>**MRtrix3Tissue** — Dhollander and Connelly (2016), [single-shell three-tissue CSD and response estimation references](https://3tissue.github.io/doc/ss3t-csd.html).</sub>
- <sub>**DSI Studio** — [DSI Studio platform](https://pubmed.ncbi.nlm.nih.gov/40707713/), [generalized q-sampling imaging](https://pubmed.ncbi.nlm.nih.gov/20304721/) and [population-averaged tract atlas](https://pubmed.ncbi.nlm.nih.gov/29758339/).</sub>
- <sub>**TractSeg** — Wasserthal et al., [tract segmentation](https://pubmed.ncbi.nlm.nih.gov/30086412/), [tract orientation mapping](https://arxiv.org/abs/1806.05580), [bundle-specific tracking](https://pubmed.ncbi.nlm.nih.gov/31542711/) and [tractometry](https://pubmed.ncbi.nlm.nih.gov/32369829/).</sub>
- <sub>**scilpy** — Credit the [Sherbrooke Connectivity Imaging Lab developers](https://github.com/scilus/scilpy) and report the version and commands used. For along-tract analysis, see [Cousineau et al. (2017)](https://pubmed.ncbi.nlm.nih.gov/28794981/).</sub>
- <sub>**BundleSeg** — St-Onge, Schilling and Rheault (2023), [white matter bundle segmentation](https://arxiv.org/abs/2308.10958) and [population average atlas](https://doi.org/10.5281/zenodo.10103446).</sub>
- <sub>**Anatomical labels** — [Desikan–Killiany](https://pubmed.ncbi.nlm.nih.gov/16530430/) and [Desikan–Killiany–Tourville](https://pubmed.ncbi.nlm.nih.gov/23227001/).</sub>
- <sub>**Connectivity atlases** — Cite the selected parcellation from [AtlasPack](https://github.com/PennLINC/AtlasPack). The 4S family combines [Schaefer cortical parcels](https://pubmed.ncbi.nlm.nih.gov/28981612/) with non-cortical regions documented in each atlas’s metadata. Other choices include [Brainnetome](https://pubmed.ncbi.nlm.nih.gov/27230218/), [AICHA](https://pubmed.ncbi.nlm.nih.gov/26213217/), [Gordon](https://pubmed.ncbi.nlm.nih.gov/25316338/) and [AAL](https://pubmed.ncbi.nlm.nih.gov/11771995/).</sub>

<sub><strong>Visualisation and supporting software</strong></sub>

- <sub>**NiiVue** — [NiiVue software and contributors](https://doi.org/10.5281/zenodo.5786269).</sub>
- <sub>**nii2mesh** — Rorden et al. (2024), [niimath and fslmaths](https://pubmed.ncbi.nlm.nih.gov/39268148/), the [citation requested by the project](https://github.com/neurolabusc/nii2mesh#citation).</sub>
- <sub>**Image processing and numerical computing** — [NiBabel release citations](https://github.com/nipy/nibabel#citing-nibabel), [SimpleITK](https://pubmed.ncbi.nlm.nih.gov/29181613/), [NumPy](https://pubmed.ncbi.nlm.nih.gov/32939066/), [SciPy](https://pubmed.ncbi.nlm.nih.gov/32015543/) and [Pillow](https://python-pillow.org/).</sub>
- <sub>**Application and runtime** — Thanks to the developers of [Electron](https://www.electronjs.org/), [React](https://react.dev/), [FastAPI](https://fastapi.tiangolo.com/), [Uvicorn](https://www.uvicorn.org/), [uv](https://docs.astral.sh/uv/), [Docker](https://www.docker.com/), [TensorFlow](https://www.tensorflow.org/about/bib), [Keras](https://keras.io/getting_started/faq/) and [PyTorch](https://pytorch.org/). See [third-party notices](THIRD_PARTY_NOTICES.txt) for bundled assets and licence credits.</sub>

<sub><strong>People</strong></sub>

- <sub>**Valeria Di Caro**, University of Verona. With thanks for her patience, software testing and support.</sub>

</details>
