import type { Transition, Variants } from 'motion/react';

export const easing = {
  outExpo: [0.16, 1, 0.3, 1] as [number, number, number, number],
  outQuart: [0.25, 1, 0.5, 1] as [number, number, number, number],
};

export const springPresets = {
  // Names kept for callers; DESIGN.md forbids springs, so these are eased tweens.
  snappy: { type: 'tween' as const, duration: 0.18, ease: easing.outExpo },
  gentle: { type: 'tween' as const, duration: 0.28, ease: easing.outExpo },
} satisfies Record<string, Transition>;

// Page transition: 200ms enter with expo deceleration, 120ms exit
export const fadeInUp: Variants = {
  initial: { opacity: 0, y: 6 },
  animate: {
    opacity: 1,
    y: 0,
    transition: { duration: 0.2, ease: easing.outExpo },
  },
  exit: {
    opacity: 0,
    y: -4,
    transition: { duration: 0.12, ease: easing.outQuart },
  },
};

// Full-screen pages: crossfade only, no Y shift
export const pageFade: Variants = {
  initial: { opacity: 0 },
  animate: {
    opacity: 1,
    transition: { duration: 0.2, ease: easing.outExpo },
  },
  exit: {
    opacity: 0,
    transition: { duration: 0.12, ease: easing.outQuart },
  },
};

export const listItem: Variants = {
  initial: { opacity: 0, y: 6 },
  animate: { opacity: 1, y: 0 },
  exit: { opacity: 0, y: -4, transition: { duration: 0.15 } },
};

export const modalOverlay: Variants = {
  initial: { opacity: 0 },
  animate: { opacity: 1 },
  exit: { opacity: 0 },
};

export const modalContent: Variants = {
  initial: { opacity: 0, scale: 0.95, y: 20 },
  animate: { opacity: 1, scale: 1, y: 0 },
  exit: { opacity: 0, scale: 0.95, y: 20 },
};
