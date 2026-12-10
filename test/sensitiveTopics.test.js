import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { loadTopics, addTopic, topicKey, INITIAL_TOPICS } from '../src/sensitiveTopics.js';

const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'topicos-')), 'topicos_sensiveis.json');

test('sem arquivo: comeca com os topicos iniciais e grava o arquivo', () => {
  const file = tmpFile();
  assert.deepEqual(loadTopics(file).map((t) => t.topico), INITIAL_TOPICS);
  assert.ok(fs.existsSync(file));
  assert.deepEqual(INITIAL_TOPICS, ['Memória', 'Ar-condicionado', 'Mouse Pad', 'Garrafa Pet']);
});

test('!add cadastra, guarda quem cadastrou e persiste', () => {
  const file = tmpFile();
  const r = addTopic('  Cadeira   gamer ', { by: 'João', now: new Date('2026-12-02T12:00:00Z'), file });
  assert.equal(r.ok, true);
  assert.deepEqual(r.topic, { topico: 'Cadeira gamer', por: 'João', em: '2026-12-02T12:00:00.000Z' });
  const list = loadTopics(file);
  assert.equal(list.length, INITIAL_TOPICS.length + 1);
  assert.equal(list.at(-1).topico, 'Cadeira gamer');
});

test('!add recusa repetido (acento, maiuscula, hifen), vazio e longo', () => {
  const file = tmpFile();
  assert.deepEqual(addTopic('memoria', { file }), { ok: false, error: 'repetido', existing: 'Memória' });
  assert.equal(addTopic('AR CONDICIONADO', { file }).error, 'repetido');
  assert.equal(addTopic('mouse-pad', { file }).error, 'repetido');
  assert.equal(addTopic('   ', { file }).error, 'vazio');
  assert.equal(addTopic('x'.repeat(61), { file }).error, 'longo');
  assert.equal(loadTopics(file).length, INITIAL_TOPICS.length);
});

test('topicKey normaliza acento, caixa e separadores', () => {
  assert.equal(topicKey('Ar-Condicionado'), topicKey('ar condicionado'));
  assert.equal(topicKey('Memória'), 'memoria');
});

test('aviso: acha o topico na mensagem (acento, caixa, plural, junto/separado)', async () => {
  const { findSensitiveTopic } = await import('../src/sensitiveTopics.js');
  const topics = INITIAL_TOPICS.map((topico) => ({ topico }));
  assert.equal(findSensitiveTopic('minha memoria ta pessima', topics), 'Memória');
  assert.equal(findSensitiveTopic('MEMÓRIAS boas', topics), 'Memória');
  assert.equal(findSensitiveTopic('liga o ar condicionado ai', topics), 'Ar-condicionado');
  assert.equal(findSensitiveTopic('comprei um mousepad novo', topics), 'Mouse Pad');
  assert.equal(findSensitiveTopic('cade a garrafa-pet?', topics), 'Garrafa Pet');
  assert.equal(findSensitiveTopic('Garrafas pets', topics), 'Garrafa Pet');
});

test('aviso: ignora palavra dentro de outra, comandos e texto vazio', async () => {
  const { findSensitiveTopic } = await import('../src/sensitiveTopics.js');
  const topics = INITIAL_TOPICS.map((topico) => ({ topico }));
  assert.equal(findSensitiveTopic('memorial do convento', topics), null);
  assert.equal(findSensitiveTopic('mouse quebrou', topics), null);
  assert.equal(findSensitiveTopic('!add Memória', topics), null);
  assert.equal(findSensitiveTopic('!memoria', topics), null);
  assert.equal(findSensitiveTopic('', topics), null);
});

test('!editartopico troca pelo numero; !removertopico tira', async () => {
  const { editTopic, removeTopic } = await import('../src/sensitiveTopics.js');
  const file = tmpFile();
  addTopic('Teclado', { file });
  addTopic('Cadeira', { file });
  const r = editTopic(5, 'conta de luz', { by: 'JP', file });
  assert.equal(r.ok, true);
  assert.equal(r.before, 'Teclado');
  assert.equal(editTopic(6, 'pc com problema', { file }).ok, true);
  assert.deepEqual(loadTopics(file).map((t) => t.topico), [...INITIAL_TOPICS, 'conta de luz', 'pc com problema']);
  assert.equal(editTopic(9, 'x', { file }).error, 'numero');
  assert.equal(editTopic(5, 'memoria', { file }).error, 'repetido');
  assert.equal(editTopic(5, 'Conta de Luz', { file }).ok, true, 'pode trocar so a caixa do proprio topico');
  assert.equal(removeTopic(0, { file }).error, 'numero');
  assert.equal(removeTopic(6, { file }).removed.topico, 'pc com problema');
  assert.equal(loadTopics(file).length, 5);
});

test('aviso: conta de luz e pc com problema', async () => {
  const { findSensitiveTopic } = await import('../src/sensitiveTopics.js');
  const topics = [{ topico: 'conta de luz' }, { topico: 'pc com problema' }];
  assert.equal(findSensitiveTopic('Daniel pagou a conta de luz?', topics), 'conta de luz');
  assert.equal(findSensitiveTopic('meu PC com problema de novo', topics), 'pc com problema');
  assert.equal(findSensitiveTopic('a conta do bar', topics), null);
});

test('aviso cita o topico que disparou o bloqueio', async () => {
  const { sensitiveWarning } = await import('../src/sensitiveTopics.js');
  assert.equal(sensitiveWarning('gravata'), '⚠️ Tópico sensível: *gravata*. Melhor parar, amigo.');
});
