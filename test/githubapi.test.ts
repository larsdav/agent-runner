// Installation tokens: one repository, the narrowest permissions for the job, kept until shortly before they end.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { forgetTokens, gh, repoToken } from '../src/githubapi.ts';

const pem = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' }) as string;
const creds = { GITHUB_APP_ID: '12345', GITHUB_APP_PRIVATE_KEY: pem };

test('a token is for one repository with the scope asked for, and is kept until 5 minutes before it ends', async () => {
  forgetTokens();
  const asked: { url: string; body: { permissions: unknown }; auth: string | null }[] = [];
  const now = Date.parse('2026-12-03T12:00:00Z');
  const f = ((url: string, init: RequestInit) => {
    asked.push({ url, body: JSON.parse(typeof init.body === 'string' ? init.body : 'null'), auth: new Headers(init.headers).get('authorization') });
    return Promise.resolve(Response.json({ token: `t${asked.length}`, expires_at: '2026-12-03T13:00:00Z' }, { status: 201 }));
  }) as typeof fetch;
  assert.equal(await repoToken({ ...creds, f, now }, { installationId: 42, fullName: 'larsdav/home' }, 'sandbox'), 't1');
  assert.deepEqual(asked[0]?.body, { repositories: ['home'], permissions: { contents: 'write' } });
  assert.equal(asked[0]?.url, 'https://api.github.com/app/installations/42/access_tokens');
  assert.match(asked[0]?.auth, /^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
  assert.equal(await repoToken({ ...creds, f, now: now + 30 * 60_000 }, { installationId: 42, fullName: 'larsdav/home' }, 'sandbox'), 't1'); // kept
  assert.equal(await repoToken({ ...creds, f, now }, { installationId: 42, fullName: 'larsdav/home' }, 'worker'), 't2'); // another scope, another token
  assert.deepEqual(asked[1]?.body.permissions, { contents: 'read', issues: 'write', pull_requests: 'write' });
  assert.equal(await repoToken({ ...creds, f, now: now + 56 * 60_000 }, { installationId: 42, fullName: 'larsdav/home' }, 'sandbox'), 't3'); // too close to its end
  assert.equal(await repoToken({ ...creds, f, now }, { installationId: 42, fullName: 'larsdav/home' }, 'gate'), 't4');
  // the gate reads, and writes nothing but its own check
  assert.deepEqual(asked[3]?.body, { repositories: ['home'], permissions: { contents: 'read', pull_requests: 'read', issues: 'read', checks: 'write' } });
  const refused = (() => Promise.resolve(new Response('{"message":"Bad credentials"}', { status: 401 }))) as typeof fetch;
  await assert.rejects(repoToken({ ...creds, f: refused, now }, { installationId: 42, fullName: 'larsdav/notes' }, 'sandbox'), (e: Error) => e.message === 'installation token: HTTP 401');
});

test('an API refusal names the call and status, never the reply', async () => {
  const f = (() => Promise.resolve(new Response('{"message":"secret detail"}', { status: 422 }))) as typeof fetch;
  await assert.rejects(gh({ token: 't', f }, { method: 'GET', path: '/repos/larsdav/home/pulls?head=x' }), (e: Error) => e.message === 'GitHub GET /repos/larsdav/home/pulls: HTTP 422');
});
