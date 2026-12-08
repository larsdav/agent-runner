// What a request to work does before the sandbox: 👀, the pull request check, the day's runs, and the replies.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { start, type StartDeps } from '../src/start.ts';
import { forgetTokens } from '../src/githubapi.ts';
import type { Trigger } from '../src/github.ts';
import type { Job } from '../src/run.ts';

const pem = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' }) as string;
const t: Trigger = {
  owner: 'larsdav', repo: 'home', fullName: 'larsdav/home', defaultBranch: 'main', private: true, number: 7, isPull: false,
  title: 'Bar on phones', body: '', task: 'fix it', user: 'larsdav', commentId: 99, commentUrl: 'u', installationId: 42,
};

const NOW = Date.parse('2026-12-03T18:00:00Z');

/** A GitHub that answers token, reaction, comment and pull request calls, and a ledger and sandbox that record. */
function world(o: { runsLeft?: number; begin?: () => Promise<'queued' | 'busy'>; pr?: object; seen?: boolean } = {}) {
  forgetTokens();
  const calls: string[] = [], comments: string[] = [], begun: (Pick<Job, 'trigger' | 'branch' | 'onPull'> & { name: string })[] = [];
  let runs = o.runsLeft ?? 5, given = 0;
  const f = ((url: string, init: RequestInit = {}) => Promise.resolve(answer(url, init))) as typeof fetch;
  function answer(url: string, init: RequestInit) {
    const path = new URL(url).pathname, method = init.method ?? 'GET';
    calls.push(`${method} ${path}`);
    if (path.endsWith('/access_tokens')) return Response.json({ token: 'w', expires_at: '2099-01-01T00:00:00Z' }, { status: 201 });
    if (path.endsWith('/comments') && method === 'POST') { comments.push(JSON.parse(typeof init.body === 'string' ? init.body : 'null').body); return Response.json({}, { status: 201 }); }
    if (path.endsWith('/reactions')) return Response.json({}, { status: 201 });
    if (path.includes('/pulls/')) return Response.json(o.pr ?? {});
    return new Response('no', { status: 404 });
  }
  const d: StartDeps = {
    GITHUB_APP_ID: '1', GITHUB_APP_PRIVATE_KEY: pem, MAX_RUNS_PER_DAY: '5', f, now: NOW,
    ledger: { firstTime: () => !o.seen, take: () => (runs > 0 ? (runs--, true) : false), giveBack: () => { runs++; given++; } },
    sandbox: (name) => ({ begin: (job) => { begun.push({ name, ...job }); return o.begin ? o.begin() : Promise.resolve('queued'); } }),
  };
  return { d, f, calls, comments, begun, given: () => given, runs: () => runs };
}

test('an issue: 👀, a run taken, queued in the branch\'s sandbox, and "working on it"', async () => {
  const w = world();
  assert.equal(await start(w.d, t, 'd1'), 'queued');
  assert.ok(w.calls.includes('POST /repos/larsdav/home/issues/comments/99/reactions'));
  assert.deepEqual(w.begun.map((b) => [b.name, b.branch, b.onPull]), [['larsdav-home-issue-7', 'agent/issue-7', false]]);
  assert.equal(w.runs(), 4);
  assert.match(w.comments[0], /Working on it in a sandbox, on `agent\/issue-7`/);
});

test('a redelivery does nothing at all', async () => {
  const w = world({ seen: true });
  assert.equal(await start(w.d, t, 'd1'), 'seen');
  assert.deepEqual([w.calls, w.comments, w.begun], [[], [], []]);
});

test('a pull request that is not the runner\'s own is refused, with no run used', async () => {
  const w = world({ pr: { head: { ref: 'main', repo: { full_name: 'larsdav/home' } } } });
  assert.equal(await start(w.d, { ...t, number: 8, isPull: true }, 'd2'), 'not ours');
  assert.deepEqual([w.begun.length, w.runs()], [0, 5]);
  assert.match(w.comments[0], /only work on my own pull requests/);
});

test('its own pull request shares the issue\'s sandbox, so the two never run at once', async () => {
  const w = world({ pr: { head: { ref: 'agent/issue-7', repo: { full_name: 'larsdav/home' } } } });
  assert.equal(await start(w.d, { ...t, number: 8, isPull: true }, 'd3'), 'queued');
  assert.deepEqual(w.begun.map((b) => [b.name, b.branch, b.onPull]), [['larsdav-home-issue-7', 'agent/issue-7', true]]);
});

test('the day\'s limit, a busy sandbox and a failed queue each say so, and give the run back when none started', async () => {
  const none = world({ runsLeft: 0 });
  assert.equal(await start(none.d, t, 'd4'), 'limit');
  assert.match(none.comments[0], /That's all 5 runs for today/);
  assert.equal(none.begun.length, 0);

  const busy = world({ begin: () => Promise.resolve('busy') });
  assert.equal(await start(busy.d, t, 'd5'), 'busy');
  assert.deepEqual([busy.given(), busy.runs()], [1, 5]);
  assert.match(busy.comments[0], /still going/);

  const broken = world({ begin: () => Promise.reject(new Error('Durable Object reset')) });
  await assert.rejects(start(broken.d, t, 'd6'), /reset/);
  assert.deepEqual([broken.given(), broken.runs()], [1, 5]);
  assert.match(broken.comments[0], /could not be queued: Durable Object reset/);
});
