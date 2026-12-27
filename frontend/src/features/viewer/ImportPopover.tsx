import React, { useRef, useState } from 'react';
import axios from 'axios';
import { Icon } from '@iconify/react/offline';
import { Popover } from '../../components/ui';
import { useTranslation } from '../../locales/useTranslation';
import { API_BASE as API, getApiErrorMessage } from '../../lib/apiBase';
import './ImportPopover.css';

export type ImportKind = 'layer' | 'tract' | 'mesh' | 'dicom';
export interface ImportedItem { path: string; kind: ImportKind }
interface ImportError { path: string; error: string }

export const IMPORT_OPTIONS: { kind: ImportKind; icon: string; exts: string; accept: string }[] = [
  { kind: 'layer', icon: 'solar:layers-minimalistic-bold-duotone', exts: '.nii  .nii.gz  .mgz', accept: '.nii,.nii.gz,.mgz' },
  { kind: 'dicom', icon: 'solar:folder-with-files-bold-duotone', exts: 'DICOM', accept: '' },
  { kind: 'tract', icon: 'solar:routing-2-bold-duotone', exts: '.tck  .trk', accept: '.tck,.trk' },
  { kind: 'mesh', icon: 'solar:box-minimalistic-bold-duotone', exts: '.obj  .stl  .gii  .vtk  .mz3  .ply  .off', accept: '.obj,.stl,.gii,.vtk,.mz3,.ply,.off' },
];

interface Props {
  open: boolean;
  anchorEl: HTMLElement | null;
  onClose: () => void;
  subject: string;
  /** Called with everything that was imported so the viewer can load it. */
  onImported: (items: ImportedItem[]) => void | Promise<void>;
}

export const ImportPopover: React.FC<Props> = ({ open, anchorEl, onClose, subject, onImported }) => {
  const { t } = useTranslation();
  const [busy, setBusy] = useState<ImportKind | null>(null);
  const [errors, setErrors] = useState<ImportError[]>([]);
  const fileInput = useRef<HTMLInputElement | null>(null);
  const pendingKind = useRef<ImportKind>('layer');
  const native = typeof window !== 'undefined' ? window.electron?.selectImport : undefined;

  const finish = async (imported: ImportedItem[], errs: ImportError[]) => {
    setErrors(errs);
    if (imported.length) {
      await onImported(imported);
      if (!errs.length) onClose();
    }
  };

  const run = async (kind: ImportKind, send: () => Promise<{ imported: ImportedItem[]; errors: ImportError[] }>) => {
    setBusy(kind);
    setErrors([]);
    try {
      const data = await send();
      await finish(data.imported ?? [], data.errors ?? []);
    } catch (e) {
      setErrors([{ path: '', error: getApiErrorMessage(e) }]);
    } finally {
      setBusy(null);
    }
  };

  const browse = (kind: ImportKind) => {
    pendingKind.current = kind;
    if (fileInput.current) {
      fileInput.current.accept = IMPORT_OPTIONS.find(o => o.kind === kind)!.accept;
      fileInput.current.click();
    }
  };

  const pick = async (kind: ImportKind) => {
    if (busy) return;
    if (!native) { if (kind !== 'dicom') browse(kind); return; }
    let paths: string[] | undefined;
    try {
      paths = await native({ kind });
    } catch {
      // Preload is newer than the running main process (dev reload without an app restart): no IPC handler yet.
      if (kind === 'dicom') setErrors([{ path: '', error: t('subjectRecap.importRestartApp') }]);
      else browse(kind);
      return;
    }
    if (!paths?.length) return;
    await run(kind, async () => (await axios.post(`${API}/subjects/${subject}/import-files`, { paths, kind })).data);
  };

  const onFiles = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    e.target.value = '';
    if (!files.length) return;
    const kind = pendingKind.current;
    await run(kind, async () => {
      const form = new FormData();
      form.append('kind', kind);
      files.forEach(f => form.append('files', f));
      return (await axios.post(`${API}/subjects/${subject}/import-upload`, form)).data;
    });
  };

  return (
    <Popover open={open} anchorEl={anchorEl} onClose={onClose} width={340} className="import-pop-host">
      <div className="import-pop" data-testid="import-popover">
        <div className="import-pop__title">{t('subjectRecap.importTitle')}</div>
        <input ref={fileInput} type="file" multiple hidden onChange={onFiles} data-testid="import-file-input" />
        {IMPORT_OPTIONS.map(o => {
          const disabled = !!busy || (o.kind === 'dicom' && !native);
          return (
            <button
              key={o.kind}
              type="button"
              className="import-pop__opt"
              disabled={disabled}
              onClick={() => void pick(o.kind)}
              data-testid={`import-${o.kind}`}
            >
              <Icon icon={busy === o.kind ? 'solar:refresh-bold' : o.icon} width={22} className={busy === o.kind ? 'import-pop__spin' : undefined} />
              <span className="import-pop__text">
                <span className="import-pop__label">{t(`subjectRecap.import_${o.kind}`)}</span>
                <span className="import-pop__hint">
                  {o.kind === 'dicom' && !native ? t('subjectRecap.importDicomDesktopOnly') : `${t(`subjectRecap.import_${o.kind}_hint`)} · ${o.exts}`}
                </span>
              </span>
            </button>
          );
        })}
        {busy && <div className="import-pop__busy" role="status">{t('subjectRecap.importBusy')}</div>}
        {errors.length > 0 && (
          <ul className="import-pop__errors" role="alert">
            {errors.map((er, i) => (
              <li key={i}>
                {er.path ? <strong>{er.path.split(/[\\/]/).pop()}</strong> : null}
                {er.path ? ': ' : ''}{er.error}
              </li>
            ))}
          </ul>
        )}
      </div>
    </Popover>
  );
};
