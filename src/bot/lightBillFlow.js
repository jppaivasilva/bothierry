// Lembrete mensal da conta de luz (cron dos dias 27 a 31, veja crons.js):
// cartao do Bothierry tentando cortar a luz do Daniel, marcando ele de verdade.
import { getBrasiliaNow, sentByBot, findMainGroupJid } from './shared.js';
import { findSenderJidByName } from '../db.js';
import { renderLightBillCard } from '../lightBillCard.js';
import { photoToDataUri } from '../birthdayCard.js';
import { getBirthdayPhotoBuffer } from './birthdayFlow.js';
import { LIGHT_BILL_NAME, daysLeftInMonth, normalizeTargetJid, buildLightBillCaption, buildLightBillPrivateText } from '../lightBill.js';

const digitsOf = (jid) => String(jid ?? '').split('@')[0].split(':')[0];

// JID do Daniel: LIGHT_BILL_JID no .env vence; senao, procura pelo nome entre
// quem ja mandou mensagem no grupo (so aceita se bater com uma pessoa so).
// Com numero de telefone, confere nos participantes do grupo: em grupo que usa
// LID o WhatsApp so marca de verdade pelo id do participante, nao pelo numero.
// Devolve { mentionJid, dmJid }: quem marcar no grupo e pra onde mandar o
// privado (prefere o JID de telefone, que sempre abre a conversa certa).
async function resolveTarget(sock, groupJid) {
  const configured = normalizeTargetJid(process.env.LIGHT_BILL_JID);
  if (configured) {
    try {
      const wanted = digitsOf(configured);
      const { participants = [] } = await sock.groupMetadata(groupJid);
      const match = participants.find((p) => [p.id, p.jid, p.phoneNumber, p.lid].some((j) => j && digitsOf(j) === wanted));
      if (match?.id) return { mentionJid: match.id, dmJid: [match.phoneNumber, match.jid, configured].find((j) => j && j.endsWith('@s.whatsapp.net')) || match.id };
    } catch (err) {
      console.error('[conta de luz] Erro ao conferir LIGHT_BILL_JID nos participantes do grupo:', err);
    }
    return { mentionJid: configured, dmJid: configured };
  }
  const found = findSenderJidByName(groupJid, LIGHT_BILL_NAME);
  return { mentionJid: found, dmJid: found };
}

async function renderCard(sock, jid, daysLeft) {
  let photoUri = null;
  if (jid) {
    const photo = await getBirthdayPhotoBuffer(sock, jid);
    if (photo) photoUri = await photoToDataUri(photo, 240).catch(() => null);
  }
  return renderLightBillCard({ name: LIGHT_BILL_NAME, daysLeft, photoUri });
}

// Manda o cartao com legenda; se o cartao falhar, vai so o texto.
async function sendCardOrText(sock, to, image, caption, extra = {}) {
  let sent;
  try {
    if (!image) throw new Error('cartao nao gerado');
    sent = await sock.sendMessage(to, { image, caption, ...extra });
  } catch (err) {
    console.error(`[conta de luz] Erro ao enviar o cartao pra ${to}, mandando so o texto:`, err);
    sent = await sock.sendMessage(to, { text: caption, ...extra });
  }
  if (sent?.key?.id) sentByBot.add(sent.key.id);
}

/**
 * Lembrete no grupo (marcando o Daniel) e, em seguida, a cobranca no privado
 * dele. dmJid: null = so o grupo; undefined = privado do proprio Daniel;
 * outro JID = manda o privado pra la (usado no teste, pra nao incomodar ele).
 */
export async function sendLightBillReminder(sock, { groupJid = null, dmJid } = {}) {
  const target = groupJid || (await findMainGroupJid(sock));
  if (!target) return;
  const { date } = getBrasiliaNow();
  const daysLeft = daysLeftInMonth(date);
  const day = Number(date.slice(8, 10));
  const { mentionJid, dmJid: danielDm } = await resolveTarget(sock, target);
  if (!mentionJid) console.error(`[conta de luz] Nao achei o JID de "${LIGHT_BILL_NAME}" no grupo; mandando sem marcar e sem privado (defina LIGHT_BILL_JID no .env).`);

  let image = null;
  try {
    image = await renderCard(sock, mentionJid, daysLeft);
  } catch (err) {
    console.error('[conta de luz] Erro ao montar o cartao:', err);
  }

  const mention = mentionJid ? `@${mentionJid.split('@')[0]}` : 'Daniel';
  await sendCardOrText(sock, target, image, buildLightBillCaption(mention, daysLeft, day), mentionJid ? { mentions: [mentionJid] } : {});

  const privateTo = dmJid === undefined ? danielDm : dmJid;
  if (!privateTo) return;
  try {
    await sendCardOrText(sock, privateTo, image, buildLightBillPrivateText(daysLeft, day));
  } catch (err) {
    console.error('[conta de luz] Erro ao mandar a cobranca no privado:', err);
  }
}

// !testarluz — manda o lembrete so no grupo onde foi digitado (sem incomodar o
// Daniel no privado). "!testarluz privado" manda tambem a mensagem do privado,
// mas pra quem digitou.
export async function commandTestarLuz({ sock, groupJid, senderJid, args = '' }) {
  const privado = /privado/i.test(args);
  await sendLightBillReminder(sock, { groupJid, dmJid: privado ? senderJid : null });
}
