// GitHub, as pure functions: the webhook's signature, the /agent command and who may give it, the App's sign-in token,
// and which branch a push writes to. No network here; src/githubapi.ts makes the calls.

const enc = new TextEncoder();

/** A comma- or space-separated setting, lower-cased: "larsdav/home, larsdav/notes" -> ["larsdav/home", "larsdav/notes"]. */
export const listOf = (s: string | undefined) => (s ?? '').split(/[\s,]+/).map((x) => x.trim().toLowerCase()).filter(Boolean);

/** GitHub signs each delivery with the webhook secret: `X-Hub-Signature-256: sha256=<hex HMAC of the raw body>`. */
export async function verifySignature(secret: string, body: ArrayBuffer | Uint8Array<ArrayBuffer>, header: string | null): Promise<boolean> {
  if (!secret || !header) return false;
  const m = /^sha256=([0-9a-f]{64})$/i.exec(header.trim());
  if (!m) return false;
  const sig = new Uint8Array(m[1].match(/../g)!.map((h) => parseInt(h, 16)));
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
  return crypto.subtle.verify('HMAC', key, sig, body); // compares in constant time
}

/**
 * The command, from a comment that starts with `/agent`: the rest of the comment is the task (empty means "do what the
 * issue says"). Null for any other comment, and for `/agents` or `/agentfoo`.
 */
export function parseCommand(body: string | null | undefined): string | null {
  const m = /^\/agent(?:[ \t]+|\r?\n|$)([\s\S]*)$/.exec((body ?? '').trimStart());
  return m ? m[1].trim() : null;
}

export interface Trigger {
  owner: string; repo: string; fullName: string; defaultBranch: string; private: boolean;
  number: number; isPull: boolean; title: string; body: string;
  task: string; user: string; commentId: number; commentUrl: string; installationId: number;
}
export type Read = { ok: true; trigger: Trigger } | { ok: false; why: string };

/**
 * Whether a webhook delivery is a request to work: a new comment, by a person on the list, on an issue or pull request
 * in a repository on the list, that starts with /agent. Anything else is ignored without a reply, so nobody else can
 * make the runner write anything.
 */
export function readTrigger(event: string | null, p: any, allowed: { repos: string[]; users: string[] }): Read {
  if (event !== 'issue_comment') return { ok: false, why: `event ${event}` };
  if (p?.action !== 'created') return { ok: false, why: `action ${p?.action}` };
  const c = p.comment, issue = p.issue, repo = p.repository;
  if (!c || !issue || !repo) return { ok: false, why: 'not a comment' };
  if (c.user?.type !== 'User') return { ok: false, why: 'not a person' };
  const task = parseCommand(c.body);
  if (task == null) return { ok: false, why: 'no command' };
  const fullName = String(repo.full_name ?? '');
  if (!allowed.repos.includes(fullName.toLowerCase())) return { ok: false, why: 'repository not allowed' };
  const user = String(c.user?.login ?? '');
  // an entry of digits is an account id (a login given up can be taken by someone else), compared with the id only, so
  // an account whose login is those digits does not pass; any other entry is a login
  const ok = allowed.users.some((u) => (/^\d+$/.test(u) ? u === String(c.user?.id) : u === user.toLowerCase()));
  if (!ok) return { ok: false, why: 'user not allowed' };
  const installationId = Number(p.installation?.id);
  if (!Number.isInteger(installationId) || installationId <= 0) return { ok: false, why: 'no installation' };
  if (issue.state !== 'open') return { ok: false, why: 'closed' };
  return { ok: true, trigger: {
    owner: String(repo.owner?.login ?? fullName.split('/')[0]), repo: String(repo.name ?? fullName.split('/')[1]), fullName,
    defaultBranch: String(repo.default_branch || 'main'), private: !!repo.private,
    number: Number(issue.number), isPull: !!issue.pull_request, title: String(issue.title ?? ''), body: String(issue.body ?? ''),
    task, user, commentId: Number(c.id), commentUrl: String(c.html_url ?? ''), installationId,
  } };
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
  const tail = '-' + (branch.startsWith(BRANCH_PREFIX) ? branch.slice(BRANCH_PREFIX.length) : branch).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  const head = fullName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 63 - tail.length);
  return (head || 'repo') + tail;
}

/** The branch to work on for a comment on a pull request: only one of the runner's own (this repository, an agent/ branch). */
export function prBranch(pr: { head?: { ref?: string; repo?: { full_name?: string } | null } }, fullName: string): string | null {
  const ref = pr.head?.ref ?? '';
  return pr.head?.repo?.full_name?.toLowerCase() === fullName.toLowerCase() && safeBranch(ref) ? ref : null;
}

/** The deploy branch the factory names: the first line of .agents/protected-branches that is not a comment. */
export function deployBranch(protectedBranches: string | null): string | null {
  const line = (protectedBranches ?? '').split('\n').map((l) => l.trim()).find((l) => l && !l.startsWith('#'));
  return line && /^[A-Za-z0-9._/-]{1,200}$/.test(line) && !line.includes('..') && !line.startsWith('-') ? line : null;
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
    if (named && remotes.includes(named)) return named;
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
  const der = Uint8Array.from(atob(m[2].replace(/\s+/g, '')), (ch) => ch.charCodeAt(0));
  if (!m[1]) return der;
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
  const dec = new TextDecoder();
  const refs: string[] = [];
  for (let at = 0; ;) {
    if (at + 4 > body.length) return null;
    const len = parseInt(dec.decode(body.subarray(at, at + 4)), 16);
    if (!Number.isInteger(len) || !/^[0-9a-f]{4}$/i.test(dec.decode(body.subarray(at, at + 4)))) return null;
    if (len === 0) return refs.length || body.length === 4 ? refs : null;
    if (len < 4 || at + len > body.length) return null;
    const line = dec.decode(body.subarray(at + 4, at + len)).split('\0')[0].replace(/\n$/, '');
    at += len;
    if (line.startsWith('shallow ')) continue;
    const m = /^[0-9a-f]{40,64} [0-9a-f]{40,64} (refs\/\S+)$/.exec(line);
    if (!m) return null;
    refs.push(m[1]);
  }
}

/** A push may write only the run's own branch (or be git's empty probe); anything else is refused before GitHub sees it. */
export const pushAllowed = (body: Uint8Array, branch: string) => {
  const refs = pushedRefs(body);
  return !!refs && refs.every((r) => r === `refs/heads/${branch}`);
};
