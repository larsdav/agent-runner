// The prompt, reading how Claude Code's run ended, and what the runner writes on GitHub.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildPrompt, prBody, readOutcome, say } from '../src/words.ts';
import type { Trigger } from '../src/github.ts';

const t: Trigger = {
  owner: 'larsdav', repo: 'home', fullName: 'larsdav/home', defaultBranch: 'main', private: true, number: 7, isPull: false,
  title: 'Bar on phones', body: 'It wraps at 360px.', task: 'fix it', user: 'larsdav', commentId: 1,
  commentUrl: 'https://github.com/larsdav/home/issues/7#issuecomment-1', installationId: 42,
};

test('the prompt names the repository, branch, request and the rules, and fences the issue text as information', () => {
  const p = buildPrompt(t, 'agent/issue-7', false);
  assert.match(p, /clone of larsdav\/home, on the branch agent\/issue-7, for issue #7, "Bar on phones"/);
  assert.match(p, /<request>\nfix it\n<\/request>/);
  assert.match(p, /<issue>\nIt wraps at 360px\.\n<\/issue>/);
  assert.match(p, /AGENTS\.md/);
  assert.match(p, /\.agents\/check\.sh/);
  assert.match(p, /Do not push/);
  assert.match(buildPrompt({ ...t, task: '' }, 'agent/issue-7', false), /Do what the issue below asks/);
  const huge = buildPrompt({ ...t, body: 'x'.repeat(500_000), task: 'y'.repeat(500_000) }, 'agent/issue-7', false);
  assert.ok(new TextEncoder().encode(huge).byteLength < 64 * 1024, 'well under the 128 KiB a single argument may be');
});

test('how the run ended: the last result event says, and is_error wins over a clean exit', () => {
  const ev = (o: object) => JSON.stringify(o);
  const lines = [ev({ type: 'assistant' }), ev({ type: 'result', subtype: 'success', is_error: false, result: 'Fixed the wrap.', total_cost_usd: 1.234 }), ''].join('\n');
  assert.deepEqual(readOutcome(lines, 0, ''), { ok: true, summary: 'Fixed the wrap.', costUsd: 1.234 });
  assert.deepEqual(readOutcome(ev({ type: 'result', subtype: 'success', is_error: true, result: 'API Error: 401' }), 0, ''), { ok: false, error: 'API Error: 401', costUsd: null });
  assert.deepEqual(readOutcome(ev({ type: 'result', subtype: 'error_max_budget_usd', is_error: true, total_cost_usd: 10.02 }), 1, ''), { ok: false, error: 'error_max_budget_usd', costUsd: 10.02 });
  const none = readOutcome('{"type":"assist', 127, 'sh: claude: not found');
  assert.equal(none.ok, false);
  assert.match(!none.ok ? none.error : '', /exited with 127[\s\S]*claude: not found/);
});

test('what it says on GitHub', () => {
  assert.match(say.opened('https://github.com/larsdav/home/pull/8', 1.234), /Opened https:\/\/github\.com\/larsdav\/home\/pull\/8\. Model cost about \$1\.23\. Nothing is merged/);
  assert.match(say.failed('boom ``` x', null), /```\nboom ''' x\n```/); // the error cannot close the fence
  const body = prBody(t, { summary: 'Fixed the wrap.', commits: ['Bar: no wrap at 360px'], usd: 0.5, checked: true });
  assert.match(body, /## What changed\nFixed the wrap\.\n\nCloses #7/);
  assert.match(body, /- Bar: no wrap at 360px/);
  assert.match(body, /`\.agents\/check\.sh` passed in the sandbox[\s\S]*CI's `check` on this pull request is the one to trust/);
  assert.match(prBody(t, { summary: '', commits: [], usd: null, checked: false }), /no `\.agents\/check\.sh`[\s\S]*CI on this pull request is the only check/);
  assert.match(say.prFailed('agent/issue-7', 'GitHub POST /repos/larsdav/home/pulls: HTTP 422', 2), /^Pushed to `agent\/issue-7`, but opening the pull request failed\. Model cost about \$2\.00\./);
});
