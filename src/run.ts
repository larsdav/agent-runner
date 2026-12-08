// A run's record and the rules for when it goes wrong: what the sandbox keeps between alarms, which errors are tried
// again, and what the issue is told. Kept apart from src/sandbox.ts, which needs the Workers runtime.
import type { Trigger } from './github.ts';
import { say } from './words.ts';

export interface Job {
  name: string; trigger: Trigger; branch: string; onPull: boolean;
  phase: 'queued' | 'running' | 'pushing' | 'done';
  queuedAt: number; startedAt?: number; endedAt?: number;
  /** The branch the work starts from and the pull request goes into: the factory's deploy branch, else GitHub's default. */
  base?: string; baseSha?: string; checked?: boolean; pushed?: boolean; ended?: string;
  /** Once Claude Code has finished: what it said and cost, the new commits, and when the push began. */
  summary?: string; costUsd?: number | null; commits?: string[]; pushStartedAt?: number;
  /** Errors reading the container while waiting, tried again (MAX_MISSES) before the run is given up. */
  misses?: number;
}

/** A command that failed: `what` is logged, `detail` (its stderr) goes only to the issue comment. */
export class RunError extends Error {
  readonly detail: string;
  constructor(what: string, detail: string) { super(what); this.detail = detail; }
}

/** Setting up must be done well inside an alarm's 15 minutes; one still queued after this hung, and is reported. */
export const SETUP_MS = 20 * 60_000;
export const MAX_MISSES = 3;
/** A push (with its check) still going after this is given up and reported. */
export const PUSH_MS = 20 * 60_000;

export const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * While waiting on Claude Code or the push, a passing error reading the container is tried again a few times. A failed
 * command (RunError) is not passing, and nothing is tried again once the push went through.
 */
export const mayRetry = (job: Job, e: unknown) =>
  (job.phase === 'running' || job.phase === 'pushing') && job.pushed !== true && !(e instanceof RunError) && (job.misses ?? 0) < MAX_MISSES;

const doing = { queued: 'setting up', running: 'finishing', pushing: 'pushing', done: 'finishing' } as const;

/** What the issue is told when the run fails: after the push, that the pull request could not be opened. */
export function failureReport(job: Job, e: unknown): string {
  const said = e instanceof RunError ? `${e.message}: ${e.detail}` : message(e);
  if (job.pushed === true) return say.prFailed(job.branch, said, null);
  return say.failed(`The runner failed while ${doing[job.phase]}: ${said}`, job.costUsd ?? null);
}
