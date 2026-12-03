// Every request the sandbox makes arrives here (HTTP and HTTPS are intercepted; the container has no other network).
// src/egress.ts decides; credentials are added here, in the Worker, so the sandbox never holds a token.
import { WorkerEntrypoint } from 'cloudflare:workers';
import { decide } from './egress.ts';
import { listOf, pushedRefs } from './github.ts';
import { repoToken } from './githubapi.ts';
import type { Env } from './env.ts';

/** Set by the sandbox when it starts the container: the one repository, the run's branch and where the model is. */
export interface OutboundProps { repo: string; branch: string; installationId: number; gateway: string }

const refuse = (why: string) => new Response(why + '\n', { status: 403 });
/** Request headers that never leave as the sandbox set them. */
const clean = (h: Headers) => { const out = new Headers(h); for (const k of ['authorization', 'cookie', 'x-api-key', 'cf-aig-authorization', 'proxy-authorization']) out.delete(k); return out; };

export class Outbound extends WorkerEntrypoint<Env, OutboundProps> {
  async fetch(request: Request): Promise<Response> {
    const p = this.ctx.props;
    const url = new URL(request.url);
    const d = decide(url, request.method, { gateway: p.gateway, repo: p.repo, publicHosts: listOf(this.env.PUBLIC_HOSTS) });
    const headers = clean(request.headers);
    switch (d.kind) {
      case 'deny':
        return refuse(d.why);
      case 'public':
        return fetch(new Request(request, { headers }));
      case 'gateway':
        // Claude Code needs a key to start; the placeholder is dropped and the gateway uses David's stored Anthropic key.
        headers.set('cf-aig-authorization', `Bearer ${this.env.AI_GATEWAY_TOKEN}`);
        return fetch(new Request(request, { headers }));
      case 'git-read':
        headers.set('authorization', await this.#basic());
        return fetch(new Request(request, { headers }));
      case 'git-push': {
        if (request.headers.get('content-encoding')) return refuse('a compressed push is not accepted');
        const body = new Uint8Array(await request.arrayBuffer());
        const refs = pushedRefs(body);
        const own = `refs/heads/${p.branch}`;
        if (!refs || refs.some((r) => r !== own)) return refuse(`pushes go only to ${p.branch}`);
        headers.set('authorization', await this.#basic());
        return fetch(url, { method: 'POST', headers, body });
      }
    }
  }

  /** git over HTTPS takes the token as the password of "x-access-token". It is good for this repository's code only. */
  async #basic(): Promise<string> {
    const token = await repoToken(this.env, this.ctx.props.installationId, this.ctx.props.repo, 'sandbox');
    return `Basic ${btoa(`x-access-token:${token}`)}`;
  }
}
