// Gera o diario do grupo (src/groupDiary.js) pros dias passados — o cron so
// escreve dali pra frente. Pula os dias que ja tem (use --refazer pra refazer).
//
// Uso (na VM, na pasta do bot):
//   node --env-file=.env scripts/gerar-diario.js [dias]          (padrao: 30)
//   node --env-file=.env scripts/gerar-diario.js 2026-11-01 2026-11-30
//   ... --refazer   refaz os dias que ja existem
// Custo aproximado com gpt-5.4-mini: ~US$ 0,02 por dia movimentado (entra na trava mensal).
import OpenAI from 'openai';
import { getAllRecordsForGroup, getMainGroupJid } from '../src/db.js';
import { trackOpenAIUsage } from '../src/usage.js';
import { catchUpDiary, previousDates, DIARY_MODEL } from '../src/groupDiary.js';

const args = process.argv.slice(2);
const force = args.includes('--refazer');
const rest = args.filter((a) => a !== '--refazer');

let dates;
if (rest.length === 2 && rest.every((a) => /^\d{4}-\d{2}-\d{2}$/.test(a))) {
  dates = [];
  for (let d = new Date(`${rest[0]}T12:00:00Z`); d.toISOString().slice(0, 10) <= rest[1]; d.setUTCDate(d.getUTCDate() + 1)) dates.push(d.toISOString().slice(0, 10));
} else {
  const n = Number(rest[0] || 30);
  if (!(n > 0 && n <= 400)) {
    console.error('Uso: node --env-file=.env scripts/gerar-diario.js [dias | AAAA-MM-DD AAAA-MM-DD] [--refazer]');
    process.exit(1);
  }
  dates = previousDates(n);
}

if (!process.env.OPENAI_API_KEY) {
  console.error('OPENAI_API_KEY nao configurada no .env.');
  process.exit(1);
}
const groupJid = getMainGroupJid();
if (!groupJid) {
  console.error('Nao achei o grupo principal no historico.');
  process.exit(1);
}
const client = trackOpenAIUsage(new OpenAI({ apiKey: process.env.OPENAI_API_KEY }));
console.log(`Diario de ${dates[0]} a ${dates.at(-1)} (${dates.length} dias) com ${DIARY_MODEL}${force ? ', refazendo os existentes' : ''}...`);
const made = await catchUpDiary(client, groupJid, getAllRecordsForGroup(groupJid), dates, { force, log: console.log });
console.log(`Pronto: ${made} dia(s) escritos em group_diary.json.`);
