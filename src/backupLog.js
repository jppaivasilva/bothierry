// Resultado de cada backup noturno, dia a dia (backup_log.json, so na VM): alimenta a
// aba Backup do painel. A verdade sobre o que EXISTE vem dos proprios arquivos (VM e
// Drive); o registro completa com horario, tentativas e o motivo da falha.
import fs from 'fs';
import path from 'path';

const KEEP_DAYS = 90;
const SHOW_DAYS = 30;
const BACKUP_MINUTE = 3 * 60 + 40; // 03h40
const GRACE_MIN = 60; // com as novas tentativas, o backup pode levar ate ~1 h
const DAY_MS = 24 * 60 * 60 * 1000;

const logFile = (root) => path.join(root, 'backup_log.json');

/** { days: { 'AAAA-MM-DD': { at, local, error, bytes, remote, remoteAt, remoteError, attempts, failures: [{ at, error }], late } }, drive: { at, files } | null } */
export function loadBackupLog(root) {
  try {
    const data = JSON.parse(fs.readFileSync(logFile(root), 'utf-8'));
    return { days: data?.days || {}, drive: data?.drive || null };
  } catch {
    return { days: {}, drive: null };
  }
}

function save(root, log) {
  const days = Object.fromEntries(Object.entries(log.days).sort(([a], [b]) => a.localeCompare(b)).slice(-KEEP_DAYS));
  const tmp = `${logFile(root)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ days, drive: log.drive }, null, 1) + '\n');
  fs.renameSync(tmp, logFile(root));
}

// Registrar e acessorio: se nao der pra gravar, o backup segue.
function update(root, change) {
  try {
    const log = loadBackupLog(root);
    change(log);
    save(root, log);
  } catch (err) {
    console.error('Erro ao gravar backup_log.json:', err.message);
  }
}

export function recordBackupDay(root, day, fields) {
  update(root, (log) => {
    log.days[day] = { ...log.days[day], ...fields };
  });
}

/** Guarda a ultima lista de diarios vista no Drive ({ 'AAAA-MM-DD': bytes }), pro painel usar se o Drive nao responder. */
export function saveDriveListing(root, files) {
  update(root, (log) => {
    log.drive = { at: Date.now(), files };
  });
}

function brasiliaNow(now) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
      .formatToParts(new Date(now))
      .map((p) => [p.type, p.value]),
  );
  return { today: `${parts.year}-${parts.month}-${parts.day}`, minute: Number(parts.hour) * 60 + Number(parts.minute) };
}

/**
 * Situacao de cada dia, do mais novo pro mais antigo. Funcao pura.
 *   status: ok | so_vm (falta no Drive) | sem_copia | aguardando (ainda nao terminou hoje) | desconhecido
 *   vm:     guardado | apagado (a limpeza guarda 7) | falhou | nao_tem
 *   drive:  ok | expirou (limpeza de 15 dias) | falta | desligado | desconhecido
 * @param local Map dia -> { bytes, mtimeMs }; @param drive { dia: bytes } ou null (Drive nao respondeu e nao ha lista guardada)
 */
export function buildBackupDays({ log, local, drive, driveAt = null, remoteConfigured, keepRemoteDays, now = Date.now() }) {
  const { today, minute } = brasiliaNow(now);
  const known = [...Object.keys(log.days), ...local.keys(), ...Object.keys(drive || {})].sort();
  const first = known[0] || today;
  const out = [];
  for (let i = 0; i < SHOW_DAYS; i++) {
    const day = new Date(Date.parse(`${today}T12:00:00Z`) - i * DAY_MS).toISOString().slice(0, 10);
    if (day < first) break;
    const e = log.days[day] || {};
    const file = local.get(day);
    // A lista guardada pode ser mais velha que a ultima copia: nesse caso vale o registro do dia.
    const newerThanList = e.remote === 'ok' && e.remoteAt > (driveAt ?? 0);
    const inDrive = (drive ? drive[day] !== undefined : e.remote === 'ok') || newerThanList;
    const made = Boolean(file) || inDrive || e.local === 'ok';

    const vm = file ? 'guardado' : made ? 'apagado' : e.local === 'erro' ? 'falhou' : 'nao_tem';
    let driveState = 'falta';
    if (!remoteConfigured) driveState = 'desligado';
    else if (inDrive) driveState = 'ok';
    else if (e.remote === 'ok' && i >= keepRemoteDays) driveState = 'expirou';
    else if (!drive && !e.remote) driveState = 'desconhecido';

    const inWindow = i === 0 && minute < BACKUP_MINUTE + GRACE_MIN;
    const waiting = inWindow && driveState !== 'ok' && ((!made && e.local !== 'erro') || e.remote === 'enviando');
    let status = 'sem_copia';
    if (waiting) status = 'aguardando';
    else if (driveState === 'ok' || driveState === 'expirou') status = 'ok';
    else if (driveState === 'desligado' && made) status = 'ok';
    else if (driveState === 'desconhecido' && made) status = 'desconhecido';
    else if (file) status = 'so_vm';

    out.push({
      day,
      status,
      vm,
      drive: driveState,
      bytes: file?.bytes ?? drive?.[day] ?? e.bytes ?? null,
      at: e.at ?? file?.mtimeMs ?? null,
      attempts: e.attempts ?? null,
      late: Boolean(e.late),
      failures: e.failures || [],
      error: driveState === 'ok' ? null : e.error || e.remoteError || null,
    });
  }
  return out;
}
