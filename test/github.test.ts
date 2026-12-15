// The webhook's signature, the /agent command and who may give it, the gate's pull request deliveries, the App's JWT, and what a push writes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, generateKeyPairSync, createVerify } from 'node:crypto';
import { appJwt, branchFor, chooseBase, deployBranch, listOf, parseCommand, prBranch, pushAllowed, pushedRefs, readGateRequest, readTrigger, safeBranch, sandboxName, verifySignature } from '../src/github.ts';

const enc = new TextEncoder();

test('a delivery counts only with the signature of its exact body', async () => {
  const body = enc.encode('{"action":"created"}');
  const sig = `sha256=${createHmac('sha256', 's3cret').update(body).digest('hex')}`;
  assert.equal(await verifySignature('s3cret', body, sig), true);
  assert.equal(await verifySignature('s3cret', body, sig.toUpperCase().replace('SHA256', 'sha256')), true);
  assert.equal(await verifySignature('other', body, sig), false);
  assert.equal(await verifySignature('s3cret', enc.encode('{"action":"edited"}'), sig), false);
  assert.equal(await verifySignature('s3cret', body, null), false);
  assert.equal(await verifySignature('s3cret', body, `sha1=${'a'.repeat(40)}`), false);
  assert.equal(await verifySignature('', body, sig), false); // no secret set: nothing passes
});

test('the command: a comment that starts with /agent, the rest is the task', () => {
  assert.equal(parseCommand('/agent add a dark mode toggle'), 'add a dark mode toggle');
  assert.equal(parseCommand('  /agent\nfix the footer\n\nand the header'), 'fix the footer\n\nand the header');
  assert.equal(parseCommand('/agent'), '');
  assert.equal(parseCommand('/agents do it'), null);
  assert.equal(parseCommand('/agentx'), null);
  assert.equal(parseCommand('please /agent do it'), null);
  assert.equal(parseCommand(null), null);
});

const payload = (over: Record<string, unknown> = {}) => ({
  action: 'created', installation: { id: 42 },
  repository: { full_name: 'larsdav/home', name: 'home', owner: { login: 'larsdav' }, default_branch: 'main', private: true },
  issue: { number: 7, title: 'Bar on phones', body: 'It wraps', state: 'open' },
  comment: { id: 99, body: '/agent fix it', html_url: 'https://github.com/larsdav/home/issues/7#issuecomment-99', user: { login: 'LarsDav', id: 17219135, type: 'User' } },
  ...over,
});
const allowed = { repos: listOf('larsdav/home, larsdav/notes'), users: listOf('17219135') };

test('only a new /agent comment, by a listed person, on a listed repository, starts anything', () => {
  const ok = readTrigger('issue_comment', payload(), allowed);
  assert.ok(ok.ok);
  assert.deepEqual(ok.ok && [ok.trigger.fullName, ok.trigger.number, ok.trigger.task, ok.trigger.isPull, ok.trigger.installationId, ok.trigger.user], ['larsdav/home', 7, 'fix it', false, 42, 'LarsDav']);
  const why = (e: string | null, p: unknown) => { const r = readTrigger(e, p, allowed); return r.ok ? 'ok' : r.why; };
  assert.equal(why('issues', payload()), 'event issues');
  assert.equal(why('issue_comment', payload({ action: 'edited' })), 'action edited'); // editing an old comment starts nothing
  assert.equal(why('issue_comment', payload({ comment: { ...payload().comment, user: { login: 'someone', id: 1, type: 'User' } } })), 'user not allowed');
  // the id counts, not the login: someone who takes over the name later is still not allowed
  assert.equal(why('issue_comment', payload({ comment: { ...payload().comment, user: { login: 'larsdav', id: 99, type: 'User' } } })), 'user not allowed');
  assert.equal(readTrigger('issue_comment', payload(), { ...allowed, users: listOf('larsdav') }).ok, true); // a login still works when listed
  // an account whose login is the digits of an allowed id is not that account
  assert.equal(why('issue_comment', payload({ comment: { ...payload().comment, user: { login: '17219135', id: 1, type: 'User' } } })), 'user not allowed');
  assert.equal(why('issue_comment', payload({ comment: { ...payload().comment, user: { login: 'larsdav', type: 'Bot' } } })), 'not a person');
  assert.equal(why('issue_comment', payload({ comment: { ...payload().comment, body: 'looks good' } })), 'no command');
  assert.equal(why('issue_comment', payload({ repository: { ...payload().repository, full_name: 'larsdav/budget' } })), 'repository not allowed');
  assert.equal(why('issue_comment', payload({ installation: undefined })), 'no installation');
  assert.equal(why('issue_comment', payload({ issue: { ...payload().issue, state: 'closed' } })), 'closed');
  const pr = readTrigger('issue_comment', payload({ issue: { ...payload().issue, pull_request: { url: 'x' } } }), allowed);
  assert.ok(pr.ok && pr.trigger.isPull);
});

