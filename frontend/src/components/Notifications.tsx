import React, { useState, useEffect, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { motion, AnimatePresence } from 'motion/react';
import { Icon } from '@iconify/react/offline';
import { useTranslation } from '../locales/useTranslation';
import './Notifications.css';

export interface NotificationProps {
  id: string;
  message: string;
  type: 'success' | 'error' | 'info' | 'warning';
  duration?: number;
}

interface NotificationContextType {
  addNotification: (message: string, type: NotificationProps['type'], duration?: number) => void;
}

export const NotificationContext = React.createContext<NotificationContextType | null>(null);

export const useNotifications = () => {
  const context = React.useContext(NotificationContext);
  if (!context) {
    throw new Error('useNotifications must be used within a NotificationProvider');
  }
  return context;
};

const iconMap = {
  success: 'solar:check-circle-bold-duotone',
  error: 'solar:close-circle-bold-duotone',
  warning: 'solar:danger-triangle-bold-duotone',
  info: 'solar:info-circle-bold-duotone',
} as const;

// forwardRef: AnimatePresence mode="popLayout" measures the leaving toast through its ref.
const NotificationItem = React.forwardRef<HTMLDivElement, {
  notification: NotificationProps;
  onRemove: (id: string) => void;
}>(({ notification, onRemove }, ref) => {
  const { t } = useTranslation();
  useEffect(() => {
    const timer = setTimeout(() => onRemove(notification.id), notification.duration || 5000);
    return () => clearTimeout(timer);
  }, [notification.id, notification.duration, onRemove]);

  return (
    <motion.div
      ref={ref}
      layout
      className={`notification notification-${notification.type}`}
      role={notification.type === 'error' || notification.type === 'warning' ? 'alert' : 'status'}
      initial={{ opacity: 0, y: 20, scale: 0.95 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      exit={{ opacity: 0, y: 20, scale: 0.95 }}
      transition={{ duration: 0.2 }}
    >
      <div className="notification-content">
        <span className="notification-icon">
          <Icon icon={iconMap[notification.type]} width={18} />
        </span>
        <span className="notification-message">{notification.message}</span>
        <button className="notification-close" aria-label={t('common.close')} onClick={() => onRemove(notification.id)}>
          <Icon icon="solar:close-circle-bold" width={16} />
        </button>
      </div>
    </motion.div>
  );
});
NotificationItem.displayName = 'NotificationItem';

export const NotificationProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [notifications, setNotifications] = useState<NotificationProps[]>([]);

  const addNotification = useCallback((message: string, type: NotificationProps['type'], duration = 5000) => {
    const id = `notification-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
    setNotifications(prev => [...prev, { id, message, type, duration }]);
  }, []);

  const removeNotification = useCallback((id: string) => {
    setNotifications(prev => prev.filter(n => n.id !== id));
  }, []);

  return (
    <NotificationContext.Provider value={{ addNotification }}>
      {children}
      {/* Portal to body: #root is a z-index:1 stacking context, so in-tree toasts sit under modals. */}
      {createPortal(
        <div className="notifications-container">
          <AnimatePresence mode="popLayout">
            {notifications.map(notification => (
              <NotificationItem
                key={notification.id}
                notification={notification}
                onRemove={removeNotification}
              />
            ))}
          </AnimatePresence>
        </div>,
        (document.fullscreenElement as HTMLElement | null) ?? document.body,
      )}
    </NotificationContext.Provider>
  );
};
