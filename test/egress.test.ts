// What the sandbox may reach and with which credential: Anthropic through David's gateway, this one repository's git
// (pushes to the run's branch only), and package downloads with nothing attached. Everything else is refused.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanHeaders, decide, handleOutbound } from '../src/egress.ts';

const rules = { gateway: 'https://gateway.ai.cloudflare.com/v1/acct/agent-runner', repo: 'larsdav/home', publicHosts: ['registry.npmjs.org'] };
const kind = (u: string, m = 'GET') => decide(new URL(u), m, rules).kind;
const GW = 'https://gateway.ai.cloudflare.com/v1/acct/agent-runner';

test('the model: only Anthropic, only through this account\'s gateway', () => {
  assert.equal(kind(`${GW}/anthropic/v1/messages?beta=true`, 'POST'), 'gateway');
  assert.equal(kind(`${GW}/openai/chat/completions`, 'POST'), 'deny'); // another provider on the same gateway
  assert.equal(kind(`${GW}/workers-ai/@cf/meta/llama`, 'POST'), 'deny');
  assert.equal(kind(GW, 'POST'), 'deny'); // the universal endpoint names its provider in the body
  assert.equal(kind(`${GW}/anthropic%2F..%2F..%2Fother/anthropic/v1/messages`, 'POST'), 'deny');
  assert.equal(kind(`${GW}/anthropic/v1/messages`, 'DELETE'), 'deny');
  assert.equal(kind('https://gateway.ai.cloudflare.com/v1/acct/agent-runner-2/anthropic/v1/messages', 'POST'), 'deny');
  assert.equal(kind('https://gateway.ai.cloudflare.com/v1/other/agent-runner/anthropic/v1/messages', 'POST'), 'deny');
  assert.equal(kind('https://api.anthropic.com/v1/messages', 'POST'), 'deny');
  assert.equal(kind('http://gateway.ai.cloudflare.com/v1/acct/agent-runner/anthropic/v1/messages', 'POST'), 'deny'); // never over plain HTTP
});

test('git: clone, fetch and push of this repository only', () => {
  assert.equal(kind('https://github.com/larsdav/home.git/info/refs?service=git-upload-pack'), 'git-read');
  assert.equal(kind('https://github.com/larsdav/home/git-upload-pack', 'POST'), 'git-read');
  assert.equal(kind('https://github.com/LarsDav/Home.git/info/refs?service=git-receive-pack'), 'git-read');
  assert.equal(kind('https://github.com/larsdav/home.git/git-receive-pack', 'POST'), 'git-push');
  assert.equal(kind('https://github.com/larsdav/budget.git/info/refs?service=git-upload-pack'), 'deny');
  assert.equal(kind('https://github.com/larsdav/home%2F..%2Fbudget.git/info/refs?service=git-upload-pack'), 'deny');
  assert.equal(kind('https://github.com/larsdav/home/issues/1'), 'deny');
  assert.equal(kind('https://github.com/larsdav/home.git/info/refs?service=other'), 'deny');
  assert.equal(kind('https://github.com/larsdav/home.git/git-receive-pack', 'GET'), 'deny');
  assert.equal(kind('https://api.github.com/repos/larsdav/home'), 'deny');
  assert.equal(kind('https://x:y@github.com/larsdav/home.git/info/refs?service=git-upload-pack'), 'deny');
  assert.equal(kind('https://github.com:8443/larsdav/home.git/info/refs?service=git-upload-pack'), 'deny');
});

test('package downloads, read only; everything else refused', () => {
  assert.equal(kind('https://registry.npmjs.org/wrangler'), 'public');
  assert.equal(kind('https://registry.npmjs.org/-/npm/v1/security/advisories/bulk', 'POST'), 'deny');
  assert.equal(kind('https://example.com/'), 'deny');
  assert.equal(kind('https://evil.registry.npmjs.org.example.com/'), 'deny');
});

test('no credential or gateway header the sandbox sets ever leaves', () => {
  const h = cleanHeaders(new Headers({
    authorization: 'Bearer stolen', 'x-api-key': 'placeholder', cookie: 'a=b', 'proxy-authorization': 'x',
    'cf-aig-authorization': 'Bearer other', 'cf-aig-custom-cost': '{"per_token_in":0}', 'cf-aig-skip-cache': 'true',
    'cf-access-client-secret': 's', 'content-type': 'application/json', 'anthropic-version': '2023-06-01',
    'transfer-encoding': 'chunked', expect: '100-continue', connection: 'keep-alive',
  }));
  assert.deepEqual([...h.keys()].sort(), ['anthropic-version', 'content-type']);
});

