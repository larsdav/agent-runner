// GitHub, as pure functions: the webhook's signature, the /agent command and who may give it, which pull requests the
// gate reviews, the App's sign-in token, and which branch a push writes to. No network here; src/githubapi.ts makes the calls.
import { field, isObj, text, type Obj } from './json.ts';

const enc = new TextEncoder();

/** A comma- or space-separated setting, lower-cased: "larsdav/home, larsdav/notes" -> ["larsdav/home", "larsdav/notes"]. */
export const listOf = (s: string | undefined) => (s ?? '').split(/[\s,]+/).map((x) => x.trim().toLowerCase()).filter(Boolean);

/** GitHub signs each delivery with the webhook secret: `X-Hub-Signature-256: sha256=<hex HMAC of the raw body>`. */
export async function verifySignature(secret: string, body: ArrayBuffer | Uint8Array<ArrayBuffer>, header: string | null): Promise<boolean> {
  if (secret === '' || header === null) return false;
  const hex = /^sha256=([0-9a-f]{64})$/i.exec(header.trim())?.[1];
  if (hex === undefined) return false;
  const sig = new Uint8Array((hex.match(/../g) ?? []).map((h) => parseInt(h, 16)));
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
  return crypto.subtle.verify('HMAC', key, sig, body); // compares in constant time
}

/**
 * The command, from a comment that starts with `/agent`: the rest of the comment is the task (empty means "do what the
 * issue says"). Null for any other comment, and for `/agents` or `/agentfoo`.
 */
export function parseCommand(body: string | null | undefined): string | null {
  const m = /^\/agent(?:[ \t]+|\r?\n|$)([\s\S]*)$/.exec((body ?? '').trimStart());
  return m?.[1]?.trim() ?? null;
}

export interface Trigger {
  owner: string; repo: string; fullName: string; defaultBranch: string; private: boolean;
  number: number; isPull: boolean; title: string; body: string;
  task: string; user: string; commentId: number; commentUrl: string; installationId: number;
}
export type Read = { ok: true; trigger: Trigger } | { ok: false; why: string };

const nonEmpty = (x: unknown, fallback: string): string => (typeof x === 'string' && x !== '' ? x : fallback);

/** An entry of digits is an account id (a login given up can be taken by someone else), compared with the id only, so
 * an account whose login is those digits does not pass; any other entry is a login. */
const userAllowed = (users: string[], author: unknown, login: string) =>
  users.some((u) => (/^\d+$/.test(u) ? u === text(field(author, 'id'), '') : u === login.toLowerCase()));

interface Parts { c: Obj; issue: Obj; repo: Obj; installationId: number }

/** The comment, issue and repository of a new comment event, or why it is not one. */
function partsOf(event: string | null, p: unknown): Parts | string {
  if (event !== 'issue_comment') return `event ${String(event)}`;
  const action = field(p, 'action');
  if (action !== 'created') return `action ${String(action)}`;
  const c = field(p, 'comment'), issue = field(p, 'issue'), repo = field(p, 'repository');
  if (!isObj(c) || !isObj(issue) || !isObj(repo)) return 'not a comment';
  return { c, issue, repo, installationId: Number(field(field(p, 'installation'), 'id')) };
}

function triggerOf(x: Parts, task: string, user: string): Trigger {
  const { c, issue, repo } = x, fullName = text(repo.full_name, '');
  return {
    owner: text(field(repo.owner, 'login'), fullName.split('/')[0] ?? ''), repo: text(repo.name, fullName.split('/')[1] ?? ''), fullName,
    defaultBranch: nonEmpty(repo.default_branch, 'main'), private: Boolean(repo.private),
    number: Number(issue.number), isPull: Boolean(issue.pull_request), title: text(issue.title, ''), body: text(issue.body, ''),
    task, user, commentId: Number(c.id), commentUrl: text(c.html_url, ''), installationId: x.installationId,
  };
}

/**
 * Whether a webhook delivery is a request to work: a new comment, by a person on the list, on an issue or pull request
 * in a repository on the list, that starts with /agent. Anything else is ignored without a reply, so nobody else can
 * make the runner write anything.
 */
export function readTrigger(event: string | null, p: unknown, allowed: { repos: string[]; users: string[] }): Read {
  const x = partsOf(event, p);
  if (typeof x === 'string') return { ok: false, why: x };
  const author = x.c.user;
  if (field(author, 'type') !== 'User') return { ok: false, why: 'not a person' };
  const body = x.c.body;
  const task = parseCommand(typeof body === 'string' ? body : null);
  if (task === null) return { ok: false, why: 'no command' };
  if (!allowed.repos.includes(text(x.repo.full_name, '').toLowerCase())) return { ok: false, why: 'repository not allowed' };
  const user = text(field(author, 'login'), '');
  if (!userAllowed(allowed.users, author, user)) return { ok: false, why: 'user not allowed' };
  if (!Number.isInteger(x.installationId) || x.installationId <= 0) return { ok: false, why: 'no installation' };
  if (x.issue.state !== 'open') return { ok: false, why: 'closed' };
  return { ok: true, trigger: triggerOf(x, task, user) };
}

