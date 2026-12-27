import { useCallback, useRef, useState } from 'react';
import axios from 'axios';
import { apiUrl, getApiErrorMessage } from '../../lib/apiBase';
import { useTranslation } from '../../locales/useTranslation';
import { useNotifications } from '../../components/Notifications';

/** Dispatched on window when an install finishes, so other views can re-check availability. */
export const DEPENDENCIES_CHANGED = 'meridian:dependencies-changed';

export interface Dependency {
  name: string;
  description: string;
  installed: boolean;
  version?: string;
  error?: string;
  installable: boolean;
  /** True when Meridian installed it and can remove it (managed dir / image). */
  uninstallable?: boolean;
  /** 'host' = system tool, 'python' = pip/git module. Provided by the backend. */
  category?: 'host' | 'python';
  /** 'not_running' = installed but its daemon is down (Docker). */
  state?: 'installed' | 'not_installed' | 'not_running';
  /** Settings → Dependencies section. */
  group?: 'runtime' | 'imaging' | 'tractography' | 'segmentation' | 'ai';
  /** Dependency keys this one needs (e.g. ['docker']). */
  requires?: string[];
  install_command?: string;
  config_key?: string;
  script_path?: string;
  install_instructions?: any;
  os?: string;
  size_estimate?: string;
}

export interface InstallStatus {
  status: 'idle' | 'installing' | 'completed' | 'error';
  progress: number;
  error_msg?: string;
  /** 'waiting_daemon' while Docker boots after install/start. */
  phase?: string | null;
  logs: string[];
}

const NETWORK_ERROR = /network|connection|resolve|timed? ?out|offline|unreachable|name or service|urlopen|max retries|ssl|proxy|temporary failure/i;
export const isNetworkError = (msg?: string | null) => !!msg && NETWORK_ERROR.test(msg);

