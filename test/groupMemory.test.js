import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'bothierry-gmem-'));
process.env.GROUP_DIARY_FILE = path.join(base, 'diary.json');
process.env.AGENT_TRACES_FILE = path.join(base, 'traces.jsonl');

const { buscarMensagens, lerTrecho, parseTerms } = await import('../src/groupSearch.js');
const D = await import('../src/groupDiary.js');
const { runAgent, generationParams } = await import('../src/agent.js');

const G = '1@g.us';
// 2026-12-20 20:00 em Brasilia = 23:00 UTC
const T0 = Math.floor(Date.UTC(2026, 11, 20, 23, 0) / 1000);
const rec = (min, senderName, text, messageDate = '2026-12-20') => ({ groupJid: G, senderJid: senderName + '@s', senderName, timestamp: T0 + min * 60, messageDate, text });
const RECORDS = [
  rec(-600, 'Ana', 'alguem vai no show do Coldplay?', '2026-12-20'),
  rec(-590, 'Bruno', 'eu vou! ja comprei o ingresso'),
  rec(0, 'Carlos', 'Churrasco sábado na minha casa?'),
  rec(2, 'Ana', 'bora, levo a cerveja'),
  rec(5, 'Bruno', 'sabado nao posso'),
  rec(2000, 'Carlos', 'e o churrasco, ainda de pé?', '2026-12-22'),
  rec(2001, 'Ana', 'shows bons esse ano'),
];

test('parseTerms: sem acento, sem palavra vazia, frase entre aspas', () => {
  assert.deepEqual(parseTerms('o Churrasco de sábado'), ['churrasco', 'sabado']);
  assert.deepEqual(parseTerms('"show do coldplay" ingresso'), ['show do coldplay', 'ingresso']);
});

test('buscarMensagens: acha por prefixo, ignora acento, filtra pessoa/periodo e conta por pessoa', () => {
  const r = buscarMensagens(RECORDS, { texto: 'churrasco' });
  assert.equal(r.total, 2);
  assert.equal(r.mensagens[0].texto, 'e o churrasco, ainda de pé?', 'mais recente primeiro');
  assert.equal(r.primeira, '2026-12-20 20:00');
  assert.deepEqual(r.por_pessoa, { Carlos: 2 });
  assert.equal(buscarMensagens(RECORDS, { texto: 'show' }).total, 2, '"show" acha "shows"');
  assert.equal(buscarMensagens(RECORDS, { texto: 'sabado' }).total, 2, 'sábado com e sem acento');
  assert.equal(buscarMensagens(RECORDS, { texto: 'churrasco', ate: '2026-12-21' }).total, 1);
  const byName = buscarMensagens(RECORDS, { texto: 'show', nome: 'ana' }, { matchesName: (n, q) => n.toLowerCase().includes(q) });
  assert.equal(byName.total, 2);
  assert.match(buscarMensagens(RECORDS, { texto: 'de o' }).erro, /o que procurar/);
});

test('buscarMensagens: sem todos os termos, mostra os quase', () => {
  const r = buscarMensagens(RECORDS, { texto: 'churrasco piscina' });
  assert.equal(r.total, 2);
  assert.match(r.obs, /quase/);
});

test('lerTrecho: janela em volta do horario de Brasilia', () => {
  const r = lerTrecho(RECORDS, { data: '2026-12-20', hora: '20:01', minutos: 10 });
  assert.deepEqual(r.mensagens.map((m) => m.quem), ['Carlos', 'Ana', 'Bruno']);
  assert.equal(r.mensagens[0].hora, '20:00');
  assert.match(lerTrecho(RECORDS, { data: 'ontem', hora: '10:00' }).erro, /data/);
});

test('diario: resume o dia com a IA, pula dia quieto, nao refaz e consulta por periodo', async () => {
  const many = Array.from({ length: 10 }, (_, i) => rec(i, i % 2 ? 'Ana' : 'Bruno', `mensagem ${i} sobre o churrasco`));
  let calls = 0;
  let sent;
  const client = { chat: { completions: { create: async (req) => ((calls++, (sent = req)), { choices: [{ message: { content: '- Carlos chamou pro churrasco' } }] }) } } };
  const made = await D.catchUpDiary(client, G, [...many, rec(2000, 'Carlos', 'oi', '2026-12-22')], ['2026-12-20', '2026-12-21', '2026-12-22']);
  assert.equal(made, 3);
  assert.equal(calls, 1, 'so o dia movimentado chama a IA');
  assert.match(sent.messages[1].content, /^Dia 2026-12-20:\n\d{2}:\d{2} Bruno: mensagem 0/);
  assert.equal(sent.reasoning_effort, 'low', 'gpt-5.x usa reasoning_effort');
  assert.equal(await D.writeDiaryDay(client, G, '2026-12-20', many), null, 'ja existe: nao refaz');
  const q = D.consultarDiario(G, { desde: '2026-12-20', ate: '2026-12-22' });
  assert.deepEqual(q.dias.map((d) => d.resumo), ['- Carlos chamou pro churrasco', '(dia sem mensagens)', '(dia quieto: so 1 mensagem(ns))']);
  assert.match(D.consultarDiario(G, { desde: '2025-01-01' }).obs, /nao tenho diario/);
  assert.deepEqual(D.previousDates(2, new Date('2026-12-22T15:00:00Z')), ['2026-12-20', '2026-12-21']);
});

