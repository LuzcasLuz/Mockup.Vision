import { designTokens } from '../design/tokens';
import { useEffect, useState } from 'react';

const MOBILE_QUERY = `(max-width: ${designTokens.breakpoint.mobile - 1}px)`;

/**
 * Reactive viewport layout breakpoint hook (synchronized on first paint to prevent CLS).
 * Note: Never used for touch/hover capability sniffing (CSS `@media (hover: hover) and (pointer: fine)` handles that!).
 */
function useMediaQuery(query: string): boolean {
  const [isMobile, setIsMobile] = useState<boolean>(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return false;
    return window.matchMedia(query).matches;
  });

  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const mq = window.matchMedia(query);
    const onChange = (e: MediaQueryListEvent) => setIsMobile(e.matches);
    setIsMobile(mq.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, [query]);

  return isMobile;
}

export function useIsMobile() {
  return useMediaQuery(MOBILE_QUERY);
}

// A phone turned sideways can use the wide studio layout and still needs touch trays.
export function useTrayLayout() {
  return useMediaQuery(`${MOBILE_QUERY}, (pointer: coarse) and (orientation: landscape) and (max-height: 500px)`);
}
