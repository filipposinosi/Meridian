import React, { useEffect, useMemo, useRef, useState } from 'react';
import axios from 'axios';
import { Icon } from '@iconify/react/offline';
import { apiUrl } from '../../lib/apiBase';
import { useTranslation } from '../../locales/useTranslation';
import { useSettings } from '../../contexts/SettingsContext';
import { Modal, Button, Badge, LoadingState, ErrorState } from '../../components/ui';
import { useDependencies, isNetworkError, type Dependency } from './useDependencies';
import { DEPENDENCY_BUNDLES, formatBytes, installOrder, sizeBytes, type DependencyBundle } from './bundles';
import './FirstRunWizard.css';

type Step = 'welcome' | 'tools' | 'summary';
const STEPS: Step[] = ['welcome', 'tools', 'summary'];
const STEP_LABEL: Record<Step, string> = {
  welcome: 'wizard.stepWelcome', tools: 'wizard.stepTools', summary: 'wizard.stepSummary',
};
const BUNDLE_NAME: Record<DependencyBundle['id'], string> = {
  core: 'wizard.bundleCore', tractography: 'wizard.bundleTractography', segmentation: 'wizard.bundleSegmentation',
};
const BUNDLE_DESC: Record<DependencyBundle['id'], string> = {
  core: 'wizard.bundleCoreDesc', tractography: 'wizard.bundleTractographyDesc', segmentation: 'wizard.bundleSegmentationDesc',
};

interface Props {
  /** Visible. Closing (Esc, backdrop) only hides; state is kept while mounted. */
  open: boolean;
  onHide: () => void;
  /** Called on Finish or Skip so the caller can persist completion. */
  onComplete: () => void;
  /** Dependency keys to install as soon as the wizard opens (picked in the desktop setup window), in order. */
  autoInstall?: string[];
}

const Instructions: React.FC<{ dep: Dependency }> = ({ dep }) => {
  const { t } = useTranslation();
  const ins = dep.install_instructions;
  const osKey = dep.os === 'darwin' ? 'macos' : (dep.os || 'linux');
  return (
    <details className="frw-manual">
      <summary>{t('settings.manualInstall')}</summary>
      {typeof ins === 'string' ? <pre>{ins}</pre> : (
        <>
          {ins?.[osKey] && <pre>{ins[osKey]}</pre>}
          {ins?.url && <a href={ins.url} target="_blank" rel="noopener noreferrer">{t('wizard.officialDocs')}</a>}
        </>
      )}
    </details>
  );
};

