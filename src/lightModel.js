// Chamadas simples de IA (classificar insulto, !resumo, escolher noticia): um
// modelo barato, sem funcoes. Troca pelo .env (LIGHT_MODEL). Se a OpenAI
// recusar o modelo (400/404: desligado, sem acesso, parametro novo), a chamada
// e refeita no modelo do agente, pra uma aposentadoria de modelo nao derrubar
// essas funcoes em silencio.
import { AGENT_MODEL } from './agent.js';

export const LIGHT_MODEL = process.env.LIGHT_MODEL || 'gpt-6-luna';
const REASONING_ROOM = 1500; // o raciocinio conta no limite de saida: folga pra resposta nao sair cortada

/** `maxTokens` e o tamanho da resposta. Sem temperature: modelos que raciocinam nao aceitam. */
export async function lightCompletion(client, { messages, maxTokens, ...extra }) {
  const call = (model) => client.chat.completions.create({ model, messages, reasoning_effort: 'low', max_completion_tokens: maxTokens + REASONING_ROOM, ...extra });
  try {
    return await call(LIGHT_MODEL);
  } catch (err) {
    if (![400, 404].includes(err?.status) || LIGHT_MODEL === AGENT_MODEL) throw err;
    console.error(`[IA] ${LIGHT_MODEL} recusou a chamada (${err.status}: ${String(err.message).slice(0, 160)}); usando ${AGENT_MODEL}`);
    return call(AGENT_MODEL);
  }
}
