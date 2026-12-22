// Biblioteca de audios salvos (pasta audios/) sem depender do WhatsApp: listar,
// normalizar nome e renomear. Usada pelos comandos (!audios, !salvaraudio) e
// pelo agente de IA, que agora mexe nos audios conversando ("@Bothierry muda o
// nome do audio tapa pra tapao", "toca o audio do grito", "salva esse audio
// como bomdia").
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { renameAudioUsage } from './audioUsage.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const AUDIOS_DIR = process.env.AUDIOS_DIR || path.join(__dirname, '..', 'audios');
export const AUDIO_EXTENSIONS = ['.mp3', '.m4a', '.wav', '.ogg'];
const SCHEDULED_FILE = process.env.SCHEDULED_FILE || path.join(__dirname, '..', 'scheduled_messages.json');

// Audios que o proprio bot usa por nome de arquivo: nao podem ser renomeados.
const PROTECTED = new Set(['repetido']);

// Lista os audios ordenados por nome. "name" (sem extensao, minusculo) e o que
// vira comando: !<name>. "filename" e o nome real do arquivo em disco.
export function listAudioFiles(dir = AUDIOS_DIR) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((filename) => AUDIO_EXTENSIONS.includes(path.extname(filename).toLowerCase()))
    .sort((a, b) => a.localeCompare(b))
    .map((filename) => ({ name: path.basename(filename, path.extname(filename)).toLowerCase(), filename }));
}

// Nome de audio: minusculo, sem acento, so letras/numeros/_/-, ate 30
// caracteres. Retorna '' se sobrar nada.
export function sanitizeAudioName(raw) {
  return String(raw ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/^[!/]+/, '')
    .replace(/[^a-z0-9_-]/g, '')
    .slice(0, 30);
}

/** Acha um audio pelo nome que a pessoa falou ("!Tapa", "tapa", "tápa"). */
export function findAudio(raw, dir = AUDIOS_DIR) {
  const name = sanitizeAudioName(raw);
  return name ? listAudioFiles(dir).find((a) => a.name === name) || null : null;
}

// Audios citados por mensagens agendadas ainda nao enviadas (scheduled_messages.json
// guarda o nome do arquivo): renomear quebraria o envio.
function scheduledAudioNames() {
  try {
    const list = JSON.parse(fs.readFileSync(SCHEDULED_FILE, 'utf-8'));
    return new Set(list.filter((m) => !m.sent && m.audio).map((m) => path.basename(m.audio, path.extname(m.audio)).toLowerCase()));
  } catch {
    return new Set();
  }
}

/**
 * Renomeia um audio salvo. `reserved` = nomes de comandos fixos (!ranking etc.),
 * que um audio nao pode usar. Devolve { ok, de, para } ou { ok:false, motivo }.
 */
export function renameAudio(oldRaw, newRaw, { reserved = new Set(), dir = AUDIOS_DIR } = {}) {
  const audio = findAudio(oldRaw, dir);
  if (!audio) return { ok: false, motivo: `nao existe audio chamado !${sanitizeAudioName(oldRaw) || oldRaw}` };
  const novo = sanitizeAudioName(newRaw);
  if (!novo) return { ok: false, motivo: 'nome novo invalido (use so letras, numeros, _ e -)' };
  if (novo === audio.name) return { ok: false, motivo: `o audio ja se chama !${novo}` };
  if (PROTECTED.has(audio.name)) return { ok: false, motivo: `o !${audio.name} e usado no aviso de link repetido e nao pode mudar de nome` };
  if (scheduledAudioNames().has(audio.name)) return { ok: false, motivo: `o !${audio.name} esta numa mensagem agendada e nao pode mudar de nome agora` };
  if (reserved.has(novo)) return { ok: false, motivo: `!${novo} ja e um comando do bot, escolhe outro nome` };
  if (listAudioFiles(dir).some((a) => a.name === novo)) return { ok: false, motivo: `ja existe um audio chamado !${novo}` };

  const ext = path.extname(audio.filename).toLowerCase();
  try {
    fs.renameSync(path.join(dir, audio.filename), path.join(dir, `${novo}${ext}`));
  } catch (err) {
    console.error(`Erro ao renomear audio ${audio.name} -> ${novo}:`, err);
    return { ok: false, motivo: 'nao consegui renomear o arquivo' };
  }
  renameAudioUsage(audio.name, novo);
  return { ok: true, de: audio.name, para: novo };
}

