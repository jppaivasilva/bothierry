// Busca no historico inteiro do grupo pro agente: "quando falaram do show?",
// "o que o Fulano disse sobre o jogo novo?", "o que tava rolando quando ele
// mandou isso?". Funcoes puras sobre os registros (db.js), sem IA: a IA so
// decide o que procurar e le o resultado.
import { formatDisplayName } from './displayNames.js';

const norm = (s) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

// Palavras curtas e muito comuns nao ajudam a achar nada.
const STOP = new Set(['de', 'da', 'do', 'das', 'dos', 'que', 'e', 'o', 'a', 'os', 'as', 'um', 'uma', 'em', 'no', 'na', 'nos', 'nas', 'pra', 'para', 'por', 'com', 'se', 'eu', 'voce', 'ele', 'ela']);

export const SEARCH_LIMITS = { maxHits: 40, maxTrecho: 80, maxTextChars: 300 };

const hourFmt = new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit' });
const hhmm = (ts) => hourFmt.format(new Date(ts * 1000));
const clip = (s, n) => (s.length > n ? s.slice(0, n) + '…' : s);
const row = (r) => ({ data: r.messageDate, hora: hhmm(r.timestamp), quem: formatDisplayName(r.senderName), texto: clip(String(r.text).replace(/@\d+/g, '@alguem'), SEARCH_LIMITS.maxTextChars) });

/** Termos de busca: separa por espaco (ou "frase entre aspas"), sem acento, sem palavra vazia. */
export function parseTerms(texto) {
  const terms = [];
  const raw = String(texto ?? '');
  for (const m of raw.matchAll(/"([^"]+)"|(\S+)/g)) {
    const t = norm(m[1] ?? m[2]).replace(/[^\p{L}\p{N}\s-]/gu, '').trim();
    if (t && (m[1] || !STOP.has(t))) terms.push(t);
  }
  return terms;
}

// Prefixo de palavra: "show" acha "shows", "flamengo" acha "flamenguista" nao (precisa "flameng").
const termRegex = (t) => new RegExp(`(^|[^\\p{L}\\p{N}])${t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'u');

/**
 * Procura mensagens que tenham TODOS os termos (ou, se nenhuma tiver, as que tem
 * mais termos). Filtros: pessoa (via matchesName), periodo (YYYY-MM-DD).
 * Devolve as mais recentes primeiro, ate maxHits, com o total e quantas por pessoa.
 */
export function buscarMensagens(records, { texto, nome = null, desde = null, ate = null } = {}, { matchesName = () => true, maxHits = SEARCH_LIMITS.maxHits } = {}) {
  const terms = parseTerms(texto);
  if (terms.length === 0) return { erro: 'diga o que procurar (uma ou mais palavras)' };
  const regs = terms.map(termRegex);

  const scored = [];
  for (const r of records) {
    if (!r.text) continue;
    if (desde && r.messageDate < desde) continue;
    if (ate && r.messageDate > ate) continue;
    if (nome && !matchesName(r.senderName, nome)) continue;
    const n = norm(r.text);
    let score = 0;
    for (const re of regs) if (re.test(n)) score++;
    if (score > 0) scored.push({ r, score });
  }

  const all = scored.filter((s) => s.score === terms.length);
  const parcial = all.length === 0 && terms.length > 1;
  const hits = parcial ? scored.filter((s) => s.score >= Math.max(1, terms.length - 1)) : all;
  hits.sort((a, b) => b.score - a.score || b.r.timestamp - a.r.timestamp);

  const porPessoa = {};
  for (const { r } of hits) {
    const k = formatDisplayName(r.senderName);
    porPessoa[k] = (porPessoa[k] || 0) + 1;
  }
  const first = hits.reduce((a, b) => (!a || b.r.timestamp < a.r.timestamp ? b : a), null)?.r;
  const shown = hits.slice(0, maxHits).map((s) => s.r).sort((a, b) => b.timestamp - a.timestamp);
  return {
    termos: terms,
    total: hits.length,
    ...(parcial ? { obs: 'nenhuma mensagem tinha todos os termos; mostrando as que tem quase todos' } : {}),
    primeira: first ? `${first.messageDate} ${hhmm(first.timestamp)}` : null,
    por_pessoa: porPessoa,
    truncado: hits.length > maxHits,
    mensagens: shown.map(row),
  };
}

/**
 * A conversa em volta de um momento: mensagens de `minutos` antes ate `minutos`
 * depois de data+hora (horario de Brasilia), em ordem, ate maxTrecho.
 */
export function lerTrecho(records, { data, hora = '12:00', minutos = 30 } = {}) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(data))) return { erro: 'data invalida (use YYYY-MM-DD)' };
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hora));
  if (!m) return { erro: 'hora invalida (use HH:MM)' };
  const [y, mo, d] = data.split('-').map(Number);
  const center = Math.floor(Date.UTC(y, mo - 1, d, Number(m[1]) + 3, Number(m[2])) / 1000); // Brasilia = UTC-3
  const span = Math.min(Math.max(Number(minutos) || 30, 5), 240) * 60;
  const inWin = records.filter((r) => r.text && r.timestamp >= center - span && r.timestamp <= center + span).sort((a, b) => a.timestamp - b.timestamp);
  // janela cheia demais: fica com as mais perto do centro
  const kept = inWin.length > SEARCH_LIMITS.maxTrecho
    ? [...inWin].sort((a, b) => Math.abs(a.timestamp - center) - Math.abs(b.timestamp - center)).slice(0, SEARCH_LIMITS.maxTrecho).sort((a, b) => a.timestamp - b.timestamp)
    : inWin;
  return { de: hhmm(center - span), ate: hhmm(center + span), data, total: inWin.length, truncado: kept.length < inWin.length, mensagens: kept.map(row) };
}

export const SEARCH_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'buscar_mensagens',
      description:
        'Procura no HISTORICO INTEIRO do grupo as mensagens que falam de um assunto (por palavras). Use pra "quando falaram de X", ' +
        '"o que o grupo/Fulano disse sobre X", "quem falou de X", "ja mandaram link de X". Termos sem acento; frase exata entre aspas. ' +
        'Traz as mais recentes, o total, a primeira vez e quantas por pessoa. Tente sinonimos se vier vazio.',
      parameters: {
        type: 'object',
        properties: {
          texto: { type: 'string', description: 'Palavras do assunto (ex: "show coldplay", "churrasco sabado").' },
          nome: { type: 'string', description: 'So mensagens desta pessoa (nome ou apelido). Opcional.' },
          desde: { type: 'string', description: 'Data YYYY-MM-DD inicial (opcional).' },
          ate: { type: 'string', description: 'Data YYYY-MM-DD final (opcional).' },
        },
        required: ['texto'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'ler_trecho',
      description:
        'Abre a conversa do grupo em volta de um momento (data + hora), pra entender o contexto de uma mensagem achada com ' +
        'buscar_mensagens ou "o que tava rolando ontem a noite". Padrao: 30 min antes e depois.',
      parameters: {
        type: 'object',
        properties: {
          data: { type: 'string', description: 'Data YYYY-MM-DD.' },
          hora: { type: 'string', description: 'Hora HH:MM (Brasilia).' },
          minutos: { type: 'integer', description: 'Minutos antes e depois (5 a 240, padrao 30).' },
        },
        required: ['data', 'hora'],
      },
    },
  },
];
