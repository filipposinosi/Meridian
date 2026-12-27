import React, { useState } from 'react';
import { Icon } from '@iconify/react/offline';
import { Button, EmptyState } from '../../components/ui';
import { useTranslation } from '../../locales/useTranslation';
import type { Dependency, InstallStatus } from './useDependencies';
import './DependencyList.css';

const GROUPS = ['runtime', 'imaging', 'tractography', 'segmentation', 'ai'] as const;
const GROUP_KEY: Record<(typeof GROUPS)[number], string> = {
  runtime: 'depGroupRuntime', imaging: 'depGroupImaging', tractography: 'depGroupTractography',
  segmentation: 'depGroupSegmentation', ai: 'depGroupAi',
};
const LOG_LINES = 200;

/** Short version for the chip; Docker reports a whole sentence. */
const shortVersion = (v?: string) => {
  if (!v) return null;
  const m = v.match(/\d+(?:\.\d+)+/);
  return m ? `v${m[0]}` : v.slice(0, 16);
};

interface RowProps {
  depKey: string;
  dep: Dependency;
  status?: InstallStatus;
  dockerName?: string;
  onInstall: (key: string) => unknown;
  onUninstall?: (key: string) => unknown;
  onStartDocker: () => unknown;
}

const DependencyRow: React.FC<RowProps> = React.memo(({ depKey, dep, status, dockerName, onInstall, onUninstall, onStartDocker }) => {
  const { t } = useTranslation();
  const [confirming, setConfirming] = useState(false);
  const [logOpen, setLogOpen] = useState(false);
  const installing = status?.status === 'installing';
  const failed = status?.status === 'error';
  const notRunning = dep.state === 'not_running';
  const attention = failed || notRunning;
  const logs = status?.logs ?? [];
  const message = failed ? status?.error_msg : (notRunning ? dep.error : undefined);
  const osKey = dep.os === 'darwin' ? 'macos' : (dep.os || 'linux');
  const ins = dep.install_instructions;

  let chip: React.ReactNode;
  if (installing) {
    const waiting = status?.phase === 'waiting_daemon';
    const removing = status?.phase === 'uninstalling';
    chip = (
      <span className="dep-chip dep-chip--busy">
        <Icon icon="solar:refresh-linear" width={13} className="dep-spin" />
        {waiting ? t('settings.depWaitingDaemon') : t(removing ? 'settings.depUninstalling' : 'settings.depInstalling')}
        {!waiting && !removing && <span className="dep-chip__mono">{Math.round(status?.progress ?? 0)}%</span>}
      </span>
    );
  } else if (attention) {
    chip = (
      <span className="dep-chip dep-chip--warn">
        <Icon icon="solar:danger-triangle-bold" width={13} />
        {notRunning && !failed ? t('settings.depNotRunning') : t('settings.depNeedsAttention')}
      </span>
    );
  } else if (dep.installed) {
    chip = (
      <span className="dep-chip dep-chip--ok">
        <Icon icon="solar:check-circle-bold" width={13} />
        {t('settings.installed')}
        {shortVersion(dep.version) && <span className="dep-chip__mono">{shortVersion(dep.version)}</span>}
      </span>
    );
  } else {
    chip = (
      <span className="dep-chip">
        <Icon icon="solar:close-circle-linear" width={13} />
        {t('settings.notInstalled')}
      </span>
    );
  }

  let action: React.ReactNode = null;
  if (!installing && !dep.installed) {
    if (notRunning && !failed) {
      action = <Button variant="primary" size="sm" onClick={onStartDocker}>{t('settings.depStartDocker')}</Button>;
    } else if (dep.installable) {
      action = failed
        ? <Button variant="secondary" size="sm" onClick={() => onInstall(depKey)}>{t('settings.depRetry')}</Button>
        : <Button variant="secondary" size="sm" onClick={() => onInstall(depKey)}>{t('settings.install')}</Button>;
    } else {
      action = (
        <details className="dep-manual-details">
          <summary><Icon icon="solar:info-circle-bold" width={13} />{t('settings.manualInstall')}</summary>
          <div className="dep-manual-content">
            {typeof ins === 'string' ? <pre>{ins}</pre> : (
              <>
                {ins?.[osKey] && <pre>{ins[osKey]}</pre>}
                {ins?.url && <a href={ins.url} target="_blank" rel="noopener noreferrer">{t('wizard.officialDocs')}</a>}
              </>
            )}
          </div>
        </details>
      );
    }
  }

  if (!installing && dep.uninstallable && onUninstall) {
    const uninstallControl = confirming ? (
      <span className="dep-confirm" role="group" aria-label={t('settings.depUninstallConfirm', { name: dep.name })}>
        <span className="dep-confirm__text">{t('settings.depUninstallConfirm', { name: dep.name })}</span>
        <Button variant="ghost" size="sm" onClick={() => setConfirming(false)}>{t('visualization.cancel')}</Button>
        <Button variant="danger" size="sm" onClick={() => { setConfirming(false); onUninstall(depKey); }}>{t('settings.depUninstall')}</Button>
      </span>
    ) : (
      <Button variant="ghost" size="sm" onClick={() => setConfirming(true)}>{t('settings.depUninstall')}</Button>
    );
    // Not installed but managed files remain (half-finished install): offer cleanup next to Install/Retry.
    action = dep.installed ? uninstallControl : <>{action}{uninstallControl}</>;
  }

  return (
    <li className={`dep-row${attention ? ' dep-row--attention' : ''}`} data-dep={depKey}>
      <div className="dep-row__main">
        <span className="dep-row__name">{dep.name}</span>
        <span className="dep-row__purpose">
          {dep.description}
          {dep.size_estimate && <span className="dep-row__size" title={t('settings.sizeEstimate', { size: dep.size_estimate })}> · {dep.size_estimate}</span>}
        </span>
        {dep.requires && dep.requires.length > 0 && (
          <span className="dep-row__requires">
            <Icon icon="solar:link-minimalistic-2-linear" width={12} />
            {t('settings.depRequires', { name: dep.requires.map(k => (k === 'docker' && dockerName) || k).join(', ') })}
          </span>
        )}
      </div>
      <div className="dep-row__side">
        {chip}
        {action}
      </div>
      {installing && (
        <div className="dep-progress-track" role="progressbar" aria-valuenow={Math.round(status?.progress ?? 0)} aria-valuemin={0} aria-valuemax={100}>
          <div className="dep-progress-fill" style={{ transform: `scaleX(${Math.max(0, Math.min(100, status?.progress ?? 0)) / 100})` }} />
        </div>
      )}
      {message && !installing && (
        <p className="dep-row__error"><Icon icon="solar:danger-triangle-bold" width={12} />{message}</p>
      )}
      {logs.length > 0 && (
        <div className="dep-row__log">
          <button type="button" className="dep-log-toggle" aria-expanded={logOpen} onClick={() => setLogOpen(o => !o)}>
            <Icon icon={logOpen ? 'solar:alt-arrow-up-linear' : 'solar:alt-arrow-down-linear'} width={12} />
            {logOpen ? t('settings.depHideLog') : t('settings.depShowLog')}
          </button>
          {logOpen
            ? <pre className="dep-log">{logs.slice(-LOG_LINES).join('\n')}</pre>
            : installing && <span className="dep-log-line">{logs[logs.length - 1]}</span>}
        </div>
      )}
    </li>
  );
});

