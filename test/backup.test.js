import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { runBackup, syncHistorico, ensureMonthlySnapshot, getBackupOverview, errorLine } from '../src/backup.js';
import { buildBackupDays, loadBackupLog } from '../src/backupLog.js';

const real = promisify(execFile);

// Drive de mentira: guarda o que seria copiado e responde como o rclone. tar roda de verdade.
function fakeDrive() {
  const files = new Map(); // caminho no destino -> tamanho
  const calls = [];
  const notFound = () => Object.assign(new Error('directory not found'), { stderr: 'Failed: directory not found' });
  const exec = async (cmd, args, opts) => {
    if (cmd !== 'rclone') return real(cmd, args, opts);
    calls.push(args);
    const [op] = args;
    if (op === 'copy') {
      files.set(`${args[2]}/${path.basename(args[1])}`, fs.statSync(args[1]).size);
      return { stdout: '' };
    }
    if (op === 'copyto') {
      files.set(args[2], fs.statSync(args[1]).size);
      return { stdout: '' };
    }
    if (op === 'delete') return { stdout: '' };
    if (op === 'lsjson' || op === 'lsf') {
      const dir = args[2];
      const inside = [...files].filter(([p]) => p.startsWith(`${dir}/`) && !p.slice(dir.length + 1).includes('/'));
      if (inside.length === 0) throw notFound();
      return { stdout: op === 'lsf' ? inside.map(([p]) => p.slice(dir.length + 1)).join('\n') : JSON.stringify(inside.map(([p, size]) => ({ Name: p.slice(dir.length + 1), Size: size }))) };
    }
    throw new Error(`rclone ${op} inesperado`);
  };
  return { files, calls, exec };
}

function makeRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bothierry-backup-'));
  fs.mkdirSync(path.join(root, 'archive'));
  fs.writeFileSync(path.join(root, 'archive', 'messages-2026-09.jsonl'), 'a'.repeat(1000));
  fs.writeFileSync(path.join(root, 'archive', 'messages-2026-10.jsonl'), 'b'.repeat(2000));
  fs.writeFileSync(path.join(root, 'events.json'), '[]');
  return root;
}
const R = 'gdrive:bothierry-backups';

test('1o backup: diario + mensal + historico; a limpeza so mexe nos diarios do nivel de cima', async () => {
  const root = makeRoot();
  const d = fakeDrive();
  const out = await runBackup({ root, rcloneRemote: R, exec: d.exec });
  assert.equal(out.remote, true);
  assert.equal(out.monthly, 'criado');
  assert.deepEqual(out.historico.enviados, ['messages-2026-09.jsonl', 'messages-2026-10.jsonl']);
  const names = [...d.files.keys()];
  assert.ok(names.some((n) => /^gdrive:bothierry-backups\/bothierry-\d{4}-\d{2}-\d{2}\.tar\.gz$/.test(n)), 'diario');
  assert.ok(names.some((n) => /\/mensais\/bothierry-\d{4}-\d{2}\.tar\.gz$/.test(n)), 'mensal');
  assert.ok(names.includes(`${R}/historico/archive/messages-2026-10.jsonl`), 'historico');
  const del = d.calls.find((c) => c[0] === 'delete');
  assert.deepEqual(del, ['delete', R, '--min-age', '15d', '--max-depth', '1', '--include', 'bothierry-*.tar.gz']);
});

test('2o backup no mesmo mes: nao repete o mensal nem reenvia historico que nao mudou', async () => {
  const root = makeRoot();
  const d = fakeDrive();
  await runBackup({ root, rcloneRemote: R, exec: d.exec });
  const copytoAntes = d.calls.filter((c) => c[0] === 'copyto').length;
  const out = await runBackup({ root, rcloneRemote: R, exec: d.exec });
  assert.equal(out.monthly, 'ja_existia');
  assert.deepEqual(out.historico.enviados, []);
  assert.equal(d.calls.filter((c) => c[0] === 'copyto').length, copytoAntes, 'nenhum copyto novo');
});

test('historico: arquivo que CRESCEU e reenviado; arquivo MENOR (corrompido) NAO sobrescreve a copia boa', async () => {
  const root = makeRoot();
  const d = fakeDrive();
  await syncHistorico({ root, rcloneRemote: R, exec: d.exec });
  fs.appendFileSync(path.join(root, 'archive', 'messages-2026-10.jsonl'), 'c'.repeat(500)); // mes corrente recebeu mensagens
  fs.writeFileSync(path.join(root, 'archive', 'messages-2026-09.jsonl'), 'a'.repeat(10)); // truncado!
  const out = await syncHistorico({ root, rcloneRemote: R, exec: d.exec });
  assert.deepEqual(out.enviados, ['messages-2026-10.jsonl']);
  assert.equal(d.files.get(`${R}/historico/archive/messages-2026-10.jsonl`), 2500);
  assert.equal(d.files.get(`${R}/historico/archive/messages-2026-09.jsonl`), 1000, 'a copia boa continua intacta');
  assert.equal(out.alertas.length, 1);
  assert.match(out.alertas[0], /messages-2026-09\.jsonl.*menor.*NAO enviado/);
});

