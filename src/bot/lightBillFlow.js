// Lembrete mensal da conta de luz (cron dos dias 27 a 31, veja crons.js):
// cartao do Bothierry tentando cortar a luz do Daniel, marcando ele de verdade.
import { getBrasiliaNow, sentByBot, findMainGroupJid } from './shared.js';
import { findSenderJidByName } from '../db.js';
import { renderLightBillCard } from '../lightBillCard.js';
import { photoToDataUri } from '../birthdayCard.js';
import { getBirthdayPhotoBuffer } from './birthdayFlow.js';
import { LIGHT_BILL_NAME, daysLeftInMonth, normalizeTargetJid, buildLightBillCaption } from '../lightBill.js';

const digitsOf = (jid) => String(jid ?? '').split('@')[0].split(':')[0];

// JID do Daniel: LIGHT_BILL_JID no .env vence; senao, procura pelo nome entre
// quem ja mandou mensagem no grupo (so aceita se bater com uma pessoa so).
// Com numero de telefone, confere nos participantes do grupo: em grupo que usa
// LID o WhatsApp so marca de verdade pelo id do participante, nao pelo numero.
async function resolveTargetJid(sock, groupJid) {
  const configured = normalizeTargetJid(process.env.LIGHT_BILL_JID);
  if (configured) {
    try {
      const wanted = digitsOf(configured);
      const { participants = [] } = await sock.groupMetadata(groupJid);
      const match = participants.find((p) => [p.id, p.jid, p.phoneNumber, p.lid].some((j) => j && digitsOf(j) === wanted));
      if (match?.id) return match.id;
    } catch (err) {
      console.error('[conta de luz] Erro ao conferir LIGHT_BILL_JID nos participantes do grupo:', err);
    }
    return configured;
  }
  return findSenderJidByName(groupJid, LIGHT_BILL_NAME);
}

export async function sendLightBillReminder(sock, { groupJid = null } = {}) {
  const target = groupJid || (await findMainGroupJid(sock));
  if (!target) return;
  const { date } = getBrasiliaNow();
  const daysLeft = daysLeftInMonth(date);
  const jid = await resolveTargetJid(sock, target);
  if (!jid) console.error(`[conta de luz] Nao achei o JID de "${LIGHT_BILL_NAME}" no grupo; mandando sem marcar (defina LIGHT_BILL_JID no .env).`);
  const mention = jid ? `@${jid.split('@')[0]}` : 'Daniel';
  const caption = buildLightBillCaption(mention, daysLeft, Number(date.slice(8, 10)));
  const mentions = jid ? { mentions: [jid] } : {};

  let sent;
  try {
    let photoUri = null;
    if (jid) {
      const photo = await getBirthdayPhotoBuffer(sock, jid);
      if (photo) photoUri = await photoToDataUri(photo, 240).catch(() => null);
    }
    const image = await renderLightBillCard({ name: LIGHT_BILL_NAME, daysLeft, photoUri });
    sent = await sock.sendMessage(target, { image, caption, ...mentions });
  } catch (err) {
    // Sem cartao, o lembrete vai em texto mesmo — o importante e o Daniel ser marcado.
    console.error('[conta de luz] Erro ao montar/enviar o cartao, mandando so o texto:', err);
    sent = await sock.sendMessage(target, { text: caption, ...mentions });
  }
  if (sent?.key?.id) sentByBot.add(sent.key.id);
}

// !testarluz — manda o lembrete so no grupo onde foi digitado.
export async function commandTestarLuz({ sock, groupJid }) {
  await sendLightBillReminder(sock, { groupJid });
}
