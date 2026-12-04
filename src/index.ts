// The Worker: GitHub's webhook at POST /github/webhook. A signed "/agent ..." comment from an allowed person on an allowed
// repository queues a run in its branch's sandbox (src/start.ts, src/sandbox.ts) and is answered at once; everything else is ignored.
import type { Env } from './env.ts';
import { listOf, readTrigger, verifySignature } from './github.ts';
import { start } from './start.ts';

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
    const ledger = env.LEDGER.getByName('ledger');
    const deps = {
      GITHUB_APP_ID: env.GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY: env.GITHUB_APP_PRIVATE_KEY, MAX_RUNS_PER_DAY: env.MAX_RUNS_PER_DAY,
      ledger, sandbox: (name: string) => env.SANDBOX.getByName(name),
    };
    ctx.waitUntil(start(deps, read.trigger, request.headers.get('x-github-delivery') ?? '').catch((e) => {
      console.error({ event: 'start.failed', repo: read.trigger.fullName, number: read.trigger.number, error: e instanceof Error ? e.message : String(e) });
    }));
    return Response.json({ queued: true }, { status: 202 });
  },
} satisfies ExportedHandler<Env>;