const pkt = (s: string) => (s.length + 4).toString(16).padStart(4, '0') + s;
const zero = '0'.repeat(40), one = '1'.repeat(40);
const pushBody = (ref: string) => `${pkt(`${zero} ${one} ${ref}\0report-status\n`)}0000PACK`;

/** handleOutbound with a stub network: what went out, and with which headers. */
async function through(req: Request) {
  const sent: { url: string; init: RequestInit }[] = [];
  let tokens = 0;
  const res = await handleOutbound(req, {
    rules, branch: 'agent/issue-7', gatewayToken: 'GW-TOKEN',
    gitAuth: () => { tokens++; return Promise.resolve('Basic GIT-TOKEN'); },
    fetch: ((url: URL, init: RequestInit) => { sent.push({ url: String(url), init }); return Promise.resolve(new Response('ok')); }) as typeof fetch,
  });
  const out = sent[0];
  return { status: res.status, text: await res.text(), sent: sent.length, tokens, headers: out ? new Headers(out.init.headers) : null, init: out?.init };
}

test('each request goes out with exactly its own credential, never following a redirect', async () => {
  const model = await through(new Request(`${GW}/anthropic/v1/messages`, { method: 'POST', headers: { 'x-api-key': 'provided-by-worker', 'cf-aig-custom-cost': '0' }, body: '{}' }));
  assert.equal(model.headers!.get('cf-aig-authorization'), 'Bearer GW-TOKEN');
  assert.equal(model.headers!.get('x-api-key'), null);
  assert.equal(model.headers!.get('cf-aig-custom-cost'), null);
  assert.equal(model.headers!.get('authorization'), null);
  assert.equal(model.tokens, 0);
  assert.equal(model.init!.redirect, 'manual');

  const clone = await through(new Request('https://github.com/larsdav/home.git/info/refs?service=git-upload-pack'));
  assert.equal(clone.headers!.get('authorization'), 'Basic GIT-TOKEN');
  assert.equal(clone.headers!.get('cf-aig-authorization'), null);
  assert.equal(clone.init!.redirect, 'manual');

  const pkg = await through(new Request('https://registry.npmjs.org/wrangler', { headers: { authorization: 'Bearer npm' } }));
  assert.equal(pkg.headers!.get('authorization'), null);
  assert.equal(pkg.headers!.get('cf-aig-authorization'), null);
  assert.equal(pkg.tokens, 0);

  const other = await through(new Request('https://example.com/exfiltrate', { method: 'POST', body: 'x' }));
  assert.deepEqual([other.status, other.sent, other.tokens], [403, 0, 0]);
});

test('a push goes out only when it writes the run\'s own branch', async () => {
  const url = 'https://github.com/larsdav/home.git/git-receive-pack';
  const ok = await through(new Request(url, { method: 'POST', body: pushBody('refs/heads/agent/issue-7'), headers: { 'transfer-encoding': 'chunked', expect: '100-continue' } }));
  assert.deepEqual([ok.status, ok.sent, ok.tokens], [200, 1, 1]);
  assert.equal(ok.headers!.get('authorization'), 'Basic GIT-TOKEN');
  assert.equal(ok.headers!.get('expect'), null);
  assert.equal(new TextDecoder().decode(ok.init!.body as Uint8Array), pushBody('refs/heads/agent/issue-7'));

  for (const ref of ['refs/heads/main', 'refs/heads/agent/issue-8', 'refs/tags/v1']) {
    const no = await through(new Request(url, { method: 'POST', body: pushBody(ref) }));
    assert.deepEqual([no.status, no.sent, no.tokens], [403, 0, 0], ref);
    assert.match(no.text, /pushes go only to agent\/issue-7/);
  }
  const gz = await through(new Request(url, { method: 'POST', body: pushBody('refs/heads/agent/issue-7'), headers: { 'content-encoding': 'gzip' } }));
  assert.deepEqual([gz.status, gz.sent], [403, 0]);
  const big = await through(new Request(url, { method: 'POST', body: 'x', headers: { 'content-length': String(200 * 1024 * 1024) } }));
  assert.deepEqual([big.status, big.sent], [403, 0]);
  const probe = await through(new Request(url, { method: 'POST', body: '0000' })); // git's probe before a large push
  assert.deepEqual([probe.status, probe.sent], [200, 1]);
});
