// Diario das ACOES de uma pergunta (criar lembrete, agendar tarefa, tocar
// audio...). A mesma pergunta pode rodar mais de uma vez: a fila tenta de novo
// quando a IA demora (aiQueue.js) e o agente recomeca no modelo reserva quando
// o principal recusa a chamada (agent.js). Consultar de novo nao faz mal, mas
// repetir uma acao gravaria o mesmo lembrete duas vezes. Este diario vale pra
// todas as tentativas da pergunta: acao igual devolve o resultado da primeira,
// e a IA recebe a lista do que ja foi feito.
export const ACTION_TOOLS = new Set(['criar_lembrete', 'agendar_tarefa', 'cancelar_lembrete', 'salvar_memoria', 'esquecer_memoria', 'renomear_audio', 'tocar_audio', 'salvar_audio']);

const keyOf = (name, args) => `${name}:${JSON.stringify(Object.entries(args || {}).sort(([a], [b]) => (a < b ? -1 : 1)))}`;

// Recusas (horario passado, nome repetido...) nao mudaram nada: podem ser tentadas de novo.
const refused = (r) => !r || Boolean(r.erro) || [r.ok, r.criado, r.agendada, r.cancelado, r.salvo].includes(false);

export function createActionJournal() {
  const actions = new Map(); // chave -> { name, args, promise, result }
  let attempt = 0;
  return {
    /** Comeca uma tentativa; a anterior, se ainda estiver rodando, fica cancelada. Devolve quem diz se ESTA foi cancelada. */
    begin() {
      const mine = ++attempt;
      return () => mine !== attempt;
    },
    /** Desiste da tentativa atual (estourou o tempo). */
    cancel() {
      attempt++;
    },
    /** Executa a acao, ou devolve o resultado se ela ja foi feita (ou esta em andamento) nesta pergunta. */
    run(name, args, fn) {
      const key = keyOf(name, args);
      if (actions.has(key)) return actions.get(key).promise;
      const entry = { name, args, result: null };
      entry.promise = (async () => {
        await null; // so comeca depois de a acao estar no mapa (uma falha imediata precisa conseguir tira-la)
        try {
          const result = await fn();
          if (refused(result)) actions.delete(key);
          else entry.result = result;
          return result;
        } catch (err) {
          actions.delete(key);
          throw err;
        }
      })();
      actions.set(key, entry);
      return entry.promise;
    },
    /** Mensagem pra IA com o que ja foi feito nas tentativas anteriores (vazio se nada). */
    notes() {
      if (!actions.size) return [];
      const list = [...actions.values()].map((a) => `${a.name}(${JSON.stringify(a.args)}) => ${a.result ? JSON.stringify(a.result) : 'em andamento'}`).join('\n');
      return [{ role: 'system', content: `Esta pergunta ja tinha comecado a ser atendida e estas acoes JA FORAM FEITAS. NAO repita nenhuma (nem com outras palavras); faca so o que faltar e responda contando o que foi feito:\n${list}` }];
    },
  };
}
