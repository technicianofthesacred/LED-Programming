import assert from 'node:assert/strict';
import test from 'node:test';
import {
  exactCardWriteRequest,
  isCardMutation,
  supportsExactCardWrites,
} from './cardExactWrites.js';

const binding = { cardId: 'lw-123456789abc', bootId: 'boot-123' };

test('an exact write uses a new path that older firmware cannot treat as a legacy write', () => {
  const request = exactCardWriteRequest('http://192.168.1.5/api/control?source=studio', {
    method: 'POST',
    body: '{}',
    headers: { 'content-type': 'application/json' },
    redirect: 'follow',
  }, binding);
  assert.equal(request.url, 'http://192.168.1.5/api/exact/v1/control?source=studio');
  assert.equal(request.init.headers.get('x-lightweaver-card-id'), binding.cardId);
  assert.equal(request.init.headers.get('x-lightweaver-boot-id'), binding.bootId);
  assert.equal(request.init.headers.get('content-type'), 'application/json');
  assert.equal(request.init.redirect, 'error');
  assert.equal(request.init.body, '{}');
});

test('a conflicting caller identity or non-card route is refused before transport', () => {
  assert.throws(() => exactCardWriteRequest('/api/control', {
    headers: { 'x-lightweaver-card-id': 'lw-000000000000' },
  }, binding), { reason: 'wrong-card' });
  assert.throws(() => exactCardWriteRequest('/api/control', {
    headers: { 'x-lightweaver-boot-id': 'old-boot' },
  }, binding), { reason: 'card-restarted' });
  assert.throws(() => exactCardWriteRequest('/json/state', {}, binding), { reason: 'unsupported-exact-write' });
  assert.throws(() => exactCardWriteRequest('/api/reboot', {}, { ...binding, bootId: '' }), { reason: 'identity-missing' });
});

test('only the advertised contract enables exact writes and scan triggers count as writes', () => {
  assert.equal(supportsExactCardWrites({ capabilities: { exactWrites: { version: 1 } } }), true);
  assert.equal(supportsExactCardWrites({ capabilities: { exactWrites: { version: 2 } } }), false);
  assert.equal(supportsExactCardWrites({}), false);
  assert.equal(isCardMutation('/api/status', 'GET'), false);
  assert.equal(isCardMutation('/api/wifi/scan', 'GET'), true);
  assert.equal(isCardMutation('/api/control', 'POST'), true);
});