const FirstRunWizard: React.FC<Props> = ({ open, onHide, onComplete, autoInstall }) => {
  const { t } = useTranslation();
  const { settings, updateSetting } = useSettings();
  const { dependencies, dependenciesLoading, dependenciesError, installStatuses, load, install, startDocker, closeStreams } = useDependencies({ silent: true });
  const [step, setStep] = useState<Step>(autoInstall?.length ? 'summary' : 'welcome');
  const [selected, setSelected] = useState<Record<string, boolean>>({});
  const [batchRunning, setBatchRunning] = useState(false);
  const [online, setOnline] = useState(() => (typeof navigator === 'undefined' ? true : navigator.onLine !== false));
  const [license, setLicense] = useState<{ path: string | null; configured: boolean; exists: boolean } | null>(null);
  const [dockerSkipped, setDockerSkipped] = useState(false);
  const alive = useRef(true);
  const loaded = useRef(false);

  useEffect(() => {
    alive.current = true;
    const on = () => setOnline(true);
    const off = () => setOnline(false);
    window.addEventListener('online', on);
    window.addEventListener('offline', off);
    return () => {
      alive.current = false;
      window.removeEventListener('online', on);
      window.removeEventListener('offline', off);
      closeStreams();
    };
  }, [closeStreams]);

  const refreshLicense = async () => {
    try { setLicense((await axios.get(apiUrl('/settings/freesurfer-license'))).data); } catch { setLicense(null); }
  };

  useEffect(() => {
    if (!open || loaded.current) return;
    loaded.current = true;
    load();
    refreshLicense();
  }, [open, load]);

  const dockerPermissionDenied = async () => {
    try {
      const { data } = await axios.get(apiUrl('/dependencies/docker'));
      return !data?.installed && /permission denied/i.test(String(data?.error ?? ''));
    } catch { return false; }
  };

  /** Install in order, one at a time. Returns false when the wizard closed mid-way. */
  const installSequence = async (keys: string[]) => {
    for (const key of keys) {
      if (!alive.current) return false;
      const dep = dependencies[key];
      if (!dep || !dep.installable || dep.installed) continue;
      // On Linux the user is not in the docker group until the next login: pulling images
      // would fail with "permission denied", so skip what needs a working Docker.
      if (dep.requires?.includes('docker') && await dockerPermissionDenied()) {
        if (alive.current) setDockerSkipped(true);
        continue;
      }
      await install(key);
    }
    return true;
  };

  const autoStarted = useRef(false);
  useEffect(() => {
    if (!open || !autoInstall?.length || autoStarted.current || dependenciesLoading || !Object.keys(dependencies).length) return;
    autoStarted.current = true;
    setStep('summary');
    setBatchRunning(true);
    (async () => {
      if (await installSequence(autoInstall)) setBatchRunning(false);
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, autoInstall, dependencies, dependenciesLoading]);

  const entries = useMemo(() => Object.entries(dependencies), [dependencies]);
  /** What a click can still install. */
  const installableKeys = useMemo(
    () => entries.filter(([, d]) => d.installable && !d.installed).map(([k]) => k),
    [entries],
  );
  const bundles = useMemo(
    () => DEPENDENCY_BUNDLES.map((b) => ({ ...b, deps: b.deps.filter((k) => dependencies[k]) }))
      // Docker alone is not a purpose: a bundle needs at least one of its own tools.
      .filter((b) => b.deps.some((k) => k !== 'docker')),
    [dependencies],
  );

  // Pre-select every bundle once the catalogue arrives: one click installs a working Meridian.
  const preselected = useRef(false);
  useEffect(() => {
    if (preselected.current || !installableKeys.length) return;
    preselected.current = true;
    const keys = new Set(bundles.flatMap((b) => b.deps));
    setSelected(Object.fromEntries(installableKeys.filter((k) => keys.has(k)).map((k) => [k, true])));
  }, [installableKeys, bundles]);

  const pending = installOrder(
    installableKeys.filter((k) => selected[k]),
    (k) => dependencies[k]?.requires,
  );
  const pendingBytes = pending.reduce((sum, k) => sum + sizeBytes(dependencies[k]?.size_estimate), 0);
  const networkFailed = Object.values(installStatuses).some(s => s.status === 'error' && isNetworkError(s.error_msg));
  const showOffline = !online || networkFailed;

  const bundleState = (b: DependencyBundle): 'installed' | 'on' | 'partial' | 'off' => {
    const open_ = b.deps.filter((k) => installableKeys.includes(k));
    if (!open_.length) return 'installed';
    const n = open_.filter((k) => selected[k]).length;
    return n === open_.length ? 'on' : n > 0 ? 'partial' : 'off';
  };

  const toggleBundle = (b: DependencyBundle) => {
    const state = bundleState(b);
    if (state === 'installed') return;
    setSelected((prev) => {
      const nextSel = { ...prev };
      if (state === 'on') {
        // Keep what another still-selected bundle needs (Docker is shared).
        const keep = new Set(bundles.filter((o) => o.id !== b.id && bundleState(o) === 'on').flatMap((o) => o.deps));
        b.deps.forEach((k) => { if (!keep.has(k)) delete nextSel[k]; });
      } else {
        b.deps.filter((k) => installableKeys.includes(k)).forEach((k) => { nextSel[k] = true; });
      }
      return nextSel;
    });
  };

  const toggleOne = (key: string, on: boolean) => {
    setSelected((prev) => {
      const nextSel = { ...prev, [key]: on };
      if (on) (dependencies[key]?.requires ?? []).forEach((r) => { if (installableKeys.includes(r)) nextSel[r] = true; });
      else entries.forEach(([k, d]) => { if (d.requires?.includes(key)) nextSel[k] = false; });
      return nextSel;
    });
  };

  const installSelected = async () => {
    setBatchRunning(true);
    setStep('summary');
    if (await installSequence(pending)) {
      setSelected({});
      setBatchRunning(false);
    }
  };

  const browseLicense = async () => {
    const picked = await window.electron?.selectFile?.();
    if (!picked) return;
    try { await updateSetting('general', 'freesurfer_license_path', picked); } catch { /* shown by status below */ }
    await refreshLicense();
  };

  const clearLicense = async () => {
    try { await updateSetting('general', 'freesurfer_license_path', null); } catch { /* ignore */ }
    await refreshLicense();
  };

  const idx = STEPS.indexOf(step);
  const go = (d: number) => setStep(STEPS[Math.max(0, Math.min(STEPS.length - 1, idx + d))]);

  const renderStatus = (key: string, dep: Dependency) => {
    const st = installStatuses[key];
    if (st?.status === 'installing') {
      return (
        <div className="frw-progress" role="status">
          <div className="frw-track"><div className="frw-fill" style={{ transform: `scaleX(${Math.max(0, Math.min(100, st.progress)) / 100})` }} /></div>
          <span className="frw-pct">{st.progress}%</span>
        </div>
      );
    }
    if (dep.installed) return <Badge variant="success"><Icon icon="solar:check-circle-bold" width={13} />{t('wizard.installed')}</Badge>;
    if (dep.state === 'not_running') return <Badge variant="warning">{t('settings.depNotRunning')}</Badge>;
    return <Badge variant="default">{t('wizard.notInstalled')}</Badge>;
  };

  const renderRow = (key: string, dep: Dependency, withCheckbox: boolean) => {
    const st = installStatuses[key];
    const busy = st?.status === 'installing';
    return (
      <li key={key} className="frw-row">
        <div className="frw-row__main">
          {withCheckbox && !dep.installed && dep.installable && (
            <input
              type="checkbox"
              className="frw-check"
              aria-label={dep.name}
              checked={!!selected[key]}
              disabled={batchRunning || busy}
              onChange={(e) => toggleOne(key, e.target.checked)}
            />
          )}
          <div className="frw-row__info">
            <span className="frw-row__name">{dep.name}{dep.version && <span className="frw-row__meta"> {dep.version}</span>}</span>
            <span className="frw-row__desc">{dep.description}{dep.size_estimate && <span className="frw-row__meta"> · {dep.size_estimate}</span>}</span>
          </div>
          <div className="frw-row__right">
            {renderStatus(key, dep)}
            {dep.state === 'not_running' && !dep.installed && !busy && (
              <Button variant="primary" size="sm" onClick={() => startDocker()}>{t('settings.depStartDocker')}</Button>
            )}
            {!withCheckbox && !dep.installed && dep.installable && dep.state !== 'not_running' && !busy && (
              <Button variant="secondary" size="sm" onClick={() => install(key)}>
                {t('wizard.install')}
              </Button>
            )}
          </div>
        </div>
        {!dep.installed && !dep.installable && <Instructions dep={dep} />}
        {busy && st.logs?.length > 0 && <div className="frw-log">{st.logs[st.logs.length - 1]}</div>}
        {st?.status === 'error' && (
          <div className="frw-err" role="alert">
            <Icon icon="solar:danger-triangle-bold" width={12} />
            {st.error_msg || t('settings.installError')}
            <Button variant="ghost" size="sm" onClick={() => install(key)}>{t('wizard.retry')}</Button>
          </div>
        )}
      </li>
    );
  };

  const list = (items: [string, Dependency][], withCheckbox: boolean) => (
    <ul className="frw-list">{items.map(([k, d]) => renderRow(k, d, withCheckbox))}</ul>
  );

  const body = () => {
    if (step === 'welcome') {
      return (
        <div className="frw-welcome">
          <h3 className="frw-h">{t('wizard.welcome')}</h3>
          <p>{t('wizard.welcomeBody')}</p>
        </div>
      );
    }
    if (dependenciesLoading) return <LoadingState message={t('common.loading')} />;
    if (dependenciesError) {
      return (
        <ErrorState
          title={t('settings.dependenciesLoadError')}
          message={dependenciesError}
          action={<Button variant="secondary" size="sm" onClick={() => load()}>{t('wizard.retry')}</Button>}
        />
      );
    }
    if (step === 'tools') {
      const nothing = installableKeys.length === 0;
      return (
        <>
          <p className="frw-intro">{t('wizard.toolsIntro')}</p>
          {showOffline && <div className="frw-offline" role="alert"><Icon icon="solar:wi-fi-router-minimalistic-bold" width={14} />{t('wizard.offlineNote')}</div>}
          <div className="frw-bundles" role="group" aria-label={t('wizard.stepTools')}>
            {bundles.map((b) => {
              const state = bundleState(b);
              const size = b.deps.filter((k) => installableKeys.includes(k))
                .reduce((sum, k) => sum + sizeBytes(dependencies[k]?.size_estimate), 0);
              return (
                <button
                  key={b.id}
                  type="button"
                  role="checkbox"
                  aria-checked={state === 'on' || state === 'installed' ? true : state === 'partial' ? 'mixed' : false}
                  aria-disabled={state === 'installed' || batchRunning}
                  className={`frw-bundle is-${state}`}
                  onClick={() => { if (!batchRunning) toggleBundle(b); }}
                >
                  <span className="frw-bundle__tile"><Icon icon={b.icon} width={36} height={36} /></span>
                  <span className="frw-bundle__mark" aria-hidden="true">
                    <Icon icon={state === 'partial' ? 'solar:minus-circle-bold' : 'solar:check-circle-bold'} width={20} />
                  </span>
                  <span className="frw-bundle__name">{t(BUNDLE_NAME[b.id])}</span>
                  <span className="frw-bundle__desc">{t(BUNDLE_DESC[b.id])}</span>
                  <span className="frw-bundle__tools">
                    {b.deps.map((k) => (
                      <span key={k} className={`frw-bundle__tool${dependencies[k]?.installed ? ' is-installed' : ''}`}>{dependencies[k]?.name ?? k}</span>
                    ))}
                  </span>
                  {(state === 'installed' || size > 0) && (
                    <span className="frw-bundle__size">
                      {state === 'installed' ? t('wizard.installed') : t('wizard.bundleDownload', { size: formatBytes(size) })}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
          {pendingBytes > 0 && (
            <p className="frw-total">{t('wizard.selectedTotal', { count: pending.length, size: formatBytes(pendingBytes) })}</p>
          )}
          {!nothing && (
            <details className="frw-custom">
              <summary>{t('wizard.chooseIndividually')}</summary>
              {list(entries.filter(([k]) => installableKeys.includes(k)), true)}
            </details>
          )}
          {nothing && <p className="frw-intro">{t('wizard.nothingToInstall')}</p>}
        </>
      );
    }
    const missing = entries.filter(([, d]) => !d.installed);
    const ready = entries.filter(([, d]) => d.installed);
    const fsLicenseVisible = !!dependencies.freesurfer;
    return (
      <>
        {showOffline && <div className="frw-offline" role="alert"><Icon icon="solar:wi-fi-router-minimalistic-bold" width={14} />{t('wizard.offlineNote')}</div>}
        <h3 className="frw-h">{t('wizard.installed')}</h3>
        <p className="frw-chips">{ready.length ? ready.map(([k, d]) => <span key={k} className="frw-chip">{d.name}</span>) : '-'}</p>
        <h3 className="frw-h">{t('wizard.summaryMissing')}</h3>
        {dockerSkipped && <div className="frw-offline" role="alert">{t('wizard.dockerGroupNeeded')}</div>}
        {missing.length === 0 ? <p>{t('wizard.summaryNone')}</p> : list(missing, false)}
        {fsLicenseVisible && (
          <div className="frw-license">
            <div className="frw-row__name">{t('wizard.licenseTitle')}</div>
            <div className="frw-row__desc">{t('wizard.licenseDesc')}</div>
            <div className="frw-license__ctl">
              <code className="frw-license__path">{license?.path ?? settings.general?.freesurfer_license_path ?? t('settings.freesurferLicenseNotSet')}</code>
              <Button variant="secondary" size="sm" onClick={browseLicense}>{t('settings.freesurferLicenseBrowse')}</Button>
              {license?.configured && <Button variant="ghost" size="sm" onClick={clearLicense}>{t('settings.freesurferLicenseClear')}</Button>}
            </div>
            {license?.configured && !license.exists && <div className="frw-err">{t('settings.freesurferLicenseMissing')}</div>}
          </div>
        )}
      </>
    );
  };

  const last = step === 'summary';
  return (
    <Modal
      isOpen={open}
      onClose={onHide}
      title={t('wizard.installationWizard')}
      size="lg"
      footer={
        <div className="frw-footer">
          <Button variant="ghost" size="sm" disabled={batchRunning} onClick={onComplete}>{t('wizard.skipSetup')}</Button>
          <span className="frw-footer__spacer" />
          <Button variant="secondary" size="sm" disabled={idx === 0} onClick={() => go(-1)}>{t('wizard.back')}</Button>
          {last && <Button variant="primary" size="sm" disabled={batchRunning} onClick={onComplete}>{t('wizard.finish')}</Button>}
          {step === 'tools' && pending.length > 0 && (
            <Button variant="primary" size="sm" disabled={batchRunning} loading={batchRunning} onClick={installSelected}>
              {t('wizard.installBundles', { count: pending.length })}
            </Button>
          )}
          {!last && !(step === 'tools' && pending.length > 0) && (
            <Button variant="primary" size="sm" disabled={batchRunning} onClick={() => go(1)}>{t('wizard.next')}</Button>
          )}
        </div>
      }
    >
      <div className="frw">
        <ol className="frw-steps" aria-label={t('wizard.stepsLabel')}>
          {STEPS.map((s, i) => (
            <li key={s} className={`frw-step ${i === idx ? 'is-current' : ''} ${i < idx ? 'is-done' : ''}`} aria-current={i === idx ? 'step' : undefined}>
              <span className="frw-step__n">{i + 1}</span>{t(STEP_LABEL[s])}
            </li>
          ))}
        </ol>
        {body()}
      </div>
    </Modal>
  );
};

export default FirstRunWizard;
