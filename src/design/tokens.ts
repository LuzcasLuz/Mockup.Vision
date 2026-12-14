/** The canonical source for the app's visual scale. Values are pixels unless strings. */
export const designTokens = {
  font: {
    family: '"Google Sans Flex", "Helvetica Neue", Arial, sans-serif',
    displayWeight: '350',
    bodyWeight: '400',
    opticalSize: '18', rounded: '0',
  },
  space: { 1: 4, 2: 8, 3: 12, 4: 16, 5: 20, 6: 24, 8: 32, 10: 40, 12: 48 },
  radius: { panel: 32, notice: 24, canvas: 14, pill: 9999 },
  control: { height: 48, trigger: 56, icon: 44, compact: 32, badge: 20, choiceWidth: 88, toggleKnob: 28 },
  // SVG strokes are unitless in the 24 × 24 viewBox, with optical compensation at small sizes.
  glyph: {
    compact: { box: 14, stroke: '2.3' },
    inline: { box: 16, stroke: '2.1' },
    regular: { box: 18, stroke: '2' },
    trigger: { box: 22, stroke: '1.85' },
    standalone: { box: 24, stroke: '1.8' },
    display: { box: 32, stroke: '1.7' },
  },
  panel: { padding: 20, gap: 12, width: 336, wideWidth: 424, narrowWidth: 104, sheetHeight: 'clamp(176px, 22vh, 208px)' },
  type: {
    caption: { size: 12, leading: '1.2', tracking: '-0.005em' },
    body: { size: 14, leading: '1.35', tracking: '-0.01em' },
    choice: { size: 20, leading: '1', tracking: '-0.025em' },
    title: { size: 28, leading: '1.05', tracking: '-0.025em' },
    wordmark: { size: 'clamp(26px, 2.85vw, 40px)', leading: '0.9', tracking: '-0.03em' },
    display: { size: 'clamp(48px, 6.3vw, 92px)', leading: '0.9', tracking: '-0.035em' },
    prompt: { size: 'clamp(34px, 6.2vw, 88px)', leading: '0.94', tracking: '-0.035em' },
    counter: { size: 'clamp(112px, 24vw, 340px)', leading: '0.82', tracking: '-0.055em' },
    brand: { size: 'clamp(180px, 20vw, 285px)', leading: '0.88', tracking: '-0.03em' },
    brandMobile: { size: 'clamp(76px, 22vw, 108px)', leading: '0.88', tracking: '-0.03em' },
    input: { size: 16, leading: '1.35', tracking: '-0.01em' },
    handle: { size: 10, leading: '1', tracking: '-0.02em' },
  },
  slider: {
    wide: { width: 48, height: 168, knob: 40, column: 58 },
    compact: { width: 42, height: 138, knob: 34, column: 48 },
    padding: 4,
    labelGap: 12,
  },
  selection: { corner: 16, hit: 28, edgeLength: 28, edgeWidth: 8, rotate: 26, rotateOffset: 40, stroke: 1.5 },
  loupe: { diameter: 216, compact: 144, rim: 2, touchGap: 20 },
  color: {
    ink: '#232222', paper: '#ffffff', neutral: '#efefef', muted: '#8b8b8b',
    panel: '#232222', track: '#3c3b3b', accent: '#dedddd', soft: '#a5a5a5', placeholder: '#c9c9c9',
  },
  layout: {
    artboard: { top: 96, bottom: 80, mobileTop: 72, mobileBottom: 20, maxWidth: 440, maxHeight: 575 },
    wordmark: { left: 28, top: 36 }, brand: { left: 48, top: 56 },
    controls: { inset: 24, popover: 80 },
    galleryColumn: 'clamp(132px, 16vw, 232px)',
    homeTop: 'clamp(100px, 31vh, 360px)',
    mobileGutter: 'clamp(var(--ui-space-4), 5.2vw, var(--ui-space-6))',
    mobileToolbarTop: 'calc(var(--ui-space-4) + env(safe-area-inset-top, 0px))',
    mobileToolbarBottom: 'var(--ui-space-4)',
    mobileTrayMin: 232, mobilePreviewMin: 304,
  },
  motion: {
    easeOut: [0.23, 1, 0.32, 1], easeInOut: [0.77, 0, 0.175, 1], drawerEase: [0.32, 0.72, 0, 1],
    cutEase: [0.28, 0.08, 0.4, 0.9],
    tap: .13, enter: .22, exit: .14, drawer: .32,
    layout: { stiffness: 440, damping: 38, mass: .72 },
    wordmark: { stiffness: 420, damping: 36, mass: .74 },
    magnet: { stiffness: 480, damping: 35, mass: .68 },
    panel: { enterOffset: 8, exitOffset: 6, scale: .96 },
  },
  media: {
    referenceWidth: 'clamp(64px, 6vw, 80px)', referenceHeight: 'clamp(80px, 7vw, 96px)',
    progressThumbnail: 'min(clamp(96px, 12vw, 180px), 22dvh)',
  },
  breakpoint: { mobile: 768 },
} as const;

function cssName(value: string) { return value.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`); }
export function installDesignTokens() {
  const visit = (value: unknown, path: string[]) => {
    if (path[0] === 'motion') return;
    if (typeof value === 'object' && value !== null) {
      Object.entries(value).forEach(([key, child]) => visit(child, [...path, cssName(key)]));
    } else {
      document.documentElement.style.setProperty(`--ui-${path.join('-')}`, typeof value === 'number' ? `${value}px` : String(value));
    }
  };
  visit(designTokens, []);
  const root = document.documentElement.style;
  root.setProperty('--ease-out', `cubic-bezier(${designTokens.motion.easeOut.join(',')})`);
  root.setProperty('--ease-in-out', `cubic-bezier(${designTokens.motion.easeInOut.join(',')})`);
  root.setProperty('--ease-drawer', `cubic-bezier(${designTokens.motion.drawerEase.join(',')})`);
  root.setProperty('--ui-motion-tap', `${designTokens.motion.tap * 1000}ms`);
  root.setProperty('--ui-motion-enter', `${designTokens.motion.enter * 1000}ms`);
  root.setProperty('--ui-motion-enter', `${designTokens.motion.enter * 1000}ms`);
}
