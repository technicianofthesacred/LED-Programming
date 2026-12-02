import test from 'node:test';
import assert from 'node:assert/strict';
import { CARD_BRIDGE_FEATURE_VERSIONS, CARD_BRIDGE_PROTOCOL_VERSION, sendCardBridgeRequest } from './cardBridge.js';

test('card-name is a bridge feature that first shipped in protocol 10', () => {
  assert.equal(CARD_BRIDGE_PROTOCOL_VERSION, 10);
  assert.equal(CARD_BRIDGE_FEATURE_VERSIONS['card-name'], 10);
});

test('card-name is privileged: it is refused for a non-local origin', async () => {
  await assert.rejects(
    sendCardBridgeRequest('card-name', { cardName: 'Hall' }, { host: 'example.com' }),
    { reason: 'bridge-untrusted-origin' },
  );
});
