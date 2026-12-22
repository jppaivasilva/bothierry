import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'bothierry-tasks-'));
process.env.REMINDERS_FILE = path.join(base, 'rem.json');
process.env.AGENT_TRACES_FILE = path.join(base, 'traces.jsonl');
process.env.AGENT_MEMORY_FILE = path.join(base, 'mem.json');
const reset = () => fs.rmSync(process.env.REMINDERS_FILE, { force: true });

const R = await import('../src/reminders.js');
const { sendDueReminders, runDueTask } = await import('../src/bot/reminderFlow.js');
const { answerDataQuestion, TASK_LIMITS } = await import('../src/dataQuestions.js');

const JP = '5511111@s.whatsapp.net';
const G = '120363@g.us';
const ctx = { askerJid: JP, askerName: 'JP', groupJid: G };

test('agendar_tarefa: grava o pedido completo e diz o que vai acontecer; criar_lembrete avisa que e so texto', () => {
  reset();
  const r = R.REMINDER_IMPLS.agendar_tarefa({ pedido: 'Montar e enviar a premiacao Melhores do Ano pedida pelo Laercio', titulo: 'premiacao do ano', em_minutos: 60 }, ctx);
  assert.equal(r.agendada, true);
  assert.match(r.o_que_vai_acontecer, /executo o pedido e mando o resultado no grupo: Montar e enviar a premiacao/);
  const [item] = R.listReminders(JP);
  assert.equal(item.tipo, 'tarefa');
  assert.equal(item.texto, 'premiacao do ano');
  assert.match(R.REMINDER_IMPLS.listar_lembretes({}, ctx).lembretes[0].tipo, /eu executo/);
  assert.match(R.REMINDER_IMPLS.agendar_tarefa({ pedido: 'x', em_minutos: 5 }, ctx).motivo, /o que fazer/);
  const desc = R.REMINDER_TOOLS.find((t) => t.function.name === 'criar_lembrete').function.description;
  assert.match(desc, /SO manda no grupo o aviso de texto/);
});

test('tarefa vencida: o agente executa e o resultado vai pro grupo marcando quem pediu', async () => {
  reset();
  const real = Date.now;
  R.addReminder({ jid: JP, nome: 'JP', groupJid: G, tipo: 'tarefa', pedido: 'resumir a semana e mandar aqui', texto: 'resumo da semana', em_minutos: 1 });
  R.addReminder({ jid: JP, nome: 'JP', groupJid: G, texto: 'beber agua', em_minutos: 1 });
  Date.now = () => real() + 120_000;
  const out = [];
  const sock = { sendMessage: async (_g, m) => (out.push(m), { key: { id: 'x' + out.length } }) };
  const ran = [];
  try {
    await sendDueReminders(sock, { runTask: async (t) => (ran.push(t.pedido), 'Semana: muito churrasco 🍖') });
    await new Promise((r) => setTimeout(r, 20));
  } finally {
    Date.now = real;
  }
  assert.deepEqual(ran, ['resumir a semana e mandar aqui']);
  assert.ok(out.some((m) => /lembrete: beber agua/.test(m.text)));
  const task = out.find((m) => /Tarefa agendada/.test(m.text));
  assert.match(task.text, /📌 Tarefa agendada por @5511111: resumo da semana\n\nSemana: muito churrasco/);
  assert.deepEqual(task.mentions, [JP]);
  assert.deepEqual(R.listReminders(JP), []);
});

test('tarefa que falha: tenta de novo e, na terceira, avisa quem pediu e desiste', async () => {
  reset();
  const { reminder } = R.addReminder({ jid: JP, nome: 'JP', groupJid: G, tipo: 'tarefa', pedido: 'algo que quebra', em_minutos: 1 });
  const out = [];
  const sock = { sendMessage: async (_g, m) => (out.push(m.text), {}) };
  const boom = async () => {
    throw new Error('falhou');
  };
  for (let i = 0; i < 2; i++) await runDueTask(sock, R.listReminders(JP)[0], boom);
  assert.equal(out.length, 0);
  assert.equal(R.listReminders(JP)[0].tentativas, 2);
  await runDueTask(sock, R.listReminders(JP)[0], boom);
  assert.match(out[0], /não consegui executar a tarefa agendada "algo que quebra"/);
  assert.equal(R.listReminders(JP).find((r) => r.id === reminder.id), undefined);
});

test('answerDataQuestion em modo tarefa: regras de tarefa, sem funcoes de agendar, limites maiores', async () => {
  let req;
  const client = { chat: { completions: { create: async (r) => ((req ??= r), { choices: [{ message: { role: 'assistant', content: '*Melhores do Ano*' } }] }) } } };
  const task = { id: 7, nome: 'JP', createdTs: Math.floor(Date.now() / 1000), pedido: 'premiacao do ano pro Laercio' };
  const out = await answerDataQuestion(client, G, '', { asker: 'JP', askerJid: JP, task });
  assert.equal(out, '*Melhores do Ano*');
  assert.match(req.messages[0].content, /EXECUTANDO UMA TAREFA AGENDADA/);
  assert.match(req.messages.at(-1).content, /TAREFA AGENDADA #7, pedida por JP .*premiacao do ano pro Laercio/);
  const names = req.tools.map((t) => t.function.name);
  assert.ok(names.includes('retrospectiva_ano') && names.includes('buscar_mensagens'));
  assert.ok(!names.includes('agendar_tarefa') && !names.includes('criar_lembrete'));
  assert.ok(TASK_LIMITS.maxSteps > 8);
});

test('tarefa via Responses usa o esforco das tarefas (medium) e o modelo de TASK_MODEL', async () => {
  let req;
  const client = { responses: { create: async (r) => ((req ??= r), { model: r.model, output_text: 'ok', output: [] }) }, chat: { completions: { create: async () => assert.fail('chat') } } };
  await answerDataQuestion(client, G, '', { asker: 'JP', askerJid: JP, task: { id: 1, nome: 'JP', createdTs: 1, pedido: 'premiacao' } });
  assert.deepEqual(req.reasoning, { effort: 'medium' });
  assert.ok(!req.tools.some((t) => t.name === 'agendar_tarefa'));
});

test('prompt normal: regra das promessas e agendar_tarefa disponivel', async () => {
  let req;
  const client = { chat: { completions: { create: async (r) => ((req ??= r), { choices: [{ message: { role: 'assistant', content: 'ok' } }] }) } } };
  await answerDataQuestion(client, G, 'oi', { asker: 'JP', askerJid: JP });
  assert.match(req.messages[0].content, /PROMESSAS/);
  assert.ok(req.tools.some((t) => t.function.name === 'agendar_tarefa'));
  fs.rmSync(base, { recursive: true, force: true });
});
