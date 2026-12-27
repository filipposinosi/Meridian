import { useCallback, useEffect, useRef, useState } from 'react';
import axios from 'axios';
import { API_BASE as API, getApiErrorMessage } from '../../lib/apiBase';
import { DEPENDENCIES_CHANGED } from '../dependencies/useDependencies';

const POLL_MS = 1500;

interface Options {
  subject: string;
  /** Called with the brain image and mask paths and the source path (subject-relative) when a job finishes. */
  onDone: (outputs: { brain: string; mask: string; source: string }) => void | Promise<void>;
  notify: (msg: string, kind: 'success' | 'error') => void;
  doneMsg: string;
  failedMsg: string;
  missingMsg: string;
}

/** Standalone SynthStrip jobs for viewer volumes: availability, per-path running state, polling. */
export function useSkullStrip({ subject, onDone, notify, doneMsg, failedMsg, missingMsg }: Options) {
  const [available, setAvailable] = useState(false);
  const [reason, setReason] = useState<string | undefined>(missingMsg);
  const [running, setRunning] = useState<Record<string, boolean>>({});
  // `mounted` only flips on unmount; a run is live while mounted AND still on the subject it started for.
  const mounted = useRef(true);
  const subjectRef = useRef(subject);
  subjectRef.current = subject;
  const cb = useRef({ onDone, notify, doneMsg, failedMsg });
  cb.current = { onDone, notify, doneMsg, failedMsg };

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    let alive = true; // scoped to this effect run: a missingMsg change must not touch in-flight jobs
    const check = () => axios.get(`${API}/dependencies/synthstrip`).then(
      (r) => { if (alive) { setAvailable(!!r.data?.installed); setReason(r.data?.installed ? undefined : (r.data?.error || missingMsg)); } },
      () => { if (alive) { setAvailable(false); setReason(missingMsg); } },
    );
    check();
    // SynthStrip is installed in Settings (an in-app modal) or outside the app: re-check after either.
    window.addEventListener('focus', check);
    window.addEventListener(DEPENDENCIES_CHANGED, check);
    return () => { alive = false; window.removeEventListener('focus', check); window.removeEventListener(DEPENDENCIES_CHANGED, check); };
  }, [missingMsg]);

  const run = useCallback(async (path: string) => {
    setRunning(prev => ({ ...prev, [path]: true }));
    const live = () => mounted.current && subjectRef.current === subject;
    const finish = () => mounted.current && setRunning(prev => { const next = { ...prev }; delete next[path]; return next; });
    try {
      const start = await axios.post(`${API}/subjects/${subject}/skullstrip-file`, { source_path: path });
      let job = start.data;
      while (live() && job.status !== 'done' && job.status !== 'error') {
        await new Promise(res => setTimeout(res, POLL_MS));
        job = (await axios.get(`${API}/subjects/${subject}/skullstrip-jobs/${job.id}`)).data;
      }
      if (!live()) return;
      if (job.status === 'done' && job.outputs) {
        await cb.current.onDone({ ...job.outputs, source: path });
        cb.current.notify(cb.current.doneMsg, 'success');
      } else {
        cb.current.notify(`${cb.current.failedMsg}: ${job.error ?? ''}`, 'error');
      }
    } catch (e) {
      cb.current.notify(getApiErrorMessage(e) || cb.current.failedMsg, 'error');
    } finally {
      finish();
    }
  }, [subject]);

  return { available, reason, running, run };
}
