// The runner's limits, read from wrangler.jsonc's vars: runs a day, minutes and dollars a run, and the day they count in.

/** The Chicago date, YYYY-MM-DD: runs a day count by David's day, not UTC's. */
export const chicagoDay = (now: number) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);

/** A whole number from a var, between min and max; the default when it is missing or not a number. */
export function intVar(v: string | undefined, def: number, min: number, max: number): number {
  const n = Number(v);
  return v != null && v.trim() !== '' && Number.isInteger(n) ? Math.min(max, Math.max(min, n)) : def;
}
/** Dollars a run may spend on the model (Claude Code's --max-budget-usd), as it wants them: "10" or "2.5". */
export function usdVar(v: string | undefined, def: number): string {
  const n = Number(v);
  return String(v != null && Number.isFinite(n) && n > 0 && n <= 100 ? n : def);
}

export const limits = (env: { MAX_RUNS_PER_DAY?: string; RUN_MINUTES?: string; MAX_USD_PER_RUN?: string }) => ({
  runsPerDay: intVar(env.MAX_RUNS_PER_DAY, 10, 1, 100),
  runMinutes: intVar(env.RUN_MINUTES, 45, 5, 300),
  usdPerRun: usdVar(env.MAX_USD_PER_RUN, 10),
});
