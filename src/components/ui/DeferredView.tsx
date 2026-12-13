import { useEffect, useState, type ComponentType, type ReactNode } from 'react';
import { designTokens } from '../../design/tokens';
import { Icon } from '../Icons';
import { PillButton } from './Controls';

/** Fast local loads should never flash a spinner for a frame. */
export function LoadingView({ label, children }: { label: string; children?: ReactNode }) {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setVisible(true), designTokens.motion.enter * 1000);
    return () => window.clearTimeout(timer);
  }, []);
  if (!visible && children) return children;
  return <span role="status" aria-label={label} className="absolute inset-0 grid place-items-center pointer-events-none">
    {visible && <Icon name="loading" />}
  </span>;
}

/** A warmed view mounts synchronously, including on its first visit. */
export function deferredView<P extends object>(load: () => Promise<ComponentType<P>>, label: string) {
  let cached: ComponentType<P> | undefined;
  let pending: Promise<void> | undefined;
  function preload() {
    return pending ??= load().then(view => { cached = view; }).catch(() => { pending = undefined; });
  }

  function View(props: P) {
    const [Component, setComponent] = useState(() => cached);
    const [failed, setFailed] = useState(false);
    useEffect(() => {
      if (Component || failed) return;
      let active = true;
      void preload().then(() => {
        if (!active) return;
        if (cached) setComponent(() => cached);
        else setFailed(true);
      });
      return () => { active = false; };
    }, [Component, failed]);
    if (Component) return <Component {...props} />;
    if (failed) return <div className="absolute inset-0 grid place-items-center">
      <PillButton onClick={() => setFailed(false)}>Retry</PillButton>
    </div>;
    return <LoadingView label={label} />;
  }
  return Object.assign(View, { preload });
}
