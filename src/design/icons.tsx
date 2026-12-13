// A 24-unit artboard. Keep action marks on the same axes and mirror paired
// controls from one drawing so they stay aligned even at the smallest size.
const forward = <path d="M3 12h17.5M13 4.5l7.5 7.5-7.5 7.5" />;
const next = <path d="m9 5.5 6.5 6.5L9 18.5" />;
const rotate = <path d="M20.5 4v6h-6M20 9A8.5 8.5 0 1 0 19.5 16" />;
const undo = <path d="M8.5 3 3 8.5 8.5 14M3 8.5h12a6 6 0 0 1 0 12H9" />;
const info = <>
  <circle cx="12" cy="8" r="1.25" fill="currentColor" stroke="none" />
  <path d="M12 12v4.5" />
</>;

export const glyphs = {
  // Entry and navigation
  open: <path d="M2.5 17.5V7a3 3 0 0 1 3-3h3.1c1.8 0 2.3 3 4.5 3H17a2.5 2.5 0 0 1 2.5 2.5V11M2.5 17.5l2.2-5A2.5 2.5 0 0 1 7 11h13a1.5 1.5 0 0 1 1.4 2l-2 5.1a3 3 0 0 1-2.8 1.9H5a2.5 2.5 0 0 1-2.5-2.5Z" />,
  generate: <path d="M10 5c.9 5 3 7.1 8 8-5 .9-7.1 3-8 8-.9-5-3-7.1-8-8 5-.9 7.1-3 8-8ZM18.5 2.5v5m-2.5-2.5h5" />,
  key: <>
    <circle cx="7.75" cy="16.25" r="4.75" />
    <path d="m11.1 12.9 9.4-9.4m-2 2 3 3M15 9l2 2" />
  </>,
  history: <>
    <path d="M3 4v5h5M3.6 8.5A9 9 0 1 1 3.25 14" />
    <path d="M12 7.5V12l3.5 2.25" />
  </>,
  back: <g transform="translate(24 0) scale(-1 1)">{forward}</g>,
  forward,
  previous: <g transform="translate(24 0) scale(-1 1)">{next}</g>,
  next,
  expand: <g transform="rotate(90 12 12)">{next}</g>,
  external: <path d="M5 19 19 5M7.5 5H19v11.5" />,
  swap: <path d="M3 8h17l-4.5-4.5M21 16H4l4.5 4.5" />,

  // Image sources and gallery
  reference: <>
    <rect x="2.5" y="4" width="19" height="16" rx="3.5" />
    <circle cx="8" cy="9.5" r="1.55" fill="currentColor" stroke="none" />
    <path d="m6 20 8.1-8.1a2 2 0 0 1 2.8 0l4.6 4.6" />
  </>,
  variation: <>
    <rect x="8.5" y="4" width="7" height="16" rx="2" />
    <path d="m5 6.5-1.75.6a1.75 1.75 0 0 0-1.1 2.2L5 18m14-11.5 1.75.6a1.75 1.75 0 0 1 1.1 2.2L19 18" />
  </>,
  masonry: <>
    <rect x="3" y="3" width="18" height="18" rx="3.5" />
    <path d="M12 3v18M3 14.5h9M12 9.5h9" />
  </>,
  carousel: <>
    <rect x="7" y="3.5" width="10" height="17" rx="3" />
    <path d="M2.5 7v10m19-10v10" />
  </>,
  delete: <path d="M3 6h18M9 6V4.5A1.5 1.5 0 0 1 10.5 3h3A1.5 1.5 0 0 1 15 4.5V6M5.5 6l.85 12a3 3 0 0 0 3 2.8h5.3a3 3 0 0 0 3-2.8l.85-12M10 10.5v5.75m4-5.75v5.75" />,

  // Studio tools
  zoom: <>
    <circle cx="10.25" cy="10.25" r="7.25" />
    <path d="m15.5 15.5 5.75 5.75M7.25 10.25h6m-3-3v6" />
  </>,
  crop: <path d="M6 2v13a3 3 0 0 0 3 3h13M2 6h13a3 3 0 0 1 3 3v13" />,
  cutout: <>
    <rect x="3" y="3" width="18" height="18" rx="2.5" strokeWidth="1.5" />
    <path fill="currentColor" stroke="none" d="M3 5.5A2.5 2.5 0 0 1 5.5 3H9v6H3ZM15 3h3.5A2.5 2.5 0 0 1 21 5.5V9h-6ZM9 9h6v6H9ZM3 15h6v6H5.5A2.5 2.5 0 0 1 3 18.5ZM15 15h6v3.5a2.5 2.5 0 0 1-2.5 2.5H15Z" />
  </>,
  pins: <>
    <path d="M4 6.5 19 3.5 20 20 5.5 17.5Z" />
    <g fill="currentColor" stroke="none">
      <circle cx="4" cy="6.5" r="2.25" />
      <circle cx="19" cy="3.5" r="2.25" />
      <circle cx="20" cy="20" r="2.25" />
      <circle cx="5.5" cy="17.5" r="2.25" />
    </g>
  </>,
  layers: <path d="m3 8 8-4.5a2 2 0 0 1 2 0L21 8l-8 4.5a2 2 0 0 1-2 0ZM3 12.25l8 4.5a2 2 0 0 0 2 0l8-4.5M3 16.5l8 4.5a2 2 0 0 0 2 0l8-4.5" />,
  adjustments: <>
    <path d="M6.5 3v8m0 6v4m11-18v4m0 6v8" />
    <circle cx="6.5" cy="14" r="3" />
    <circle cx="17.5" cy="10" r="3" />
  </>,
  canvasInfo: <>
    <rect x="2.5" y="3.5" width="19" height="17" rx="3.5" />
    {info}
  </>,
  rotate,
  undo,
  redo: <g transform="translate(24 0) scale(-1 1)">{undo}</g>,
  reset: <g transform="translate(24 0) scale(-1 1)">{rotate}</g>,
  erase: <path d="m9 20-5.4-5.4a2 2 0 0 1 0-2.8L12 3.4a2 2 0 0 1 2.8 0l5.4 5.4a2 2 0 0 1 0 2.8L11.8 20H9Zm-2.5-11 8.4 8.4M11 20h10" />,

  // Files and output
  export: <path d="M10.5 4H7.25A3.25 3.25 0 0 0 4 7.25v9.5A3.25 3.25 0 0 0 7.25 20h9.5A3.25 3.25 0 0 0 20 16.75V13.5M11 13 21 3m-6.5 0H21v6.5" />,
  saveProject: <path d="M3.5 6.5a3 3 0 0 1 3-3h9l5 5v9a3 3 0 0 1-3 3h-11a3 3 0 0 1-3-3ZM8 3.5v5h6v-5M8 20.5V15a1.5 1.5 0 0 1 1.5-1.5h5A1.5 1.5 0 0 1 16 15v5.5" />,
  download: <path d="M12 2.75V15M6.75 9.75 12 15l5.25-5.25M3.5 15.5v2a3 3 0 0 0 3 3h11a3 3 0 0 0 3-3v-2" />,
  copy: <>
    <rect x="8" y="8" width="13" height="13" rx="3" />
    <path d="M3 15V6a3 3 0 0 1 3-3h9" />
  </>,

  // Actions and feedback
  close: <path d="m5.5 5.5 13 13m0-13-13 13" />,
  check: <path pathLength="1" d="m3.5 12.5 5.25 5.25L20.5 6" />,
  info: <>
    <circle cx="12" cy="12" r="9.5" />
    {info}
  </>,
  error: <>
    <path d="M10.05 4.25a2.25 2.25 0 0 1 3.9 0l7.35 12.8a2.25 2.25 0 0 1-1.95 3.35H4.65a2.25 2.25 0 0 1-1.95-3.35ZM12 9v4" />
    <circle cx="12" cy="16.75" r="1.2" fill="currentColor" stroke="none" />
  </>,
  loading: <path d="M21 12a9 9 0 1 1-9-9" />,
};
export type IconName = keyof typeof glyphs;
