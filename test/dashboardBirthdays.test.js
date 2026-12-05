import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import vm from 'vm';
import path from 'path';
import { fileURLToPath } from 'url';

const { DASHBOARD_HTML } = await import('../src/dashboard.js');
const SRC = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'dashboard.js'), 'utf-8');

test('o script embutido do painel compila (uma crase, ${} ou barra invertida fora do lugar quebra a pagina toda)', () => {
  const open = DASHBOARD_HTML.lastIndexOf('<script>');
  const close = DASHBOARD_HTML.indexOf('</script>', open);
  assert.ok(open > 0 && close > open, 'achou o <script> principal');
  assert.doesNotThrow(() => new vm.Script(DASHBOARD_HTML.slice(open + '<script>'.length, close), { filename: 'painel-embutido.js' }));
});

test('a aba de aniversarios existe e usa os elementos novos (faixa, resumo e grade)', () => {
  for (const id of ['bdayHero', 'bdayOverview', 'bdayList', 'bdaySearch', 'bdayLinks']) assert.ok(DASHBOARD_HTML.includes(`id="${id}"`), id);
  assert.ok(!DASHBOARD_HTML.includes('id="bdayBanner"'), 'o banner antigo saiu');
});

const plain = (x) => JSON.parse(JSON.stringify(x)); // objetos do contexto isolado tem outros prototipos

// Extrai do codigo-fonte as funcoes puras da aba e roda num contexto isolado.
function loadPure(fixedIso) {
  const signs = SRC.slice(SRC.indexOf('var BD_MONTHS = '), SRC.indexOf('// Foto do aniversariante'));
  const infoStart = SRC.indexOf('function birthdayInfo(birthdays) {');
  const info = SRC.slice(infoStart, SRC.indexOf('\n}\n', infoStart) + 3);
  const fixed = new Date(fixedIso).getTime();
  const FakeDate = class extends Date {
    constructor(...a) {
      super(...(a.length ? a : [fixed]));
    }
  };
  FakeDate.UTC = Date.UTC;
  FakeDate.now = () => fixed;
  const ctx = { Date: FakeDate, Intl, Math, Number, Array };
  vm.runInNewContext(`${signs}\n${info}\nthis.bdSign = bdSign; this.birthdayInfo = birthdayInfo;`, ctx);
  return ctx;
}

test('signo pelo dia e mes, nas bordas de cada signo', () => {
  const { bdSign } = loadPure('2026-12-05T15:00:00Z');
  const cases = [[19, 1, 'Capricórnio'], [20, 1, 'Aquário'], [18, 2, 'Aquário'], [19, 2, 'Peixes'], [20, 3, 'Peixes'], [21, 3, 'Áries'], [19, 4, 'Áries'], [20, 4, 'Touro'], [21, 5, 'Gêmeos'], [21, 6, 'Câncer'], [22, 7, 'Câncer'], [23, 7, 'Leão'], [23, 8, 'Virgem'], [23, 9, 'Libra'], [23, 10, 'Escorpião'], [22, 11, 'Sagitário'], [21, 12, 'Sagitário'], [22, 12, 'Capricórnio'], [31, 12, 'Capricórnio'], [1, 1, 'Capricórnio']];
  for (const [d, m, name] of cases) assert.equal(bdSign(d, m)[1], name, `${d}/${m}`);
});

test('proximo aniversario na virada do ano: dias, ano da proxima data e quem e "hoje"', () => {
  const { birthdayInfo } = loadPure('2026-12-31T15:00:00Z'); // 31/12/2026 12h em Brasilia
  const r = birthdayInfo([
    { name: 'Hoje', day: 31, month: 12 },
    { name: 'Amanha', day: 1, month: 1 },
    { name: 'Ontem', day: 30, month: 12 },
    { name: 'Marco', day: 15, month: 3 },
  ]);
  const by = Object.fromEntries(r.list.map((b) => [b.name, b]));
  assert.equal(by.Hoje.isToday, true);
  assert.equal(by.Hoje.days, 0);
  assert.equal(by.Hoje.year, 2026);
  assert.equal(by.Amanha.days, 1);
  assert.equal(by.Amanha.year, 2027, 'a proxima ocorrencia de 1/1 e em 2027');
  assert.equal(by.Amanha.past, true, '1/1 de 2026 ja passou este ano');
  assert.equal(by.Ontem.days, 364);
  assert.equal(by.Marco.days, 74);
  assert.deepEqual(plain(r.next.map((b) => b.name)), ['Hoje']);
  assert.deepEqual(plain(r.today), { y: 2026, m: 12, d: 31 });
});

test('o fuso e o de Brasilia: 02h UTC ainda e o dia anterior no Brasil', () => {
  const { birthdayInfo } = loadPure('2026-12-06T02:30:00Z'); // 05/12 23:30 em Brasilia
  const r = birthdayInfo([{ name: 'Cinco', day: 5, month: 12 }, { name: 'Seis', day: 6, month: 12 }]);
  assert.deepEqual(plain(r.next.map((b) => b.name)), ['Cinco'], 'em Brasilia ainda e dia 5');
  assert.deepEqual(plain(r.today), { y: 2026, m: 12, d: 5 });
});

test('os 12 meses ficam em cartoes do mesmo tamanho: 6 por linha em tela larga (Jan-Jun em cima, Jul-Dez embaixo)', () => {
  assert.match(DASHBOARD_HTML, /\.bd-grid \{[^}]*display: grid[^}]*grid-auto-rows: 1fr/, 'linhas de mesma altura');
  assert.match(DASHBOARD_HTML, /min-width: 1400px\) \{ \.bd-grid \{ grid-template-columns: repeat\(6, minmax\(0, 1fr\)\)/);
  for (const n of [4, 3, 2]) assert.ok(DASHBOARD_HTML.includes(`repeat(${n}, minmax(0, 1fr))`), `${n} colunas em telas menores (12 divide por ${n})`);
});
