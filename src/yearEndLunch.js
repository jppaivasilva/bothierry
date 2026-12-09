// Almoco de fim de ano (Churrascaria Tertulia, 19/12/2026): convite no grupo
// com a arte (assets/almoco-fim-de-ano.jpg) e lembretes no privado de cada
// participante na vespera. Partes "puras" (sem WhatsApp), pra dar pra testar.
// Disparado pelo cron de 1 minuto (src/bot/yearEndLunchFlow.js); o que ja foi
// enviado fica em year_end_lunch_state.json (so na VM).

export const LUNCH = {
  place: 'Churrascaria Tertúlia',
  address: 'Av. Bartolomeu de Gusmão, 187 – Ponta da Praia, Santos/SP',
  dateLabel: 'sábado, 19/12',
  time: '12:00',
};

// Nomes como aparecem no WhatsApp (acento/maiuscula tanto faz). O JID de cada
// um sai do historico do grupo; YEAR_END_LUNCH_JIDS no .env fixa numeros
// ("Nome=5511999999999;Outro=5513..."), ja que o repo e publico.
export const PARTICIPANTS = [
  'João Paulo',
  'Daniel Guimaraes',
  'Gabriel Guerra',
  'Wesley',
  'Daniel Reinert',
  'Thierry Duarte',
  'Kaue',
  'Eduardo Henrique',
  'Paulo Vinicius',
  'Lucas Souza',
  'Nicholas Mariano',
  'Matheus Simoes',
  'Luiz Fernando',
];

// Envios (horario de Brasilia). until = ultimo horario aceito pra mandar
// atrasado (bot desligado/reiniciando na hora certa).
export const SENDS = [
  { id: 'convite', kind: 'group', date: '2026-12-09', time: '11:00', until: '23:59' },
  { id: 'lembrete-12h', kind: 'dm', date: '2026-12-18', time: '12:00', until: '15:00' },
  { id: 'lembrete-22h', kind: 'dm', date: '2026-12-18', time: '22:00', until: '23:59' },
];

/** Envios que ja podem sair agora (date/time de Brasilia) e ainda nao sairam. */
export function dueSends(date, time, doneIds = []) {
  return SENDS.filter((s) => !doneIds.includes(s.id) && s.date === date && s.time <= time && time <= s.until);
}

/** "Nome=5511...;Outro=..." -> { nomeNormalizado: "5511..." } */
export function parseJidOverrides(value, normalize = (s) => s) {
  const out = {};
  for (const part of String(value ?? '').split(/[;,\n]/)) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const name = part.slice(0, i).trim();
    const num = part.slice(i + 1).trim();
    if (name && num) out[normalize(name)] = num;
  }
  return out;
}

/** Legenda do convite. mentions[i] = "@123..." (marca) ou null (so o nome). */
export function buildInviteCaption(mentions = []) {
  const list = PARTICIPANTS.map((name, i) => `• ${mentions[i] ? `${name} (${mentions[i]})` : name}`).join('\n');
  return (
    `🥩🔥 *ALMOÇO DE FIM DE ANO* 🔥🥩\n\n` +
    `Fechando 2026 do jeito certo: churrasco com a rapaziada!\n\n` +
    `📍 *Local:* ${LUNCH.place}\n${LUNCH.address}\n` +
    `📅 *Data:* ${LUNCH.dateLabel}\n` +
    `🕛 *Horário:* ${LUNCH.time}\n\n` +
    `👥 *Participantes:*\n${list}\n\n` +
    `Na véspera eu passo no privado de cada um pra lembrar. Ninguém fura! 🤖`
  );
}

/** Lembrete no privado (sexta 18/12). which = 'lembrete-12h' | 'lembrete-22h'. */
export function buildReminderText(firstName, which) {
  const hello = firstName ? `Fala, ${firstName}!` : 'Fala!';
  const extra =
    which === 'lembrete-22h'
      ? 'Já é amanhã! Dorme cedo e chega com fome. 😄'
      : 'É *amanhã*! Já se programa aí. 😉';
  return (
    `${hello} Aqui é o Bothierry 🤖🥩\n\n` +
    `Lembrete do *Almoço de Fim de Ano*:\n` +
    `📍 ${LUNCH.place} – ${LUNCH.address}\n` +
    `📅 ${LUNCH.dateLabel} às ${LUNCH.time}\n\n` +
    extra
  );
}
