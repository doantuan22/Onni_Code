import { expect, it } from 'vitest';
import { compactRunIndexTombstones } from './store.ts';

it('drops the oldest tombstones past the cap and keeps the newest', () => {
  const set = new Set(['a', 'b', 'c', 'd', 'e']);
  compactRunIndexTombstones(set, 3);
  expect([...set]).toEqual(['c', 'd', 'e']);
});

it('leaves a set within the cap untouched', () => {
  const set = new Set(['a', 'b']);
  compactRunIndexTombstones(set, 3);
  expect([...set]).toEqual(['a', 'b']);
});
