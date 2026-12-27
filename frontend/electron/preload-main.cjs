const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electron', {
  selectFolder: async () => {
    const result = await ipcRenderer.invoke('dialog:selectFolder');
    return result;
  },
  selectLibraryFolder: () => ipcRenderer.invoke('dialog:selectLibraryFolder'),
  selectFile: () => ipcRenderer.invoke('dialog:selectFile'),
  selectImport: (opts) => ipcRenderer.invoke('dialog:selectImport', opts),
  showLogs: () => ipcRenderer.invoke('app:showLogs'),
  copyDiagnostics: () => ipcRenderer.invoke('app:copyDiagnostics'),
  getLoopbackToken: () => ipcRenderer.invoke('app:getLoopbackToken'),
  takePendingDependencies: () => ipcRenderer.invoke('app:takePendingDependencies')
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