test('generationParams: gpt-5 pensa (sem temperature), modelos antigos mantem temperature', () => {
  assert.deepEqual(generationParams('gpt-4o-mini', { temperature: 0.4, maxTokens: 100 }), { temperature: 0.4, max_tokens: 100 });
  const p = generationParams('gpt-5.4-mini', { temperature: 0.4, maxTokens: 100 });
  assert.equal(p.temperature, undefined);
  assert.equal(p.max_completion_tokens, 300);
  assert.equal(p.reasoning_effort, 'low');
  // com funcoes o chat completions so aceita "none" (senao 400)
  assert.deepEqual(generationParams('gpt-5.4-mini', { temperature: 0.4, maxTokens: 100, withTools: true }), { reasoning_effort: 'none', max_completion_tokens: 300, temperature: 0.4 });
});

test('runAgent: chamada com funcoes vai com reasoning_effort none; a resposta forcada sem funcoes usa o do .env', async () => {
  const reqs = [];
  const client = {
    chat: {
      completions: {
        create: async (req) => {
          reqs.push(req);
          if (req.tools && req.reasoning_effort !== 'none') throw Object.assign(new Error('Function tools with reasoning_effort are not supported'), { status: 400 });
          return { model: req.model, choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'c' + reqs.length, type: 'function', function: { name: 'f', arguments: JSON.stringify({ n: reqs.length }) } }] } }] };
        },
      },
    },
  };
  const tools = [{ type: 'function', function: { name: 'f', parameters: { type: 'object', properties: {} } } }];
  await runAgent({ client, model: 'gpt-5.4-mini', messages: [{ role: 'user', content: 'oi' }], tools, callTool: () => ({ ok: true }), limits: { maxSteps: 1 } });
  assert.equal(reqs[0].model, 'gpt-5.4-mini', 'nao caiu pro gpt-4o-mini');
  assert.equal(reqs[0].reasoning_effort, 'none');
  assert.equal(reqs.at(-1).tools, undefined);
  assert.equal(reqs.at(-1).reasoning_effort, 'low');
  assert.ok(reqs.every((r) => r.model === 'gpt-5.4-mini'));
});

test('runAgent: se o modelo novo recusar (400), refaz no gpt-4o-mini', async () => {
  const models = [];
  const client = {
    chat: {
      completions: {
        create: async (req) => {
          models.push(req.model);
          if (req.model === 'gpt-5.4-mini') throw Object.assign(new Error('Unsupported parameter'), { status: 400 });
          return { model: req.model, choices: [{ message: { role: 'assistant', content: 'oi' } }] };
        },
      },
    },
  };
  const r = await runAgent({ client, model: 'gpt-5.4-mini', messages: [{ role: 'user', content: 'oi' }], tools: [], callTool: () => ({}) });
  assert.equal(r.answer, 'oi');
  assert.deepEqual(models, ['gpt-5.4-mini', 'gpt-4o-mini']);
  fs.rmSync(base, { recursive: true, force: true });
});

test('runAgent via API Responses: raciocinio junto com funcoes, resultados voltam como function_call_output', async () => {
  const reqs = [];
  const client = {
    chat: { completions: { create: async () => assert.fail('nao deveria usar o chat') } },
    responses: {
      create: async (req) => {
        reqs.push(structuredClone(req));
        if (reqs.length === 1) {
          return { model: 'gpt-5.4-mini', usage: { input_tokens: 100, output_tokens: 20 }, output: [{ type: 'reasoning', id: 'rs_1', summary: [] }, { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'f', arguments: '{"x":1}' }] };
        }
        return { model: 'gpt-5.4-mini', usage: { input_tokens: 150, output_tokens: 30 }, output_text: 'pronto', output: [] };
      },
    },
  };
  const tools = [{ type: 'function', function: { name: 'f', description: 'faz f', parameters: { type: 'object', properties: { x: { type: 'integer' } } } } }];
  const r = await runAgent({ client, model: 'gpt-5.4-mini', effort: 'medium', messages: [{ role: 'system', content: 'sys' }, { role: 'user', content: [{ type: 'text', text: 'oi' }, { type: 'image_url', image_url: { url: 'data:x' } }] }], tools, callTool: (_n, a) => ({ dobro: a.x * 2 }) });
  assert.equal(r.answer, 'pronto');
  assert.deepEqual(reqs[0].reasoning, { effort: 'medium' }, 'raciocina mesmo com funcoes');
  assert.equal(reqs[0].temperature, undefined);
  assert.equal(reqs[0].store, false);
  assert.deepEqual(reqs[0].include, ['reasoning.encrypted_content']);
  assert.deepEqual(reqs[0].tools[0], { type: 'function', name: 'f', description: 'faz f', parameters: tools[0].function.parameters, strict: false });
  assert.deepEqual(reqs[0].input[1].content[1], { type: 'input_image', image_url: 'data:x', detail: 'auto' });
  const last = reqs[1].input;
  assert.equal(last.at(-3).type, 'reasoning', 'o raciocinio volta junto');
  assert.equal(last.at(-2).type, 'function_call');
  assert.deepEqual(last.at(-1), { type: 'function_call_output', call_id: 'call_1', output: '{"dobro":2}' });
  assert.ok(r.costUsd > 0);
});

test('runAgent: Responses recusou (400) -> refaz pelo chat no gpt-4o-mini', async () => {
  const client = {
    responses: { create: async () => { throw Object.assign(new Error('bad'), { status: 400 }); } },
    chat: { completions: { create: async (req) => ({ model: req.model, choices: [{ message: { role: 'assistant', content: `oi do ${req.model}` } }] }) } },
  };
  const r = await runAgent({ client, model: 'gpt-5.4-mini', messages: [{ role: 'user', content: 'oi' }], tools: [], callTool: () => ({}) });
  assert.equal(r.answer, 'oi do gpt-4o-mini');
});
