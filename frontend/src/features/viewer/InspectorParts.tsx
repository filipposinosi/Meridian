import { Children, type MouseEvent, type ReactNode } from 'react';
import { Icon } from '@iconify/react/offline';
import { useTranslation } from '../../locales/useTranslation';
import type { DisplayMode } from './layerDisplayMode';

/** A captioned group of actions; renders nothing when it has no children. */
export function InspectorGroup({ title, children }: { title: string; children: ReactNode }) {
  if (Children.toArray(children).length === 0) return null;
  return (
    <section className="insp-group" aria-label={title}>
      <h3 className="insp-cap">{title}</h3>
      <div className="insp-grid">{children}</div>
    </section>
  );
}

/** A full-width row inside a group (slider, input, list). */
export const Wide = ({ children }: { children: ReactNode }) => <div className="insp-wide">{children}</div>;

interface ActProps {
  icon: string;
  label: string;
  onClick: (e: MouseEvent<HTMLButtonElement>) => void;
  title?: string;
  disabled?: boolean;
  pressed?: boolean;
  busy?: boolean;
  danger?: boolean;
  /** CSS background of a colour dot shown instead of the icon. */
  swatch?: string;
}

/** Every inspector action: icon + text, secondary style; `danger` only for destructive actions. */
export function Act({ icon, label, onClick, title, disabled, pressed, busy, danger, swatch }: ActProps) {
  return (
    <button
      type="button"
      className={`insp-act${danger ? ' insp-act--danger' : ''}`}
      title={title}
      aria-pressed={pressed}
      disabled={disabled}
      onClick={onClick}
    >
      {swatch ? <span className="colormap-swatch" style={{ background: swatch }} />
        : <Icon icon={busy ? 'solar:loader-bold' : icon} width={14} className={busy ? 'spin' : undefined} />}
      <span>{label}</span>
    </button>
  );
}

const MODE_ICON: Record<DisplayMode, string> = { solid: 'solar:eye-bold', ghost: 'solar:eye-linear', hidden: 'solar:eye-closed-bold' };

/** Solid / ghost / hidden cycle (same handler as the index row). */
export function ModeAct({ mode, onCycle }: { mode: DisplayMode; onCycle: () => void }) {
  const { t } = useTranslation();
  return <Act icon={MODE_ICON[mode]} label={t(`subjectRecap.inspector.mode.${mode}`)} title={t(`subjectRecap.displayMode.${mode}`)} onClick={onCycle} />;
}
