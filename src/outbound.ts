// Every request the sandbox makes arrives here (HTTP and HTTPS are intercepted; the container has no other network).
// The rules and the credentials are in src/egress.ts (handleOutbound); this only wires in the Worker's secrets.
import { WorkerEntrypoint } from 'cloudflare:workers';
import { handleOutbound } from './egress.ts';
import { listOf } from './github.ts';
import { repoToken } from './githubapi.ts';
import type { Env } from './env.ts';

/** Set by the sandbox when it starts the container: the one repository, the run's branch and where the model is. */
export interface OutboundProps { repo: string; branch: string; installationId: number; gateway: string }

export class Outbound extends WorkerEntrypoint<Env, OutboundProps> {
  override fetch(request: Request): Promise<Response> {
    const p = this.ctx.props;
    return handleOutbound(request, {
      rules: { gateway: p.gateway, repo: p.repo, publicHosts: listOf(this.env.PUBLIC_HOSTS) },
      branch: p.branch,
      gatewayToken: this.env.AI_GATEWAY_TOKEN,
      // git over HTTPS takes the token as the password of "x-access-token"; it is good for this repository's code only
      gitAuth: async () => `Basic ${btoa(`x-access-token:${await repoToken(this.env, { installationId: p.installationId, fullName: p.repo }, 'sandbox')}`)}`,
      fetch: (input, init) => fetch(input, init),
    });
  }
}