// ---- Funcoes pro agente de IA ----

export const AUDIO_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'listar_audios',
      description: 'Lista os audios salvos do grupo (cada um vira o comando !nome). Use antes de renomear/tocar se nao tiver certeza do nome exato.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'renomear_audio',
      description: 'Muda o nome de um audio salvo (o comando !antigo passa a ser !novo). Use quando pedirem pra renomear/trocar o nome de um audio.',
      parameters: {
        type: 'object',
        properties: {
          nome_atual: { type: 'string', description: 'Nome atual do audio (com ou sem !).' },
          nome_novo: { type: 'string', description: 'Nome novo que a pessoa escolheu (com ou sem !).' },
        },
        required: ['nome_atual', 'nome_novo'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'tocar_audio',
      description: 'Manda um audio salvo no grupo agora (o mesmo que digitar !nome). Use quando pedirem pra tocar/mandar um audio.',
      parameters: {
        type: 'object',
        properties: { nome: { type: 'string', description: 'Nome do audio (com ou sem !).' } },
        required: ['nome'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'salvar_audio',
      description:
        'Salva o audio que a pessoa RESPONDEU (mensagem citada) com o nome escolhido, virando o comando !nome. So funciona se a ' +
        'mensagem de agora for uma resposta a um audio; se nao for, a funcao avisa. Se a pessoa nao disse o nome, pergunte antes.',
      parameters: {
        type: 'object',
        properties: { nome: { type: 'string', description: 'Nome escolhido pro audio.' } },
        required: ['nome'],
      },
    },
  },
];

/**
 * Implementacoes. `ctx.audio` vem do bot (aiJobs.js): { reserved, send(name), saveQuoted(name) }
 * — sem ele (ex: testes sem WhatsApp) tocar/salvar avisam que nao da agora.
 * `ctx.log` registra a acao no diario do bot.
 */
export const AUDIO_IMPLS = {
  listar_audios: () => {
    const audios = listAudioFiles().map((a) => `!${a.name}`);
    return { total: audios.length, audios };
  },
  renomear_audio: ({ nome_atual, nome_novo }, ctx = {}) => {
    const r = renameAudio(nome_atual, nome_novo, { reserved: ctx.audio?.reserved || new Set() });
    if (r.ok) ctx.log?.(`${ctx.askerName || 'alguem'} pediu e eu renomeei o audio !${r.de} pra !${r.para}`);
    return r;
  },
  tocar_audio: async ({ nome }, ctx = {}) => {
    const audio = findAudio(nome);
    if (!audio) return { ok: false, motivo: `nao existe audio chamado !${sanitizeAudioName(nome) || nome}` };
    if (!ctx.audio?.send) return { ok: false, motivo: 'nao consigo mandar audio agora' };
    const sent = await ctx.audio.send(audio.name);
    return sent ? { ok: true, tocado: `!${audio.name}`, obs: 'o audio ja foi enviado no grupo; responda so uma frase curta' } : { ok: false, motivo: 'nao consegui mandar o audio' };
  },
  salvar_audio: async ({ nome }, ctx = {}) => {
    const name = sanitizeAudioName(nome);
    if (!name) return { ok: false, motivo: 'nome invalido (use so letras, numeros, _ e -)' };
    if (ctx.audio?.reserved?.has(name) || listAudioFiles().some((a) => a.name === name)) return { ok: false, motivo: `ja existe um comando ou audio chamado !${name}` };
    if (!ctx.audio?.saveQuoted) return { ok: false, motivo: 'pra salvar, a pessoa precisa RESPONDER o audio marcando voce' };
    const r = await ctx.audio.saveQuoted(name);
    if (r.ok) ctx.log?.(`${ctx.askerName || 'alguem'} pediu e eu salvei um audio como !${name}`);
    return r.ok ? { ok: true, comando: `!${name}` } : r;
  },
};
