// The Worker: GitHub's webhook at POST /github/webhook. A signed "/agent ..." comment from an allowed person on an allowed
// repository queues a run in its branch's sandbox (src/start.ts, src/sandbox.ts); a pull request opened or pushed to on an
// allowed repository queues the gate's review (src/gate.ts, src/gatereview.ts). Both are answered at once; everything
// else is ignored.
import type { Env } from './env.ts';
import { listOf, readGateRequest, readTrigger, verifySignature } from './github.ts';
import { queueGate } from './gate.ts';
import { start } from './start.ts';

export { AgentSandbox } from './sandbox.ts';
export { RunLedger } from './ledger.ts';
export { GateReview } from './gatereview.ts';
export { Outbound } from './outbound.ts';

const BODY_MAX = 1024 * 1024; // GitHub sends at most 25 MB; a comment event is a few KB

const say = (text: string, status: number) => new Response(`${text}\n`, { status });
// a secret not set yet is missing at run time, whatever Env's type says
const given = (v: string | undefined) => v !== undefined && v !== '';
const setUp = (env: Env) => given(env.GITHUB_APP_ID) && given(env.GITHUB_APP_PRIVATE_KEY) && given(env.GITHUB_WEBHOOK_SECRET) && given(env.AI_GATEWAY_TOKEN);

/** The body of a signed delivery, or the answer that refuses it: wrong path or method, not set up, too large, unsigned. */
async function signedBody(request: Request, env: Env): Promise<ArrayBuffer | Response> {
  const url = new URL(request.url);
  if (url.pathname === '/' && request.method === 'GET') return new Response('agent-runner\n');
  if (url.pathname !== '/github/webhook') return say('Not found', 404);
  if (request.method !== 'POST') return say('Method not allowed', 405);
  if (!setUp(env)) return say('Not set up yet (README, "Set up")', 503);
  if (Number(request.headers.get('content-length') ?? 0) > BODY_MAX) return say('Too large', 413);
  const body = await request.arrayBuffer();
  if (body.byteLength > BODY_MAX) return say('Too large', 413);
  if (!(await verifySignature(env.GITHUB_WEBHOOK_SECRET, body, request.headers.get('x-hub-signature-256')))) return say('Bad signature', 401);
  return body;
}

/** A pull request delivery: the gate's review is queued in the pull request's Durable Object, or why not. */
function gate(env: Env, ctx: ExecutionContext, d: { payload: unknown; delivery: string }): Response {
  const { payload, delivery } = d;
  const read = readGateRequest('pull_request', payload, listOf(env.ALLOWED_REPOS));
  if (!read.ok) return Response.json({ ignored: read.why }, { status: 202 });
  const r = read.request, deps = { ledger: env.LEDGER.getByName('ledger'), gate: (name: string) => env.GATE.getByName(name) };
  ctx.waitUntil(queueGate(deps, r, delivery).catch((e: unknown) => {
    console.error({ event: 'gate.queue', repo: r.fullName, number: r.number, commit: r.sha, error: e instanceof Error ? e.message : String(e) });
  }));
  return Response.json({ queued: true }, { status: 202 });
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const body = await signedBody(request, env);
    if (body instanceof Response) return body;
    const event = request.headers.get('x-github-event');
    if (event === 'ping') return new Response('pong\n');
    let payload: unknown;
    try { payload = JSON.parse(new TextDecoder().decode(body)); } catch { return say('Bad JSON', 400); }
    if (event === 'pull_request') return gate(env, ctx, { payload, delivery: request.headers.get('x-github-delivery') ?? '' });
    const read = readTrigger(event, payload, { repos: listOf(env.ALLOWED_REPOS), users: listOf(env.ALLOWED_USERS) });
    if (!read.ok) return Response.json({ ignored: read.why }, { status: 202 });
    const ledger = env.LEDGER.getByName('ledger');
    const deps = {
      GITHUB_APP_ID: env.GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY: env.GITHUB_APP_PRIVATE_KEY, MAX_RUNS_PER_DAY: env.MAX_RUNS_PER_DAY,
      ledger, sandbox: (name: string) => env.SANDBOX.getByName(name),
    };
    ctx.waitUntil(start(deps, read.trigger, request.headers.get('x-github-delivery') ?? '').catch((e: unknown) => {
      console.error({ event: 'start.failed', repo: read.trigger.fullName, number: read.trigger.number, error: e instanceof Error ? e.message : String(e) });
    }));
    return Response.json({ queued: true }, { status: 202 });
  },
} satisfies ExportedHandler<Env>;
