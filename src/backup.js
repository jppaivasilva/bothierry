// Backup noturno dos dados do bot (os arquivos que NAO estao no git): um
// .tar.gz por dia em backups/, guardando os 7 mais recentes. Se BACKUP_RCLONE_REMOTE
// estiver no .env (ex.: gdrive:bothierry-backups), tambem copia pra la com o rclone
// — assim sobra uma copia FORA da VM. Segredos (.env e auth_info/) ficam de FORA
// de proposito: dao acesso a conta/numero, e sao faceis de refazer (chaves e QR).
// No destino: diarios (15 dias), 1 completo por mes (pra sempre) e o historico de mensagens
// (archive/) copiado de forma incremental e permanente — ver os comentarios abaixo.
// O resultado de cada dia fica em backup_log.json (src/backupLog.js) e aparece na aba Backup do painel.
import fs from 'fs';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { fileURLToPath } from 'url';
import { buildBackupDays, loadBackupLog, recordBackupDay, saveDriveListing } from './backupLog.js';

const run = promisify(execFile);
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const KEEP_LOCAL = 7;
export const KEEP_REMOTE_DAYS = 15;
// Copia pro Drive: cada tentativa tem 5 min (o arquivo tem ~23 MB). Em 10/12 e 18/12/2026 o rclone travou
// ate estourar o tempo, mas os comandos seguintes funcionaram — por isso vale tentar de novo.
const COPY_TIMEOUT_MS = 5 * 60 * 1000;
// Sem isto o rclone espera 5 min parado (o mesmo limite acima) e morre sem dizer o motivo. Assim ele desiste de
// uma conexao travada em 1 min, tenta de novo sozinho e, se nao der, termina antes do limite com o erro real.
// As estatisticas a cada 30 s mostram, se o tempo acabar mesmo assim, se estava lento ou parado.
const COPY_FLAGS = ['--contimeout', '15s', '--timeout', '1m', '--low-level-retries', '3', '--retries', '1', '--stats', '30s', '--stats-one-line', '--stats-log-level', 'NOTICE'];
const RETRY_DELAYS_MS = [60 * 1000, 5 * 60 * 1000];
const DAILY_FILE = /^bothierry-(\d{4}-\d{2}-\d{2})\.tar\.gz$/;

// Arquivos e pastas de dados (relativos a raiz do projeto). So entram os que existem.
const DATA_PATHS = [
  'messages.jsonl', 'archive', 'birthdays.json', 'birthday_links.json', 'birthday_photos', 'birthday_state.json',
  'member_photos', 'extra_members.json', 'events.json', 'audios', 'regras', 'avatarbot', 'avatars',
  'apelidos.txt', 'regulamento.txt', 'megasena.txt', 'scheduled_messages.json', 'audio_usage.json',
  'openai_usage.jsonl', 'agent_memory.json', 'reminders.json', 'bot_actions.jsonl', 'insult_history.json', 'news_sent.json', 'estreia_state.json', 'group_photo_backup.json', 'group_photo_backups',
  'avatar_state.json', 'insultos_state.json', 'eleicoes_state.json', 'news_state.json', 'metrics.jsonl', 'topicos_sensiveis.json', 'apple_updates_state.json', 'group_diary.json', 'backup_log.json', 'inactivity_state.json',
];

const todayStamp = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date());

// Estrutura no destino (rclone), dentro de BACKUP_RCLONE_REMOTE:
//   bothierry-AAAA-MM-DD.tar.gz        backups diarios completos — apagados depois de KEEP_REMOTE_DAYS
//   mensais/bothierry-AAAA-MM.tar.gz   o 1o backup de cada mes — guardado PARA SEMPRE
//   historico/archive/messages-*.jsonl historico de mensagens (archive/) copiado de forma incremental
//                                      e NUNCA apagado (so cresce; ver syncHistorico)
const MONTHLY_DIR = 'mensais';
const HISTORY_DIR = 'historico/archive';

