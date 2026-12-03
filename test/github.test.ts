// The webhook's signature, the /agent command and who may give it, the App's JWT, and what a push writes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, generateKeyPairSync, createVerify } from 'node:crypto';
import { appJwt, branchFor, listOf, parseCommand, pushedRefs, readTrigger, safeBranch, sandboxName, verifySignature } from '../src/github.ts';

const enc = new TextEncoder();

test('a delivery counts only with the signature of its exact body', async () => {
  const body = enc.encode('{"action":"created"}');
  const sig = 'sha256=' + createHmac('sha256', 's3cret').update(body).digest('hex');
  assert.equal(await verifySignature('s3cret', body, sig), true);
  assert.equal(await verifySignature('s3cret', body, sig.toUpperCase().replace('SHA256', 'sha256')), true);
  assert.equal(await verifySignature('other', body, sig), false);
  assert.equal(await verifySignature('s3cret', enc.encode('{"action":"edited"}'), sig), false);
  assert.equal(await verifySignature('s3cret', body, null), false);
  assert.equal(await verifySignature('s3cret', body, 'sha1=' + 'a'.repeat(40)), false);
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

const payload = (over: any = {}) => ({
  action: 'created', installation: { id: 42 },
  repository: { full_name: 'larsdav/home', name: 'home', owner: { login: 'larsdav' }, default_branch: 'main', private: true },
  issue: { number: 7, title: 'Bar on phones', body: 'It wraps', state: 'open' },
  comment: { id: 99, body: '/agent fix it', html_url: 'https://github.com/larsdav/home/issues/7#issuecomment-99', user: { login: 'LarsDav', type: 'User' } },
  ...over,
});
const allowed = { repos: listOf('larsdav/home, larsdav/notes'), users: listOf('larsdav') };

test('only a new /agent comment, by a listed person, on a listed repository, starts anything', () => {
  const ok = readTrigger('issue_comment', payload(), allowed);
  assert.ok(ok.ok);
  assert.deepEqual(ok.ok && [ok.trigger.fullName, ok.trigger.number, ok.trigger.task, ok.trigger.isPull, ok.trigger.installationId, ok.trigger.user], ['larsdav/home', 7, 'fix it', false, 42, 'LarsDav']);
  const why = (e: string | null, p: any) => { const r = readTrigger(e, p, allowed); return r.ok ? 'ok' : r.why; };
  assert.equal(why('issues', payload()), 'event issues');
  assert.equal(why('issue_comment', payload({ action: 'edited' })), 'action edited'); // editing an old comment starts nothing
  assert.equal(why('issue_comment', payload({ comment: { ...payload().comment, user: { login: 'someone', type: 'User' } } })), 'user not allowed');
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
  assert.equal(sandboxName('larsdav/home', 7), 'larsdav-home-7');
  assert.equal(sandboxName('Lars.Dav/Some_Repo', 12), 'lars-dav-some-repo-12');
  const long = sandboxName('a'.repeat(80) + '/b', 123456);
  assert.ok(long.length <= 63 && long.endsWith('-123456') && /^[a-z0-9][a-z0-9-]*$/.test(long));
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
  const push = (...lines: string[]) => enc.encode(lines.join('') + '0000PACK...');
  assert.deepEqual(pushedRefs(push(pkt(`${sha('0')} ${sha('a')} refs/heads/agent/issue-7\0report-status side-band-64k\n`))), ['refs/heads/agent/issue-7']);
  assert.deepEqual(pushedRefs(push(pkt(`shallow ${sha('c')}\n`), pkt(`${sha('a')} ${sha('b')} refs/heads/agent/issue-7\0caps\n`), pkt(`${sha('a')} ${sha('0')} refs/heads/main\n`))),
    ['refs/heads/agent/issue-7', 'refs/heads/main']);
  assert.deepEqual(pushedRefs(enc.encode('0000')), []); // git's probe before a large push writes nothing
  assert.equal(pushedRefs(enc.encode('0000PACK')), null);
  assert.equal(pushedRefs(push(pkt('push-cert\0caps\n'))), null);
  assert.equal(pushedRefs(enc.encode('zzzz')), null);
  assert.equal(pushedRefs(enc.encode('00ff' + 'x')), null); // longer than the body
  assert.equal(pushedRefs(enc.encode(pkt(`${sha('0')} ${sha('a')} refs/heads/x\n`))), null); // no flush
});
