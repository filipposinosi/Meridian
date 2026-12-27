import React, { createContext, useContext, useState, useEffect, ReactNode, useCallback, useRef } from 'react';
import axios from 'axios';
import { apiUrl, BACKEND_UNREACHABLE_EVENT } from '../lib/apiBase';

interface RunData {
  run_id: string;
  subject_id: string;
  status: string;
  message: string;
  module_progress?: any[];
  elapsed?: number;
  queue_position?: number;
  module_time_averages?: Record<string, number>;
}

interface TrackedRunInfo {
  data: RunData;
  logs: string[];
  eventSource?: EventSource;
}

interface RunContextValue {
  runs: Record<string, TrackedRunInfo>;
  autoAddedModules: Record<string, string[]>;
  addRun: (runId: string, subjectId: string) => void;
  addSyntheticRun: (runId: string, subjectId: string, initial?: Partial<RunData> & { logs?: string[] }) => void;
  updateSyntheticRun: (runId: string, patch: Partial<RunData> & { logs?: string[]; appendLogs?: string[] }) => void;
  startMultipleRuns: (subjects: { subject_id: string; modules: string[]; moduleOptions: Record<string, any> }[], algorithm?: string | null) => Promise<void>;
  removeRun: (runId: string) => void;
  clearAllRuns: () => void;
  /** False while the backend is unreachable; runs then show as 'disconnected'. */
  backendOnline: boolean;
  /** Probe the backend immediately instead of waiting for the next backoff tick. */
  retryBackendNow: () => void;
}

const RunContext = createContext<RunContextValue | undefined>(undefined);

const RECONNECT_BASE_DELAY_MS = 1000;
const RECONNECT_MAX_DELAY_MS = 30000;
const PROBE_TIMEOUT_MS = 5000;
const LOG_FLUSH_INTERVAL_MS = 250;
const MAX_LOG_LINES = 5000;

const isActiveStatus = (status?: string) =>
  status === 'starting' || status === 'queued' || status === 'running' || status === 'cancelling' || status === 'waiting';

const isTerminalStatus = (status?: string) =>
  status === 'completed' || status === 'error' || status === 'failed' || status === 'cancelled' || status === 'skipped';

interface RunProviderProps {
  children: ReactNode;
}

