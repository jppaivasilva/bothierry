import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeTargetJid } from '../src/targetJid.js';

test('numero ou JID configurado no .env vira JID', () => {
  assert.equal(normalizeTargetJid('+55 (11) 99999-0000'), '5511999990000@s.whatsapp.net');
  assert.equal(normalizeTargetJid('123@lid'), '123@lid');
  assert.equal(normalizeTargetJid(''), null);
  assert.equal(normalizeTargetJid(undefined), null);
});
