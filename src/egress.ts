// What the sandbox may reach, as a pure decision. Every request the container makes goes through src/outbound.ts,
// which asks this first and adds a credential only where the answer says so; anything not listed is refused.

export interface EgressRules {
  /** The AI Gateway's address for this account and gateway, e.g. https://gateway.ai.cloudflare.com/v1/<acct>/<id>. */
  gateway: string;
  /** "owner/name": the one repository this sandbox works on. */
  repo: string;
  /** Hosts the sandbox may read from with no credential (package registries), GET and HEAD only. */
  publicHosts: string[];
}

export type Decision =
  | { kind: 'gateway' } // the model: the Worker adds the gateway token
  | { kind: 'git-read' } // clone and fetch of the one repository: the Worker adds a read-and-push token for it
  | { kind: 'git-push' } // a push: allowed only to the run's own branch, checked on the request body
  | { kind: 'public' } // a package download: passed on as it is
  | { kind: 'deny'; why: string };

export function decide(url: URL, method: string, rules: EgressRules): Decision {
  if (url.protocol !== 'https:') return { kind: 'deny', why: `${url.hostname} is reachable only over HTTPS` };
  if (url.username || url.password || (url.port && url.port !== '443')) return { kind: 'deny', why: 'no credentials or ports in the address' };
  const host = url.hostname.toLowerCase();
  const gw = new URL(rules.gateway);
  if (host === gw.hostname) {
    const base = gw.pathname.replace(/\/+$/, '');
    return url.pathname === base || url.pathname.startsWith(base + '/') ? { kind: 'gateway' } : { kind: 'deny', why: 'another AI Gateway' };
  }
  if (host === 'github.com') {
    // git's smart HTTP: /<owner>/<name>(.git)/info/refs?service=..., /git-upload-pack (fetch), /git-receive-pack (push)
    const m = /^\/([^/]+)\/([^/]+?)(?:\.git)?\/(info\/refs|git-upload-pack|git-receive-pack)$/.exec(url.pathname);
    if (!m || `${m[1]}/${m[2]}`.toLowerCase() !== rules.repo.toLowerCase()) return { kind: 'deny', why: 'only this repository on github.com' };
    const service = m[3] === 'info/refs' ? url.searchParams.get('service') : m[3];
    if (m[3] === 'info/refs' && method !== 'GET') return { kind: 'deny', why: 'unexpected git request' };
    if (m[3] !== 'info/refs' && method !== 'POST') return { kind: 'deny', why: 'unexpected git request' };
    if (service === 'git-upload-pack') return { kind: 'git-read' };
    if (service === 'git-receive-pack') return m[3] === 'info/refs' ? { kind: 'git-read' } : { kind: 'git-push' };
    return { kind: 'deny', why: 'unexpected git request' };
  }
  if (rules.publicHosts.includes(host)) {
    return method === 'GET' || method === 'HEAD' ? { kind: 'public' } : { kind: 'deny', why: `${host} is read only from here` };
  }
  return { kind: 'deny', why: `${host} is not reachable from this sandbox` };
}