export const RunProvider: React.FC<RunProviderProps> = ({ children }) => {
  const [runs, setRuns] = useState<Record<string, TrackedRunInfo>>({});
  const [autoAddedModules, setAutoAddedModules] = useState<Record<string, string[]>>({});
  const logStreamsRef = useRef<Record<string, EventSource>>({});
  const reconnectTimersRef = useRef<Record<string, ReturnType<typeof setTimeout>>>({});
  const reconnectDelaysRef = useRef<Record<string, number>>({});
  const runsRef = useRef<Record<string, TrackedRunInfo>>({});
  const mountedRef = useRef(true);
  const probeBackendRef = useRef<() => Promise<boolean>>(async () => true);
  const [backendOnline, setBackendOnline] = useState(true);
  const onlineRef = useRef(true);
  const [streamEpoch, setStreamEpoch] = useState(0);
  const probeDelayRef = useRef(RECONNECT_BASE_DELAY_MS);
  const probeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const probingRef = useRef(false);
  const pendingLogsRef = useRef<Record<string, string[]>>({});
  const logFlushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const terminalLogOpenedRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    runsRef.current = runs;
  }, [runs]);

  // Apply buffered log lines in a single state update (one render per flush, not per line).
  const flushLogs = useCallback(() => {
    if (logFlushTimerRef.current) {
      clearTimeout(logFlushTimerRef.current);
      logFlushTimerRef.current = null;
    }
    const pending = pendingLogsRef.current;
    pendingLogsRef.current = {};
    const ids = Object.keys(pending);
    if (ids.length === 0) return;
    setRuns(prev => {
      let next = prev;
      ids.forEach(id => {
        const cur = next[id];
        if (!cur) return;
        let logs = [...cur.logs, ...pending[id]];
        if (logs.length > MAX_LOG_LINES) logs = logs.slice(-MAX_LOG_LINES);
        next = { ...next, [id]: { ...cur, logs } };
      });
      return next;
    });
  }, []);

  const closeLogStream = useCallback((runId: string) => {
    flushLogs();
    const stream = logStreamsRef.current[runId];
    if (stream) {
      stream.close();
      delete logStreamsRef.current[runId];
    }
    setRuns(prev => {
      const current = prev[runId];
      if (!current?.eventSource) return prev;
      return {
        ...prev,
        [runId]: {
          ...current,
          eventSource: undefined
        }
      };
    });
  }, [flushLogs]);

  const cancelReconnect = useCallback((runId: string) => {
    const timer = reconnectTimersRef.current[runId];
    if (timer) {
      clearTimeout(timer);
      delete reconnectTimersRef.current[runId];
    }
    delete reconnectDelaysRef.current[runId];
  }, []);

  const ensureLogStream = useCallback((runId: string) => {
    if (logStreamsRef.current[runId]) return;

    const eventSource = new EventSource(apiUrl(`/run/${runId}/logs`));
    logStreamsRef.current[runId] = eventSource;
    eventSource.onopen = () => {
      reconnectDelaysRef.current[runId] = RECONNECT_BASE_DELAY_MS;
    };
    eventSource.onmessage = (e) => {
      reconnectDelaysRef.current[runId] = RECONNECT_BASE_DELAY_MS;
      (pendingLogsRef.current[runId] ||= []).push(e.data);
      if (!logFlushTimerRef.current) {
        logFlushTimerRef.current = setTimeout(flushLogs, LOG_FLUSH_INTERVAL_MS);
      }
    };

    eventSource.onerror = () => {
      closeLogStream(runId);
      if (onlineRef.current) void probeBackendRef.current();
      scheduleReconnect(runId);
    };

    // The backend replays the whole log from offset 0 on every connection, so start clean.
    delete pendingLogsRef.current[runId];
    setRuns(prev => {
      if (!prev[runId]) return prev;
      return {
        ...prev,
        [runId]: {
          ...prev[runId],
          logs: [],
          eventSource
        }
      };
    });
  }, [closeLogStream, flushLogs]);

  const scheduleReconnect = useCallback((runId: string) => {
    if (!mountedRef.current) return;
    if (reconnectTimersRef.current[runId]) return;

    const delay = reconnectDelaysRef.current[runId] ?? RECONNECT_BASE_DELAY_MS;
    reconnectTimersRef.current[runId] = setTimeout(() => {
      delete reconnectTimersRef.current[runId];
      const run = runsRef.current[runId];
      if (!mountedRef.current || !run || !isActiveStatus(run.data?.status)) return;
      ensureLogStream(runId);
    }, delay);
    reconnectDelaysRef.current[runId] = Math.min(delay * 2, RECONNECT_MAX_DELAY_MS);
  }, [ensureLogStream]);

  // Helper function to add a run to tracking
  const addRunToTracking = useCallback((runId: string, subjectId: string, initialData?: Partial<RunData>) => {
    setRuns(prev => {
      if (prev[runId]) {
        return {
          ...prev,
          [runId]: {
            ...prev[runId],
            data: {
              ...prev[runId].data,
              ...initialData,
              run_id: runId,
              subject_id: initialData?.subject_id || subjectId || prev[runId].data.subject_id
            }
          }
        };
      }

      // Create initial run info
      const runInfo: TrackedRunInfo = {
        data: {
          ...initialData,
          run_id: runId,
          subject_id: initialData?.subject_id || subjectId,
          status: 'starting',
          message: initialData?.message || 'Starting run...'
        },
        logs: []
      };

      return { ...prev, [runId]: runInfo };
    });
  }, []);

  const mergeRunData = useCallback((incomingRuns: any[]) => {
    const finishedRunIds: string[] = [];
    const runningRunIds: string[] = [];

    setRuns(prev => {
      let next = prev;
      incomingRuns.forEach((runData: any) => {
        const runId = runData.run_id;
        if (!runId) return;
        const existing = next[runId];
        const subjectId = runData.subject || runData.subject_id || existing?.data.subject_id || 'Unknown Subject';
        const merged: TrackedRunInfo = {
          data: {
            ...existing?.data,
            ...runData,
            run_id: runId,
            subject_id: subjectId
          },
          logs: existing?.logs || [],
          eventSource: existing?.eventSource
        };
        next = { ...next, [runId]: merged };

        if (runData.status === 'running') runningRunIds.push(runId);
        if (isTerminalStatus(runData.status)) finishedRunIds.push(runId);
      });
      return next;
    });

    runningRunIds.forEach(ensureLogStream);
    // Terminal runs: the backend ends /run/{id}/logs itself once the log is drained, so an open
    // stream is left alone (closing here could drop the final lines). A run that finished before
    // any stream was attached (fast failure) gets one so its logs are still available.
    finishedRunIds.forEach(runId => {
      if (logStreamsRef.current[runId] || terminalLogOpenedRef.current.has(runId)) return;
      if ((runsRef.current[runId]?.logs.length ?? 0) > 0 || pendingLogsRef.current[runId]?.length) return;
      terminalLogOpenedRef.current.add(runId);
      ensureLogStream(runId);
    });
  }, [ensureLogStream]);

  const markOffline = useCallback(() => {
    if (!mountedRef.current || !onlineRef.current) return;
    onlineRef.current = false;
    probeDelayRef.current = RECONNECT_BASE_DELAY_MS;
    setBackendOnline(false);
    // Runs we can no longer observe must not keep claiming 'running'.
    setRuns(prev => {
      let next = prev;
      Object.entries(prev).forEach(([id, info]) => {
        if (isActiveStatus(info.data.status)) {
          next = { ...next, [id]: { ...info, data: { ...info.data, status: 'disconnected' } } };
        }
      });
      return next;
    });
  }, []);

  const resyncRuns = useCallback(async () => {
    const ids = Object.entries(runsRef.current)
      .filter(([, info]) => info.data.status === 'disconnected')
      .map(([id]) => id);
    if (ids.length === 0) return;
    try {
      const resp = await axios.post(apiUrl('/runs/status'), { run_ids: ids });
      if (Array.isArray(resp.data?.runs)) mergeRunData(resp.data.runs);
    } catch {
      // The fresh /runs/stream connection will re-announce active runs.
    }
  }, [mergeRunData]);

  const probeBackend = useCallback(async (): Promise<boolean> => {
    if (probingRef.current) return false;
    probingRef.current = true;
    try {
      await axios.get(apiUrl('/health'), { timeout: PROBE_TIMEOUT_MS });
      if (!mountedRef.current) return true;
      if (!onlineRef.current) {
        onlineRef.current = true;
        setBackendOnline(true);
        setStreamEpoch(e => e + 1);
        void resyncRuns();
      }
      return true;
    } catch (error: any) {
      // Any HTTP response means the process is alive.
      if (error?.response) {
        if (!onlineRef.current) {
          onlineRef.current = true;
          setBackendOnline(true);
          setStreamEpoch(e => e + 1);
          void resyncRuns();
        }
        return true;
      }
      markOffline();
      return false;
    } finally {
      probingRef.current = false;
    }
  }, [markOffline, resyncRuns]);

  probeBackendRef.current = probeBackend;

  const retryBackendNow = useCallback(() => {
    if (probeTimerRef.current) {
      clearTimeout(probeTimerRef.current);
      probeTimerRef.current = null;
    }
    probeDelayRef.current = RECONNECT_BASE_DELAY_MS;
    void probeBackend().then(ok => {
      if (!ok && mountedRef.current && !onlineRef.current) scheduleProbe();
    });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [probeBackend]);

  const scheduleProbe = useCallback(() => {
    if (probeTimerRef.current || !mountedRef.current) return;
    const delay = probeDelayRef.current;
    probeTimerRef.current = setTimeout(async () => {
      probeTimerRef.current = null;
      const ok = await probeBackend();
      if (!ok && mountedRef.current && !onlineRef.current) {
        probeDelayRef.current = Math.min(delay * 2, RECONNECT_MAX_DELAY_MS);
        scheduleProbe();
      }
    }, delay);
  }, [probeBackend]);

  // While offline, probe with exponential backoff until the backend answers.
  useEffect(() => {
    if (!backendOnline) scheduleProbe();
    return () => {
      if (probeTimerRef.current) {
        clearTimeout(probeTimerRef.current);
        probeTimerRef.current = null;
      }
    };
  }, [backendOnline, scheduleProbe]);

  // Other axios calls report network failures via a window event; verify with a probe.
  useEffect(() => {
    const onUnreachable = () => { void probeBackend(); };
    window.addEventListener(BACKEND_UNREACHABLE_EVENT, onUnreachable);
    return () => window.removeEventListener(BACKEND_UNREACHABLE_EVENT, onUnreachable);
  }, [probeBackend]);

  // Subscribe to a single server-pushed stream instead of polling on an interval.
  // The backend only emits when run state actually changes, and the connection idles for free when nothing is running.
  useEffect(() => {
    const source = new EventSource(apiUrl('/runs/stream'));

    source.onopen = () => {
      if (!onlineRef.current) void probeBackend();
    };

    source.onerror = () => {
      // EventSource retries on its own, but a dead backend must be surfaced.
      void probeBackend();
    };

    source.onmessage = (e) => {
      try {
        const incomingRuns = JSON.parse(e.data);
        if (Array.isArray(incomingRuns)) mergeRunData(incomingRuns);
      } catch (error) {
        // Malformed payload; wait for the next event
      }
    };

    return () => {
      source.close();
    };
  }, [mergeRunData, probeBackend, streamEpoch]);

  const addRun = (runId: string, subjectId: string) => {
    addRunToTracking(runId, subjectId);
  };

  const addSyntheticRun = useCallback((runId: string, subjectId: string, initial?: Partial<RunData> & { logs?: string[] }) => {
    const { logs: initLogs, ...rest } = initial ?? {};
    addRunToTracking(runId, subjectId, rest as Partial<RunData>);
    if (initLogs && initLogs.length) {
      setRuns(prev => {
        if (!prev[runId]) return prev;
        return { ...prev, [runId]: { ...prev[runId], logs: [...(prev[runId].logs || []), ...initLogs] } };
      });
    }
  }, [addRunToTracking]);

  const updateSyntheticRun = useCallback((runId: string, patch: Partial<RunData> & { logs?: string[]; appendLogs?: string[] }) => {
    const { logs: replaceLogs, appendLogs, ...dataPatch } = patch as any;
    setRuns(prev => {
      const cur = prev[runId];
      if (!cur) return prev;
      let nextLogs = cur.logs;
      if (replaceLogs !== undefined) nextLogs = replaceLogs;
      else if (appendLogs && appendLogs.length) nextLogs = [...nextLogs, ...appendLogs];
      return {
        ...prev,
        [runId]: {
          ...cur,
          data: { ...cur.data, ...dataPatch },
          logs: nextLogs,
        }
      };
    });
  }, []);

  const startMultipleRuns = async (
    subjects: { subject_id: string; modules: string[]; moduleOptions: Record<string, any> }[],
    algorithm?: string | null
  ) => {
    if (subjects.length === 0) return;

    // Extract subject IDs and use the first subject's modules/options
    // (assuming all subjects have the same configuration in multi-subject mode)
    const subjectIds = subjects.map(s => s.subject_id);
    const modules = subjects[0].modules;
    const moduleOptions = subjects[0].moduleOptions;


    // Send single request to backend - backend will queue all runs
    const response = await axios.post(apiUrl('/multi-run'), {
      subject_ids: subjectIds,
      modules,
      algorithm: algorithm || null,
      module_options: moduleOptions
    });

    if (response.data.run_ids && response.data.run_ids.length > 0) {
      // Start tracking all returned run IDs
      response.data.run_ids.forEach((runId: string, index: number) => {
        addRunToTracking(runId, subjectIds[index]);
      });
      
      // Store auto-added modules info for display
      if (response.data.auto_added_modules) {
        setAutoAddedModules(response.data.auto_added_modules);
      }
    } else {
      throw new Error('Failed to start runs: no run IDs returned');
    }
  };

  const removeRun = useCallback((runId: string) => {
    const runInfo = runsRef.current[runId];
    if (!runInfo) {
      return;
    }

    cancelReconnect(runId);
    closeLogStream(runId);
    terminalLogOpenedRef.current.delete(runId);

    // Remove from state
    setRuns(prev => {
      const next = { ...prev };
      delete next[runId];
      return next;
    });
  }, [cancelReconnect, closeLogStream]);

  const clearAllRuns = useCallback(() => {
    // Clean up all resources
    Object.keys(reconnectTimersRef.current).forEach(cancelReconnect);
    Object.keys(logStreamsRef.current).forEach(closeLogStream);

    setRuns({});
  }, [cancelReconnect, closeLogStream]);

  // Listen for reset events from components
  useEffect(() => {
    const handleResetRun = (event: CustomEvent) => {
      const { runId } = event.detail || {};
      if (runId) {
        removeRun(runId);
      } else {
        // Legacy support for clearing all runs
        clearAllRuns();
      }
    };

    window.addEventListener('meridian:resetRun', handleResetRun as EventListener);
    return () => {
      window.removeEventListener('meridian:resetRun', handleResetRun as EventListener);
    };
  }, [removeRun, clearAllRuns]);

  // Cleanup on unmount
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      Object.values(reconnectTimersRef.current).forEach(timer => clearTimeout(timer));
      reconnectTimersRef.current = {};
      if (logFlushTimerRef.current) clearTimeout(logFlushTimerRef.current);
      logFlushTimerRef.current = null;
      pendingLogsRef.current = {};
      Object.values(logStreamsRef.current).forEach(stream => stream.close());
      logStreamsRef.current = {};
    };
  }, []);

  const value: RunContextValue = {
    runs,
    autoAddedModules,
    addRun,
    addSyntheticRun,
    updateSyntheticRun,
    startMultipleRuns,
    removeRun,
    clearAllRuns,
    backendOnline,
    retryBackendNow
  };

  return (
    <RunContext.Provider value={value}>
      {children}
    </RunContext.Provider>
  );
};

export const useRuns = (): RunContextValue => {
  const context = useContext(RunContext);
  if (!context) {
    throw new Error('useRuns must be used within a RunProvider');
  }
  return context;
};
