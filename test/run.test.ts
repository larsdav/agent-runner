// When a failed run is tried again and what the issue is told, and reading outside JSON field by field.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { failureReport, MAX_MISSES, mayRetry, RunError, type Job } from '../src/run.ts';
import { field, isObj, text } from '../src/json.ts';
import { listOf, readTrigger } from '../src/github.ts';
import { forgetTokens, repoToken } from '../src/githubapi.ts';

const job: Job = {
  name: 'larsdav-home-issue-7', branch: 'agent/issue-7', onPull: false, phase: 'running', queuedAt: 0,
  trigger: {
    owner: 'larsdav', repo: 'home', fullName: 'larsdav/home', defaultBranch: 'main', private: true, number: 7, isPull: false,
    title: 'Bar on phones', body: '', task: 'fix it', user: 'larsdav', commentId: 99, commentUrl: 'u', installationId: 42,
  },
};

test('a passing error is tried again only while waiting, before the push, and a few times', () => {
  const passing = new Error('container read failed');
  assert.equal(mayRetry(job, passing), true);
  assert.equal(mayRetry({ ...job, phase: 'pushing' }, passing), true);
  assert.equal(mayRetry({ ...job, phase: 'queued' }, passing), false); // setting up is not waiting
  assert.equal(mayRetry({ ...job, phase: 'done' }, passing), false);
  assert.equal(mayRetry({ ...job, phase: 'pushing', pushed: true }, passing), false); // never a second pull request
  assert.equal(mayRetry(job, new RunError('git clone failed (exit 128)', 'fatal')), false); // a failed command is not passing
  assert.equal(mayRetry({ ...job, misses: MAX_MISSES - 1 }, passing), true);
  assert.equal(mayRetry({ ...job, misses: MAX_MISSES }, passing), false);
});

test('what the issue is told names what was going on, and a command\'s output', () => {
  assert.match(failureReport({ ...job, phase: 'queued' }, new RunError('git clone failed (exit 128)', 'fatal: no repo')),
    /The runner failed while setting up: git clone failed \(exit 128\): fatal: no repo/);
  assert.match(failureReport({ ...job, phase: 'pushing', costUsd: 1.5 }, new Error('boom')), /failed while pushing: boom/);
  assert.match(failureReport({ ...job, phase: 'pushing', costUsd: 1.5 }, new Error('boom')), /Model cost about \$1\.50/);
  assert.match(failureReport(job, 'odd'), /failed while finishing: odd/);
  // once pushed, the work is on the branch: only opening the pull request failed
  assert.match(failureReport({ ...job, pushed: true }, new Error('HTTP 422')), /^Pushed to `agent\/issue-7`, but opening the pull request failed\./);
});

test('outside JSON: a field is read only from an object, and text only from a string, number or true/false', () => {
  assert.equal(field({ a: 1 }, 'a'), 1);
  assert.equal(field(null, 'a'), undefined);
  assert.equal(field('a string', 'length'), undefined);
  assert.equal(isObj([]), true);
  assert.equal(text(17219135, ''), '17219135');
  assert.equal(text(true, ''), 'true');
  assert.equal(text(null, ''), '');
  assert.equal(text({ a: 1 }, 'fallback'), 'fallback'); // never "[object Object]"
});

const payload = (issue: Record<string, unknown>) => ({
  action: 'created', installation: { id: 42 },
  repository: { full_name: 'larsdav/home', name: 'home', owner: { login: 'larsdav' }, default_branch: 7, private: true },
  issue: { number: 7, title: 'Bar on phones', state: 'open', ...issue },
  comment: { id: 99, body: '/agent fix it', html_url: 'h', user: { login: 'LarsDav', id: 17219135, type: 'User' } },
});

test('a webhook read field by field: a numeric account id matches, a missing body is empty, odd fields fall back', () => {
  const r = readTrigger('issue_comment', payload({ body: null }), { repos: listOf('larsdav/home'), users: listOf('17219135') });
  assert.ok(r.ok);
  assert.deepEqual(r.ok && [r.trigger.body, r.trigger.defaultBranch, r.trigger.user], ['', 'main', 'LarsDav']);
  const notOne = readTrigger('issue_comment', { ...payload({}), comment: 'x' }, { repos: listOf('larsdav/home'), users: listOf('17219135') });
  assert.deepEqual(notOne, { ok: false, why: 'not a comment' });
});

test('an installation token answer without a token is refused, not kept', async () => {
  forgetTokens();
  const pem = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' }) as string;
  const f = (() => Promise.resolve(Response.json({ expires_at: '2099-01-01T00:00:00Z' }, { status: 201 }))) as typeof fetch;
  await assert.rejects(repoToken({ GITHUB_APP_ID: '1', GITHUB_APP_PRIVATE_KEY: pem, f }, { installationId: 42, fullName: 'larsdav/home' }, 'worker'),
    /installation token: an answer without a token/);
});
