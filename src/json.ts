// Reading JSON that comes from outside (GitHub's webhook and API, Claude Code's events): field by field, never trusted
// to have the shape its sender documents.
export type Obj = Record<string, unknown>;

export const isObj = (x: unknown): x is Obj => typeof x === 'object' && x !== null;

/** One field of a parsed JSON object (or of something that is not one: undefined). */
export const field = (o: unknown, key: string): unknown => (isObj(o) ? o[key] : undefined);

/** A field as text: a string as it is, a number or true/false written out, anything else the fallback. */
export function text(x: unknown, fallback: string): string {
  if (typeof x === 'string') return x;
  return typeof x === 'number' || typeof x === 'boolean' ? String(x) : fallback;
}
