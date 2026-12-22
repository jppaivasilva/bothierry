// Dispara os lembretes vencidos (chamado por um cron de 1 minuto) e os comandos !lembretes / !cancelar.
import { getDueReminders, markReminderSent, markTaskAttempt, listReminders, cancelReminder, formatWhen, REMINDER_LIMITS } from '../reminders.js';
import { sentByBot } from './shared.js';

let sending = false;
const runningTasks = new Set();

/**
 * Dispara lembretes vencidos (cron de 1 minuto). Lembrete simples = aviso de
 * texto. Tarefa (tipo 'tarefa') = o agente executa o pedido AGORA (`runTask`,
 * injetado pelo crons.js) e o resultado vai pro grupo; roda em paralelo pra nao
 * segurar os outros lembretes, e se falhar tenta de novo no minuto seguinte (ate
 * maxTaskAttempts; depois avisa quem pediu que nao deu).
 */
export async function sendDueReminders(sock, { runTask = null } = {}) {
  if (sending) return;
  sending = true;
  try {
    for (const r of getDueReminders()) {
      if (r.tipo === 'tarefa') {
        if (!runningTasks.has(r.id)) runDueTask(sock, r, runTask);
        continue;
      }
      try {
        const mention = r.para === 'eu';
        const text = mention ? `⏰ @${r.jid.split('@')[0]} lembrete: ${r.texto}` : `⏰ Lembrete: ${r.texto}`;
        const sent = await sock.sendMessage(r.groupJid, mention ? { text, mentions: [r.jid] } : { text });
        if (sent?.key?.id) sentByBot.add(sent.key.id);
        markReminderSent(r.id);
      } catch (err) {
        console.error('Erro ao enviar lembrete (tenta de novo no proximo minuto):', err);
      }
    }
  } finally {
    sending = false;
  }
}

async function send(sock, groupJid, text, jid) {
  const sent = await sock.sendMessage(groupJid, { text, mentions: [jid] });
  if (sent?.key?.id) sentByBot.add(sent.key.id);
}

export async function runDueTask(sock, r, runTask) {
  runningTasks.add(r.id);
  const tag = `@${r.jid.split('@')[0]}`;
  try {
    if (!runTask) throw new Error('executor de tarefas indisponivel');
    const answer = await runTask(r);
    if (!answer) throw new Error('a IA nao devolveu resultado');
    await send(sock, r.groupJid, `📌 Tarefa agendada por ${tag}: ${r.texto}\n\n${answer}`, r.jid);
    markReminderSent(r.id);
  } catch (err) {
    const n = markTaskAttempt(r.id);
    console.error(`Erro na tarefa agendada #${r.id} (tentativa ${n}):`, err?.message || err);
    if (n >= REMINDER_LIMITS.maxTaskAttempts || err?.code === 'AI_BUDGET_EXCEEDED') {
      try {
        await send(sock, r.groupJid, `😵 ${tag}, não consegui executar a tarefa agendada "${r.texto}" (${err?.code === 'AI_BUDGET_EXCEEDED' ? 'acabou o limite de gasto com IA do mês' : 'deu erro nas tentativas'}). Me pede de novo que eu faço na hora.`, r.jid);
      } catch (e) {
        console.error('Erro ao avisar falha da tarefa:', e);
      }
      markReminderSent(r.id);
    }
  } finally {
    runningTasks.delete(r.id);
  }
}

export async function commandLembretes({ sock, groupJid, senderJid }) {
  const items = listReminders(senderJid);
  if (!items.length) return sock.sendMessage(groupJid, { text: '⏰ Você não tem lembretes pendentes. É só pedir: "@Bothierry me lembra sexta às 20h de comprar o ingresso".' });
  return sock.sendMessage(groupJid, { text: `⏰ *Seus lembretes:*\n${items.map((r) => `#${r.id} — ${formatWhen(r.dueTs)} — ${r.tipo === 'tarefa' ? '📌 tarefa: ' : ''}${r.texto}`).join('\n')}\n\nPra cancelar: *!cancelar 12*` });
}

export async function commandCancelarLembrete({ sock, groupJid, senderJid, args }) {
  const id = Number(args.trim().replace('#', ''));
  if (!Number.isInteger(id)) return sock.sendMessage(groupJid, { text: 'Use: *!cancelar 12* (número que aparece no !lembretes)' });
  const removed = cancelReminder(id, senderJid);
  return sock.sendMessage(groupJid, { text: removed ? `🗑️ Cancelei o lembrete: "${removed.texto}"` : 'Não achei esse número entre os seus lembretes — manda *!lembretes* pra ver a lista 🤔' });
}
