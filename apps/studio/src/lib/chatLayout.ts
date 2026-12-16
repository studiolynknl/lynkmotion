/**
 * Where the chat panel goes in the editor (round 3 section 4, R3-05A): a glass panel between the tool rail
 * and the stage, 360 px wide. Below the designed 1440 px window, and for projects of 4:5 or wider, it
 * narrows to 320 px. When the stage next to it and the inspector would be narrower than MIN_STAGE_WIDTH,
 * it floats over the stage instead, so the video, rail, inspector and timeline keep their size.
 */
import { useSyncExternalStore } from 'react';
import { cssVar } from './cssVar.ts';

/** The narrowest stage the editor squeezes her video into: its own tools need about this much. */
export const MIN_STAGE_WIDTH = 560;
/** The window the editor was designed at: below it the panel narrows. */
export const DESIGN_WIDTH = 1440;

export interface ChatLayoutSizes { rail: number; inspector: number; gap: number; wide: number; narrow: number }
/** The size tokens the layout uses, as tokens.css has them. */
export const CHAT_LAYOUT_SIZES: ChatLayoutSizes = { rail: 84, inspector: 320, gap: 12, wide: 360, narrow: 320 };

/** The sizes from tokens.css on the page (the defaults where a token cannot be read). */
export function chatLayoutSizes(): ChatLayoutSizes {
  const px = (name: string, fallback: number) => {
    const v = parseFloat(cssVar(name));
    return Number.isFinite(v) ? v : fallback;
  };
  const d = CHAT_LAYOUT_SIZES;
  return {
    rail: px('--rail-width', d.rail), inspector: px('--inspector-width', d.inspector), gap: px('--space-3', d.gap),
    wide: px('--chat-width', d.wide), narrow: px('--chat-width-narrow', d.narrow),
  };
}

export interface ChatLayout { width: number; narrow: boolean; floating: boolean }

/** `aspect` is the project's width over height (9:16 is 0.5625, 4:5 is 0.8). */
export function chatLayout(windowWidth: number, aspect: number, t: ChatLayoutSizes = CHAT_LAYOUT_SIZES): ChatLayout {
  const narrow = windowWidth < DESIGN_WIDTH || aspect >= 0.8 - 1e-3;
  const width = narrow ? t.narrow : t.wide;
  // the workspace's padding on both sides, and the gaps between rail, chat, stage and inspector
  const stage = windowWidth - 2 * t.gap - 3 * t.gap - t.rail - width - t.inspector;
  return { width, narrow, floating: stage < MIN_STAGE_WIDTH };
}

const subscribe = (cb: () => void) => {
  window.addEventListener('resize', cb);
  return () => window.removeEventListener('resize', cb);
};

/** The window's width, following resizes. */
export function useWindowWidth(): number {
  return useSyncExternalStore(subscribe, () => window.innerWidth, () => DESIGN_WIDTH);
}

/** The chat panel's layout for this window and project. */
export function useChatLayout(aspect: number): ChatLayout {
  return chatLayout(useWindowWidth(), aspect, chatLayoutSizes());
}
