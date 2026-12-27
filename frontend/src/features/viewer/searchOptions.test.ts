import { describe, it, expect } from 'vitest';
import {
  rgbaToCss, buildFileSearchOptions, buildTractSearchOptions, buildNetworkSearchOptions,
  encodeNetworkOption, parseNetworkOption,
} from './searchOptions';
import type { AtlasInfo } from './searchOptions';
import type { TreeNode } from './fileTree';

const noSkin = { available: false, path: 'skin', label: 'Skin', color: 'pink' };

describe('rgbaToCss', () => {
  it('normalises alpha to 0..1', () => {
    expect(rgbaToCss([1, 2, 3, 255])).toBe('rgba(1, 2, 3, 1)');
    expect(rgbaToCss([1, 2, 3, 0])).toBe('rgba(1, 2, 3, 0)');
  });
});

describe('buildFileSearchOptions', () => {
  const tree: TreeNode = {
    name: 'r', path: 'r', type: 'dir',
    children: [
      { name: 'a.nii.gz', path: 'r/a.nii.gz', type: 'file' },
      { name: 'b.nii', path: 'r/b.nii', type: 'file', display: 'B disp' },
      { name: 'x.tck', path: 'r/x.tck', type: 'file' },
    ],
  };
  it('returns [] for empty inputs', () => {
    expect(buildFileSearchOptions(null, [], noSkin)).toEqual([]);
  });
  it('lists volumes not already layers', () => {
    expect(buildFileSearchOptions(tree, [{ path: 'r/a.nii.gz' }], noSkin)).toEqual([{ value: 'r/b.nii', label: 'B disp' }]);
  });
  it('prepends the skin option only when available', () => {
    const opts = buildFileSearchOptions(tree, [], { ...noSkin, available: true });
    expect(opts[0]).toEqual({ value: 'skin', label: 'Skin', color: 'pink' });
    expect(opts.map(o => o.value)).toEqual(['skin', 'r/a.nii.gz', 'r/b.nii']);
  });
});

describe('buildTractSearchOptions', () => {
  const color = (p: string): [number, number, number, number] => (p.endsWith('1.tck') ? [255, 0, 0, 255] : [0, 0, 255, 128]);
  const groups = [
    { key: 'af', tracts: [{ name: 'AF_L.tck', path: '/t/AF_L.tck' }, { name: 'AF_L_v2.trk', path: '/t/AF_L_v2.trk' }] },
    { key: 'cst1', tracts: [{ name: 'CST1.tck', path: '/t/CST1.tck' }] },
  ];
  it('returns [] for no groups', () => {
    expect(buildTractSearchOptions([], new Set(), color)).toEqual([]);
  });
  it('strips .tck/.trk from labels, flags variants and formats colors', () => {
    expect(buildTractSearchOptions(groups, new Set(), color)).toEqual([
      { value: '/t/AF_L.tck', label: 'AF_L', color: 'rgba(0, 0, 255, 0.5019607843137255)', isVariant: false },
      { value: '/t/AF_L_v2.trk', label: 'AF_L_v2', color: 'rgba(0, 0, 255, 0.5019607843137255)', isVariant: true },
      { value: '/t/CST1.tck', label: 'CST1', color: 'rgba(255, 0, 0, 1)', isVariant: false },
    ]);
  });
  it('omits selected tracts and drops empty groups, keeping variant flag by original index', () => {
    const out = buildTractSearchOptions(groups, new Set(['/t/AF_L.tck', '/t/CST1.tck']), color);
    expect(out.map(o => [o.value, o.isVariant])).toEqual([['/t/AF_L_v2.trk', true]]);
  });
});

describe('network options', () => {
  const atlas = (id: string): AtlasInfo => ({
    atlas_id: id, dseg_path: `/d/${id}.nii.gz`,
    networks_7: ['Vis', 'Default'], networks_17: ['VisCent'],
    networks_7_indices: {}, networks_17_indices: {},
  });
  const name = (n: string) => `disp:${n}`;
  const col = (): [number, number, number, number] => [10, 20, 30, 255];

  it('returns [] for no atlases', () => {
    expect(buildNetworkSearchOptions([], new Set(), new Set(), name, col)).toEqual([]);
  });

  it('builds exact options for 2 atlases x {7,17}', () => {
    const out = buildNetworkSearchOptions([atlas('A'), atlas('B')], new Set(), new Set(), name, col);
    expect(out.map(o => [o.value, o.label, o.meta])).toEqual([
      ['A::7networks::Vis', 'disp:Vis', "A · Yeo's 7 networks"],
      ['A::7networks::Default', 'disp:Default', "A · Yeo's 7 networks"],
      ['A::17networks::VisCent', 'disp:VisCent', "A · Yeo's 17 networks"],
      ['B::7networks::Vis', 'disp:Vis', "B · Yeo's 7 networks"],
      ['B::7networks::Default', 'disp:Default', "B · Yeo's 7 networks"],
      ['B::17networks::VisCent', 'disp:VisCent', "B · Yeo's 17 networks"],
    ]);
    expect(out[0].color).toBe('rgba(10, 20, 30, 1)');
    expect(parseNetworkOption(out[2].value)).toEqual({ atlasId: 'A', netType: '17networks', net: 'VisCent' });
  });

  it('excludes selected and loading networks per atlas/type', () => {
    const out = buildNetworkSearchOptions(
      [atlas('A'), atlas('B')],
      new Set(['A::7networks::Vis']), new Set(['B::17networks::VisCent']), name, col,
    );
    expect(out.map(o => o.value)).toEqual([
      'A::7networks::Default', 'A::17networks::VisCent', 'B::7networks::Vis', 'B::7networks::Default',
    ]);
  });

  it('encode/parse round-trip, keeping "::" inside network names, rejecting bad input', () => {
    expect(encodeNetworkOption('A', '7networks', 'x')).toBe('A::7networks::x');
    expect(parseNetworkOption('A::17networks::a::b')).toEqual({ atlasId: 'A', netType: '17networks', net: 'a::b' });
    expect(parseNetworkOption('A::5networks::x')).toBeNull();
    expect(parseNetworkOption('A::7networks')).toBeNull();
    expect(parseNetworkOption('')).toBeNull();
  });
});
