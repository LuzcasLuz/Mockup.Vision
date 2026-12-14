import React, { useRef, useState } from 'react';
import { DEFAULT_MASK_OFFSET, MASK_OFFSET_STEP, MAX_MASK_OFFSET } from '../../engine/maskOffset';
import { DEFAULT_FILM_STRENGTH, MAX_FILM_STRENGTH } from '../../engine/gpu/FilmSimulation';
import { VerticalTactileSlider, type SliderColumnSpec } from '../ui/TactileSlider';
import { ResponsivePanel } from '../ui/ResponsivePanel';
import { PillButton } from '../ui/Controls';
import { useAppStore } from '../../store/useAppStore';
import { getSceneControlShades } from '../../engine/paletteUtils';
import { useTrayLayout } from '../../hooks/useIsMobile';
import type { CompositingSettings, MockupScene, SurfaceMaterial } from '../../types/mockup';


const MATERIAL_BADGE: Record<SurfaceMaterial, string> = {
  glass_screen: 'Glass Screen',
  matte_paper: 'Matte Paper',
  kraft_cardboard: 'Kraft Cardboard',
  ceramic: 'Ceramic Glaze',
  fabric: 'Cotton Fabric',
  metallic: 'Brushed Metal',
};

function getMaterialDefaults(material: SurfaceMaterial): Partial<CompositingSettings> {
  switch (material) {
    case 'glass_screen':
      return {
        shadowStrength: 0.28,
        reflectionStrength: 0.9,
        emissiveBoost: 0.14,
        inkBleed: 0,
        dofStrength: 0,
        artworkContrast: 1.0,
        artworkSaturation: 1.0,
      };
    case 'matte_paper':
      return {
        shadowStrength: 1.0,
        reflectionStrength: 0.12,
        emissiveBoost: 0,
        inkBleed: 0.22,
        dofStrength: 0,
        artworkContrast: 1.0,
        artworkSaturation: 1.0,
      };
    case 'kraft_cardboard':
      return {
        shadowStrength: 1.0,
        reflectionStrength: 0.1,
        emissiveBoost: 0,
        inkBleed: 0.28,
        dofStrength: 0,
        artworkContrast: 1.0,
        artworkSaturation: 1.0,
      };
    case 'fabric':
      return {
        shadowStrength: 1.0,
        reflectionStrength: 0.08,
        emissiveBoost: 0,
        inkBleed: 0.32,
        dofStrength: 0,
        displacementStrength: 1.0,
        artworkContrast: 1.0,
        artworkSaturation: 1.0,
      };
    case 'ceramic':
      return {
        shadowStrength: 1.0,
        reflectionStrength: 0.48,
        emissiveBoost: 0,
        inkBleed: 0.15,
        dofStrength: 0,
        wrapSpan: 1.0,
        artworkContrast: 1.0,
        artworkSaturation: 1.0,
      };
    case 'metallic':
      return {
        shadowStrength: 0.65,
        reflectionStrength: 1.1,
        emissiveBoost: 0,
        inkBleed: 0.25,
        dofStrength: 0,
        artworkContrast: 1.0,
        artworkSaturation: 1.0,
      };
  }
}

