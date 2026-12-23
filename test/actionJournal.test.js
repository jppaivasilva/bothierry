import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'bothierry-journal-'));
process.env.REMINDERS_FILE = path.join(base, 'rem.json');
process.env.AGENT_TRACES_FILE = path.join(base, 'traces.jsonl');
process.env.AGENT_MEMORY_FILE = path.join(base, 'mem.json');
process.env.GROUP_DIARY_FILE = path.join(base, 'diary.json');

const { createActionJournal } = await import('../src/actionJournal.js');
const { createAiQueue } = await import('../src/bot/aiQueue.js');
const { answerDataQuestion } = await import('../src/dataQuestions.js');
const { listReminders } = await import('../src/reminders.js');

const JP = '5511111@s.whatsapp.net';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const schedule = (args = { pedido: 'mandar o resumo do dia', em_minutos: 60 }) => ({ model: 'gpt-5.4-mini', output: [{ type: 'function_call', call_id: 'c', name: 'agendar_tarefa', arguments: JSON.stringify(args) }], output_text: '' });
const say = (t) => ({ model: 'gpt-5.4-mini', output: [], output_text: t });
const ask = (client, journal) => answerDataQuestion(client, 'g@g.us', 'agenda o resumo', { asker: 'JP', askerJid: JP, journal });
const reset = () => fs.rmSync(process.env.REMINDERS_FILE, { force: true });

test('acao igual roda uma vez so; recusa e erro podem ser tentados de novo', async () => {
  const j = createActionJournal();
  let n = 0;
  await Promise.all([j.run('tocar_audio', { a: 1, b: 2 }, async () => (n++, { ok: true })), j.run('tocar_audio', { b: 2, a: 1 }, async () => (n++, { ok: true }))]);
  assert.equal(n, 1);
  assert.equal(j.notes().length, 1);
  const r = createActionJournal();
  const no = () => (n++, { criado: false, motivo: 'x' });
  await r.run('criar_lembrete', {}, no);
  await r.run('criar_lembrete', {}, no);
  await assert.rejects(r.run('criar_lembrete', {}, () => { throw new Error('quebrou'); }));
  await r.run('criar_lembrete', {}, no);
  assert.equal(n, 4);
  assert.deepEqual(r.notes(), []);
});

test('IA lenta: a fila refaz a pergunta e a tarefa fica gravada uma vez so', async () => {
  reset();
  const inputs = [];
  const client = {
    responses: {
      create: async (req) => {
        inputs.push(structuredClone(req.input));
        if (inputs.length === 1 || inputs.length === 3) return schedule();
        if (inputs.length === 2) await sleep(200); // estoura o tempo da fila
        return say('agendado');
      },
    },
  };
  const journal = createActionJournal();
  const sent = [];
  const q = createAiQueue({ file: path.join(base, 'q.json'), aiTimeoutMs: 80, aiRetryDelaysMs: [5, 5], deps: { answer: () => ask(client, journal), cancel: () => journal.cancel(), send: async (_j, t) => sent.push(t) } });
  q.enqueue({ id: '1', senderJid: JP, senderName: 'JP', groupJid: 'g@g.us', question: 'x' });
  q.start();
  await sleep(350);
  assert.deepEqual(sent, ['agendado']);
  assert.equal(listReminders(JP).length, 1);
  assert.ok(inputs[2].some((m) => m.role === 'system' && /JA FORAM FEITAS/.test(m.content)), 'a segunda tentativa sabe o que ja foi feito');
});

test('tentativa abandonada nao age depois que a fila desistiu', async () => {
  reset();
  const journal = createActionJournal();
  const run = ask({ responses: { create: async () => (await sleep(30), schedule()) } }, journal);
  journal.cancel();
  await assert.rejects(run, /abandonada/);
  assert.equal(listReminders(JP).length, 0);
});

test('modelo reserva: recusa no meio da pergunta nao repete a tarefa', async () => {
  reset();
  let step = 0;
  let chat = 0;
  const tool = schedule().output[0];
  const client = {
    responses: { create: async () => { if (step++ === 0) return schedule(); throw Object.assign(new Error('bad'), { status: 400 }); } },
    chat: {
      completions: {
        create: async (req) => {
          if (chat++ > 0) return { model: req.model, choices: [{ message: { content: 'pronto' } }] };
          assert.ok(req.messages.some((m) => /JA FORAM FEITAS/.test(m.content)));
          return { model: req.model, choices: [{ message: { role: 'assistant', tool_calls: [{ id: 'a', type: 'function', function: { name: tool.name, arguments: tool.arguments } }] } }] };
        },
      },
    },
  };
  assert.equal(await ask(client, createActionJournal()), 'pronto');
  assert.equal(listReminders(JP).length, 1);
});

test('dois lembretes diferentes na mesma pergunta continuam valendo', async () => {
  reset();
  let step = 0;
  const two = { ...schedule(), output: [schedule({ pedido: 'resumo do dia', em_minutos: 60 }).output[0], { ...schedule({ pedido: 'placar do jogo', em_minutos: 60 }).output[0], call_id: 'd' }] };
  await ask({ responses: { create: async () => (step++ === 0 ? two : say('ok')) } }, createActionJournal());
  assert.equal(listReminders(JP).length, 2);
});
