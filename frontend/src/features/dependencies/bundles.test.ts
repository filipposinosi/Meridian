import { describe, expect, it } from 'vitest';
import { DEPENDENCY_BUNDLES, formatBytes, installOrder, sizeBytes } from './bundles';

describe('dependency bundles', () => {
  it('match the requested grouping', () => {
    expect(Object.fromEntries(DEPENDENCY_BUNDLES.map((b) => [b.id, b.deps]))).toEqual({
      core: ['docker', 'synthstrip'],
      tractography: ['docker', 'scilpy', 'tractseg'],
      segmentation: ['docker', 'gliomoda', 'synthseg'],
    });
  });

  it('parses backend size estimates', () => {
    expect(sizeBytes('~1.5 GB Docker image')).toBe(1.5e9);
    expect(sizeBytes('~150 MB')).toBe(150e6);
    expect(sizeBytes(undefined)).toBe(0);
    expect(formatBytes(12.6e9)).toBe('~13 GB');
  });

  it('installs Docker before what runs in it', () => {
    const req: Record<string, string[]> = { synthstrip: ['docker'] };
    expect(installOrder(['synthstrip', 'tractseg', 'docker'], (k) => req[k])).toEqual(['docker', 'synthstrip', 'tractseg']);
  });
});
