export interface ElectronAPI {
  selectFolder: () => Promise<string | null>;
  selectLibraryFolder: () => Promise<string | null>;
  selectFile: () => Promise<string | null>;
  selectImport: (opts: { kind: 'layer' | 'tract' | 'mesh' | 'dicom' }) => Promise<string[]>;
  showLogs: () => Promise<string>;
  copyDiagnostics: () => Promise<boolean>;
  getLoopbackToken: () => Promise<string | null>;
  /** Dependency keys picked in the first-run setup window (read once, in install order). */
  takePendingDependencies?: () => Promise<string[]>;
}

declare global {
  interface Window {
    electron?: ElectronAPI;
  }
}
