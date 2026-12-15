// ctx.exports: the loopback bindings for this module's exports (Outbound is what the sandbox's traffic goes through).
// Cloudflare's types read them from this global declaration, which only a namespace can extend.
import type * as Main from './index.ts';

declare global {
  namespace Cloudflare {
    interface GlobalProps {
      mainModule: typeof Main;
      durableNamespaces: 'AgentSandbox' | 'RunLedger' | 'GateReview';
    }
  }
}
