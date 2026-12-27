import React, { useEffect, useState, useRef, lazy, Suspense } from 'react';
import { AnimatePresence } from 'motion/react';
import { Icon } from '@iconify/react/offline';
import { useTranslation } from '../locales/useTranslation';
import SubjectList from './SubjectList';
import SettingsModal from './SettingsModal';
import FirstRunWizard from '../features/dependencies/FirstRunWizard';
import ResearchDisclaimer, { disclaimerAccepted } from '../features/disclaimer/ResearchDisclaimer';
import FloatingRunStatus from './FloatingRunStatus';
import SplashScreen from './SplashScreen';
import { SettingsProvider, useSettings } from '../contexts/SettingsContext';
import type { Subject } from '../types';
import axios from 'axios';
import Workflow from './Workflow';
import SubjectRecap from './SubjectRecap';
import RegistrationSelector from './RegistrationSelector';
import Sidebar from './Sidebar';
import Breadcrumb from './Breadcrumb';
import Dashboard from './Dashboard';
import Analysis from './Analysis';
import Recap from './Recap';
import PatientTimeline from './PatientTimeline';
import LongitudinalView from './LongitudinalView';
import AddSubject from './AddSubject';
import CommandPalette from './CommandPalette';
import { NotificationProvider, useNotifications } from './Notifications';
import { RunProvider, useRuns } from './RunContext';
import ConnectionBanner from './ConnectionBanner';
import { PageTransition } from './animations/PageTransition';
import { MODULE_DEPENDENCIES } from '../config/moduleDependencies';
import { Button, EmptyState, Input, LoadingState, MultiSelect } from './ui';
import type { ViewType } from '../types';
import { API_BASE as API, getApiErrorMessage } from '../lib/apiBase';
import ModuleParams from '../features/workflow/ModuleParams';
import { isModified, withStoredDefaults, storedChoice, buildModulePayload, formatParamValue, isParamInput, nonDefaultParams, effectiveValue, type ParamInput } from '../features/workflow/paramLogic';

interface ModuleStatus {
  status: string;
  variant?: string;
  missing?: string[];
  waiting_on?: string[] | null;
}
interface MenuItem { index: number; label: string; modules: string[] }

