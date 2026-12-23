import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bothierry-inativos-'));
process.env.BOT_ACTIONS_FILE = path.join(tmp, 'actions.jsonl');
const { planInactivity, lastMessages, addDays } = await import('../src/inactivity.js');
const { checkInactivity } = await import('../src/bot/inactivityFlow.js');

const G = 'g@g.us';
const person = (n, extra = {}) => ({ id: `${n}@lid`, admin: null, ...extra });
const msg = (n, messageDate, senderName = `Pessoa ${n}`) => ({ senderJid: `${n}@lid`, senderName, messageDate });
const keys = (list) => list.map((p) => p.key);
const plan = (o) => planInactivity({ participants: [person(1)], last: lastMessages(o.records || []), state: null, ...o });

// Simula as conferencias de um dia ate o outro, com um WhatsApp de mentira.
function world({ participants, records = [], refuse = false }) {
  const sent = [];
  const removed = [];
  const w = {
    participants, records, sent, removed, today: null,
    stateFile: path.join(tmp, `state-${Math.random()}.json`),
    sock: {
      user: { id: '999:3@s.whatsapp.net', lid: '99:3@lid' },
      groupMetadata: async () => ({ participants: w.participants }),
      sendMessage: async (to, content) => { sent.push({ day: w.today, to, ...content }); return { key: { id: `m${sent.length}` } }; },
      groupParticipantsUpdate: async (g, jids, action) => {
        assert.equal(action, 'remove');
        if (refuse) return jids.map((jid) => ({ jid, status: '403' }));
        removed.push(...jids.map((jid) => ({ day: w.today, jid })));
        w.participants = w.participants.filter((p) => !jids.includes(p.id));
        return jids.map((jid) => ({ jid, status: '200' }));
      },
    },
    check: (today) => {
      w.today = today;
      // alguem sempre fala, senao a trava dos ids entra em acao
      return checkInactivity(w.sock, { stateFile: w.stateFile, today, groupJid: G, records: [...w.records.filter((r) => r.messageDate <= today), msg(50, today)] });
    },
    run: async (from, to) => { for (let d = from; d <= to; d = addDays(d, 1)) await w.check(d); },
  };
  return w;
}
const BOT = person(99, { admin: 'admin' });
const TALKER = person(50);

test('silencio de antes de 01/01/2027 nao conta: remocao em 01/04, sem aviso antes', async () => {
  const w = world({ participants: [BOT, TALKER, person(1), person(2)], records: [msg(1, '2026-09-05')] });
  await w.run('2026-12-24', '2027-03-31');
  assert.equal(w.sent.length + w.removed.length, 0);
  await w.check('2027-04-01');
  assert.deepEqual(w.removed.map((r) => r.jid), ['1@lid', '2@lid']);
  assert.equal(w.sent.length, 1);
  assert.match(w.sent[0].text, /Pessoa 1 e @2 foram removidos/);
  assert.deepEqual(w.sent[0].mentions, ['2@lid']);
});

test('uma mensagem recomeca os 90 dias', async () => {
  const w = world({ participants: [BOT, TALKER, person(1)], records: [msg(1, '2027-03-31')] });
  await w.run('2027-01-01', '2027-06-29');
  assert.deepEqual(w.removed, [{ day: '2027-06-29', jid: '1@lid' }]);
});

test('quem foi removido e voltou ganha 90 dias de novo', async () => {
  const w = world({ participants: [BOT, TALKER, person(1)] });
  await w.run('2027-01-01', '2027-04-01');
  w.participants = [...w.participants, person(1)];
  await w.run('2027-04-02', '2027-07-01');
  assert.deepEqual(w.removed.map((r) => r.day), ['2027-04-01', '2027-07-01']);
});

test('admins e o proprio bot nunca entram na conta', () => {
  const participants = [person(1, { admin: 'admin' }), person(2, { admin: 'superadmin' }), person(99)];
  const r = plan({ participants, today: '2028-01-01', botIds: ['99:3@lid'] });
  assert.deepEqual(r.toRemove, []);
});

test('quem entrou depois ganha 90 dias a partir da entrada', () => {
  const { members } = plan({ state: { members: {} }, today: '2027-06-01' });
  assert.equal(members['1'].since, '2027-06-01');
  assert.deepEqual(keys(plan({ state: { members }, today: '2027-08-29' }).toRemove), []);
  assert.deepEqual(keys(plan({ state: { members }, today: '2027-08-30' }).toRemove), ['1']);
});

test('reconhece a pessoa por numero ou LID', () => {
  const participants = [{ id: '1@lid', phoneNumber: '5511@s.whatsapp.net', admin: null }];
  const records = [{ senderJid: '5511@s.whatsapp.net', senderName: 'Ana', messageDate: '2027-03-20' }];
  assert.equal(plan({ participants, records, today: '2027-04-01' }).toRemove.length, 0);
});

test('com COUNT_FROM recuado, ninguem sai antes de a regra valer', () => {
  const rule = { countFrom: '2026-09-02', enforceFrom: '2027-01-01', days: 90 };
  assert.deepEqual(keys(plan({ rule, today: '2026-12-31' }).toRemove), []);
  assert.deepEqual(keys(plan({ rule, today: '2027-01-01' }).toRemove), ['1']);
});

test('ids que nao batem com o grupo travam tudo', async () => {
  const w = world({ participants: [BOT, person(1)] });
  await assert.rejects(w.check('2027-04-01'), /0 de 1 pessoas/);
  assert.equal(w.sent.length + w.removed.length, 0);
});

test('bot sem admin nao remove', async () => {
  const w = world({ participants: [person(99), TALKER, person(1)] });
  await assert.rejects(w.check('2027-04-01'), /nao e admin/);
  assert.equal(w.sent.length + w.removed.length, 0);
});

test('remocao recusada pelo WhatsApp nao e anunciada e e tentada no dia seguinte', async () => {
  const failures = () => (fs.readFileSync(process.env.BOT_ACTIONS_FILE, 'utf-8').match(/NAO consegui/g) || []).length;
  const w = world({ participants: [BOT, TALKER, person(1)], refuse: true });
  await w.check('2027-04-01');
  assert.equal(failures(), 1);
  await w.check('2027-04-02');
  assert.equal(failures(), 2);
  assert.equal(w.sent.length, 0);
});

test('no maximo uma conferencia por dia', async () => {
  const w = world({ participants: [BOT, TALKER, person(1)] });
  await w.check('2027-04-01');
  w.participants = [...w.participants, person(1)];
  await w.check('2027-04-01');
  assert.equal(w.removed.length, 1);
});