function buildContextualColumns(
  scene: MockupScene,
  updateCompositing: (patch: Partial<CompositingSettings>) => void
): SliderColumnSpec[] {
  const c = scene.compositing;
  const defs = getMaterialDefaults(scene.material);

  const dofCol: SliderColumnSpec = {
    key: 'dof',
    label: 'Depth of\nField',
    value: c.dofStrength ?? 0,
    defaultValue: 0,
    min: 0,
    max: 1.0,
    step: 0.02,
    formatValue: (v) => (v < 0.01 ? '0%' : `${Math.round(v * 100)}%`),
    onChange: (v) => updateCompositing({ dofStrength: v }),
  };

  const contrastCol: SliderColumnSpec = {
    key: 'contrast',
    label: 'Contrast',
    value: c.artworkContrast,
    defaultValue: 1.0,
    min: 0.6,
    max: 1.5,
    step: 0.02,
    formatValue: (v) => `${Math.round(v * 100)}%`,
    onChange: (v) => updateCompositing({ artworkContrast: v }),
  };

  const saturationCol: SliderColumnSpec = {
    key: 'saturation',
    label: 'Saturation',
    value: c.artworkSaturation,
    defaultValue: 1.0,
    min: 0,
    max: 1.6,
    step: 0.02,
    formatValue: (v) => `${Math.round(v * 100)}%`,
    onChange: (v) => updateCompositing({ artworkSaturation: v }),
  };

  switch (scene.material) {
    case 'glass_screen':
      return [
        {
          key: 'shadow',
          label: 'Surface\nShadow',
          value: c.shadowStrength,
          defaultValue: defs.shadowStrength ?? 0.28,
          min: 0,
          max: 1.6,
          step: 0.02,
          formatValue: (v) => `${Math.round(v * 100)}%`,
          onChange: (v) => updateCompositing({ shadowStrength: v }),
        },
        {
          key: 'reflection',
          label: 'Glass\nGlare',
          value: c.reflectionStrength,
          defaultValue: defs.reflectionStrength ?? 0.9,
          min: 0,
          max: 2.0,
          step: 0.02,
          formatValue: (v) => `${Math.round(v * 100)}%`,
          onChange: (v) => updateCompositing({ reflectionStrength: v }),
        },
        {
          key: 'glow',
          label: 'Screen\nGlow',
          value: c.emissiveBoost,
          defaultValue: defs.emissiveBoost ?? 0.14,
          min: 0,
          max: 1.0,
          step: 0.02,
          formatValue: (v) => `${Math.round(v * 100)}%`,
          onChange: (v) => updateCompositing({ emissiveBoost: v }),
        },
        dofCol,
        contrastCol,
      ];

    case 'matte_paper':
      return [
        {
          key: 'shadow',
          label: 'Paper\nShadow',
          value: c.shadowStrength,
          defaultValue: defs.shadowStrength ?? 1.0,
          min: 0,
          max: 1.6,
          step: 0.02,
          formatValue: (v) => `${Math.round(v * 100)}%`,
          onChange: (v) => updateCompositing({ shadowStrength: v }),
        },
        {
          key: 'inkBleed',
          label: 'Ink\nBleed',
          value: c.inkBleed ?? 0.22,
          defaultValue: defs.inkBleed ?? 0.22,
          min: 0,
          max: 1.0,
          step: 0.02,
          formatValue: (v) => `${Math.round(v * 100)}%`,
          onChange: (v) => updateCompositing({ inkBleed: v }),
        },
        dofCol,
        contrastCol,
        saturationCol,
      ];

    case 'kraft_cardboard':
      return [
        {
          key: 'shadow',
          label: 'Kraft\nTexture',
          value: c.shadowStrength,
          defaultValue: defs.shadowStrength ?? 1.0,
          min: 0,
          max: 1.6,
          step: 0.02,
          formatValue: (v) => `${Math.round(v * 100)}%`,
          onChange: (v) => updateCompositing({ shadowStrength: v }),
        },
        {
          key: 'inkBleed',
          label: 'Ink\nBleed',
          value: c.inkBleed ?? 0.28,
          defaultValue: defs.inkBleed ?? 0.28,
          min: 0,
          max: 1.0,
          step: 0.02,
          formatValue: (v) => `${Math.round(v * 100)}%`,
          onChange: (v) => updateCompositing({ inkBleed: v }),
        },
        dofCol,
        contrastCol,
        saturationCol,
      ];

    case 'fabric': {
      const cols: SliderColumnSpec[] = [
        {
          key: 'shadow',
          label: 'Weave &\nShadow',
          value: c.shadowStrength,
          defaultValue: defs.shadowStrength ?? 1.0,
          min: 0,
          max: 1.6,
          step: 0.02,
          formatValue: (v) => `${Math.round(v * 100)}%`,
          onChange: (v) => updateCompositing({ shadowStrength: v }),
        },
        {
          key: 'inkBleed',
          label: 'Fabric\nSoak',
          value: c.inkBleed ?? 0.32,
          defaultValue: defs.inkBleed ?? 0.32,
          min: 0,
          max: 1.0,
          step: 0.02,
          formatValue: (v) => `${Math.round(v * 100)}%`,
          onChange: (v) => updateCompositing({ inkBleed: v }),
        },
        dofCol,
      ];
      if (scene.geometryMode !== 'irregular') cols.push(contrastCol);
      cols.push(saturationCol);
      return cols;
    }

    case 'ceramic': {
      const cols: SliderColumnSpec[] = [
        {
          key: 'shadow',
          label: 'Surface\nShadow',
          value: c.shadowStrength,
          defaultValue: defs.shadowStrength ?? 1.0,
          min: 0,
          max: 1.6,
          step: 0.02,
          formatValue: (v) => `${Math.round(v * 100)}%`,
          onChange: (v) => updateCompositing({ shadowStrength: v }),
        },
        {
          key: 'reflection',
          label: 'Glaze\nSheen',
          value: c.reflectionStrength,
          defaultValue: defs.reflectionStrength ?? 0.48,
          min: 0,
          max: 2.0,
          step: 0.02,
          formatValue: (v) => `${Math.round(v * 100)}%`,
          onChange: (v) => updateCompositing({ reflectionStrength: v }),
        },
        {
          key: 'inkBleed',
          label: 'Glaze\nSink',
          value: c.inkBleed ?? 0.15,
          defaultValue: defs.inkBleed ?? 0.15,
          min: 0,
          max: 1.0,
          step: 0.02,
          formatValue: (v) => `${Math.round(v * 100)}%`,
          onChange: (v) => updateCompositing({ inkBleed: v }),
        },
        dofCol,
      ];
      if (scene.geometryMode !== 'cylindrical') cols.push(saturationCol);
      return cols;
    }

    case 'metallic':
      return [
        {
          key: 'shadow',
          label: 'Surface\nShadow',
          value: c.shadowStrength,
          defaultValue: defs.shadowStrength ?? 0.65,
          min: 0,
          max: 1.6,
          step: 0.02,
          formatValue: (v) => `${Math.round(v * 100)}%`,
          onChange: (v) => updateCompositing({ shadowStrength: v }),
        },
        {
          key: 'reflection',
          label: 'Metal\nGlare',
          value: c.reflectionStrength,
          defaultValue: defs.reflectionStrength ?? 1.1,
          min: 0,
          max: 2.0,
          step: 0.02,
          formatValue: (v) => `${Math.round(v * 100)}%`,
          onChange: (v) => updateCompositing({ reflectionStrength: v }),
        },
        {
          key: 'inkBleed',
          label: 'Foil\nBlend',
          value: c.inkBleed ?? 0.25,
          defaultValue: defs.inkBleed ?? 0.25,
          min: 0,
          max: 1.0,
          step: 0.02,
          formatValue: (v) => `${Math.round(v * 100)}%`,
          onChange: (v) => updateCompositing({ inkBleed: v }),
        },
        dofCol,
        contrastCol,
      ];
  }
}


