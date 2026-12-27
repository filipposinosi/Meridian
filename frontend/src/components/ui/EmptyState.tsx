import React from 'react';
import { motion } from 'motion/react';
import { Icon } from '@iconify/react/offline';
import { fadeInUp, springPresets } from '../../config/motion-variants';
import './states.css';

interface EmptyStateProps {
  icon?: string;
  title: string;
  description?: string;
  action?: React.ReactNode;
}

export const EmptyState: React.FC<EmptyStateProps> = ({
  icon = 'solar:inbox-bold-duotone',
  title,
  description,
  action,
}) => (
  <motion.div
    className="empty-state"
    variants={fadeInUp}
    initial="initial"
    animate="animate"
    transition={springPresets.gentle}
  >
    <div className="empty-state__icon">
      <Icon icon={icon} width={24} />
    </div>
    <h3 className="empty-state__title">{title}</h3>
    {description && <p className="empty-state__description">{description}</p>}
    {action && <div className="empty-state__action">{action}</div>}
  </motion.div>
);

export default EmptyState;
