import React, { useState, useEffect, useRef, useId } from 'react';
import { motion } from 'motion/react';
import { Icon } from '@iconify/react/offline';
import axios from 'axios';
import { apiUrl, getApiErrorMessage } from '../lib/apiBase';
import { useTranslation } from '../locales/useTranslation';
import { useNotifications } from './Notifications';
import { useSettings } from '../contexts/SettingsContext';
import { springPresets } from '../config/motion-variants';
import { Modal, Button, Select, LoadingState, EmptyState, ErrorState, Badge, Input } from './ui';
import './SettingsModal.css';
import { useDependencies, type Dependency, type InstallStatus } from '../features/dependencies/useDependencies';
import DependencyList from '../features/dependencies/DependencyList';
import LibrarySettings from '../features/settings/LibrarySettings';
import ModuleParams from '../features/workflow/ModuleParams';
import { isParamInput, minimalStoredDefaults, storedChoice, type ParamInput } from '../features/workflow/paramLogic';

// ── Editorial settings primitives (mockup parity) ──
const CatHeader: React.FC<{ title: string; desc?: string }> = ({ title, desc }) => (
  <div className="set-cat-header">
    <h2>{title}</h2>
    {desc && <p>{desc}</p>}
  </div>
);

const Field: React.FC<{ label: string; description?: string; htmlFor?: string; children: React.ReactNode }> = ({ label, description, htmlFor, children }) => (
  <div className="set-field">
    <div className="set-field__meta">
      {htmlFor ? <label className="set-field__label" htmlFor={htmlFor}>{label}</label> : <div className="set-field__label">{label}</div>}
      {description && <div className="set-field__desc">{description}</div>}
    </div>
    <div className="set-field__control">{children}</div>
  </div>
);

type SettingsCategory = 'general' | 'library' | 'user_preferences' | 'modules' | 'dependencies';

interface SettingsModalProps {
  isOpen: boolean;
  onClose: () => void;
  onRunSetupWizard?: () => void;
}

