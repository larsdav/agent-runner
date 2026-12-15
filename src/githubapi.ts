// GitHub's REST API, as the App: installation tokens narrowed to one repository, and the few calls the runner makes.
import { appJwt } from './github.ts';
import { field } from './json.ts';

export interface AppCreds { GITHUB_APP_ID: string; GITHUB_APP_PRIVATE_KEY: string }
type Fetch = typeof fetch;
/** The network and the clock, given only by tests (a stub network, a fixed time). */
export interface Io { f?: Fetch; now?: number }
/** Who calls the API: an installation token, and the network (a stub in tests). */
export interface Caller { token: string; f?: Fetch | undefined }
/** One API call: the method, the path under api.github.com, and a JSON body when there is one. */
export interface ApiCall { method: string; path: string; body?: unknown }

const API = 'https://api.github.com';
const headers = (auth: string) => ({
  authorization: auth, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'agent-runner',
});

/**
 * What a token may do. `sandbox`: read and push code, nothing else (the container's git, through src/outbound.ts).
 * `worker`: read code, write issues and pull requests (the runner's own comments and pull requests). `gate`: read code,
 * pull requests and issues, and write its own check (src/gate.ts). Never more than one.
 */
export const SCOPES = {
  sandbox: { contents: 'write' },
  worker: { contents: 'read', issues: 'write', pull_requests: 'write' },
  gate: { contents: 'read', pull_requests: 'read', issues: 'read', checks: 'write' },
} as const;
export type Scope = keyof typeof SCOPES;

const kept = new Map<string, { token: string; until: number }>();

/** An installation token for one repository with one scope, kept per isolate until 5 minutes before it ends. */
export async function repoToken(app: AppCreds & Io, repo: { installationId: number; fullName: string }, scope: Scope): Promise<string> {
  const now = app.now ?? Date.now(), f = app.f ?? fetch;
  const key = `${repo.installationId}|${repo.fullName.toLowerCase()}|${scope}`;
  const hit = kept.get(key);
  if (hit && hit.until > now) return hit.token;
  const jwt = await appJwt(app.GITHUB_APP_ID, app.GITHUB_APP_PRIVATE_KEY, Math.floor(now / 1000));
  const res = await f(`${API}/app/installations/${repo.installationId}/access_tokens`, {
    method: 'POST', headers: { ...headers(`Bearer ${jwt}`), 'content-type': 'application/json' },
    body: JSON.stringify({ repositories: [repo.fullName.split('/')[1]], permissions: SCOPES[scope] }),
  });
  if (!res.ok) throw new Error(`installation token: HTTP ${res.status}`); // the body can echo the request; not logged
  const j: unknown = await res.json();
  const token = field(j, 'token'), expires = field(j, 'expires_at');
  if (typeof token !== 'string' || typeof expires !== 'string') throw new Error('installation token: an answer without a token');
  kept.set(key, { token, until: Date.parse(expires) - 5 * 60_000 });
  return token;
}
export const forgetTokens = () => { kept.clear(); };

/**
 * One API call with an installation token. Throws with the status (never the body) when GitHub refuses. The answer is
 * GitHub's JSON taken as `T` unchecked (a trust boundary): callers read it with optional fields or checks of their own.
 */
export async function gh<T>(by: Caller, call: ApiCall): Promise<T> {
  const f = by.f ?? fetch, auth = headers(`token ${by.token}`);
  const init: RequestInit = call.body === undefined ? { method: call.method, headers: auth }
    : { method: call.method, headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify(call.body) };
  const res = await f(API + call.path, init);
  if (!res.ok) throw new Error(`GitHub ${call.method} ${call.path.replace(/\?.*$/, '')}: HTTP ${res.status}`);
  return (res.status === 204 ? null : await res.json()) as T;
}

export const comment = (by: Caller, issue: { fullName: string; number: number }, body: string) =>
  gh<unknown>(by, { method: 'POST', path: `/repos/${issue.fullName}/issues/${issue.number}/comments`, body: { body } });
export const react = (by: Caller, on: { fullName: string; commentId: number }, content: string) =>
  gh<unknown>(by, { method: 'POST', path: `/repos/${on.fullName}/issues/comments/${on.commentId}/reactions`, body: { content } });
