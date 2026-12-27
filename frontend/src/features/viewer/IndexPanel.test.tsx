import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useState } from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { IndexPanel, clampIndexWidth, useStableRows, type IndexCategory, type IndexCategoryData, type IndexPanelProps, type IndexRow } from './IndexPanel';
import { en } from '../../locales/en';
import { es } from '../../locales/es';
import { it as itLocale } from '../../locales/it';
import { pt } from '../../locales/pt';
import { zh } from '../../locales/zh';

const modeRenders = vi.hoisted(() => ({ n: 0 }));
// Counts Row renders (a Row renders its mode control every time it renders).
vi.mock('./DisplayModeButton', () => ({ DisplayModeButton: ({ onCycle }: { onCycle: () => void }) => { modeRenders.n++; return <button className="index-row__mode" onClick={e => { e.stopPropagation(); onCycle(); }} />; } }));

const store = new Map<string, string>();
vi.stubGlobal('localStorage', {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => { store.set(k, v); },
});
beforeEach(() => { store.clear(); store.set('recap-index-open', '1'); });
afterEach(cleanup);

const empty = (): IndexCategoryData => ({ loaded: [], selectedId: null });
const rows = (n: number, prefix = 'tract'): IndexRow[] =>
  Array.from({ length: n }, (_, i) => ({ id: `${prefix}${i}`, label: `${prefix}_${i}`, color: '#2547D6', mode: 'solid' as const }));

const setup = (over: Partial<Record<IndexCategory, IndexCategoryData>> = {}, props: Partial<IndexPanelProps> = {}) => {
  const data = { layers: empty(), tracts: empty(), structures: empty(), networks: empty(), plans: empty(), ...over };
  const fn = { onCategory: vi.fn(), onSelect: vi.fn(), onAdd: vi.fn(), onCycle: vi.fn(), onHover: vi.fn() };
  const counts = Object.fromEntries(Object.entries(data).map(([k, v]) => [k, v.loaded.length])) as Record<IndexCategory, number>;
  const ui = (category: IndexCategory) => (
    <div><IndexPanel category={category} data={data} counts={counts} isParcellationPath={p => p.includes('aseg')} {...fn} {...props} /></div>
  );
  const r = render(ui('tracts'));
  return { ...fn, ...r, ui };
};

