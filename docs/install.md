# Installing Meridian

The short version is in the [README](../README.md#install). This page has the details for each platform.

Download from [Releases](https://github.com/filipposinosi/Meridian/releases/latest).

## macOS

1. Open `Meridian-<version>-arm64.dmg` and drag **Meridian** to Applications.
2. The app is not notarized. Clear the quarantine flag once, before the first launch:
   ```bash
   xattr -dr com.apple.quarantine /Applications/Meridian.app
   ```
   Or open the app once, click **Done** when macOS blocks it, then go to System Settings → Privacy & Security → **Open Anyway**. Right-click → Open no longer gets past this check on macOS 15 and later.
3. **Folder access.** When macOS asks whether Meridian may access Documents, Desktop or Downloads, click **Allow**. The default library is `~/Documents/Meridian`. If you clicked Don't Allow, or your data is on an external or network drive: System Settings → Privacy & Security → **Files and Folders** (or **Full Disk Access**) → enable Meridian, then restart it.
4. **Docker Desktop** (needed for QSIPrep, QSIRecon, FastSurfer, LIT and SynthStrip; install it from the setup wizard or docker.com, not Homebrew):
   - Settings → General: keep **Use Rosetta for x86_64/amd64 emulation** on. The tool images are amd64.
   - Settings → Resources: give Docker most of your RAM and CPUs. QSIPrep and FastSurfer fail with too little memory.
   - If your library is outside `/Users` or `/Volumes`, add it under Settings → Resources → **File sharing**.

## Ubuntu

```bash
sudo apt install ./meridian_<version>_amd64.deb   # recommended
meridian
```

Or use the AppImage:

```bash
chmod +x Meridian-<version>.AppImage && ./Meridian-<version>.AppImage
# no FUSE? sudo apt install libfuse2, or add --appimage-extract-and-run
```

For Docker tools without `sudo`, add yourself to the `docker` group (`sudo usermod -aG docker $USER`, then log in again). GPU acceleration needs an NVIDIA driver and the NVIDIA Container Toolkit. Meridian picks PyTorch builds that match your driver.

## First launch

1. **Runtime setup** (one time, about 5 minutes): Meridian downloads Python 3.12 and its backend into your user folder. It needs no admin rights.
2. **Setup wizard**: installs Docker and FreeSurfer step by step and the optional modules (SynthStrip, TractSeg, scilpy, GlioMODA, SynthSeg/SynthSR, LIT). Every step can be skipped. MRtrix3, ANTs, DSI Studio and nii2mesh are host binaries that Meridian only detects: install them yourself (Settings → Dependencies shows how) and make sure they are on your `PATH`. The git-based modules need `git` (on macOS, the Xcode Command Line Tools: `xcode-select --install`). Rerun it any time from Settings → Dependencies.

The FreeSurfer license is never bundled. Get one free at <https://surfer.nmr.mgh.harvard.edu/registration.html> and select it in the wizard or in Settings → General.

**SynthSeg 2.0 models.** Meridian reuses weights in the SynthSeg checkout, `<state>/tools/synthseg_models/` or FreeSurfer 7.4+’s `models/` folder. If the segmentation or parcellation weights are missing, it downloads and verifies [Benjamin Billot’s MIT archive](https://github.com/BBillot/SynthSeg/issues/114#issuecomment-3542056924). FreeSurfer is optional for this step.

For offline setup or a blocked download, unzip that archive and copy the four `.h5` files from `SynthSeg_models/` directly into `<state>/tools/synthseg_models/`. For a packaged installation, `<state>` is `~/Library/Application Support/Meridian` on macOS or `~/.local/share/meridian` on Linux. Retry the SynthSeg installation under **Settings → Dependencies**. The files cover segmentation, parcellation, robust mode and quality control.

## Offline install

1. On a machine with internet, download `meridian-offline-<version>-darwin-arm64.tar.gz` or `meridian-offline-<version>-linux-x64.tar.gz` from the same release.
2. On the offline machine, put the file in `~/Downloads` or next to the app (`Meridian.app`, the AppImage, or `/opt/Meridian`). The first launch finds it and asks you to confirm. Answer No to use online setup instead.
3. If setup has already failed, click **Use offline bundle…** in the setup window.

The bundle version must match the app's. It covers the core app and DICOM import. Any optional extra it does not contain is skipped automatically. Optional modules and Docker images need a connection later. To move Docker images, use `docker save` / `docker load` from another machine.

## Updates

- **Linux:** updates download in the background and apply on restart.
- **macOS:** the app tells you when a new version exists and opens the release page. Install it the same way as the first time, including the `xattr` step.

## Uninstall

- **One dependency:** Settings → Dependencies → **Uninstall**. This removes only what Meridian installed. Remove Docker Desktop, FreeSurfer and DSI Studio the usual way for your OS.
- **The app:** delete `/Applications/Meridian.app` or run `sudo apt remove meridian`.
- **User data, for a clean slate:** delete `~/Library/Application Support/Meridian` (macOS) or `~/.local/share/meridian` (Linux). It holds the runtime, tools, settings and logs. Your subject data is never touched.

## Troubleshooting

- **Logs:** Help → **Open Logs Folder** (`Cmd/Ctrl+Shift+L`). `setup.log` covers first-run setup, `backend.log` processing, and `desktop.log` the app. Help → **Copy Diagnostics** collects versions and recent log lines for bug reports.
- **"Operation not permitted" on macOS:** grant folder access (macOS step 3 above).
- **Docker install fails on macOS:** install Docker Desktop from <https://docs.docker.com/desktop/setup/install/mac-install/>, start it once, then click Retry in Settings → Dependencies.

