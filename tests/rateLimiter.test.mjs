import test from 'node:test';
import assert from 'node:assert/strict';
import { RateLimiter, getRateLimitConfig } from '../dist/rateLimiter.js';

test('getRateLimitConfig parses defaults, custom values, and disabled (0)', () => {
  assert.deepEqual(getRateLimitConfig('', ''), { maxRequests: 5, windowMs: 60000 });
  assert.deepEqual(getRateLimitConfig('10', '30'), { maxRequests: 10, windowMs: 30000 });
  assert.deepEqual(getRateLimitConfig('0', '60'), { maxRequests: 0, windowMs: 60000 });
  assert.deepEqual(getRateLimitConfig('-1', '0'), { maxRequests: 5, windowMs: 60000 });
});

test('RateLimiter enforces sliding window per user and recovers after window expires', () => {
  const limiter = new RateLimiter({ maxRequests: 2, windowMs: 10000 });

  const r1 = limiter.checkAndConsume('userA', 1000);
  assert.equal(r1.allowed, true);
  assert.equal(r1.remaining, 1);

  const r2 = limiter.checkAndConsume('userA', 2000);
  assert.equal(r2.allowed, true);
  assert.equal(r2.remaining, 0);

  // Third request inside window blocked for userA
  const r3 = limiter.checkAndConsume('userA', 3000);
  assert.equal(r3.allowed, false);
  assert.equal(r3.remaining, 0);
  assert.equal(r3.retryAfterSec, 8);

  // Separate user is unaffected
  const other = limiter.checkAndConsume('userB', 3000);
  assert.equal(other.allowed, true);

  // After oldest timestamp (1000) expires at 11001, userA can send again
  const r4 = limiter.checkAndConsume('userA', 11001);
  assert.equal(r4.allowed, true);
});

test('RateLimiter allows unlimited requests when maxRequests is 0', () => {
  const limiter = new RateLimiter({ maxRequests: 0, windowMs: 10000 });
  for (let i = 0; i < 20; i++) {
    assert.equal(limiter.checkAndConsume('userA', 1000 + i).allowed, true);
  }
});
