// Lembrete da conta de luz do Daniel Guimaraes: todo mes, do dia 27 ao ultimo
// dia, o bot manda no grupo um cartao (src/lightBillCard.js) marcando ele.
// Aqui ficam so as partes "puras" (sem WhatsApp), pra dar pra testar.

// Quem leva o lembrete, pelo nome que aparece no WhatsApp (sem acento/maiuscula
// tanto faz). O JID sai do historico de mensagens do grupo; LIGHT_BILL_JID no
// .env fixa o numero/JID se o nome nao bater.
export const LIGHT_BILL_NAME = 'Daniel Guimaraes';
export const LIGHT_BILL_FIRST_DAY = 27;
export const LIGHT_BILL_HOUR = 10;

/** Dias que faltam pro fim do mes (0 = hoje e o ultimo dia). date = "YYYY-MM-DD". */
export function daysLeftInMonth(date) {
  const [y, m, d] = date.split('-').map(Number);
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return lastDay - d;
}

/** "5511999999999" ou "5511999999999@s.whatsapp.net" (ou @lid) -> JID; vazio -> null. */
export function normalizeTargetJid(value) {
  const v = String(value ?? '').trim();
  if (!v) return null;
  if (v.includes('@')) return v;
  const digits = v.replace(/\D/g, '');
  return digits ? `${digits}@s.whatsapp.net` : null;
}

const LINES = [
  'O Bothierry já tá com a tesoura na mão ✂️ e o relógio de luz tá rodando.',
  'Não me obriga a cortar o fio. Eu corto. ✂️',
  'A lâmpada da sua casa tá piscando de nervoso. 💡',
  'Eu sei onde fica o relógio de luz, hein. ✂️',
];

/**
 * Legenda do cartao. mention = texto que marca a pessoa ("@5511...") ou, se nao
 * achou o JID, so o nome. daysLeft vem de daysLeftInMonth; day escolhe a frase.
 */
export function buildLightBillCaption(mention, daysLeft, day = 27) {
  const head =
    daysLeft <= 0
      ? `⚡ *ÚLTIMO DIA DO MÊS!* ${mention}, a conta de luz já tá paga?`
      : daysLeft === 1
        ? `⚡ ${mention}, falta *1 dia* pro mês acabar. Já pagou a conta de luz?`
        : `⚡ ${mention}, faltam *${daysLeft} dias* pro mês acabar. Não esquece da conta de luz!`;
  return `${head}\n\n${LINES[day % LINES.length]}`;
}

/** Mensagem do privado (cobranca direta, sem marcacao). */
export function buildLightBillPrivateText(daysLeft, day = 27) {
  const when = daysLeft <= 0 ? '*hoje* é o último dia do mês' : daysLeft === 1 ? 'falta *1 dia* pro mês acabar' : `faltam *${daysLeft} dias* pro mês acabar`;
  return (
    `Oi, Daniel! Aqui é o Bothierry 🤖⚡\n\n` +
    `Passando no privado pra cobrar: ${when} e a *conta de luz* precisa ser paga.\n\n` +
    `${LINES[(day + 1) % LINES.length]}\n\n` +
    (daysLeft > 0 ? 'Se já pagou, ignora (mas eu volto amanhã até o mês virar 😉).' : 'Se já pagou, ignora. Mês que vem tem mais 😉')
  );
}
