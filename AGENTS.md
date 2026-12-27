# AGENTS.md

Guide for coding agents working in this repo. It covers only what the code does not tell you. Read the code for everything else.

Meridian is a desktop app for neurosurgical planning. An Electron + React UI (`frontend/`) sits over a FastAPI backend (`backend/app/`). The backend drives neuroimaging tools: QSIPrep 26.2.0 and QSIRecon 1.0.1 in Docker, MRtrix3, ANTs, FreeSurfer, SynthSeg, TractSeg, scilpy, GlioMODA and LIT. The GitHub repo is `filipposinosi/Meridian`, which is also the updater and electron-builder publish target.

## Commands

```bash
# setup (repo root). The dev launcher uses the repo-root .venv first, then backend/.venv.
python3.12 -m venv .venv && .venv/bin/pip install -e "backend[dev]"
cd frontend && npm install

# run backend + Vite + Electron. This sets MERIDIAN_DEV=1; NODE_ENV alone does not enable dev mode.
cd frontend && npm run dev:desktop

# backend (from backend/)
pytest                                   # whole suite, about 30 s, fine to run
pytest tests/test_dependency_install.py  # one file
pytest -k synthseg                       # by name
ruff check app tests
mypy                                     # files listed in backend/pyproject.toml [tool.mypy]

# frontend (from frontend/)
npx tsc --noEmit
npx vitest run src/path/to/file.test.ts  # run the files you touched, not the whole suite
npm run test:desktop                     # Electron main process (node --test)
npm run check:locales                    # must report 0 critical issues, CI fails otherwise
```

Do not run these locally. Leave them to CI unless the user asks:

- `npm run test:render`, `test:render:update`: the NiiVue golden images.
- `npm run test:e2e`, or any other GUI test. They steal window focus. If you really need one, use at most one hidden Electron instance.
- `test:render:gpu`, `bench:render`: they need a real GPU and an explicit `--project`.
- QSIPrep, QSIRecon or FastSurfer containers. A single run takes hours. To check a Docker command, test the argv it builds, or run a one-off `python -c` inside the image.

When you report work as done, include the command you ran and its output.

More detail:

- `docs/development.md`: state directories, `MERIDIAN_*` overrides, the test library.
- `docs/distribution.md`: releases, signing, first-run provisioning.

## Layout you cannot infer

- Subject data lives outside the repo, in a library folder. In dev that is the parent of the checkout, `../<subject>/`.
  - BIDS input goes in `sub-<id>/{anat,dwi}`.
  - Everything Meridian writes goes under `processed/`: `preprocessing`, `tracts`, `segmentations`, `connectivity`, `transformations`, `skullstrip`, and so on.
  - `SubjectPaths` (`core.py`) resolves every one of these paths. Do not build `processed/...` paths by hand.
- Connectivity and tractometry are on-demand routes, not pipeline modules.
  - Connectivity matrices come from a tractogram plus an atlas, through `/subjects/{id}/connectivity/matrix/...`.
  - Space registration is `POST /subjects/{id}/register-file`.
  - ANTs affines are cached in `processed/transformations/`, and a per-pair lock stops duplicate runs.
  - Layers are registered onto `SubjectPaths.display_reference`: the QSIPrep T1w if it exists, otherwise its skull-stripped copy.
- The optional-dependency registry is in `core.py`: search for `"synthseg": {`. The related code:
  - Installers: `services/dependency_install.py`.
  - Uninstall: `services/dependency_uninstall.py`.
  - Managed paths: `services/tool_paths.py`.
  - Patched upstream files: `backend/app/patches/`.
- Viewer work: before you change anything in `frontend/src/features/viewer/` or `frontend/src/lib/cine*`, read `frontend/src/features/viewer/AGENTS.md`. It covers NiiVue, render looks, glass surfaces, depth, resection and the endoscope.

## Rules

- **Subprocesses.** Pass argv lists, never shell strings. Check every CLI flag against the pinned tool version.
- **Docker binary.** For Docker argv[0], call `docker_exe()` (`dependency_install.py`). A GUI-launched app has no Homebrew or Docker Desktop on its `PATH`.
- **i18n.**
  - Every UI string goes through `react-i18next`.
  - Add each new key to all five locales (`en`, `es`, `it`, `pt`, `zh`) in `frontend/src/locales/`.
  - The locale checker only counts bare `t('…')` / `i18n.t('…')` calls.
