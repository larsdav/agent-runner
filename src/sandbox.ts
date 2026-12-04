// One sandbox per issue: a Durable Object with a Container. It clones the repository, runs Claude Code on the request in
// the background, then pushes the branch and opens the pull request, driven by its alarm (queued, running, done).
// Based on Cloudflare's coding-agent runner (cloudflare/sandbox-sdk examples/coding-agents/runner).
import { DurableObject } from 'cloudflare:workers';
import { Files, SandboxFileError } from '@cloudflare/sandbox';
import type { Env } from './env.ts';
import { baseCandidates, chooseBase, type Trigger } from './github.ts';
import { comment, gh, repoToken } from './githubapi.ts';
import { limits } from './limits.ts';
import { buildPrompt, prBody, readOutcome, say, type Outcome } from './words.ts';

const REPO = '/workspace/repo';
const TASK = '/workspace/task'; // outside the repository, so the agent's log is never committed
const EVENTS = `${TASK}/events.jsonl`, STDERR = `${TASK}/stderr.log`, EXIT = `${TASK}/exit-code`, PID = `${TASK}/pid`;
const PUSH_LOG = `${TASK}/push.log`, PUSH_EXIT = `${TASK}/push-exit`;
const CHECK_EVERY_MS = 60_000; // a running process does not keep a Container awake; requests do
const INACTIVITY_MS = 30 * 60_000;
const CA = '/etc/cloudflare/certs/cloudflare-containers-ca.crt';
// exec() does not inherit start()'s environment: every command gets these.
const BASE_ENV = {
  PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', HOME: '/root',
  NODE_EXTRA_CA_CERTS: CA, GIT_SSL_CAINFO: CA, CURL_CA_BUNDLE: CA, SSL_CERT_FILE: CA,
  GIT_TERMINAL_PROMPT: '0', npm_config_audit: 'false', npm_config_fund: 'false', npm_config_update_notifier: 'false',
};
// The agent's output goes to files, so it keeps running after the request that started it has ended.
const TASK_SCRIPT = `"$@" >${EVENTS} 2>${STDERR}
printf '%s\\n' "$?" >${EXIT}.tmp && mv ${EXIT}.tmp ${EXIT}`;
// The push runs .agents/check.sh in its pre-push hook, which can outlast an alarm: it runs in the background too.
const PUSH_SCRIPT = `git push origin "$1" >${PUSH_LOG} 2>&1
printf '%s\\n' "$?" >${PUSH_EXIT}.tmp && mv ${PUSH_EXIT}.tmp ${PUSH_EXIT}`;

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
class RunError extends Error {
  readonly detail: string;
  constructor(what: string, detail: string) { super(what); this.detail = detail; }
}
/** Setting up must be done well inside an alarm's 15 minutes; one still queued after this hung, and is reported. */
const SETUP_MS = 20 * 60_000;
const MAX_MISSES = 3;
/** A push (with its check) still going after this is given up and reported. */
const PUSH_MS = 20 * 60_000;
interface Run { exitCode: number; stdout: string; stderr: string }
const tail = (s: string, n = 3000) => (s.length > n ? '…' + s.slice(-n) : s);
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export class AgentSandbox extends DurableObject<Env> {
  readonly #container: Container;
  readonly #files: Files;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    if (!ctx.container) throw new Error('Container attachment is unavailable');
    this.#container = ctx.container;
    this.#files = new Files(this.#container);
    // each instance sets its own timeout; it is not inherited
    if (this.#container.running) void ctx.blockConcurrencyWhile(() => this.#container.setInactivityTimeout(INACTIVITY_MS));
  }

  /** Queues a run, unless one is already going here. The alarm does the work, so the webhook is answered at once. */
  async begin(job: Omit<Job, 'phase' | 'queuedAt'>): Promise<'queued' | 'busy'> {
    const cur = this.#job();
    const stale = (limits(this.env).runMinutes + 30) * 60_000; // a run that never reported back stops blocking the next
    if (cur && cur.phase !== 'done' && Date.now() - (cur.startedAt ?? cur.queuedAt) < stale) return 'busy';
    this.#save({ ...job, phase: 'queued', queuedAt: Date.now() });
    await this.ctx.storage.setAlarm(Date.now());
    return 'queued';
  }

  /** The last run here, for the logs. */
  last(): Job | undefined { return this.#job(); }

  async alarm(): Promise<void> {
    const job = this.#job();
    if (!job || job.phase === 'done') return;
    try {
      // an alarm that ran out of time is tried again by the runtime; a setup that keeps hanging is given up here
      if (job.phase === 'queued' && Date.now() - job.queuedAt > SETUP_MS) return this.#end(job, say.failed('Setting up the sandbox took too long.', null));
      if (job.phase === 'queued') await this.#prepare(job);
      else if (job.phase === 'running') await this.#watch(job);
      else await this.#watchPush(job);
    } catch (e) {
      // logged by phase and what failed only: never a token, the issue, git's output or the agent's
      console.error({ event: 'run.failed', sandbox: job.name, phase: job.phase, error: message(e) });
      // while waiting on Claude Code or the push, a passing error reading the container is tried again a few times
      const waiting = this.#job() ?? job;
      if ((waiting.phase === 'running' || waiting.phase === 'pushing') && !waiting.pushed && !(e instanceof RunError) && (waiting.misses ?? 0) < MAX_MISSES) {
        this.#save({ ...waiting, misses: (waiting.misses ?? 0) + 1 });
        await this.ctx.storage.setAlarm(Date.now() + CHECK_EVERY_MS);
        return;
      }
      const said = e instanceof RunError ? `${e.message}: ${e.detail}` : message(e);
      const now = this.#job() ?? job;
      await this.#end(now, now.pushed
        ? say.prFailed(now.branch, said, null)
        : say.failed(`The runner failed while ${now.phase === 'queued' ? 'setting up' : now.phase === 'pushing' ? 'pushing' : 'finishing'}: ${said}`, now.costUsd ?? null));
    }
  }

  // ---- queued: a fresh container, the clone, the branch, then Claude Code in the background ----

  async #prepare(job: Job): Promise<void> {
    const t = job.trigger, lim = limits(this.env);
    const anthropic = await this.env.AI.gateway(this.env.AI_GATEWAY_ID).getUrl('anthropic');
    const gateway = anthropic.replace(/\/anthropic\/?$/, '');
    if (this.#container.running) await this.#container.destroy(); // never reuse a disk from an earlier run
    this.#container.start({ image: this.#container.images.sandbox, instance: 'standard-1', enableInternet: false, labels: { sandbox: job.name } });
    const outbound = this.ctx.exports.Outbound({ props: { repo: t.fullName, branch: job.branch, installationId: t.installationId, gateway } });
    // intercepts last for this container's life, so they are installed on each start
    await this.#container.interceptAllOutboundHttp(outbound);
    await this.#container.interceptOutboundHttps('*', outbound);
    await this.#container.setInactivityTimeout(INACTIVITY_MS);

    await this.#must(['git', 'clone', '--no-tags', '--', `https://github.com/${t.fullName}.git`, REPO], '/workspace', 'git clone');
    // the base: the factory's deploy branch (GitHub's default branch can be another, older one), else the default
    const remotes = (await this.#must(['git', 'for-each-ref', '--format=%(refname:lstrip=3)', 'refs/remotes/origin'], REPO, 'git for-each-ref')).stdout.split('\n').filter((b) => b && b !== 'HEAD');
    const fileOn: Record<string, string | null> = {};
    for (const b of baseCandidates(t.defaultBranch).filter((b) => remotes.includes(b))) {
      const r = await this.#run(['git', 'show', `refs/remotes/origin/${b}:.agents/protected-branches`]);
      fileOn[b] = r.exitCode === 0 ? r.stdout : null;
    }
    job.base = chooseBase(t.defaultBranch, remotes, fileOn);
    // the run's branch: carry on with it when it exists (a second request, or its pull request), else start it from the base
    const exists = (await this.#run(['git', 'rev-parse', '--verify', '--quiet', `refs/remotes/origin/${job.branch}`])).exitCode === 0;
    if (!exists && job.onPull) throw new RunError(`the branch ${job.branch} is gone`, '');
    await this.#must(['git', 'checkout', '-B', job.branch, `origin/${exists ? job.branch : job.base}`], REPO, 'git checkout');
    job.baseSha = (await this.#must(['git', 'rev-parse', 'HEAD'], REPO, 'git rev-parse')).stdout.trim();
    await this.#must(['git', 'config', 'user.name', this.env.GIT_NAME || 'agent-runner'], REPO, 'git config');
    await this.#must(['git', 'config', 'user.email', this.env.GIT_EMAIL || 'agent-runner@users.noreply.github.com'], REPO, 'git config');
    // the factory's hooks: commits are checked against frozen files, and a push runs .agents/check.sh first
    job.checked = (await this.#run(['/bin/sh', '-c', 'test -d .agents/git-hooks && test -f .agents/check.sh'])).exitCode === 0;
    if (job.checked) await this.#must(['git', 'config', 'core.hooksPath', '.agents/git-hooks'], REPO, 'git config');

    await this.#files.remove(TASK, { recursive: true, force: true });
    await this.#files.mkdir(TASK);
    const argv = ['claude', '--print', '--output-format', 'stream-json', '--verbose', '--dangerously-skip-permissions',
      '--no-session-persistence', '--model', this.env.MODEL, '--max-budget-usd', lim.usdPerRun, '--', buildPrompt(t, job.branch, job.onPull)];
    const task = await this.#container.exec(['/bin/sh', '-c', TASK_SCRIPT, 'agent', ...argv], {
      cwd: REPO, stdout: 'ignore', stderr: 'ignore',
      env: {
        ...BASE_ENV,
        ANTHROPIC_BASE_URL: anthropic,
        ANTHROPIC_API_KEY: 'provided-by-worker', // Claude Code wants one to start; src/outbound.ts drops it
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        IS_SANDBOX: '1', // the container runs as root, where skipping permissions needs this
      },
    });
    await this.#files.writeFile(PID, String(task.pid));
    this.#save({ ...job, phase: 'running', startedAt: Date.now() });
    await this.ctx.storage.setAlarm(Date.now() + CHECK_EVERY_MS);
    console.log({ event: 'run.started', sandbox: job.name });
  }

  // ---- running: checked each minute until it ends or runs out of time ----

  async #watch(job: Job): Promise<void> {
    if (!this.#container.running) return this.#end(job, say.failed('The sandbox stopped before Claude Code finished.', null));
    const exit = await this.#exitCode();
    if (exit == null) {
      const alive = (await this.#run(['/bin/sh', '-c', 'kill -0 "$(cat "$1")"', 'probe', PID], '/')).exitCode === 0;
      const late = alive ? null : await this.#exitCode(); // it can finish between the two reads
      if (alive) {
        const minutes = limits(this.env).runMinutes;
        if (Date.now() - (job.startedAt ?? 0) > minutes * 60_000) return this.#end(job, say.failed(`Stopped after ${minutes} minutes, the limit for one run (RUN_MINUTES).`, null));
        await this.ctx.storage.setAlarm(Date.now() + CHECK_EVERY_MS);
        return;
      }
      if (late == null) return this.#end(job, say.failed('Claude Code stopped without saying how it ended.', null));
      return this.#deliver(job, await this.#outcome(late));
    }
    return this.#deliver(job, await this.#outcome(exit));
  }

  async #outcome(exitCode: number): Promise<Outcome> {
    // only the end of each file: the event log holds every tool's output and can be large
    const events = (await this.#run(['tail', '-n', '20', EVENTS], '/')).stdout;
    const stderr = (await this.#run(['tail', '-c', '4000', STDERR], '/')).stdout;
    return readOutcome(events, exitCode, stderr);
  }

  // ---- done: commit what was left, push the branch, open or update the pull request, report, clean up ----

  async #deliver(job: Job, out: Outcome): Promise<void> {
    const t = job.trigger;
    if (!out.ok) return this.#end(job, say.failed(out.error, out.costUsd));
    if ((await this.#must(['git', 'status', '--porcelain'], REPO, 'git status')).stdout.trim()) {
      await this.#must(['git', 'add', '-A'], REPO, 'git add');
      const c = await this.#run(['git', 'commit', '-m', `Changes the agent left uncommitted (#${t.number})`]);
      if (c.exitCode !== 0) return this.#end(job, say.pushRefused(c.stderr + c.stdout, out.costUsd));
    }
    const log = await this.#must(['git', 'log', '--reverse', '--format=%s', `${job.baseSha}..HEAD`], REPO, 'git log');
    const commits = log.stdout.split('\n').map((s) => s.trim()).filter(Boolean);
    if (!commits.length) return this.#end(job, say.noChanges(out.summary, out.costUsd));
    // the pre-push hook runs .agents/check.sh: set again here, since the agent could have turned it off
    if (job.checked) await this.#must(['git', 'config', 'core.hooksPath', '.agents/git-hooks'], REPO, 'git config');
    // src/egress.ts lets the push write only this branch
    // saved first: an alarm cut off here is retried as "pushing" and waits, never starting a second push
    this.#save({ ...job, phase: 'pushing', summary: out.summary, costUsd: out.costUsd, commits, pushStartedAt: Date.now() });
    await this.#container.exec(['/bin/sh', '-c', PUSH_SCRIPT, 'push', `HEAD:refs/heads/${job.branch}`], { cwd: REPO, env: BASE_ENV, stdout: 'ignore', stderr: 'ignore' });
    await this.ctx.storage.setAlarm(Date.now() + 15_000);
  }

  // ---- pushing: checked until git push (and its check) ends, then the pull request ----

  async #watchPush(job: Job): Promise<void> {
    // an alarm cut off after the push was seen through is tried again: say what is known rather than opening twice
    if (job.pushed) return this.#end(job, `Pushed to \`${job.branch}\`; the runner stopped before it could say more. Look for its pull request.`);
    if (!this.#container.running) return this.#end(job, say.failed('The sandbox stopped while pushing.', job.costUsd ?? null));
    const exit = await this.#readNumber(PUSH_EXIT);
    if (exit == null) {
      if (Date.now() - (job.pushStartedAt ?? 0) > PUSH_MS) return this.#end(job, say.failed('The push (and its check) took more than 20 minutes.', job.costUsd ?? null));
      await this.ctx.storage.setAlarm(Date.now() + CHECK_EVERY_MS / 2);
      return;
    }
    if (exit !== 0) return this.#end(job, say.pushRefused((await this.#run(['tail', '-c', '4000', PUSH_LOG], '/')).stdout, job.costUsd ?? null));
    job = { ...job, pushed: true };
    this.#save(job);
    const t = job.trigger, commits = job.commits ?? [], summary = job.summary ?? '', usd = job.costUsd ?? null;
    try {
      const token = await repoToken(this.env, t.installationId, t.fullName, 'worker');
      if (job.onPull) return await this.#end(job, say.pushed(commits.length, job.branch, summary, usd));
      const open = await gh<{ html_url: string; number: number }[]>(token, 'GET', `/repos/${t.fullName}/pulls?state=open&head=${encodeURIComponent(`${t.owner}:${job.branch}`)}`);
      if (open.length) {
        await comment(token, t.fullName, open[0].number, say.pushed(commits.length, job.branch, summary, usd));
        return await this.#end(job, `Pushed to ${open[0].html_url}.`);
      }
      const pr = await gh<{ html_url: string }>(token, 'POST', `/repos/${t.fullName}/pulls`, {
        title: (commits[0] ?? t.title).slice(0, 200), head: job.branch, base: job.base ?? t.defaultBranch, body: prBody(t, summary, commits, usd, !!job.checked),
      });
      return await this.#end(job, say.opened(pr.html_url, usd));
    } catch (e) {
      console.error({ event: 'run.pr_failed', sandbox: job.name, error: message(e) });
      return this.#end(job, say.prFailed(job.branch, message(e), usd));
    }
  }

  /** Says how it went on the issue (when there is something to say), then stops the container: billing stops with it. */
  async #end(job: Job, text: string | null): Promise<void> {
    if (text) {
      try {
        const token = await repoToken(this.env, job.trigger.installationId, job.trigger.fullName, 'worker');
        await comment(token, job.trigger.fullName, job.trigger.number, text);
      } catch (e) { console.error({ event: 'run.report_failed', sandbox: job.name, error: message(e) }); }
    }
    this.#save({ ...job, phase: 'done', endedAt: Date.now(), ended: text ? text.split('\n')[0].slice(0, 200) : 'reported' });
    await this.ctx.storage.deleteAlarm();
    if (this.#container.running) await this.#container.destroy().catch(() => {});
    console.log({ event: 'run.ended', sandbox: job.name });
  }

  // ---- plumbing ----

  #job(): Job | undefined { return this.ctx.storage.kv.get<Job>('job'); }
  #save(job: Job): void { this.ctx.storage.kv.put('job', job); }

  #exitCode(): Promise<number | null> { return this.#readNumber(EXIT); }
  async #readNumber(path: string): Promise<number | null> {
    try { return Number.parseInt(await (await this.#files.readFile(path)).text(), 10); }
    catch (e) { if (SandboxFileError.is(e) && e.code === 'ENOENT') return null; throw e; }
  }

  async #run(cmd: string[], cwd = REPO): Promise<Run> {
    const out = await (await this.#container.exec(cmd, { cwd, env: BASE_ENV })).output();
    const dec = new TextDecoder();
    return { exitCode: out.exitCode, stdout: dec.decode(out.stdout), stderr: dec.decode(out.stderr) };
  }
  async #must(cmd: string[], cwd: string, what: string): Promise<Run> {
    const r = await this.#run(cmd, cwd);
    if (r.exitCode !== 0) throw new RunError(`${what} failed (exit ${r.exitCode})`, tail(r.stderr.trim(), 800));
    return r;
  }
}