// ---- the gate: a review of every pull request's latest commit ----

/** A pull request commit to review: where it is and how to reach it as the App. */
export interface GateRequest { fullName: string; number: number; sha: string; installationId: number }
export type GateRead = { ok: true; request: GateRequest } | { ok: false; why: string };
const GATE_ACTIONS = ['opened', 'reopened', 'synchronize', 'ready_for_review'];

/**
 * Whether a delivery asks for a review: a pull request opened, reopened, pushed to or marked ready, on a repository on
 * the list, from a branch of that repository. Drafts wait until they are ready; forks get no check (their code is
 * anyone's, and the App is not installed on them).
 */
export function readGateRequest(event: string | null, p: unknown, repos: string[]): GateRead {
  const x = pullOf(event, p);
  if (typeof x === 'string') return { ok: false, why: x };
  const head = field(x.pr, 'head');
  if (text(field(field(head, 'repo'), 'full_name'), '').toLowerCase() !== x.fullName.toLowerCase()) return { ok: false, why: 'from a fork' };
  if (!repos.includes(x.fullName.toLowerCase())) return { ok: false, why: 'repository not allowed' };
  const sha = text(field(head, 'sha'), ''), installationId = Number(field(field(p, 'installation'), 'id'));
  if (!/^[0-9a-f]{40,64}$/.test(sha)) return { ok: false, why: 'no commit' };
  if (!Number.isInteger(installationId) || installationId <= 0) return { ok: false, why: 'no installation' };
  return { ok: true, request: { fullName: x.fullName, number: Number(x.pr.number), sha, installationId } };
}

/** The pull request and repository of a delivery the gate acts on, or why it is not one. */
function pullOf(event: string | null, p: unknown): { pr: Obj; fullName: string } | string {
  if (event !== 'pull_request') return `event ${String(event)}`;
  const action = field(p, 'action'), pr = field(p, 'pull_request'), fullName = text(field(field(p, 'repository'), 'full_name'), '');
  if (!isObj(pr) || fullName === '') return 'not a pull request';
  if (typeof action !== 'string' || !GATE_ACTIONS.includes(action)) return `action ${String(action)}`;
  return pr.draft === true ? 'draft' : { pr, fullName };
}

/** The branch the runner works on for an issue. Its own pull requests' branches start with this prefix. */
export const BRANCH_PREFIX = 'agent/';
export const branchFor = (issue: number) => `${BRANCH_PREFIX}issue-${issue}`;
/** A branch name safe to pass to git as one argument: the runner's prefix, then plain characters. */
export const safeBranch = (b: string) => b.startsWith(BRANCH_PREFIX) && /^[A-Za-z0-9._/-]{1,200}$/.test(b) && !b.includes('..') && !b.endsWith('/') && !b.endsWith('.lock');

/**
 * One sandbox per branch, so an issue and its pull request (same branch) never run at once: a Durable Object name of 1
 * to 63 lower-case letters, digits and hyphens, e.g. "larsdav-home-issue-7".
 */
export function sandboxName(fullName: string, branch: string): string {
  const tail = `-${(branch.startsWith(BRANCH_PREFIX) ? branch.slice(BRANCH_PREFIX.length) : branch).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40)}`;
  const head = fullName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 63 - tail.length);
  return (head === '' ? 'repo' : head) + tail;
}

/** The branch to work on for a comment on a pull request: only one of the runner's own (this repository, an agent/ branch). */
export function prBranch(pr: { head?: { ref?: string; repo?: { full_name?: string } | null } }, fullName: string): string | null {
  const ref = pr.head?.ref ?? '';
  return pr.head?.repo?.full_name?.toLowerCase() === fullName.toLowerCase() && safeBranch(ref) ? ref : null;
}

/** The deploy branch the factory names: the first line of .agents/protected-branches that is not a comment. */
export function deployBranch(protectedBranches: string | null): string | null {
  const line = (protectedBranches ?? '').split('\n').map((l) => l.trim()).find((l) => l !== '' && !l.startsWith('#'));
  return line !== undefined && /^[A-Za-z0-9._/-]{1,200}$/.test(line) && !line.includes('..') && !line.startsWith('-') ? line : null;
}

/** Branches whose .agents/protected-branches is read for the base: GitHub's default first, then the usual names. */
export const baseCandidates = (defaultBranch: string) => [...new Set([defaultBranch, 'main', 'master'])];

