import type { ComboOption } from '../../components/ui';
import type { TractGroup } from './tractNames';
import type { TreeNode } from './fileTree';
import { flattenNiftiFiles, isHiddenFromFiles } from './fileTree';

export type Rgba = [number, number, number, number];
export type NetworkType = '7networks' | '17networks';

export interface AtlasInfo {
  atlas_id: string;
  dseg_path: string;
  networks_7: string[];
  networks_17: string[];
  networks_7_indices: Record<string, number[]>;
  networks_17_indices: Record<string, number[]>;
}

export const rgbaToCss = (c: [number, number, number, number]) => `rgba(${c[0]}, ${c[1]}, ${c[2]}, ${(c[3] ?? 255) / 255})`;

export const buildFileSearchOptions = (
  tree: TreeNode | null,
  layers: { path: string }[],
  skin: { available: boolean; path: string; label: string; color: string },
): ComboOption[] => [
  // Generated "Skin" surface from the original (non skull-stripped) preprocessed T1w
  ...(skin.available ? [{ value: skin.path, label: skin.label, color: skin.color }] : []),
  ...flattenNiftiFiles(tree)
    .filter(f => !isHiddenFromFiles(f.path) && !layers.some(layer => layer.path === f.path))
    .map(f => ({ value: f.path, label: f.name })),
];

export const buildTractSearchOptions = (
  groups: TractGroup[],
  selectedTracts: Set<string>,
  getTractColor: (path: string) => Rgba,
): ComboOption[] =>
  groups.flatMap(g => {
    const available = g.tracts.filter(t => !selectedTracts.has(t.path));
    if (available.length === 0) return [];
    return available.map(t => {
      const originalIdx = g.tracts.findIndex(x => x.path === t.path);
      return {
        value: t.path,
        label: t.name.replace(/\.(tck|trk)$/i, ''),
        color: rgbaToCss(getTractColor(t.path)),
        isVariant: originalIdx !== 0,
      };
    });
  });

export const encodeNetworkOption = (atlasId: string, netType: NetworkType, net: string) => `${atlasId}::${netType}::${net}`;

export const parseNetworkOption = (value: string): { atlasId: string; netType: NetworkType; net: string } | null => {
  const [atlasId, netType, ...netParts] = value.split('::');
  const net = netParts.join('::');
  if (!atlasId || (netType !== '7networks' && netType !== '17networks') || !net) return null;
  return { atlasId, netType, net };
};

export const buildNetworkSearchOptions = (
  atlases: AtlasInfo[],
  selectedNetworks: Set<string>,
  networkLoading: Set<string>,
  getNetworkDisplayName: (net: string) => string,
  getNetworkBaseColor: (net: string) => Rgba,
): ComboOption[] => atlases.flatMap(atlas => {
  const groups: Array<{ type: NetworkType; label: string; networks: string[] }> = [
    { type: '7networks', label: "Yeo's 7 networks", networks: atlas.networks_7 },
    { type: '17networks', label: "Yeo's 17 networks", networks: atlas.networks_17 },
  ];
  return groups.flatMap(group => group.networks
    .filter(net => {
      const compoundKey = `${atlas.atlas_id}::${group.type}::${net}`;
      return !selectedNetworks.has(compoundKey) && !networkLoading.has(compoundKey);
    })
    .map(net => ({
      value: encodeNetworkOption(atlas.atlas_id, group.type, net),
      label: getNetworkDisplayName(net),
      meta: `${atlas.atlas_id} · ${group.label}`,
      color: rgbaToCss(getNetworkBaseColor(net)),
    })));
});
