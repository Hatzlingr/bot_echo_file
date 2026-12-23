import test from 'node:test';
import assert from 'node:assert/strict';
import { calculateReconnectDelay } from '../dist/whatsapp.js';

test('calculateReconnectDelay applies exponential backoff capped at 60 seconds', () => {
  assert.equal(calculateReconnectDelay(0), 3000);
  assert.equal(calculateReconnectDelay(1), 6000);
  assert.equal(calculateReconnectDelay(2), 12000);
  assert.equal(calculateReconnectDelay(3), 24000);
  assert.equal(calculateReconnectDelay(4), 48000);
  assert.equal(calculateReconnectDelay(5), 60000);
  assert.equal(calculateReconnectDelay(10), 60000);
});
