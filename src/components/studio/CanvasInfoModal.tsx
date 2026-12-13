import { useState } from 'react';
import { safeFileName } from '../../engine/fileName';
import { useAppStore } from '../../store/useAppStore';
import { notify } from '../../store/useNotificationStore';
import { buildSceneMiniPalette } from '../../engine/paletteUtils';
import { computeCanvasSpec3x, generateSampleCheckerboardPng } from '../../engine/canvasSpec';
import { exportFlatNet } from '../../engine/flatNet';
import { triggerBrowserDownload } from '../../engine/gpu/exporter';
import { Icon } from '../Icons';
import { ResponsivePanel } from '../ui/ResponsivePanel';
import { IconButton, PillButton, SegmentedControl } from '../ui/Controls';

export function CanvasInfoModal() {
  const { scene, activeSurfaceId, setActiveSurfaceId, infoModalOpen, setInfoModalOpen } = useAppStore();
  const [copied, setCopied] = useState(false);
  const [downloading, setDownloading] = useState(false);
  if (!scene) return null;
  const surface = scene.surfaces.find((item) => item.id === activeSurfaceId) ?? scene.surfaces[0];
  if (!surface) return null;
  const palette = buildSceneMiniPalette(scene.palette);
  const spec = computeCanvasSpec3x(scene, surface);
  const copy = async () => {
    try { await navigator.clipboard.writeText(`${spec.width3x} × ${spec.height3x}`); setCopied(true); window.setTimeout(() => setCopied(false), 1400); }
    catch { notify('Could not copy dimensions.', 'error'); }
  };
  const download = async () => {
    setDownloading(true);
    try {
      const name = safeFileName(scene.name);
      if (scene.surfaces.length > 1) {
        const blob = await exportFlatNet(scene.surfaces.map((item) => ({ ...item, elements: [] })), new Map());
        triggerBrowserDownload(blob, `${name}-flat.png`);
      } else {
        const result = await generateSampleCheckerboardPng(spec);
        triggerBrowserDownload(result.blob, `${name}-${result.filenameSuffix}`);
      }
    } catch (error) { notify(error instanceof Error ? error.message : 'Could not export canvas.', 'error'); }
    finally { setDownloading(false); }
  };
  return (
    <ResponsivePanel open={infoModalOpen} onDismiss={() => setInfoModalOpen(false)}
      label="Canvas Dimensions" trayTitle="Canvas dimensions" palette={palette} tone="light" trayClassName="studio-info"
      desktop={{
        portal: true,
        backdrop: 'fixed inset-0 z-[75]',
        className: 'studio-info fixed left-[var(--ui-space-5)] bottom-[calc(var(--ui-control-trigger)+var(--ui-space-10))] z-[80] w-[min(var(--ui-panel-width),calc(100vw-40px))] flex flex-col gap-[var(--ui-panel-gap)]',
      }}>
      {scene.surfaces.length > 1 && <SegmentedControl label="Surface" options={scene.surfaces.map((item) => ({ value: item.id, label: item.label }))} value={surface.id} onChange={setActiveSurfaceId} />}
      {surface.role && <p className="ui-type-caption">{surface.label} · {surface.artworkKey?.replaceAll('-', ' ')} · {surface.placements?.[0]?.shape}</p>}
      <div className="flex items-start justify-between gap-[var(--ui-space-3)]">
        <div>
          <p className="font-display ui-type-title whitespace-nowrap" style={{ letterSpacing: '-0.04em' }}>
            {spec.width3x} × {spec.height3x}<small className="ml-1 font-ui ui-type-caption">px</small>
          </p>
          <p className="ui-type-caption opacity-85 mt-[var(--ui-space-2)]">3@ · {spec.aspectLabel}</p>
        </div>
        <IconButton className="-mt-[var(--ui-space-2)]" onClick={() => void copy()} aria-label={copied ? 'Dimensions copied' : 'Copy dimensions'} title="Copy dimensions">
          <Icon name={copied ? 'check' : 'copy'} size="compact" />
        </IconButton>
      </div>
      <PillButton primary onClick={() => void download()} disabled={downloading} className="w-full"><Icon name="download" size="inline" />{downloading ? 'Preparing…' : 'Download Template'}</PillButton>
    </ResponsivePanel>
  );
}
