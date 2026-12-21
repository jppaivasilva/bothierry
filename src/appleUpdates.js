// Novas versoes dos sistemas da Apple (iOS, iPadOS, watchOS e macOS): le o feed
// oficial de lancamentos da Apple e descobre o que saiu e ainda nao foi avisado.
// Partes "puras" (sem WhatsApp), pra dar pra testar; quem consulta e manda e o
// src/bot/appleUpdatesFlow.js.
import { extractXmlTag, decodeXmlEntities } from './news.js';

export const APPLE_FEED_URL = 'https://developer.apple.com/news/releases/rss/';

export const SYSTEMS = [
  { name: 'iOS', emoji: '📱' },
  { name: 'iPadOS', emoji: '📲' },
  { name: 'watchOS', emoji: '⌚' },
  { name: 'macOS', emoji: '💻' },
];

// Bot muito tempo fora do ar: versao mais velha que isso nao vira aviso atrasado.
const MAX_AGE_MS = 48 * 3600000;

// "iOS 27.3.1 (24C101)", "macOS Sequoia 15.1 (24B83)", "iOS 16.4.1 (a) (20E772520a)".
// Beta e RC nao casam: depois do numero so pode vir a letra da correcao e o build.
const TITLE_RE = /^(iOS|iPadOS|watchOS|macOS) (?:[A-Z][a-z]+ )*(\d+(?:\.\d+)*(?: \([a-z]\))?)(?: \([0-9A-Za-z]+\))?$/;

/** Compara "27.3.1" com "27.10" numero a numero (negativo = a e mais antiga). */
export function compareVersions(a, b) {
  const pa = a.split(/[^\d]+/).filter(Boolean).map(Number);
  const pb = b.split(/[^\d]+/).filter(Boolean).map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff) return diff;
  }
  return 0;
}

/**
 * Versoes finais do feed: [{ id, system, version, date (ms), legacy }], uma por
 * sistema + versao (a Apple repete a mesma versao com builds diferentes).
 * legacy = correcao de uma geracao anterior (ex.: iOS 18.7.13 com o iOS 27 no ar).
 */
export function parseReleases(xml) {
  const byId = new Map();
  for (const [, item] of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const title = decodeXmlEntities(extractXmlTag(item, 'title') || '').replace(/\s+/g, ' ').trim();
    const match = title.match(TITLE_RE);
    if (!match) continue;
    const [, system, version] = match;
    const id = `${system} ${version}`;
    const date = Date.parse(extractXmlTag(item, 'pubDate') || '') || 0;
    const known = byId.get(id);
    if (known) known.date = Math.min(known.date, date); // vale a data do primeiro lancamento
    else byId.set(id, { id, system, version, date });
  }
  const releases = [...byId.values()];
  const newestMajor = {};
  for (const r of releases) newestMajor[r.system] = Math.max(newestMajor[r.system] || 0, parseInt(r.version, 10));
  return releases.map((r) => ({ ...r, legacy: parseInt(r.version, 10) < newestMajor[r.system] }));
}

/** O que avisar agora: ainda nao visto e recente. */
export function pickNew(releases, seenIds, now = Date.now()) {
  const seen = new Set(seenIds);
  return releases.filter((r) => !seen.has(r.id) && now - r.date <= MAX_AGE_MS);
}

/** A versao mais nova de cada sistema (usado no !testarapple). */
export function latestReleases(releases) {
  return SYSTEMS.map(({ name }) => releases.filter((r) => r.system === name).sort((a, b) => compareVersions(b.version, a.version))[0]).filter(Boolean);
}

const formatDate = (ms) => new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', year: 'numeric' }).format(new Date(ms));

/** Uma mensagem so com tudo que saiu junto (a Apple costuma lancar todos de uma vez). */
export function buildUpdatesText(releases) {
  const order = (r) => SYSTEMS.findIndex((s) => s.name === r.system);
  const sorted = [...releases].sort((a, b) => order(a) - order(b) || compareVersions(b.version, a.version));
  const dates = new Set(sorted.map((r) => formatDate(r.date)));
  const line = (r) => `${SYSTEMS[order(r)].emoji} *${r.id}*${dates.size > 1 ? ` (${formatDate(r.date)})` : ''}`;
  const current = sorted.filter((r) => !r.legacy);
  const legacy = sorted.filter((r) => r.legacy);

  const blocks = [sorted.length === 1 ? '🍎 *Saiu atualização da Apple!*' : '🍎 *Saíram atualizações da Apple!*'];
  if (current.length) blocks.push(current.map(line).join('\n'));
  if (legacy.length) blocks.push(`Pra aparelhos mais antigos:\n${legacy.map(line).join('\n')}`);
  if (dates.size === 1) blocks.push(`📅 Lançamento: ${[...dates][0]}`);
  blocks.push('Pra instalar: Ajustes > Geral > Atualização de Software.');
  return blocks.join('\n\n');
}
