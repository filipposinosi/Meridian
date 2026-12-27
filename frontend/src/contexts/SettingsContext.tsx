import React, { createContext, useContext, useState, useEffect, useRef, ReactNode } from 'react';
import axios from 'axios';
import { apiUrl } from '../lib/apiBase';

interface SavedPipeline {
  id: string;
  name: string;
  modules: string[];
  module_settings: Record<string, any>;
  created_at: string;
}

interface Settings {
  general: {
    /** null until the user saves a language; the detected/migrated UI language stays in effect. */
    language: string | null;
    theme: string;
    startLayout?: 'hero' | 'grid';
    registrationCoarsestLevel?: number;
    registrationFinestLevel?: number;
    freesurfer_license_path?: string | null;
    setupWizardCompleted?: boolean;
    researchDisclaimer?: { version: number; acceptedAt: string; appVersion?: string } | null;
  };
  user_preferences: {
    saved_pipelines: SavedPipeline[];
    default_pipeline_id: string | null;
  };
  modules: Record<string, any>;
}

interface SettingsContextType {
  settings: Settings;
  loading: boolean;
  /** True when the last settings load failed; `settings` then holds defaults. */
  loadError: boolean;
  /** Persist a setting. Writes are serialized; state ends up holding the backend-sanitized value. */
  updateSetting: (category: keyof Settings, key: string, value: any) => Promise<void>;
  /** Optimistic local-only update (no request) so controlled inputs follow the user while a save is debounced. */
  setSettingLocal: (category: keyof Settings, key: string, value: any) => void;
  reloadSettings: () => Promise<void>;
}

const defaultSettings: Settings = {
  general: {
    language: null,
    theme: 'light',
    startLayout: 'hero',
    registrationCoarsestLevel: 4,
    registrationFinestLevel: 1,
    freesurfer_license_path: null,
    setupWizardCompleted: false,
    researchDisclaimer: null
  },
  user_preferences: {
    saved_pipelines: [],
    default_pipeline_id: null
  },
  modules: {}
};

const SettingsContext = createContext<SettingsContextType | undefined>(undefined);

export const SettingsProvider: React.FC<{ children: ReactNode }> = ({ children }) => {
  const [settings, setSettings] = useState<Settings>(defaultSettings);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);

  const loadSettings = async () => {
    setLoading(true);
    try {
      const response = await axios.get(apiUrl('/settings'));
      setSettings(response.data);
      setLoadError(false);
    } catch (error) {
      setLoadError(true);
    } finally {
      setLoading(false);
    }
  };

  // Writes go through one promise chain so they reach the backend (and disk) in call order.
  const queueRef = useRef<Promise<unknown>>(Promise.resolve());
  // Per-key edit counter: a response is applied only when no newer edit of that key happened meanwhile.
  const editSeqRef = useRef<Record<string, number>>({});
  const bump = (category: string, key: string) => {
    const id = `${category}:${key}`;
    editSeqRef.current[id] = (editSeqRef.current[id] ?? 0) + 1;
    return editSeqRef.current[id];
  };

  const assign = (category: keyof Settings, key: string, value: any) =>
    setSettings(prev => ({ ...prev, [category]: { ...prev[category], [key]: value } }));

  const setSettingLocal = (category: keyof Settings, key: string, value: any) => {
    bump(category, key);
    assign(category, key, value);
  };

  const updateSetting = (category: keyof Settings, key: string, value: any): Promise<void> => {
    const seq = bump(category, key);
    const run = async () => {
      const response = await axios.put(apiUrl('/settings'), { category, key, value });
      if (editSeqRef.current[`${category}:${key}`] !== seq) return;
      const saved = response?.data && 'value' in response.data ? response.data.value : value;
      assign(category, key, saved);
    };
    const result = queueRef.current.then(run, run);
    queueRef.current = result.catch(() => undefined);
    return result;
  };

  useEffect(() => {
    loadSettings();
  }, []);

  return (
    <SettingsContext.Provider value={{ settings, loading, loadError, updateSetting, setSettingLocal, reloadSettings: loadSettings }}>
      {children}
    </SettingsContext.Provider>
  );
};

export const useSettings = () => {
  const context = useContext(SettingsContext);
  if (!context) {
    throw new Error('useSettings must be used within a SettingsProvider');
  }
  return context;
};
