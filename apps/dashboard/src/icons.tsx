import React from 'react';

type IconProps = {size?: number; className?: string};

const base = (size = 16, className?: string) => ({
  width: size,
  height: size,
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.85,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
  className: className ? `ico ${className}` : 'ico',
  'aria-hidden': true as const,
});

export const IconHome = ({size, className}: IconProps) => (
  <svg {...base(size, className)}><path d="M3 10.5 12 3l9 7.5"/><path d="M5 9.5V20h5v-6h4v6h5V9.5"/></svg>
);
export const IconPlay = ({size, className}: IconProps) => (
  <svg {...base(size, className)}><polygon points="6 4 20 12 6 20 6 4"/></svg>
);
export const IconPause = ({size, className}: IconProps) => (
  <svg {...base(size, className)}><rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/></svg>
);
export const IconFilm = ({size, className}: IconProps) => (
  <svg {...base(size, className)}><rect x="2" y="4" width="20" height="16" rx="2"/><path d="M7 4v16M17 4v16M2 9h5M17 9h5M2 15h5M17 15h5"/></svg>
);
export const IconBoard = ({size, className}: IconProps) => (
  <svg {...base(size, className)}><rect x="3" y="4" width="5" height="16" rx="1"/><rect x="10" y="4" width="5" height="11" rx="1"/><rect x="17" y="4" width="4" height="14" rx="1"/></svg>
);
export const IconBug = ({size, className}: IconProps) => (
  <svg {...base(size, className)}><path d="M8 2l1.88 1.88M16 2l-1.88 1.88"/><path d="M9 7.13v-1a3 3 0 1 1 6 0v1"/><path d="M12 20c-3.3 0-6-2.7-6-6v-3a4 4 0 0 1 4-4h4a4 4 0 0 1 4 4v3c0 3.3-2.7 6-6 6Z"/><path d="M12 20v-9M6.53 9C4.6 8.8 3 7.1 3 5M6 13H2M3 21c0-2.1 1.7-3.9 3.8-4M17.47 9c1.93-.2 3.53-1.9 3.53-4M18 13h4M21 21c0-2.1-1.7-3.9-3.8-4"/></svg>
);
export const IconCheckSquare = ({size, className}: IconProps) => (
  <svg {...base(size, className)}><polyline points="9 11 12 14 22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/></svg>
);
export const IconTerminal = ({size, className}: IconProps) => (
  <svg {...base(size, className)}><polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/></svg>
);
export const IconLayers = ({size, className}: IconProps) => (
  <svg {...base(size, className)}><polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 12 12 17 22 12"/><polyline points="2 17 12 22 22 17"/></svg>
);
export const IconBarChart = ({size, className}: IconProps) => (
  <svg {...base(size, className)}><line x1="18" y1="20" x2="18" y2="10"/><line x1="12" y1="20" x2="12" y2="4"/><line x1="6" y1="20" x2="6" y2="14"/></svg>
);
export const IconPhone = ({size, className}: IconProps) => (
  <svg {...base(size, className)}><rect x="6" y="2" width="12" height="20" rx="2"/><line x1="12" y1="18" x2="12.01" y2="18"/></svg>
);
export const IconClock = ({size, className}: IconProps) => (
  <svg {...base(size, className)}><circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15.5 14"/></svg>
);
export const IconFolder = ({size, className}: IconProps) => (
  <svg {...base(size, className)}><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/></svg>
);
export const IconPlug = ({size, className}: IconProps) => (
  <svg {...base(size, className)}><path d="M12 22v-5"/><path d="M9 8V2M15 8V2"/><path d="M18 8v5a6 6 0 0 1-12 0V8Z"/></svg>
);
export const IconSliders = ({size, className}: IconProps) => (
  <svg {...base(size, className)}><line x1="4" y1="21" x2="4" y2="14"/><line x1="4" y1="10" x2="4" y2="3"/><line x1="12" y1="21" x2="12" y2="12"/><line x1="12" y1="8" x2="12" y2="3"/><line x1="20" y1="21" x2="20" y2="16"/><line x1="20" y1="12" x2="20" y2="3"/><line x1="2" y1="14" x2="6" y2="14"/><line x1="10" y1="8" x2="14" y2="8"/><line x1="18" y1="16" x2="22" y2="16"/></svg>
);
export const IconCopy = ({size, className}: IconProps) => (
  <svg {...base(size, className)}><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
);
export const IconCheck = ({size, className}: IconProps) => (
  <svg {...base(size, className)}><polyline points="20 6 9 17 4 12"/></svg>
);
export const IconDownload = ({size, className}: IconProps) => (
  <svg {...base(size, className)}><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
);
export const IconSparkles = ({size, className}: IconProps) => (
  <svg {...base(size, className)}><path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3Z"/><path d="M19 16l.8 2.2L22 19l-2.2.8L19 22l-.8-2.2L16 19l2.2-.8L19 16Z"/></svg>
);
export const IconSearch = ({size, className}: IconProps) => (
  <svg {...base(size, className)}><circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
);
export const IconSun = ({size, className}: IconProps) => (
  <svg {...base(size, className)}><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></svg>
);
export const IconMoon = ({size, className}: IconProps) => (
  <svg {...base(size, className)}><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79Z"/></svg>
);
export const IconX = ({size, className}: IconProps) => (
  <svg {...base(size, className)}><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
);
export const IconMenu = ({size, className}: IconProps) => (
  <svg {...base(size, className)}><line x1="3" y1="6" x2="21" y2="6"/><line x1="3" y1="12" x2="21" y2="12"/><line x1="3" y1="18" x2="21" y2="18"/></svg>
);
export const IconChevronLeft = ({size, className}: IconProps) => (
  <svg {...base(size, className)}><polyline points="15 18 9 12 15 6"/></svg>
);
export const IconChevronRight = ({size, className}: IconProps) => (
  <svg {...base(size, className)}><polyline points="9 18 15 12 9 6"/></svg>
);
export const IconAlert = ({size, className}: IconProps) => (
  <svg {...base(size, className)}><path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0Z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>
);
export const IconExternal = ({size, className}: IconProps) => (
  <svg {...base(size, className)}><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>
);
export const IconRefresh = ({size, className}: IconProps) => (
  <svg {...base(size, className)}><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>
);
export const IconTarget = ({size, className}: IconProps) => (
  <svg {...base(size, className)}><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1.5" fill="currentColor"/></svg>
);
export const IconMap = ({size, className}: IconProps) => (
  <svg {...base(size, className)}><polygon points="1 6 1 22 8 18 16 22 23 18 23 2 16 6 8 2 1 6"/><line x1="8" y1="2" x2="8" y2="18"/><line x1="16" y1="6" x2="16" y2="22"/></svg>
);
export const IconCode = ({size, className}: IconProps) => (
  <svg {...base(size, className)}><polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/></svg>
);
export const IconShield = ({size, className}: IconProps) => (
  <svg {...base(size, className)}><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z"/></svg>
);
