// Runs a day, minutes and dollars a run, and the Chicago day they count in.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chicagoDay, limits } from '../src/limits.ts';

test('the day is Chicago\'s', () => {
  assert.equal(chicagoDay(Date.parse('2026-12-04T05:30:00Z')), '2026-12-03'); // 11:30 PM Central
  assert.equal(chicagoDay(Date.parse('2026-12-04T06:30:00Z')), '2026-12-04');
});

test('limits fall back to their defaults and stay in range', () => {
  assert.deepEqual(limits({}), { runsPerDay: 10, runMinutes: 45, usdPerRun: '10' });
  assert.deepEqual(limits({ MAX_RUNS_PER_DAY: '3', RUN_MINUTES: '20', MAX_USD_PER_RUN: '2.5' }), { runsPerDay: 3, runMinutes: 20, usdPerRun: '2.5' });
  assert.deepEqual(limits({ MAX_RUNS_PER_DAY: '1000', RUN_MINUTES: '1', MAX_USD_PER_RUN: '-4' }), { runsPerDay: 100, runMinutes: 5, usdPerRun: '10' });
  assert.deepEqual(limits({ MAX_RUNS_PER_DAY: 'lots', RUN_MINUTES: '', MAX_USD_PER_RUN: '500' }), { runsPerDay: 10, runMinutes: 45, usdPerRun: '10' });
});
