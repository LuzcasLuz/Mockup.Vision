import React, { useEffect, useLayoutEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { animate, AnimatePresence, motion, useMotionValue, usePresence, useReducedMotion, useTransform } from 'motion/react';
import { designTokens } from '../../design/tokens';
import { useTrayLayout } from '../../hooks/useIsMobile';
import { useNotificationStore } from '../../store/useNotificationStore';
import { DRAWER_CURVE, SNAP_LAYOUT } from '../motionConfig';
import { SurfacePanel } from './Controls';

type PanelProps = React.ComponentProps<typeof SurfacePanel>;
interface Props extends Pick<PanelProps, 'palette' | 'tone'> {
  open: boolean;
  onDismiss: () => void;
  busy?: boolean;
  label: string;
  alert?: boolean;
  trayTitle?: string;
  trayClassName?: string;
  /** Controls over the preview must remain inside the mobile dialog's focus boundary. */
  trayOverlay?: React.ReactNode;
  desktop: Pick<PanelProps, 'className' | 'style' | 'presentation' | 'compact' | 'transparent' | 'role'> & {
    portal?: boolean;
    backdrop?: string;
  };
  children: React.ReactNode;
}

/** Preserve desktop anchors. Phone panels share one modal interaction and focus boundary. */
export function ResponsivePanel(props: Props) {
  const mobile = useTrayLayout();
  const { open, onDismiss, busy, label, alert, desktop, palette, tone, children } = props;
  const { portal, backdrop, ...panel } = desktop;

  useEffect(() => {
    if (mobile || !open || busy) return;
    const escape = (e: KeyboardEvent) => { if (e.key === 'Escape') onDismiss(); };
    window.addEventListener('keydown', escape);
    return () => window.removeEventListener('keydown', escape);
  }, [mobile, open, busy, onDismiss]);

  if (mobile) {
    return createPortal(
      <AnimatePresence>{open && <MobileTray {...props} />}</AnimatePresence>,
      document.body,
    );
  }

  const node = <AnimatePresence>{open && <>
    {backdrop && <div className={backdrop} onPointerDown={(e) => {
      e.stopPropagation();
      if (!busy) onDismiss();
    }} />}
    <SurfacePanel role={alert ? 'alertdialog' : 'dialog'} aria-label={label} aria-modal={backdrop ? true : undefined}
      palette={palette} tone={tone} onPointerDown={(e) => e.stopPropagation()} {...panel}>
      {children}
    </SurfacePanel>
  </>}</AnimatePresence>;
  return portal ? createPortal(node, document.body) : node;
}

interface Drag {
  id: number;
  start: number;
  last: number;
  time: number;
  velocity: number;
  height: number;
}

/** Native modal owns focus, inert background, focus restoration and platform cancel.
 * Only the panel moves. The scrim follows the same progress, including during a drag. */
function MobileTray({ onDismiss, busy, label, alert, palette, tone, trayTitle, trayClassName, trayOverlay, children }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const drag = useRef<Drag | null>(null);
  const moved = useRef(false);
  const [present, remove] = usePresence();
  const reduced = useReducedMotion();
  const progress = useMotionValue(reduced ? 0 : 1);
  const transform = useTransform(progress, n => `translate3d(0,${n * 100}%,0)`);
  const opacity = useTransform(progress, [0, 1], [1, 0]);

  useLayoutEffect(() => {
    const root = dialog.current!;
    const body = scroll.current!;
    root.showModal();
    // Keep announcements and their dismissal controls inside the browser's top layer.
    useNotificationStore.setState({ host: root });
    const viewport = window.visualViewport;
    const fit = () => {
      // Safari can pan the visual viewport without resizing the layout viewport.
      if (!viewport || viewport.scale !== 1) return;
      root.style.height = `${viewport.height}px`;
      root.style.top = `${viewport.offsetTop}px`;
      const input = document.activeElement;
      if (input instanceof HTMLInputElement && body.contains(input)) {
        const field = input.getBoundingClientRect();
        const bounds = body.getBoundingClientRect();
        if (field.bottom > bounds.bottom) body.scrollTop += field.bottom - bounds.bottom;
        else if (field.top < bounds.top) body.scrollTop -= bounds.top - field.top;
      }
    };
    fit();
    viewport?.addEventListener('resize', fit);
    viewport?.addEventListener('scroll', fit);
    // Measure unconstrained content, so format changes resize an open tray smoothly.
    const content = body.firstElementChild!;
    const observer = new ResizeObserver(() => {
      body.style.height = `${content.getBoundingClientRect().height}px`;
    });
    observer.observe(content);
    const focusTarget = root.querySelector<HTMLElement>('[data-tray-focus]') ?? root;
    focusTarget.focus({ preventScroll: true });

    return () => {
      observer.disconnect();
      viewport?.removeEventListener('resize', fit);
      viewport?.removeEventListener('scroll', fit);
      root.close();
      if (useNotificationStore.getState().host === root) useNotificationStore.setState({ host: null });
    };
  }, []);

  useLayoutEffect(() => {
    const animation = animate(progress, present ? 0 : 1, {
      ...DRAWER_CURVE,
      duration: reduced ? 0 : present ? designTokens.motion.drawer : designTokens.motion.enter,
      onComplete: () => { if (!present) remove?.(); },
    });
    return () => animation.stop();
  }, [present, reduced, progress, remove]);

  const dismiss = () => { if (present && !busy) onDismiss(); };
  const start = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!e.isPrimary || e.button !== 0) return;
    moved.current = false;
    const target = e.target as Element;
    if (busy || !present || target.closest('input, textarea, a, [role="slider"], [aria-orientation="horizontal"], [data-scrolled]')) return;
    drag.current = { id: e.pointerId, start: e.clientY, last: e.clientY, time: e.timeStamp,
      velocity: 0, height: e.currentTarget.offsetHeight };
  };
  const move = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d || e.pointerId !== d.id || !present || busy) return;
    const dy = e.clientY - d.start;
    if (!moved.current) {
      if (Math.abs(dy) < 5) return;
      moved.current = true;
      e.currentTarget.setPointerCapture(e.pointerId);
      progress.stop();
    }
    const dt = e.timeStamp - d.time;
    if (dt > 0) d.velocity = (e.clientY - d.last) / dt;
    d.time = e.timeStamp;
    d.last = e.clientY;
    progress.set(Math.min(1, Math.max(0, dy / d.height)));
  };
  const end = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d || e.pointerId !== d.id) return;
    drag.current = null;
    if (!moved.current || !present) return;
    const distance = e.clientY - d.start;
    const speed = e.timeStamp - d.time < 90 ? d.velocity : 0;
    // A deliberate flick (px/ms) can dismiss earlier than a slow pull.
    const flick = distance > 16 && speed > 0.65;
    if (e.type === 'pointerup' && !busy && (flick || (distance > d.height / 3 && speed > -0.65))) {
      dismiss();
    } else {
      animate(progress, 0, reduced ? { duration: 0 } : SNAP_LAYOUT);
    }
  };

  return (
    <dialog ref={dialog} className="tray-root" aria-label={label} role={alert ? 'alertdialog' : 'dialog'}
      aria-modal="true" aria-busy={busy}
      onCancel={(e) => { e.preventDefault(); dismiss(); }}
      onKeyDown={(e) => {
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') e.preventDefault();
        e.stopPropagation();
      }}
      onPointerDown={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}>
      <motion.div className="tray-scrim" aria-hidden="true" style={{ opacity }} onClick={dismiss} />
      {present && trayOverlay}
      <SurfacePanel presentation="tray" palette={palette} tone={tone} className="mobile-tray"
        style={{ transform }} inert={!present}
        onPointerDown={start} onPointerMove={move} onPointerUp={end} onPointerCancel={end}
        onLostPointerCapture={(e) => { if (e.target === e.currentTarget) end(e); }}
        onClickCapture={(e) => {
          if (moved.current && e.detail > 0) { e.stopPropagation(); e.preventDefault(); }
        }}>
        <button type="button" className="tray-grip" aria-label="Close"
          disabled={busy} onClick={dismiss}><span /></button>
        <div ref={scroll} className="tray-scroll"
          onScroll={(e) => e.currentTarget.toggleAttribute('data-scrolled', e.currentTarget.scrollTop > 0)}>
          <div className={`tray-content ${trayClassName ?? ''}`}>
            {trayTitle && <h2 className="tray-title font-display ui-type-choice">{trayTitle}</h2>}
            {children}
          </div>
        </div>
      </SurfacePanel>
    </dialog>
  );
}
