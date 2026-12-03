// One Durable Object, named "ledger", that counts runs a day and remembers webhook deliveries already seen.
import { DurableObject } from 'cloudflare:workers';
import type { Env } from './env.ts';

const SEEN_DAYS = 3;

export class RunLedger extends DurableObject<Env> {
  /** False when GitHub sent this delivery before (it redelivers on a slow answer): the second copy does nothing. */
  firstTime(delivery: string, day: string): boolean {
    const kv = this.ctx.storage.kv;
    if (!delivery) return true;
    if (kv.get(`seen:${delivery}`) !== undefined) return false;
    kv.put(`seen:${delivery}`, day);
    const cutoff = new Date(Date.parse(day) - SEEN_DAYS * 86_400_000).toISOString().slice(0, 10);
    const old = [...kv.list<string>({ prefix: 'seen:' })].filter(([, v]) => v < cutoff).map(([k]) => k)
      .concat([...kv.list({ prefix: 'runs:' })].filter(([k]) => k.slice(5) < cutoff).map(([k]) => k));
    for (const k of old) kv.delete(k); // collected first: no deleting under a running list
    return true;
  }
  /** Takes one of the day's runs; false when they are all used. */
  take(day: string, max: number): boolean {
    const kv = this.ctx.storage.kv, n = Number(kv.get(`runs:${day}`) ?? 0);
    if (n >= max) return false;
    kv.put(`runs:${day}`, n + 1);
    return true;
  }
  /** Gives a run back when it never started (one was already going). */
  giveBack(day: string): void {
    const kv = this.ctx.storage.kv, n = Number(kv.get(`runs:${day}`) ?? 0);
    if (n > 0) kv.put(`runs:${day}`, n - 1);
  }
}
