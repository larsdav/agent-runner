// The gate: a review of a pull request's latest commit, from the queue in its Durable Object (src/gatereview.ts) through
// the GitHub calls that gather it and the one model call, to the finished check. Tested with a stub network and storage.
import { sandboxName, type GateRequest } from './github.ts';
import { gh, repoToken, type AppCreds, type Caller, type Io } from './githubapi.ts';
import { field, text } from './json.ts';
import { chicagoDay, type Kv } from './limits.ts';
import { buildReview, changesText, checkFor, closedIssues, criteriaOf, hiddenChanges, readVerdict, REVIEW_SCHEMA, tooLarge, type ChangedFile, type CheckOutput, type Outcome, type ReviewInput } from './review.ts';

/** The check's name on GitHub: what branch protection and auto-merge see. */
export const CHECK_NAME = 'gate';
const MODEL_MS = 5 * 60_000; // inside an alarm's 15 minutes, with room for GitHub's calls and a retry
const FILE_PAGES = 3; // 100 changed files a page; more than 300 is too large to review
const GIVE_UP_AFTER = 3; // alarms that failed before the check could be finished, five minutes apart
const DONE_DAYS = 30;

export interface GateDeps extends AppCreds, Io {
  GATE_MODE?: string; REVIEW_MODEL?: string;
  /** The AI Gateway's Anthropic address: https://gateway.ai.cloudflare.com/v1/<account>/<gateway>/anthropic */
  anthropic: string; gatewayToken: string; reviewsPerDay: number;
  takeReview(day: string, max: number): Promise<boolean> | boolean;
  /** How long the model may take; only tests shorten it. */
  modelMs?: number;
}
/**
 * A queued review: the commit, its check once it is open, and the result once the model has answered, so a retry
 * finishes the same check without asking the model again.
 */
export interface GateJob { request: GateRequest; checkId?: number; output?: CheckOutput; misses?: number }

// ---- the queue, in the pull request's Durable Object storage ----

/** The Durable Object for a pull request: its reviews run one at a time, e.g. "larsdav-home-gate-12". */
export const gateName = (r: GateRequest) => sandboxName(r.fullName, `gate-${r.number}`);

/** Queues a review of this commit, unless it was queued or reviewed here before (a second delivery for the same commit). */
export function queueReview(kv: Kv, r: GateRequest): 'queued' | 'seen' {
  if (kv.get(`done:${r.sha}`) !== undefined || kv.get(`job:${r.sha}`) !== undefined) return 'seen';
  kv.put(`job:${r.sha}`, { request: r } satisfies GateJob);
  return 'queued';
}
export const pendingJobs = (kv: Kv): GateJob[] => [...kv.list({ prefix: 'job:' })].map(([, v]) => v as GateJob);
export const saveJob = (kv: Kv, job: GateJob) => { kv.put(`job:${job.request.sha}`, job); };

/** The commit is reviewed: it is never queued again here. Commits reviewed over 30 days ago are forgotten. */
export function markDone(kv: Kv, sha: string, now: number): void {
  kv.delete(`job:${sha}`);
  kv.put(`done:${sha}`, now);
  const old = [...kv.list({ prefix: 'done:' })].filter(([, v]) => typeof v === 'number' && v < now - DONE_DAYS * 86_400_000).map(([k]) => k);
  for (const k of old) kv.delete(k);
}
/** A failed attempt: true when it is tried again later, false when it is given up (after 3). */
export function missed(kv: Kv, job: GateJob, now: number): boolean {
  const misses = (job.misses ?? 0) + 1;
  if (misses >= GIVE_UP_AFTER) { markDone(kv, job.request.sha, now); return false; }
  saveJob(kv, { ...job, misses });
  return true;
}

// ---- GitHub ----

const repoPath = (r: GateRequest) => `/repos/${r.fullName}`;

async function openCheck(by: Caller, r: GateRequest, now: number): Promise<number> {
  const made = await gh<unknown>(by, { method: 'POST', path: `${repoPath(r)}/check-runs`, body: { name: CHECK_NAME, head_sha: r.sha, status: 'in_progress', started_at: new Date(now).toISOString() } });
  const id = field(made, 'id');
  if (typeof id !== 'number') throw new Error('check run: an answer without an id');
  return id;
}
const finishCheck = (by: Caller, at: { r: GateRequest; id: number; now: number }, out: CheckOutput) => gh<unknown>(by, {
  method: 'PATCH', path: `${repoPath(at.r)}/check-runs/${at.id}`,
  body: { status: 'completed', conclusion: out.conclusion, completed_at: new Date(at.now).toISOString(), output: { title: out.title, summary: out.summary } },
});

