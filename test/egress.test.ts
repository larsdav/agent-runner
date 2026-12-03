// What the sandbox may reach: the model through David's gateway, this one repository's git, and package downloads.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decide } from '../src/egress.ts';

const rules = { gateway: 'https://gateway.ai.cloudflare.com/v1/acct/agent-runner', repo: 'larsdav/home', publicHosts: ['registry.npmjs.org'] };
const kind = (u: string, m = 'GET') => decide(new URL(u), m, rules).kind;

test('the model, only through this account\'s gateway', () => {
  assert.equal(kind('https://gateway.ai.cloudflare.com/v1/acct/agent-runner/anthropic/v1/messages', 'POST'), 'gateway');
  assert.equal(kind('https://gateway.ai.cloudflare.com/v1/acct/agent-runner', 'POST'), 'gateway');
  assert.equal(kind('https://gateway.ai.cloudflare.com/v1/acct/agent-runner-2/anthropic', 'POST'), 'deny');
  assert.equal(kind('https://gateway.ai.cloudflare.com/v1/other/agent-runner/anthropic', 'POST'), 'deny');
  assert.equal(kind('https://api.anthropic.com/v1/messages', 'POST'), 'deny');
  assert.equal(kind('http://gateway.ai.cloudflare.com/v1/acct/agent-runner/anthropic', 'POST'), 'deny'); // a token never goes over plain HTTP
});

test('git: clone, fetch and push of this repository only', () => {
  assert.equal(kind('https://github.com/larsdav/home.git/info/refs?service=git-upload-pack'), 'git-read');
  assert.equal(kind('https://github.com/larsdav/home/git-upload-pack', 'POST'), 'git-read');
  assert.equal(kind('https://github.com/LarsDav/Home.git/info/refs?service=git-receive-pack'), 'git-read');
  assert.equal(kind('https://github.com/larsdav/home.git/git-receive-pack', 'POST'), 'git-push');
  assert.equal(kind('https://github.com/larsdav/budget.git/info/refs?service=git-upload-pack'), 'deny');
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
