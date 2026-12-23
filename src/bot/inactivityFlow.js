// Regra dos 90 dias sem mensagem (veja src/inactivity.js): avisa e remove, uma conferencia por dia.
// O bot precisa ser admin do grupo. O que ja foi avisado fica em inactivity_state.json (so na VM).
import fs from 'fs';
import path from 'path';
import { ROOT, sentByBot, findMainGroupJid, getBrasiliaNow } from './shared.js';
import { getAllRecordsForGroup } from '../db.js';
import { recordCronRun } from '../metrics.js';
import { logBotAction } from '../botLog.js';
import { formatDisplayName } from '../displayNames.js';
import { idsOf, lastMessages, planInactivity, buildWarningText, buildRemovalText, addDays, INACTIVITY_DAYS } from '../inactivity.js';

const STATE_FILE = path.join(ROOT, 'inactivity_state.json');
const digitsOf = (jid) => String(jid ?? '').split('@')[0].split(':')[0];
const nameOf = (person) => (person.name ? formatDisplayName(person.name) : `@${digitsOf(person.jid)}`);

// Arquivo corrompido lanca erro de proposito: sem saber quem ja foi avisado, melhor nao mexer com ninguem.
const loadState = (file) => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf-8')) : null);
const saveState = (file, state) => fs.writeFileSync(file, JSON.stringify(state, null, 1) + '\n');

// Se quase ninguem que falou ha pouco aparece na lista de participantes, os ids do historico e do grupo nao estao
// batendo (o WhatsApp ja trocou numero por LID uma vez) e todo mundo pareceria calado.
function assertIdsMatch(records, participants, today) {
  const since = addDays(today, -14);
  const recent = new Set(records.filter((r) => r.messageDate >= since).map((r) => digitsOf(r.senderJid)));
  const inGroup = new Set(participants.flatMap(idsOf));
  const matched = [...recent].filter((id) => inGroup.has(id)).length;
  if (recent.size === 0 || matched < recent.size / 2) {
    throw new Error(`so ${matched} de ${recent.size} pessoas que falaram nos ultimos 14 dias foram achadas no grupo; ninguem foi avisado nem removido`);
  }
}

async function send(sock, groupJid, content) {
  const sent = await sock.sendMessage(groupJid, content);
  if (sent?.key?.id) sentByBot.add(sent.key.id);
}

/** Conferencia do dia. Se algo falhar antes do fim, lanca erro e a proxima chamada tenta de novo. */
export async function checkInactivity(sock, { stateFile = STATE_FILE, today = getBrasiliaNow().date, groupJid = null, records = null } = {}) {
  const state = loadState(stateFile);
  if (state?.lastCheck === today) return;
  const group = groupJid || (await findMainGroupJid(sock));
  if (!group) return;
  if (state && state.groupJid !== group) {
    throw new Error(`o grupo principal mudou (${state.groupJid} -> ${group}); se for mesmo outro grupo, apague inactivity_state.json`);
  }
  recordCronRun('inatividade');

  const { participants } = await sock.groupMetadata(group);
  const history = records || getAllRecordsForGroup(group);
  assertIdsMatch(history, participants, today);

  const botIds = [sock.user?.id, sock.user?.lid].filter(Boolean);
  const { toWarn, toRemove, members } = planInactivity({ participants, last: lastMessages(history), state, today, botIds });

  if (toWarn.length || toRemove.length) {
    const me = participants.find((p) => idsOf(p).some((id) => botIds.map(digitsOf).includes(id)));
    if (!me?.admin) throw new Error('o bot nao e admin do grupo, entao nao consegue remover ninguem');
  }

  if (toWarn.length) {
    await send(sock, group, { text: buildWarningText(toWarn), mentions: toWarn.map((p) => p.jid) });
    for (const p of toWarn) {
      members[p.key].warnedAt = today;
      logBotAction({ tipo: 'grupo', jid: p.jid, nome: nameOf(p), resumo: `avisei ${nameOf(p)} que vai ser removido em ${p.removeOn} se nao mandar mensagem (regra dos ${INACTIVITY_DAYS} dias)` });
    }
  }
  // Salva antes de remover: se a remocao falhar, o aviso nao se repete e a remocao e tentada no dia seguinte.
  saveState(stateFile, { groupJid: group, lastCheck: today, members });
  if (!toRemove.length) return;

  const results = await sock.groupParticipantsUpdate(group, toRemove.map((p) => p.jid), 'remove');
  const removed = toRemove.filter((p) => results.some((r) => digitsOf(r.jid) === p.key && r.status === '200'));
  for (const p of toRemove) {
    const ok = removed.includes(p);
    if (ok) delete members[p.key]; // se voltar, a contagem recomeca
    const reason = `${INACTIVITY_DAYS} dias sem mandar mensagem no grupo${p.lastDate ? ` (ultima em ${p.lastDate})` : ''}`;
    logBotAction({ tipo: 'expulsao', jid: p.jid, nome: nameOf(p), resumo: ok ? `EU removi ${nameOf(p)} do grupo, de forma automatica: ${reason}` : `tentei remover ${nameOf(p)} do grupo por ${reason}, mas NAO consegui` });
    if (!ok) console.error(`[inatividade] O WhatsApp recusou a remocao de ${nameOf(p)}; tento de novo amanha.`);
  }
  saveState(stateFile, { groupJid: group, lastCheck: today, members });
  if (removed.length) await send(sock, group, { text: buildRemovalText(removed.map(nameOf)), mentions: removed.filter((p) => !p.name).map((p) => p.jid) });
}
