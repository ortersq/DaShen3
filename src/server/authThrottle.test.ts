import test from 'node:test';
import assert from 'node:assert/strict';
import { AuthThrottle } from './authThrottle';

function throttle(overrides: Partial<ConstructorParameters<typeof AuthThrottle>[0]> = {}) {
  return new AuthThrottle({
    capacity: 3,
    refillWindowMs: 60_000,
    failureWindowMs: 300_000,
    failureThreshold: 3,
    blockMs: 30_000,
    ...overrides,
  });
}

test('AuthThrottle enforces burst capacity and refills over time', () => {
  const limiter = throttle();
  const t0 = 1_000_000;
  assert.equal(limiter.checkAndConsume('ip', t0).allowed, true);
  assert.equal(limiter.checkAndConsume('ip', t0 + 1).allowed, true);
  assert.equal(limiter.checkAndConsume('ip', t0 + 2).allowed, true);

  const limited = limiter.checkAndConsume('ip', t0 + 3);
  assert.equal(limited.allowed, false);
  assert.equal(limited.reason, 'rate_limited');
  assert.ok(limited.retryAfterMs > 0 && limited.retryAfterMs <= 20_000);

  // Another client is unaffected.
  assert.equal(limiter.checkAndConsume('other-ip', t0 + 3).allowed, true);

  // One token is back after one third of the refill window.
  assert.equal(limiter.checkAndConsume('ip', t0 + 20_003).allowed, true);
  assert.equal(limiter.checkAndConsume('ip', t0 + 20_004).allowed, false);
});

test('AuthThrottle blocks repeated failures and resets on success', () => {
  const limiter = throttle();
  const t0 = 2_000_000;
  limiter.recordFailure('ip', t0);
  limiter.recordFailure('ip', t0 + 100);
  limiter.recordFailure('ip', t0 + 200);

  const blocked = limiter.checkAndConsume('ip', t0 + 300);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.reason, 'blocked');
  assert.equal(blocked.retryAfterMs, 29_900);

  // Still blocked just before expiry; allowed once the block expires.
  assert.equal(limiter.checkAndConsume('ip', t0 + 30_199).allowed, false);
  assert.equal(limiter.checkAndConsume('ip', t0 + 30_200).allowed, true);

  // A successful login clears prior failures for that key.
  limiter.recordFailure('ip2', t0);
  limiter.recordFailure('ip2', t0 + 1);
  limiter.recordSuccess('ip2');
  limiter.recordFailure('ip2', t0 + 2);
  assert.equal(limiter.checkAndConsume('ip2', t0 + 3).allowed, true);
});

test('AuthThrottle forgets stale keys and caps entry count', () => {
  const limiter = throttle({ maxEntries: 2 });
  const t0 = 3_000_000;
  limiter.checkAndConsume('a', t0);
  limiter.checkAndConsume('b', t0 + 1);
  limiter.checkAndConsume('c', t0 + 2);
  assert.equal(limiter.size(), 2);

  // Old entries are pruned after the retention period.
  const later = t0 + 20 * 60_000;
  limiter.checkAndConsume('fresh', later);
  assert.equal(limiter.size(), 1);
});
