import { exportDocument, exportEditableProject } from '../../engine/gpu/documentExport';
import { useEffect, useRef, useState } from 'react';
import { getCurrentProject, useAppStore } from '../../store/useAppStore';
import { notify } from '../../store/useNotificationStore';
import { exportHighResImage, exportMockupVideo, getNativeExportDimensions, triggerBrowserDownload, type ImageExportFormat } from '../../engine/gpu/exporter';
import { documentSize, hasCutout, hasVideo, imageExportSize, longestSide, resolutionOptions, videoExportPlans, type Dimensions, type VideoExportPlan } from '../../engine/gpu/exportPlan';
import { MOCKUP_FILE_EXTENSION, safeFileName } from '../../engine/fileName';
import { warmProjectImages } from '../../engine/projectImages';
import { wasmEngine } from '../../engine/wasm/client';
import { buildSceneMiniPalette } from '../../engine/paletteUtils';
import { ResponsivePanel } from '../ui/ResponsivePanel';
import { TextField, SegmentedControl, Toggle } from '../ui/Controls';
import { ExportButton, useExportProgress } from '../ui/ExportButton';
import { Icon } from '../Icons';

interface Props { ready: boolean; mediaByElementId: Map<string, TexImageSource>; staticBitmapsByElementId: Map<string, ImageBitmap> }

const formats = [
  { value: 'image', label: 'image' },
  { value: 'video', label: '.mp4' },
  { value: 'mockup', label: MOCKUP_FILE_EXTENSION },
  { value: 'psd', label: '.psd' },
] as const;
const stillFormats = formats.filter(option => option.value !== 'video');

function pixels({ width, height }: Dimensions) {
  return `${width} × ${height} px`;
}

function useVideoPlans(size: Dimensions | null, fps: number) {
  const [result, setResult] = useState<{ key: string; plans: VideoExportPlan[] }>();
  const width = size?.width, height = size?.height;
  const key = `${width}/${height}/${fps}`;
  useEffect(() => {
    if (!width || !height) return;
    let active = true;
    const complete = (plans: VideoExportPlan[]) => { if (active) setResult({ key, plans }); };
    videoExportPlans({ width, height }, fps).then(complete, () => complete([]));
    return () => { active = false; };
  }, [width, height, fps, key]);
  // Never enable Download with the previous frame rate or crop while probing support.
  return result?.key === key ? result.plans : null;
}

function ImageDetails({ sizes, original, transparent }: {
  sizes: Dimensions[]; original: boolean; transparent: boolean;
}) {
  const unique = new Set(sizes.map(pixels));
  const summary = unique.size === 1 ? pixels(sizes[0]) : `${unique.size} sizes`;
  return <>
    {sizes.length === 1 ? <>{original && 'Original · '}{summary}</> : (
      <details>
        <summary className="cursor-pointer">{sizes.length} images · {summary} · ZIP</summary>
        {sizes.map((size, i) => <div key={i}>Image {i + 1} · {pixels(size)}</div>)}
      </details>
    )}
    {transparent && <span className="block">PNG sizes shown before trimming transparent edges</span>}
  </>;
}

