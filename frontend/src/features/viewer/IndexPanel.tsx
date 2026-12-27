import React, { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '@iconify/react/offline';
import { DisplayModeButton } from './DisplayModeButton';
import type { DisplayMode } from './layerDisplayMode';
import './IndexPanel.css';

export type IndexCategory = 'layers' | 'tracts' | 'structures' | 'networks' | 'plans';
export const INDEX_CATEGORIES: IndexCategory[] = ['layers', 'tracts', 'structures', 'networks', 'plans'];
const ICONS: Record<IndexCategory, string> = {
  layers: 'solar:layers-linear',
  tracts: 'solar:routing-2-linear',
  structures: 'solar:brain-linear',
  networks: 'solar:graph-new-linear',
  plans: 'solar:scissors-linear',
};
// Keeps row objects (and the array) identical across renders when their content is unchanged,
// so memoised rows and the memoised panel skip work when only unrelated parent state changes.
export function useStableRows(rows: IndexRow[]): IndexRow[] {
  const prev = useRef<IndexRow[]>(rows);
  const old = new Map(prev.current.map(r => [r.id, r]));
  let changed = rows.length !== prev.current.length;
  const next = rows.map((r, i) => {
    const o = old.get(r.id);
    const same = !!o && (Object.keys(r) as Array<keyof IndexRow>).every(k => o[k] === r[k]) && Object.keys(o).length === Object.keys(r).length;
    if (!same || prev.current[i] !== o) changed = true;
    return same ? o : r;
  });
  if (changed) prev.current = next;
  return prev.current;
}

const SUBTABS: Partial<Record<IndexCategory, [string, string]>> = {
  layers: ['loaded', 'files'],
  tracts: ['loaded', 'available'],
  networks: ['loaded', 'available'],
};

export interface IndexRow {
  id: string;
  label: string;
  /** CSS colour or gradient of the dot. */
  color?: string;
  /** Ring colour in ghost/hidden states (defaults to `color`). */
  outline?: string;
  meta?: string;
  /** Second line under the label (e.g. the directory of a file); also matched by the query filter. */
  sub?: string;
  /** Present on rows that carry the solid/ghost/hidden control. */
  mode?: DisplayMode;
  loading?: boolean;
  warn?: boolean;
  dim?: boolean;
  /** The starred registration reference: star icon + bold label. */
  reference?: boolean;
  group?: string;
}
export interface IndexCategoryData {
  loaded: IndexRow[];
  /** Rows of the second sub-tab (files / available); click adds. */
  available?: IndexRow[];
  selectedId: string | null;
}

const RAIL_W = 68;
const GAP = 12;
const MIN_W = 240;
const MAX_W = 420;
const DEFAULT_W = 260;
const ROW_CAP = 300;
const W_KEY = 'recap-index-width';
const O_KEY = 'recap-index-open';
export const clampIndexWidth = (w: number) => Math.round(Math.max(MIN_W, Math.min(MAX_W, w)));

const read = (k: string) => { try { return localStorage.getItem(k); } catch { return null; } };
const write = (k: string, v: string) => { try { localStorage.setItem(k, v); } catch { /* storage unavailable */ } };

interface RowProps {
  row: IndexRow;
  selected: boolean;
  add: boolean;
  tab: boolean;
  onFocusRow: (id: string) => void;
  onActivate: (id: string) => void;
  onCycle: (id: string) => void;
  onHover: (id: string | null) => void;
}

const Row = memo(function Row({ row, selected, add, tab, onFocusRow, onActivate, onCycle, onHover }: RowProps) {
  const { t } = useTranslation();
  const { id, label, sub, color, outline, meta, mode, loading, warn, dim, reference } = row;
  const name = (
    <span className={reference ? 'index-row__name index-row__name--ref' : 'index-row__name'}>
      {reference && <Icon icon="solar:star-bold" width={11} className="index-row__star" aria-label={t('subjectRecap.index.referenceLayer')} />}
      {label}
    </span>
  );
  return (
    <div
      className={sub ? 'index-row index-row--sub' : 'index-row'}
      role="option"
      tabIndex={tab ? 0 : -1}
      aria-selected={add ? undefined : selected}
      data-selected={selected || undefined}
      data-dim={dim || undefined}
      title={reference ? `${t('subjectRecap.index.referenceLayer')}: ${sub ? `${sub}/${label}` : label}` : sub ? `${sub}/${label}` : label}
      onClick={() => onActivate(id)}
      onFocus={e => { if (e.target === e.currentTarget) onFocusRow(id); }}
      onKeyDown={e => {
        if (e.target !== e.currentTarget) return;
        // Enter selects (or adds); Space cycles the display mode on rows that have one.
        if (e.key === 'Enter') { e.preventDefault(); onActivate(id); }
        else if (e.key === ' ') { e.preventDefault(); if (mode) onCycle(id); else onActivate(id); }
      }}
      onPointerEnter={() => onHover(id)}
      onPointerLeave={() => onHover(null)}
    >
      <span className="index-row__lead">
        {loading ? <Icon icon="solar:loader-bold" width={12} className="spin" aria-label={t('subjectRecap.index.loading')} />
          : warn ? <Icon icon="solar:danger-triangle-bold" width={12} className="index-row__warn" aria-label={t('subjectRecap.index.warning')} />
          : <span className="index-dot" style={{ background: color ?? 'transparent' }} />}
      </span>
      {sub ? (
        <span className="index-row__text">
          {name}
          <span className="index-row__sub">{sub}</span>
        </span>
      ) : name}
      {meta && <span className="index-row__meta">{meta}</span>}
      {mode && (
        <DisplayModeButton
          className="index-row__mode"
          bare
          mode={mode}
          onCycle={() => onCycle(id)}
          swatch={color ?? 'var(--text-light)'}
          outline={outline ?? color ?? 'var(--text-light)'}
        />
      )}
      {add && <span className="index-row__add">{t('subjectRecap.index.add')}</span>}
    </div>
  );
});

export interface IndexPanelProps {
  category: IndexCategory;
  onCategory: (c: IndexCategory) => void;
  data: Record<IndexCategory, IndexCategoryData>;
  counts: Record<IndexCategory, number>;
  onSelect: (c: IndexCategory, id: string) => void;
  onAdd: (c: IndexCategory, id: string) => void;
  onCycle: (c: IndexCategory, id: string) => void;
  onHover: (c: IndexCategory, id: string | null) => void;
  /** Ids of parcellation files, for the empty Structures state. */
  isParcellationPath: (id: string) => boolean;
  /** Extra content under the list of a category (e.g. the add-plan button). */
  footer?: Partial<Record<IndexCategory, ReactNode>>;
  /** Small status next to a category title (e.g. a refresh spinner). */
  headerExtra?: Partial<Record<IndexCategory, ReactNode>>;
  /** Category specific empty-list texts (loaded / available sub-tab). */
  emptyText?: Partial<Record<IndexCategory, { loaded?: string; available?: string }>>;
}

/** Left rail of categories + the index panel (header, sub-tabs, search, one scrolling list).
 *  Floats over the full-size canvas (glass surface), like the inspector. */

export const IndexPanel = memo(function IndexPanel(props: IndexPanelProps) {
  const { t } = useTranslation();
  const { category, onCategory, data, counts, isParcellationPath, footer, headerExtra, emptyText } = props;
  const cb = useRef(props);
  cb.current = props;
  const dockRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLElement>(null);
  const [width, setWidth] = useState(() => clampIndexWidth(Number(read(W_KEY)) || DEFAULT_W));
  // First visit on a narrow window starts minimised so the canvas keeps its room.
  const [open, setOpen] = useState(() => { const v = read(O_KEY); return v === null ? window.innerWidth >= 1200 : v !== '0'; });
  const [sub, setSub] = useState<Partial<Record<IndexCategory, number>>>({});
  const [queries, setQueries] = useState<Partial<Record<IndexCategory, string>>>({});
  const [parcOnly, setParcOnly] = useState(false);
  const [rowTab, setRowTab] = useState<string | null>(null);

  useEffect(() => write(W_KEY, String(width)), [width]);

  // Publish the dock's live width (rail + panel, incl. drag/collapse) so overlays can sit clear of it.
  useEffect(() => {
    const dock = dockRef.current, host = dock?.parentElement;
    if (!dock || !host || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => host.style.setProperty('--index-dock-w', `${dock.offsetWidth}px`));
    ro.observe(dock);
    return () => { ro.disconnect(); host.style.removeProperty('--index-dock-w'); };
  }, []);

  // Drag writes straight to the DOM in a rAF; state + storage commit on release.
  const live = useRef({ raf: 0, w: 0 });
  useEffect(() => () => cancelAnimationFrame(live.current.raf), []);
  const onDrag = (e: React.PointerEvent) => {
    if (!e.buttons) return;
    const left = dockRef.current?.getBoundingClientRect().left ?? 0;
    live.current.w = clampIndexWidth(e.clientX - left - RAIL_W);
    if (live.current.raf) return;
    live.current.raf = requestAnimationFrame(() => {
      live.current.raf = 0;
      if (panelRef.current) panelRef.current.style.width = `${live.current.w}px`;
    });
  };
  const onDragEnd = () => {
    cancelAnimationFrame(live.current.raf);
    live.current.raf = 0;
    if (live.current.w) setWidth(live.current.w);
    live.current.w = 0;
  };
  const onEdgeKey = (e: React.KeyboardEvent) => {
    const d = e.key === 'ArrowRight' ? 16 : e.key === 'ArrowLeft' ? -16 : 0;
    if (!d) return;
    e.preventDefault();
    setWidth(w => clampIndexWidth(w + d));
  };

  const pick = (c: IndexCategory) => {
    const next = c === category ? !open : true;
    if (c !== category) onCategory(c);
    setOpen(next);
    write(O_KEY, next ? '1' : '0');
  };
  const onRailKey = (e: React.KeyboardEvent, i: number) => {
    const d = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0;
    if (!d) return;
    e.preventDefault();
    const next = (i + d + INDEX_CATEGORIES.length) % INDEX_CATEGORIES.length;
    (e.currentTarget.parentElement?.children[next] as HTMLElement | undefined)?.focus();
  };

  const tabs = SUBTABS[category];
  const subIdx = tabs ? (sub[category] ?? 0) : 0;
  const isAdd = subIdx === 1;
  const cat = data[category];
  const source = isAdd ? (cat.available ?? []) : cat.loaded;
  const query = (queries[category] ?? '').trim().toLowerCase();
  const rows = useMemo(() => {
    let r = source;
    if (isAdd && category === 'layers' && parcOnly) r = r.filter(x => isParcellationPath(x.id));
    return query ? r.filter(x => x.label.toLowerCase().includes(query) || x.meta?.toLowerCase().includes(query) || x.sub?.toLowerCase().includes(query)) : r;
  }, [source, query, isAdd, category, parcOnly, isParcellationPath]);
  const shown = isAdd ? rows.slice(0, ROW_CAP) : rows;

  const activate = useCallback((id: string) => {
    const c = cb.current;
    (isAdd ? c.onAdd : c.onSelect)(category, id);
  }, [category, isAdd]);
  const cycle = useCallback((id: string) => cb.current.onCycle(category, id), [category]);
  const focusRow = useCallback((id: string) => setRowTab(id), []);
  const onListKey = (e: React.KeyboardEvent) => {
    const d = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0;
    const edge = e.key === 'Home' ? 0 : e.key === 'End' ? -1 : null;
    if (!d && edge === null) return;
    const els = Array.from(e.currentTarget.querySelectorAll<HTMLElement>('.index-row'));
    const cur = els.indexOf(document.activeElement as HTMLElement);
    const next = edge !== null ? (edge === 0 ? 0 : els.length - 1) : Math.max(0, Math.min(els.length - 1, cur + d));
    if (!els.length) return;
    e.preventDefault();
    els[next].focus();
  };
  const onSubKey = (e: React.KeyboardEvent) => {
    const d = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
    if (!d || !tabs) return;
    e.preventDefault();
    const next = (subIdx + d + tabs.length) % tabs.length;
    setSub(s => ({ ...s, [category]: next }));
    (e.currentTarget.children[next] as HTMLElement | undefined)?.focus();
  };
  const hover = useCallback((id: string | null) => cb.current.onHover(category, id), [category]);

  // Leaving a list (tab, category or collapse) must not leave a hover highlight behind.
  useEffect(() => () => cb.current.onHover(category, null), [category, isAdd, open]);

  const catName = t(`subjectRecap.index.${category}`);
  const items: ReactNode[] = [];
  let lastGroup: string | undefined;
  const tabId = rowTab && shown.some(x => x.id === rowTab) ? rowTab : shown[0]?.id;
  shown.forEach(r => {
    if (r.group && r.group !== lastGroup) {
      lastGroup = r.group;
      items.push(<div key={`g:${r.group}`} className="index-group" role="presentation">{t(`subjectRecap.index.groups.${r.group}`)}</div>);
    }
    items.push(<Row key={r.id} row={r} selected={!isAdd && cat.selectedId === r.id} add={isAdd} tab={r.id === tabId} onFocusRow={focusRow} onActivate={activate} onCycle={cycle} onHover={hover} />);
  });

  const emptyStructures = category === 'structures' && !isAdd && cat.loaded.length === 0;

  return (
    <div ref={dockRef} className="index-dock">
      <div className="index-rail" role="tablist" aria-orientation="vertical" aria-label={t('subjectRecap.index.nav')}>
        {INDEX_CATEGORIES.map((c, i) => (
          <button
            key={c}
            type="button"
            role="tab"
            id={`index-tab-${c}`}
            className="index-rail__btn"
            aria-selected={c === category}
            aria-controls={open ? 'index-panel' : undefined}
            data-active={c === category && open ? true : undefined}
            tabIndex={c === category ? 0 : -1}
            onClick={() => pick(c)}
            onKeyDown={e => onRailKey(e, i)}
          >
            <Icon icon={ICONS[c]} width={20} aria-hidden="true" />
            <span className="index-rail__label">{t(`subjectRecap.index.${c}`)}</span>
            {counts[c] > 0 && <span className="index-rail__count">{counts[c]}</span>}
          </button>
        ))}
      </div>
      {open && (
        <section ref={panelRef} id="index-panel" className="index-panel" role="tabpanel" aria-labelledby={`index-tab-${category}`} style={{ width }}>
          <div
            className="index-panel__edge"
            role="separator"
            aria-orientation="vertical"
            aria-label={t('subjectRecap.index.resize')}
            aria-valuenow={width}
            aria-valuemin={MIN_W}
            aria-valuemax={MAX_W}
            tabIndex={0}
            onPointerDown={e => e.currentTarget.setPointerCapture?.(e.pointerId)}
            onPointerMove={onDrag}
            onLostPointerCapture={onDragEnd}
            onPointerCancel={onDragEnd}
            onKeyDown={onEdgeKey}
          />
          <header className="index-panel__head">
            <h2 className="index-panel__title">{catName}</h2>
            <span className="index-panel__count">{isAdd ? source.length : counts[category]}</span>
            {headerExtra?.[category]}
          </header>
          {tabs && (
            <div className="index-subtabs" role="tablist" aria-label={catName} onKeyDown={onSubKey}>
              {tabs.map((k, i) => (
                <button
                  key={k}
                  type="button"
                  role="tab"
                  className="index-subtabs__btn"
                  aria-selected={i === subIdx}
                  tabIndex={i === subIdx ? 0 : -1}
                  onClick={() => setSub(s => ({ ...s, [category]: i }))}
                >{t(`subjectRecap.index.${k}`)}</button>
              ))}
            </div>
          )}
          {!emptyStructures && (
            <div className="index-search">
              <input
                type="search"
                className="index-search__input"
                value={queries[category] ?? ''}
                placeholder={t('subjectRecap.index.search', { name: catName.toLowerCase() })}
                aria-label={t('subjectRecap.index.search', { name: catName.toLowerCase() })}
                onChange={e => setQueries(q => ({ ...q, [category]: e.target.value }))}
              />
              {isAdd && category === 'layers' && parcOnly && (
                <button type="button" className="index-chip" onClick={() => setParcOnly(false)}>
                  {t('subjectRecap.index.parcellationsOnly')} <span aria-hidden="true">×</span>
                </button>
              )}
            </div>
          )}
          <div className="index-list" role={items.length ? 'listbox' : undefined} aria-label={catName} onKeyDown={onListKey}>
            {emptyStructures ? (
              <div className="index-empty">
                <p>{t('subjectRecap.index.noStructures')}</p>
                <button
                  type="button"
                  className="index-empty__btn"
                  onClick={() => {
                    onCategory('layers');
                    setSub(s => ({ ...s, layers: 1 }));
                    setParcOnly(true);
                  }}
                >{t('subjectRecap.index.browseParcellations')}</button>
              </div>
            ) : items.length === 0 ? (
              <div className="index-empty"><p>{query ? t('subjectRecap.index.noMatches') : (isAdd ? emptyText?.[category]?.available : emptyText?.[category]?.loaded) ?? t('subjectRecap.index.empty')}</p></div>
            ) : items}
            {isAdd && rows.length > ROW_CAP && <div className="index-empty"><p>{t('subjectRecap.index.refine', { n: ROW_CAP })}</p></div>}
          </div>
          {footer?.[category]}
        </section>
      )}
    </div>
  );
});