const SettingsModal: React.FC<SettingsModalProps> = ({ isOpen, onClose, onRunSetupWizard }) => {
  const { t } = useTranslation();
  const { addNotification } = useNotifications();
  const { settings, loading, updateSetting, setSettingLocal, reloadSettings } = useSettings();
  // Bumped when a save fails so sections holding local edit copies remount from the reloaded settings.
  const [revertCount, setRevertCount] = useState(0);
  // Latest optimistic settings, readable between a local update and the re-render it causes.
  const latestRef = useRef(settings);
  latestRef.current = settings;
  const [activeCategory, setActiveCategory] = useState<SettingsCategory>('general');
  const [activeModule, setActiveModule] = useState<string | null>(null);
  const { dependencies, dependenciesLoading, dependenciesError, installStatuses, load: loadDependencies, install: installDependency, uninstall: uninstallDependency, startDocker, closeStreams: closeInstallStreams } = useDependencies();
  const pendingUpdatesRef = useRef<Record<string, { timer: ReturnType<typeof setTimeout>; category: 'general' | 'user_preferences' | 'modules'; key: string; value: any; silent: boolean }>>({});

  const persistSetting = async (category: 'general' | 'user_preferences' | 'modules', key: string, value: any, showToast: boolean) => {
    try {
      await updateSetting(category, key, value);
      if (showToast) addNotification(t('settings.saved'), 'success');
    } catch (error) {
      addNotification(t('settings.saveError'), 'error');
      // The optimistic value was rejected (or never confirmed): fall back to what the backend holds.
      setRevertCount((n) => n + 1);
      try { await reloadSettings(); } catch { /* the connection banner reports an unreachable backend */ }
    }
  };

  const flushPendingSettings = () => {
    Object.values(pendingUpdatesRef.current).forEach(({ timer, category, key, value, silent }) => {
      clearTimeout(timer);
      persistSetting(category, key, value, !silent);
    });
    pendingUpdatesRef.current = {};
  };

  const handleUpdateSetting = (category: 'general' | 'user_preferences' | 'modules', key: string, input: any, options?: { continuous?: boolean; immediate?: boolean }): Promise<void> => {
    // A function receives the latest value so nested objects merge atomically instead of spreading stale props.
    const latest = latestRef.current[category] as Record<string, any>;
    const value = typeof input === 'function' ? input(latest?.[key]) : input;
    latestRef.current = { ...latestRef.current, [category]: { ...latest, [key]: value } };
    setSettingLocal(category, key, value);
    const storageKey = `${category}:${key}`;
    const existing = pendingUpdatesRef.current[storageKey];
    if (existing) clearTimeout(existing.timer);
    if (options?.immediate) {
      delete pendingUpdatesRef.current[storageKey];
      return persistSetting(category, key, value, !options.continuous);
    }
    pendingUpdatesRef.current[storageKey] = {
      timer: setTimeout(() => {
        delete pendingUpdatesRef.current[storageKey];
        persistSetting(category, key, value, !options?.continuous);
      }, 400),
      category,
      key,
      value,
      silent: !!options?.continuous
    };
    return Promise.resolve();
  };

  useEffect(() => {
    if (isOpen) loadDependencies();
    else {
      flushPendingSettings();
      closeInstallStreams();
    }
  }, [isOpen]);

  useEffect(() => () => {
    flushPendingSettings();
    closeInstallStreams();
  }, []);

  const categories = [
    { id: 'general' as SettingsCategory, label: t('settings.general'), icon: 'solar:settings-bold-duotone' },
    { id: 'library' as SettingsCategory, label: t('library.title'), icon: 'solar:folder-bold-duotone' },
    { id: 'user_preferences' as SettingsCategory, label: t('settings.userPreferences'), icon: 'solar:user-bold-duotone' },
    { id: 'modules' as SettingsCategory, label: t('settings.modules'), icon: 'solar:widget-2-bold-duotone' },
    { id: 'dependencies' as SettingsCategory, label: t('settings.dependencies'), icon: 'solar:download-bold-duotone' },
  ];

  return (
    <Modal isOpen={isOpen} onClose={onClose} size="lg" showCloseButton={false} ariaLabel={t('common.settings')}>
      <div className="settings-modal-content">
        <div className="settings-sidebar">
          <div className="settings-sidebar__title">{t('common.settings')}</div>
          <div className="settings-sidebar__nav">
            {categories.map((cat) => (
              <React.Fragment key={cat.id}>
                <motion.button
                  className={`settings-nav-item ${activeCategory === cat.id && (cat.id !== 'modules' || activeModule === null) ? 'active' : ''}`}
                  onClick={() => { setActiveCategory(cat.id); setActiveModule(null); }}
                  whileTap={{ scale: 0.97 }}
                  transition={springPresets.snappy}
                >
                  <span className="settings-nav-icon"><Icon icon={cat.icon} width={18} /></span>
                  <span className="settings-nav-label">{cat.label}</span>
                </motion.button>
                {cat.id === 'modules' && PARAM_MODULES.map((m) => {
                  const isActive = activeCategory === 'modules' && activeModule === m;
                  return (
                    <motion.button
                      key={m}
                      className={`settings-nav-item settings-nav-subitem ${isActive ? 'active' : ''}`}
                      aria-current={isActive ? 'page' : undefined}
                      onClick={() => { setActiveCategory('modules'); setActiveModule(m); }}
                      whileTap={{ scale: 0.97 }}
                      transition={springPresets.snappy}
                    >
                      <span className="settings-nav-label">{t(`modules.${m}`, { defaultValue: m })}</span>
                    </motion.button>
                  );
                })}
              </React.Fragment>
            ))}
          </div>
          <div className="settings-sidebar__version">Meridian</div>
        </div>

        <div className="settings-main">
          {loading ? (
            <LoadingState message={t('common.loading')} />
          ) : (
            <>
              <div className="settings-main-scroll">
                {activeCategory === 'general' && (
                  <GeneralSettings
                    settings={settings.general}
                    modules={settings.modules}
                    onUpdate={(key, value, options) => handleUpdateSetting('general', key, value, options)}
                    onUpdateModule={(key, value) => handleUpdateSetting('modules', key, value, { continuous: true })}
                    moduleRevision={revertCount}
                  />
                )}
                {activeCategory === 'library' && <LibrarySettings />}
                {activeCategory === 'user_preferences' && (
                  <UserPreferencesSettings settings={settings.user_preferences} />
                )}
                {activeCategory === 'modules' && activeModule && (
                  <div className="settings-section">
                    <ModuleDefaultsSection
                      key={`${activeModule}:${revertCount}`}
                      module={activeModule}
                      stored={settings.modules}
                      onUpdate={(key, value) => handleUpdateSetting('modules', key, value, { continuous: true })}
                    >
                      {activeModule === 'autotracking' && (
                        <FilterTractogramsSettings
                          settings={settings.modules}
                          onUpdate={(key, value) => handleUpdateSetting('modules', key, value, { continuous: true })}
                        />
                      )}
                    </ModuleDefaultsSection>
                  </div>
                )}
                {activeCategory === 'modules' && !activeModule && (
                  <ModulesSettings
                    settings={settings.modules}
                    onUpdate={(key, value) => handleUpdateSetting('modules', key, value, { continuous: true })}
                  />
                )}
                {activeCategory === 'dependencies' && (
                  <DependenciesSettings
                    dependencies={dependencies}
                    dependenciesLoading={dependenciesLoading}
                    dependenciesError={dependenciesError}
                    onReload={() => loadDependencies()}
                    installStatuses={installStatuses}
                    onInstall={installDependency}
                    onUninstall={uninstallDependency}
                    onStartDocker={startDocker}
                    onRunSetupWizard={onRunSetupWizard}
                  />
                )}
              </div>

              <div className="settings-footer">
                <Button variant="ghost" size="sm" onClick={onClose}>{t('common.close', { defaultValue: 'Close' })}</Button>
                <Button variant="primary" size="sm" onClick={onClose}>{t('settings.done', { defaultValue: 'Done' })}</Button>
              </div>
            </>
          )}
        </div>
      </div>
    </Modal>
  );
};

