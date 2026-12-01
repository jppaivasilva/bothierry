import { test } from 'node:test';
import assert from 'node:assert/strict';
import { daysLeftInMonth, normalizeTargetJid, buildLightBillCaption } from '../src/lightBill.js';
import { renderLightBillCard } from '../src/lightBillCard.js';

test('dias que faltam pro fim do mes', () => {
  assert.equal(daysLeftInMonth('2026-12-27'), 4);
  assert.equal(daysLeftInMonth('2026-12-31'), 0);
  assert.equal(daysLeftInMonth('2026-11-30'), 0);
  assert.equal(daysLeftInMonth('2027-02-27'), 1);
  assert.equal(daysLeftInMonth('2028-02-27'), 2, 'ano bissexto');
});

test('LIGHT_BILL_JID aceita numero ou JID', () => {
  assert.equal(normalizeTargetJid('+55 (11) 99999-0000'), '5511999990000@s.whatsapp.net');
  assert.equal(normalizeTargetJid('123@lid'), '123@lid');
  assert.equal(normalizeTargetJid(''), null);
  assert.equal(normalizeTargetJid(undefined), null);
});

test('legenda marca a pessoa e muda no ultimo dia', () => {
  assert.match(buildLightBillCaption('@5511', 4, 27), /^⚡ @5511, faltam \*4 dias\*/);
  assert.match(buildLightBillCaption('@5511', 1, 30), /falta \*1 dia\*/);
  assert.match(buildLightBillCaption('@5511', 0, 31), /ÚLTIMO DIA DO MÊS!\* @5511/);
});

test('cartao gera um PNG', async () => {
  const png = await renderLightBillCard({ name: 'Daniel Guimaraes', daysLeft: 0 });
  assert.equal(png.subarray(1, 4).toString(), 'PNG');
});
