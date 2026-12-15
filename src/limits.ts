// The runner's limits, read from wrangler.jsonc's vars: runs a day, minutes and dollars a run, the gate's reviews a day,
// and the day they count in.

/** The Chicago date, YYYY-MM-DD: runs a day count by David's day, not UTC's. */
export const chicagoDay = (now: number) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);

/** A whole number from a var, between min and max; the default when it is missing or not a number. */
export function intVar(v: string | undefined, def: number, [min, max]: readonly [number, number]): number {
  const n = Number(v);
  return v !== undefined && v.trim() !== '' && Number.isInteger(n) ? Math.min(max, Math.max(min, n)) : def;
}
/** Dollars a run may spend on the model (Claude Code's --max-budget-usd), as it wants them: "10" or "2.5". */
export function usdVar(v: string | undefined, def: number): string {
  const n = Number(v);
  return String(v !== undefined && Number.isFinite(n) && n > 0 && n <= 100 ? n : def);
}

export const limits = (env: { MAX_RUNS_PER_DAY?: string; RUN_MINUTES?: string; MAX_USD_PER_RUN?: string; MAX_REVIEWS_PER_DAY?: string }) => ({
  runsPerDay: intVar(env.MAX_RUNS_PER_DAY, 10, [1, 100]),
  runMinutes: intVar(env.RUN_MINUTES, 45, [5, 300]),
  usdPerRun: usdVar(env.MAX_USD_PER_RUN, 10),
  reviewsPerDay: intVar(env.MAX_REVIEWS_PER_DAY, 40, [1, 500]),
});

// ---- the ledger's rules (src/ledger.ts keeps them in one Durable Object's storage) ----

/** The part of a Durable Object's synchronous storage the ledger uses. What it holds is read back as unknown. */
export interface Kv {
  get(key: string): unknown; put(key: string, value: unknown): void; delete(key: string): boolean;
  list(o?: { prefix?: string }): Iterable<[string, unknown]>;
}
const SEEN_DAYS = 3;

/** False when GitHub sent this delivery before (it redelivers on a slow answer). Forgets what is older than 3 days. */
export function firstTime(kv: Kv, delivery: string, day: string): boolean {
  if (delivery === '') return true;
  if (kv.get(`seen:${delivery}`) !== undefined) return false;
  kv.put(`seen:${delivery}`, day);
  const cutoff = new Date(Date.parse(day) - SEEN_DAYS * 86_400_000).toISOString().slice(0, 10);
  const byDay = (prefix: string) => [...kv.list({ prefix })].filter(([k]) => k.slice(prefix.length) < cutoff).map(([k]) => k);
  const old = [...kv.list({ prefix: 'seen:' })].filter(([, v]) => typeof v === 'string' && v < cutoff).map(([k]) => k)
    .concat(byDay('runs:'), byDay('reviews:'));
  for (const k of old) kv.delete(k); // collected first: no deleting under a running list
  return true;
}
/** Takes one of what a key counts, up to max; false when they are all used. */
function count(kv: Kv, key: string, max: number): boolean {
  const n = Number(kv.get(key) ?? 0);
  if (n >= max) return false;
  kv.put(key, n + 1);
  return true;
}
/** Takes one of the day's runs; false when they are all used. */
export const take = (kv: Kv, day: string, max: number) => count(kv, `runs:${day}`, max);
/** Takes one of the day's gate reviews (model calls), counted apart from runs; false when they are all used. */
export const takeReview = (kv: Kv, day: string, max: number) => count(kv, `reviews:${day}`, max);
/** Gives a run back when it never started. */
export function giveBack(kv: Kv, day: string): void {
  const n = Number(kv.get(`runs:${day}`) ?? 0);
  if (n > 0) kv.put(`runs:${day}`, n - 1);
}