const REGISTRATION_LEVEL_OPTIONS = [8, 4, 2, 1];

const GeneralSettings: React.FC<{
  settings: any;
  modules: Record<string, any>;
  onUpdate: (key: string, value: any, options?: { immediate?: boolean }) => Promise<void> | void;
  onUpdateModule: (key: string, value: any) => void;
  moduleRevision: number;
}> = ({ settings, modules, onUpdate, onUpdateModule, moduleRevision }) => {
  const { t, i18n } = useTranslation();
  const { addNotification } = useNotifications();
  const fieldId = useId();
  const [licenseStatus, setLicenseStatus] = useState<{ path: string | null; configured: boolean; exists: boolean } | null>(null);

  // Coarsest >= finest always holds: moving one bound past the other drags the other along.
  const registrationCoarsest = Number(settings.registrationCoarsestLevel ?? 4);
  const registrationFinest = Number(settings.registrationFinestLevel ?? 1);
  const setRegistrationCoarsest = (value: number) => {
    onUpdate('registrationCoarsestLevel', value);
    if (value < registrationFinest) onUpdate('registrationFinestLevel', value);
  };
  const setRegistrationFinest = (value: number) => {
    onUpdate('registrationFinestLevel', value);
    if (value > registrationCoarsest) onUpdate('registrationCoarsestLevel', value);
  };

  const refreshLicenseStatus = async () => {
    try {
      const response = await axios.get(apiUrl('/settings/freesurfer-license'));
      if (mountedRef.current) setLicenseStatus(response.data);
    } catch {
      if (mountedRef.current) setLicenseStatus(null);
    }
  };

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    refreshLicenseStatus();
    return () => { mountedRef.current = false; };
  }, []);

  const browseLicense = async () => {
    const picked = await window.electron?.selectFile?.();
    if (!picked) {
      return;
    }
    // Refresh the existence check once the save has actually landed.
    setLicenseStatus({ path: picked, configured: true, exists: true });
    void Promise.resolve(onUpdate('freesurfer_license_path', picked, { immediate: true })).then(refreshLicenseStatus);
  };

  const clearLicense = () => {
    setLicenseStatus({ path: null, configured: false, exists: false });
    void Promise.resolve(onUpdate('freesurfer_license_path', null, { immediate: true })).then(refreshLicenseStatus);
  };

  return (
    <div className="settings-section">
      <CatHeader title={t('settings.general')} desc={t('settings.generalDesc', { defaultValue: 'Application-wide preferences. Changes apply immediately and persist across sessions.' })} />

      <Field htmlFor={`${fieldId}-language`} label={t('settings.language')} description={t('settings.languageDesc', { defaultValue: 'UI language for menus, labels, and notifications.' })}>
        <Select id={`${fieldId}-language`} value={settings.language || i18n.language?.split('-')[0] || 'en'} onChange={(e) => onUpdate('language', e.target.value)} style={{ maxWidth: 300 }}>
          <option value="en">English</option>
          <option value="es">Español</option>
          <option value="it">Italiano</option>
          <option value="zh">中文</option>
          <option value="pt">Português</option>
        </Select>
      </Field>

      <Field htmlFor={`${fieldId}-theme`} label={t('settings.theme')} description={t('settings.themeDesc', { defaultValue: 'Light is the default; dark suits procedure rooms next to scanner viewers.' })}>
        <Select id={`${fieldId}-theme`} value={settings.theme || 'light'} onChange={(e) => onUpdate('theme', e.target.value)} style={{ maxWidth: 300 }}>
          <option value="light">{t('settings.light')}</option>
          <option value="dark">{t('settings.dark')}</option>
        </Select>
      </Field>

      <Field htmlFor={`${fieldId}-startLayout`} label={t('settings.startLayout')} description={t('settings.startLayoutDesc')}>
        <Select id={`${fieldId}-startLayout`} value={settings.startLayout === 'grid' ? 'grid' : 'hero'} onChange={(e) => onUpdate('startLayout', e.target.value)} style={{ maxWidth: 300 }}>
          <option value="hero">{t('settings.startLayoutHero')}</option>
          <option value="grid">{t('settings.startLayoutGrid')}</option>
        </Select>
      </Field>

      <Field
        htmlFor={`${fieldId}-reg-coarsest`}
        label={t('settings.registrationLevels', { defaultValue: 'Registration levels' })}
        description={t('settings.registrationLevelsDesc', { defaultValue: 'Image pyramid used by live registration, from the coarsest to the finest level. Coarsest is always at least as large as finest.' })}
      >
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <label htmlFor={`${fieldId}-reg-coarsest`}>{t('settings.registrationCoarsest', { defaultValue: 'Coarsest' })}</label>
          <Select
            id={`${fieldId}-reg-coarsest`}
            value={registrationCoarsest}
            onChange={(e) => setRegistrationCoarsest(Number(e.target.value))}
            style={{ width: 90 }}
          >
            {REGISTRATION_LEVEL_OPTIONS.map(v => <option key={v} value={v}>{v}×</option>)}
          </Select>
          <label htmlFor={`${fieldId}-reg-finest`}>{t('settings.registrationFinest', { defaultValue: 'Finest' })}</label>
          <Select
            id={`${fieldId}-reg-finest`}
            value={registrationFinest}
            onChange={(e) => setRegistrationFinest(Number(e.target.value))}
            style={{ width: 90 }}
          >
            {REGISTRATION_LEVEL_OPTIONS.map(v => <option key={v} value={v}>{v}×</option>)}
          </Select>
        </div>
      </Field>

      <Field
        htmlFor={`${fieldId}-freesurfer-license`}
        label={t('settings.freesurferLicense')}
        description={t('settings.freesurferLicenseDesc')}
      >
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <Input
            id={`${fieldId}-freesurfer-license`}
            value={licenseStatus?.path ?? settings.freesurfer_license_path ?? ''}
            placeholder={t('settings.freesurferLicenseNotSet')}
            readOnly
            style={{ maxWidth: 300 }}
          />
          <Button variant="secondary" size="sm" onClick={browseLicense}>{t('settings.freesurferLicenseBrowse')}</Button>
          {(licenseStatus?.configured || settings.freesurfer_license_path) && (
            <Button variant="ghost" size="sm" onClick={clearLicense}>{t('settings.freesurferLicenseClear')}</Button>
          )}
        </div>
        {licenseStatus && licenseStatus.configured && !licenseStatus.exists && (
          <div style={{ color: 'var(--danger)', fontSize: 12, marginTop: 6 }}>{t('settings.freesurferLicenseMissing')}</div>
        )}
      </Field>

      {window.electron?.showLogs && (
        <Field
          label={t('settings.logsDiagnostics', { defaultValue: 'Logs and diagnostics' })}
          description={t('settings.logsDiagnosticsDesc', { defaultValue: 'Open the folder with Meridian log files, or copy a diagnostics report (versions, paths, recent log lines) to share when reporting a problem.' })}
        >
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <Button variant="secondary" size="sm" onClick={() => { window.electron?.showLogs(); }}>{t('settings.openLogsFolder', { defaultValue: 'Open logs folder' })}</Button>
            <Button variant="secondary" size="sm" onClick={async () => {
              const ok = await window.electron?.copyDiagnostics().catch(() => false);
              addNotification(ok ? t('settings.diagnosticsCopied', { defaultValue: 'Diagnostics copied to clipboard' }) : t('settings.diagnosticsCopyFailed', { defaultValue: 'Could not copy diagnostics' }), ok ? 'success' : 'error');
            }}>{t('settings.copyDiagnostics', { defaultValue: 'Copy diagnostics' })}</Button>
          </div>
        </Field>
      )}

      <ModuleDefaultsSection
        key={`synthstrip:${moduleRevision}`}
        module="synthstrip"
        stored={modules}
        onUpdate={onUpdateModule}
        heading={{
          title: t('settings.skullStripping', { defaultValue: 'Skull stripping (SynthStrip)' }),
          desc: t('settings.skullStrippingDesc', { defaultValue: 'Brain extraction options for the viewer\'s skull strip and for GlioMODA preprocessing.' }),
        }}
      />
    </div>
  );
};