// Pasta que ainda nao existe no destino = lista vazia (nao e erro).
async function remoteList(exec, args, timeout = 2 * 60 * 1000) {
  try {
    const { stdout } = await exec('rclone', args, { timeout, maxBuffer: 10 * 1024 * 1024 });
    return stdout;
  } catch (err) {
    if (/not found|doesn't exist|does not exist/i.test(String(err.stderr || err.message))) return '';
    throw err;
  }
}

/**
 * Motivo de uma falha em uma linha. A 1a linha da mensagem do Node e so "Command failed: rclone copy ...": o
 * motivo de verdade esta no stderr. URLs perdem os parametros (no Drive, trazem a sessao do envio).
 */
export function errorLine(err) {
  const lines = String(err.stderr || '')
    .split('\n')
    .map((l) => l.replace(/^\d{4}\/\d\d\/\d\d \d\d:\d\d:\d\d /, '').replace(/^(ERROR|NOTICE|INFO|CRITICAL)\s*:\s*/, '').replace(/(https?:\/\/[^\s"?]+)\?[^\s"]*/g, '$1').trim())
    .filter((l) => l && !/^Config file .* not found/.test(l));
  const isProgress = (l) => /%, .*ETA/.test(l);
  const reason = lines.filter((l) => !isProgress(l)).pop();
  const progress = lines.filter(isProgress).pop();
  let text = reason || String(err.message || err).split('\n')[0];
  if (err.killed) text = ['passou do tempo limite sem terminar', progress && `parou em ${progress}`, reason].filter(Boolean).join(' · ');
  return text.slice(0, 300);
}

/** Roda fn ate dar certo (1 + delays.length vezes). Devolve o numero de tentativas; falhou em todas = lanca o ultimo erro. */
async function withRetries(fn, delays, onError) {
  for (let attempt = 1; ; attempt++) {
    try {
      await fn();
      return attempt;
    } catch (err) {
      onError(err);
      if (attempt > delays.length) throw Object.assign(err, { attempts: attempt });
      await new Promise((resolve) => setTimeout(resolve, delays[attempt - 1]));
    }
  }
}

/** Backups diarios que estao na VM: Map 'AAAA-MM-DD' -> { bytes, mtimeMs }. */
export function listLocalBackups(root = ROOT) {
  const dir = path.join(root, 'backups');
  const out = new Map();
  if (!fs.existsSync(dir)) return out;
  for (const name of fs.readdirSync(dir).sort()) {
    const m = name.match(DAILY_FILE);
    if (!m) continue;
    const st = fs.statSync(path.join(dir, name));
    out.set(m[1], { bytes: st.size, mtimeMs: st.mtimeMs });
  }
  return out;
}

/** Backups diarios que estao no Drive (so o nivel de cima): { 'AAAA-MM-DD': bytes }. */
export async function listRemoteBackups({ rcloneRemote, exec = run, timeout }) {
  const raw = await remoteList(exec, ['lsjson', '--files-only', rcloneRemote], timeout);
  const out = {};
  for (const f of raw ? JSON.parse(raw) : []) {
    const m = f.Name.match(DAILY_FILE);
    if (m) out[m[1]] = f.Size;
  }
  return out;
}

/** Envia os diarios que ainda estao na VM mas faltam no Drive (noites em que a copia falhou). */
async function resendMissing({ root, rcloneRemote, today, exec }) {
  const out = { enviados: [], erros: [] };
  const remote = await listRemoteBackups({ rcloneRemote, exec });
  for (const [day, { bytes }] of listLocalBackups(root)) {
    if (day === today || remote[day] !== undefined) continue;
    try {
      await exec('rclone', ['copy', path.join(root, 'backups', `bothierry-${day}.tar.gz`), rcloneRemote, ...COPY_FLAGS], { timeout: COPY_TIMEOUT_MS });
      remote[day] = bytes;
      out.enviados.push(day);
      recordBackupDay(root, day, { local: 'ok', bytes, remote: 'ok', remoteAt: Date.now(), remoteError: null, late: true });
    } catch (err) {
      out.erros.push(`${day}: ${errorLine(err)}`);
      break; // Drive fora do ar: nao insiste em cada arquivo, a proxima noite tenta de novo
    }
  }
  saveDriveListing(root, remote);
  return out;
}

/**
 * Historico de mensagens (archive/) no destino, de forma incremental e a prova de perda: so envia arquivo
 * NOVO ou que CRESCEU (o arquivo do mes corrente recebe mensagens novas). Se um arquivo local estiver MENOR
 * que o do destino (sinal de truncamento/corrupcao), NAO envia e avisa — assim um problema local nunca
 * sobrescreve a copia boa. Nada e apagado no destino.
 */
export async function syncHistorico({ root, rcloneRemote, exec = run }) {
  const dir = path.join(root, 'archive');
  const out = { enviados: [], alertas: [], erros: [] };
  if (!fs.existsSync(dir)) return out;
  const remoteDir = `${rcloneRemote}/${HISTORY_DIR}`;
  const raw = await remoteList(exec, ['lsjson', '--files-only', remoteDir]);
  const remoteSizes = new Map((raw ? JSON.parse(raw) : []).map((f) => [f.Name, f.Size]));
  for (const name of fs.readdirSync(dir).sort()) {
    const full = path.join(dir, name);
    const st = fs.statSync(full);
    if (!st.isFile()) continue;
    const remoteSize = remoteSizes.get(name);
    if (remoteSize !== undefined && st.size < remoteSize) {
      out.alertas.push(`${name}: local (${st.size} B) menor que o do destino (${remoteSize} B) — NAO enviado`);
      continue;
    }
    if (remoteSize === st.size) continue; // igual: nada a fazer
    try {
      await exec('rclone', ['copyto', full, `${remoteDir}/${name}`, ...COPY_FLAGS], { timeout: 10 * 60 * 1000 });
      out.enviados.push(name);
    } catch (err) {
      out.erros.push(`${name}: ${errorLine(err)}`);
    }
  }
  return out;
}

/** Guarda o 1o backup de cada mes para sempre (mensais/bothierry-AAAA-MM.tar.gz). Devolve 'criado' ou 'ja_existia'. */
export async function ensureMonthlySnapshot({ file, rcloneRemote, month, exec = run }) {
  const name = `bothierry-${month}.tar.gz`;
  const listed = await remoteList(exec, ['lsf', '--files-only', `${rcloneRemote}/${MONTHLY_DIR}`]);
  if (listed.split('\n').map((l) => l.trim()).includes(name)) return 'ja_existia';
  await exec('rclone', ['copyto', file, `${rcloneRemote}/${MONTHLY_DIR}/${name}`, ...COPY_FLAGS], { timeout: 10 * 60 * 1000 });
  return 'criado';
}

/** Cria backups/bothierry-AAAA-MM-DD.tar.gz, apaga os mais velhos e (se configurado) copia pro rclone. */
export async function runBackup({ root = ROOT, rcloneRemote = process.env.BACKUP_RCLONE_REMOTE || '', exec = run, retryDelaysMs = RETRY_DELAYS_MS } = {}) {
  const dir = path.join(root, 'backups');
  fs.mkdirSync(dir, { recursive: true });
  const stamp = todayStamp();
  const file = path.join(dir, `bothierry-${stamp}.tar.gz`);
  const present = DATA_PATHS.filter((p) => fs.existsSync(path.join(root, p)));
  if (present.length === 0) return { file: null, bytes: 0, remote: false, note: 'nenhum dado encontrado' };

  // Escreve num .tmp e so troca no fim: um tar que falhou no meio nunca parece um backup pronto.
  const tmp = `${file}.tmp`;
  try {
    await exec('tar', ['-czf', tmp, '-C', root, ...present], { maxBuffer: 10 * 1024 * 1024 }).catch((err) => {
      // codigo 1 = "arquivo mudou enquanto era lido" (chegou mensagem na hora): o .tar.gz sai inteiro.
      if (err.code !== 1) throw err;
    });
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    recordBackupDay(root, stamp, { at: Date.now(), local: 'erro', error: errorLine(err) });
    throw err;
  }
  const bytes = fs.statSync(file).size;
  recordBackupDay(root, stamp, { at: Date.now(), local: 'ok', error: null, bytes, remote: rcloneRemote ? 'enviando' : null, remoteError: null });

  const old = fs.readdirSync(dir).filter((f) => /^bothierry-\d{4}-\d{2}-\d{2}\.tar\.gz$/.test(f)).sort();
  for (const f of old.slice(0, -KEEP_LOCAL)) fs.rmSync(path.join(dir, f), { force: true });

  let remote = false;
  let remoteError = null;
  let monthly = null;
  let historico = null;
  let attempts = 0;
  const failures = []; // uma por tentativa que falhou, mesmo que a seguinte tenha dado certo
  let resent = null;
  if (rcloneRemote) {
    // 1) backup diario completo + limpeza dos antigos. A limpeza olha SO o nivel de cima e SO os diarios:
    //    mensais/ e historico/ ficam intocados (nunca sao apagados).
    try {
      attempts = await withRetries(
        () => exec('rclone', ['copy', file, rcloneRemote, ...COPY_FLAGS], { timeout: COPY_TIMEOUT_MS }),
        retryDelaysMs,
        (err) => failures.push({ at: Date.now(), error: errorLine(err) }),
      );
      remote = true;
    } catch (err) {
      attempts = err.attempts;
      remoteError = errorLine(err);
    }
    recordBackupDay(root, stamp, { remote: remote ? 'ok' : 'erro', remoteAt: Date.now(), remoteError, attempts, failures });
    // Limpeza so depois de uma copia boa: com o Drive falhando, os antigos ficam.
    let cleanupError = null;
    if (remote) {
      try {
        await exec('rclone', ['delete', rcloneRemote, '--min-age', `${KEEP_REMOTE_DAYS}d`, '--max-depth', '1', '--include', 'bothierry-*.tar.gz'], { timeout: 5 * 60 * 1000 });
      } catch (err) {
        cleanupError = `limpeza dos antigos: ${errorLine(err)}`;
      }
    }
    // Noites anteriores que ficaram so na VM.
    try {
      resent = await resendMissing({ root, rcloneRemote, today: stamp, exec });
    } catch (err) {
      resent = { enviados: [], erros: [`lista do Drive: ${errorLine(err)}`] };
    }
    if (cleanupError) resent.erros.push(cleanupError);
    // 2) o 1o backup de cada mes, pra sempre. Falha aqui nao derruba o resto.
    try {
      monthly = await ensureMonthlySnapshot({ file, rcloneRemote, month: stamp.slice(0, 7), exec });
    } catch (err) {
      monthly = `erro: ${errorLine(err)}`;
    }
    // 3) historico de mensagens (archive/), incremental e permanente.
    try {
      historico = await syncHistorico({ root, rcloneRemote, exec });
    } catch (err) {
      historico = { enviados: [], alertas: [], erros: [errorLine(err)] };
    }
  }
  return { file, bytes, remote, remoteError, paths: present.length, monthly, historico, attempts, failures, resent };
}

// Lista do Drive pro painel: consulta na hora, com cache curto pra nao chamar o rclone a cada clique.
const LIVE_CACHE_MS = 60 * 1000;
let live = { at: 0, promise: null };

/** Dados da aba Backup. Se o Drive nao responder, usa a ultima lista guardada e avisa (drive.live = false). */
export async function getBackupOverview({ root = ROOT, rcloneRemote = process.env.BACKUP_RCLONE_REMOTE || '', exec = run, now = Date.now(), cacheMs = LIVE_CACHE_MS } = {}) {
  let files = null;
  let at = null;
  let isLive = false;
  if (rcloneRemote) {
    if (!live.promise || now - live.at >= cacheMs) live = { at: now, promise: listRemoteBackups({ rcloneRemote, exec, timeout: 20 * 1000 }) };
    const current = live;
    try {
      files = await current.promise;
      at = current.at;
      isLive = true;
    } catch {
      if (live === current) live = { at: 0, promise: null };
    }
  }
  const log = loadBackupLog(root);
  if (!isLive && rcloneRemote && log.drive) ({ files, at } = log.drive);
  const local = listLocalBackups(root);
  const days = buildBackupDays({ log, local, drive: files, driveAt: at, remoteConfigured: Boolean(rcloneRemote), keepRemoteDays: KEEP_REMOTE_DAYS, now });
  return {
    days,
    localCount: local.size,
    keepLocal: KEEP_LOCAL,
    keepRemoteDays: KEEP_REMOTE_DAYS,
    drive: { configured: Boolean(rcloneRemote), live: isLive, at, count: files ? Object.keys(files).length : null },
  };
}
