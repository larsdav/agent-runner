// The gate, end to end against a stub GitHub and model: the check it opens and finishes in each mode, what it does when
// something goes wrong, the once-per-commit queue, and what it logs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { gateName, markDone, missed, pendingJobs, queueGate, queueReview, runGate, type GateDeps, type GateJob } from '../src/gate.ts';
import { forgetTokens } from '../src/githubapi.ts';
import type { GateRequest } from '../src/github.ts';

const pem = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' }) as string;
const SHA = 'a'.repeat(40), BASE = 'e'.repeat(40);
const r: GateRequest = { fullName: 'larsdav/home', number: 12, sha: SHA, installationId: 42 };
const NOW = Date.parse('2026-12-15T18:00:00Z');
const GATEWAY = 'https://gateway.ai.cloudflare.com/v1/acct/agent-runner/anthropic';
const b64 = (s: string) => btoa(s);

interface World {
  patch?: string; headSha?: string; files?: number; reviewsLeft?: number; now?: number; hidden?: boolean;
  model?: (init: RequestInit) => Promise<Response>;
}
const answer = (findings: unknown[]) => Response.json({
  stop_reason: 'end_turn',
  content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: JSON.stringify({ summary: 'SECRET-ANSWER summary.', findings }) }],
});
const blocking = { file: 'src/a.ts', line: 3, blocking: true, text: 'SECRET-ANSWER breaks the log rule' };

/** A GitHub that answers the gate's calls, a model behind the gateway, and a record of every call. */
function world(o: World = {}) {
  forgetTokens();
  const calls: string[] = [], finished: { conclusion: string; output: { title: string; summary: string } }[] = [];
  const sent: { url: string; headers: Headers; body: Record<string, unknown> }[] = [], days: string[] = [];
  let reviews = o.reviewsLeft ?? 5;
  const files: Record<string, unknown>[] = Array.from({ length: o.files ?? 1 }, (_, i) => ({ filename: `src/f${i}.ts`, status: 'modified', changes: 1, patch: o.patch ?? '+SECRET-DIFF' }));
  if (o.hidden === true) files.push({ filename: 'data/big.json', status: 'modified', changes: 40_000 }); // GitHub leaves the patch out
  const github = (path: string, method: string, init: RequestInit): Response => {
    if (path.endsWith('/access_tokens')) return Response.json({ token: 'g', expires_at: '2099-01-01T00:00:00Z' }, { status: 201 });
    if (path === '/repos/larsdav/home/check-runs' && method === 'POST') return Response.json({ id: 77 }, { status: 201 });
    if (path === '/repos/larsdav/home/check-runs/77' && method === 'PATCH') { finished.push(JSON.parse(typeof init.body === 'string' ? init.body : 'null')); return Response.json({}); }
    if (path === '/repos/larsdav/home/pulls/12') return Response.json({ title: 'A change', body: 'Closes #5. SECRET-DESCRIPTION', head: { sha: o.headSha ?? SHA }, base: { sha: BASE } });
    if (path === '/repos/larsdav/home/pulls/12/files') return Response.json(files.splice(0, 100));
    // the rules as they are on the base, and as the pull request's own commit has weakened them
    if (path === `/repos/larsdav/home/contents/AGENTS.md?ref=${BASE}`) return Response.json({ content: b64('RULE: never log a token') });
    if (path === `/repos/larsdav/home/contents/AGENTS.md?ref=${SHA}`) return Response.json({ content: b64('WEAKENED: log what you like') });
    if (path === `/repos/larsdav/home/contents/.agents/lessons.md?ref=${BASE}`) return Response.json({ content: b64('LESSON: D1 takes 100 values') });
    if (path === '/repos/larsdav/home/issues/5') return Response.json({ body: '## Acceptance criteria\n- [ ] [test] it works\n\n## Out of scope\nx' });
    return Response.json({ message: 'Not Found' }, { status: 404 });
  };
  const f = ((url: string, init: RequestInit = {}) => {
    const u = new URL(url), method = init.method ?? 'GET';
    calls.push(`${method} ${u.pathname}`);
    if (u.hostname === 'gateway.ai.cloudflare.com') {
      sent.push({ url, headers: new Headers(init.headers), body: JSON.parse(typeof init.body === 'string' ? init.body : 'null') });
      return o.model ? o.model(init) : Promise.resolve(answer([blocking]));
    }
    return Promise.resolve(github(u.pathname + (u.pathname.includes('/contents/') ? u.search : ''), method, init));
  }) as typeof fetch;
  const d = (mode: string): GateDeps => ({
    GITHUB_APP_ID: '1', GITHUB_APP_PRIVATE_KEY: pem, GATE_MODE: mode, REVIEW_MODEL: 'claude-sonnet-5-5', f, now: o.now ?? NOW,
    anthropic: GATEWAY, gatewayToken: 'gw-token', reviewsPerDay: 40,
    takeReview: (day: string, max: number) => { days.push(`${day}/${max}`); return reviews > 0 ? (reviews--, true) : false; },
  });
  return { d, calls, finished, sent, days, modelCalls: () => sent.length };
}

