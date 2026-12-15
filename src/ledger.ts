// One Durable Object, named "ledger", that counts runs and gate reviews a day and remembers webhook deliveries already
// seen. The rules are in src/limits.ts; this keeps them in its storage, where one object at a time means no two webhooks race.
import { DurableObject } from 'cloudflare:workers';
import type { Env } from './env.ts';
import { firstTime, giveBack, take, takeReview } from './limits.ts';

export class RunLedger extends DurableObject<Env> {
  firstTime(delivery: string, day: string): boolean { return firstTime(this.ctx.storage.kv, delivery, day); }
  take(day: string, max: number): boolean { return take(this.ctx.storage.kv, day, max); }
  giveBack(day: string): void { giveBack(this.ctx.storage.kv, day); }
  takeReview(day: string, max: number): boolean { return takeReview(this.ctx.storage.kv, day, max); }
}
