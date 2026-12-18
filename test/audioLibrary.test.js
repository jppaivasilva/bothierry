import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'bothierry-audios-'));
const DIR = path.join(base, 'audios');
process.env.AUDIOS_DIR = DIR;
process.env.SCHEDULED_FILE = path.join(base, 'scheduled.json');
process.env.AUDIO_USAGE_FILE = path.join(base, 'usage.json');
process.env.AGENT_TRACES_FILE = path.join(base, 'traces.jsonl');
process.env.AGENT_MEMORY_FILE = path.join(base, 'mem.json');
process.env.BOT_ACTIONS_FILE = path.join(base, 'botlog.jsonl');

const A = await import('../src/audioLibrary.js');
const { answerDataQuestion } = await import('../src/dataQuestions.js');

function reset(files = ['tapa.mp3', 'grito.ogg', 'repetido.mp3']) {
  fs.rmSync(DIR, { recursive: true, force: true });
  fs.mkdirSync(DIR, { recursive: true });
  for (const f of files) fs.writeFileSync(path.join(DIR, f), f);
  fs.rmSync(process.env.SCHEDULED_FILE, { force: true });
  fs.rmSync(process.env.AUDIO_USAGE_FILE, { force: true });
}

test('renameAudio: troca o nome, mantem a extensao e leva o historico de uso junto', () => {
  reset();
  fs.writeFileSync(process.env.AUDIO_USAGE_FILE, JSON.stringify({ tapa: [100, 200] }));
  const r = A.renameAudio('!Tápa', 'Tapão!');
  assert.deepEqual(r, { ok: true, de: 'tapa', para: 'tapao' });
  assert.ok(fs.existsSync(path.join(DIR, 'tapao.mp3')));
  assert.ok(!fs.existsSync(path.join(DIR, 'tapa.mp3')));
  assert.deepEqual(JSON.parse(fs.readFileSync(process.env.AUDIO_USAGE_FILE, 'utf-8')), { tapao: [100, 200] });
});

test('renameAudio: recusas (nao existe, nome invalido, repetido, comando, ja existe, agendado)', () => {
  reset();
  assert.match(A.renameAudio('sumiu', 'x').motivo, /nao existe/);
  assert.match(A.renameAudio('tapa', '!!!').motivo, /invalido/);
  assert.match(A.renameAudio('tapa', 'tapa').motivo, /ja se chama/);
  assert.match(A.renameAudio('repetido', 'outro').motivo, /link repetido/);
  assert.match(A.renameAudio('tapa', 'ranking', { reserved: new Set(['ranking']) }).motivo, /comando/);
  assert.match(A.renameAudio('tapa', 'grito').motivo, /ja existe/);
  fs.writeFileSync(process.env.SCHEDULED_FILE, JSON.stringify([{ id: 1, audio: 'tapa.mp3', sent: false }]));
  assert.match(A.renameAudio('tapa', 'novo').motivo, /agendada/);
  fs.writeFileSync(process.env.SCHEDULED_FILE, JSON.stringify([{ id: 1, audio: 'tapa.mp3', sent: true }]));
  assert.equal(A.renameAudio('tapa', 'novo').ok, true, 'agendada ja enviada nao trava');
});

test('funcoes do agente: listar, tocar e salvar usam as acoes do bot', async () => {
  reset();
  assert.deepEqual(A.AUDIO_IMPLS.listar_audios().audios, ['!grito', '!repetido', '!tapa']);
  const tocados = [];
  const audio = { reserved: new Set(['ranking']), send: async (n) => (tocados.push(n), true), saveQuoted: null };
  assert.equal((await A.AUDIO_IMPLS.tocar_audio({ nome: 'Grito' }, { audio })).ok, true);
  assert.deepEqual(tocados, ['grito']);
  assert.match((await A.AUDIO_IMPLS.tocar_audio({ nome: 'nada' }, { audio })).motivo, /nao existe/);
  assert.match((await A.AUDIO_IMPLS.salvar_audio({ nome: 'novo' }, { audio })).motivo, /RESPONDER/);
  assert.match((await A.AUDIO_IMPLS.salvar_audio({ nome: 'ranking' }, { audio })).motivo, /ja existe/);
  const logs = [];
  const r = await A.AUDIO_IMPLS.salvar_audio({ nome: 'Bom Dia' }, { askerName: 'Felipe', log: (s) => logs.push(s), audio: { ...audio, saveQuoted: async () => ({ ok: true }) } });
  assert.deepEqual(r, { ok: true, comando: '!bomdia' });
  assert.match(logs[0], /Felipe pediu e eu salvei um audio como !bomdia/);
});

test('agente: "muda o nome do audio tapa pra tapao" vira renomear_audio de verdade', async () => {
  reset();
  let step = 0;
  const client = {
    chat: {
      completions: {
        create: async (req) => {
          step++;
          if (step === 1) {
            assert.ok(req.tools.some((t) => t.function.name === 'renomear_audio'));
            return { choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'renomear_audio', arguments: JSON.stringify({ nome_atual: 'tapa', nome_novo: 'tapao' }) } }] } }] };
          }
          const result = JSON.parse(req.messages.at(-1).content);
          assert.equal(result.ok, true);
          return { choices: [{ message: { role: 'assistant', content: 'pronto, agora e !tapao' } }] };
        },
      },
    },
  };
  const answer = await answerDataQuestion(client, '1@g.us', 'muda o nome do audio tapa pra tapao', { asker: 'Felipe', askerJid: '55@s.whatsapp.net', audio: { reserved: new Set() } });
  assert.equal(answer, 'pronto, agora e !tapao');
  assert.ok(fs.existsSync(path.join(DIR, 'tapao.mp3')));
  fs.rmSync(base, { recursive: true, force: true });
});
