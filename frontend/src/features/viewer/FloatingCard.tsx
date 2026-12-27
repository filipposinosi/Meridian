import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '@iconify/react/offline';

export type CardState = 'full' | 'half' | 'collapsed';
const STATES: CardState[] = ['full', 'half', 'collapsed'];
const W_KEY = 'recap-card-width';
const S_KEY = 'recap-card-state';
const MIN_W = 280;
const DEFAULT_W = 300;

export const clampCardWidth = (w: number, viewerW: number) =>
  Math.round(Math.max(MIN_W, Math.min(w, Math.max(MIN_W, viewerW / 2))));

const read = (k: string) => { try { return localStorage.getItem(k); } catch { return null; } };
const write = (k: string, v: string) => { try { localStorage.setItem(k, v); } catch { /* storage unavailable */ } };

interface CardProps {
  /** Hidden while nothing is selected. */
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  meta?: ReactNode;
  /** CSS background of the colour dot before the title. */
  dot?: string;
  children: ReactNode;
}

/** Inspector card floating over the canvas hero (3D) view, clear of the slice column (see Visualization.css).
 *  It reserves no canvas room. */
export function FloatingCard({ open, onClose, title, meta, dot, children }: CardProps) {
  const { t } = useTranslation();
  const ref = useRef<HTMLDivElement>(null);
  // `width` is the stored preference; only the rendered width is clamped to the viewer.
  const [width, setWidth] = useState(() => Math.max(MIN_W, Number(read(W_KEY)) || DEFAULT_W));
  const [state, setState] = useState<CardState>(() => {
    const s = read(S_KEY) as CardState | null;
    return s && STATES.includes(s) ? s : 'full';
  });

  const [vw, setVw] = useState(0);
  const shown = vw ? clampCardWidth(width, vw) : width;
  useEffect(() => write(W_KEY, String(width)), [width]);
  useEffect(() => write(S_KEY, state), [state]);

  const viewerW = () => ref.current?.parentElement?.getBoundingClientRect().width || 2 * shown;
  // Drag writes straight to the DOM in a rAF; state + storage commit on release.
  const live = useRef({ raf: 0, w: 0 });
  useLayoutEffect(() => {
    const el = ref.current?.parentElement;
    const fit = () => setVw(el?.getBoundingClientRect().width ?? 0);
    fit();
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const onDrag = (e: React.PointerEvent) => {
    if (!e.buttons) return;
    const right = ref.current?.getBoundingClientRect().right ?? 0;
    live.current.w = clampCardWidth(right - e.clientX, viewerW());
    if (live.current.raf) return;
    live.current.raf = requestAnimationFrame(() => {
      live.current.raf = 0;
      const el = ref.current;
      if (!el) return;
      el.style.width = `${live.current.w}px`;
    });
  };
  useEffect(() => () => cancelAnimationFrame(live.current.raf), []);
  const onDragEnd = () => {
    cancelAnimationFrame(live.current.raf);
    live.current.raf = 0;
    if (live.current.w) setWidth(live.current.w);
    live.current.w = 0;
  };
  const onKey = (e: React.KeyboardEvent) => {
    const d = e.key === 'ArrowLeft' ? 16 : e.key === 'ArrowRight' ? -16 : 0;
    if (!d) return;
    e.preventDefault();
    setWidth(clampCardWidth(shown + d, viewerW()));
  };

  return (
    <div ref={ref} className="floating-card" role="region" aria-label={t('subjectRecap.inspector.label')} data-state={state} style={{ width: shown }} hidden={!open}>
      <div
        className="floating-card__edge"
        role="separator"
        aria-orientation="vertical"
        aria-label={t('subjectRecap.dragResize')}
        aria-valuenow={shown}
        aria-valuemin={MIN_W}
        tabIndex={0}
        onPointerDown={e => e.currentTarget.setPointerCapture?.(e.pointerId)}
        onPointerMove={onDrag}
        onLostPointerCapture={onDragEnd}
        onPointerCancel={onDragEnd}
        onKeyDown={onKey}
      />
      <div className="floating-card__head">
        <button
          type="button"
          className="floating-card__handle"
          aria-expanded={state !== 'collapsed'}
          aria-label={t('subjectRecap.cardHeight')}
          title={t('subjectRecap.cardHeight')}
          onClick={() => setState(s => STATES[(STATES.indexOf(s) + 1) % STATES.length])}
        >
          <Icon icon="solar:alt-arrow-down-linear" width={14} className={state === 'collapsed' ? 'is-up' : undefined} />
        </button>
      </div>
      <header className="insp-head">
        {dot && <span className="insp-dot" style={{ background: dot }} aria-hidden="true" />}
        <div className="insp-title">
          <h2>{title}</h2>
          {meta && <div className="insp-meta">{meta}</div>}
        </div>
        <button type="button" className="insp-close" aria-label={t('subjectRecap.inspector.close')} title={t('subjectRecap.inspector.close')} onClick={onClose}>
          <Icon icon="solar:close-circle-linear" width={16} />
        </button>
      </header>
      <div className="floating-card__body">{open && children}</div>
    </div>
  );
}