/**
 * The branch a run starts from and its pull request goes into: the deploy branch the factory names, read from the first
 * candidate branch that has the file and names a branch that exists. GitHub's default branch can be another, older one
 * without the file (larsdav/languages), so it is not the only place looked. Else GitHub's default.
 */
export function chooseBase(defaultBranch: string, remotes: string[], fileOn: Record<string, string | null>): string {
  for (const b of baseCandidates(defaultBranch)) {
    const named = remotes.includes(b) ? deployBranch(fileOn[b] ?? null) : null;
    if (named !== null && remotes.includes(named)) return named;
  }
  return defaultBranch;
}

// ---- the App's sign-in token (a JWT signed with its private key, good for 10 minutes) ----

const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const derLength = (n: number) => {
  if (n < 0x80) return [n];
  const out: number[] = [];
  for (let x = n; x > 0; x >>= 8) out.unshift(x & 0xff);
  return [0x80 | out.length, ...out];
};

/**
 * The App's private key as WebCrypto wants it (PKCS #8). GitHub hands out PKCS #1 ("BEGIN RSA PRIVATE KEY"), which is
 * wrapped here with the rsaEncryption algorithm; a PKCS #8 key ("BEGIN PRIVATE KEY") is used as it is.
 */
export function pemToPkcs8(pem: string): Uint8Array<ArrayBuffer> {
  const m = /-----BEGIN (RSA )?PRIVATE KEY-----([\s\S]+?)-----END (RSA )?PRIVATE KEY-----/.exec(pem.replace(/\\n/g, '\n'));
  if (!m) throw new Error('GITHUB_APP_PRIVATE_KEY is not a PEM private key');
  const der = Uint8Array.from(atob((m[2] ?? '').replace(/\s+/g, '')), (ch) => ch.charCodeAt(0));
  if (m[1] === undefined) return der;
  const algorithm = [0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00];
  const inner = [0x02, 0x01, 0x00, ...algorithm, 0x04, ...derLength(der.length), ...der];
  return new Uint8Array([0x30, ...derLength(inner.length), ...inner]);
}

/** The JWT that asks GitHub for an installation token. Backdated a minute for clock drift; GitHub allows 10 minutes. */
export async function appJwt(appId: string, pem: string, nowS: number): Promise<string> {
  const key = await crypto.subtle.importKey('pkcs8', pemToPkcs8(pem), { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const part = (o: object) => b64url(enc.encode(JSON.stringify(o)));
  const unsigned = `${part({ alg: 'RS256', typ: 'JWT' })}.${part({ iat: nowS - 60, exp: nowS + 540, iss: appId })}`;
  return `${unsigned}.${b64url(new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, enc.encode(unsigned))))}`;
}

// ---- what a push writes ----

/**
 * The branches a `git push` over HTTPS updates, read from the start of its `git-receive-pack` request: pkt-lines of
 * "<old> <new> <ref>" up to the first flush, after any "shallow" lines. A lone flush is git's probe before a large
 * push (it updates nothing): []. Null when the request is not plainly one of those (a signed push, a malformed line),
 * so the caller refuses it.
 */
export function pushedRefs(body: Uint8Array): string[] | null {
  const refs: string[] = [];
  for (let at = 0; ;) {
    const len = pktLength(body, at);
    if (len === null) return null;
    if (len === 0) return refs.length > 0 || body.length === 4 ? refs : null;
    const line = pktLine(body, at, len);
    at += len;
    if (line.startsWith('shallow ')) continue;
    const ref = /^[0-9a-f]{40,64} [0-9a-f]{40,64} (refs\/\S+)$/.exec(line)?.[1];
    if (ref === undefined) return null;
    refs.push(ref);
  }
}

const dec = new TextDecoder();
/** The length of the pkt-line at `at` (0 for a flush), or null when there is no whole, well-formed one there. */
function pktLength(body: Uint8Array, at: number): number | null {
  if (at + 4 > body.length) return null;
  const head = dec.decode(body.subarray(at, at + 4));
  if (!/^[0-9a-f]{4}$/i.test(head)) return null;
  const len = parseInt(head, 16);
  if (len === 0) return 0;
  return len < 4 || at + len > body.length ? null : len;
}
/** A pkt-line's text, without its capabilities (after a NUL) and its newline. */
const pktLine = (body: Uint8Array, at: number, len: number) => (dec.decode(body.subarray(at + 4, at + len)).split('\0')[0] ?? '').replace(/\n$/, '');

/** A push may write only the run's own branch (or be git's empty probe); anything else is refused before GitHub sees it. */
export const pushAllowed = (body: Uint8Array, branch: string) => {
  const refs = pushedRefs(body);
  return refs !== null && refs.every((r) => r === `refs/heads/${branch}`);
};
