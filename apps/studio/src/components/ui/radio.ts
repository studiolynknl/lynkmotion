import type { KeyboardEvent } from 'react';

/**
 * Arrow keys in a radio group: Left/Up choose the previous option, Right/Down the next (wrapping),
 * Home and End the first and last. The caller selects the option and moves focus to it.
 */
export function radioKey(e: KeyboardEvent, index: number, count: number, choose: (i: number) => void) {
  let next: number | null = null;
  if (e.key === 'ArrowRight' || e.key === 'ArrowDown') next = (index + 1) % count;
  else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') next = (index - 1 + count) % count;
  else if (e.key === 'Home') next = 0;
  else if (e.key === 'End') next = count - 1;
  if (next === null) return;
  e.preventDefault();
  choose(next);
  const group = (e.currentTarget as HTMLElement).closest('[role=radiogroup]');
  group?.querySelectorAll<HTMLElement>('[role=radio]')[next]?.focus();
}