export function ExportPopover({ ready, mediaByElementId, staticBitmapsByElementId }: Props) {
  const { scene, scenes, exportOpen, setExportOpen, exportTab, setExportTab, setSceneName, markSceneSaved, unsavedExitTarget } = useAppStore();
  const [includeArtwork, setIncludeArtwork] = useState(true);
  const [includeProcessedMaps, setIncludeProcessedMaps] = useState(false);
  const [size, setSize] = useState(4096);
  const [format, setFormat] = useState<ImageExportFormat>('image/png');
  const [fps, setFps] = useState(30);
  const [videoSize, setVideoSize] = useState(3840);
  const [imageScope, setImageScope] = useState<'current' | 'all'>('current');
  const [psdScope, setPsdScope] = useState<'current' | 'all'>('current');
  const { busy, progress, report, finish, reset } = useExportProgress();
  const dismissed = useRef(false);
  useEffect(() => {
    if (!ready || !scene || busy || unsavedExitTarget) return;
    return warmProjectImages(scenes, scene);
  }, [ready, scene, scenes, busy, unsavedExitTarget]);
  const native = scene ? getNativeExportDimensions(scene) : null;
  const videoAvailable = scene && hasVideo(scene);
  const tab = exportTab === 'video' && !videoAvailable ? 'image' : exportTab;
  const plans = useVideoPlans(exportOpen && tab === 'video' ? native : null, fps);
  if (!scene || !native) return null;
  const mini = buildSceneMiniPalette(scene.palette);
  const scope = tab === 'psd' ? psdScope : imageScope;
  const canSelectImages = tab === 'image' || tab === 'psd';
  const selected = exportOpen && canSelectImages && scope === 'all' ? scenes : [scene];
  const maxSide = Math.max(...selected.map(image => longestSide(getNativeExportDimensions(image))));
  const transparent = selected.some(hasCutout);
  const imageFormat = transparent ? 'image/png' : format;
  const resolutions = tab === 'video'
    ? resolutionOptions(maxSide, plans?.map(longestSide) ?? [])
    : resolutionOptions(maxSide);
  const preferred = tab === 'video' ? videoSize : size;
  const limit = resolutions.filter(option => option.value <= preferred).at(-1)?.value ?? resolutions[0]?.value ?? preferred;
  const sizes = selected.map(image => imageExportSize(image, limit));
  const videoPlan = plans?.find(plan => longestSide(plan) === limit);
  const projectHasVideo = tab === 'mockup' && scenes.some(hasVideo);
  const blocked = busy || (tab === 'video' && !videoPlan);
  const save = async () => {
    if (blocked) return;
    dismissed.current = false;
    const revision = useAppStore.getState().projectRevision;
    report(1);
    const name = safeFileName(scene.name);
    const project = getCurrentProject();
    let message = 'Download ready';
    try {
      if (tab === 'mockup') {
        const result = await exportEditableProject(project, {
          scene, mediaByElementId, staticBitmapsByElementId, maxDimension: 768, includeArtwork, onProgress: report,
        });
        triggerBrowserDownload(result.blob, result.filename);
        const excludedArt = !includeArtwork && project.scenes.some((image) => image.surfaces.some((surface) => surface.elements.length));
        const current = getCurrentProject();
        if (!excludedArt && current.scenes === project.scenes && current.layout === project.layout && current.activeSceneId === project.activeSceneId) markSceneSaved();
      } else if (tab === 'psd') {
        const blob = await exportDocument({
          kind: 'psd', scene, scenes: selected, mediaByElementId, staticBitmapsByElementId,
          maxDimension: limit, includeArtwork, includeProcessedMaps, onProgress: report,
        });
        triggerBrowserDownload(blob, `${name}.psd`);
      } else if (tab === 'video') {
        const result = await exportMockupVideo({ scene, staticBitmapsByElementId, format: 'mp4', plan: videoPlan, onProgress: report });
        triggerBrowserDownload(result.blob, `${name}.${result.ext}`);
      } else {
        const entries: Array<{ name: string; data: Uint8Array }> = [];
        for (let i = 0; i < selected.length; i++) {
          const image = selected[i];
          const result = await exportHighResImage({ scene: image, mediaByElementId, staticBitmapsByElementId, format: imageFormat, quality: 0.95, scaleMultiplier: sizes[i].scale, onProgress: (p) => report((i + p / 100) / selected.length * (selected.length > 1 ? 95 : 100)) });
          if (selected.length === 1) {
            triggerBrowserDownload(result.blob, `${name}.${result.ext}`);
            message = `Download ready · ${pixels(result)}`;
          }
          else entries.push({ name: `image-${String(i + 1).padStart(2, '0')}.${result.ext}`, data: new Uint8Array(await result.blob.arrayBuffer()) });
        }
        if (entries.length) { const bytes = await wasmEngine.encodeMockupZip(entries); triggerBrowserDownload(new Blob([bytes.buffer as ArrayBuffer], { type: 'application/zip' }), `${name}.zip`); }
      }
      await finish();
      notify(message, 'success');
      if (!dismissed.current && useAppStore.getState().projectRevision === revision) setExportOpen(false);
    } catch (e) { notify(e instanceof Error ? e.message : 'Export failed.', 'error'); }
    finally { reset(); }
  };
  return (
    <ResponsivePanel open={exportOpen} onDismiss={() => { dismissed.current = true; setExportOpen(false); }}
      busy={busy && tab !== 'mockup' && tab !== 'psd'}
      label="Export" trayTitle="Export" palette={mini} trayClassName="studio-export"
      desktop={{
        portal: true,
        backdrop: 'fixed inset-0 z-[78]',
        className: 'studio-export fixed top-[var(--ui-layout-controls-inset)] right-[var(--ui-layout-controls-popover)] z-[80] w-[min(var(--ui-panel-wide-width),calc(100vw-104px))] max-h-[calc(100dvh-2*var(--ui-layout-controls-inset))] overflow-y-auto font-ui',
      }}>
      <div className="flex flex-col gap-[var(--ui-panel-gap)]">
        <SegmentedControl label="Export format" options={videoAvailable ? formats : stillFormats} value={tab} onChange={setExportTab} disabled={busy} />
        <TextField aria-label="File name" value={scene.name} disabled={busy} onChange={(e) => setSceneName(e.target.value)} />
        {tab !== 'mockup' && resolutions.length > 1 && (
          <SegmentedControl label="Export resolution"
            options={resolutions} value={limit} disabled={busy}
            onChange={tab === 'video' ? setVideoSize : setSize} />
        )}
        {tab === 'image' && (
          <SegmentedControl label="Image format" options={(['image/png', 'image/jpeg', 'image/webp'] as const).map((value) => ({ value, label: value.split('/')[1].toUpperCase(), disabled: transparent && value !== 'image/png' }))} value={imageFormat} onChange={setFormat} disabled={busy} />
        )}
        {canSelectImages && scenes.length > 1 && (
          <SegmentedControl label="Images to export"
            options={[{ value: 'current' as const, label: 'Current' }, { value: 'all' as const, label: `All ${scenes.length}` }]}
            value={scope} onChange={tab === 'psd' ? setPsdScope : setImageScope} disabled={busy} />
        )}
        {tab === 'video' && <SegmentedControl label="Frame rate" options={[30, 60].map((value) => ({ value, label: `${value} fps` }))} value={fps} onChange={setFps} disabled={busy} />}
        {(tab === 'mockup' || tab === 'psd') && <Toggle label="Artwork" checked={includeArtwork} onCheckedChange={setIncludeArtwork} disabled={busy} />}
        {tab === 'psd' && <Toggle label="Processed maps" checked={includeProcessedMaps} onCheckedChange={setIncludeProcessedMaps} disabled={busy} />}
      </div>
      {tab === 'mockup' && <p className="ui-type-caption text-center opacity-75 mt-[var(--ui-panel-gap)]">
        Includes full photos, even outside the crop.{includeArtwork && projectHasVideo && ' Original videos may contain audio and metadata.'}
      </p>}
      {tab !== 'mockup' && <div aria-live="polite" className="ui-type-caption opacity-75 text-center mt-[var(--ui-panel-gap)]">
        {tab === 'image' && <ImageDetails sizes={sizes} original={limit === maxSide} transparent={transparent} />}
        {tab === 'psd' && <>{pixels(documentSize(sizes))} · {selected.length === 1 ? '1 image' : `${selected.length} images`} · Smart Objects
          <span className="block">Includes full photos, even outside the crop.</span>
        </>}
        {tab === 'video' && (videoPlan ? <>
          {pixels(videoPlan)}
          {plans?.length === 1 && limit < Math.min(maxSide, 3840) && <span className="block">Device limit at {fps} fps</span>}
          {transparent && <span className="block">MP4 includes the photo background</span>}
        </> : plans ? 'MP4 encoding is unavailable at this frame rate.' : 'Checking MP4 support…')}
      </div>}
      <ExportButton progress={progress} disabled={blocked} onClick={save} className="w-full mt-[var(--ui-panel-gap)]">
        <Icon name="download" size="inline" />Download
      </ExportButton>
    </ResponsivePanel>
  );
}