const AppContent: React.FC = () => {
  const { t, translateOption, changeLanguage, i18n } = useTranslation();
  const { runs, addRun, removeRun, startMultipleRuns } = useRuns();
  const { addNotification } = useNotifications();
  const { settings, loading, loadError, updateSetting } = useSettings();
  const storedModuleDefaultsRef = useRef<Record<string, any>>(settings.modules || {});
  storedModuleDefaultsRef.current = settings.modules || {};
  const [subjects, setSubjects] = useState<Subject[]>([]);
  const [menu, setMenu] = useState<MenuItem[]>([]);
  const [selectedSubject, setSelectedSubject] = useState<string>('');
  const [selectionModules, setSelectionModules] = useState<string[]>([]);
  const [executionOrder, setExecutionOrder] = useState<string[]>([]);
  // Latest selection, readable synchronously (Workflow calls onChange then onReorder in one handler).
  const selectionRef = useRef<string[]>([]);
  const [newSubjectId, setNewSubjectId] = useState('');
  const [dicomPath, setDicomPath] = useState('');
  const [conversionId, setConversionId] = useState<string | null>(null);
  const [conversionScans, setConversionScans] = useState<any[] | null>(null);
  const [conversionStep, setConversionStep] = useState<'idle' | 'converting' | 'review' | 'done' | 'error'>('idle');
  const [view, setView] = useState<ViewType>('home');
  const [viewHistory, setViewHistory] = useState<ViewType[]>(['home']);
  const [isStarting, setIsStarting] = useState(false);
  const [showSettingsModal, setShowSettingsModal] = useState(false);
  const [wizardOpen, setWizardOpen] = useState(false);
  const wizardAutoShown = useRef(false);
  const [showCommandPalette, setShowCommandPalette] = useState(false);
  const [showSplash, setShowSplash] = useState(() => {
    const hasSeenSplash = sessionStorage.getItem('meridian_splash_shown');
    return !hasSeenSplash;
  });
  // First run: show the setup wizard once, after the splash, until it is finished or skipped.
  const [wizardAutoInstall, setWizardAutoInstall] = useState<string[]>([]);
  // The research-use acknowledgement comes first; the setup wizard waits for it.
  const disclaimerPending = !loading && !loadError && !disclaimerAccepted(settings.general?.researchDisclaimer);
  useEffect(() => {
    if (wizardAutoShown.current || loading || loadError || showSplash || disclaimerPending) return;
    if (settings.general?.setupWizardCompleted === false) {
      wizardAutoShown.current = true;
      // Tools ticked in the desktop setup window: the wizard opens on them and installs them in order.
      (async () => {
        const keys = await window.electron?.takePendingDependencies?.().catch(() => []) ?? [];
        setWizardAutoInstall(keys);
        setWizardOpen(true);
      })();
    }
  }, [loading, loadError, showSplash, disclaimerPending, settings.general?.setupWizardCompleted]);
  const completeWizard = () => {
    setWizardOpen(false);
    updateSetting('general', 'setupWizardCompleted', true).catch(() => {});
  };
  // Subject sorting
  const [subjectSortMode, setSubjectSortMode] = useState<'alpha' | 'date'>('date');
  const [subjectSortAsc, setSubjectSortAsc] = useState<boolean>(false);
  // Longitudinal patient tracking
  const [selectedPatient, setSelectedPatient] = useState<string>('');
  const [patientIds, setPatientIds] = useState<string[]>([]);
  // Removed single active module logic; introduce maps for multi-module options
  const [moduleOptionsMap, setModuleOptionsMap] = useState<Record<string, any>>({});
  const [moduleSelectionsMap, setModuleSelectionsMap] = useState<Record<string, { choice?: string; choices?: string[]; inputs: Record<string, any>; params?: Record<string, any> }>>({});
  const moduleOptionsMapRef = React.useRef(moduleOptionsMap);
  useEffect(() => { moduleOptionsMapRef.current = moduleOptionsMap; }, [moduleOptionsMap]);

  // Apply persisted preferences when loaded and after edits in Settings.
  useEffect(() => {
    if (!loading && settings.general.language && i18n.language !== settings.general.language) {
      void i18n.changeLanguage(settings.general.language);
    }
  }, [loading, settings.general.language, i18n]);

  useEffect(() => {
    if (!loading && settings.general.theme) {
      document.documentElement.setAttribute('data-theme', settings.general.theme);
    }
  }, [loading, settings.general.theme]);

  // Preserve initial arrival order as pseudo timestamp for date sorting fallback
  const [subjectOriginalIndex, setSubjectOriginalIndex] = useState<Record<string, number>>({});
  // Multi-subject selection state (ordered by click time)
  const [selectedSubjectsForBatch, setSelectedSubjectsForBatch] = useState<string[]>([]);
  // System dependency status (tools and per-module locks)
  const [systemDeps, setSystemDeps] = useState<{
    tools: Record<string, any>;
    modules: Record<string, { locked: boolean; reason?: string; optionLocks?: Record<string, string | null> }>;
  } | null>(null);
  const [depsTried, setDepsTried] = useState(false);

  // Load state for the lists fed by load(): `error` is a user-facing message, never an empty list in disguise.
  const [loadState, setLoadState] = useState<Record<'subjects' | 'menu' | 'patients', { loading: boolean; error: string | null }>>({
    subjects: { loading: true, error: null },
    menu: { loading: true, error: null },
    patients: { loading: true, error: null },
  });
  const loadErrorMessage = (error: unknown): string => {
    const code = (error as { response?: { data?: { code?: string } } })?.response?.data?.code;
    if (code === 'library_unavailable') return t('common.libraryUnavailable');
    return getApiErrorMessage(error) || t('common.loadFailed');
  };

  useEffect(() => { selectionRef.current = selectionModules; }, [selectionModules]);
  useEffect(() => { load(); }, []);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setShowCommandPalette(true);
      }
      if ((event.metaKey || event.ctrlKey) && event.key === ',') {
        event.preventDefault();
        setShowSettingsModal(true);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);
  // No longer need to listen for reset events - handled by RunContext
  const load = async () => {
    const mark = (key: 'subjects' | 'menu' | 'patients', loading: boolean, error: string | null = null) =>
      setLoadState(prev => ({ ...prev, [key]: { loading, error } }));
    mark('subjects', true); mark('menu', true); mark('patients', true);
    // The four requests are independent; each keeps its own error handling.
    await Promise.all([
      (async () => {
        try {
          const subs = await axios.get(`${API}/subjects`);
          const arr: Subject[] = subs.data.subjects || [];
          setSubjects(arr);
          setSubjectOriginalIndex(prev => {
            const next = { ...prev };
            arr.forEach((s, idx) => { if (next[s.id] == null) next[s.id] = idx + Date.now(); }); // ensure uniqueness
            return next;
          });
          mark('subjects', false);
        } catch (error) {
          setSubjects([]);
          mark('subjects', false, loadErrorMessage(error));
        }
      })(),
      (async () => {
        try {
          const menuResp = await axios.get(`${API}/menu`);
          setMenu(menuResp.data.menu || []);
          mark('menu', false);
        } catch (error) {
          setMenu([]);
          mark('menu', false, loadErrorMessage(error));
        }
      })(),
      (async () => {
        try {
          const patResp = await axios.get(`${API}/patients`);
          const pats = patResp.data.patients || patResp.data || [];
          setPatientIds(pats.map((p: any) => p.patient_id || p.id));
          mark('patients', false);
        } catch (error) {
          setPatientIds([]);
          mark('patients', false, loadErrorMessage(error));
        }
      })(),
      (async () => {
        try {
          const depResp = await axios.get(`${API}/system/dependencies`);
          setSystemDeps(depResp.data);
          setDepsTried(true);
        } catch (error) {
          setSystemDeps(null);
          setDepsTried(true);
        }
      })(),
    ]);
  };

  // Compute sorted subjects list (alphabetical or by date if available)
  const sortedSubjects = React.useMemo(() => {
    const arr = [...subjects];
    if (subjectSortMode === 'alpha') {
      arr.sort((a, b) => subjectSortAsc ? a.id.localeCompare(b.id) : b.id.localeCompare(a.id));
      return arr;
    }
    // date mode: detect timestamp-like field
    const getTs = (s: any) => {
      const cand = s.created_at || s.created || s.modified || s.mtime || s.date;
      if (cand) {
        const t = new Date(cand).getTime();
        if (!isNaN(t)) return t;
      }
      // Fallback: use preserved original index (acts like insertion time)
      return subjectOriginalIndex[s.id] || 0;
    };
    arr.sort((a, b) => {
      const ta = getTs(a); const tb = getTs(b);
      if (ta === tb) return 0;
      return subjectSortAsc ? ta - tb : tb - ta;
    });
    return arr;
  }, [subjects, subjectSortMode, subjectSortAsc, subjectOriginalIndex]);

  const toggleAlphaSort = () => {
    setSubjectSortMode('alpha');
    setSubjectSortAsc(prev => subjectSortMode === 'alpha' ? !prev : true);
  };
  const toggleDateSort = () => {
    setSubjectSortMode('date');
    setSubjectSortAsc(prev => subjectSortMode === 'date' ? !prev : false);
  };

  // Check if a module's dependencies are satisfied
  const areDependenciesMet = (module: string, subjectId: string): boolean => {
    const dependencies = MODULE_DEPENDENCIES[module] || [];
    const subject = subjects.find(s => s.id === subjectId);
    if (!subject) return false;

    return dependencies.every(dep => {
      const depStatus = subject.modules?.[dep];
      // A dependency is met if it's either completed OR selected for execution
      const isCompleted = depStatus && depStatus.status === 'completed';
      const isSelected = selectionModules.includes(dep);
      return isCompleted || isSelected;
    });
  };

  // Get missing dependencies for a module
  const getMissingDependencies = (module: string, subjectId: string): string[] => {
    const dependencies = MODULE_DEPENDENCIES[module] || [];
    const subject = subjects.find(s => s.id === subjectId);
    if (!subject) return dependencies;

    return dependencies.filter(dep => {
      const depStatus = subject.modules?.[dep];
      const isCompleted = depStatus && depStatus.status === 'completed';
      const isSelected = selectionModules.includes(dep);
      return !isCompleted && !isSelected;
    });
  };

  const handleRun = async () => {
    if (!selectedSubject || selectionModules.length === 0 || isStarting) return;

    // Use execution order for module sequence
    const modulesToRun = executionOrder.length > 0 ? executionOrder : selectionModules;

    // Block run if any module is locked by system dependencies
    const lockedModules: string[] = [];
    const lockReasons: Record<string, string> = {};
    if (systemDeps && systemDeps.modules) {
      modulesToRun.forEach(m => {
        const lock = systemDeps.modules[m as keyof typeof systemDeps.modules] as any;
        if (lock && lock.locked) {
          lockedModules.push(m);
          if (lock.reason) lockReasons[m] = lock.reason;
        }
      });
    }
    if (lockedModules.length > 0) {
      const reasons = lockedModules.map(m => `${m}${lockReasons[m] ? ` (${lockReasons[m]})` : ''}`).join('; ');
      addNotification(t('execution.systemDependencyErrorInline', { reasons }), 'error', 10000);
      return;
    }

    // Check dependencies based on execution order - each module's dependencies should either be
    // completed already or appear earlier in the execution order
    const invalidModules = [];
    for (let i = 0; i < modulesToRun.length; i++) {
      const module = modulesToRun[i];
      const dependencies = MODULE_DEPENDENCIES[module] || [];

      for (const dep of dependencies) {
        const subject = subjects.find(s => s.id === selectedSubject);
        const depStatus = subject?.modules?.[dep];
        const isCompleted = depStatus && depStatus.status === 'completed';
        const isEarlierInOrder = modulesToRun.indexOf(dep) < i && modulesToRun.indexOf(dep) !== -1;

        if (!isCompleted && !isEarlierInOrder) {
          invalidModules.push({ module, missingDep: dep });
        }
      }
    }

    if (invalidModules.length > 0) {
      const details = invalidModules.map(({ module, missingDep }) =>
        `${module} (${t('execution.requiresModule', { modules: missingDep })})`
      ).join('; ');

      addNotification(t('execution.dependencyErrorDetail', { details }), 'error', 10000);
      return;
    }

    // Build module options payload (choice/choices + inputs)
    const module_options: Record<string, any> = {};
    modulesToRun.forEach(m => {
      const sel = moduleSelectionsMap[m];
      const opts = moduleOptionsMap[m];
      const payload = buildModulePayload(sel, opts);
      if (payload) {
        module_options[m] = payload;
      }
    });
    const payload = { selection: { subject_id: selectedSubject, algorithm: null, modules: modulesToRun, upload: false, module_options } };

    // If multiple subjects are selected for batch processing, use multi-run
    setIsStarting(true);
    if (selectedSubjectsForBatch.length > 1) {
      try {
        const runsToStart = selectedSubjectsForBatch.map((subject_id) => ({
          subject_id,
          modules: modulesToRun,
          moduleOptions: module_options
        }));
        await startMultipleRuns(runsToStart, null);
        setSelectedSubjectsForBatch([]);
      } catch (error) {
        addNotification(`${t('execution.runStartError')} ${getApiErrorMessage(error)}`, 'error');
      } finally {
        setIsStarting(false);
      }
      return;
    }

    // Single subject run
    try {
      const resp = await axios.post(`${API}/run`, payload);
      const runId = resp.data.run_id;
      // Add run to global context
      addRun(runId, selectedSubject);
    } catch (error) {
      addNotification(`${t('execution.runStartError')} ${getApiErrorMessage(error)}`, 'error');
    } finally {
      setIsStarting(false);
    }
  };

  const handleSubjectClick = (id: string) => {
    setSelectedSubject(id);
    navigateTo('viz');
    setSelectedSubjectsForBatch([id]);
  };

  const toggleSubjectForBatch = (subjectId: string) => {
    setSelectedSubjectsForBatch(prev => {
      const newSelection = prev.includes(subjectId)
        ? prev.filter(s => s !== subjectId)
        : [...prev, subjectId];
      
      // Update selectedSubject to match the first selected subject for visual consistency
      if (newSelection.length > 0) {
        setSelectedSubject(newSelection[0]);
      }
      
      return newSelection;
    });
  };

  const selectAllSubjectsForBatch = () => {
    const allSubjects = subjects.map(s => s.id);
    setSelectedSubjectsForBatch(allSubjects);
    // Update selectedSubject to the first subject for visual consistency
    if (allSubjects.length > 0) {
      setSelectedSubject(allSubjects[0]);
    }
  };
  const clearAllSubjectsForBatch = () => {
    setSelectedSubjectsForBatch([]);
    // Clear selectedSubject when batch is cleared
    setSelectedSubject('');
  };

  const handleModuleSelectionChange = (modules: string[]) => {
    // Remove system-locked modules (if any)
    let filteredModules = modules;
    if (systemDeps && systemDeps.modules) {
      const lockedSet = new Set(Object.entries(systemDeps.modules).filter(([_, v]: any) => v && (v as any).locked).map(([k]) => k));
      if (lockedSet.size > 0) {
        filteredModules = filteredModules.filter(m => !lockedSet.has(m));
      }
    }
    // Check for removed modules and automatically remove any dependent modules
    const removedModules = selectionModules.filter(m => !filteredModules.includes(m));
    let finalModules = filteredModules;

    if (removedModules.length > 0) {
      // Transitive dependents of the removed modules (A removed -> B needs A -> C needs B all go)
      const gone = new Set(removedModules);
      let grew = true;
      while (grew) {
        grew = false;
        for (const [module, deps] of Object.entries(MODULE_DEPENDENCIES)) {
          if (!gone.has(module) && deps.some(dep => gone.has(dep))) { gone.add(module); grew = true; }
        }
      }
      // Remove dependent modules from the final selection (keeping the locked-module filtering)
      finalModules = filteredModules.filter(m => !gone.has(m));
    }

    selectionRef.current = finalModules;
    setSelectionModules(finalModules);
    // Sync execution order: keep existing order for modules still selected, add new ones to end
    setExecutionOrder(prev => {
      const existing = prev.filter(m => finalModules.includes(m));
      const newOnes = finalModules.filter(m => !prev.includes(m));
      return [...existing, ...newOnes];
    });
  };

  // Prune selected modules if they become locked after dependency fetch
  useEffect(() => {
    if (!systemDeps || !selectionModules.length) return;
    const lockedSet = new Set(Object.entries(systemDeps.modules || {}).filter(([_, v]: any) => v && (v as any).locked).map(([k]) => k));
    if (lockedSet.size === 0) return;
    const toRemove = selectionModules.filter(m => lockedSet.has(m));
    if (toRemove.length > 0) {
      const remaining = selectionModules.filter(m => !lockedSet.has(m));
      setSelectionModules(remaining);
      setExecutionOrder(prev => prev.filter(m => !lockedSet.has(m)));
    }
  }, [systemDeps]);

  const navigateTo = (newView: ViewType, subjectId?: string) => {
    if (subjectId) {
      setSelectedSubject(subjectId);
      setSelectedSubjectsForBatch([subjectId]);
    }
    if (newView === 'settings') {
      setShowSettingsModal(true);
      return;
    }
    setViewHistory(prev => [...prev, newView]);
    setView(newView);
  };

  const openSettingsModal = () => {
    setShowSettingsModal(true);
  };

  const goBack = () => {
    if (viewHistory.length > 1) {
      const newHistory = [...viewHistory];
      newHistory.pop();
      const previousView = newHistory[newHistory.length - 1];
      setViewHistory(newHistory);
      setView(previousView);

      if (previousView === 'home') {
        setModuleOptionsMap({});
        setModuleSelectionsMap({});
        setSelectionModules([]);
        setExecutionOrder([]);
        setSelectedSubjectsForBatch([]);
      }
    }
  };

  const handleConvert = async () => {
    if (!newSubjectId.trim() || !dicomPath.trim()) return;
    setConversionStep('converting');
    setConversionScans(null);
    setConversionId(null);
    try {
      const resp = await axios.post(`${API}/convert/start`, { subject_id: newSubjectId.trim(), dicom_path: dicomPath.trim() });
      const convId: string = resp.data.conversion_id;
      setConversionId(convId);
      addRun(convId, newSubjectId.trim());
    } catch (e: any) {
      setConversionStep('error');
    }
  };

  // Watch RunContext for conversion status changes
  const convStatus = conversionId ? runs[conversionId]?.data.status : undefined;
  useEffect(() => {
    if (!conversionId) return;
    const status = convStatus;
    if (!status) return;
    if (status === 'review' && conversionStep !== 'review') {
      axios.get(`${API}/convert/${conversionId}/scans`).then(r => {
        setConversionScans(r.data.scans || []);
        setConversionStep('review');
      }).catch(() => setConversionStep('error'));
    } else if (status === 'skipped') {
      load().then(() => {
        setSelectedSubject(newSubjectId.trim());
        setNewSubjectId('');
        setDicomPath('');
        setConversionStep('idle');
        setConversionId(null);
      });
    } else if (status === 'error') {
      setConversionStep('error');
    }
  // Fires once per status transition (not on every log line / runs update).
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [convStatus, conversionId]);

  const handleFinalize = async (assignments: Record<string, string>) => {
    if (!conversionId) return;
    try {
      await axios.post(`${API}/convert/${conversionId}/finalize`, { assignments });
      await load();
      setSelectedSubject(newSubjectId.trim());
      setNewSubjectId('');
      setDicomPath('');
      setConversionStep('idle');
      setConversionId(null);
      setConversionScans(null);
    } catch (e: any) {
      setConversionStep('error');
    }
  };

  const handlePatientLink = async (patientId: string, subjectId: string, date: string) => {
    try {
      await axios.post(`${API}/patients/auto-create-or-append`, {
        patient_id: patientId,
        subject_id: subjectId,
        date,
        label: `Session ${(patientIds.includes(patientId) ? '' : '1')}`.trim() || 'Session 1',
      });
      // Refresh patient IDs
      const patResp = await axios.get(`${API}/patients`);
      const pats = patResp.data.patients || patResp.data || [];
      setPatientIds(pats.map((p: any) => p.patient_id || p.id));
    } catch {
      // Patient linking is best-effort; don't block the conversion flow
    }
  };

  // Sync module options when selection changes (avoid infinite loop by not depending on options map)
  useEffect(() => {
    // prune removed modules only if needed
    setModuleOptionsMap(prev => {
      const removed = Object.keys(prev).filter(k => !selectionModules.includes(k));
      if (!removed.length) return prev; // no change
      const next = { ...prev };
      removed.forEach(k => delete next[k]);
      return next;
    });
    setModuleSelectionsMap(prev => {
      const removed = Object.keys(prev).filter(k => !selectionModules.includes(k));
      if (!removed.length) return prev;
      const next = { ...prev };
      removed.forEach(k => delete next[k]);
      return next;
    });
    // fetch options for newly added modules (using ref to current state)
    const current = moduleOptionsMapRef.current;
    selectionModules.forEach(m => {
      if (!current[m]) {
        const subjParam = selectedSubject ? `?subject_id=${encodeURIComponent(selectedSubject)}` : '';
        axios.get(`${API}/module/${m}/options${subjParam}`).then(res => {
          if (res.data.hasOptions) {
            setModuleOptionsMap(o => ({ ...o, [m]: res.data }));
            setModuleSelectionsMap(s => {
              const existing = s[m] || { inputs: {} };
              // If existing choice is missing (either unset or removed due to conditional logic), set default.
              const validChoices: string[] = (res.data.choices || []).map((c: any) => c.value);
              let nextChoice = existing.choice;
              let nextChoices = existing.choices;

              // Handle multi-select choices
              if (res.data.multiSelect) {
                if (!nextChoices || !Array.isArray(nextChoices)) {
                  nextChoices = res.data.defaults || [];
                }
                // Filter out invalid choices
                nextChoices = (nextChoices || []).filter((c: string) => validChoices.includes(c));
                return { ...s, [m]: { ...existing, choices: nextChoices, params: initParams(m, res.data.inputs, existing.params) } };
              } else {
                // Handle single-select choices
                if (!nextChoice || !validChoices.includes(nextChoice)) {
                  nextChoice = storedChoice(storedModuleDefaultsRef.current[m], res.data.default, validChoices);
                }
                // Initialize input defaults (for type: "choices" and other inputs)
                const nextInputs = { ...existing.inputs };
                if (res.data.inputs) {
                  res.data.inputs.forEach((inp: any) => {
                    if (!isParamInput(inp) && nextInputs[inp.name] === undefined && inp.default !== undefined) {
                      nextInputs[inp.name] = inp.default;
                    }
                  });
                }
                return { ...s, [m]: { ...existing, choice: nextChoice, inputs: nextInputs, params: initParams(m, res.data.inputs, existing.params) } };
              }
            });
          }
        }).catch(() => {/* ignore */ });
      }
    });
  }, [selectionModules]);

  // Param inputs whose defaults are overlaid with the user's global module defaults (Settings).
  const paramInputsFor = (mod: string, inputs: any[] | undefined): ParamInput[] =>
    withStoredDefaults((inputs || []).filter(isParamInput) as ParamInput[], storedModuleDefaultsRef.current[mod]);
  // Selections hold only the user's overrides, so later changes to Settings defaults still apply.
  const initParams = (_mod: string, _inputs: any[] | undefined, existing?: Record<string, any>) => existing;
  const updateModuleParams = (mod: string, patch: (cur: Record<string, any>) => Record<string, any>) => {
    setModuleSelectionsMap(prev => {
      const existing = prev[mod] || { inputs: {} };
      return { ...prev, [mod]: { ...existing, params: patch(existing.params || {}) } };
    });
  };
  const updateModuleChoice = (mod: string, choice: string) => {
    setModuleSelectionsMap(prev => ({ ...prev, [mod]: { ...(prev[mod] || { inputs: {} }), choice } }));

    // Auto-add segmentBrainStructures with FastSurfer when MRtrix ACT is selected
    if (mod === 'reconstruction' && choice === 'mrtrix_singleshell_ss3t_ACT-hsvs') {
      if (!selectionModules.includes('segmentBrainStructures')) {
        const reconIndex = selectionModules.indexOf('reconstruction');
        const newSelection = [...selectionModules];
        newSelection.splice(reconIndex, 0, 'segmentBrainStructures');
        selectionRef.current = newSelection;
        setSelectionModules(newSelection);
        // handleRun sends executionOrder, so the auto-added module must be in it too (before reconstruction).
        setExecutionOrder(prev => {
          if (prev.includes('segmentBrainStructures')) return prev;
          const at = prev.indexOf('reconstruction');
          return at === -1 ? [...prev, 'segmentBrainStructures'] : [...prev.slice(0, at), 'segmentBrainStructures', ...prev.slice(at)];
        });
        setModuleSelectionsMap(prev => ({ ...prev, ['segmentBrainStructures']: { ...(prev['segmentBrainStructures'] || { inputs: {} }), choice: 'fastsurfer' } }));
      }
    }
  };
  const updateModuleChoices = (mod: string, choices: string[]) => {
    setModuleSelectionsMap(prev => ({ ...prev, [mod]: { ...(prev[mod] || { inputs: {} }), choices } }));
  };
  const toggleModuleChoice = (mod: string, value: string) => {
    setModuleSelectionsMap(prev => {
      const existing = prev[mod] || { inputs: {} };
      const currentChoices = existing.choices || [];
      const newChoices = currentChoices.includes(value)
        ? currentChoices.filter(c => c !== value)
        : [...currentChoices, value];
      return { ...prev, [mod]: { ...existing, choices: newChoices } };
    });
  };
  const updateModuleInput = (mod: string, name: string, value: any) => {
    setModuleSelectionsMap(prev => ({ ...prev, [mod]: { ...(prev[mod] || { inputs: {} }), inputs: { ...(prev[mod]?.inputs || {}), [name]: value } } }));
  };

  return (
    <>
      <SplashScreen isVisible={showSplash} onDismiss={() => setShowSplash(false)} />
      <div className={`app-layout ${view === 'viz' ? 'app-layout-fixed' : ''}`} style={{ opacity: showSplash ? 0 : 1, pointerEvents: showSplash ? 'none' : 'auto', transition: 'opacity 0.3s ease-out' }}>
      <ConnectionBanner />
      <ResearchDisclaimer open={disclaimerPending && !showSplash} />
      <FirstRunWizard open={wizardOpen} autoInstall={wizardAutoInstall} onHide={() => setWizardOpen(false)} onComplete={completeWizard} />
      <Sidebar currentView={view} onChangeView={navigateTo} onOpenSettings={openSettingsModal} selectedSubject={selectedSubject} />

      <main className="main-content">
        {view === 'detail' && (
          <div className="app-breadcrumb-bar">
            <Breadcrumb items={[
              { label: t('header.subjects'), onClick: () => navigateTo('subjects') },
              ...(selectedSubject ? [{ label: selectedSubject, onClick: () => navigateTo('viz') }] : []),
              { label: t('workflow.workflowDesigner', { defaultValue: 'Workflow' }) },
            ]} className="lat-eyebrow" />
          </div>
        )}
        {view === 'subjects' && (
          <div className="app-breadcrumb-bar">
            <Breadcrumb items={[
              { label: t('header.home', { defaultValue: 'Home' }), onClick: () => navigateTo('home') },
              { label: t('header.subjects') },
            ]} className="lat-eyebrow" />
          </div>
        )}
        {view === 'add-subject' && (
          <div className="app-breadcrumb-bar">
            <Breadcrumb items={[
              { label: t('header.home', { defaultValue: 'Home' }), onClick: () => navigateTo('home') },
              { label: t('header.subjects'), onClick: () => navigateTo('subjects') },
              { label: t('sidebar.addSubject', { defaultValue: 'Add subject' }) },
            ]} className="lat-eyebrow" />
          </div>
        )}
        {view === 'analysis' && (
          <div className="app-breadcrumb-bar">
            <Breadcrumb items={[
              { label: t('header.home', { defaultValue: 'Home' }), onClick: () => navigateTo('home') },
              { label: t('sidebar.analysis', { defaultValue: 'Analysis' }) },
            ]} className="lat-eyebrow" />
          </div>
        )}
        {view === 'recap' && (
          <div className="app-breadcrumb-bar">
            <Breadcrumb items={[
              { label: t('header.subjects'), onClick: () => navigateTo('subjects') },
              ...(selectedSubject ? [{ label: selectedSubject, onClick: () => navigateTo('viz') }] : []),
              { label: t('recap.statsTitle') },
            ]} className="lat-eyebrow" />
          </div>
        )}
        {view === 'viz' && (
          <div className="app-breadcrumb-bar">
            <Breadcrumb items={[
              { label: t('header.subjects'), onClick: () => navigateTo('subjects') },
              ...(selectedSubject ? [{ label: selectedSubject, onClick: () => navigateTo('viz') }] : []),
              { label: t('sidebar.viewer', { defaultValue: 'Viewer' }) },
            ]} className="lat-eyebrow" />
          </div>
        )}
        {view === 'longitudinal' && (
          <div className="app-breadcrumb-bar">
            <Breadcrumb items={[
              { label: t('header.home', { defaultValue: 'Home' }), onClick: () => navigateTo('home') },
              ...(selectedPatient
                ? [
                    { label: t('longitudinal.patients', { defaultValue: 'Patients' }), onClick: () => setSelectedPatient('') },
                    { label: selectedPatient },
                  ]
                : [{ label: t('longitudinal.patients', { defaultValue: 'Patients' }) }]
              ),
            ]} className="lat-eyebrow" />
          </div>
        )}
        <AnimatePresence mode="wait" initial={false}>
        {view === 'add-subject' && (
          <PageTransition key="add-subject" transitionKey="add-subject">
            <AddSubject
              newSubjectId={newSubjectId}
              setNewSubjectId={setNewSubjectId}
              dicomPath={dicomPath}
              setDicomPath={setDicomPath}
              onConvert={handleConvert}
              conversionStep={conversionStep}
              conversionScans={conversionScans}
              onFinalize={handleFinalize}
              existingPatientIds={patientIds}
              onPatientLink={handlePatientLink}
            />
          </PageTransition>
        )}

        {view === 'home' && (
          <PageTransition key="home" transitionKey="home">
            <Dashboard
              subjects={subjects}
              loading={loadState.subjects.loading}
              loadError={loadState.subjects.error}
              onRetry={load}
              onNavigateToSubjects={() => navigateTo('subjects')}
              onSelect={handleSubjectClick}
            />
          </PageTransition>
        )}

        {view === 'analysis' && (
          <PageTransition key="analysis" transitionKey="analysis">
            <Analysis subjects={subjects} />
          </PageTransition>
        )}

        {view === 'longitudinal' && (
          <PageTransition key="longitudinal" transitionKey="longitudinal">
            {selectedPatient ? (
              <LongitudinalView
                patientId={selectedPatient}
                onBack={() => setSelectedPatient('')}
                onViewSubject={(subjectId) => {
                  setSelectedSubject(subjectId);
                  setSelectedSubjectsForBatch([subjectId]);
                  navigateTo('viz', subjectId);
                }}
              />
            ) : (
              <PatientTimeline
                onSelectPatient={(patientId) => setSelectedPatient(patientId)}
              />
            )}
          </PageTransition>
        )}

        {view === 'subjects' && (
          <PageTransition key="subjects" transitionKey="subjects">
            <SubjectList
              subjects={sortedSubjects}
              loading={loadState.subjects.loading}
              loadError={loadState.subjects.error}
              selected={selectedSubject}
              selectedBatch={selectedSubjectsForBatch}
              sortMode={subjectSortMode}
              sortAsc={subjectSortAsc}
              onSelect={handleSubjectClick}
              onAlphaSort={toggleAlphaSort}
              onDateSort={toggleDateSort}
              onRefresh={load}
              onAdd={() => navigateTo('add-subject')}
              onToggleBatch={toggleSubjectForBatch}
              onSelectAllBatch={selectAllSubjectsForBatch}
              onClearBatch={clearAllSubjectsForBatch}
              onRunPipeline={selectedSubjectsForBatch.length > 0 ? () => navigateTo('detail') : undefined}
              onCompare={selectedSubjectsForBatch.length > 1 ? () => navigateTo('analysis') : undefined}
            />
          </PageTransition>
        )}
        {view === 'recap' && (
          <PageTransition key="recap" transitionKey="recap">
            <Recap
              subjectId={selectedSubject}
              subjects={subjects}
              onBack={() => navigateTo('subjects')}
              onOpenViewer={() => navigateTo('viz')}
            />
          </PageTransition>
        )}

        {view === 'viz' && (
          <PageTransition key="viz" transitionKey="viz" variant="fade" className="page-transition-full">
            <SubjectRecap
              subject={selectedSubject}
              onOpenStats={() => navigateTo('recap')}
              onProceed={() => {
                navigateTo('detail');
                // Load default workflow modules based on subject state
                const subject = subjects.find(s => s.id === selectedSubject);
                if (subject) {
                  const modStatuses = subject.modules || {};
                  const preprocessingDone = modStatuses.preprocessing?.status === 'completed';
                  const reconstructionDone = modStatuses.reconstruction?.status === 'completed';

                  // Build locked set from system dependencies
                  const lockedSet = new Set(
                    Object.entries(systemDeps?.modules || {})
                      .filter(([_, v]: any) => v && (v as any).locked)
                      .map(([k]) => k)
                  );

                  let defaultModules: string[] = [];
                  const defaultSelections: Record<string, { choice?: string; choices?: string[]; inputs: Record<string, any> }> = {};

                  if (!preprocessingDone && !reconstructionDone) {
                    // Awaiting preprocessing: full pipeline
                    defaultModules = ['preprocessing', 'reconstruction', 'autotracking'];
                  } else if (preprocessingDone && !reconstructionDone) {
                    // Preprocessed but not reconstructed
                    defaultModules = ['reconstruction', 'autotracking'];
                  }
                  // If reconstructed: no defaults to load (user picks what to do)

                  // Remove any system-locked modules
                  defaultModules = defaultModules.filter(m => !lockedSet.has(m));

                  if (defaultModules.length > 0) {
                    // The frameworks saved in Settings, else MRtrix (no ACT) and BundleSeg
                    if (defaultModules.includes('reconstruction')) {
                      defaultSelections['reconstruction'] = { choice: storedChoice(settings.modules?.reconstruction, 'mrtrix_singleshell_ss3t_noACT'), inputs: {} };
                    }
                    if (defaultModules.includes('autotracking')) {
                      defaultSelections['autotracking'] = { choice: storedChoice(settings.modules?.autotracking, 'BundleSeg'), inputs: {} };
                    }

                    setSelectionModules(defaultModules);
                    setExecutionOrder(defaultModules);
                    // Clear stale state and apply defaults
                    setModuleOptionsMap({});
                    setModuleSelectionsMap(defaultSelections);
                  } else {
                    // No defaults – start with empty canvas
                    setSelectionModules([]);
                    setExecutionOrder([]);
                    setModuleOptionsMap({});
                    setModuleSelectionsMap({});
                  }
                }
              }}
              onBack={() => navigateTo('subjects')}
            />
          </PageTransition>
        )}
        {view === 'detail' && (
          <PageTransition key="detail" transitionKey="detail">
            <div className="layout layout-detail-side">
              <section>
                {systemDeps || depsTried ? (
                  <Workflow
                    menu={menu}
                    menuLoading={loadState.menu.loading}
                    menuError={loadState.menu.error}
                    onRetryMenu={load}
                    selection={selectionModules}
                    onChange={handleModuleSelectionChange}
                    onModuleClick={() => { }}
                    moduleStatuses={subjects.find(s => s.id === selectedSubject)?.modules || {}}
                    executionOrder={executionOrder}
                    onReorder={(order) => setExecutionOrder(order.filter(m => selectionRef.current.includes(m)))}
                    systemLocks={systemDeps?.modules || {}}
                    onRun={handleRun}
                    canRun={!!selectedSubject && selectionModules.length > 0 && !isStarting}
                  subjects={subjects}
                  selectedSubjects={selectedSubjectsForBatch}
                  onSubjectToggle={toggleSubjectForBatch}
                  onSelectAllSubjects={selectAllSubjectsForBatch}
                  onClearAllSubjects={clearAllSubjectsForBatch}
                  moduleOptions={moduleOptionsMap}
                  moduleSelections={moduleSelectionsMap}
                  getModuleSummary={(m) => {
                    const opts = moduleOptionsMap[m];
                    const sel = moduleSelectionsMap[m] || { inputs: {} };
                    const summary: { label: string, value: string, name: string }[] = [];
                    if (!opts) return summary;

                    if (opts.choices && opts.choices.length > 0) {
                      if (opts.multiSelect) {
                        const selected = (sel.choices || []).map((c: string) => {
                          const choice = opts.choices.find((opt: any) => opt.value === c);
                          return choice ? translateOption(choice.label) : c;
                        });
                        summary.push({ label: 'Mode', value: selected.length > 0 ? selected.join(', ') : 'None', name: '__choice__' });
                      } else {
                        const choice = opts.choices.find((opt: any) => opt.value === sel.choice);
                        summary.push({ label: 'Algorithm', value: choice ? translateOption(choice.label) : 'None', name: '__choice__' });
                      }
                    }

                    if (opts.inputs) {
                      nonDefaultParams(paramInputsFor(m, opts.inputs), sel.params || {}, sel.choice).forEach((inp) => {
                        summary.push({ label: inp.labelKey ? t(inp.labelKey, { defaultValue: inp.label || inp.name }) : (inp.label || inp.name), value: formatParamValue(inp, effectiveValue(inp, sel.params || {}), t as any), name: `param:${inp.name}` });
                      });
                      opts.inputs.filter((inp: any) => !isParamInput(inp)).forEach((inp: any) => {
                        if (inp.visibleWhen && inp.visibleWhen.field === 'choice' && sel.choice !== inp.visibleWhen.equals) return;
                        const val = sel.inputs[inp.name];
                        let displayValue = 'Not set';

                        if (val !== undefined && val !== null && val !== '') {
                          if (Array.isArray(val) && val.length > 0) {
                            if (inp.type === 'choices') {
                              const mapped = val.map((v: string) => {
                                const c = inp.choices?.find((opt: any) => opt.value === v);
                                return c ? translateOption(c.label) : v;
                              });
                              displayValue = mapped.length > 2 ? `${mapped.length} selected` : mapped.join(', ');
                            } else {
                              displayValue = `${val.length} items`;
                            }
                          } else if (typeof val === 'boolean') {
                            displayValue = val ? 'Yes' : 'No';
                          } else {
                            displayValue = String(val);
                          }
                        }
                        summary.push({ label: inp.label || inp.name, value: displayValue, name: inp.name });
                      });
                    }
                    return summary;
                  }}
                  renderModuleOptions={(m, fieldName) => {
                    const opts = moduleOptionsMap[m];
                    const sel = moduleSelectionsMap[m] || { inputs: {} };
                    if (!opts || !opts.hasOptions) return null;

                    return (
                      <div className="options-panel">
                        {opts.choices && (!fieldName || fieldName === '__choice__') && (
                          <div className="choice-row-compact">
                            {opts.choices.map((c: any) => {
                              const isMultiSelect = opts.multiSelect;
                              let active: boolean;

                              if (isMultiSelect) {
                                active = (sel.choices || []).includes(c.value);
                              } else {
                                active = sel.choice === c.value;
                              }
                              // Option-level locks
                              let lockedReason: string | null = null;
                              const ol = systemDeps?.modules?.[m]?.optionLocks as Record<string, string | null> | undefined;
                              if (ol && c.value in ol && ol[c.value]) {
                                lockedReason = ol[c.value] as string;
                              }
                              if (m === 'segmentBrainStructures') {
                                if (!lockedReason && c.value === 'anagrammarian') {
                                  const needs = ['preprocessing'];
                                  const missingDeps = needs.filter(dep => {
                                    const depStatus = subjects.find(s => s.id === selectedSubject)?.modules?.[dep];
                                    return !(depStatus && depStatus.status === 'completed') && !selectionModules.includes(dep);
                                  });
                                  const sysLock = systemDeps?.modules?.preprocessing;
                                  if ((sysLock && sysLock.locked) || missingDeps.length > 0) {
                                    lockedReason = (sysLock && sysLock.locked && sysLock.reason) ? sysLock.reason : `Requires ${missingDeps.join(', ')}`;
                                  }
                                } else if (!lockedReason && c.value === 'freesurfer') {
                                  const needs = ['segmentBrainStructures'];
                                  const missingDeps = needs.filter(dep => {
                                    const depStatus = subjects.find(s => s.id === selectedSubject)?.modules?.[dep];
                                    return !(depStatus && depStatus.status === 'completed') && !selectionModules.includes(dep);
                                  });
                                  const sysLockMod = systemDeps?.modules?.segmentBrainStructures;
                                  if ((sysLockMod && sysLockMod.locked) || missingDeps.length > 0) {
                                    lockedReason = (sysLockMod && sysLockMod.locked && sysLockMod.reason) ? sysLockMod.reason : `Requires ${missingDeps.join(', ')}`;
                                  }
                                }
                              }

                              return (
                                <label
                                  key={c.value}
                                  className={(active ? 'opt-card active compact' : 'opt-card compact') + (lockedReason ? ' disabled' : '')}
                                  style={{ cursor: lockedReason ? 'not-allowed' : 'pointer', opacity: lockedReason ? 0.6 : 1 }}
                                  onClick={() => {
                                    if (lockedReason) return;
                                    isMultiSelect ? toggleModuleChoice(m, c.value) : updateModuleChoice(m, c.value);
                                  }}
                                  title={lockedReason || undefined}
                                >
                                  <input
                                    type={isMultiSelect ? "checkbox" : "radio"}
                                    name={isMultiSelect ? undefined : `modChoice-${m}`}
                                    value={c.value}
                                    checked={active}
                                    onChange={() => { if (lockedReason) return; isMultiSelect ? toggleModuleChoice(m, c.value) : updateModuleChoice(m, c.value); }}
                                  />
                                  <div className="opt-card-body">
                                    <span className="opt-title">{translateOption(c.label)}</span>
                                    {lockedReason && <span className="opt-meta" style={{ color: 'var(--danger)' }}><Icon icon="solar:lock-bold-duotone" width={12} style={{ verticalAlign: 'middle', marginRight: '0.2rem' }} />{lockedReason}</span>}
                                  </div>
                                </label>
                              );
                            })}
                          </div>
                        )}
                        {m === 'registration' && selectedSubject && (fieldName === 'files' || (!fieldName && !opts.choices)) && (
                          <div style={{ marginTop: '.5rem' }}>
                            <RegistrationSelector
                              subject={selectedSubject}
                              value={sel.inputs.files || []}
                              onChange={(paths) => updateModuleInput(m, 'files', paths)}
                            />
                          </div>
                        )}
                        {opts.inputs && (!fieldName || fieldName === '__params__') && opts.inputs.some(isParamInput) && (
                          <ModuleParams
                            module={m}
                            inputs={paramInputsFor(m, opts.inputs)}
                            values={sel.params || {}}
                            choice={sel.choice}
                            onChange={(name: string, value: unknown) => {
                              const spec = paramInputsFor(m, opts.inputs).find(i => i.name === name);
                              updateModuleParams(m, cur => {
                                const next = { ...cur, [name]: value };
                                if (spec && !isModified(spec, next)) delete next[name];
                                return next;
                              });
                            }}
                            onReset={(name: string) => updateModuleParams(m, cur => { const next = { ...cur }; delete next[name]; return next; })}
                            onResetAll={() => updateModuleParams(m, () => ({}))}
                          />
                        )}
                        {opts.inputs && opts.inputs.filter((inp: any) => !isParamInput(inp)).map((inp: any) => {
                          if (fieldName && inp.name !== fieldName) return null;
                          if (inp.visibleWhen) {
                            if (inp.visibleWhen.field === 'choice' && sel.choice !== inp.visibleWhen.equals) return null;
                          }
                          if (inp.type === 'choices') {
                            const currentVal = sel.inputs[inp.name] ?? inp.default ?? [];
                            const toggleInputChoice = (mod: string, inputName: string, value: string) => {
                              const arr = Array.isArray(sel.inputs[inputName]) ? sel.inputs[inputName] : [];
                              const updated = arr.includes(value) ? arr.filter((v: string) => v !== value) : [...arr, value];
                              updateModuleInput(mod, inputName, updated);
                            };
                            return (
                              <div key={inp.name} style={{ marginTop: '1rem' }}>
                                {inp.label && <div className='select-label' style={{ marginBottom: '.5rem' }}>{inp.label}</div>}
                                <div className='choice-row-compact'>
                                  {inp.choices && inp.choices.map((c: any) => {
                                    const active = (currentVal || []).includes(c.value);
                                    return (
                                      <label key={c.value} className={active ? 'opt-card active compact' : 'opt-card compact'} onClick={e => { e.preventDefault(); toggleInputChoice(m, inp.name, c.value); }}>
                                        <input type="checkbox" value={c.value} checked={active} onChange={e => { e.stopPropagation(); toggleInputChoice(m, inp.name, c.value); }} />
                                        <div className="opt-card-body">
                                          <span className="opt-title">{translateOption(c.label)}</span>
                                        </div>
                                      </label>
                                    );
                                  })}
                                </div>
                              </div>
                            );
                          }
                          if (inp.type === 'boolean') return (
                            <label key={inp.name} className='checkbox-row'>
                              <input type="checkbox" checked={!!sel.inputs[inp.name]} onChange={e => updateModuleInput(m, inp.name, e.target.checked)} /> {inp.label}
                            </label>
                          );
                          if (inp.type === 'select' || inp.type === 'files') {
                            const multi = !!inp.multiple || inp.type === 'files';
                            const currentVal = sel.inputs[inp.name] ?? (multi ? [] : '');

                            // For 'files' type, we skip the generic select box if it's handled by RegistrationSelector
                            // Currently registration is the only module using 'files' type and it has its own handler
                            if (inp.type === 'files' && m === 'registration') return null;
                            
                            if (multi && inp.options) {
                              return (
                                <MultiSelect
                                  key={inp.name}
                                  label={inp.label}
                                  options={inp.options}
                                  value={Array.isArray(currentVal) ? currentVal : []}
                                  onChange={(next) => updateModuleInput(m, inp.name, next)}
                                  emptyText={t('common.searchPlaceholder', { defaultValue: 'No results' })}
                                  selectedText={t('options.selected', { count: Array.isArray(currentVal) ? currentVal.length : 0 })}
                                />
                              );
                            }

                            return (
                              <div key={inp.name} className='select-wrapper'>
                                <label className='select-label'>{inp.label}</label>
                                <select
                                  multiple={multi}
                                  value={currentVal}
                                  onChange={e => {
                                    if (multi) {
                                      const vals = Array.from(e.target.selectedOptions).map(o => o.value);
                                      updateModuleInput(m, inp.name, vals);
                                    } else {
                                      updateModuleInput(m, inp.name, e.target.value);
                                    }
                                  }}
                                  className="form-input" style={{ height: multi ? '8rem' : 'auto' }}
                                >
                                  {!multi && <option value="">{t('options.selectOption')}</option>}
                                  {inp.options && inp.options.map((o: any) => (
                                    <option key={o.value} value={o.value}>{o.label}</option>
                                  ))}
                                </select>
                                {multi && <div className='multi-selected-count'>{t('options.selected', { count: (currentVal || []).length })}</div>}
                              </div>
                            );
                          }
                          if (inp.type === 'range') {
                            const min = inp.min ?? 0;
                            const max = inp.max ?? 1;
                            const step = inp.step ?? 0.1;
                            const val = sel.inputs[inp.name] ?? inp.default ?? min;
                            return (
                              <div key={inp.name} className='range-wrapper'>
                                <label className='range-label'>
                                  {inp.label}: <span>{val}</span>
                                </label>
                                <input type="range" min={min} max={max} step={step} value={val} onChange={e => updateModuleInput(m, inp.name, e.target.value === '' ? '' : (step % 1 ? parseFloat(e.target.value) : parseInt(e.target.value)))} />
                              </div>
                            );
                          }
                          if (inp.type === 'number') {
                            return (
                              <div key={inp.name} className='number-wrapper'>
                                <label className='select-label'>{inp.label}</label>
                                <input type="number" className="form-input" value={sel.inputs[inp.name] ?? ''} onChange={e => updateModuleInput(m, inp.name, e.target.value === '' ? '' : Number(e.target.value))} />
                              </div>
                            );
                          }
                          return (
                            <div key={inp.name} className='text-wrapper'>
                              <label className='select-label'>{inp.label}</label>
                              <input className="form-input" value={sel.inputs[inp.name] || ''} onChange={e => updateModuleInput(m, inp.name, e.target.value)} />
                            </div>
                          );
                        })}
                      </div>
                    );
                  }}
                />
              ) : (
                <LoadingState message={t('common.loadingSystemChecks')} />
              )}
            </section>
          </div>
          </PageTransition>
        )}
        </AnimatePresence>

        <AnimatePresence>
          {showSettingsModal && (
            <Suspense fallback={<LoadingState message={t('common.loadingSettings')} />}>
              <SettingsModal
                isOpen={showSettingsModal}
                onClose={() => setShowSettingsModal(false)}
                onRunSetupWizard={() => { setShowSettingsModal(false); setWizardOpen(true); }}
              />
            </Suspense>
          )}
        </AnimatePresence>
        <CommandPalette
          open={showCommandPalette}
          subjects={subjects}
          selectedSubject={selectedSubject}
          onClose={() => setShowCommandPalette(false)}
          onNavigate={navigateTo}
          onOpenSettings={() => setShowSettingsModal(true)}
        />

      </main>
    </div>
    </>
  );
};

// Main App component with context providers
const App: React.FC = () => {
  return (
    <NotificationProvider>
      <RunProvider>
        <SettingsProvider>
          <AppWithFloatingStatus />
        </SettingsProvider>
      </RunProvider>
    </NotificationProvider>
  );
};

// App with floating status that can access run context
const AppWithFloatingStatus: React.FC = () => {
  return (
    <>
      <AppContent />
      <FloatingRunStatus />
    </>
  );
};

export default App;
