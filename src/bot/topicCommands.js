// !topicos (lista os topicos sensiveis), !addtopico, !editartopico e !removertopico.
import { loadTopics, addTopic, editTopic, removeTopic, MAX_TOPIC_LENGTH } from '../sensitiveTopics.js';
import { formatDisplayName } from '../displayNames.js';

export const TOPIC_COMMANDS_HELP =
  '*!addtopico palavra* — cadastra um tópico\n' +
  '*!editartopico 5 texto* — troca o tópico 5\n' +
  '*!removertopico 5* — tira o tópico 5';

export async function commandTopicos({ sock, groupJid }) {
  const topics = loadTopics();
  if (!topics.length) return sock.sendMessage(groupJid, { text: `🤐 Nenhum tópico sensível cadastrado.\n\n${TOPIC_COMMANDS_HELP}` });
  const lines = topics.map((t, i) => `${i + 1}. ${t.topico}`);
  return sock.sendMessage(groupJid, { text: `🤐 *Tópicos sensíveis* (melhor não tocar no assunto)\n\n${lines.join('\n')}\n\n${TOPIC_COMMANDS_HELP}` });
}

export async function commandAddTopico({ sock, groupJid, senderName, args }) {
  const by = formatDisplayName(senderName || '') || null;
  const result = addTopic(args, { by });
  if (result.ok) {
    const total = loadTopics().length;
    return sock.sendMessage(groupJid, { text: `🤐 Anotado: *${result.topic.topico}* agora é tópico sensível (${total} na lista). Manda *!topicos* pra ver todos.` });
  }
  const text = {
    vazio: 'Use: *!addtopico palavra* — ex.: *!addtopico Mouse Pad* 🤐',
    longo: `Tópico muito grande, máximo de ${MAX_TOPIC_LENGTH} letras 🤏`,
    repetido: `*${result.existing}* já está na lista de tópicos sensíveis 🤐`,
  }[result.error];
  return sock.sendMessage(groupJid, { text });
}

export async function commandEditarTopico({ sock, groupJid, senderName, args }) {
  const m = args.trim().match(/^#?(\d+)\s+([\s\S]+)$/);
  if (!m) return sock.sendMessage(groupJid, { text: 'Use: *!editartopico 5 conta de luz* (o número que aparece no !topicos) 🤐' });
  const by = formatDisplayName(senderName || '') || null;
  const result = editTopic(Number(m[1]), m[2], { by });
  if (result.ok) return sock.sendMessage(groupJid, { text: `🤐 Tópico ${m[1]} trocado: ~${result.before}~ → *${result.topic.topico}*` });
  const text = {
    numero: `Não tem tópico número ${m[1]} — manda *!topicos* pra ver a lista 🤔`,
    vazio: 'Use: *!editartopico 5 conta de luz* 🤐',
    longo: `Tópico muito grande, máximo de ${MAX_TOPIC_LENGTH} letras 🤏`,
    repetido: `*${result.existing}* já está na lista de tópicos sensíveis 🤐`,
  }[result.error];
  return sock.sendMessage(groupJid, { text });
}

export async function commandRemoverTopico({ sock, groupJid, args }) {
  const n = Number(args.trim().replace('#', ''));
  if (!args.trim() || !Number.isInteger(n)) return sock.sendMessage(groupJid, { text: 'Use: *!removertopico 5* (o número que aparece no !topicos) 🤐' });
  const result = removeTopic(n);
  if (!result.ok) return sock.sendMessage(groupJid, { text: `Não tem tópico número ${n} — manda *!topicos* pra ver a lista 🤔` });
  return sock.sendMessage(groupJid, { text: `🗑️ *${result.removed.topico}* saiu da lista de tópicos sensíveis.` });
}
