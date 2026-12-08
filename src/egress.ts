// What the sandbox may reach, and with which credential. Every request the container makes goes through src/outbound.ts,
// which hands it to handleOutbound here: anything not listed is refused, and a credential is added only where allowed.
import { pushAllowed } from './github.ts';

export interface EgressRules {
  /** The AI Gateway's address for this account and gateway, e.g. https://gateway.ai.cloudflare.com/v1/<acct>/<id>. */
  gateway: string;
  /** "owner/name": the one repository this sandbox works on. */
  repo: string;
  /** Hosts the sandbox may read from with no credential (package registries), GET and HEAD only. */
  publicHosts: string[];
}

export type Decision =
  | { kind: 'gateway' } // Anthropic, through David's gateway: the Worker adds the gateway token
  | { kind: 'git-read' } // clone and fetch of the one repository: the Worker adds a code-only token for it
  | { kind: 'git-push' } // a push: allowed only to the run's own branch, checked on the request body
  | { kind: 'public' } // a package download: passed on with no credential
  | { kind: 'deny'; why: string };

const deny = (why: string): Decision => ({ kind: 'deny', why });

/** What is wrong with the address itself, whatever its host: not HTTPS, or credentials or a port in it. */
function badAddress(url: URL): Decision | null {
  if (url.protocol !== 'https:') return deny(`${url.hostname} is reachable only over HTTPS`);
  if (url.username !== '' || url.password !== '' || (url.port !== '' && url.port !== '443')) return deny('no credentials or ports in the address');
  return null;
}

export function decide(url: URL, method: string, rules: EgressRules): Decision {
  const bad = badAddress(url);
  if (bad) return bad;
  const host = url.hostname.toLowerCase();
  // an encoded "/" or "." could walk the path somewhere a prefix check does not see
  const encoded = /%2e|%2f|%5c/i.test(url.pathname);
  const gw = new URL(rules.gateway);
  if (host === gw.hostname) return encoded ? deny('only Anthropic through this gateway') : toGateway(url, method, gw);
  if (host === 'github.com') return encoded ? deny('only this repository on github.com') : toGithub(url, method, rules.repo);
  if (rules.publicHosts.includes(host)) {
    return method === 'GET' || method === 'HEAD' ? { kind: 'public' } : deny(`${host} is read only from here`);
  }
  return deny(`${host} is not reachable from this sandbox`);
}

/** Only the Anthropic route: no other provider, and not the universal endpoint (which names its provider in the body). */
function toGateway(url: URL, method: string, gw: URL): Decision {
  const anthropic = `${gw.pathname.replace(/\/+$/, '')}/anthropic/`;
  if (!url.pathname.startsWith(anthropic)) return deny('only Anthropic through this gateway');
  return method === 'POST' || method === 'GET' ? { kind: 'gateway' } : deny('unexpected model request');
}

/** git's smart HTTP: /<owner>/<name>(.git)/info/refs?service=..., /git-upload-pack (fetch), /git-receive-pack (push). */
function toGithub(url: URL, method: string, repo: string): Decision {
  const path = gitPath(url, repo);
  if (path === null) return deny('only this repository on github.com');
  const refs = path === 'info/refs';
  // the ref listing is a GET that names its service; the exchange itself is a POST to the service's own path
  if (method !== (refs ? 'GET' : 'POST')) return deny('unexpected git request');
  const service = refs ? url.searchParams.get('service') : path;
  if (service === 'git-upload-pack') return { kind: 'git-read' };
  if (service === 'git-receive-pack') return refs ? { kind: 'git-read' } : { kind: 'git-push' };
  return deny('unexpected git request');
}
/** The git endpoint asked for (info/refs, git-upload-pack or git-receive-pack) when the path is this repository's. */
function gitPath(url: URL, repo: string): string | null {
  const m = /^\/([^/]+)\/([^/]+?)(?:\.git)?\/(info\/refs|git-upload-pack|git-receive-pack)$/.exec(url.pathname);
  if (!m || `${m[1] ?? ''}/${m[2] ?? ''}`.toLowerCase() !== repo.toLowerCase()) return null;
  return m[3] ?? null;
}

/**
 * The sandbox's headers with every credential it could have set taken out (and every `cf-aig-*` header, which would
 * change the gateway's own cost figures, cache or limits), so the only credential that leaves is the one added here.
 */
export function cleanHeaders(h: Headers): Headers {
  const out = new Headers();
  for (const [k, v] of h) {
    if (/^(authorization|proxy-authorization|cookie|x-api-key|cf-aig-.*|cf-access-.*)$/i.test(k)) continue;
    // hop-by-hop: they describe the sandbox's connection, not this request, and fetch frames the body itself
    if (/^(transfer-encoding|expect|connection|keep-alive|upgrade|te|trailer|proxy-connection)$/i.test(k)) continue;
    out.append(k, v);
  }
  return out;
}

/** A push is read whole to check its branches before it is sent on; a larger one is refused with a reason. */
export const MAX_PUSH_BYTES = 50 * 1024 * 1024; // well inside an isolate's 128 MB, which other requests share

export interface OutboundDeps {
  rules: EgressRules;
  /** The run's own branch: the only one a push may write. */
  branch: string;
  gatewayToken: string;
  /** The Basic header for git, with a code-only token for the one repository. Asked for only when needed. */
  gitAuth: () => Promise<string>;
  fetch: typeof fetch;
}

const refuse = (why: string) => new Response(`${why}\n`, { status: 403 });

export async function handleOutbound(request: Request, d: OutboundDeps): Promise<Response> {
  const url = new URL(request.url);
  const decision = decide(url, request.method, d.rules);
  const headers = cleanHeaders(request.headers);
  // a redirect is never followed here with a credential attached; the sandbox sees it and may ask again (and be checked)
  const send = (init: RequestInit) => d.fetch(url, { method: request.method, headers, redirect: 'manual', ...init });
  switch (decision.kind) {
    case 'deny':
      return refuse(decision.why);
    case 'public':
      return send({ body: request.body });
    case 'gateway':
      // Claude Code needs a key to start; its placeholder is gone and the gateway uses David's stored Anthropic key
      headers.set('cf-aig-authorization', `Bearer ${d.gatewayToken}`);
      return send({ body: request.body });
    case 'git-read':
      headers.set('authorization', await d.gitAuth());
      return send({ body: request.body });
    case 'git-push': {
      if ((request.headers.get('content-encoding') ?? '') !== '') return refuse('a compressed push is not accepted');
      if (Number(request.headers.get('content-length') ?? 0) > MAX_PUSH_BYTES) return refuse('the push is too large for the runner (50 MB)');
      const body = new Uint8Array(await request.arrayBuffer());
      if (body.byteLength > MAX_PUSH_BYTES) return refuse('the push is too large for the runner (50 MB)');
      if (!pushAllowed(body, d.branch)) return refuse(`pushes go only to ${d.branch}`);
      // sent whole, so git's chunked framing and 100-continue do not apply
      headers.delete('content-length');
      headers.set('authorization', await d.gitAuth());
      return send({ body });
    }
  }
}
