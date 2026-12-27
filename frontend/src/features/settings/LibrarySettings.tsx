import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import axios from 'axios';
import { useTranslation } from 'react-i18next';
import { Button, Input, LoadingState, ErrorState } from '../../components/ui';
import { apiUrl, getApiErrorMessage } from '../../lib/apiBase';
import './LibrarySettings.css';

interface LibraryStatus {
  active_path: string;
  next_path: string;
  restart_required: boolean;
  available: boolean;
  environment_override: boolean;
  settings_path: string;
  logs_path: string;
  config_error?: string | null;
}

/** Shorten a long path in the middle so both the root and the leaf stay visible. */
const middleEllipsis = (value: string, max = 64): string => {
  if (value.length <= max) return value;
  const keep = max - 1;
  const head = Math.ceil(keep * 0.4);
  const tail = keep - head;
  return `${value.slice(0, head)}…${value.slice(value.length - tail)}`;
};

const PathValue: React.FC<{ value: string }> = ({ value }) => {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setCopied(false), 1600);
    } catch (e) {
      // Clipboard can be blocked (permissions, insecure context); the full path stays selectable via the title.
      console.debug('Clipboard write failed:', e);
    }
  };
  return (
    <span className="library-settings__path">
      <span className="library-settings__path-text" title={value}>{middleEllipsis(value)}</span>
      <button type="button" className="library-settings__copy" onClick={() => void copy()}
        aria-label={t('library.copyPath')} title={t('library.copyPath')}>
        {copied ? t('library.copied') : t('library.copy')}
      </button>
    </span>
  );
};

export default function LibrarySettings() {
  const { t } = useTranslation();
  const inputId = useId();
  const descriptionId = useId();
  const [library, setLibrary] = useState<LibraryStatus | null>(null);
  const [path, setPath] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const requestRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);
  const busyRef = useRef(false);

  const load = useCallback(async () => {
    requestRef.current?.abort();
    const request = new AbortController();
    requestRef.current = request;
    setLoading(true);
    setError('');
    try {
      const { data } = await axios.get<LibraryStatus>(apiUrl('/library'), { signal: request.signal });
      setLibrary(data);
      setPath(data.next_path);
    } catch (err) {
      if (!axios.isCancel(err)) {
        console.error('Failed to load library settings:', err);
        setError(`${t('library.loadError')} (${getApiErrorMessage(err)})`);
      }
    } finally {
      if (!request.signal.aborted) setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    mountedRef.current = true;
    void load();
    return () => {
      mountedRef.current = false;
      requestRef.current?.abort();
    };
  }, [load]);

  const browse = async () => {
    if (!window.electron?.selectLibraryFolder || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError('');
    try {
      const selected = await window.electron.selectLibraryFolder();
      if (selected && mountedRef.current) {
        setPath(selected);
        setSaved(false);
      }
    } catch (err) {
      console.error('Folder picker failed:', err);
      if (mountedRef.current) setError(t('library.browseError'));
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setBusy(false);
    }
  };

  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busyRef.current || !path.trim()) return;
    busyRef.current = true;
    setBusy(true);
    setError('');
    setSaved(false);
    try {
      const { data } = await axios.put<LibraryStatus>(apiUrl('/library'), { path });
      if (mountedRef.current) {
        setLibrary(data);
        setPath(data.next_path);
        setSaved(true);
      }
    } catch (err) {
      if (mountedRef.current) {
        console.error('Failed to save library:', err);
        const detail = axios.isAxiosError(err) ? err.response?.data?.detail : null;
        setError(typeof detail === 'string' ? detail : t('library.saveError'));
      }
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setBusy(false);
    }
  };

  if (loading) return <LoadingState message={t('library.loading')} />;
  if (!library) return (
    <div className="library-settings">
      <ErrorState
        title={t('library.title')}
        message={error || t('library.loadError')}
        action={<Button variant="secondary" onClick={() => void load()}>{t('library.retry')}</Button>}
      />
    </div>
  );

  return (
    <section className="library-settings" aria-labelledby={`${inputId}-title`}>
      <div className="set-cat-header">
        <h2 id={`${inputId}-title`}>{t('library.title')}</h2>
        <p>{t('library.description')}</p>
      </div>

      <dl className="library-settings__locations">
        <div><dt>{t('library.active')}</dt><dd><PathValue value={library.active_path} /></dd></div>
      </dl>
      {library.config_error && <p className="library-settings__warning" role="alert">{t('library.configError', { error: library.config_error })}</p>}
      {!library.available && <p className="library-settings__warning" role="alert">{t('library.unavailable')}</p>}
      {library.environment_override && <p className="library-settings__notice">{t('library.override')}</p>}

      <form onSubmit={save} aria-busy={busy}>
        <label className="library-settings__label" htmlFor={inputId}>{t('library.folder')}</label>
        <div className="library-settings__picker">
          <Input id={inputId} value={path} aria-describedby={descriptionId}
            disabled={busy || library.environment_override} autoComplete="off" spellCheck={false}
            onChange={event => { setPath(event.target.value); setSaved(false); setError(''); }} />
          {window.electron?.selectLibraryFolder && (
            <Button variant="secondary" type="button" disabled={busy || library.environment_override} onClick={() => void browse()}>
              {t('library.browse')}
            </Button>
          )}
        </div>
        <p id={descriptionId} className="library-settings__help">{t('library.restartHelp')}</p>
        <Button type="submit" variant="primary" disabled={busy || library.environment_override || !path.trim() || path === library.next_path}>
          {busy ? t('library.saving') : t('library.save')}
        </Button>
        {error && <p className="library-settings__error" role="alert">{error}</p>}
        <div role="status" aria-live="polite">
          {library.restart_required ? <p className="library-settings__notice">{t('library.pending', { path: library.next_path })}</p>
            : saved && <p className="library-settings__notice">{t('library.kept')}</p>}
        </div>
      </form>

      <dl className="library-settings__locations library-settings__storage">
        <div><dt>{t('library.settingsLocation')}</dt><dd><PathValue value={library.settings_path} /></dd></div>
        <div><dt>{t('library.logsLocation')}</dt><dd><PathValue value={library.logs_path} /></dd></div>
      </dl>
    </section>
  );
}
