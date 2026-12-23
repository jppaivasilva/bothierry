// Nucleo do agente de IA: em vez de "uma funcao e pronto", a IA pode encadear
// varias consultas (funcoes) — olhar o resultado de uma, decidir a proxima — ate
// ter o que precisa pra responder. Protecoes: maximo de passos, teto de gasto
// por pergunta, consulta repetida reaproveitada (evita laco), tempo limite por
// funcao. Cada pergunta deixa um "traco" (passos, funcoes, custo) em
// agent_traces.jsonl, que a aba "Agente" do painel (so root) mostra.
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { estimateCostUsd } from './usage.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TRACE_FILE = process.env.AGENT_TRACES_FILE || path.join(__dirname, '..', 'agent_traces.jsonl');

export const AGENT_LIMITS = {
  maxSteps: 8, // rodadas de funcoes antes de ser obrigado a responder
  maxCostUsd: 0.1, // gasto estimado por pergunta; passou, responde com o que tem
  toolTimeoutMs: 20_000,
  maxToolResultChars: 12_000,
};

// Modelo do agente: troca pelo .env (AGENT_MODEL) sem mexer no codigo. Se o
// modelo recusar a chamada (parametro/modelo invalido), a pergunta e refeita no
// FALLBACK_MODEL (Chat Completions, sem raciocinio) pra ninguem ficar sem resposta.
export const AGENT_MODEL = process.env.AGENT_MODEL || 'gpt-5.4-mini';
export const FALLBACK_MODEL = 'gpt-6-luna';
const REASONING_EFFORT = process.env.AGENT_REASONING_EFFORT || 'low';
const isReasoningModel = (model) => /^(gpt-[5-9]|o\d)/.test(model);

/**
 * Parametros de geracao no Chat Completions (usado no diario e no fallback).
 * As familias GPT-5 e GPT-6 usam max_completion_tokens e reasoning_effort; a
 * GPT-5 so aceita temperature com "none", e na GPT-6 ela nem e mandada. No Chat
 * Completions a OpenAI RECUSA (400 "Function tools with reasoning_effort are
 * not supported") esforco diferente de "none" junto com funcoes — por isso o agente usa a API Responses (abaixo).
 */
export function generationParams(model, { temperature = 0.4, maxTokens = 3000, withTools = false, effort = REASONING_EFFORT } = {}) {
  if (isReasoningModel(model)) {
    const e = withTools ? 'none' : effort;
    return { reasoning_effort: e, max_completion_tokens: maxTokens * 3, ...(e === 'none' && model.startsWith('gpt-5') ? { temperature } : {}) };
  }
  return { temperature, max_tokens: maxTokens };
}

const clip = (v, n) => (v == null ? v : String(v).length > n ? String(v).slice(0, n) + '…' : String(v));

function withTimeout(promise, ms) {
  let timer;
  return Promise.race([promise, new Promise((_, rej) => (timer = setTimeout(() => rej(new Error('a consulta demorou demais')), ms)))]).finally(() => clearTimeout(timer));
}

const FORCE_ANSWER = 'Limite de consultas desta pergunta atingido: responda AGORA com o que ja tem, sem chamar mais funcoes e sem inventar o que faltou — se algo ficou sem resposta, diga isso com naturalidade.';

// ---- Adaptadores: o laco e o mesmo, muda so o formato da API ----

// Chat Completions: historico em `messages`, funcoes no formato { type, function }.
function chatAdapter({ client, model, messages, tools, temperature, maxTokens }) {
  const msgs = [...messages];
  return {
    api: 'chat',
    async step(mustAnswer) {
      if (mustAnswer) msgs.push({ role: 'system', content: FORCE_ANSWER });
      const res = await client.chat.completions.create({
        model,
        messages: msgs,
        ...generationParams(model, { temperature, maxTokens, withTools: !mustAnswer }),
        ...(mustAnswer ? {} : { tools, tool_choice: 'auto' }),
      });
      const u = res.usage;
      const message = res.choices?.[0]?.message;
      const calls = (message?.tool_calls || []).map((c) => ({ id: c.id, name: c.function.name, arguments: c.function.arguments }));
      if (calls.length) msgs.push(message);
      return { model: res.model || model, inTok: u?.prompt_tokens, cachedTok: u?.prompt_tokens_details?.cached_tokens || 0, outTok: u?.completion_tokens, calls, text: message?.content?.trim() || null };
    },
    addResults(results) {
      for (const r of results) msgs.push({ role: 'tool', tool_call_id: r.id, content: r.content });
    },
  };
}

