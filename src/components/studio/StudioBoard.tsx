import React, { useState } from 'react';
import { useAppStore } from '../../store/useAppStore';
import { useTrayLayout } from '../../hooks/useIsMobile';
import { buildSceneMiniPalette } from '../../engine/paletteUtils';
import { ResponsivePanel } from '../ui/ResponsivePanel';
import { PillButton } from '../ui/Controls';
import { UnsavedExitModal } from '../modals/UnsavedExitModal';
import { RightMockupViewport } from './RightMockupViewport';

interface Props {
  mediaByElementId: Map<string, TexImageSource>;
  staticBitmapsByElementId: Map<string, ImageBitmap>;
  mediaVersion: number;
  mediaReady: boolean;
  onAddFile: (id: number, file: File) => void;
}

export function StudioBoard(props: Props) {
  const trayLayout = useTrayLayout();
  const { scene, scenes, deleteScene } = useAppStore();
  const [context, setContext] = useState<{ id: string; x: number; y: number } | null>(null);
  const mini = scene ? buildSceneMiniPalette(scene.palette) : null;

  if (!scene || !mini) return null;
  const openContext = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (scenes.length < 2) return;
    const id = (e.target as Element).closest<HTMLElement>('[data-gallery-id]')?.dataset.galleryId ?? scene.id;
    setContext({ id, x: Math.min(e.clientX, window.innerWidth - 200), y: Math.min(e.clientY, window.innerHeight - 76) });
  };

  return <div className="studio-board absolute inset-0 overflow-hidden"
    data-carousel={scenes.length > 1 || undefined} data-cropping={scene.crop.active || undefined}
    style={{ backgroundColor: mini.rightBg }} onContextMenu={openContext}>
    <RightMockupViewport {...props} />
    <UnsavedExitModal mediaByElementId={props.mediaByElementId}
      staticBitmapsByElementId={props.staticBitmapsByElementId} />
    <ResponsivePanel open={!!context} onDismiss={() => setContext(null)} palette={mini} label="Image actions" trayClassName="grid gap-[var(--ui-space-2)]"
      trayTitle={scenes.find((image) => image.id === context?.id)?.name}
      desktop={{ compact: true, role: 'menu', backdrop: 'fixed inset-0 z-[99]',
        style: { left: context?.x, top: context?.y }, className: 'fixed z-[100] rounded-[24px] p-[var(--ui-space-2)] font-ui w-44 grid gap-[var(--ui-space-2)]' }}>
      <PillButton role={trayLayout ? undefined : 'menuitem'}
        onClick={() => { if (context) deleteScene(context.id); setContext(null); }}
        disabled={scenes.length < 2} className="w-full">
        Delete image
      </PillButton>
    </ResponsivePanel>
  </div>;
}
