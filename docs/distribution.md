# Distribution (maintainers)

User install steps live in [install.md](install.md). This page covers how releases are built.

## Cut a release

```sh
# versions in frontend/package.json and backend/pyproject.toml must equal the tag
git tag v0.4.0 && git push origin v0.4.0
```

`.github/workflows/release.yml`: verify version → backend + frontend tests → build → smoke-test → **publish** the GitHub Release (not a draft, so electron-updater sees it immediately). A manual run defaults to a dry run. For an unpublished test build, run `gh workflow run release.yml --ref main -f draft=true`. This stages installers directly in a draft, then smoke-tests those files without using Actions artifact storage. Wait for all jobs to pass before testing. A retry can replace assets only in a draft for the same commit.

| Artifact | Built on | Smoke-tested on |
|---|---|---|
| macOS arm64 `dmg` + `zip` (ad-hoc signed) | macos-15 | macOS 15, 26, 27 (`xcode-27` runner) |
| Linux x64 `deb` + `AppImage` | ubuntu-22.04 (oldest glibc) | Ubuntu 22.04, 24.04 |
| `meridian-offline-<version>-<platform>-<arch>.tar.gz` | same runners | offline smoke on both OSes |

`--smoke-test` boots the installed package in a temp state dir: provisions the runtime, checks `/api/health`, checks tokenless requests get 403, loads the renderer and makes an authenticated API call.

## Signing

None. There is no Apple Developer ID, so macOS builds are ad-hoc signed. Consequences: users clear quarantine once (README), and macOS updates are announced in-app with a link instead of installed automatically. Linux updates install in place.

## What ships

Electron + web UI (`dist/`) + backend sources, `config/` (LUT, dcm2bids, eddy, fs defaults), `recon/`, `LICENSE`, `ATTRIBUTION.txt` and `THIRD_PARTY_NOTICES.txt` as `extraResources`. Never shipped: tests, caches, local DBs/logs, FreeSurfer licenses. Verify:

```sh
find Meridian.app/Contents/Resources/{backend,config,recon} -iname '*license*'   # must print nothing
```

## First-run provisioning

On first launch `frontend/electron/setup-runtime.cjs` installs into the user state dir (`~/Library/Application Support/Meridian`, `~/.local/share/meridian`):

1. CPython 3.12 (python-build-standalone, pinned + sha256-verified)
2. venv in `runtime/venv`, then `pip install` of the bundled backend
3. `runtime/setup-receipt.json` on success (records the app version, CPython/PBS pins and a hash of `backend/pyproject.toml`); later launches skip setup unless the pins or the hash changed, in which case setup runs again

Offline: if an offline bundle is found (`MERIDIAN_OFFLINE_BUNDLE`, `<state>/offline/`, next to the app, or `~/Downloads`; a file found next to the app or in Downloads is only used after the user confirms in a dialog, once per file per launch) the tarball and wheels come from it (`pip --no-index`). After setup, the renderer shows the dependency setup wizard once (`general.setupWizardCompleted` in settings).

Packaged backend: `python -m uvicorn app.main:app` on a free loopback port, guarded by a per-launch loopback token. Dev mode (`npm run dev:desktop`) uses port 8000 and your checkout's Python.

## Host prerequisites (never bundled)

Docker (QSIPrep/QSIRecon/LIT), MRtrix3, ANTs, FreeSurfer, DSI Studio, nii2mesh (3D glass surfaces and mesh export), and `git` (Xcode Command Line Tools on macOS) for the git-based installers. MRtrix3, ANTs, DSI Studio and nii2mesh are host binaries Meridian cannot install for you. Status and install guidance: `GET /api/dependencies` (Settings → Dependencies, setup wizard).
