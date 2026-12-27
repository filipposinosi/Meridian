import { describe, expect, it } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { GroupTractometryChart } from './GroupTractometryChart';

const result: any = {
  tract_name: 'AF_left', metric: 'fa', n_points: 5, n_subjects: 2,
  subjects: [
    { subject_id: 'sub-1', mean: [0.4, 0.5, 0.6, 0.5, 0.4], std: [], n_streamlines: 1 },
    { subject_id: 'sub-2', mean: [0.42, 0.52, 0.62, 0.52, 0.42], std: [], n_streamlines: 1 },
  ],
  skipped: [],
  group_mean: [0.41, 0.51, 0.61, 0.51, 0.41],
  group_std: [0.01, 0.01, 0.01, 0.01, 0.01],
  group_sem: [], x: [], average_lesion_distance_mm: null, lesion_distance_subjects: 0,
};

const svgOf = (c: HTMLElement) => c.querySelector('svg.gtm-chart__svg') as SVGSVGElement;
const move = (svg: SVGSVGElement, clientX: number) => {
  svg.getBoundingClientRect = () => ({ left: 0, top: 0, width: 800, height: 320, right: 800, bottom: 320, x: 0, y: 0, toJSON() {} }) as DOMRect;
  fireEvent(svg, new MouseEvent('pointermove', { bubbles: true, clientX }));
};

describe('GroupTractometryChart', () => {
  it('renders ribbon, group mean and one curve per subject with labels', () => {
    const { container } = render(<GroupTractometryChart result={result} />);
    expect(screen.getByRole('img')).toHaveAttribute('aria-label', 'Group tractometry profile for AF_left');
    expect(container.querySelectorAll('svg.gtm-chart__svg path')).toHaveLength(4);
    expect(screen.getByText('FA', { selector: 'text' })).toBeInTheDocument();
    expect(screen.getByText('100%')).toBeInTheDocument();
  });

  it('toggle hides individual subject curves', async () => {
    const { container } = render(<GroupTractometryChart result={result} />);
    await userEvent.click(screen.getByRole('checkbox', { name: /Show individual subjects/ }));
    expect(container.querySelectorAll('svg.gtm-chart__svg path')).toHaveLength(2);
  });

  it('hover shows node tooltip with group mean and per-subject values', async () => {
    const { container } = render(<GroupTractometryChart result={result} />);
    move(svgOf(container), 400);
    expect(await screen.findByText('Node 3 / 5')).toBeInTheDocument();
    expect(screen.getByText('0.6100')).toBeInTheDocument();
    expect(screen.getByText('± 0.0100')).toBeInTheDocument();
    expect(screen.getByText('sub-2')).toBeInTheDocument();
    expect(screen.getByText('0.6200')).toBeInTheDocument();
  });

  it('hover outside the plot area clears the tooltip; hiding subjects removes their rows', async () => {
    const { container } = render(<GroupTractometryChart result={result} />);
    const svg = svgOf(container);
    move(svg, 400);
    await screen.findByText('Node 3 / 5');
    await userEvent.click(screen.getByRole('checkbox'));
    expect(screen.queryByText('sub-1')).toBeNull();
    move(svg, 5);
    await waitFor(() => expect(screen.queryByText(/Node 3/)).toBeNull());
  });

  it('handles empty data without crashing', () => {
    const empty = { ...result, subjects: [], group_mean: [], group_std: [], n_points: 3 };
    const { container } = render(<GroupTractometryChart result={empty} />);
    expect(svgOf(container)).toBeInTheDocument();
  });

  it('does not render NaN tick labels when n_points is 1', () => {
    const one = { ...result, n_points: 1, group_mean: [0.4], group_std: [0.01],
      subjects: result.subjects.map((s: any) => ({ ...s, mean: [0.4] })) };
    const { container } = render(<GroupTractometryChart result={one} />);
    expect(container.textContent).not.toContain('NaN');
  });
});
