// Almoco de fim de ano: convite no grupo e lembretes no privado (veja
// src/yearEndLunch.js). Chamado pelo cron de 1 minuto e ao conectar.
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { getBrasiliaNow, sentByBot, findMainGroupJid } from './shared.js';
import { findSenderJidByName } from '../db.js';
import { normalizeTargetJid } from '../lightBill.js';
import { PARTICIPANTS, dueSends, parseJidOverrides, buildInviteCaption, buildReminderText } from '../yearEndLunch.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..', '..');
const STATE_FILE = path.join(ROOT, 'year_end_lunch_state.json');
const IMAGE_FILE = path.join(ROOT, 'assets', 'almoco-fim-de-ano.jpg');

const norm = (s) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
const digitsOf = (jid) => String(jid ?? '').split('@')[0].split(':')[0];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function loadDone() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf-8')).done || [];
  } catch {
    return [];
  }
}
function markDone(id) {
  const done = loadDone();
  if (!done.includes(id)) done.push(id);
  fs.writeFileSync(STATE_FILE, JSON.stringify({ done }, null, 1) + '\n');
}

// Pra cada participante: { name, mentionJid, dmJid } (null se nao achou).
async function resolveParticipants(sock, groupJid) {
  const overrides = parseJidOverrides(process.env.YEAR_END_LUNCH_JIDS, norm);
  let participants = [];
  try {
    ({ participants = [] } = await sock.groupMetadata(groupJid));
  } catch (err) {
    console.error('[almoco] Erro ao ler participantes do grupo:', err);
  }
  return PARTICIPANTS.map((name) => {
    const configured = normalizeTargetJid(overrides[norm(name)]);
    if (configured) {
      const wanted = digitsOf(configured);
      const match = participants.find((p) => [p.id, p.jid, p.phoneNumber, p.lid].some((j) => j && digitsOf(j) === wanted));
      if (match?.id) return { name, mentionJid: match.id, dmJid: [match.phoneNumber, match.jid, configured].find((j) => j && j.endsWith('@s.whatsapp.net')) || match.id };
      return { name, mentionJid: configured, dmJid: configured };
    }
    const found = findSenderJidByName(groupJid, name);
    if (!found) return { name, mentionJid: null, dmJid: null };
    const match = participants.find((p) => [p.id, p.jid, p.lid].some((j) => j && digitsOf(j) === digitsOf(found)));
    const dm = [match?.phoneNumber, match?.jid].find((j) => j && j.endsWith('@s.whatsapp.net')) || found;
    return { name, mentionJid: found, dmJid: dm };
  });
}

let running = false;

export async function checkYearEndLunch(sock) {
  if (running) return;
  running = true;
  try {
    const { date, time } = getBrasiliaNow();
    const due = dueSends(date, time, loadDone());
    if (due.length === 0) return;
    const groupJid = await findMainGroupJid(sock);
    if (!groupJid) {
      console.error('[almoco] Nao achei o grupo principal; tento de novo no proximo minuto.');
      return;
    }
    const people = await resolveParticipants(sock, groupJid);
    const missing = people.filter((p) => !p.dmJid).map((p) => p.name);
    if (missing.length) console.error(`[almoco] Sem JID para: ${missing.join(', ')} (defina YEAR_END_LUNCH_JIDS no .env).`);

    for (const send of due) {
      markDone(send.id); // marca antes: nunca manda duplicado, mesmo se cair no meio
      if (send.kind === 'group') {
        const mentions = people.map((p) => (p.mentionJid ? `@${digitsOf(p.mentionJid)}` : null));
        const caption = buildInviteCaption(mentions);
        const extra = { mentions: people.map((p) => p.mentionJid).filter(Boolean) };
        let sent;
        try {
          sent = await sock.sendMessage(groupJid, { image: fs.readFileSync(IMAGE_FILE), caption, ...extra });
        } catch (err) {
          console.error('[almoco] Erro ao mandar a imagem, mandando so o texto:', err);
          sent = await sock.sendMessage(groupJid, { text: caption, ...extra });
        }
        if (sent?.key?.id) sentByBot.add(sent.key.id);
        console.log('[almoco] Convite enviado no grupo.');
      } else {
        for (const p of people) {
          if (!p.dmJid) continue;
          try {
            const sent = await sock.sendMessage(p.dmJid, { text: buildReminderText(p.name.split(' ')[0], send.id) });
            if (sent?.key?.id) sentByBot.add(sent.key.id);
          } catch (err) {
            console.error(`[almoco] Erro ao mandar lembrete pra ${p.name}:`, err);
          }
          await sleep(2500);
        }
        console.log(`[almoco] ${send.id} enviado no privado.`);
      }
    }
  } finally {
    running = false;
  }
}