/** Load optional dependencies and run installs with SSE progress. `silent` suppresses toasts. */
export function useDependencies({ silent = false }: { silent?: boolean } = {}) {
  const { t } = useTranslation();
  const { addNotification } = useNotifications();
  const [dependencies, setDependencies] = useState<Record<string, Dependency>>({});
  const [dependenciesLoading, setDependenciesLoading] = useState(false);
  const [dependenciesError, setDependenciesError] = useState<string | null>(null);
  const [installStatuses, setInstallStatuses] = useState<Record<string, InstallStatus>>({});
  const streamsRef = useRef<Record<string, EventSource>>({});
  const statusesRef = useRef(installStatuses);
  statusesRef.current = installStatuses;
  const notify = (msg: string, kind: 'success' | 'error' | 'info') => { if (!silent) addNotification(msg, kind); };

  const closeStreams = useCallback(() => {
    Object.values(streamsRef.current).forEach(source => source.close());
    streamsRef.current = {};
  }, []);

  const load = useCallback(async (quiet = false) => {
    if (!quiet) setDependenciesLoading(true);
    try {
      const response = await axios.get(apiUrl('/dependencies'));
      setDependencies(response.data);
      setDependenciesError(null);
    } catch (error) {
      if (!quiet) setDependenciesError(getApiErrorMessage(error) || t('settings.dependenciesLoadError'));
      else addNotification(t('settings.dependenciesLoadError'), 'error');
    } finally {
      if (!quiet) setDependenciesLoading(false);
    }
  }, [t, addNotification]);

  const stream = (depKey: string, start: boolean) => new Promise<'completed' | 'error'>((resolve) => {
    streamsRef.current[depKey]?.close();
    const eventSource = new EventSource(apiUrl(`/dependencies/${depKey}/stream`));
    streamsRef.current[depKey] = eventSource;
    const finish = () => {
      eventSource.close();
      if (streamsRef.current[depKey] === eventSource) delete streamsRef.current[depKey];
    };
    // EventSource auto-reconnects after transient errors; only give up after several in a row.
    const MAX_CONSECUTIVE_ERRORS = 3;
    let consecutiveErrors = 0;
    eventSource.onmessage = (event) => {
      consecutiveErrors = 0;
      let status: InstallStatus;
      try {
        status = JSON.parse(event.data);
      } catch {
        return;
      }
      setInstallStatuses(prev => ({ ...prev, [depKey]: status }));
      if (status.status === 'completed') {
        notify(t(start ? 'settings.dockerStarted' : 'settings.installSuccess'), 'success');
        finish();
        setDependencies(prev => ({ ...prev, [depKey]: { ...prev[depKey], installed: true, error: undefined } }));
        setInstallStatuses(prev => { const next = { ...prev }; delete next[depKey]; return next; });
        load(true);
        window.dispatchEvent(new Event(DEPENDENCIES_CHANGED));
        resolve('completed');
      } else if (status.status === 'error') {
        notify(t('settings.installFailed') + ': ' + (status.error_msg || ''), 'error');
        finish();
        resolve('error');
      }
    };
    eventSource.onerror = () => {
      consecutiveErrors += 1;
      if (consecutiveErrors < MAX_CONSECUTIVE_ERRORS && eventSource.readyState !== 2) return;
      // Do not leave the row 'installing' forever: surface an error with Retry.
      finish();
      setInstallStatuses(prev => ({
        ...prev,
        [depKey]: { ...(prev[depKey] ?? { progress: 0, logs: [] }), status: 'error', error_msg: t('settings.installConnectionLost') } as InstallStatus,
      }));
      resolve('error');
    };
  });

  /** Resolves once the job finishes; 'error' also covers a failed start. */
  const runJob = useCallback(async (depKey: string, url: string, body?: object, start = false): Promise<'completed' | 'error'> => {
    // Optimistic: flips the row to 'installing' immediately so a second click cannot double-submit.
    if (statusesRef.current[depKey]?.status === 'installing') return 'error';
    setInstallStatuses(prev => ({ ...prev, [depKey]: { status: 'installing', progress: 0, logs: [] } as InstallStatus }));
    try {
      await axios.post(apiUrl(url), body);
      notify(t(start ? 'settings.dockerStarting' : 'settings.installStarted'), 'info');
      return await stream(depKey, start);
    } catch (error: any) {
      const detail = error.response?.data?.detail || t('settings.installError');
      setInstallStatuses(prev => ({ ...prev, [depKey]: { status: 'error', progress: 0, logs: [], error_msg: String(detail) } }));
      notify(detail, 'error');
      return 'error';
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [t, load]);

  /** Remove a managed dependency; resolves true on success. */
  const uninstall = useCallback(async (depKey: string): Promise<boolean> => {
    setInstallStatuses(prev => ({ ...prev, [depKey]: { status: 'installing', progress: 0, logs: [], phase: 'uninstalling' } as InstallStatus }));
    const clear = () => setInstallStatuses(prev => { const next = { ...prev }; delete next[depKey]; return next; });
    try {
      await axios.post(apiUrl(`/dependencies/${depKey}/uninstall`));
      clear();
      notify(t('settings.depUninstalled', { name: dependencies[depKey]?.name ?? depKey }), 'success');
      await load(true);
      window.dispatchEvent(new Event(DEPENDENCIES_CHANGED));
      return true;
    } catch (error: any) {
      clear();
      notify(`${t('settings.depUninstallFailed')}: ${error.response?.data?.detail || ''}`, 'error');
      return false;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [t, load, dependencies]);

  const install = useCallback((depKey: string) => runJob(depKey, '/dependencies/install', { dep_key: depKey }), [runJob]);
  /** Launch an installed Docker Desktop and wait for its daemon. */
  const startDocker = useCallback(() => runJob('docker', '/dependencies/docker/start', undefined, true), [runJob]);

  return { dependencies, dependenciesLoading, dependenciesError, installStatuses, load, install, uninstall, startDocker, closeStreams };
}
