import { clipEnd } from '@lynkmotion/core';
import { playhead } from './playhead.ts';
import { snapToFrame, useStudio } from './store.ts';

function isTyping(e: KeyboardEvent) {
  const t = e.target as HTMLElement | null;
  return !!t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable);
}

/** Editor shortcuts (spec §12): space, J/K/L, ←/→, S, ⌫/⇧⌫, ⌘Z/⇧⌘Z, ⌘D, +/−, Home/End. */
export function installShortcuts(): () => void {
  let shuttle = 0;
  const onKey = (e: KeyboardEvent) => {
    if (isTyping(e)) return;
    const s = useStudio.getState();
    const p = s.project;
    // Only the editor has shortcuts: not while Claude works or during the handover.
    if (!p || s.exportOpen || s.dialog || s.stage !== 'editing') return;
    const fps = p.settings.fps;
    // While playing, the store's time is where playback started; the playhead is now.
    const now = playhead.get();
    const mod = e.metaKey || e.ctrlKey;
    const k = e.key;
    if (mod && k.toLowerCase() === 'z') { e.preventDefault(); void (e.shiftKey ? s.redo() : s.undo()); return; }
    if (mod && k.toLowerCase() === 'y') { e.preventDefault(); void s.redo(); return; }
    if (mod && k.toLowerCase() === 'd') {
      e.preventDefault();
      if (s.selection.length) void s.apply(s.selection.map((id) => ({ op: 'clip.duplicate', id })));
      return;
    }
    if (mod && k.toLowerCase() === 'a') {
      e.preventDefault();
      s.select(p.tracks.flatMap((t) => t.clips.map((c) => c.id)));
      return;
    }
    if (mod) return;
    switch (k) {
      case ' ': e.preventDefault(); s.togglePlay(); break;
      case 'k': case 'K': s.setPlaying(false); shuttle = 0; break;
      case 'l': case 'L':
        if (s.playing) shuttle++;
        else s.setPlaying(true);
        break;
      case 'j': case 'J': s.setPlaying(false); s.setTime(snapToFrame(now - 1)); break;
      case 'ArrowLeft': e.preventDefault(); s.setPlaying(false); s.setTime(snapToFrame(now - (e.shiftKey ? 1 : 1 / fps))); break;
      case 'ArrowRight': e.preventDefault(); s.setPlaying(false); s.setTime(snapToFrame(now + (e.shiftKey ? 1 : 1 / fps))); break;
      case 'Home': s.setTime(0); break;
      case 'End': s.setTime(Math.max(0, ...p.tracks.flatMap((t) => t.clips.map(clipEnd)))); break;
      case 's': case 'S': {
        const t = now;
        const ids = (s.selection.length ? s.selection : p.tracks.flatMap((tr) => tr.clips.map((c) => c.id)));
        const ops = p.tracks.flatMap((tr) => tr.clips).filter((c) => ids.includes(c.id) && c.start < t - 1e-6 && clipEnd(c) > t + 1e-6).map((c) => ({ op: 'clip.split', id: c.id, at: t }));
        if (ops.length) void s.apply(ops);
        break;
      }
      case 'Backspace': case 'Delete':
        if (s.selection.length) {
          e.preventDefault();
          void s.apply(s.selection.map((id) => ({ op: 'clip.remove', id, ripple: e.shiftKey || s.ripple })));
        }
        break;
      // One Escape closes an open tool panel; the next clears the selection.
      case 'Escape': if (s.railTool) s.set({ railTool: null }); else s.select([]); break;
      case '+': case '=': s.setZoom(s.zoom * 1.4); break;
      case '-': case '_': s.setZoom(s.zoom / 1.4); break;
      case 'm': case 'M': void s.apply([{ op: 'marker.add', t: now }]); break;
    }
    void shuttle;
  };
  window.addEventListener('keydown', onKey);
  return () => window.removeEventListener('keydown', onKey);
}