test('mensal: so cria se o mes ainda nao tem; mes novo cria outro (os antigos ficam)', async () => {
  const root = makeRoot();
  const d = fakeDrive();
  const file = path.join(root, 'events.json');
  assert.equal(await ensureMonthlySnapshot({ file, rcloneRemote: R, month: '2026-11', exec: d.exec }), 'criado');
  assert.equal(await ensureMonthlySnapshot({ file, rcloneRemote: R, month: '2026-11', exec: d.exec }), 'ja_existia');
  assert.equal(await ensureMonthlySnapshot({ file, rcloneRemote: R, month: '2026-12', exec: d.exec }), 'criado');
  assert.deepEqual([...d.files.keys()].filter((k) => k.includes('/mensais/')).map((k) => k.split('/').pop()), ['bothierry-2026-11.tar.gz', 'bothierry-2026-12.tar.gz']);
});

test('falha no mensal ou no historico nao derruba o diario', async () => {
  const root = makeRoot();
  const d = fakeDrive();
  const exec = async (cmd, args, opts) => {
    if (cmd === 'rclone' && args[0] === 'lsf') throw new Error('Drive fora do ar');
    if (cmd === 'rclone' && args[0] === 'lsjson') throw new Error('quota excedida');
    return d.exec(cmd, args, opts);
  };
  const out = await runBackup({ root, rcloneRemote: R, exec });
  assert.equal(out.remote, true, 'o diario foi enviado');
  assert.match(out.monthly, /^erro: Drive fora do ar/);
  assert.match(out.historico.erros[0], /quota excedida/);
  assert.ok(fs.existsSync(out.file));
});

test('sem destino configurado: so o backup local; mantem 7 cópias', async () => {
  const root = makeRoot();
  fs.mkdirSync(path.join(root, 'backups'));
  for (let i = 1; i <= 9; i++) fs.writeFileSync(path.join(root, 'backups', `bothierry-2026-01-0${i}.tar.gz`), 'x');
  const out = await runBackup({ root, rcloneRemote: '' });
  assert.equal(out.remote, false);
  assert.equal(out.monthly, null);
  assert.equal(out.historico, null);
  assert.equal(fs.readdirSync(path.join(root, 'backups')).length, 7);
});

const NO_WAIT = [0, 0];
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date());
const daysAgo = (n) => new Date(Date.parse(`${today()}T12:00:00Z`) - n * 86400000).toISOString().slice(0, 10);
const tarName = (day) => `bothierry-${day}.tar.gz`;
// rclone copy falha nas primeiras `times` chamadas
function flaky(d, times) {
  let left = times;
  return async (cmd, args, opts) => {
    if (cmd === 'rclone' && args[0] === 'copy' && left-- > 0) throw Object.assign(new Error('Command failed: rclone copy'), { killed: true });
    return d.exec(cmd, args, opts);
  };
}

test('copia pro Drive que falha e tentada de novo na mesma noite', async () => {
  const root = makeRoot();
  const d = fakeDrive();
  const out = await runBackup({ root, rcloneRemote: R, exec: flaky(d, 2), retryDelaysMs: NO_WAIT });
  assert.equal(out.remote, true);
  assert.equal(out.attempts, 3);
  const e = loadBackupLog(root).days[today()];
  assert.deepEqual([e.local, e.remote, e.attempts, e.remoteError], ['ok', 'ok', 3, null]);
});

test('falhou em todas: fica registrado, nao limpa o Drive, e a rodada seguinte reenvia so o que falta', async () => {
  const root = makeRoot();
  const d = fakeDrive();
  const out = await runBackup({ root, rcloneRemote: R, exec: flaky(d, 99), retryDelaysMs: NO_WAIT });
  assert.equal(out.remote, false);
  assert.equal(out.attempts, 3);
  assert.ok(!d.calls.some((c) => c[0] === 'delete'));
  const e = loadBackupLog(root).days[today()];
  assert.equal(e.remote, 'erro');
  assert.match(e.remoteError, /tempo limite/);

  fs.writeFileSync(path.join(root, 'backups', tarName(daysAgo(5))), 'velho');
  fs.writeFileSync(path.join(root, 'backups', tarName(daysAgo(1))), 'ja esta la');
  d.files.set(`${R}/${tarName(daysAgo(1))}`, 10);
  const next = await runBackup({ root, rcloneRemote: R, exec: d.exec });
  assert.deepEqual(next.resent, { enviados: [daysAgo(5)], erros: [] });
  assert.equal(d.files.get(`${R}/${tarName(daysAgo(5))}`), 5);
  assert.equal(loadBackupLog(root).days[daysAgo(5)].late, true);
});

