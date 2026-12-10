// Topicos sensiveis do grupo: !topicos lista, !addtopico / !editartopico / !removertopico mexem na lista.
// Ficam so na VM (topicos_sensiveis.json, fora do git, entra no backup). Se o
// arquivo ainda nao existe, comeca com a lista inicial abaixo.
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_FILE = path.join(__dirname, '..', 'topicos_sensiveis.json');

export const INITIAL_TOPICS = ['Memória', 'Ar-condicionado', 'Mouse Pad', 'Garrafa Pet'];
export const MAX_TOPIC_LENGTH = 60;

/** Chave de comparacao: sem acento, minusculo, espacos/hifens normalizados ("ar condicionado" = "Ar-condicionado"). */
export function topicKey(text) {
  return String(text ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[\s\-_]+/g, ' ')
    .trim();
}

/** [{ topico, por, em }] — por = nome de quem cadastrou (null nos iniciais). */
export function loadTopics(file = DEFAULT_FILE) {
  try {
    const list = JSON.parse(fs.readFileSync(file, 'utf-8'));
    if (Array.isArray(list)) return list.filter((t) => t && typeof t.topico === 'string' && t.topico.trim());
  } catch {
    // arquivo ainda nao existe (ou quebrou): comeca com a lista inicial
  }
  const initial = INITIAL_TOPICS.map((topico) => ({ topico, por: null, em: null }));
  saveTopics(initial, file);
  return initial;
}

function saveTopics(list, file) {
  fs.writeFileSync(file, JSON.stringify(list, null, 2) + '\n');
}

/** Retorna { ok: true, topic } ou { ok: false, error, existing? }. */
export function addTopic(rawText, { by = null, now = new Date(), file = DEFAULT_FILE } = {}) {
  const topico = String(rawText ?? '').trim().replace(/\s+/g, ' ');
  if (!topico) return { ok: false, error: 'vazio' };
  if (topico.length > MAX_TOPIC_LENGTH) return { ok: false, error: 'longo' };
  const list = loadTopics(file);
  const key = topicKey(topico);
  const existing = list.find((t) => topicKey(t.topico) === key);
  if (existing) return { ok: false, error: 'repetido', existing: existing.topico };
  const topic = { topico, por: by || null, em: now.toISOString() };
  list.push(topic);
  saveTopics(list, file);
  return { ok: true, topic };
}

/**
 * Troca o texto do topico numero n (1 = primeiro, como no !topicos).
 * Retorna { ok: true, before, topic } ou { ok: false, error, existing? }.
 */
export function editTopic(n, rawText, { by = null, now = new Date(), file = DEFAULT_FILE } = {}) {
  const topico = String(rawText ?? '').trim().replace(/\s+/g, ' ');
  const list = loadTopics(file);
  const idx = Number(n) - 1;
  if (!Number.isInteger(idx) || idx < 0 || idx >= list.length) return { ok: false, error: 'numero' };
  if (!topico) return { ok: false, error: 'vazio' };
  if (topico.length > MAX_TOPIC_LENGTH) return { ok: false, error: 'longo' };
  const key = topicKey(topico);
  const existing = list.find((t, i) => i !== idx && topicKey(t.topico) === key);
  if (existing) return { ok: false, error: 'repetido', existing: existing.topico };
  const before = list[idx].topico;
  list[idx] = { topico, por: by || null, em: now.toISOString() };
  saveTopics(list, file);
  return { ok: true, before, topic: list[idx] };
}

/** Remove o topico numero n. Retorna { ok: true, removed } ou { ok: false, error: 'numero' }. */
export function removeTopic(n, { file = DEFAULT_FILE } = {}) {
  const list = loadTopics(file);
  const idx = Number(n) - 1;
  if (!Number.isInteger(idx) || idx < 0 || idx >= list.length) return { ok: false, error: 'numero' };
  const [removed] = list.splice(idx, 1);
  saveTopics(list, file);
  return { ok: true, removed };
}

/** Aviso que o bot manda, citando o topico da lista que disparou o bloqueio. */
export function sensitiveWarning(topic) {
  return `⚠️ Tópico sensível: *${topic}*. Melhor parar, amigo.`;
}

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Qual topico sensivel a mensagem cita? Devolve o topico (como esta na lista) ou null.
 * Compara palavra inteira, sem acento e sem diferenciar maiuscula; aceita plural
 * ("memórias") e as palavras juntas ou separadas por espaco/hifen ("mousepad",
 * "ar condicionado"). Comandos (!addtopico, !topicos...) nao contam.
 */
export function findSensitiveTopic(text, topics) {
  const raw = String(text ?? '').trim();
  if (!raw || /^[!/]\S/.test(raw)) return null;
  const haystack = raw.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
  for (const t of topics) {
    const words = topicKey(t.topico).split(' ').filter(Boolean);
    if (!words.length) continue;
    const body = words.map((w) => `${escapeRegex(w)}s?`).join('[\\s\\-_]*');
    if (new RegExp(`(?<![\\p{L}\\p{N}])${body}(?![\\p{L}\\p{N}])`, 'u').test(haystack)) return t.topico;
  }
  return null;
}
