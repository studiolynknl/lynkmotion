import { useEffect, useState } from 'react';
import { create } from 'zustand';

export type MotionPreference = 'system' | 'on' | 'off';

const KEY = 'lynk.motion';
const QUERY = '(prefers-reduced-motion: reduce)';

/** Pure resolver. 'on' means calm motion (reduced) is switched on. */
export function resolveReducedMotion(pref: MotionPreference, systemReduces: boolean): boolean {
  if (pref === 'on') return true;
  if (pref === 'off') return false;
  return systemReduces;
}

function readPreference(): MotionPreference {
  try {
    const v = globalThis.localStorage?.getItem(KEY);
    if (v === 'system' || v === 'on' || v === 'off') return v;
  } catch { /* storage unavailable */ }
  return 'system';
}

const useMotionStore = create<{ pref: MotionPreference }>(() => ({ pref: readPreference() }));

export function getMotionPreference(): MotionPreference { return useMotionStore.getState().pref; }

export function setMotionPreference(pref: MotionPreference): void {
  try { globalThis.localStorage?.setItem(KEY, pref); } catch { /* storage unavailable */ }
  useMotionStore.setState({ pref });
}

function systemReduces(): boolean {
  if (typeof globalThis.matchMedia !== 'function') return false;
  try { return globalThis.matchMedia(QUERY).matches; } catch { return false; }
}

export function prefersReducedMotion(): boolean {
  return resolveReducedMotion(getMotionPreference(), systemReduces());
}

export function useReducedMotion(): boolean {
  const pref = useMotionStore((s) => s.pref);
  const [system, setSystem] = useState(systemReduces);
  useEffect(() => {
    if (typeof globalThis.matchMedia !== 'function') return;
    const mq = globalThis.matchMedia(QUERY);
    const on = () => setSystem(mq.matches);
    on();
    mq.addEventListener?.('change', on);
    return () => mq.removeEventListener?.('change', on);
  }, []);
  return resolveReducedMotion(pref, system);
}