// Converte o historico do formato chat pro formato da API Responses.
export function toResponsesInput(messages) {
  return messages.map((m) => {
    if (typeof m.content === 'string') return { role: m.role, content: m.content };
    return {
      role: m.role,
      content: m.content.map((part) =>
        part.type === 'image_url' ? { type: 'input_image', image_url: part.image_url.url, detail: part.image_url.detail || 'auto' } : { type: 'input_text', text: part.text },
      ),
    };
  });
}

// API Responses: deixa o modelo RACIOCINAR enquanto usa funcoes (no Chat
// Completions isso e recusado). O raciocinio de cada passo volta junto com as
// chamadas de funcao (os itens de `output` sao reenviados no `input`).
function responsesAdapter({ client, model, messages, tools, temperature, maxTokens, effort }) {
  const input = toResponsesInput(messages);
  const rtools = tools.map((t) => ({ type: 'function', name: t.function.name, description: t.function.description, parameters: t.function.parameters, strict: false }));
  const reasoning = isReasoningModel(model);
  return {
    api: 'responses',
    async step(mustAnswer) {
      if (mustAnswer) input.push({ role: 'system', content: FORCE_ANSWER });
      const res = await client.responses.create({
        model,
        input,
        tools: rtools,
        tool_choice: mustAnswer ? 'none' : 'auto',
        max_output_tokens: maxTokens * 3,
        // nada fica guardado na OpenAI (mensagens do grupo); o raciocinio volta cifrado pra reenviar no passo seguinte
        store: false,
        ...(reasoning ? { reasoning: { effort }, include: ['reasoning.encrypted_content'] } : {}),
        ...(!reasoning || (effort === 'none' && model.startsWith('gpt-5')) ? { temperature } : {}),
      });
      const output = res.output || [];
      const calls = output.filter((o) => o.type === 'function_call').map((o) => ({ id: o.call_id, name: o.name, arguments: o.arguments }));
      if (calls.length) input.push(...output);
      const text =
        res.output_text ??
        output
          .filter((o) => o.type === 'message')
          .flatMap((o) => o.content || [])
          .filter((c) => c.type === 'output_text')
          .map((c) => c.text)
          .join('');
      const u = res.usage;
      return { model: res.model || model, inTok: u?.input_tokens, cachedTok: u?.input_tokens_details?.cached_tokens || 0, outTok: u?.output_tokens, calls, text: text?.trim() || null };
    },
    addResults(results) {
      for (const r of results) input.push({ type: 'function_call_output', call_id: r.id, output: r.content });
    },
  };
}

/**
 * Roda o laco do agente. `callTool(name, args)` executa uma funcao e devolve o resultado.
 * Devolve { answer, outcome, steps, costUsd } — outcome: ok | max_steps | cost_cap | empty.
 * Usa a API Responses (raciocinio + funcoes, esforco `effort`); se o modelo
 * recusar (400/404), refaz a pergunta inteira no FALLBACK_MODEL pelo Chat Completions.
 * `journal` (actionJournal.js) conta pro modelo reserva o que ja foi feito; `isCancelled` para o laco quando
 * a fila desistiu desta tentativa.
 * Erros da IA (ex.: limite mensal) sobem pro chamador, mas o traco e gravado antes.
 */