interface ListProps {
  dependencies: Record<string, Dependency>;
  installStatuses: Record<string, InstallStatus>;
  onInstall: (key: string) => unknown;
  onUninstall?: (key: string) => unknown;
  onStartDocker: () => unknown;
}

/** Dependencies grouped by category: hairline rows, no cards. */
export const DependencyList: React.FC<ListProps> = ({ dependencies, installStatuses, onInstall, onUninstall, onStartDocker }) => {
  const { t } = useTranslation();
  const entries = Object.entries(dependencies);
  if (entries.length === 0) {
    return <EmptyState title={t('settings.depEmpty')} description={t('settings.depEmptyHint')} />;
  }
  return (
    <div className="dep-groups">
      {GROUPS.map(group => {
        const items = entries.filter(([, d]) => (d.group ?? 'tractography') === group);
        if (items.length === 0) return null;
        return (
          <section key={group} className="dep-group" aria-label={t(`settings.${GROUP_KEY[group]}`)}>
            <h4 className="dep-group__title">{t(`settings.${GROUP_KEY[group]}`)}</h4>
            <ul className="dep-list">
              {items.map(([key, dep]) => (
                <DependencyRow
                  key={key}
                  depKey={key}
                  dep={dep}
                  status={installStatuses[key]}
                  dockerName={dependencies.docker?.name}
                  onInstall={onInstall}
                  onUninstall={onUninstall}
                  onStartDocker={onStartDocker}
                />
              ))}
            </ul>
          </section>
        );
      })}
    </div>
  );
};

export default DependencyList;