export const SlidersDrawer: React.FC = () => {
  const isMobile = useTrayLayout();
  const scene = useAppStore((s) => s.scene);
  const slidersOpen = useAppStore((s) => s.slidersOpen);
  const setSlidersOpen = useAppStore((s) => s.setSlidersOpen);
  const activeId=useAppStore(s=>s.activeSurfaceId);
  const applySettings = useAppStore((s) => s.updateCompositing);
  const gesture = useRef<symbol | undefined>(undefined);
  const updateCompositing = (patch: Partial<CompositingSettings>) => applySettings(patch, gesture.current,activeId);
  const [adjustmentPage, setAdjustmentPage] = useState(0);

  if (!scene) return null;
  const shades = getSceneControlShades(scene.palette);
  const active=scene.surfaces.find(s=>s.id===activeId)??scene.surfaces[0];
  const material=active.material??scene.material;
  const columns = buildContextualColumns(
    { ...scene, material, compositing: { ...scene.compositing, ...active.finish } }, updateCompositing
  ).filter((column) => column.key !== 'dof' || !scene.layers.perception || scene.layers.depthBlob);
  const placements = active.placements;
  const defaults = { ...getMaterialDefaults(material), maskOffset: DEFAULT_MASK_OFFSET, filmStrength: DEFAULT_FILM_STRENGTH };
  // Keep the edge adjustment on the first page for every material.
  columns.unshift({
    key: 'maskOffset', label: 'Mask\nOffset',
    value: scene.compositing.maskOffset ?? 0, defaultValue: defaults.maskOffset,
    min: -MAX_MASK_OFFSET, max: MAX_MASK_OFFSET, step: MASK_OFFSET_STEP, nudgeStep: MASK_OFFSET_STEP,
    unit: 'px',
    formatValue: v => `${v > 0 ? '+' : ''}${v}`,
    onChange: v => updateCompositing({ maskOffset: v }),
  });
  const curved=placements?.some(p=>p.shape!=='plane');
  if (placements ? curved : scene.geometryMode === 'irregular') {
    defaults.displacementStrength = 1;
    columns.push({
      key: 'displacement', label: 'Warp '+active.label,
      value: placements?.[0]?.strength??scene.compositing.displacementStrength, defaultValue: 1,
      min: 0, max: 2, step: .04,
      formatValue: v => `${Math.round(v * 100)}%`,
      onChange: v => updateCompositing({ displacementStrength: v }),
    });
  }
  if (placements ? placements.some(p => p.shape === 'cylinder') : scene.geometryMode === 'cylindrical') {
    defaults.wrapSpan = 1;
    columns.push({
      key: 'wrapSpan', label: 'Label\nWrap',
      value: scene.compositing.wrapSpan, defaultValue: 1,
      min: .35, max: 1.5, step: .02,
      formatValue: v => `${Math.round(v * 100)}%`,
      onChange: v => updateCompositing({ wrapSpan: v }),
    });
  }
  columns.push({
    key: 'film', label: 'Film', ariaLabel: 'Film simulation',
    value: scene.compositing.filmStrength ?? 0, defaultValue: DEFAULT_FILM_STRENGTH,
    min: 0, max: MAX_FILM_STRENGTH, step: 0.01,
    formatValue: (v: number) => `${Math.round(v * 100)}%`,
    onChange: (v: number) => updateCompositing({ filmStrength: v }),
  });
  // Preserve the track size on phones.
  const pageSize = isMobile ? 4 : columns.length;
  const pageCount = Math.ceil(columns.length / pageSize);
  const currentPage = Math.min(adjustmentPage, pageCount - 1);
  const visibleColumns = columns.slice(currentPage * pageSize, (currentPage + 1) * pageSize);

  const isModified = columns.some((col) => Math.abs(col.value - col.defaultValue) > col.step * 0.6);

  const handleResetAll = () => {
    applySettings(defaults,undefined,active.id);
  };

  return (
    <ResponsivePanel open={slidersOpen} onDismiss={() => setSlidersOpen(false)}
      label="Material & Optical Adjustments" palette={shades} trayClassName="studio-adjustments"
      desktop={{
        style: { transformOrigin: 'bottom center' },
        className: 'absolute left-1/2 -translate-x-1/2 bottom-[var(--ui-layout-controls-popover)] z-[80] w-max max-w-[calc(100%-32px)] max-h-[calc(100%-104px)] overflow-auto rounded-[var(--ui-radius-panel)]',
      }}>
      {(isModified || pageCount > 1 || scene.surfaces.length>1) && (
        <div className="flex items-center justify-between gap-[var(--ui-space-3)]  mb-[var(--ui-space-3)]  px-0.5 select-none">
          <span
            style={{ color: shades.wordmark }}
            className="ui-type-caption font-ui"
          >
            {scene.surfaces.length>1 && <span>{active.label} · {active.role} · </span>}
            {pageCount > 1 ? <button className="cursor-pointer" aria-label="More adjustments" onClick={() => setAdjustmentPage((currentPage + 1) % pageCount)}>{currentPage === 0 ? MATERIAL_BADGE[material] : 'Optics'} <span aria-hidden="true">{currentPage + 1}/{pageCount} ›</span></button> : MATERIAL_BADGE[material]}
          </span>
          {isModified && <PillButton
            size="compact"
            type="button"
            onClick={handleResetAll}
            className="ui-pill btn-tactile px-3.5 py-[var(--ui-space-1)]  rounded-full ui-type-caption font-ui font-medium hover:brightness-110 cursor-pointer"
          >
            Reset
          </PillButton>}
        </div>
      )}

      <div className={`flex items-start gap-[var(--ui-space-2)] ${isMobile ? 'justify-between' : 'lg:gap-[var(--ui-panel-gap)]'}`}>
        {visibleColumns.map((col) => (
          <VerticalTactileSlider
            key={col.key}
            spec={col}
            panelDark={shades.panelDark}
            trackMid={shades.trackMid}
            accentLight={shades.accentLight}
            compact={isMobile}
            onStartGesture={() => { gesture.current = Symbol(); }}
          />
        ))}
      </div>
    </ResponsivePanel>
  );
};
