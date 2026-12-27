import React from 'react';
import { motion } from 'motion/react';
import { Icon } from '@iconify/react/offline';
import { fadeInUp, springPresets } from '../../config/motion-variants';
import './states.css';

interface ErrorStateProps {
  title?: string;
  message: string;
  action?: React.ReactNode;
}

export const ErrorState: React.FC<ErrorStateProps> = ({
  title = 'Something went wrong',
  message,
  action,
}) => (
  <motion.div
    className="error-state"
    variants={fadeInUp}
    initial="initial"
    animate="animate"
    transition={springPresets.gentle}
  >
    <div className="error-state__icon">
      <Icon icon="solar:danger-triangle-bold-duotone" width={24} />
    </div>
    <h3 className="error-state__title">{title}</h3>
    <p className="error-state__message">{message}</p>
    {action && <div className="empty-state__action">{action}</div>}
  </motion.div>
);

export default ErrorState;
