import test from 'node:test';
import assert from 'node:assert/strict';
import { newestFirst } from './logs';

test('newestFirst reverses runtime logs without mutating the chronological source', () => {
  const chronological = ['oldest', 'middle', 'newest'];
  assert.deepEqual(newestFirst(chronological), ['newest', 'middle', 'oldest']);
  assert.deepEqual(chronological, ['oldest', 'middle', 'newest']);
  assert.deepEqual(newestFirst([]), []);
});
