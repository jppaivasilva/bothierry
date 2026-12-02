// !topicos (lista os topicos sensiveis) e !add <palavra> (cadastra um novo).
import { loadTopics, addTopic, MAX_TOPIC_LENGTH } from '../sensitiveTopics.js';
import { formatDisplayName } from '../displayNames.js';

export async function commandTopicos({ sock, groupJid }) {
  const topics = loadTopics();
  if (!topics.length) return sock.sendMessage(groupJid, { text: '🤐 Nenhum tópico sensível cadastrado. Pra cadastrar: *!add palavra*' });
  const lines = topics.map((t, i) => `${i + 1}. ${t.topico}`);
  return sock.sendMessage(groupJid, { text: `🤐 *Tópicos sensíveis* (melhor não tocar no assunto)\n\n${lines.join('\n')}\n\nPra cadastrar outro: *!add palavra*` });
}

export async function commandAdd({ sock, groupJid, senderName, args }) {
  const by = formatDisplayName(senderName || '') || null;
  const result = addTopic(args, { by });
  if (result.ok) {
    const total = loadTopics().length;
    return sock.sendMessage(groupJid, { text: `🤐 Anotado: *${result.topic.topico}* agora é tópico sensível (${total} na lista). Manda *!topicos* pra ver todos.` });
  }
  const text = {
    vazio: 'Use: *!add palavra* — ex.: *!add Mouse Pad* 🤐',
    longo: `Tópico muito grande, máximo de ${MAX_TOPIC_LENGTH} letras 🤏`,
    repetido: `*${result.existing}* já está na lista de tópicos sensíveis 🤐`,
  }[result.error];
  return sock.sendMessage(groupJid, { text });
}
