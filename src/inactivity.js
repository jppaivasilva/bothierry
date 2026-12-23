// Regra dos 90 dias: quem passa 90 dias sem mandar mensagem no grupo e removido.
// Aqui fica so a conta (quem remover); o envio esta em bot/inactivityFlow.js.

// A contagem comeca aqui: silencio de antes desta data nao conta pra ninguem.
// Pra valer tambem o silencio anterior, basta recuar COUNT_FROM (o historico do bot comeca em 2026-09-02);
// ENFORCE_FROM continua impedindo qualquer remocao antes da regra entrar em vigor.
export const COUNT_FROM = '2027-01-01';
export const ENFORCE_FROM = '2027-01-01';
export const INACTIVITY_DAYS = 90;

const DEFAULT_RULE = { countFrom: COUNT_FROM, enforceFrom: ENFORCE_FROM, days: INACTIVITY_DAYS };

const digitsOf = (jid) => String(jid ?? '').split('@')[0].split(':')[0];
const latest = (...dates) => dates.filter(Boolean).sort().pop();

export function addDays(date, days) {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** O WhatsApp identifica a mesma pessoa por numero ou por LID: devolve todos os ids conhecidos dela. */
export const idsOf = (p) => [p.id, p.lid, p.phoneNumber].filter(Boolean).map(digitsOf);

/** Map id -> { date, name } da ultima mensagem de cada pessoa. */
export function lastMessages(records) {
  const last = new Map();
  for (const r of records) {
    const id = digitsOf(r.senderJid);
    const known = last.get(id);
    if (!known || r.messageDate >= known.date) last.set(id, { date: r.messageDate, name: r.senderName });
  }
  return last;
}

/**
 * Decide quem sai hoje. `state` e o que foi salvo na ultima conferencia (null na primeira):
 *   { members: { id: { since } } }
 * `since` e quando a pessoa entrou no grupo (quem ja estava na primeira conferencia conta desde countFrom).
 * Devolve { toRemove, members }; toRemove traz { jid, key, name, lastDate }.
 */
export function planInactivity({ participants, last, state, today, botIds = [], rule = DEFAULT_RULE }) {
  const members = {};
  const toRemove = [];

  for (const p of participants) {
    const ids = idsOf(p);
    const key = digitsOf(p.id);
    const saved = ids.map((id) => state?.members?.[id]).find(Boolean);
    const since = saved?.since || (state ? today : rule.countFrom);
    members[key] = { since };
    if (p.admin || ids.some((id) => botIds.map(digitsOf).includes(id))) continue;

    const lastMessage = ids.map((id) => last.get(id)).filter(Boolean).sort((a, b) => a.date.localeCompare(b.date)).pop();
    const deadline = latest(addDays(latest(rule.countFrom, since, lastMessage?.date), rule.days), rule.enforceFrom);
    if (today >= deadline) toRemove.push({ jid: p.id, key, name: lastMessage?.name || null, lastDate: lastMessage?.date || null });
  }
  return { toRemove, members };
}

export function buildRemovalText(names) {
  const list = names.length > 1 ? `${names.slice(0, -1).join(', ')} e ${names.at(-1)}` : names[0];
  return `👋 ${list} ${names.length > 1 ? 'foram removidos' : 'foi removido(a)'} do grupo: ${INACTIVITY_DAYS} dias sem mandar mensagem.`;
}
