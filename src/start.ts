// What the webhook does with a request to work: 👀 on the comment, the pull request check, the day's runs, then the run
// is queued in its branch's sandbox. Kept apart from src/index.ts so it can be tested without the Workers runtime.
import { branchFor, prBranch, sandboxName, type Trigger } from './github.ts';
import { comment, gh, react, repoToken, type AppCreds, type Io } from './githubapi.ts';
import { chicagoDay, limits } from './limits.ts';
import { say } from './words.ts';
import type { Job } from './run.ts';

/** What start needs from the Worker; `f` and `now` (Io) only from tests. */
export interface StartDeps extends AppCreds, Io {
  MAX_RUNS_PER_DAY?: string; RUN_MINUTES?: string; MAX_USD_PER_RUN?: string;
  ledger: { firstTime(delivery: string, day: string): Promise<boolean> | boolean; take(day: string, max: number): Promise<boolean> | boolean; giveBack(day: string): Promise<void> | void };
  sandbox: (name: string) => { begin(job: Pick<Job, 'name' | 'trigger' | 'branch' | 'onPull'>): Promise<'queued' | 'busy'> };
}

export async function start(d: StartDeps, t: Trigger, delivery: string): Promise<string> {
  const day = chicagoDay(d.now ?? Date.now()), lim = limits(d);
  if (!(await d.ledger.firstTime(delivery, day))) return 'seen'; // GitHub sent this one again
  const by = { token: await repoToken(d, t, 'worker'), f: d.f };
  await react(by, t, 'eyes').catch(() => undefined);
  const reply = (text: string) => comment(by, t, text);

  let branch = branchFor(t.number);
  if (t.isPull) {
    const ours = prBranch(await gh<Parameters<typeof prBranch>[0]>(by, { method: 'GET', path: `/repos/${t.fullName}/pulls/${t.number}` }), t.fullName);
    if (ours === null) { await reply(say.notOurs()); return 'not ours'; }
    branch = ours;
  }
  if (!(await d.ledger.take(day, lim.runsPerDay))) { await reply(say.limit(lim.runsPerDay)); return 'limit'; }
  const name = sandboxName(t.fullName, branch);
  let queued: 'queued' | 'busy';
  try {
    queued = await d.sandbox(name).begin({ name, trigger: t, branch, onPull: t.isPull });
  } catch (e) {
    await d.ledger.giveBack(day);
    await reply(say.failed(`The run could not be queued: ${e instanceof Error ? e.message : String(e)}`, null));
    throw e;
  }
  if (queued === 'busy') { await d.ledger.giveBack(day); await reply(say.busy()); return 'busy'; }
  await reply(say.started(branch));
  return 'queued';
}
