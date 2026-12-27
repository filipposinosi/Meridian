import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import axios from 'axios';

vi.mock('@niivue/niivue', async () => (await import('../test/mocks/niivue')).niivueModuleMock());

vi.mock('../contexts/SettingsContext', () => ({
  useSettings: () => ({ settings: { general: {}, viewer: {} }, updateSetting: vi.fn(), loadError: null }),
}));
vi.mock('./RunContext', () => ({
  useRuns: () => ({ runs: [], addRun: vi.fn(), addSyntheticRun: vi.fn(), updateSyntheticRun: vi.fn() }),
}));
vi.mock('./Notifications', () => ({
  useNotifications: () => ({ addNotification: vi.fn() }),
}));

import SubjectRecap from './SubjectRecap';
import { resetNiivueMock } from '../test/mocks/niivue';

const tree = {
  name: 'subject-001',
  path: '',
  type: 'dir',
  children: [
    { name: 'sub-subject-001_T1w.nii.gz', path: 'sub-subject-001/anat/sub-subject-001_T1w.nii.gz', type: 'file' },
    { name: 'CST_L.tck', path: 'processed/tracts/CST_L.tck', type: 'file' },
  ],
};

describe('SubjectRecap smoke', () => {
  beforeEach(() => {
    // Wide window: the index panel starts open.
    Object.defineProperty(window, 'innerWidth', { value: 1440, configurable: true });
    resetNiivueMock();
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, String(v)),
      removeItem: (k: string) => void store.delete(k),
      clear: () => store.clear(),
    });
    vi.spyOn(axios, 'get').mockImplementation(async (url: string) => {
      if (url.endsWith('/nifti-tree')) return { data: tree } as never;
      if (url.endsWith('/tract-files')) return { data: { files: [{ name: 'CST_L.tck', path: 'processed/tracts/CST_L.tck' }] } } as never;
      if (url.endsWith('/parcellation-atlases')) return { data: { atlases: [] } } as never;
      return { data: {} } as never;
    });
    vi.spyOn(axios, 'delete').mockResolvedValue({ data: {} } as never);
    vi.spyOn(axios, 'post').mockResolvedValue({ data: {} } as never);
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 404, json: async () => ({}), text: async () => '', arrayBuffer: async () => new ArrayBuffer(0) })));
  });

  it('mounts the left rail with all five categories and the index panel', async () => {
    const { container } = render(<SubjectRecap subject="subject-001" onProceed={vi.fn()} onBack={vi.fn()} />);
    await waitFor(() => expect(container.querySelector('.index-rail')).not.toBeNull());
    const tabs = Array.from(container.querySelectorAll('.index-rail [role="tab"]')).map(e => e.textContent ?? '');
    ['Layers', 'Tracts', 'Structures', 'Networks', 'Plans'].forEach(n => expect(tabs.some(t => t.startsWith(n))).toBe(true));
    expect(container.querySelector('.index-panel')).not.toBeNull();
  });

});