const notFound = (e: unknown) => e instanceof Error && e.message.endsWith('HTTP 404');
/** A file's text at a commit, or '' when the repository has no such file there. */
async function fileAt(by: Caller, r: GateRequest, at: { path: string; ref: string }): Promise<string> {
  try {
    const j = await gh<unknown>(by, { method: 'GET', path: `${repoPath(r)}/contents/${at.path}?ref=${at.ref}` });
    const b64 = text(field(j, 'content'), '').replace(/\s+/g, '');
    return new TextDecoder().decode(Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0)));
  } catch (e) { if (notFound(e)) return ''; throw e; }
}

/** The pull request's changed files, or null when there are more than 300. */
async function changedFiles(by: Caller, r: GateRequest): Promise<ChangedFile[] | null> {
  const files: ChangedFile[] = [];
  for (let page = 1; page <= FILE_PAGES + 1; page++) {
    const got = await gh<unknown>(by, { method: 'GET', path: `${repoPath(r)}/pulls/${r.number}/files?per_page=100&page=${page}` });
    const list = Array.isArray(got) ? got : [];
    if (page > FILE_PAGES && list.length > 0) return null;
    for (const f of list) {
      const patch = field(f, 'patch'), changes = Number(field(f, 'changes'));
      files.push({ filename: text(field(f, 'filename'), '?'), status: text(field(f, 'status'), '?'), changes: Number.isFinite(changes) ? changes : 0, patch: typeof patch === 'string' ? patch : undefined });
    }
    if (list.length < 100) break;
  }
  return files;
}

/** The acceptance criteria of the issues the pull request closes; an issue that is gone or has none is left out. */
async function criteria(by: Caller, r: GateRequest, body: string): Promise<{ number: number; text: string }[]> {
  const out: { number: number; text: string }[] = [];
  for (const n of closedIssues(body)) {
    let issue: unknown;
    try { issue = await gh<unknown>(by, { method: 'GET', path: `${repoPath(r)}/issues/${n}` }); } catch (e) { if (notFound(e)) continue; throw e; }
    const c = criteriaOf(text(field(issue, 'body'), ''));
    if (c !== '') out.push({ number: n, text: c });
  }
  return out;
}

/**
 * Everything the review reads, and a list of it for the check; or why there is no review. The rules and lessons come
 * from the base the pull request merges into, not from its own commit, so a change cannot weaken the rules it is
 * judged by (an edit to them is still in the changes, for the model to see).
 */
async function gather(by: Caller, r: GateRequest): Promise<{ input: ReviewInput; read: string[] } | { why: string }> {
  const pr = await gh<unknown>(by, { method: 'GET', path: `${repoPath(r)}/pulls/${r.number}` });
  if (text(field(field(pr, 'head'), 'sha'), '') !== r.sha) return { why: 'a newer commit was pushed, and is reviewed on its own' };
  const base = text(field(field(pr, 'base'), 'sha'), '');
  if (!/^[0-9a-f]{40,64}$/.test(base)) return { why: "the pull request's base could not be read" };
  const files = await changedFiles(by, r);
  if (files === null || tooLarge(changesText(files)) || hiddenChanges(files)) return { why: 'the changes are too large to review (over 150 KB or 300 files, or a file too large for GitHub to show)' };
  const body = text(field(pr, 'body'), '');
  const agents = await fileAt(by, r, { path: 'AGENTS.md', ref: base }), lessons = await fileAt(by, r, { path: '.agents/lessons.md', ref: base });
  const crit = await criteria(by, r, body);
  const read = [...(agents === '' ? [] : ['AGENTS.md']), ...(lessons === '' ? [] : ['.agents/lessons.md']),
    ...crit.map((c) => `the acceptance criteria of #${c.number}`), `${files.length} changed file${files.length === 1 ? '' : 's'}`];
  return { input: { title: text(field(pr, 'title'), ''), body, agents, lessons, criteria: crit, files }, read };
}

// ---- the model ----

