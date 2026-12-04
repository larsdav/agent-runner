// The Worker's bindings, vars and secrets (wrangler.jsonc; secrets are set by David, never in the repository).
import type { AgentSandbox } from './sandbox.ts';
import type { RunLedger } from './ledger.ts';

export interface Env {
  SANDBOX: DurableObjectNamespace<AgentSandbox>;
  LEDGER: DurableObjectNamespace<RunLedger>;
  /** Only for the AI Gateway's address (getUrl): no model runs through Workers AI. */
  AI: Ai;
  // vars
  ALLOWED_REPOS: string; ALLOWED_USERS: string;
  GITHUB_APP_ID: string;
  AI_GATEWAY_ID: string; MODEL: string;
  MAX_RUNS_PER_DAY: string; RUN_MINUTES: string; MAX_USD_PER_RUN: string;
  PUBLIC_HOSTS: string; GIT_NAME: string; GIT_EMAIL: string;
  // secrets
  GITHUB_APP_PRIVATE_KEY: string; GITHUB_WEBHOOK_SECRET: string; AI_GATEWAY_TOKEN: string;
}

// ctx.exports: the loopback bindings for this module's exports (Outbound is what the sandbox's traffic goes through).
declare global {
  namespace Cloudflare {
    interface GlobalProps {
      mainModule: typeof import('./index.ts');
      durableNamespaces: 'AgentSandbox' | 'RunLedger';
    }
  }
}
