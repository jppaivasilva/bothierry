import test from 'node:test';
import assert from 'node:assert/strict';
import { parseVersionOverride, resolveWaVersion, closeReason, _resetWaVersionCache } from '../src/bot/waVersion.js';

test('override: versao com pontos ou virgulas, "embutida" e lixo', () => {
  assert.deepEqual(parseVersionOverride('2.3000.1056616254'), [2, 3000, 1056616254]);
  assert.deepEqual(parseVersionOverride(' 2,3000,1056616254 '), [2, 3000, 1056616254]);
  assert.equal(parseVersionOverride('embutida'), 'embutida');
  assert.equal(parseVersionOverride('DEFAULT'), 'embutida');
  for (const bad of ['', undefined, 'abc', '2.3000', '2.3000.x']) assert.equal(parseVersionOverride(bad), null, String(bad));
});

test('busca a versao atual do WhatsApp Web e a passa pro socket', async () => {
  _resetWaVersionCache();
  let calls = 0;
  const fetcher = async (opts) => (calls++, assert.ok(opts.signal, 'com timeout'), { version: [2, 3000, 1056616254], isLatest: true });
  const r = await resolveWaVersion({ fetcher, env: '' });
  assert.deepEqual(r.version, [2, 3000, 1056616254]);
  assert.match(r.source, /atualizada/);
  await resolveWaVersion({ fetcher, env: '' });
  assert.equal(calls, 1, 'cache de 30 min: reconexoes seguidas nao buscam de novo');
});

test('se a busca falhar (rede, resposta estranha), cai na versao embutida sem lancar erro', async () => {
  for (const fetcher of [async () => { throw new Error('rede fora'); }, async () => ({ version: [2, 3000, 1], isLatest: false }), async () => ({ version: [2, 3000, 5], isLatest: true }), async () => null]) {
    _resetWaVersionCache();
    const r = await resolveWaVersion({ fetcher, env: '' });
    assert.equal(r.version, null);
    assert.match(r.source, /embutida/);
  }
});

test('falha fica em cache por 2 min (nao martela o WhatsApp) e depois tenta de novo', async () => {
  _resetWaVersionCache();
  let calls = 0;
  const fetcher = async () => (calls++, { version: [2, 3000, 1056616254], isLatest: calls > 1 });
  const t0 = 1_000_000;
  assert.equal((await resolveWaVersion({ fetcher, env: '', now: t0 })).version, null);
  assert.equal((await resolveWaVersion({ fetcher, env: '', now: t0 + 60_000 })).version, null);
  assert.equal(calls, 1);
  assert.deepEqual((await resolveWaVersion({ fetcher, env: '', now: t0 + 3 * 60_000 })).version, [2, 3000, 1056616254]);
});

test('WA_WEB_VERSION fixa a versao ou desliga a busca (sem chamar a rede)', async () => {
  _resetWaVersionCache();
  const fetcher = async () => assert.fail('nao devia buscar');
  assert.deepEqual((await resolveWaVersion({ fetcher, env: '2.3000.1099999999' })).version, [2, 3000, 1099999999]);
  assert.equal((await resolveWaVersion({ fetcher, env: 'embutida' })).version, null);
});

test('o log de queda mostra o codigo e o motivo', () => {
  assert.equal(closeReason(405), 'codigo 405: versao do WhatsApp Web recusada');
  assert.equal(closeReason(440), 'codigo 440: sessao aberta em outro lugar');
  assert.equal(closeReason(999), 'codigo 999');
  assert.equal(closeReason(undefined), 'sem codigo');
});