test('branches and sandbox names', () => {
  assert.equal(branchFor(7), 'agent/issue-7');
  assert.ok(safeBranch('agent/issue-7'));
  for (const b of ['main', 'agent/../main', 'agent/x y', 'agent/', 'agent/x.lock', '-agent/x']) assert.equal(safeBranch(b), false, b);
  // by branch: an issue and its pull request (same branch) share one sandbox, so they never run at once
  assert.equal(sandboxName('larsdav/home', 'agent/issue-7'), 'larsdav-home-issue-7');
  assert.equal(sandboxName('Lars.Dav/Some_Repo', 'agent/issue-12'), 'lars-dav-some-repo-issue-12');
  const long = sandboxName(`${'a'.repeat(80)}/b`, 'agent/issue-123456');
  assert.ok(long.length <= 63 && long.endsWith('-issue-123456') && /^[a-z0-9][a-z0-9-]*$/.test(long));
});

test('a pull request is worked on only when it is the runner\'s own', () => {
  const pr = (ref: string, repo: string | null = 'larsdav/home') => ({ head: { ref, repo: repo === null ? null : { full_name: repo } } });
  assert.equal(prBranch(pr('agent/issue-7'), 'larsdav/home'), 'agent/issue-7');
  assert.equal(prBranch(pr('main'), 'larsdav/home'), null);
  assert.equal(prBranch(pr('feature/x'), 'larsdav/home'), null);
  assert.equal(prBranch(pr('agent/issue-7', 'someone/home'), 'larsdav/home'), null); // a fork's branch of the same name
  assert.equal(prBranch(pr('agent/issue-7', null), 'larsdav/home'), null); // its fork was deleted
  assert.equal(prBranch(pr('agent/../main'), 'larsdav/home'), null);
});

test('the base is the factory\'s deploy branch when it names one', () => {
  assert.equal(deployBranch('# Branches nobody pushes to\n# The first deploys\nmain\nccr-5e05b020-ot79gg\n'), 'main');
  assert.equal(deployBranch('# only comments\n'), null);
  assert.equal(deployBranch(null), null);
  assert.equal(deployBranch('--upload-pack=evil\n'), null);
  const file = '# Branches nobody pushes to\nmain\nccr-5e05b020-ot79gg\n';
  // larsdav/languages: GitHub's default is an older branch without the file; main has it and names itself
  assert.equal(chooseBase('ccr-5e05b020-ot79gg', ['ccr-5e05b020-ot79gg', 'main'], { 'ccr-5e05b020-ot79gg': null, main: file }), 'main');
  assert.equal(chooseBase('main', ['main', 'feature'], { main: file }), 'main');
  assert.equal(chooseBase('trunk', ['trunk'], { trunk: null }), 'trunk'); // no file anywhere: GitHub's default
  assert.equal(chooseBase('main', ['main'], { main: '# names a branch that is gone\nrelease\n' }), 'main');
});

test('the App JWT is signed with the PKCS #1 key GitHub hands out, and good for under 10 minutes', async () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs1', format: 'pem' }) as string;
  for (const key of [pem, pem.replace(/\n/g, '\\n'), privateKey.export({ type: 'pkcs8', format: 'pem' }) as string]) {
    const jwt = await appJwt('12345', key, 1_800_000_000);
    const [h, p, s] = jwt.split('.');
    assert.deepEqual(JSON.parse(Buffer.from(h, 'base64url').toString()), { alg: 'RS256', typ: 'JWT' });
    const claims = JSON.parse(Buffer.from(p, 'base64url').toString());
    assert.deepEqual(claims, { iat: 1_800_000_000 - 60, exp: 1_800_000_000 + 540, iss: '12345' });
    assert.ok(claims.exp - claims.iat <= 600);
    assert.ok(createVerify('RSA-SHA256').update(`${h}.${p}`).verify(publicKey, Buffer.from(s, 'base64url')));
  }
  await assert.rejects(appJwt('1', 'not a key', 0), /not a PEM private key/);
});

