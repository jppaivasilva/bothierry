import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { parseReleases, pickNew, latestReleases, compareVersions, buildUpdatesText } from '../src/appleUpdates.js';
import { checkAppleUpdates } from '../src/bot/appleUpdatesFlow.js';

const item = (title, pubDate = 'Mon, 21 Dec 2026 10:00:00 PST') => `<item>\n<title>${title}</title>\n<pubDate>${pubDate}</pubDate>\n</item>`;
const feed = (...items) => `<rss><channel><title>Releases - Apple Developer</title>${items.join('\n')}</channel></rss>`;
const ids = (releases) => releases.map((r) => r.id);
const NOW = Date.parse('2026-12-21T18:05:00Z');

test('le so versoes finais dos quatro sistemas', () => {
  const xml = feed(
    item('iOS 27.3.1 (24C101)'),
    item('iPadOS 27.3.1 (24C101)'),
    item('macOS Sequoia 15.1 (24B83)'),
    item('watchOS 27.3.1 (24S320)'),
    item('iOS 16.4.1 (a) (20E772520a)'),
    item('iOS 27.4 beta (24D5036h)'),
    item('iOS 27.3 beta 2 v2 (24C5049f)'),
    item('macOS 27.3 RC (26C60)'),
    item('tvOS 27.3.1 (24K330)'),
    item('Xcode 27.3 (27C47)'),
    item('App Store Connect Update'),
  );
  assert.deepEqual(ids(parseReleases(xml)), ['iOS 27.3.1', 'iPadOS 27.3.1', 'macOS 15.1', 'watchOS 27.3.1', 'iOS 16.4.1 (a)']);
});

test('mesma versao com outro build conta uma vez, com a data mais antiga', () => {
  const [r, ...rest] = parseReleases(feed(item('iPadOS 26.7.4 (23H226)', 'Mon, 14 Dec 2026 10:00:00 PST'), item('iPadOS 26.7.4 (23H227)', 'Mon, 07 Dec 2026 10:00:00 PST')));
  assert.equal(rest.length, 0);
  assert.equal(new Date(r.date).toISOString(), '2026-12-07T18:00:00.000Z');
});

test('pickNew ignora o que ja foi visto e o que e velho', () => {
  const releases = parseReleases(feed(item('iOS 27.3.1 (24C101)'), item('watchOS 27.3.1 (24S320)'), item('iOS 27.3 (24C69)', 'Mon, 14 Dec 2026 10:00:00 PST')));
  assert.deepEqual(ids(pickNew(releases, ['watchOS 27.3.1'], NOW)), ['iOS 27.3.1']);
});

test('versao mais nova compara numero a numero', () => {
  assert.ok(compareVersions('27.10', '27.9.1') > 0);
  assert.equal(compareVersions('27.0', '27'), 0);
  assert.deepEqual(ids(latestReleases(parseReleases(feed(item('iOS 27.9 (1A)'), item('iOS 27.10 (1B)'), item('iOS 18.7.13 (1C)'))))), ['iOS 27.10']);
});

test('texto traz versao, data e separa os aparelhos antigos', () => {
  const text = buildUpdatesText(parseReleases(feed(item('macOS 27.3.1 (26C91)'), item('iOS 27.3.1 (24C101)'), item('iOS 18.7.13 (22H401)'))));
  assert.ok(text.includes('21/12/2026'));
  assert.ok(text.indexOf('iOS 27.3.1') < text.indexOf('macOS 27.3.1'));
  assert.ok(text.indexOf('aparelhos mais antigos') < text.indexOf('iOS 18.7.13'));
  assert.ok(text.indexOf('macOS 27.3.1') < text.indexOf('aparelhos mais antigos'));
});

test('fluxo: primeira vez so anota, depois avisa uma vez; envio que falha tenta de novo', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apple-'));
  const stateFile = path.join(dir, 'state.json');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  process.env.APPLE_UPDATES_JID = '123@g.us';
  t.after(() => delete process.env.APPLE_UPDATES_JID);
  mock.timers.enable({ apis: ['Date'], now: NOW });
  t.after(() => mock.timers.reset());

  let version = 1;
  let xml = feed(item('iOS 27.3 (24C69)'));
  const conditional = [];
  t.mock.method(globalThis, 'fetch', async (_url, { headers }) => {
    conditional.push(headers['If-Modified-Since']);
    if (headers['If-Modified-Since'] === `v${version}`) return new Response(null, { status: 304 });
    return new Response(xml, { headers: { 'last-modified': `v${version}` } });
  });
  const sent = [];
  let fail = false;
  const sock = {
    sendMessage: async (jid, { text }) => {
      if (fail) throw new Error('sem conexao');
      sent.push({ jid, text });
      return { key: { id: `m${sent.length}` } };
    },
  };
  const check = () => checkAppleUpdates(sock, { stateFile });

  await check();
  assert.equal(sent.length, 0, 'primeira execucao nao avisa versao que ja existia');

  xml = feed(item('iOS 27.3.1 (24C101)'), item('iOS 27.3 (24C69)'));
  version = 2;
  fail = true;
  await assert.rejects(check());
  fail = false;
  await check();
  assert.equal(sent.length, 0, 'espera antes de tentar de novo');
  mock.timers.setTime(NOW + 11 * 60000);
  await check();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].jid, '123@g.us');
  assert.ok(sent[0].text.includes('iOS 27.3.1') && !sent[0].text.includes('iOS 27.3*'));

  await check();
  assert.equal(sent.length, 1, 'nao repete');
  assert.equal(conditional.at(-1), 'v2');
});