/** One Messages call through the gateway, which adds David's Anthropic key. Throws with the status only, never the body. */
async function askModel(d: GateDeps, review: { system: string; user: string }): Promise<unknown> {
  const res = await (d.f ?? fetch)(`${d.anthropic.replace(/\/+$/, '')}/v1/messages`, {
    method: 'POST', signal: AbortSignal.timeout(d.modelMs ?? MODEL_MS),
    headers: {
      'content-type': 'application/json', 'anthropic-version': '2023-06-01', 'cf-aig-authorization': `Bearer ${d.gatewayToken}`,
      'anthropic-beta': 'server-side-fallback-2026-07-01', // a declined review may be tried on another model, when the API has one for why
    },
    body: JSON.stringify({
      model: d.REVIEW_MODEL ?? 'claude-sonnet-5-5', max_tokens: 16_000, fallbacks: 'default', system: review.system,
      messages: [{ role: 'user', content: review.user }],
      output_config: { effort: 'medium', format: { type: 'json_schema', schema: REVIEW_SCHEMA } },
    }),
  });
  if (!res.ok) throw new Error(`model: HTTP ${res.status}`);
  // a parse error's message quotes the start of the body, which is the model's text: never logged
  try { return await res.json(); } catch { throw new Error('model: an answer that is not JSON'); }
}

const timedOut = (e: unknown) => e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError');

/** The review of one commit: gathered, counted against the day's reviews, asked of the model, and read. */
async function review(d: GateDeps, by: Caller, r: GateRequest): Promise<Outcome> {
  const g = await gather(by, r);
  if ('why' in g) return { kind: 'skipped', why: g.why };
  if (!(await d.takeReview(chicagoDay(d.now ?? Date.now()), d.reviewsPerDay))) return { kind: 'skipped', why: `the day's ${d.reviewsPerDay} reviews are used up` };
  let message: unknown;
  try {
    message = await askModel(d, buildReview(g.input));
  } catch (e) {
    console.error({ event: 'gate.model', repo: r.fullName, number: r.number, commit: r.sha, error: e instanceof Error ? e.message : String(e) });
    return { kind: 'skipped', why: timedOut(e) ? 'the model did not answer in time' : 'the model could not be reached' };
  }
  return readVerdict(message, g.read);
}

/** The review's outcome; reading GitHub failing part way is "not reviewed", never thrown. */
async function outcomeOf(d: GateDeps, by: Caller, r: GateRequest): Promise<Outcome> {
  try {
    return await review(d, by, r);
  } catch (e) {
    console.error({ event: 'gate.read', repo: r.fullName, number: r.number, commit: r.sha, error: e instanceof Error ? e.message : String(e) });
    return { kind: 'skipped', why: 'the pull request could not be read from GitHub' };
  }
}

/**
 * Runs a queued review to its finished check. The check is opened first (in progress), and the job saved with its id
 * and then with the result, so a retry finishes the same check and never asks the model twice. Anything that goes
 * wrong while reviewing finishes it as "not reviewed"; only failing to reach GitHub at all throws, for the alarm to try
 * again.
 */
export async function runGate(d: GateDeps, job: GateJob, save: (job: GateJob) => void): Promise<CheckOutput> {
  const r = job.request, by: Caller = { token: await repoToken(d, r, 'gate'), f: d.f };
  const id = job.checkId ?? await openCheck(by, r, d.now ?? Date.now());
  if (job.checkId === undefined) save({ ...job, checkId: id });
  const out = job.output ?? checkFor(d.GATE_MODE ?? '', await outcomeOf(d, by, r));
  if (job.output === undefined) save({ ...job, checkId: id, output: out });
  await finishCheck(by, { r, id, now: d.now ?? Date.now() }, out);
  console.log({ event: 'gate.done', repo: r.fullName, number: r.number, commit: r.sha, conclusion: out.conclusion });
  return out;
}

/** What the webhook does with a review request: once per delivery, then queued in the pull request's Durable Object. */
export async function queueGate(
  d: { ledger: { firstTime(delivery: string, day: string): Promise<boolean> | boolean }; gate: (name: string) => { begin(r: GateRequest): Promise<'queued' | 'seen'> }; now?: number },
  r: GateRequest, delivery: string,
): Promise<'queued' | 'seen'> {
  if (!(await d.ledger.firstTime(delivery, chicagoDay(d.now ?? Date.now())))) return 'seen';
  return d.gate(gateName(r)).begin(r);
}
