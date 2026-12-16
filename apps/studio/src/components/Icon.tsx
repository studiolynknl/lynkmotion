/**
 * Icons: the design system set (design/lynk-motion/icons, 24px grid, stroke 1.75, round caps and joins,
 * currentColor) plus a few legacy 16px drawings the design system does not have. No icon font, no dependency.
 */
export interface IconDef {
  viewBox: string;
  strokeWidth: number;
  markup: string;
}

const ds = (markup: string): IconDef => ({ viewBox: '0 0 24 24', strokeWidth: 1.75, markup });
const legacy = (d: string): IconDef => ({ viewBox: '0 0 16 16', strokeWidth: 1.4, markup: `<path d="${d}"/>` });

export const ICONS: Record<string, IconDef> = {
  back: ds('<path d="M19 6v12l-9-6zM6 6v12"/>'),
  captions: ds('<rect x="3" y="5" width="18" height="14" rx="3"/><path d="M7 11h4M13 11h4M7 15h7M16 15h1"/>'),
  check: ds('<path d="M5 12.5l4.5 4.5L19 7.5"/>'),
  chat: ds('<path d="M5 5h14a2 2 0 012 2v8a2 2 0 01-2 2h-7l-5 4v-4H5a2 2 0 01-2-2V7a2 2 0 012-2z"/>'),
  chev: ds('<path d="M8 10l4 4 4-4"/>'),
  close: ds('<path d="M6 6l12 12M18 6L6 18"/>'),
  copy: ds('<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 00-2-2H6a2 2 0 00-2 2v8a2 2 0 002 2h2"/>'),
  export: ds('<path d="M12 15V4M7.5 8.5L12 4l4.5 4.5"/><path d="M5 13v5a2 2 0 002 2h10a2 2 0 002-2v-5"/>'),
  eye: ds('<path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z"/><circle cx="12" cy="12" r="2.5"/>'),
  folder: ds('<path d="M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2z"/>'),
  fwd: ds('<path d="M5 6v12l9-6zM18 6v12"/>'),
  globe: ds('<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c3 3.5 3 14.5 0 18M12 3c-3 3.5-3 14.5 0 18"/>'),
  help: ds('<circle cx="12" cy="12" r="9"/><path d="M9.5 9.5a2.5 2.5 0 114 2c-1 .6-1.5 1.2-1.5 2.5M12 17h.01"/>'),
  link2: ds('<path d="M10 14a4 4 0 005.7 0l3-3a4 4 0 00-5.7-5.7l-1 1"/><path d="M14 10a4 4 0 00-5.7 0l-3 3a4 4 0 005.7 5.7l1-1"/>'),
  lock: ds('<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 018 0v3"/>'),
  magnet: ds('<path d="M6 4v8a6 6 0 0012 0V4M6 8h4M14 8h4"/>'),
  max: ds('<rect x="5" y="5" width="14" height="14" rx="1.5"/>'),
  media: ds('<rect x="3" y="5" width="18" height="14" rx="3"/><path d="M10 9.5v5l4.5-2.5z"/>'),
  min: ds('<path d="M5 12h14"/>'),
  music: ds('<path d="M9 18V6l11-2v12"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="17.5" cy="16" r="2.5"/>'),
  note: ds('<path d="M5 4h14v11l-5 5H5z"/><path d="M14 20v-5h5"/>'),
  pause: ds('<path d="M8 5v14M16 5v14"/>'),
  phone: ds('<rect x="7" y="2.5" width="10" height="19" rx="2.5"/><path d="M11 18.5h2"/>'),
  pin: ds('<path d="M12 21s-6-5.5-6-11a6 6 0 0112 0c0 5.5-6 11-6 11z"/><circle cx="12" cy="10" r="2.2"/>'),
  play: ds('<path d="M8 5.5v13l10.5-6.5z" fill="currentColor" stroke="none"/>'),
  plus: ds('<path d="M12 5v14M5 12h14"/>'),
  redo: ds('<path d="M15 7l5 5-5 5"/><path d="M20 12H10a6 6 0 000 12h2" transform="translate(0 -6)"/>'),
  settings: ds('<circle cx="12" cy="12" r="3"/><path d="M12 2.5v3M12 18.5v3M2.5 12h3M18.5 12h3M5.3 5.3l2.1 2.1M16.6 16.6l2.1 2.1M5.3 18.7l2.1-2.1M16.6 7.4l2.1-2.1"/>'),
  shapes: ds('<circle cx="8" cy="8" r="4"/><rect x="12" y="12" width="8" height="8" rx="2"/>'),
  split: ds('<circle cx="6" cy="7" r="2.5"/><circle cx="6" cy="17" r="2.5"/><path d="M8 8.5L20 17M8 15.5L20 7"/>'),
  text: ds('<path d="M5 7V5h14v2M12 5v14M9 19h6"/>'),
  trash: ds('<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/>'),
  undo: ds('<path d="M9 7L4 12l5 5"/><path d="M4 12h10a6 6 0 010 12h-2" transform="translate(0 -6)"/>'),
  upload: ds('<path d="M12 16V5M7.5 9.5L12 5l4.5 4.5"/><path d="M4 16v2a2 2 0 002 2h12a2 2 0 002-2v-2"/>'),
  volume: ds('<path d="M4 9h4l5-4v14l-5-4H4z"/><path d="M16.5 9a4 4 0 010 6"/>'),
  zoomin: ds('<circle cx="11" cy="11" r="6.5"/><path d="M16 16l4 4M8.5 11h5M11 8.5v5"/>'),
  zoomout: ds('<circle cx="11" cy="11" r="6.5"/><path d="M16 16l4 4M8.5 11h5"/>'),
  // Legacy drawings kept for call sites the design system does not cover.
  ripple: legacy('M2 8h4M10 8h4M6 5v6M10 5v6'),
  eyeOff: legacy('M2 2l12 12M6.5 4A7 7 0 0 1 8 3.5C12 3.5 14.5 8 14.5 8a12 12 0 0 1-2 2.6M9.9 9.9A2 2 0 0 1 6.1 6.1M4 5.4A12 12 0 0 0 1.5 8S4 12.5 8 12.5a6.6 6.6 0 0 0 2.8-.6'),
  unlock: legacy('M4.5 7.5h7v6h-7zM6 7.5V5.5a2 2 0 0 1 3.9-.6'),
  mute: legacy('M2.5 6h2.5l3-2.5v9L5 10H2.5zM11 6l3 4M14 6l-3 4'),
  scissors: legacy('M5 5.5a1.75 1.75 0 1 0 0-.1M5 10.6a1.75 1.75 0 1 0 0-.1M6.5 6.2L13 11M6.5 9.8L13 5'),
  diamond: legacy('M8 2.5L13.5 8 8 13.5 2.5 8z'),
  wand: legacy('M3 13l7-7M10 3v2M13 6h-2M12.5 3.5l-1.5 1.5'),
  film: legacy('M2 3h12v10H2zM5 3v10M11 3v10M2 6h3M2 10h3M11 6h3M11 10h3'),
  agent: legacy('M8 2v2M4.5 5.5h7v6h-7zM6.5 8h.01M9.5 8h.01M3 8v2M13 8v2'),
  // the key in Settings › AI-assistent, as drawn on canvas R3-01 (not yet in design/lynk-motion/icons)
  key: ds('<circle cx="8" cy="15" r="4"/><path d="M11 12l8-8M16 7l2 2M14 9l2 2"/>'),
  // a status that needs her attention (Settings › AI-assistent)
  alert: ds('<circle cx="12" cy="12" r="9"/><path d="M12 7.5v5.5M12 16.5h.01"/>'),
  // send a message to the assistant (Beginnen, the chat), as drawn on canvas R3-02 (not yet in design/lynk-motion/icons)
  send: ds('<path d="M12 19V5M6 11l6-6 6 6"/>'),
  stop: ds('<rect x="7" y="7" width="10" height="10" rx="2" fill="currentColor" stroke="none"/>'),
  stepBack: legacy('M10 4L6 8l4 4'),
  stepFwd: legacy('M6 4l4 4-4 4'),
};

// Aliases that point at design system drawings.
ICONS.zoomIn = ICONS.zoomin!;
ICONS.zoomOut = ICONS.zoomout!;
ICONS.start = ICONS.back!;
ICONS.end = ICONS.fwd!;

export function Icon({ name, size = 16, title }: { name: string; size?: number; title?: string }) {
  const def = ICONS[name];
  return (
    <svg width={size} height={size} viewBox={def?.viewBox ?? '0 0 24 24'} aria-hidden={title ? undefined : true} role={title ? 'img' : undefined}
      fill="none" stroke="currentColor" strokeWidth={def?.strokeWidth ?? 1.75} strokeLinecap="round" strokeLinejoin="round">
      {title && <title>{title}</title>}
      {def && <g dangerouslySetInnerHTML={{ __html: def.markup }} />}
    </svg>
  );
}
