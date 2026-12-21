// Aviso de versao nova do iOS, iPadOS, watchOS e macOS (veja src/appleUpdates.js).
// O cron confere o feed da Apple a cada minuto; o que ja foi avisado fica em
// apple_updates_state.json (so na VM).
import fs from 'fs';
import path from 'path';
import { ROOT, sentByBot, findMainGroupJid } from './shared.js';
import { recordCronRun } from '../metrics.js';
import { normalizeTargetJid } from '../lightBill.js';
import { APPLE_FEED_URL, parseReleases, pickNew, latestReleases, buildUpdatesText } from '../appleUpdates.js';

const STATE_FILE = path.join(ROOT, 'apple_updates_state.json');
const RETRY_AFTER_ERROR_MS = 10 * 60000; // feed fora do ar ou envio falhou: nao insiste a cada minuto

// ids ja vistos, ou null se o bot nunca conferiu o feed.
function loadSeen(file) {
  if (!fs.existsSync(file)) return null;
  return JSON.parse(fs.readFileSync(file, 'utf-8')).seen;
}

function saveSeen(file, ids) {
  fs.writeFileSync(file, JSON.stringify({ seen: ids }, null, 1) + '\n');
}

// Com ifModifiedSince, a Apple responde 304 (sem corpo) enquanto nada mudou.
async function fetchFeed(ifModifiedSince = null) {
  const res = await fetch(APPLE_FEED_URL, {
    headers: ifModifiedSince ? { 'If-Modified-Since': ifModifiedSince } : {},
    signal: AbortSignal.timeout(20000),
  });
  if (res.status === 304) return null;
  if (!res.ok) throw new Error(`feed da Apple: status HTTP ${res.status}`);
  const releases = parseReleases(await res.text());
  if (releases.length === 0) throw new Error('feed da Apple: nenhuma versao reconhecida (o formato mudou?)');
  return { releases, lastModified: res.headers.get('last-modified') };
}

// APPLE_UPDATES_JID no .env (grupo ou numero) vence; senao, o grupo principal.
async function resolveTarget(sock) {
  return normalizeTargetJid(process.env.APPLE_UPDATES_JID) || findMainGroupJid(sock);
}

async function sendUpdates(sock, jid, releases) {
  const sent = await sock.sendMessage(jid, { text: buildUpdatesText(releases) });
  if (sent?.key?.id) sentByBot.add(sent.key.id);
  return sent;
}

let running = false;
let lastModified = null; // so avanca depois que tudo daquela edicao do feed foi avisado
let retryAt = 0;

/** Confere o feed e avisa o que saiu. Na primeira vez so anota o que ja existe, sem avisar. */
export async function checkAppleUpdates(sock, { stateFile = STATE_FILE } = {}) {
  if (running || Date.now() < retryAt) return;
  running = true;
  try {
    const feed = await fetchFeed(lastModified);
    if (!feed) return;
    recordCronRun('atualizacoes_apple');
    const seen = loadSeen(stateFile);
    const fresh = seen ? pickNew(feed.releases, seen) : [];
    if (fresh.length) {
      const target = await resolveTarget(sock);
      if (!target) throw new Error('nao achei o grupo principal pra avisar (defina APPLE_UPDATES_JID no .env)');
      await sendUpdates(sock, target, fresh);
      console.log(`[apple] Avisei: ${fresh.map((r) => r.id).join(', ')}.`);
    }
    saveSeen(stateFile, [...new Set([...(seen || []), ...feed.releases.map((r) => r.id)])]);
    lastModified = feed.lastModified;
  } catch (err) {
    retryAt = Date.now() + RETRY_AFTER_ERROR_MS;
    throw err;
  } finally {
    running = false;
  }
}

// !testarapple — mostra o aviso com a versao atual de cada sistema, so onde foi
// digitado (nao mexe no que ja foi avisado).
export async function commandTestarApple({ sock, groupJid }) {
  try {
    const { releases } = await fetchFeed();
    return await sendUpdates(sock, groupJid, latestReleases(releases));
  } catch (err) {
    console.error('[apple] Erro no !testarapple:', err);
    return sock.sendMessage(groupJid, { text: 'Não consegui consultar a Apple agora (veja o log).' });
  }
}
