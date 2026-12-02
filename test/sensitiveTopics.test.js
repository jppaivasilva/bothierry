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
