# Development

Release targets: Apple Silicon macOS 14+ and Ubuntu 22.04/24.04 x86_64. Packaging and releases: [distribution.md](distribution.md).

## Run in development

From `frontend/`:

```sh
npm install
npm run dev:desktop      # alias of electron:dev: backend + Vite + Electron
```

Dev mode requires `MERIDIAN_DEV=1` (set by `electron:dev`); `NODE_ENV` alone does not enable it, and a packaged app always ignores it. Dev uses the source `.venv` Python (`electron/python-path.cjs`), not the first-run runtime, and installs no scientific tools automatically.

Manual backend and frontend, two terminals:

```sh
# repo root
MERIDIAN_DEV=1 .venv/bin/python -m uvicorn app.main:app --app-dir backend --host 127.0.0.1 --port 8000 --reload
# frontend/
npm run dev              # Vite on :5173, proxies /api to the backend
```

Vite's proxy target is `MERIDIAN_API_URL` (full URL) or `MERIDIAN_BACKEND_PORT` (port only), default `http://localhost:8000`. Other frontend scripts: `npm run build`, `npm run electron:build`, `npm run smoke` (headless packaged-app check, see distribution.md).

## State directories

Resolved by `backend/app/paths.py` (backend) and `frontend/electron/runtime-config.cjs` (Electron); neither creates directories on lookup.

| Platform | Release state | Development state |
| --- | --- | --- |
| macOS | `~/Library/Application Support/Meridian/` | `.../Meridian-dev/` |
| Linux | `$XDG_DATA_HOME/meridian/` if absolute, else `~/.local/share/meridian/` | `.../meridian-dev/` |

Contents of the state directory:

| Path | Purpose |
| --- | --- |
| `settings.json` | Settings and saved pipelines (`services/settings.py`) |
| `library.json` | Staged library root, `{schema_version: 1, root}`; read at backend startup |
| `logs/` | Electron, setup and backend logs; `logs/runs/` holds run logs |
| `runtime/` | Packaged builds only: first-run Python 3.12 (`python/`, `venv/`, `setup-receipt.json`) |
| `offline/` | Extracted offline bundle, if one was used |
| `tools/` | Managed scientific tools |
| `.virtualenvs/` | Managed Python environments |

In a source checkout the legacy `config/settings.json` is read if `settings.json` does not exist yet, and `tools/` and `.virtualenvs/` in the checkout are read-only fallbacks (`services/tool_paths.py`); packaged builds have no fallbacks. The first settings write goes to the state directory and leaves the legacy file alone. Malformed state files raise errors and are never silently overwritten (`services/persistence.py`).

## Environment overrides

Paths must be absolute.

| Variable | Effect |
| --- | --- |
| `MERIDIAN_STATE_ROOT` | Replaces the state directory (isolates tests) |
| `MERIDIAN_DATA_ROOT` | Fixes the active library for the session; Settings shows it and disables library selection |
| `MERIDIAN_RESOURCE_ROOT` | Location of application resources (`config/`, `recon/`); set by the launcher for packaged builds |
| `MERIDIAN_PACKAGED=1` | Packaged behaviour (set by the launcher; frozen Python implies it) |
| `MERIDIAN_DEV=1` | Development mode (ignored when packaged) |
| `MERIDIAN_API_URL`, `MERIDIAN_BACKEND_PORT` | Vite proxy target; Electron uses the port to pick the backend port |
| `MERIDIAN_E2E=1`, `MERIDIAN_SMOKE_TEST=1` | Headless windows for Playwright and the smoke test |
| `MERIDIAN_OFFLINE_BUNDLE`, `MERIDIAN_DOWNLOAD_CACHE`, `MERIDIAN_PBS_BASE_URL`, `MERIDIAN_SETUP_CAPTURE` | First-run setup test hooks (the last three only honoured by unpackaged builds) |
| `MERIDIAN_DISABLE_UPDATE=1` | Disables the auto-updater |

