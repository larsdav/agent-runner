// One Durable Object per pull request, "GateReview": queues a review of each new commit and runs it from its alarm, so a
// review that takes minutes outlives the webhook's request (whose background work is cut off after 30 seconds).
import { DurableObject } from 'cloudflare:workers';
import type { Env } from './env.ts';
import type { GateRequest } from './github.ts';
import { markDone, missed, pendingJobs, queueReview, runGate, saveJob, type GateDeps } from './gate.ts';
import { limits } from './limits.ts';

const RETRY_MS = 5 * 60_000; // GitHub out for a few minutes should not leave a check in progress

export class GateReview extends DurableObject<Env> {
  /** Queues a review of this commit, unless it was queued or reviewed here before. The alarm does the work. */
  async begin(r: GateRequest): Promise<'queued' | 'seen'> {
    const queued = queueReview(this.ctx.storage.kv, r);
    if (queued === 'queued') await this.ctx.storage.setAlarm(Date.now());
    return queued;
  }

  override async alarm(): Promise<void> {
    const kv = this.ctx.storage.kv, d = await this.#deps();
    let again = false;
    for (const job of pendingJobs(kv)) {
      const r = job.request;
      try {
        await runGate(d, job, (saved) => { saveJob(kv, saved); });
        markDone(kv, r.sha, Date.now());
      } catch (e) {
        // GitHub could not be reached to open or finish the check: logged by commit and error only
        console.error({ event: 'gate.failed', repo: r.fullName, number: r.number, commit: r.sha, error: e instanceof Error ? e.message : String(e) });
        const current = pendingJobs(kv).find((j) => j.request.sha === r.sha) ?? job;
        again = missed(kv, current, Date.now()) || again;
      }
    }
    if (again) await this.ctx.storage.setAlarm(Date.now() + RETRY_MS);
  }

  async #deps(): Promise<GateDeps> {
    const env = this.env, ledger = env.LEDGER.getByName('ledger');
    return {
      GITHUB_APP_ID: env.GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY: env.GITHUB_APP_PRIVATE_KEY,
      GATE_MODE: env.GATE_MODE, REVIEW_MODEL: env.REVIEW_MODEL,
      anthropic: await env.AI.gateway(env.AI_GATEWAY_ID).getUrl('anthropic'), gatewayToken: env.AI_GATEWAY_TOKEN,
      reviewsPerDay: limits(env).reviewsPerDay, takeReview: (day, max) => ledger.takeReview(day, max),
    };
  }
}
