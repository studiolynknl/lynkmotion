import type { z } from 'zod';

export interface UnknownKey {
  /** Dotted path of the unexpected key, e.g. "style.fontsize". */
  path: string;
  key: string;
  /** The keys that are allowed at that level. */
  allowed: string[];
}

type Def = { type: string; [k: string]: unknown };
const defOf = (s: z.ZodType) => (s as unknown as { _zod: { def: Def } })._zod.def;
const join = (path: string, key: string | number) => (path ? `${path}.${key}` : String(key));

/**
 * Find the first key in `value` that `schema` does not declare. zod objects strip unknown keys
 * silently, so a misspelled field ("fontsize", "duraton") would otherwise just do nothing.
 * Records and catch-all objects accept any key and are not checked.
 */
export function findUnknownKey(schema: z.ZodType, value: unknown, path = ''): UnknownKey | null {
  const def = defOf(schema);
  switch (def.type) {
    case 'optional': case 'nullable': case 'default': case 'prefault': case 'nonoptional': case 'readonly': case 'catch':
      return findUnknownKey(def.innerType as z.ZodType, value, path);
    case 'pipe':
      return findUnknownKey(def.in as z.ZodType, value, path);
    case 'lazy':
      return findUnknownKey((def.getter as () => z.ZodType)(), value, path);
    case 'object': {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
      const shape = def.shape as Record<string, z.ZodType>;
      const catchall = def.catchall as z.ZodType | undefined;
      for (const [k, v] of Object.entries(value)) {
        if (!Object.hasOwn(shape, k)) {
          if (catchall && defOf(catchall).type !== 'never') continue;
          return { path: join(path, k), key: k, allowed: Object.keys(shape) };
        }
        const r = findUnknownKey(shape[k], v, join(path, k));
        if (r) return r;
      }
      return null;
    }
    case 'array': {
      if (!Array.isArray(value)) return null;
      for (let i = 0; i < value.length; i++) {
        const r = findUnknownKey(def.element as z.ZodType, value[i], join(path, i));
        if (r) return r;
      }
      return null;
    }
    case 'union': {
      // Check against the options the value actually matches (for a discriminated union: its type).
      let first: UnknownKey | null = null;
      for (const option of def.options as z.ZodType[]) {
        if (!option.safeParse(value).success) continue;
        const r = findUnknownKey(option, value, path);
        if (!r) return null;
        first ??= r;
      }
      return first;
    }
    default:
      return null;
  }
}