const job = (): GateJob => ({ request: r });
const run = (w: ReturnType<typeof world>, mode: string) => { const saved: GateJob[] = []; return runGate(w.d(mode), job(), (j) => saved.push(j)).then((out) => ({ out, saved })); };

test('shadow: a blocking finding finishes the check neutral, "Shadow: would have failed"', async () => {
  const w = world();
  const { out, saved } = await run(w, 'shadow');
  assert.equal(saved[0]?.checkId, 77); // the check is opened (in progress) and its id kept before the review
  assert.equal(saved[0]?.output, undefined);
  assert.equal(saved[1]?.output?.conclusion, 'neutral'); // then the result, before the check is finished
  assert.ok(w.calls.indexOf('POST /repos/larsdav/home/check-runs') < w.calls.indexOf('POST /v1/acct/agent-runner/anthropic/v1/messages'));
  assert.equal(out.conclusion, 'neutral');
  assert.equal(w.finished[0]?.conclusion, 'neutral');
  assert.match(w.finished[0]?.output.summary ?? '', /^Shadow: would have failed/);
  assert.match(w.finished[0]?.output.summary ?? '', /Read: AGENTS.md, .agents\/lessons.md, the acceptance criteria of #5, 1 changed file\./);
});

test('live: a blocking finding fails the check; advice alone passes it', async () => {
  assert.equal((await run(world(), 'live')).out.conclusion, 'failure');
  const advice = world({ model: () => Promise.resolve(answer([{ ...blocking, blocking: false }])) });
  assert.equal((await run(advice, 'live')).out.conclusion, 'success');
  assert.equal(advice.finished[0]?.conclusion, 'success');
});

test('one model call through the gateway, with the gateway token, the review model and a structured answer', async () => {
  const w = world();
  await run(w, 'shadow');
  assert.equal(w.modelCalls(), 1);
  const s = w.sent[0]!;
  assert.equal(s.url, `${GATEWAY}/v1/messages`);
  assert.equal(s.headers.get('cf-aig-authorization'), 'Bearer gw-token');
  assert.equal(s.headers.get('x-api-key'), null); // the gateway adds David's key; the Worker never has it
  assert.equal(s.body.model, 'claude-sonnet-5-5');
  assert.equal((s.body.output_config as { format: { type: string } }).format.type, 'json_schema');
  const user = JSON.stringify(s.body.messages);
  for (const part of ['RULE: never log a token', 'LESSON: D1 takes 100 values', '[test] it works', 'SECRET-DIFF', 'SECRET-DESCRIPTION']) assert.ok(user.includes(part), part);
  // the rules come from the base: a pull request cannot weaken the rules it is judged by
  assert.ok(!user.includes('WEAKENED'));
});

test('reviews count by Chicago\'s day, not UTC\'s', async () => {
  const w = world({ now: Date.parse('2026-12-16T03:00:00Z') }); // 9 PM on the 15th in Chicago
  await run(w, 'shadow');
  assert.deepEqual(w.days, ['2026-12-15/40']);
});

test('a model error, a timeout, too large a change and the day\'s limit each finish neutral with the reason', async () => {
  const cases: [World, RegExp, number][] = [
    [{ model: () => Promise.resolve(new Response('overloaded', { status: 529 })) }, /the model could not be reached/, 1],
    // a model that never answers; the timer keeps the test running (Node does not wait for AbortSignal.timeout alone)
    [{ model: (init) => new Promise((_, reject) => { const keep = setTimeout(() => undefined, 5_000); init.signal?.addEventListener('abort', () => { clearTimeout(keep); const why: unknown = init.signal?.reason; reject(why instanceof Error ? why : new Error('aborted')); }); }) }, /the model did not answer in time/, 1],
    [{ patch: `+${'x'.repeat(160_000)}` }, /too large to review/, 0],
    [{ files: 301 }, /too large to review/, 0],
    [{ hidden: true }, /too large to review/, 0],
    [{ model: () => Promise.resolve(new Response('SECRET-ANSWER, not JSON')) }, /the model could not be reached/, 1],
    [{ reviewsLeft: 0 }, /the day's 40 reviews are used up/, 0],
    [{ headSha: 'b'.repeat(40) }, /a newer commit was pushed/, 0],
    [{ model: () => Promise.resolve(Response.json({ stop_reason: 'refusal', content: [] })) }, /declined to review/, 1],
  ];
  for (const [o, why, modelCalls] of cases) {
    for (const mode of ['live', 'shadow']) {
      const w = world(o), d = { ...w.d(mode), modelMs: 50 };
      const out = await runGate(d, job(), () => undefined);
      assert.equal(out.conclusion, 'neutral', `${String(why)} ${mode}`);
      assert.match(w.finished[0]?.output.summary ?? '', why);
      assert.equal(w.modelCalls(), modelCalls, String(why));
    }
  }
});

test('GitHub failing while reading finishes the check "not reviewed"; failing to open it throws for a retry', async () => {
  const w = world();
  const broken = ((url: string, init?: RequestInit) => (new URL(url).pathname.endsWith('/pulls/12') ? Promise.resolve(new Response('', { status: 502 })) : w.d('live').f!(url, init))) as typeof fetch;
  assert.equal((await runGate({ ...w.d('live'), f: broken }, job(), () => undefined)).conclusion, 'neutral');
  assert.match(w.finished[0]?.output.summary ?? '', /could not be read from GitHub/);
  const down = world();
  const noChecks = ((url: string, init?: RequestInit) => (new URL(url).pathname.endsWith('/check-runs') ? Promise.resolve(new Response('', { status: 503 })) : down.d('live').f!(url, init))) as typeof fetch;
  await assert.rejects(runGate({ ...down.d('live'), f: noChecks }, job(), () => undefined), /check-runs: HTTP 503/);
  // a retry with the check already open finishes that one, and opens no second
  const again = world();
  await runGate(again.d('live'), { request: r, checkId: 77 }, () => undefined);
  assert.ok(!again.calls.includes('POST /repos/larsdav/home/check-runs'));
  // a retry after the model answered (finishing the check failed) asks the model nothing and finishes with that answer
  const answered = world(), output = { conclusion: 'failure' as const, title: '1 blocking finding', summary: 'kept' };
  assert.deepEqual(await runGate(answered.d('live'), { request: r, checkId: 77, output }, () => { throw new Error('nothing new to save'); }), output);
  assert.deepEqual([answered.modelCalls(), answered.days, answered.finished[0]?.output.summary], [0, [], 'kept']);
});

/** A Durable Object's synchronous storage, in a Map. */
const kvOf = () => {
  const m = new Map<string, unknown>();
  return { m, get: (k: string) => m.get(k), put: (k: string, v: unknown) => { m.set(k, v); }, delete: (k: string) => m.delete(k), list: ({ prefix = '' } = {}) => [...m].filter(([k]) => k.startsWith(prefix)).sort() };
};

test('a second delivery for the same commit makes no second check and no second model call', async () => {
  const kv = kvOf(), seen = new Set<string>(), w = world();
  let begun = 0;
  const deps = {
    now: NOW, ledger: { firstTime: (delivery: string) => (seen.has(delivery) ? false : (seen.add(delivery), true)) },
    gate: (name: string) => ({ begin: (req: GateRequest) => { begun++; assert.equal(name, 'larsdav-home-gate-12'); return Promise.resolve(queueReview(kv, req)); } }),
  };
  assert.equal(await queueGate(deps, r, 'd1'), 'queued');
  assert.equal(await queueGate(deps, r, 'd1'), 'seen'); // GitHub's redelivery: never reaches the pull request's queue
  assert.equal(begun, 1);
  assert.equal(await queueGate(deps, r, 'd2'), 'seen'); // another event (ready for review) for the same commit, still queued
  for (const j of pendingJobs(kv)) { await runGate(w.d('shadow'), j, () => undefined); markDone(kv, j.request.sha, NOW); }
  assert.equal(await queueGate(deps, r, 'd3'), 'seen'); // and once reviewed
  assert.deepEqual([w.calls.filter((c) => c === 'POST /repos/larsdav/home/check-runs').length, w.modelCalls()], [1, 1]);
  assert.equal(await queueGate(deps, { ...r, sha: 'c'.repeat(40) }, 'd4'), 'queued'); // a new commit is reviewed
  assert.equal(gateName({ ...r, fullName: 'LarsDav/Home.Site' }), 'larsdav-home-site-gate-12');
});

test('a review that keeps failing to reach GitHub is given up after three tries, and the commit forgotten after 30 days', () => {
  const kv = kvOf();
  queueReview(kv, r);
  const pending = () => pendingJobs(kv)[0]!;
  assert.deepEqual([missed(kv, pending(), NOW), missed(kv, pending(), NOW)], [true, true]);
  assert.equal(pending().misses, 2);
  assert.equal(missed(kv, pending(), NOW), false);
  assert.deepEqual(pendingJobs(kv), []);
  assert.equal(queueReview(kv, r), 'seen');
  markDone(kv, 'd'.repeat(40), NOW + 31 * 86_400_000);
  assert.equal(queueReview(kv, r), 'queued');
});

test('the logs carry the repository, number, commit and an error message: never the changes, description or answer', async () => {
  const lines: string[] = [];
  const keep = { log: console.log, error: console.error };
  console.log = (...a: unknown[]) => { lines.push(JSON.stringify(a)); };
  console.error = (...a: unknown[]) => { lines.push(JSON.stringify(a)); };
  try {
    await run(world(), 'live');
    await run(world({ model: () => Promise.resolve(new Response('SECRET-ANSWER body', { status: 500 })) }), 'live');
    await run(world({ model: () => Promise.resolve(new Response('SECRET-ANSWER, not JSON')) }), 'live');
  } finally { Object.assign(console, keep); }
  assert.ok(lines.length >= 2);
  for (const l of lines) {
    assert.doesNotMatch(l, /SECRET|RULE: never|LESSON:/); // any piece of them: an error can quote the first few characters
    assert.match(l, /larsdav\/home/);
    assert.match(l, new RegExp(SHA));
  }
  assert.ok(lines.some((l) => l.includes('model: HTTP 500')));
});
