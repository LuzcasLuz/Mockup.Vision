import { designTokens } from '../design/tokens';
import { useReducedMotion, type Transition } from 'motion/react';

/**
 * Emil Kowalski + Swiss-hardware motion language:
 * - Strong custom ease-out (`[0.23, 1, 0.32, 1]`) — NEVER sluggish `ease-in` on UI
 * - Sub-300ms UI budgets with asymmetric timing (exits crisper than enters: 140ms out vs 220ms in)
 * - Interruptible physics springs with restrained damping (zero cartoonish wobble)
 * - Swap content in one frame and carry the motion through the cut using translation only.
 */
export const SNAP_LAYOUT: Transition = {
  type: 'spring',
  ...designTokens.motion.layout,
};

export const SNAP_WORDMARK: Transition = {
  type: 'spring',
  ...designTokens.motion.wordmark,
};

export const SNAP_MAGNET: Transition = {
  type: 'spring',
  ...designTokens.motion.magnet,
};

export const SNAP_TAP: Transition = {
  duration: designTokens.motion.tap,
  ease: [...designTokens.motion.easeOut] as [number, number, number, number],
};

/** Fast, crisp UI exit — strong ease-out (140ms, faster than enter per asymmetric timing rule). */
export const MATCH_CUT_OUT: Transition = {
  duration: designTokens.motion.exit,
  ease: [...designTokens.motion.easeOut] as [number, number, number, number],
};

/** Responsive UI entrance — strong custom ease-out (220ms, sub-300ms budget). */
export const MATCH_CUT_IN: Transition = {
  duration: designTokens.motion.enter,
  ease: [...designTokens.motion.easeOut] as [number, number, number, number],
};

/** iOS/Vaul drawer curve for bottom sheets & slide-up drawers. */
export const DRAWER_CURVE: Transition = {
  duration: designTokens.motion.drawer,
  ease: [...designTokens.motion.drawerEase] as [number, number, number, number],
};

// Keep some velocity at the end of the split so the incoming page continues the move.
export const MATCH_CUT_SPLIT: Transition = {
  duration: designTokens.motion.exit,
  ease: [...designTokens.motion.cutEase],
};

// Keep the travel inside the gutters so the entire label is visible on the first frame.
const MATCH_CUT = {
  reduced: false,
  page: {
    initial: { x: designTokens.space[4] },
    animate: { x: 0, transition: MATCH_CUT_IN },
  },
  label: {
    initial: { y: designTokens.motion.panel.enterOffset },
    animate: { y: 0, transition: MATCH_CUT_IN },
  },
} as const;

// Skip the initial offset too. An instant transition can still paint it for one frame.
const STILL_CUT = { reduced: true, page: { initial: false }, label: { initial: false } } as const;

export function useMatchCut() {
  return useReducedMotion() ? STILL_CUT : MATCH_CUT;
}