const UserPreferencesSettings: React.FC<{ settings: any }> = ({ settings }) => {
  const { t, i18n } = useTranslation();
  const { reloadSettings } = useSettings();
  const { addNotification } = useNotifications();
  const [savedPipelines, setSavedPipelines] = useState<any[]>([]);
  const [loadingPipelines, setLoadingPipelines] = useState(false);
  const [pipelinesError, setPipelinesError] = useState<string | null>(null);
  const [confirmingDeleteId, setConfirmingDeleteId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const fetchPipelines = async () => {
    setLoadingPipelines(true);
    try {
      const response = await axios.get(apiUrl('/pipelines'));
      setSavedPipelines(response.data);
      setPipelinesError(null);
    } catch (error) {
      setPipelinesError(getApiErrorMessage(error));
    } finally {
      setLoadingPipelines(false);
    }
  };

  useEffect(() => {
    fetchPipelines();
  }, []);

  const dateFormatter = new Intl.DateTimeFormat(i18n.language, { dateStyle: 'medium' });
  const formatDate = (value: string) => {
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? '' : dateFormatter.format(d);
  };

  const handleSetDefault = async (pipelineId: string) => {
    setBusyId(pipelineId);
    try {
      await axios.put(apiUrl(`/pipelines/${pipelineId}/set-default`));
      await reloadSettings();
      const response = await axios.get(apiUrl('/pipelines'));
      setSavedPipelines(response.data);
    } catch (error) {
      addNotification(t('settings.pipelinesSetDefaultError'), 'error');
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (pipelineId: string) => {
    setBusyId(pipelineId);
    try {
      await axios.delete(apiUrl(`/pipelines/${pipelineId}`));
      setConfirmingDeleteId(null);
      await reloadSettings();
      const response = await axios.get(apiUrl('/pipelines'));
      setSavedPipelines(response.data);
      addNotification(t('settings.pipelinesDeleted'), 'success');
    } catch (error) {
      addNotification(t('settings.pipelinesDeleteError'), 'error');
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="settings-section">
      <CatHeader title={t('settings.userPreferences')} desc={t('settings.userPreferencesDesc', { defaultValue: 'Personal preferences for workflow behavior and saved configurations.' })} />

      <Field label={t('settings.pipelinesTitle')} description={t('settings.pipelinesDesc')}>
        {loadingPipelines ? (
          <LoadingState size="sm" message={t('settings.pipelinesLoading')} />
        ) : pipelinesError ? (
          <ErrorState
            title={t('settings.pipelinesLoadError')}
            message={pipelinesError}
            action={<Button variant="secondary" size="sm" onClick={fetchPipelines}>{t('backend.retry')}</Button>}
          />
        ) : savedPipelines.length === 0 ? (
          <EmptyState icon="solar:routing-bold-duotone" title={t('settings.pipelinesEmpty')} description={t('settings.pipelinesEmptyHint')} />
        ) : (
          <div className="saved-pipelines-list">
            {savedPipelines.map((pipeline) => (
              <div key={pipeline.id} className={`saved-pipeline-item ${settings.default_pipeline_id === pipeline.id ? 'is-default' : ''}`}>
                <div className="saved-pipeline-info">
                  <div className="saved-pipeline-name">{pipeline.name}</div>
                  <div className="saved-pipeline-meta">
                    <span>{t('settings.pipelinesModuleCount', { count: pipeline.modules.length })}</span>
                    <span>&middot;</span>
                    <span>{formatDate(pipeline.created_at)}</span>
                  </div>
                </div>
                <div className="saved-pipeline-actions">
                  {settings.default_pipeline_id !== pipeline.id ? (
                    <Button variant="icon" size="sm" onClick={() => handleSetDefault(pipeline.id)} title={t('settings.pipelinesSetDefault')} aria-label={t('settings.pipelinesSetDefault')} disabled={busyId === pipeline.id}>
                      <Icon icon="solar:star-bold" width={16} />
                    </Button>
                  ) : (
                    <Badge variant="info">
                      <Icon icon="solar:star-bold" width={12} />
                      {t('settings.pipelinesDefault')}
                    </Badge>
                  )}
                  {confirmingDeleteId === pipeline.id ? (
                    <span className="saved-pipeline-confirm" role="group" aria-label={t('settings.pipelinesConfirmDelete')}>
                      <span className="saved-pipeline-confirm__label">{t('settings.pipelinesConfirmDelete')}</span>
                      <Button variant="danger" size="sm" onClick={() => handleDelete(pipeline.id)} loading={busyId === pipeline.id}>
                        {t('settings.pipelinesConfirm')}
                      </Button>
                      <Button variant="secondary" size="sm" onClick={() => setConfirmingDeleteId(null)} disabled={busyId === pipeline.id}>
                        {t('common.cancel')}
                      </Button>
                    </span>
                  ) : (
                    <Button variant="icon" size="sm" onClick={() => setConfirmingDeleteId(pipeline.id)} title={t('settings.pipelinesDelete')} aria-label={t('settings.pipelinesDelete')}>
                      <Icon icon="solar:trash-bin-trash-bold" width={16} />
                    </Button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </Field>
    </div>
  );
};


// Modules that declare parameter specs on the backend (source of truth: backend/app/modules/params).
// synthstrip is also spec-driven but is a standalone tool: it lives under General, not here.
export const PARAM_MODULES = ['preprocessing', 'reconstruction', 'autotracking', 'segmentBrainStructures', 'lesionSegmentation', 'lesionInpainting'];

const ModuleDefaultsSection: React.FC<{
  module: string;
  stored: Record<string, any>;
  onUpdate: (module: string, value: Record<string, unknown>) => void;
  heading?: { title: string; desc: string };
  children?: React.ReactNode;
}> = ({ module, stored, onUpdate, heading, children }) => {
  const { t, translateOption } = useTranslation();
  const [schema, setSchema] = useState<{ choices: { value: string; label: string }[]; default?: string; inputs: ParamInput[] } | null>(null);
  const [loadError, setLoadError] = useState(false);
  // Local copy so edits show immediately while the debounced save is pending.
  const [edits, setEdits] = useState<Record<string, Record<string, unknown>>>({});
  const storedForModule = stored?.[module];
  const storedMap: Record<string, unknown> =
    storedForModule && typeof storedForModule === 'object' && !Array.isArray(storedForModule) ? storedForModule : {};
  const current: Record<string, unknown> = edits[module] ?? storedMap;

  // Once the saved value lands in settings, the local edit copy is redundant.
  useEffect(() => {
    setEdits((e) => {
      if (!(module in e)) return e;
      const { [module]: _drop, ...rest } = e;
      return rest;
    });
  }, [storedForModule, module]);

  useEffect(() => {
    let cancelled = false;
    setSchema(null);
    setLoadError(false);
    axios.get(apiUrl(`/module/${module}/options`)).then((res) => {
      if (cancelled) return;
      const choices = (res.data.choices || []) as { value: string; label: string }[];
      setSchema({ choices, default: res.data.default, inputs: ((res.data.inputs || []) as ParamInput[]).filter(isParamInput) });
    }).catch(() => { if (!cancelled) setLoadError(true); });
    return () => { cancelled = true; };
  }, [module]);

  const commit = (next: Record<string, unknown>) => {
    if (!schema) return;
    const minimal = minimalStoredDefaults(schema.inputs, next);
    if (next.choice !== undefined) minimal.choice = next.choice; // kept even when it equals the factory default
    setEdits((e) => ({ ...e, [module]: minimal }));
    onUpdate(module, minimal);
  };

  const choice = schema ? storedChoice(current, schema.default ?? schema.choices[0]?.value, schema.choices.map((c) => c.value)) : undefined;
  const factoryInputs = schema?.inputs || [];
  const values = { ...Object.fromEntries(factoryInputs.map((i) => [i.name, i.default])), ...current };

  return (
    <div className="module-defaults" data-module={module}>
      <CatHeader
        title={heading?.title ?? t(`modules.${module}`, { defaultValue: module })}
        desc={heading?.desc ?? t('settings.moduleDefaultsHint', { defaultValue: 'Starting parameter values for new workflow runs. A workflow can still override them per run.' })}
      />
      {schema && schema.choices.length > 1 && (
        <Field label={t('settings.moduleDefaultsFramework', { defaultValue: 'Framework' })} htmlFor="module-defaults-choice">
          <Select
            id="module-defaults-choice"
            value={choice ?? ''}
            onChange={(e: React.ChangeEvent<HTMLSelectElement>) => commit({ ...current, choice: e.target.value })}
          >
            {schema.choices.map((c) => <option key={c.value} value={c.value}>{translateOption(c.label)}</option>)}
          </Select>
        </Field>
      )}
      {loadError && <ErrorState title={t('settings.moduleDefaultsLoadError', { defaultValue: 'Could not load the module parameters.' })} message="" />}
      {!schema && !loadError && <LoadingState message={t('common.loading')} />}
      {schema && (
        <>
          <ModuleParams
            key={module}
            module={module}
            inputs={factoryInputs}
            values={values}
            choice={choice}
            onChange={(name, value) => commit({ ...current, [name]: value })}
            onReset={(name) => { const next = { ...current }; delete next[name]; commit(next); }}
            onResetAll={(names) => { const next = { ...current }; names.forEach((n) => { delete next[n]; }); commit(next); }}
          />
          <div className="module-defaults__footer">
            <Button variant="ghost" size="sm" disabled={Object.keys(current).length === 0} onClick={() => commit({})}>
              {t('settings.moduleDefaultsReset', { defaultValue: 'Reset to factory' })}
            </Button>
          </div>
        </>
      )}
      {children}
    </div>
  );
};

const FilterTractogramsSettings: React.FC<{
  settings: any;
  onUpdate: (key: string, value: any) => void;
}> = ({ settings, onUpdate }) => {
  const { t } = useTranslation();

  return (
    <div className="filter-tractograms-settings">
      <CatHeader title={t('settings.filterTractograms', { defaultValue: 'Tractogram filtering' })} desc={t('settings.filterTractogramsDesc', { defaultValue: 'Defaults for filtering whole-brain tractograms.' })} />

      <Field label={t('settings.outlierThreshold')} description={t('settings.outlierThresholdDesc')}>
        <div className="slider-control">
          <input
            type="range"
            min="0"
            max="1"
            step="0.1"
            value={settings.filterTractograms?.outlier_threshold ?? 0.5}
            onChange={(e) => onUpdate('filterTractograms', (prev: any) => ({ ...prev, outlier_threshold: parseFloat(e.target.value) }))}
          />
          <span className="slider-value">{(settings.filterTractograms?.outlier_threshold ?? 0.5).toFixed(1)}</span>
        </div>
      </Field>

      <Field label={t('settings.gaussianSigma')} description={t('settings.gaussianSigmaDesc')}>
        <div className="slider-control">
          <input
            type="range"
            min="0"
            max="20"
            step="1"
            value={settings.filterTractograms?.gaussian ?? 5}
            onChange={(e) => onUpdate('filterTractograms', (prev: any) => ({ ...prev, gaussian: parseFloat(e.target.value) }))}
          />
          <span className="slider-value">{settings.filterTractograms?.gaussian ?? 5}</span>
        </div>
      </Field>
    </div>
  );
};

const ModulesSettings: React.FC<{
  settings: any;
  onUpdate: (key: string, value: any) => void;
}> = ({ settings, onUpdate }) => {
  const { t } = useTranslation();

  return (
    <div className="settings-section">
      <CatHeader title={t('settings.modules')} desc={t('settings.modulesDesc', { defaultValue: 'Default parameters for tractogram processing and analysis modules.' })} />

      <Field label={t('settings.lesionDistanceThreshold', { defaultValue: 'Lesion-distance threshold' })} description={t('settings.lesionDistanceThresholdDesc', { defaultValue: 'On the Lesion page, only show tracts within this distance (mm) of the lesion.' })}>
        <div className="slider-control">
          <input
            type="range"
            min="1"
            max="50"
            step="1"
            value={settings.lesionDistanceThresholdMm ?? 10}
            onChange={(e) => onUpdate('lesionDistanceThresholdMm', parseInt(e.target.value))}
          />
          <span className="slider-value">{settings.lesionDistanceThresholdMm ?? 10} mm</span>
        </div>
      </Field>
    </div>
  );
};

const DependenciesSettings: React.FC<{
  dependencies: Record<string, Dependency>;
  dependenciesLoading: boolean;
  dependenciesError: string | null;
  onReload: () => void;
  installStatuses: Record<string, InstallStatus>;
  onInstall: (depKey: string) => Promise<unknown>;
  onUninstall: (depKey: string) => Promise<unknown>;
  onStartDocker: () => Promise<unknown>;
  onRunSetupWizard?: () => void;
}> = ({ dependencies, dependenciesLoading, dependenciesError, onReload, installStatuses, onInstall, onUninstall, onStartDocker, onRunSetupWizard }) => {
  const { t } = useTranslation();

  return (
    <div className="settings-section">
      <CatHeader title={t('settings.optionalDependencies')} desc={t('settings.optionalDependenciesDesc')} />
      {onRunSetupWizard && (
        <div style={{ marginBottom: 12 }}>
          <Button variant="secondary" size="sm" onClick={onRunSetupWizard}>{t('wizard.runAgain')}</Button>
        </div>
      )}

      {dependenciesLoading ? (
        <LoadingState message={t('common.loading')} />
      ) : dependenciesError ? (
        <ErrorState
          title={t('settings.dependenciesLoadError')}
          message={dependenciesError}
          action={<Button variant="secondary" size="sm" onClick={onReload}>{t('backend.retry')}</Button>}
        />
      ) : (
        <DependencyList dependencies={dependencies} installStatuses={installStatuses} onInstall={onInstall} onUninstall={onUninstall} onStartDocker={onStartDocker} />
      )}
    </div>
  );
};

export default SettingsModal;
