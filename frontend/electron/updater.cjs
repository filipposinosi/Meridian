// Auto-update (electron-updater, GitHub provider: filipposinosi/Meridian).
//
// - Linux (AppImage and deb): download in the background, then prompt
//   "restart now / later".
// - macOS: Squirrel.Mac refuses to apply updates to an app that is not signed
//   with a real identity. While the build is unsigned/ad-hoc we only announce
//   the update and open the release page; once the app carries a Developer ID
//   signature (or MERIDIAN_AUTO_INSTALL=1) the full download+install path is
//   used instead. Dialogs are native, so no renderer/i18n surface is needed.
const { app, dialog, shell } = require('electron');
const { spawnSync } = require('child_process');
const path = require('path');

const RELEASES_URL = 'https://github.com/filipposinosi/Meridian/releases';

const STRINGS = {
  en: { ready: (v) => `Update v${v} ready`, readyDetail: 'Restart Meridian now to install it, or it will be installed the next time you quit.', restart: 'Restart now', later: 'Later', avail: (v) => `Update v${v} available`, availDetail: 'A new version of Meridian is available. Open the release page to download it.', open: 'Open release page' },
  es: { ready: (v) => `Actualización v${v} lista`, readyDetail: 'Reinicia Meridian ahora para instalarla, o se instalará la próxima vez que cierres la aplicación.', restart: 'Reiniciar ahora', later: 'Más tarde', avail: (v) => `Actualización v${v} disponible`, availDetail: 'Hay una nueva versión de Meridian. Abre la página de la versión para descargarla.', open: 'Abrir página de la versión' },
  it: { ready: (v) => `Aggiornamento v${v} pronto`, readyDetail: 'Riavvia Meridian ora per installarlo, oppure verrà installato alla prossima chiusura.', restart: 'Riavvia ora', later: 'Più tardi', avail: (v) => `Aggiornamento v${v} disponibile`, availDetail: 'È disponibile una nuova versione di Meridian. Apri la pagina della release per scaricarla.', open: 'Apri la pagina della release' },
  pt: { ready: (v) => `Atualização v${v} pronta`, readyDetail: 'Reinicie o Meridian agora para instalá-la, ou ela será instalada na próxima vez que você sair.', restart: 'Reiniciar agora', later: 'Mais tarde', avail: (v) => `Atualização v${v} disponível`, availDetail: 'Há uma nova versão do Meridian. Abra a página da versão para baixá-la.', open: 'Abrir página da versão' },
  zh: { ready: (v) => `更新 v${v} 已就绪`, readyDetail: '立即重启 Meridian 以安装更新，否则将在下次退出时安装。', restart: '立即重启', later: '稍后', avail: (v) => `有可用更新 v${v}`, availDetail: 'Meridian 有新版本。请打开发布页面下载。', open: '打开发布页面' },
};

function strings() {
  const lang = String(app.getLocale() || 'en').toLowerCase().split('-')[0];
  return STRINGS[lang] || STRINGS.en;
}

/** True when the running macOS app has a real (non ad-hoc) code signature. */
function isMacAppSigned() {
  if (process.env.MERIDIAN_AUTO_INSTALL === '1') return true;
  if (process.platform !== 'darwin') return false;
  try {
    const appBundle = path.resolve(process.execPath, '..', '..', '..');
    const out = spawnSync('codesign', ['-dvv', appBundle], { encoding: 'utf8' });
    const text = `${out.stdout || ''}${out.stderr || ''}`;
    return /Authority=Developer ID Application/.test(text) && !/Signature=adhoc/.test(text);
  } catch (_error) {
    return false;
  }
}

let installStarted = false;

/**
 * Run the app's normal shutdown (kill backend/children) and only then call
 * quitAndInstall(), exactly once. `prepare` must not exit the process and must
 * leave the app's before-quit handler in pass-through state; otherwise the
 * quit that quitAndInstall triggers is swallowed and the update never applies.
 */
async function installUpdate({ autoUpdater, prepare, log = () => {} }) {
  if (installStarted) return false;
  installStarted = true;
  try {
    await prepare();
  } catch (error) {
    log(`Pre-install shutdown error: ${error?.message || error}`);
  }
  autoUpdater.quitAndInstall();
  return true;
}

function initAutoUpdater({ getWindow, log, enabled, prepareForInstall = async () => {} }) {
  if (!enabled) {
    log('Auto-update disabled for this run.');
    return;
  }
  let autoUpdater;
  try {
    ({ autoUpdater } = require('electron-updater'));
  } catch (error) {
    log(`electron-updater unavailable: ${error.message}`);
    return;
  }
  const canInstall = process.platform === 'linux' || isMacAppSigned();
  autoUpdater.autoDownload = canInstall;
  autoUpdater.autoInstallOnAppQuit = canInstall;
  autoUpdater.logger = { info: (m) => log(`updater: ${m}`), warn: (m) => log(`updater: ${m}`), error: (m) => log(`updater: ${m}`), debug: () => {} };

  autoUpdater.on('error', (error) => log(`Update check failed: ${error?.message || error}`));

  if (canInstall) {
    autoUpdater.on('update-downloaded', async (info) => {
      const t = strings();
      const { response } = await showMessageBoxSafe(dialog, getWindow(), {
        type: 'info', message: t.ready(info.version), detail: t.readyDetail,
        buttons: [t.restart, t.later], defaultId: 0, cancelId: 1,
      });
      if (response === 0) {
        app.isQuitting = true;
        await installUpdate({ autoUpdater, prepare: prepareForInstall, log });
      }
    });
  } else {
    autoUpdater.on('update-available', async (info) => {
      const t = strings();
      const { response } = await showMessageBoxSafe(dialog, getWindow(), {
        type: 'info', message: t.avail(info.version), detail: t.availDetail,
        buttons: [t.open, t.later], defaultId: 0, cancelId: 1,
      });
      if (response === 0) {
        shell.openExternal(`${RELEASES_URL}/tag/v${info.version}`);
      }
    });
  }

  autoUpdater.checkForUpdates().catch((error) => log(`Update check error: ${error.message}`));
}

/** Electron throws on a non-window first argument: use the parentless form without a live window. */
function showMessageBoxSafe(dialog, parent, options) {
  return parent && !(typeof parent.isDestroyed === 'function' && parent.isDestroyed())
    ? dialog.showMessageBox(parent, options)
    : dialog.showMessageBox(options);
}

module.exports = { showMessageBoxSafe, initAutoUpdater, installUpdate, isMacAppSigned, _resetInstallForTest: () => { installStarted = false; } };
