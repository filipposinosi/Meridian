import React from 'react';
import { motion } from 'motion/react';
import { springPresets } from '../../config/motion-variants';
import './Card.css';

type Tone = 'tonal-lavender' | 'tonal-blue' | 'tonal-mint' | 'tonal-peach' | 'tonal-cream';

interface CardProps {
  children: React.ReactNode;
  variant?: 'elevated' | 'outlined' | 'filled' | 'tonal';
  tone?: Tone;
  padding?: 'none' | 'sm' | 'md' | 'lg';
  active?: boolean;
  className?: string;
  onClick?: () => void;
}

export const Card: React.FC<CardProps> = ({
  children,
  variant = 'elevated',
  tone,
  padding = 'md',
  active = false,
  className = '',
  onClick,
}) => {
  const classes = [
    'card',
    `card--${variant === 'tonal' ? 'elevated' : variant}`,
    tone && `card--${tone}`,
    padding !== 'none' && `card--pad-${padding}`,
    onClick && 'card--clickable',
    active && 'card--active',
    className,
  ].filter(Boolean).join(' ');

  if (onClick) {
    return (
      <motion.div
        className={classes}
        onClick={onClick}
        whileHover={{ y: -2 }}
        whileTap={{ scale: 0.99 }}
        transition={springPresets.snappy}
      >
        {children}
      </motion.div>
    );
  }

  return <div className={classes}>{children}</div>;
};

export default Card;
