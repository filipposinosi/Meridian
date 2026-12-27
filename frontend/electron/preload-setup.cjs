const { contextBridge, ipcRenderer } = require('electron');

// First-run setup channel. The setup window is the only renderer that uses
// it; the main window never sends or receives these events.
contextBridge.exposeInMainWorld('setup', {
  onEvent: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('setup:event', listener);
  },
  getItems: () => ipcRenderer.invoke('setup:getItems'),
  bundleUntick: (bundleId, selectedBundleIds) => ipcRenderer.invoke('setup:bundleUntick', bundleId, selectedBundleIds),
  begin: (selectedIds) => ipcRenderer.invoke('setup:begin', selectedIds),
  retry: () => ipcRenderer.invoke('setup:retry'),
  useOfflineBundle: () => ipcRenderer.invoke('setup:useOfflineBundle'),
  getStrings: () => ipcRenderer.invoke('setup:getStrings'),
  showLogs: () => ipcRenderer.invoke('setup:showLogs'),
  quit: () => ipcRenderer.invoke('setup:quit')
});

// Forward uncaught renderer errors to the main-process log ([renderer] tag).
const reportRendererError = (message) => {
  try { ipcRenderer.send('app:rendererError', String(message).slice(0, 4000)); } catch (_e) { /* ignore */ }
};
window.addEventListener('error', (e) => {
  reportRendererError(`Uncaught ${e.message} (${String(e.filename || '').split('?')[0]}:${e.lineno}:${e.colno})${e.error?.stack ? `\n${e.error.stack}` : ''}`);
});
window.addEventListener('unhandledrejection', (e) => {
  const r = e.reason;
  reportRendererError(`Unhandled rejection: ${r?.stack || r?.message || r}`);
});
