import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axios from 'axios';
import TractometryBox from './TractometryBox';

const get = vi.spyOn(axios, 'get') as any;

const tracts = [
  { name: 'AF_left.tck', path: '/d/AF_left.tck' },
  { name: 'CST_left.tck', path: '/d/CST_left.tck' },
];
const colors: any = { '/d/AF_left.tck': [255, 0, 0, 1] };
const profile = (path: string, metric: string, base = 0.4) => ({
  tract: path, tract_basename: path, metric, n_points: 5, n_streamlines: 10,
  mean: [base, base + 0.1, base + 0.2, base + 0.1, base], std: [0.02, 0.02, 0.02, 0.02, 0.02],
});

let failPath: string | null;

function setup(over: any = {}) {
  const props: any = { subject: 'sub-1', selectedTracts: tracts, tractColorMap: colors, hoveredTractPath: null, onHoverTract: vi.fn(), ...over };
  const utils = render(<TractometryBox {...props} />);
  return { props, ...utils };
}

describe('TractometryBox', () => {
  beforeEach(() => {
    get.mockReset();
    failPath = null;
    get.mockImplementation(async (_url: string, cfg: any) => {
      if (cfg.params.tract === failPath) throw { response: { data: { detail: 'no scalar map' } } };
      return { data: profile(cfg.params.tract, cfg.params.metric) };
    });
  });

  it('shows a prompt when no tracts are selected and does not fetch', () => {
    setup({ selectedTracts: [] });
    expect(screen.getByText(/Select tracts to view their FA profile/)).toBeInTheDocument();
    expect(get).not.toHaveBeenCalled();
  });

  it('fetches a profile per tract with metric and n_points, then draws paths', async () => {
    const { container } = setup();
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
    const [url, cfg] = get.mock.calls[0];
    expect(url).toMatch(/\/subjects\/sub-1\/tractometry$/);
    expect(cfg.params).toEqual({ tract: '/d/AF_left.tck', metric: 'fa', n_points: 100 });
    await waitFor(() => expect(container.querySelectorAll('svg.gtm-chart__svg path')).toHaveLength(4));
    expect(screen.getByRole('img')).toHaveAttribute('aria-label', 'Tractometry profile for 2 tract(s)');
  });

  it('switching metric refetches for the new metric', async () => {
    setup();
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
    await userEvent.click(screen.getByRole('button', { name: 'MD' }));
    expect(screen.getByRole('button', { name: 'MD' })).toHaveAttribute('aria-pressed', 'true');
    await waitFor(() => expect(get).toHaveBeenCalledTimes(4));
    expect(get.mock.calls[2][1].params.metric).toBe('md');
    expect(screen.getByText('MD', { selector: 'text' })).toBeInTheDocument();
  });

  it('a failing tract does not break the others (only the successful one is drawn)', async () => {
    failPath = '/d/CST_left.tck';
    const { container } = setup();
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(container.querySelectorAll('svg.gtm-chart__svg path')).toHaveLength(2));
  });

  it('hovering a tract line reports it to the parent and clears on leave', async () => {
    const { props, container } = setup();
    await waitFor(() => expect(container.querySelectorAll('svg.gtm-chart__svg g[style]').length).toBe(2));
    const g = container.querySelectorAll('svg.gtm-chart__svg g[style]')[0];
    fireEvent.mouseEnter(g);
    expect(props.onHoverTract).toHaveBeenCalledWith('/d/AF_left.tck');
    fireEvent.mouseLeave(g);
    expect(props.onHoverTract).toHaveBeenLastCalledWith(null);
  });

  it('pointer move over the plot shows a tooltip with node values', async () => {
    const { container } = setup();
    await waitFor(() => expect(container.querySelectorAll('svg.gtm-chart__svg path')).toHaveLength(4));
    const svg = container.querySelector('svg.gtm-chart__svg') as SVGSVGElement;
    svg.getBoundingClientRect = () => ({ left: 0, top: 0, width: 800, height: 320, right: 800, bottom: 320, x: 0, y: 0, toJSON() {} }) as DOMRect;
    // jsdom lacks PointerEvent coordinates; a MouseEvent of the same type carries clientX
    fireEvent(svg, new MouseEvent('pointermove', { bubbles: true, clientX: 400, clientY: 100 }));
    expect(await screen.findByText(/Node 3 \/ 5/)).toBeInTheDocument();
    expect(screen.getByText('AF_left')).toBeInTheDocument();
    expect(screen.getAllByText(/0\.6000 ± 0\.0200/).length).toBe(2);
    fireEvent(svg, new MouseEvent('pointerout', { bubbles: true, relatedTarget: document.body }));
    await waitFor(() => expect(screen.queryByText(/Node 3/)).toBeNull());
  });

  it('shows a visible inline error for a tract whose profile fetch failed', async () => {
    failPath = '/d/CST_left.tck';
    setup();
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('CST_left');
    expect(alert).toHaveTextContent('no scalar map');
  });
});
