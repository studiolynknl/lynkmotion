/** A small, consistent 16px stroke icon set (no icon font, no dependency). */
const PATHS: Record<string, string> = {
  undo: 'M4 7h7a4 4 0 0 1 0 8H7M4 7l3-3M4 7l3 3',
  redo: 'M12 7H5a4 4 0 0 0 0 8h4M12 7L9 4M12 7l-3 3',
  play: 'M5 3.5v9l7.5-4.5z',
  pause: 'M5 3.5v9M11 3.5v9',
  start: 'M4 3.5v9M12 3.5v9L6 8z',
  end: 'M12 3.5v9M4 3.5v9L10 8z',
  stepBack: 'M10 4L6 8l4 4',
  stepFwd: 'M6 4l4 4-4 4',
  split: 'M8 2v12M4 5l-2 3 2 3M12 5l2 3-2 3',
  magnet: 'M4 3v5a4 4 0 0 0 8 0V3M4 6h3M9 6h3',
  ripple: 'M2 8h4M10 8h4M6 5v6M10 5v6',
  zoomIn: 'M7 4v6M4 7h6M11 11l3 3M7 12A5 5 0 1 0 7 2a5 5 0 0 0 0 10z',
  zoomOut: 'M4 7h6M11 11l3 3M7 12A5 5 0 1 0 7 2a5 5 0 0 0 0 10z',
  eye: 'M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8zM8 10a2 2 0 1 0 0-4 2 2 0 0 0 0 4z',
  eyeOff: 'M2 2l12 12M6.5 4A7 7 0 0 1 8 3.5C12 3.5 14.5 8 14.5 8a12 12 0 0 1-2 2.6M9.9 9.9A2 2 0 0 1 6.1 6.1M4 5.4A12 12 0 0 0 1.5 8S4 12.5 8 12.5a6.6 6.6 0 0 0 2.8-.6',
  lock: 'M4.5 7.5h7v6h-7zM6 7.5V5.5a2 2 0 0 1 4 0v2',
  unlock: 'M4.5 7.5h7v6h-7zM6 7.5V5.5a2 2 0 0 1 3.9-.6',
  volume: 'M2.5 6h2.5l3-2.5v9L5 10H2.5zM11 5.5a3.5 3.5 0 0 1 0 5',
  mute: 'M2.5 6h2.5l3-2.5v9L5 10H2.5zM11 6l3 4M14 6l-3 4',
  trash: 'M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.5 9h6l.5-9',
  copy: 'M5.5 5.5h7v7h-7zM3.5 10.5v-7h7',
  plus: 'M8 3v10M3 8h10',
  scissors: 'M5 5.5a1.75 1.75 0 1 0 0-.1M5 10.6a1.75 1.75 0 1 0 0-.1M6.5 6.2L13 11M6.5 9.8L13 5',
  upload: 'M8 11V3M5 6l3-3 3 3M3 11v2.5h10V11',
  diamond: 'M8 2.5L13.5 8 8 13.5 2.5 8z',
  wand: 'M3 13l7-7M10 3v2M13 6h-2M12.5 3.5l-1.5 1.5',
  text: 'M3 4V3h10v1M8 3v10M6 13h4',
  captions: 'M2 3.5h12v9H2zM4.5 9.5h3M9 9.5h2.5M4.5 7h7',
  shapes: 'M2.5 2.5h5v5h-5zM11 13.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5zM2.5 13.5L5 9l2.5 4.5z',
  film: 'M2 3h12v10H2zM5 3v10M11 3v10M2 6h3M2 10h3M11 6h3M11 10h3',
  close: 'M4 4l8 8M12 4l-8 8',
  check: 'M3 8.5l3 3 7-7',
  agent: 'M8 2v2M4.5 5.5h7v6h-7zM6.5 8h.01M9.5 8h.01M3 8v2M13 8v2',
};

export function Icon({ name, size = 16, title }: { name: keyof typeof PATHS | string; size?: number; title?: string }) {
  const filled = name === 'play' || name === 'start' || name === 'end';
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" aria-hidden={title ? undefined : true} role={title ? 'img' : undefined}
      fill={filled ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth={1.4} strokeLinecap="round" strokeLinejoin="round">
      {title && <title>{title}</title>}
      <path d={PATHS[name] ?? ''} />
    </svg>
  );
}