const pkt = (s: string) => (s.length + 4).toString(16).padStart(4, '0') + s;
const sha = (c: string) => c.repeat(40);
test('a push names the branches it writes before its pack; anything else is refused', () => {
  const push = (...lines: string[]) => enc.encode(`${lines.join('')}0000PACK...`);
  assert.deepEqual(pushedRefs(push(pkt(`${sha('0')} ${sha('a')} refs/heads/agent/issue-7\0report-status side-band-64k\n`))), ['refs/heads/agent/issue-7']);
  assert.deepEqual(pushedRefs(push(pkt(`shallow ${sha('c')}\n`), pkt(`${sha('a')} ${sha('b')} refs/heads/agent/issue-7\0caps\n`), pkt(`${sha('a')} ${sha('0')} refs/heads/main\n`))),
    ['refs/heads/agent/issue-7', 'refs/heads/main']);
  assert.deepEqual(pushedRefs(enc.encode('0000')), []); // git's probe before a large push writes nothing
  assert.equal(pushedRefs(enc.encode('0000PACK')), null);
  assert.equal(pushedRefs(push(pkt('push-cert\0caps\n'))), null);
  assert.equal(pushedRefs(enc.encode('zzzz')), null);
  assert.equal(pushedRefs(enc.encode('00ff' + 'x')), null); // longer than the body
  assert.equal(pushedRefs(enc.encode(pkt(`${sha('0')} ${sha('a')} refs/heads/x\n`))), null); // no flush
  // the rule on top: the run's own branch only
  const to = (ref: string) => push(pkt(`${sha('0')} ${sha('a')} ${ref}\0caps\n`));
  assert.equal(pushAllowed(to('refs/heads/agent/issue-7'), 'agent/issue-7'), true);
  assert.equal(pushAllowed(to('refs/heads/main'), 'agent/issue-7'), false);
  assert.equal(pushAllowed(to('refs/heads/agent/issue-8'), 'agent/issue-7'), false);
  assert.equal(pushAllowed(to('refs/tags/v1'), 'agent/issue-7'), false);
  assert.equal(pushAllowed(push(pkt(`${sha('0')} ${sha('a')} refs/heads/agent/issue-7\0caps\n`), pkt(`${sha('a')} ${sha('b')} refs/heads/main\n`)), 'agent/issue-7'), false);
  assert.equal(pushAllowed(enc.encode('0000'), 'agent/issue-7'), true);
  assert.equal(pushAllowed(enc.encode('garbage'), 'agent/issue-7'), false);
});

// ---- the gate: which pull request deliveries ask for a review ----

const prPayload = (over: Record<string, unknown> = {}, pr: Record<string, unknown> = {}) => ({
  action: 'opened', installation: { id: 42 },
  repository: { full_name: 'larsdav/home', name: 'home', owner: { login: 'larsdav' } },
  pull_request: { number: 12, draft: false, head: { sha: 'a'.repeat(40), repo: { full_name: 'larsdav/home' } }, ...pr },
  ...over,
});

test('the gate: a pull request opened, reopened, pushed to or made ready, on a listed repository, asks for a review', () => {
  for (const action of ['opened', 'reopened', 'synchronize', 'ready_for_review']) {
    assert.deepEqual(readGateRequest('pull_request', prPayload({ action }), allowed.repos),
      { ok: true, request: { fullName: 'larsdav/home', number: 12, sha: 'a'.repeat(40), installationId: 42 } });
  }
  const why = (event: string | null, p: unknown) => { const r = readGateRequest(event, p, allowed.repos); return r.ok ? 'asked' : r.why; };
  assert.equal(why('pull_request', prPayload({ action: 'closed' })), 'action closed');
  assert.equal(why('pull_request', prPayload({ action: 'labeled' })), 'action labeled');
  assert.equal(why('issue_comment', prPayload()), 'event issue_comment');
  assert.equal(why('pull_request', prPayload({}, { draft: true })), 'draft');
  assert.equal(why('pull_request', prPayload({}, { head: { sha: 'a'.repeat(40), repo: { full_name: 'someone/home' } } })), 'from a fork');
  assert.equal(why('pull_request', prPayload({}, { head: { sha: 'a'.repeat(40), repo: null } })), 'from a fork'); // a deleted fork
  assert.equal(why('pull_request', prPayload({ repository: { full_name: 'larsdav/other' } }, { head: { sha: 'a'.repeat(40), repo: { full_name: 'larsdav/other' } } })), 'repository not allowed');
  assert.equal(why('pull_request', prPayload({}, { head: { sha: 'not-a-sha', repo: { full_name: 'larsdav/home' } } })), 'no commit');
  assert.equal(why('pull_request', prPayload({ installation: {} })), 'no installation');
  assert.equal(why('pull_request', { action: 'opened' }), 'not a pull request');
});