export async function runAgent({ client, model, messages, tools, callTool, temperature = 0.4, maxTokens = 3000, effort = REASONING_EFFORT, meta = {}, limits = {}, journal = null, isCancelled = () => false }) {
  const lim = { ...AGENT_LIMITS, ...limits };
  const startedAt = Date.now();
  const trace = { ts: Math.floor(startedAt / 1000), model, effort: isReasoningModel(model) ? effort : undefined, asker: meta.asker || null, question: clip(meta.question, 300), image: meta.image || undefined, outcome: 'ok', steps: [], costUsd: 0, totalMs: 0, answer: null };
  const seen = new Map(); // consulta repetida (mesma funcao+argumentos) reaproveita o resultado
  let costUsd = 0;

  const runLoop = async (adapter) => {
    let forced = null;
    for (let n = 1; n <= lim.maxSteps + 1; n++) {
      if (isCancelled()) throw new Error('tentativa abandonada (a fila desistiu de esperar)');
      const mustAnswer = n > lim.maxSteps || costUsd >= lim.maxCostUsd;
      if (mustAnswer && !forced) forced = n > lim.maxSteps ? 'max_steps' : 'cost_cap';
      const r = await adapter.step(mustAnswer);
      const stepCost = r.inTok != null ? estimateCostUsd(r.model, { inTok: r.inTok, cachedInTok: r.cachedTok, outTok: r.outTok }) || 0 : 0;
      costUsd += stepCost;
      const step = { n, inTok: r.inTok ?? null, outTok: r.outTok ?? null, costUsd: stepCost, tools: [] };
      trace.steps.push(step);

      const calls = mustAnswer ? [] : r.calls;
      if (calls.length === 0) {
        trace.outcome = forced || (r.text ? 'ok' : 'empty');
        trace.answer = clip(r.text, 400);
        return { answer: r.text, outcome: trace.outcome, steps: trace.steps.length, costUsd };
      }

      const results = await Promise.all(
        calls.map(async (call) => {
          const t0 = Date.now();
          let args = {};
          let result;
          let reused = false;
          try {
            args = JSON.parse(call.arguments || '{}');
            const key = call.name + JSON.stringify(args);
            if (seen.has(key)) {
              result = seen.get(key);
              reused = true;
            } else {
              result = await withTimeout(Promise.resolve(callTool(call.name, args)), lim.toolTimeoutMs);
              seen.set(key, result);
            }
          } catch (err) {
            result = { erro: String(err.message || err) };
          }
          step.tools.push({ name: call.name, args: clip(JSON.stringify(args), 200), ms: Date.now() - t0, erro: result?.erro ? clip(result.erro, 160) : undefined, reused: reused || undefined });
          return { id: call.id, content: clip(JSON.stringify(result), lim.maxToolResultChars) };
        }),
      );
      adapter.addResults(results);
    }
    // inalcancavel na pratica (o ultimo passo nunca tem funcoes), mas nao deixa o laco acabar mudo
    trace.outcome = 'empty';
    return { answer: null, outcome: 'empty', steps: trace.steps.length, costUsd };
  };

  try {
    const useResponses = typeof client.responses?.create === 'function' && process.env.AGENT_API !== 'chat';
    const opts = { client, model, messages, tools, temperature, maxTokens, effort };
    try {
      return await runLoop(useResponses ? responsesAdapter(opts) : chatAdapter(opts));
    } catch (err) {
      // 400/404 = o modelo configurado nao aceitou (nome errado, parametro novo...): refaz no modelo antigo
      if (model === FALLBACK_MODEL || ![400, 404].includes(err?.status)) throw err;
      console.error(`[agente] ${model} recusou a chamada (${err.status}: ${clip(err.message, 160)}); usando ${FALLBACK_MODEL} nesta pergunta`);
      trace.fallback = clip(err.message, 160);
      trace.model = FALLBACK_MODEL;
      seen.clear();
      return await runLoop(chatAdapter({ ...opts, model: FALLBACK_MODEL, messages: [...messages, ...(journal?.notes() || [])] }));
    }
  } catch (err) {
    trace.outcome = err?.code === 'AI_BUDGET_EXCEEDED' ? 'budget' : 'error';
    trace.error = clip(err?.message || err, 200);
    throw err;
  } finally {
    trace.costUsd = costUsd;
    trace.totalMs = Date.now() - startedAt;
    saveTrace(trace);
  }
}

// ---------------- tracos ----------------
const MAX_TRACE_BYTES = 2 * 1024 * 1024;

function saveTrace(trace) {
  try {
    try {
      if (fs.statSync(TRACE_FILE).size > MAX_TRACE_BYTES) {
        const keep = fs.readFileSync(TRACE_FILE, 'utf-8').split('\n').filter(Boolean).slice(-500);
        fs.writeFileSync(TRACE_FILE, keep.join('\n') + '\n');
      }
    } catch {
      // arquivo ainda nao existe
    }
    fs.appendFileSync(TRACE_FILE, JSON.stringify(trace) + '\n');
  } catch (err) {
    console.error('Erro ao registrar traco do agente:', err);
  }
}

function readTraces() {
  try {
    return fs
      .readFileSync(TRACE_FILE, 'utf-8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}

/** Resumo e ultimas perguntas pra aba "Agente" do painel. */
export function getAgentOverview(limit = 40, now = Date.now()) {
  const all = readTraces();
  const since = Math.floor(now / 1000) - 30 * 86400;
  const recent = all.filter((t) => t.ts >= since);
  const n = recent.length;
  const outcomes = {};
  const tools = new Map();
  let steps = 0, cost = 0, ms = 0;
  for (const t of recent) {
    outcomes[t.outcome] = (outcomes[t.outcome] || 0) + 1;
    steps += t.steps.length;
    cost += t.costUsd || 0;
    ms += t.totalMs || 0;
    for (const s of t.steps) {
      for (const c of s.tools) {
        const e = tools.get(c.name) || { name: c.name, calls: 0, errors: 0 };
        e.calls += 1;
        if (c.erro) e.errors += 1;
        tools.set(c.name, e);
      }
    }
  }
  return {
    days: 30,
    questions: n,
    avgSteps: n ? steps / n : 0,
    avgCostUsd: n ? cost / n : 0,
    totalCostUsd: cost,
    avgMs: n ? ms / n : 0,
    outcomes,
    tools: [...tools.values()].sort((a, b) => b.calls - a.calls),
    recent: all.slice(-limit).reverse(),
  };
}
