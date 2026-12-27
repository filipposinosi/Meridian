import React from 'react';
import { Icon } from '@iconify/react/offline';
import { Button, Popover } from '../../components/ui';
import { useTranslation } from '../../locales/useTranslation';
import './ImportPopover.css';

export const TRACT_FORMATS: { key: string; icon: string }[] = [
  { key: 'tck', icon: 'solar:routing-2-bold-duotone' },
  { key: 'trk', icon: 'solar:routing-bold-duotone' },
  { key: 'vtk', icon: 'solar:box-minimalistic-bold-duotone' },
  { key: 'nii', icon: 'solar:layers-minimalistic-bold-duotone' },
  { key: 'dicom', icon: 'solar:hospital-bold-duotone' },
];
export const VOLUME_MODES: { key: string; icon: string; hintKey: string }[] = [
  { key: 'mesh', icon: 'solar:box-bold-duotone', hintKey: 'subjectRecap.exportMode_mesh_hint' },
  { key: 'nifti', icon: 'solar:layers-minimalistic-bold-duotone', hintKey: 'subjectRecap.exportHintNifti' },
  { key: 'dicom', icon: 'solar:hospital-bold-duotone', hintKey: 'subjectRecap.exportHintDicom' },
];
const MESH_FORMATS = ['stl', 'obj', 'ply', 'gltf'];

interface Props {
  open: boolean;
  anchorEl: HTMLElement | null;
  onClose: () => void;
  tractCount: number;
  surfaceCount: number;
  formats: Set<string>;
  onFormatsChange: (next: Set<string>) => void;
  volumeMode: string;
  onVolumeModeChange: (mode: string) => void;
  meshFormat: string;
  onMeshFormatChange: (fmt: string) => void;
  onExport: () => void;
}

/** Scene export: wide option rows like the Import popover. Tract formats are multi-select, the layer mode single-select. */
export const ExportPopover: React.FC<Props> = ({
  open, anchorEl, onClose, tractCount, surfaceCount, formats, onFormatsChange,
  volumeMode, onVolumeModeChange, meshFormat, onMeshFormatChange, onExport,
}) => {
  const { t } = useTranslation();
  const toggle = (key: string) => {
    const next = new Set(formats);
    if (next.has(key)) next.delete(key); else next.add(key);
    onFormatsChange(next);
  };
  const nothing = tractCount === 0 && surfaceCount === 0;
  const row = (selected: boolean, icon: string, label: string, hint: string, onClick: () => void, role: 'checkbox' | 'radio', key: string) => (
    <button
      key={key}
      type="button"
      role={role}
      aria-checked={selected}
      className={`import-pop__opt${selected ? ' is-selected' : ''}`}
      onClick={onClick}
      data-testid={`export-${role === 'checkbox' ? 'fmt' : 'mode'}-${key}`}
    >
      <Icon icon={icon} width={22} />
      <span className="import-pop__text">
        <span className="import-pop__label">{label}</span>
        <span className="import-pop__hint">{hint}</span>
      </span>
      <Icon className="import-pop__check" icon={selected ? 'solar:check-circle-bold' : 'solar:record-linear'} width={18} />
    </button>
  );

  return (
    <Popover open={open} anchorEl={anchorEl} onClose={onClose} width={360} className="import-pop-host">
      <div className="import-pop" data-testid="export-popover">
        {tractCount > 0 && (
          <div className="import-pop__group" role="group" aria-label={t('subjectRecap.exportTracts', { count: tractCount })}>
            <div className="import-pop__title">{t('subjectRecap.exportTracts', { count: tractCount })}</div>
            {TRACT_FORMATS.map(f => row(
              formats.has(f.key), f.icon, t(`subjectRecap.exportFmt_${f.key}`), t(`subjectRecap.exportFmt_${f.key}_hint`),
              () => toggle(f.key), 'checkbox', f.key,
            ))}
          </div>
        )}
        {surfaceCount > 0 && (
          <div className="import-pop__group" role="radiogroup" aria-label={t('subjectRecap.exportLayers', { count: surfaceCount })}>
            <div className="import-pop__title">{t('subjectRecap.exportLayers', { count: surfaceCount })}</div>
            {VOLUME_MODES.map(m => (
              <React.Fragment key={m.key}>
                {row(volumeMode === m.key, m.icon, t(`subjectRecap.exportMode_${m.key}`), t(m.hintKey), () => onVolumeModeChange(m.key), 'radio', m.key)}
                {m.key === 'mesh' && volumeMode === 'mesh' && (
                  <div className="import-pop__chips" role="radiogroup" aria-label={t('subjectRecap.exportMeshFormat')}>
                    {MESH_FORMATS.map(fmt => (
                      <button
                        key={fmt}
                        type="button"
                        role="radio"
                        aria-checked={meshFormat === fmt}
                        className={`import-pop__chip${meshFormat === fmt ? ' is-selected' : ''}`}
                        onClick={() => onMeshFormatChange(fmt)}
                      >
                        {fmt.toUpperCase()}
                      </button>
                    ))}
                  </div>
                )}
              </React.Fragment>
            ))}
          </div>
        )}
        {nothing && <div className="import-pop__busy">{t('subjectRecap.exportNothing')}</div>}
        <div className="import-pop__footer">
          <Button variant="ghost" size="sm" onClick={onClose}>{t('common.cancel')}</Button>
          <Button variant="primary" size="sm" onClick={onExport} disabled={nothing || (tractCount > 0 && formats.size === 0)}>
            {t('subjectRecap.export')}
          </Button>
        </div>
      </div>
    </Popover>
  );
};

export default ExportPopover;
