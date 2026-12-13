import { createPortal } from 'react-dom';
import { AnimatePresence } from 'motion/react';
import { useNotificationStore } from '../store/useNotificationStore';
import { useAppStore } from '../store/useAppStore';
import { buildSceneMiniPalette } from '../engine/paletteUtils';
import { SurfacePanel, IconButton } from './ui/Controls';
import { Icon } from './Icons';

export function Notifications() {
  const { notices, dismiss, host } = useNotificationStore();
  const palette = useAppStore((s) => s.stage === 'studio' ? s.scene?.palette : undefined);
  const mini = palette ? buildSceneMiniPalette(palette) : undefined;
  const content = (
    <div className="mobile-notices fixed top-5 left-1/2 -translate-x-1/2 z-[200] w-[min(420px,calc(100vw-32px))] flex flex-col gap-[var(--ui-space-2)] pointer-events-none font-ui"
      aria-live="polite" aria-atomic="false">
      <AnimatePresence>
        {notices.map((n) => (
          <SurfacePanel key={n.id} palette={mini} notice role={n.tone === 'error' ? 'alert' : 'status'}
            className="pointer-events-auto flex items-start gap-[var(--ui-space-3)]">
            <Icon name={n.tone === 'success' ? 'check' : n.tone} size="trigger" className="mt-[var(--ui-space-1)]" />
            <div className="flex-1 min-w-0 self-center break-words">
              <p className="ui-type-body">{n.title}</p>
              {n.detail && (
                <details className="ui-type-caption opacity-80">
                  <summary className="cursor-pointer">Details</summary>
                  <p className="mt-[var(--ui-space-1)] max-h-32 overflow-auto">{n.detail}</p>
                </details>
              )}
            </div>
            <IconButton size="compact" onClick={() => dismiss(n.id)} aria-label="Dismiss notification" className="ui-dismiss">
              <Icon name="close" size="compact" />
            </IconButton>
          </SurfacePanel>
        ))}
      </AnimatePresence>
    </div>
  );
  return host ? createPortal(content, host) : content;
}
