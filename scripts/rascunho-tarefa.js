// Gera o RASCUNHO de uma tarefa agendada com um modelo escolhido, SEM mandar
// nada pro grupo: grava em rascunhos/<data>-<modelo>.md e mostra passos,
// funcoes usadas, tokens e custo. Serve pra comparar modelos no mesmo pedido.
//
// Uso (na VM, na pasta do bot):
//   node --env-file=.env scripts/rascunho-tarefa.js <modelo> "<pedido>"
//   ex: node --env-file=.env scripts/rascunho-tarefa.js gpt-5.4 "Montar a premiacao Melhores do Ano 2026 que o Laercio pediu..."
// Pode rodar de fora do repo (ex: /tmp/rascunho-tarefa.mjs): usa a pasta atual como raiz do bot.
// O custo entra no consumo do painel (e na trava mensal) como qualquer chamada.
import fs from 'fs';
import path from 'path';
import { pathToFileURL } from 'url';

const [model, ...rest] = process.argv.slice(2);
const pedido = rest.join(' ').trim();
if (!model || pedido.length < 5) {
  console.error('Uso: node --env-file=.env scripts/rascunho-tarefa.js <modelo> "<pedido>"');
  process.exit(1);
}
if (!process.env.OPENAI_API_KEY) {
  console.error('OPENAI_API_KEY nao configurada no .env.');
  process.exit(1);
}
process.env.AGENT_MODEL = model; // lido na importacao (versoes antigas usam o do agente)
process.env.TASK_MODEL = model; // modelo das tarefas

const ROOT = process.cwd();
const load = (rel) => import(pathToFileURL(path.join(ROOT, rel)).href);
const { default: OpenAI } = await load('node_modules/openai/index.mjs').catch(() => import('openai'));
const { trackOpenAIUsage } = await load('src/usage.js');
const { getMainGroupJid } = await load('src/db.js');
const { answerDataQuestion } = await load('src/dataQuestions.js');

// Preco por 1M tokens (entrada, entrada em cache, saida), dez/2026, https://developers.openai.com/api/docs/pricing
const PRICES = {
  'gpt-4o-mini': [0.15, 0.075, 0.6],
  'gpt-5.4-nano': [0.2, 0.02, 1.25],
  'gpt-5.4-mini': [0.75, 0.075, 4.5],
  'gpt-5.4': [2.5, 0.25, 15],
  'gpt-5.6-luna': [0.2, 0.02, 1.2],
  'gpt-5.6-terra': [2, 0.2, 12],
  'gpt-5.6-sol': [5, 0.5, 30],
  'gpt-5.5': [5, 0.5, 30],
};

const usage = { calls: 0, inTok: 0, cachedTok: 0, outTok: 0, models: new Set(), tools: [] };
const client = trackOpenAIUsage(new OpenAI({ apiKey: process.env.OPENAI_API_KEY }));
// Soma o consumo das duas APIs (Chat Completions e Responses).
const count = (res, req, inTok, cachedTok, outTok, calls) => {
  usage.calls++;
  usage.models.add(res.model || req.model);
  usage.inTok += inTok || 0;
  usage.cachedTok += cachedTok || 0;
  usage.outTok += outTok || 0;
  for (const c of calls) usage.tools.push(`${c.name}(${String(c.arguments).slice(0, 80)})`);
};
const chatCreate = client.chat.completions.create.bind(client.chat.completions);
client.chat.completions.create = async (req) => {
  const res = await chatCreate(req);
  const u = res.usage || {};
  count(res, req, u.prompt_tokens, u.prompt_tokens_details?.cached_tokens, u.completion_tokens, (res.choices?.[0]?.message?.tool_calls || []).map((c) => c.function));
  return res;
};
if (client.responses?.create) {
  const respCreate = client.responses.create.bind(client.responses);
  client.responses.create = async (req) => {
    const res = await respCreate(req);
    const u = res.usage || {};
    count(res, req, u.input_tokens, u.input_tokens_details?.cached_tokens, u.output_tokens, (res.output || []).filter((o) => o.type === 'function_call'));
    return res;
  };
}

const groupJid = getMainGroupJid();
if (!groupJid) {
  console.error('Nao achei o grupo principal no historico.');
  process.exit(1);
}
const task = { id: 0, nome: 'JP (rascunho)', groupJid, createdTs: Math.floor(Date.now() / 1000), pedido };
const t0 = Date.now();
console.log(`Gerando rascunho com ${model}...`);
const answer = await answerDataQuestion(client, groupJid, '', { asker: task.nome, task });
const secs = Math.round((Date.now() - t0) / 1000);

const [pin, pcached, pout] = PRICES[model] || [];
const cost = pin != null ? ((usage.inTok - usage.cachedTok) * pin + usage.cachedTok * pcached + usage.outTok * pout) / 1e6 : null;
const report = [
  `# Rascunho — ${model}`,
  '',
  `- Pedido: ${pedido}`,
  `- Modelo(s) que responderam: ${[...usage.models].join(', ')}`,
  `- Chamadas a IA: ${usage.calls} · tokens: ${usage.inTok} entrada (${usage.cachedTok} em cache), ${usage.outTok} saida · ${secs}s`,
  `- Custo estimado: ${cost != null ? `US$ ${cost.toFixed(3)}` : 'sem preco cadastrado pra esse modelo'}`,
  `- Funcoes: ${usage.tools.join(' · ') || 'nenhuma'}`,
  '',
  '---',
  '',
  answer || '(sem resposta)',
  '',
].join('\n');
fs.mkdirSync(path.join(ROOT, 'rascunhos'), { recursive: true });
const file = path.join(ROOT, 'rascunhos', `${new Date().toISOString().slice(0, 10)}-${model}.md`);
fs.writeFileSync(file, report);
console.log(report);
console.log(`Gravado em ${file} (nada foi enviado ao grupo).`);
