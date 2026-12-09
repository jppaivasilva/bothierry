import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dueSends, parseJidOverrides, buildInviteCaption, buildReminderText, PARTICIPANTS } from '../src/yearEndLunch.js';

test('dueSends respeita horario, janela e o que ja foi', () => {
  assert.deepEqual(dueSends('2026-12-09', '10:59').map((s) => s.id), []);
  assert.deepEqual(dueSends('2026-12-09', '11:00').map((s) => s.id), ['convite']);
  assert.deepEqual(dueSends('2026-12-09', '11:07', ['convite']), []);
  assert.deepEqual(dueSends('2026-12-18', '12:00').map((s) => s.id), ['lembrete-12h']);
  assert.deepEqual(dueSends('2026-12-18', '16:00').map((s) => s.id), []);
  assert.deepEqual(dueSends('2026-12-18', '22:01', ['lembrete-12h']).map((s) => s.id), ['lembrete-22h']);
});

test('parseJidOverrides', () => {
  assert.deepEqual(parseJidOverrides('Kaue=5513999;Wesley = 5511888', (s) => s.toLowerCase()), { kaue: '5513999', wesley: '5511888' });
  assert.deepEqual(parseJidOverrides(undefined), {});
});

test('convite lista todos e traz local/data', () => {
  const c = buildInviteCaption([]);
  for (const n of PARTICIPANTS) assert.ok(c.includes(n));
  assert.ok(c.includes('Tertúlia') && c.includes('19/12') && c.includes('12:00'));
  assert.ok(buildInviteCaption(['@123']).includes('João Paulo (@123)'));
  assert.ok(buildReminderText('Kaue', 'lembrete-22h').includes('Kaue'));
});
