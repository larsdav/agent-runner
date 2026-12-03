// The Worker: GitHub's webhook at POST /github/webhook. A signed "/agent ..." comment from an allowed person on an allowed
// repository queues a run in that issue's sandbox (src/sandbox.ts) and is answered at once; everything else is ignored.
import type { Env } from './env.ts';
import { branchFor, listOf, readTrigger, safeBranch, sandboxName, verifySignature, BRANCH_PREFIX, type Trigger } from './github.ts';
import { comment, gh, react, repoToken } from './githubapi.ts';
import { chicagoDay, limits } from './limits.ts';
import { say } from './words.ts';

export { AgentSandbox } from './sandbox.ts';
export { RunLedger } from './ledger.ts';
export { Outbound } from './outbound.ts';

const BODY_MAX = 1024 * 1024; // GitHub sends at most 25 MB; a comment event is a few KB

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/' && request.method === 'GET') return new Response('agent-runner\n');
    if (url.pathname !== '/github/webhook') return new Response('Not found\n', { status: 404 });
    if (request.method !== 'POST') return new Response('Method not allowed\n', { status: 405 });
    if (!env.GITHUB_APP_ID || !env.GITHUB_APP_PRIVATE_KEY || !env.GITHUB_WEBHOOK_SECRET || !env.AI_GATEWAY_TOKEN) {
      return new Response('Not set up yet (README, "Set up")\n', { status: 503 });
    }
    if (Number(request.headers.get('content-length') ?? 0) > BODY_MAX) return new Response('Too large\n', { status: 413 });
    const body = await request.arrayBuffer();
    if (body.byteLength > BODY_MAX) return new Response('Too large\n', { status: 413 });
    if (!(await verifySignature(env.GITHUB_WEBHOOK_SECRET, body, request.headers.get('x-hub-signature-256')))) {
      return new Response('Bad signature\n', { status: 401 });
    }
    const event = request.headers.get('x-github-event');
    if (event === 'ping') return new Response('pong\n');
    let payload: unknown;
    try { payload = JSON.parse(new TextDecoder().decode(body)); } catch { return new Response('Bad JSON\n', { status: 400 }); }
    const read = readTrigger(event, payload, { repos: listOf(env.ALLOWED_REPOS), users: listOf(env.ALLOWED_USERS) });
    if (!read.ok) return Response.json({ ignored: read.why }, { status: 202 });
    ctx.waitUntil(start(env, read.trigger, request.headers.get('x-github-delivery') ?? '').catch((e) => {
      console.error({ event: 'start.failed', repo: read.trigger.fullName, number: read.trigger.number, error: e instanceof Error ? e.message : String(e) });
    }));
    return Response.json({ queued: true }, { status: 202 });
  },
} satisfies ExportedHandler<Env>;

/** Says it was seen (👀 on the comment), checks the day's runs and the branch, and queues the run. */
export async function start(env: Env, t: Trigger, delivery: string): Promise<void> {
  const day = chicagoDay(Date.now()), lim = limits(env);
  const ledger = env.LEDGER.getByName('ledger');
  if (!(await ledger.firstTime(delivery, day))) return; // GitHub sent this one again
  const token = await repoToken(env, t.installationId, t.fullName, 'worker');
  await react(token, t.fullName, t.commentId, 'eyes').catch(() => {});
  const reply = (text: string) => comment(token, t.fullName, t.number, text);

  let branch = branchFor(t.number);
  if (t.isPull) {
    // on a pull request, only one of the runner's own: same repository, a branch it made
    const pr = await gh<{ head: { ref: string; repo: { full_name: string } | null } }>(token, 'GET', `/repos/${t.fullName}/pulls/${t.number}`);
    if (pr.head.repo?.full_name.toLowerCase() !== t.fullName.toLowerCase() || !pr.head.ref.startsWith(BRANCH_PREFIX) || !safeBranch(pr.head.ref)) {
      await reply(say.notOurs());
      return;
    }
    branch = pr.head.ref;
  }
  if (!(await ledger.take(day, lim.runsPerDay))) { await reply(say.limit(lim.runsPerDay)); return; }
  const name = sandboxName(t.fullName, t.number);
  const queued = await env.SANDBOX.getByName(name).begin({ name, trigger: t, branch, onPull: t.isPull });
  if (queued === 'busy') { await ledger.giveBack(day); await reply(say.busy()); return; }
  await reply(say.started(branch));
}