The launcher also gives the backend a per-launch `MERIDIAN_LOOPBACK_TOKEN`; requests without it get 403 and it is scrubbed from logs.

## Library

One library is active per backend process. The default is the parent of the repo in a source checkout and `~/Documents/Meridian` in a packaged app (not created automatically; if missing the API returns a 503 `library_unavailable` until a folder is chosen in Settings). Precedence: `MERIDIAN_DATA_ROOT`, then `library.json`, then the default.

**Settings → Library & Storage** (`LibrarySettings.tsx`, `GET`/`PUT /api/library`, native folder picker via `dialog:selectLibraryFolder` in Electron, plain path entry in a browser) stages a folder in `library.json`. The folder must exist, be readable and writable, and lie outside the app resources and state directories. The change applies after a Meridian restart; the running process and its jobs keep the old library, and entering the active path again cancels a pending change. Subjects are not moved or copied, and longitudinal `.meridian/patients` records stay with their library. An unavailable library is kept selected, never replaced by a fallback.

## Module boundaries

- `backend/app/paths.py`: application paths (`APP_PATHS`).
- `backend/app/services/persistence.py`: atomic JSON writes, explicit state-file errors.
- `backend/app/services/settings.py`, `library.py`, `tool_paths.py`: settings store, active library and staged selection, managed tool and environment locations.
- `backend/app/routes/`: one router per domain (`settings`, `pipelines`, `library`, `subjects`, `runs`, `tracts_rois`, `segmentation`, and so on), registered in `main.py`.
- `backend/tests/route_contract.json`: snapshot of every route (method, path, parameters, response model; 120 routes), checked by `test_route_contract.py`. Regenerate with `route_contract_gen.py` after intentional API changes.
- `frontend/electron/runtime-config.cjs`: dev/release mode and state directory.
- `frontend/electron/setup-runtime.cjs`: first-run Python runtime provisioning for packaged builds.
- `frontend/src/features/settings/LibrarySettings.tsx`: library UI.

`core.DATA_ROOT` is fixed for the backend's lifetime; library switching always goes through a restart.

## Tests

```sh
# backend/   (CI also enforces a coverage floor, ruff and mypy)
python -m pytest tests/
ruff check app/ tests/
mypy

# frontend/
npm test                 # vitest (test:coverage for coverage)
npm run test:desktop     # node:test for Electron runtime-config, setup, diagnostics, updater
npm run check:locales    # all five locales have the same keys
npx tsc --noEmit
npm run test:e2e         # Playwright against a headless Electron
npm run test:render      # 3D render goldens (SwiftShader); test:render:update to regenerate
npm run test:render:gpu  # opt-in real GPU
npm run bench:render     # opt-in real GPU benchmark
```

Backend fixtures isolate settings, logs and library configuration through `MERIDIAN_STATE_ROOT`. CI (`.github/workflows/ci.yml`) runs these plus a frontend build and e2e on macOS and Ubuntu. Never run GUI tests that steal focus locally; rely on CI or a single hidden Electron instance.

Standalone SynthStrip checks `nvidia-smi --query-gpu=uuid --format=csv,noheader` before running. A successful, nonempty result selects `freesurfer/synthstrip:1.8-gpu`, Docker `--gpus all`, and SynthStrip `--gpu`; otherwise it uses the CPU image. Docker downloads the GPU image on first use. GPU execution requires Docker's NVIDIA Container Toolkit configuration; a detected host GPU alone does not establish container access. The job log records the selected image. Uninstalling SynthStrip removes both image variants.

SynthStrip queries Docker's security options before selecting the container user. Rootless Docker uses container `0:0` (mapped to the daemon owner's unprivileged host identity); standard Docker uses the current host UID/GID. Before inference, Meridian tests host output writes and container input/output access using the same mounts and user. These probes preserve existing output contents and do not change ownership or permissions. Rootful Docker with user namespace remapping or restricted file sharing may still reject access; Meridian reports this before running the model.
