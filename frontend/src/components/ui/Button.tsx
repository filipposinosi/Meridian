import React from 'react';
import { motion } from 'motion/react';
import { Icon } from '@iconify/react/offline';
import { springPresets } from '../../config/motion-variants';
import './Button.css';

interface ButtonProps extends Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'ref' | 'onDrag' | 'onDragStart' | 'onDragEnd' | 'onAnimationStart'> {
  variant?: 'primary' | 'secondary' | 'ghost' | 'danger' | 'icon';
  size?: 'sm' | 'md' | 'lg';
  loading?: boolean;
  children: React.ReactNode;
}

export const Button: React.FC<ButtonProps> = ({
  variant = 'primary',
  size = 'md',
  loading = false,
  className = '',
  disabled,
  children,
  ...props
}) => {
  const classes = `btn btn--${variant} btn--${size} ${className}`.trim();

  return (
    <motion.button
      className={classes}
      disabled={disabled || loading}
      whileTap={{ scale: 0.97 }}
      transition={springPresets.snappy}
      {...props}
    >
      {loading ? (
        <>
          <Icon icon="solar:loader-bold-duotone" className="btn__spinner" width={size === 'sm' ? 14 : size === 'lg' ? 20 : 16} />
          {children}
        </>
      ) : (
        children
      )}
    </motion.button>
  );
};

export default Button;
