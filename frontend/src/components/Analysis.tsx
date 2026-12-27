import React from 'react';
import { motion, AnimatePresence } from 'motion/react';
import { useTranslation } from '../locales/useTranslation';
import { springPresets, fadeInUp } from '../config/motion-variants';
import { CrossSubjectTractometry } from './CrossSubjectTractometry';
import { CrossSubjectConnectivity } from './CrossSubjectConnectivity';
import { EmptyState, PageHeader, Panel } from './ui';
import type { Subject } from '../types';
import './Analysis.css';

type AnalysisTab = 'tractometry' | 'connectivity';

interface AnalysisProps {
  subjects: Subject[];
}

const Analysis: React.FC<AnalysisProps> = ({ subjects }) => {
  const { t } = useTranslation();
  const [tab, setTab] = React.useState<AnalysisTab>('tractometry');

  const titleByTab: Record<AnalysisTab, string> = {
    tractometry: t('dashboard.crossSubjectTractometry'),
    connectivity: t('dashboard.crossSubjectConnectivity'),
  };
  const subtitleByTab: Record<AnalysisTab, string> = {
    tractometry: t('dashboard.loadAllTractsSameName'),
    connectivity: t('dashboard.aggregateMatricesGraphMetrics'),
  };

  return (
    <div className="lat-analysis">
      <motion.div
        initial={{ opacity: 0, y: -8 }}
        animate={{ opacity: 1, y: 0 }}
        transition={springPresets.gentle}
      >
        <PageHeader
          title={titleByTab[tab]}
          subtitle={subtitleByTab[tab]}
        />
      </motion.div>

      {/* Tabs */}
      <div className="lat-tabs" role="tablist">
        {(['tractometry', 'connectivity'] as AnalysisTab[]).map(id => (
          <button
            key={id}
            role="tab"
            aria-selected={tab === id}
            className={`lat-tab ${tab === id ? 'is-active' : ''}`}
            onClick={() => setTab(id)}
          >
            {id === 'tractometry'
              ? t('analysis.tabTractometry')
              : t('analysis.tabConnectivity')}
            {tab === id && (
              <motion.span
                layoutId="lat-tab-underline"
                className="lat-tab__underline"
                transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
              />
            )}
          </button>
        ))}
      </div>

      {/* Tab content */}
      <AnimatePresence mode="wait">
        {subjects.length === 0 ? (
          <EmptyState
            icon="solar:users-group-rounded-bold-duotone"
            title={t('dashboard.noSubjectsFound')}
            description={t('subjects.noSubjectsDetected')}
          />
        ) : tab === 'tractometry' ? (
          <motion.div
            key="tractometry"
            variants={fadeInUp}
            initial="initial"
            animate="animate"
            exit={{ opacity: 0, y: -4 }}
            transition={{ ...springPresets.gentle, delay: 0.04 }}
          >
            <Panel className="lat-analysis__panel">
              <CrossSubjectTractometry subjects={subjects} />
            </Panel>
          </motion.div>
        ) : (
          <motion.div
            key="connectivity"
            variants={fadeInUp}
            initial="initial"
            animate="animate"
            exit={{ opacity: 0, y: -4 }}
            transition={{ ...springPresets.gentle, delay: 0.04 }}
          >
            <Panel className="lat-analysis__panel">
              <CrossSubjectConnectivity subjects={subjects} />
            </Panel>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
};

export default Analysis;