test('tar com codigo 1 (arquivo mudou durante a leitura) nao impede a copia; outro erro nao deixa arquivo pela metade', async () => {
  const root = makeRoot();
  const d = fakeDrive();
  const tarExit = (code) => async (cmd, args, opts) => {
    const r = await d.exec(cmd, args, opts);
    if (cmd === 'tar') throw Object.assign(new Error('tar: file changed as we read it'), { code });
    return r;
  };
  assert.equal((await runBackup({ root, rcloneRemote: R, exec: tarExit(1) })).remote, true);
  const root2 = makeRoot();
  await assert.rejects(runBackup({ root: root2, rcloneRemote: R, exec: tarExit(2) }));
  assert.deepEqual(fs.readdirSync(path.join(root2, 'backups')), []);
  assert.equal(loadBackupLog(root2).days[today()].local, 'erro');
});

test('situacao de cada dia, sem registro anterior (caso real de 23/12/2026)', () => {
  const drive = {};
  for (let i = 9; i <= 23; i++) if (i !== 10 && i !== 18) drive[`2026-12-${String(i).padStart(2, '0')}`] = 22e6;
  const local = new Map();
  for (let i = 17; i <= 23; i++) local.set(`2026-12-${i}`, { bytes: 22e6, mtimeMs: 1 });
  const base = { log: { days: {}, drive: null }, local, drive, remoteConfigured: true, keepRemoteDays: 15 };
  const days = buildBackupDays({ ...base, now: Date.parse('2026-12-23T18:00:00Z') });
  assert.equal(days.length, 15);
  const by = Object.fromEntries(days.map((x) => [x.day, x.status]));
  assert.equal(by['2026-12-18'], 'so_vm');
  assert.equal(by['2026-12-10'], 'sem_copia');
  assert.equal(days.filter((x) => x.status === 'ok').length, 13);
  // antes das 03h40 o dia novo esta aguardando; bem depois, sem nada, e problema
  assert.equal(buildBackupDays({ ...base, now: Date.parse('2026-12-24T05:00:00Z') })[0].status, 'aguardando');
  assert.equal(buildBackupDays({ ...base, now: Date.parse('2026-12-24T12:00:00Z') })[0].status, 'sem_copia');
});

test('dia copiado que a limpeza de 15 dias tirou do Drive continua como feito; sumiu antes disso, nao', () => {
  const log = { days: { '2026-12-01': { local: 'ok', remote: 'ok', remoteAt: 1 }, '2026-12-20': { local: 'ok', remote: 'ok', remoteAt: 1 } }, drive: null };
  const days = buildBackupDays({ log, local: new Map(), drive: {}, driveAt: 5, remoteConfigured: true, keepRemoteDays: 15, now: Date.parse('2026-12-23T18:00:00Z') });
  const by = Object.fromEntries(days.map((x) => [x.day, x]));
  assert.deepEqual([by['2026-12-01'].status, by['2026-12-01'].drive], ['ok', 'expirou']);
  assert.equal(by['2026-12-20'].status, 'sem_copia');
});

test('painel: se o Drive nao responde, usa a ultima lista guardada', async () => {
  const root = makeRoot();
  const d = fakeDrive();
  await runBackup({ root, rcloneRemote: R, exec: d.exec });
  const down = async () => { throw new Error('sem rede'); };
  const o = await getBackupOverview({ root, rcloneRemote: R, exec: down, cacheMs: 0 });
  assert.equal(o.drive.live, false);
  assert.equal(o.drive.count, 1);
  assert.equal(o.days[0].status, 'ok');
  const ok = await getBackupOverview({ root, rcloneRemote: R, exec: d.exec, cacheMs: 0 });
  assert.equal(ok.drive.live, true);
});

test('motivo da falha: vem do stderr do rclone, sem parametros da URL; estourou o tempo = mostra ate onde foi', () => {
  const stderr = [
    '2026/12/10 06:41:00 NOTICE: 8 MiB / 22.3 MiB, 36%, 1.2 MiB/s, ETA 12s',
    '2026/12/10 06:44:00 ERROR : a.tar.gz: Failed to copy: Put "https://www.googleapis.com/upload?upload_id=SEGREDO": i/o timeout',
    '2026/12/10 06:44:00 Failed to copy: Put "https://www.googleapis.com/upload?upload_id=SEGREDO": i/o timeout',
    '',
  ].join('\n');
  const message = 'Command failed: rclone copy a b\n' + stderr;
  assert.equal(errorLine({ message, stderr }), 'Failed to copy: Put "https://www.googleapis.com/upload": i/o timeout');
  assert.equal(errorLine({ message, stderr: stderr.split('\n')[0], killed: true }), 'passou do tempo limite sem terminar · parou em 8 MiB / 22.3 MiB, 36%, 1.2 MiB/s, ETA 12s');
  assert.equal(errorLine(new Error('sem stderr')), 'sem stderr');
});

test('tentativa que falhou fica registrada mesmo quando a seguinte da certo', async () => {
  const root = makeRoot();
  const d = fakeDrive();
  const out = await runBackup({ root, rcloneRemote: R, exec: flaky(d, 1), retryDelaysMs: NO_WAIT });
  assert.equal(out.remote, true);
  assert.equal(loadBackupLog(root).days[today()].failures.length, 1);
  const o = await getBackupOverview({ root, rcloneRemote: R, exec: d.exec, cacheMs: 0 });
  assert.equal(o.days[0].status, 'ok');
  assert.match(o.days[0].failures[0].error, /tempo limite/);
});
