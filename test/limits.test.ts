// Runs a day, minutes and dollars a run, and the Chicago day they count in.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chicagoDay, firstTime, giveBack, limits, take, takeReview } from '../src/limits.ts';

test('the day is Chicago\'s', () => {
  assert.equal(chicagoDay(Date.parse('2026-12-04T05:30:00Z')), '2026-12-03'); // 11:30 PM Central
  assert.equal(chicagoDay(Date.parse('2026-12-04T06:30:00Z')), '2026-12-04');
});

test('limits fall back to their defaults and stay in range', () => {
  assert.deepEqual(limits({}), { runsPerDay: 10, runMinutes: 45, usdPerRun: '10', reviewsPerDay: 40 });
  assert.deepEqual(limits({ MAX_RUNS_PER_DAY: '3', RUN_MINUTES: '20', MAX_USD_PER_RUN: '2.5', MAX_REVIEWS_PER_DAY: '5' }), { runsPerDay: 3, runMinutes: 20, usdPerRun: '2.5', reviewsPerDay: 5 });
  assert.deepEqual(limits({ MAX_RUNS_PER_DAY: '1000', RUN_MINUTES: '1', MAX_USD_PER_RUN: '-4', MAX_REVIEWS_PER_DAY: '0' }), { runsPerDay: 100, runMinutes: 5, usdPerRun: '10', reviewsPerDay: 1 });
  assert.deepEqual(limits({ MAX_RUNS_PER_DAY: 'lots', RUN_MINUTES: '', MAX_USD_PER_RUN: '500', MAX_REVIEWS_PER_DAY: 'many' }), { runsPerDay: 10, runMinutes: 45, usdPerRun: '10', reviewsPerDay: 40 });
});

/** A Durable Object's synchronous storage, in a Map. */
const kvOf = () => {
  const m = new Map<string, unknown>();
  return {
    m, get: (k: string) => m.get(k), put: (k: string, v: unknown) => { m.set(k, v); }, delete: (k: string) => m.delete(k),
    list: ({ prefix = '' } = {}) => [...m].filter(([k]) => k.startsWith(prefix)).sort(),
  };
};

test('the ledger: a delivery counts once, runs a day stop at the limit, a run that never started is given back', () => {
  const kv = kvOf();
  assert.equal(firstTime(kv, 'd1', '2026-12-03'), true);
  assert.equal(firstTime(kv, 'd1', '2026-12-03'), false); // GitHub's redelivery
  assert.equal(firstTime(kv, '', '2026-12-03'), true); // no delivery id: nothing to compare
  assert.deepEqual([take(kv, '2026-12-03', 2), take(kv, '2026-12-03', 2), take(kv, '2026-12-03', 2)], [true, true, false]);
  giveBack(kv, '2026-12-03');
  assert.equal(take(kv, '2026-12-03', 2), true);
  assert.equal(take(kv, '2026-12-04', 2), true); // a new day
  giveBack(kv, '2026-12-05');
  assert.equal(kv.get('runs:2026-12-05'), undefined); // never below zero
  // what is older than 3 days is forgotten
  assert.equal(firstTime(kv, 'd2', '2026-12-08'), true);
  assert.deepEqual([...kv.m.keys()], ['seen:d2']);
});

test('the gate\'s reviews a day are counted apart from runs, and forgotten like them', () => {
  const kv = kvOf();
  assert.deepEqual([takeReview(kv, '2026-12-03', 2), takeReview(kv, '2026-12-03', 2), takeReview(kv, '2026-12-03', 2)], [true, true, false]);
  assert.equal(take(kv, '2026-12-03', 1), true); // the runs are untouched by reviews
  assert.equal(takeReview(kv, '2026-12-04', 2), true); // a new day
  assert.equal(firstTime(kv, 'd9', '2026-12-08'), true);
  assert.deepEqual([...kv.m.keys()], ['seen:d9']);
});
