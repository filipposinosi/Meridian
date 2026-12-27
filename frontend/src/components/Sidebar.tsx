import React from 'react';
import { motion, AnimatePresence } from 'motion/react';
import { Icon } from '@iconify/react/offline';
import { useTranslation, languages } from '../locales/useTranslation';
import { useSettings } from '../contexts/SettingsContext';
import { StorageUsageButton } from './StorageUsage';
import { useNotifications } from './Notifications';
import type { ViewType } from '../types';
import './Sidebar.css';

interface SidebarProps {
  currentView: string;
  onChangeView: (view: ViewType) => void;
  onOpenSettings: () => void;
  selectedSubject?: string;
}

type NavItem = {
  view: ViewType;
  icon: string;
  labelKey: string;
  defaultLabel?: string;
  matchViews?: string[];
};

const NAV_WORKSPACE: NavItem[] = [
  { view: 'home',        icon: 'solar:home-2-linear',                labelKey: 'sidebar.home' },
  { view: 'subjects',    icon: 'solar:users-group-rounded-linear',   labelKey: 'header.subjects', matchViews: ['subjects', 'recap', 'viz'] },
  { view: 'add-subject', icon: 'solar:add-circle-linear',            labelKey: 'sidebar.addSubject' },
];

const NAV_PIPELINE: NavItem[] = [
  { view: 'detail',         icon: 'solar:graph-new-linear',             labelKey: 'sidebar.workflow', matchViews: ['detail'] },
  { view: 'analysis',       icon: 'solar:chart-2-linear',               labelKey: 'sidebar.analysis', defaultLabel: 'Analysis' },
  { view: 'longitudinal',   icon: 'solar:clock-circle-linear',          labelKey: 'longitudinal.patients', defaultLabel: 'Patients' },
];

const NavLink: React.FC<{
  item: NavItem;
  active: boolean;
  label: string;
  onClick: () => void;
}> = ({ item, active, label, onClick }) => (
  <button
    className={`lat-nav-item ${active ? 'is-active' : ''}`}
    onClick={onClick}
    aria-current={active ? 'page' : undefined}
  >
    <span className="lat-nav-icon"><Icon icon={item.icon} width={16} /></span>
    <span className="lat-nav-label" title={label}>{label}</span>
  </button>
);

const Sidebar: React.FC<SidebarProps> = ({ currentView, onChangeView, onOpenSettings, selectedSubject }) => {
  const { t, changeLanguage, currentLanguage } = useTranslation();
  const { updateSetting } = useSettings();
  const { addNotification } = useNotifications();
  const [langOpen, setLangOpen] = React.useState(false);
  const langRef = React.useRef<HTMLDivElement>(null);

  React.useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (langRef.current && !langRef.current.contains(event.target as Node)) {
        setLangOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  const handleLanguageChange = (lang: string) => {
    changeLanguage(lang).then(() => {
      setLangOpen(false);
      return updateSetting('general', 'language', lang).catch(() => {
        addNotification(t('settings.saveError'), 'error');
      });
    }).catch(() => {
      addNotification(t('common.languageChangeFailed'), 'error');
    });
  };

  const isActive = (item: NavItem) =>
    item.matchViews ? item.matchViews.includes(currentView) : currentView === item.view;

  const current = languages[currentLanguage as keyof typeof languages] || languages.en;

  return (
    <aside className="sidebar lat-sidebar">
      {/* Brand */}
      <div className="lat-brand">
        <div className="lat-brand__mark" aria-hidden="true">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
            <path d="M12 2L2 7L12 12L22 7L12 2Z" fill="currentColor" />
            <path d="M2 17L12 22L22 17" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
            <path d="M2 12L12 17L22 12" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </div>
        <div className="lat-brand__text">
          <div className="lat-brand__name" title="Meridian">Meridian</div>
          <div className="lat-brand__sub lat-eyebrow lat-eyebrow--muted">{t('common.brandTagline')}</div>
        </div>
      </div>

      <hr className="lat-rule lat-rule--soft" />

      {/* Workspace */}
      <nav className="lat-nav-group" aria-label={t('common.navWorkspace')}>
        <div className="lat-nav-group__label lat-eyebrow lat-eyebrow--muted">{t('common.navWorkspace')}</div>
        {NAV_WORKSPACE.map(item => (
          <NavLink
            key={item.view}
            item={item}
            active={isActive(item)}
            label={t(item.labelKey)}
            onClick={() => onChangeView(item.view)}
          />
        ))}
      </nav>

      {/* Pipeline */}
      <nav className="lat-nav-group" aria-label={t('common.navPipeline')}>
        <div className="lat-nav-group__label lat-eyebrow lat-eyebrow--muted">{t('common.navPipeline')}</div>
        {NAV_PIPELINE.map(item => (
          <NavLink
            key={item.view}
            item={item}
            active={isActive(item)}
            label={item.defaultLabel ? t(item.labelKey, { defaultValue: item.defaultLabel }) : t(item.labelKey)}
            onClick={() => onChangeView(item.view)}
          />
        ))}
      </nav>

      <div className="lat-spacer" />

      {/* Footer */}
      <div className="lat-sidebar__footer">
        <hr className="lat-rule lat-rule--soft" />

        <div className="lat-footer-row">
          <div className="lat-lang-wrapper" ref={langRef}>
            <button
              className="lat-icon-btn"
              onClick={() => setLangOpen(o => !o)}
              aria-label={current.name}
              aria-haspopup="menu"
              aria-expanded={langOpen}
              title={current.name}
            >
              <Icon icon="solar:global-linear" width={14} />
              <span className="lat-lang-code">{current.code}</span>
            </button>
            <AnimatePresence>
              {langOpen && (
                <motion.div
                  className="lat-lang-menu"
                  initial={{ opacity: 0, y: 4, scale: 0.97 }}
                  animate={{ opacity: 1, y: 0, scale: 1 }}
                  exit={{ opacity: 0, y: 4, scale: 0.97 }}
                  transition={{ duration: 0.16 }}
                >
                  {Object.entries(languages).map(([code, { name, code: isoCode }]) => (
                    <button
                      key={code}
                      className={`lat-lang-item ${currentLanguage === code ? 'is-active' : ''}`}
                      onClick={() => handleLanguageChange(code)}
                    >
                      <span className="lat-lang-code">{isoCode}</span>
                      <span>{name}</span>
                      {currentLanguage === code && <Icon icon="solar:check-circle-bold" width={14} />}
                    </button>
                  ))}
                </motion.div>
              )}
            </AnimatePresence>
          </div>

          <StorageUsageButton />

          <button
            className="lat-icon-btn"
            onClick={onOpenSettings}
            aria-label={t('common.settings')}
            title={t('common.settings')}
          >
            <Icon icon="solar:settings-linear" width={16} />
          </button>
        </div>
      </div>
    </aside>
  );
};

export default Sidebar;