- **Module UI.** The UI is generated from each module's Python spec, so changing a module's choices or inputs changes the frontend.
- **Module parameters.** They are declared as `ParamSpec` in `backend/app/modules/params/<module>.py`.
  - Executors call `resolve_params(module, opts, load_module_defaults(module))`. The merge order is factory defaults ← `settings.modules[m]` ← the run's values.
  - Type errors return 422 at `/run`, `/multi-run`, `/pipelines` and on settings writes.
  - Defaults must reproduce the previous command exactly. Zero-diff argv tests guard this. Change a default only when the user asks.
  - Call `mark_params_incomplete(out_dir)` before a run and `write_params_sidecar` after a successful one.
  - Skip existing outputs only when `read_params_hash` matches. The hash ignores hidden params and those with `affects_output=False`.
  - Labels live at `options.params.<module>.<name>.label|help` and `options.paramsGroups.<group>`, in all five locales.
- **Logs.** Runs stream to a temp file, and the frontend polls `/logs/{run_id}`. Never buffer large tool output in memory.
- **Deletion.** `DELETE /subjects/{id}/nifti-file` only works under `processed/` or `derivatives/`. Raw BIDS data is never deletable.
- **Dependency uninstall.** It removes only what Meridian manages: the venv, the clone, the registry's `uninstall_images` and the config keys. It refuses host installs such as Docker Desktop, FreeSurfer and DSI Studio, and it refuses while anything is running.
- **File lookups.** `/subjects/{id}/nifti-tree` is the canonical file search. For tract lists use `/subjects/{id}/tract-files`, because a full tree scan slows the viewer's first load.

## Gotchas

- **NiiVue is pinned at 0.69.0.** Shader patches anchor on its GLSL source (`buildCineFragment` REQUIRED_SOURCE, `viewerDepth.ts`). If the source drifts, the patch must throw rather than compile a wrong program. Re-check the anchors on any bump.
- **QSIPrep 26.2.0.**
  - TORTOISE is the head-motion default.
  - Without fieldmaps, SDC uses Synb0-DISCO + TOPUP.
  - The FreeSurfer license is mounted read-only when one is configured.
  - Patch2Self is blocked because it corrupts volumes (upstream bug #1213).
- **PyBIDS truncates subject IDs at the first non-alphanumeric character.** For example, `sub-subj-001` becomes `subj`. Those subjects get a normalized BIDS copy, and only purely alphanumeric IDs are mounted directly (`_bids_mounts`).
- **SynthSeg and SynthSR share one `ml` venv.**
  - Installs into it are serialised by `_env_lock`.
  - The upstream `requirements.txt` pins TF 2.0-era wheels that do not build on Python 3.11, so `_install_git` installs `patches/synth*_requirements.txt` plus tensorflow 2.12 instead.
- **SynthSeg 2.0 weights are not in git.** They are copied from `<state>/tools/synthseg_models` or `$FREESURFER_HOME/models`. If either core weight is missing, the installer fetches the SHA-256-pinned MIT archive from SynthSeg issue #114. Stub `_download` in offline tests.
- **Zenodo dropped `links["archive"]`.** gliomoda 0.0.4 breaks on this, so `GLIOMODA_ZENODO_SHIM` (`modules/lesion_segmentation.py`) downloads the record's files one by one. Keep the shim until upstream fixes it.
- **Linux torch.** PyPI's wheel targets the newest CUDA. `_pip_install` sets `UV_TORCH_BACKEND=auto` so the wheel matches the driver.
- **Managed paths.**
  - Tools and venvs live in the state directory: `~/Library/Application Support/Meridian[-dev]` or `~/.local/share/meridian[-dev]`.
  - A checkout's `tools/` and `.virtualenvs/` are read-only fallbacks. Packaged builds have neither.
  - Test install paths with a temporary `MERIDIAN_STATE_ROOT`.
- **Docker images are linux/amd64.** On Apple Silicon they run under Rosetta emulation.
- **Docker Desktop on macOS** is installed from the official DMG (`_install_docker_mac`, `hdiutil attach -noverify`), never from Homebrew.
- **SynthStrip** runs as the `freesurfer/synthstrip:1.8` container, one at a time. It writes `processed/skullstrip/<base>_desc-brain(mask).nii.gz`, and the result is reused while it is newer than the source.
- **macOS builds** are ad-hoc signed. Users clear quarantine once, and updates are announced in the app, not auto-installed.
- **Releases.** The versions in `frontend/package.json` and `backend/pyproject.toml` must match each other and the `v<version>` tag.
