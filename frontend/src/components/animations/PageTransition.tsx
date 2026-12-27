import React from 'react';
import { motion } from 'motion/react';
import { fadeInUp, pageFade } from '../../config/motion-variants';

interface PageTransitionProps {
  children: React.ReactNode;
  className?: string;
  transitionKey: string;
  /** 'fade' for full-screen views where Y shift would feel wrong */
  variant?: 'default' | 'fade';
}

export const PageTransition: React.FC<PageTransitionProps> = ({
  children,
  className = '',
  transitionKey,
  variant = 'default',
}) => (
  <motion.div
    key={transitionKey}
    className={className}
    variants={variant === 'fade' ? pageFade : fadeInUp}
    initial="initial"
    animate="animate"
    exit="exit"
  >
    {children}
  </motion.div>
);

export default PageTransition;
