import React, { useState, useRef, useEffect, useCallback, useId } from 'react';
import { createPortal } from 'react-dom';
import { motion, AnimatePresence } from 'motion/react';
interface TooltipProps {
  children: React.ReactNode;
  content: string;
  delay?: number;
  position?: 'top' | 'bottom' | 'left' | 'right';
}

export const Tooltip: React.FC<TooltipProps> = ({
  children,
  content,
  delay = 500,
  position = 'top'
}) => {
  const [isVisible, setIsVisible] = useState(false);
  const [coords, setCoords] = useState({ top: 0, left: 0 });
  const timeoutRef = useRef<ReturnType<typeof setTimeout>>();
  const triggerRef = useRef<HTMLDivElement>(null);

  const getTransform = () => {
    switch (position) {
      case 'top': return 'translate(-50%, -100%)';
      case 'bottom': return 'translate(-50%, 0)';
      case 'left': return 'translate(-100%, -50%)';
      case 'right': return 'translate(0, -50%)';
    }
  };

  const getMotionOffset = () => {
    switch (position) {
      case 'top': return { y: 4 };
      case 'bottom': return { y: -4 };
      case 'left': return { x: 4 };
      case 'right': return { x: -4 };
    }
  };

  const tooltipId = useId();

  const show = (immediate = false) => {
    if (timeoutRef.current) clearTimeout(timeoutRef.current);
    if (triggerRef.current) {
      const rect = triggerRef.current.getBoundingClientRect();
      const pos = { top: 0, left: 0 };
      switch (position) {
        case 'top': pos.top = rect.top - 8; pos.left = rect.left + rect.width / 2; break;
        case 'bottom': pos.top = rect.bottom + 8; pos.left = rect.left + rect.width / 2; break;
        case 'left': pos.top = rect.top + rect.height / 2; pos.left = rect.left - 8; break;
        case 'right': pos.top = rect.top + rect.height / 2; pos.left = rect.right + 8; break;
      }
      setCoords(pos);
    }
    if (immediate) setIsVisible(true);
    else timeoutRef.current = setTimeout(() => setIsVisible(true), delay);
  };

  const hide = useCallback(() => {
    if (timeoutRef.current) clearTimeout(timeoutRef.current);
    setIsVisible(false);
  }, []);

  useEffect(() => {
    if (!isVisible) return;
    const onEscape = (e: KeyboardEvent) => { if (e.key === 'Escape') hide(); };
    document.addEventListener('keydown', onEscape);
    return () => document.removeEventListener('keydown', onEscape);
  }, [isVisible, hide]);

  useEffect(() => () => { if (timeoutRef.current) clearTimeout(timeoutRef.current); }, []);

  const offset = getMotionOffset();

  return (
    <>
      <div
        ref={triggerRef}
        style={{ position: 'relative', display: 'inline-block' }}
        onMouseEnter={() => show()}
        onMouseLeave={hide}
        onFocus={() => show(true)}
        onBlur={hide}
        aria-describedby={isVisible ? tooltipId : undefined}
      >
        {children}
      </div>
      {createPortal(
        <AnimatePresence>
          {isVisible && (
            <motion.div
              id={tooltipId}
              role="tooltip"
              initial={{ opacity: 0, ...offset }}
              animate={{ opacity: 1, x: 0, y: 0 }}
              exit={{ opacity: 0, ...offset }}
              transition={{ duration: 0.15 }}
              style={{
                position: 'fixed',
                top: coords.top,
                left: coords.left,
                transform: getTransform(),
                zIndex: 10000,
                pointerEvents: 'none',
                backgroundColor: 'var(--text-main)',
                color: 'var(--bg-panel)',
                padding: '6px 10px',
                borderRadius: '6px',
                fontSize: '0.75rem',
                maxWidth: '260px',
                overflowWrap: 'anywhere',
              }}
            >
              {content}
            </motion.div>
          )}
        </AnimatePresence>,
        (document.fullscreenElement as HTMLElement | null) ?? document.body
      )}
    </>
  );
};

export default Tooltip;
