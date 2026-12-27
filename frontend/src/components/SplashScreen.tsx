import React, { useEffect, useRef, useState } from 'react';
import { useTranslation } from '../locales/useTranslation';
import { BrainCanvas } from './BrainCanvas';
import './SplashScreen.css';

const SplashScreen: React.FC<{ isVisible: boolean; onDismiss: () => void }> = ({ isVisible, onDismiss }) => {
  const { t: translate } = useTranslation();
  const [isExiting,    setIsExiting]    = useState(false);
  const [shouldRender, setShouldRender] = useState(isVisible);
  // Parents pass an inline callback; keep the exit timer independent of its identity,
  // otherwise every parent re-render restarts the timer and the splash never leaves.
  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;

  useEffect(() => {
    if (isVisible) {
      setShouldRender(true);
      setIsExiting(false);
    } else {
      setIsExiting(true);
    }
  }, [isVisible]);

  useEffect(() => {
    if (!isExiting) return;
    const t = setTimeout(() => {
      setShouldRender(false);
      sessionStorage.setItem('meridian_splash_shown', 'true');
      onDismissRef.current();
    }, 1200);
    return () => clearTimeout(t);
  }, [isExiting]);

  useEffect(() => {
    if (!shouldRender) return;
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const t = setTimeout(() => setIsExiting(true), reduced ? 2200 : 5400);
    return () => clearTimeout(t);
  }, [shouldRender]);

  if (!shouldRender) return null;

  return (
    <div className={`splash-screen${isExiting ? ' exiting' : ''}`}>
      <BrainCanvas className="splash-brain" />
      <div className="splash-content">
        <h1 className="splash-title">Meridian</h1>
        <div className="splash-sub-wrapper">
          <p className="splash-sub">{translate('splash.subtitle')}</p>
          <div className="splash-progress">
            <div className="splash-progress-bar" />
          </div>
        </div>
      </div>
    </div>
  );
};

export default SplashScreen;
