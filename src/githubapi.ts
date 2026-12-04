// GitHub's REST API, as the App: installation tokens narrowed to one repository, and the few calls the runner makes.
import { appJwt } from './github.ts';

export interface AppCreds { GITHUB_APP_ID: string; GITHUB_APP_PRIVATE_KEY: string }
type Fetch = typeof fetch;
const API = 'https://api.github.com';
const headers = (auth: string) => ({
  authorization: auth, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'agent-runner',
});

/**
 * What a token may do. `sandbox`: read and push code, nothing else (the container's git, through src/outbound.ts).
 * `worker`: read code, write issues and pull requests (the runner's own comments and pull requests). Never both.
 */
export const SCOPES = {
  sandbox: { contents: 'write' },
  worker: { contents: 'read', issues: 'write', pull_requests: 'write' },
} as const;
export type Scope = keyof typeof SCOPES;

const kept = new Map<string, { token: string; until: number }>();

/** An installation token for one repository with one scope, kept per isolate until 5 minutes before it ends. */
export async function repoToken(creds: AppCreds, installationId: number, fullName: string, scope: Scope, f: Fetch = fetch, now = Date.now()): Promise<string> {
  const key = `${installationId}|${fullName.toLowerCase()}|${scope}`;
  const hit = kept.get(key);
  if (hit && hit.until > now) return hit.token;
  const jwt = await appJwt(creds.GITHUB_APP_ID, creds.GITHUB_APP_PRIVATE_KEY, Math.floor(now / 1000));
  const res = await f(`${API}/app/installations/${installationId}/access_tokens`, {
    method: 'POST', headers: { ...headers(`Bearer ${jwt}`), 'content-type': 'application/json' },
    body: JSON.stringify({ repositories: [fullName.split('/')[1]], permissions: SCOPES[scope] }),
  });
  if (!res.ok) throw new Error(`installation token: HTTP ${res.status}`); // the body can echo the request; not logged
  const j = await res.json() as { token: string; expires_at: string };
  kept.set(key, { token: j.token, until: Date.parse(j.expires_at) - 5 * 60_000 });
  return j.token;
}
export const forgetTokens = () => kept.clear();

/** One API call with an installation token. Throws with the status (never the body) when GitHub refuses. */
export async function gh<T = any>(token: string, method: string, path: string, body?: unknown, f: Fetch = fetch): Promise<T> {
  const res = await f(API + path, {
    method, headers: { ...headers(`token ${token}`), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`GitHub ${method} ${path.replace(/\?.*$/, '')}: HTTP ${res.status}`);
  return (res.status === 204 ? null : await res.json()) as T;
}

export const comment = (token: string, fullName: string, number: number, text: string, f?: Fetch) =>
  gh(token, 'POST', `/repos/${fullName}/issues/${number}/comments`, { body: text }, f);
export const react = (token: string, fullName: string, commentId: number, content: string, f?: Fetch) =>
  gh(token, 'POST', `/repos/${fullName}/issues/comments/${commentId}/reactions`, { content }, f);