describe('IndexPanel', () => {
  it('clamps the panel width to 240-420', () => {
    expect([clampIndexWidth(100), clampIndexWidth(300), clampIndexWidth(900)]).toEqual([240, 300, 420]);
  });

  it('exposes the rail as a vertical tablist; arrows move focus, Enter activates', () => {
    const { onCategory } = setup();
    const list = screen.getByRole('tablist', { name: en.subjectRecap.index.nav });
    expect(list.getAttribute('aria-orientation')).toBe('vertical');
    const tabs = within(list).getAllByRole('tab');
    expect(tabs.map(t => t.textContent?.replace(/\d+$/, ''))).toEqual(['Layers', 'Tracts', 'Structures', 'Networks', 'Plans']);
    tabs[1].focus();
    fireEvent.keyDown(tabs[1], { key: 'ArrowDown' });
    expect(document.activeElement).toBe(tabs[2]);
    fireEvent.keyDown(tabs[2], { key: 'ArrowUp' });
    expect(document.activeElement).toBe(tabs[1]);
    fireEvent.click(tabs[2]);
    expect(onCategory).toHaveBeenCalledWith('structures');
  });

  it('clicking the active category minimises the index panel', () => {
    const { container } = setup();
    expect(screen.queryByRole('tabpanel')).not.toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: /Tracts/ }));
    expect(screen.queryByRole('tabpanel')).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: /Tracts/ }));
    expect(screen.queryByRole('tabpanel')).not.toBeNull();
  });

  it('selects rows, cycles the display mode, and rows carry no other icons or buttons', () => {
    const { onSelect, onCycle } = setup({ tracts: { loaded: rows(2), selectedId: 'tract1' } });
    const row = screen.getByText('tract_0').closest('.index-row') as HTMLElement;
    expect(row.querySelector('svg')).toBeNull();
    expect(row.querySelectorAll('button')).toHaveLength(1);
    expect(row.querySelector('button')!.className).toBe('index-row__mode');
    fireEvent.click(row);
    expect(onSelect).toHaveBeenCalledWith('tracts', 'tract0');
    fireEvent.click(row.querySelector('button')!);
    expect(onCycle).toHaveBeenCalledWith('tracts', 'tract0');
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(screen.getByText('tract_1').closest('.index-row')!.getAttribute('aria-selected')).toBe('true');
  });

  it('switches Loaded / Available sub-tabs and adds from Available', () => {
    const { onAdd } = setup({ tracts: { loaded: rows(1), available: rows(2, 'cst'), selectedId: null } });
    expect(screen.queryByText('cst_0')).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: en.subjectRecap.index.available }));
    fireEvent.click(screen.getByText('cst_1'));
    expect(onAdd).toHaveBeenCalledWith('tracts', 'cst1');
  });

  it('search filters the list', () => {
    setup({ tracts: { loaded: [...rows(3), { id: 'x', label: 'arcuate', mode: 'solid' }], selectedId: null } });
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'arc' } });
    expect(screen.getByText('arcuate')).toBeTruthy();
    expect(screen.queryByText('tract_0')).toBeNull();
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'zzz' } });
    expect(screen.getByText(en.subjectRecap.index.noMatches)).toBeTruthy();
  });

  it('renders the sub line (directory) under the label, with the full path as title, and the query matches it', () => {
    setup({ tracts: { loaded: [{ id: 'processed/a/x.nii.gz', label: 'x', sub: 'processed/a', mode: 'solid' }, { id: 'y', label: 'y', mode: 'solid' }], selectedId: null } });
    const sub = screen.getByText('processed/a');
    expect(sub.className).toContain('index-row__sub');
    expect(sub.closest('.index-row')?.getAttribute('title')).toBe('processed/a/x');
    expect(sub.closest('.index-row')?.className).toContain('index-row--sub');
    expect(screen.getByText('y').closest('.index-row')?.className).not.toContain('index-row--sub');
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'processed' } });
    expect(screen.getByText('x')).toBeTruthy();
    expect(screen.queryByText('y')).toBeNull();
  });

  it('keeps all 60 rows in ONE scrolling list while rail and header stay outside it', () => {
    const { container } = setup({ tracts: { loaded: rows(60), selectedId: null } });
    const list = container.querySelector('.index-list') as HTMLElement;
    expect(list.querySelectorAll('.index-row')).toHaveLength(60);
    expect(list.contains(screen.getByRole('tablist', { name: en.subjectRecap.index.nav }))).toBe(false);
    expect(list.contains(container.querySelector('.index-panel__head'))).toBe(false);
    const css = readFileSync(join(process.cwd(), 'src/features/viewer/IndexPanel.css'), 'utf8');
    const rule = css.match(/\.index-list\s*\{[^}]*\}/)![0];
    expect(rule).toMatch(/overflow-y:\s*auto/);
    expect(rule).toMatch(/min-height:\s*0/);
  });

  it('renders structures under sticky group subheaders and reports hover/select', () => {
    const structures: IndexCategoryData = {
      loaded: [
        { id: 'a::3', label: 'precuneus', color: '#f00', group: 'cortical' },
        { id: 'a::4', label: 'Left Putamen', color: '#0f0', group: 'subcortical' },
      ],
      selectedId: null,
    };
    const { onSelect, onHover, rerender, ui } = setup({ structures });
    rerender(ui('structures'));
    const heads = Array.from(document.querySelectorAll('.index-group')).map(e => e.textContent);
    expect(heads).toEqual(['Cortical', 'Subcortical']);
    const row = screen.getByText('precuneus').closest('.index-row') as HTMLElement;
    fireEvent.pointerEnter(row);
    expect(onHover).toHaveBeenCalledWith('structures', 'a::3');
    fireEvent.click(row);
    expect(onSelect).toHaveBeenCalledWith('structures', 'a::3');
  });

  it('shows the Structures empty state and its button opens Layers > Files', () => {
    const { onCategory, rerender, ui } = setup();
    rerender(ui('structures'));
    expect(screen.getByText(en.subjectRecap.index.noStructures)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: en.subjectRecap.index.browseParcellations }));
    expect(onCategory).toHaveBeenCalledWith('layers');
  });

  it('a parent re-render with unchanged data does not re-render rows; a changed row re-renders alone', () => {
    const fn = { onCategory: vi.fn(), onSelect: vi.fn(), onAdd: vi.fn(), onCycle: vi.fn(), onHover: vi.fn() };
    let bump = () => {};
    let label = 'tract_1';
    const Parent = () => {
      const [, set] = useState(0);
      bump = () => set(n => n + 1);
      // Fresh arrays and objects every render, exactly like the viewer builds them.
      const loaded = useStableRows(rows(30).map(r => (r.id === 'tract1' ? { ...r, label } : { ...r })));
      const data = { layers: empty(), tracts: { loaded, selectedId: null }, structures: empty(), networks: empty(), plans: empty() };
      const counts = { layers: 0, tracts: 30, structures: 0, networks: 0, plans: 0 };
      return <div><IndexPanel category="tracts" data={data} counts={counts} isParcellationPath={() => false} {...fn} /></div>;
    };
    modeRenders.n = 0;
    render(<Parent />);
    expect(modeRenders.n).toBe(30);
    modeRenders.n = 0;
    act(() => bump());
    expect(modeRenders.n).toBe(0);
    label = 'renamed';
    act(() => bump());
    expect(modeRenders.n).toBe(1);
  });

  it('is a roving-tabindex listbox: one tab stop, arrows move, Enter selects, Space cycles', () => {
    const { onSelect, onCycle } = setup({ tracts: { loaded: rows(3), selectedId: null } });
    const list = screen.getByRole('listbox');
    const opts = within(list).getAllByRole('option');
    expect(opts.map(o => o.getAttribute('tabindex'))).toEqual(['0', '-1', '-1']);
    opts[0].focus();
    fireEvent.keyDown(opts[0], { key: 'ArrowDown' });
    expect(document.activeElement).toBe(opts[1]);
    expect(opts.map(o => o.getAttribute('tabindex'))).toEqual(['-1', '0', '-1']);
    fireEvent.keyDown(opts[1], { key: 'End' });
    expect(document.activeElement).toBe(opts[2]);
    fireEvent.keyDown(opts[2], { key: 'ArrowUp' });
    fireEvent.keyDown(opts[1], { key: 'Enter' });
    expect(onSelect).toHaveBeenCalledWith('tracts', 'tract1');
    fireEvent.keyDown(opts[1], { key: ' ' });
    expect(onCycle).toHaveBeenCalledWith('tracts', 'tract1');
  });

  it('sub-tabs switch with the left/right arrows', () => {
    setup({ tracts: { loaded: rows(1), available: rows(1, 'cst'), selectedId: null } });
    const loaded = screen.getByRole('tab', { name: en.subjectRecap.index.loaded });
    loaded.focus();
    fireEvent.keyDown(loaded.parentElement!, { key: 'ArrowRight' });
    expect(screen.getByRole('tab', { name: en.subjectRecap.index.available }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByText('cst_0')).toBeTruthy();
  });

  it('has its strings in all 5 locales', () => {
    const keys = (o: Record<string, unknown>, p = ''): string[] =>
      Object.entries(o).flatMap(([k, v]) => (v && typeof v === 'object' ? keys(v as Record<string, unknown>, `${p}${k}.`) : [`${p}${k}`]));
    const want = keys(en.subjectRecap.index as never).sort();
    for (const l of [es, itLocale, pt, zh]) expect(keys((l as any).subjectRecap.index).sort()).toEqual(want);
  });
});
