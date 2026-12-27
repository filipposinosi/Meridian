import React from 'react';
import ReactDOM from 'react-dom';
import { useTranslation } from '../../locales/useTranslation';
import './Popover.css';

interface PopoverProps {
  open: boolean;
  anchorEl: HTMLElement | null;
  onClose: () => void;
  align?: 'left' | 'right';
  /** Which side of the anchor the popover opens on (default: below). */
  placement?: 'bottom' | 'top';
  width?: number;
  className?: string;
  children: React.ReactNode;
}

/**
 * Portal-rendered popover anchored to an element. Renders to document.body so
 * it is never clipped by an `overflow` ancestor, and tracks the anchor on
 * scroll/resize. The standard inline dropdown across the app.
 */
export const Popover: React.FC<PopoverProps> = ({ open, anchorEl, onClose, align = 'left', placement = 'bottom', width, className, children }) => {
  const { t } = useTranslation();
  const [pos, setPos] = React.useState<{ top?: number; bottom?: number; left?: number; right?: number; minWidth: number } | null>(null);
  const [dragPos, setDragPos] = React.useState<{ top: number; left: number } | null>(null);
  const [isDragging, setIsDragging] = React.useState(false);
  const ref = React.useRef<HTMLDivElement | null>(null);
  const dragStartRef = React.useRef<{ x: number; y: number; top: number; left: number } | null>(null);
  const isDraggingRef = React.useRef(false);
  React.useEffect(() => { isDraggingRef.current = isDragging; }, [isDragging]);

  React.useEffect(() => {
    if (!open) {
      setDragPos(null);
      setIsDragging(false);
      dragStartRef.current = null;
    }
  }, [open]);

  React.useLayoutEffect(() => {
    if (!open || !anchorEl) return;
    if (dragPos) return;
    const update = () => {
      const r = anchorEl.getBoundingClientRect();
      const base = { minWidth: r.width };
      const horiz = align === 'right'
        ? { right: Math.max(8, window.innerWidth - r.right) }
        : { left: r.left };
      setPos(placement === 'top'
        ? { ...base, ...horiz, bottom: window.innerHeight - r.top + 6 }
        : { ...base, ...horiz, top: r.bottom + 6 });
    };
    update();
    window.addEventListener('scroll', update, true);
    window.addEventListener('resize', update);
    return () => {
      window.removeEventListener('scroll', update, true);
      window.removeEventListener('resize', update);
    };
  }, [open, anchorEl, align, placement, dragPos]);

  React.useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (isDraggingRef.current) return;
      const t = e.target as Node;
      if (ref.current && !ref.current.contains(t) && anchorEl && !anchorEl.contains(t)) onClose();
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('mousedown', onDoc);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDoc); document.removeEventListener('keydown', onKey); };
  }, [open, anchorEl, onClose]);

  const onDragStart = React.useCallback((e: React.MouseEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const rect = ref.current?.getBoundingClientRect();
    if (!rect) return;
    dragStartRef.current = { x: e.clientX, y: e.clientY, top: rect.top, left: rect.left };
    setIsDragging(true);
  }, []);

  React.useEffect(() => {
    if (!isDragging) return;
    const onMove = (e: MouseEvent) => {
      const start = dragStartRef.current;
      const el = ref.current;
      if (!start || !el) return;
      const dx = e.clientX - start.x;
      const dy = e.clientY - start.y;
      let newTop = start.top + dy;
      let newLeft = start.left + dx;
      const rect = el.getBoundingClientRect();
      const pad = 8;
      const maxLeft = window.innerWidth - rect.width - pad;
      const maxTop = window.innerHeight - rect.height - pad;
      newLeft = Math.max(pad, Math.min(maxLeft, newLeft));
      newTop = Math.max(pad, Math.min(maxTop, newTop));
      setDragPos({ top: newTop, left: newLeft });
    };
    const onUp = () => {
      setIsDragging(false);
      dragStartRef.current = null;
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    document.body.style.userSelect = 'none';
    document.body.style.cursor = 'grabbing';
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      document.body.style.userSelect = '';
      document.body.style.cursor = '';
    };
  }, [isDragging]);

  const onHandleDoubleClick = React.useCallback(() => {
    setDragPos(null);
  }, []);

  if (!open || (!pos && !dragPos)) return null;
  const isFloating = !!dragPos;
  const activeStyle: React.CSSProperties = isFloating
    ? {
        position: 'fixed',
        top: dragPos!.top,
        left: dragPos!.left,
        bottom: 'auto',
        right: 'auto',
        width,
        minWidth: width ? undefined : (pos?.minWidth ?? undefined),
      }
    : {
        position: 'fixed',
        top: pos!.top,
        bottom: pos!.bottom,
        left: pos!.left,
        right: pos!.right,
        width,
        minWidth: width ? undefined : pos!.minWidth,
      };

  return ReactDOM.createPortal(
    <div
      ref={ref}
      className={`lat-popover ${className || ''}${isDragging ? ' is-dragging' : ''}${isFloating ? ' is-floating' : ''}`}
      style={activeStyle}
    >
      <div
        className="popover-drag-handle"
        onMouseDown={onDragStart}
        onDoubleClick={onHandleDoubleClick}
        title={isFloating ? 'Drag to move — double-click to snap back' : 'Drag to move'}
        aria-label={t('subjectRecap.dragPopover')}
        role="button"
        tabIndex={-1}
      >
        <span className="popover-drag-grip" aria-hidden>
          <span />
          <span />
          <span />
        </span>
        <span className="popover-drag-label">{t('subjectRecap.dragHandle')}</span>
      </div>
      {children}
    </div>,
    (document.fullscreenElement as HTMLElement | null) ?? document.body,
  );
};

export default Popover;
