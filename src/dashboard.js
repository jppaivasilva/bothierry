import http from 'http';
import fs from 'fs';
import crypto from 'crypto';
import os from 'os';
import path from 'path';
import { getDashboardData, getMessagesPerHourForDate, getSystemStats, getSystemStatsHistory } from './metrics.js';
import { getAllRecordsForGroup, getTextsForDate, getCountsBetween, getMainGroupJid, getMessageTrend, getActivityHeatmap, getTopSenderPerHour, getMemberList, getMemberStats } from './db.js';
import { loadBirthdays } from './birthdays.js';
import { resolveBirthdayMember, suggestBirthdayMembers, setBirthdayLink, normalizeName } from './birthdayLinks.js';
import { getMembersWithExtras, addExtraMember, removeExtraMember } from './extraMembers.js';
import { birthdayPhotoPath, birthdayPhotoVersion, deleteBirthdayPhoto, memberPhotoPath, memberPhotoVersion, saveMemberPhoto, deleteMemberPhoto } from './birthdayPhotos.js';
import { BOT_PHOTO_PATH } from './groupPhoto.js';
import { formatDisplayName } from './displayNames.js';
import { buildWordCloud } from './wordcloud.js';
import { qrToSvg } from './pairingQr.js';
import { getVersionHistory } from './versions.js';
import { getBackupOverview } from './backup.js';
import { buildProfile } from './profile.js';
import { computeWrapped } from './wrapped.js';
import { renderWrappedPersonCard } from './wrappedCard.js';
import { photoToDataUri } from './birthdayCard.js';
import { getUsageSummary } from './usage.js';
import { getAgentOverview } from './agent.js';
import { getInsultStatsByJid } from './insultHistory.js';
import { getFavicon, FAVICON_TAGS } from './favicon.js';
import { getAvatarPath } from './avatars.js';
import { loadEvents, addEvent, deleteEvent, eventTitleExists, addAttendee, addAbsentee } from './events.js';

// Usuario/senha do painel (HTTP Basic Auth) — agora que o painel ficou
// exposto num IP publico (antes era so localhost), precisa de login pra
// nao deixar qualquer um na internet ver as mensagens/ranking do grupo.
const DASHBOARD_USER = process.env.DASHBOARD_USER || 'admin';
const DASHBOARD_PASS = process.env.DASHBOARD_PASS || '';

// Usuario administrador (ve tambem as opcoes de apagar audio, reiniciar o bot e
// ver logs). A senha vem SO do .env da VM (nunca do codigo — o repositorio e
// publico); sem ADMIN_PASS configurada, ninguem consegue entrar como admin.
const ADMIN_USER = process.env.ADMIN_USER || 'root';
const ADMIN_PASS = process.env.ADMIN_PASS || '';

// Compara usuario/senha em tempo constante (evita timing attack) — so
// funciona se os dois buffers tiverem o mesmo tamanho, por isso o padding.
function safeEqual(a, b) {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

// Limite de tentativas de login por IP — sem isso, alguem pode tentar senha
// atras de senha sem nenhum freio (forca bruta). Janela deslizante simples
// em memoria (reseta se o bot reiniciar, o que e aceitavel aqui).
const LOGIN_ATTEMPT_LIMIT = 10;
const LOGIN_ATTEMPT_WINDOW_MS = 5 * 60 * 1000; // 5 minutos
const loginAttemptsByIp = new Map(); // ip -> [timestamps]

function isRateLimited(ip) {
  const now = Date.now();
  const attempts = (loginAttemptsByIp.get(ip) || []).filter((t) => now - t < LOGIN_ATTEMPT_WINDOW_MS);
  loginAttemptsByIp.set(ip, attempts);
  return attempts.length >= LOGIN_ATTEMPT_LIMIT;
}

function recordFailedLogin(ip) {
  const attempts = loginAttemptsByIp.get(ip) || [];
  attempts.push(Date.now());
  loginAttemptsByIp.set(ip, attempts);
}

// Sessao via cookie assinado (HMAC), no lugar do prompt feio do navegador
// (HTTP Basic Auth) — assim da pra ter uma tela de login bonita, no estilo
// do resto do painel. O cookie carrega so a validade + assinatura, sem
// estado nenhum guardado no servidor (sobrevive a reinicio do bot).
const SESSION_COOKIE_NAME = 'bothierry_session';
const SESSION_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000; // 30 dias

function signSession(payload) {
  return crypto
    .createHmac('sha256', `${DASHBOARD_USER}:${DASHBOARD_PASS}:${ADMIN_USER}:${ADMIN_PASS}`)
    .update(payload)
    .digest('hex');
}

// Cookie: "<validade>.<papel>.<identidade>.<assinatura>", papel = viewer |
// admin | member. "member" e quem entrou pelo link do !painel e leva dentro
// o jid/nome do WhatsApp (base64url; "-" quando nao tem). Tudo isso entra na
// assinatura, entao nao da pra trocar de papel nem de pessoa na mao.
function makeSessionCookieValue(role, identity = null) {
  const idPart = identity ? Buffer.from(JSON.stringify(identity)).toString('base64url') : '-';
  const payload = `${Date.now() + SESSION_MAX_AGE_MS}.${role}.${idPart}`;
  return `${payload}.${signSession(payload)}`;
}

function parseCookies(req) {
  const header = req.headers.cookie || '';
  const cookies = {};
  for (const part of header.split(';')) {
    const sepIdx = part.indexOf('=');
    if (sepIdx === -1) continue;
    cookies[part.slice(0, sepIdx).trim()] = decodeURIComponent(part.slice(sepIdx + 1).trim());
  }
  return cookies;
}

// Cache em memoria das fotos (bot + avatares) — evita ler o arquivo do disco
// de novo a cada request. O painel atualiza a cada 5s e cada carregamento
// pede varias fotos (ranking + campeoes da hora), entao sem cache isso vira
// um monte de leitura de disco repetida. Guarda o mtime junto pra invalidar
// sozinho se o arquivo mudar (ex: foto nova sincronizada ou trocada na mao).
const imageCache = new Map(); // path -> { mtimeMs, buffer }

// Le e serve uma imagem de forma assincrona (fs.promises), nunca bloqueando
// o event loop — antes isso usava fs.readFileSync, que trava o processo
// inteiro (inclusive o keep-alive da conexao com o WhatsApp) enquanto le do
// disco, pior ainda numa VM pequena com disco mais lento.
async function serveCachedImage(filePath, contentType, res) {
  try {
    const stat = await fs.promises.stat(filePath);
    if (stat.size === 0) throw new Error('arquivo vazio (marcador de "sem foto")');
    const cached = imageCache.get(filePath);
    let buffer;
    if (cached && cached.mtimeMs === stat.mtimeMs) {
      buffer = cached.buffer;
    } else {
      buffer = await fs.promises.readFile(filePath);
      imageCache.set(filePath, { mtimeMs: stat.mtimeMs, buffer });
    }
    res.writeHead(200, { 'Content-Type': contentType, 'Cache-Control': 'public, max-age=86400' });
    res.end(buffer);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Nao encontrado');
  }
}

// Sessao do cookie: { role, jid, name } (jid/name so pra member), ou null se
// nao tem sessao valida.
function getSession(req) {
  const value = parseCookies(req)[SESSION_COOKIE_NAME];
  if (!value) return null;
  const parts = value.split('.');
  if (parts.length !== 4) return null;
  const [expiryStr, role, idPart, sig] = parts;
  const expiry = Number(expiryStr);
  if (!expiry || Date.now() > expiry) return null;
  if (role !== 'viewer' && role !== 'admin' && role !== 'member') return null;
  if (!safeEqual(sig, signSession(`${expiryStr}.${role}.${idPart}`))) return null;
  if (role !== 'member') return { role };
  try {
    const identity = JSON.parse(Buffer.from(idPart, 'base64url').toString('utf-8'));
    return identity?.jid ? { role, jid: identity.jid, name: identity.name || '' } : null;
  } catch {
    return null;
  }
}

// Foto enviada na mao (tela de admin) vale tambem pro MEMBRO ligado ao
// aniversariante: aparece no painel de membros, no ranking etc. (tudo que usa
// /avatar?jid=). Mapa jid -> arquivo, recalculado a cada 30s ou quando o admin
// manda/remove foto ou muda uma ligacao.
let uploadedPhotoMap = { ts: 0, map: new Map() };
function invalidateUploadedPhotoMap() {
  uploadedPhotoMap.ts = 0;
}
function getUploadedPhotoMap() {
  if (Date.now() - uploadedPhotoMap.ts < 30_000) return uploadedPhotoMap.map;
  const map = new Map();
  try {
    const members = getMembersWithExtras();
    for (const b of loadBirthdays()) {
      if (!birthdayPhotoVersion(b.name)) continue;
      const match = resolveBirthdayMember(b, members);
      if (match) map.set(match.jid, birthdayPhotoPath(b.name));
    }
    // Foto enviada pela lista de membros vence a enviada pelo nome do aniversariante.
    for (const m of members) {
      if (memberPhotoVersion(m.jid)) map.set(m.jid, memberPhotoPath(m.jid));
    }
  } catch {
    // sem dados — cai nas fotos do WhatsApp
  }
  uploadedPhotoMap = { ts: Date.now(), map };
  return map;
}

function uploadedPhotoVersionFor(jid) {
  const filePath = getUploadedPhotoMap().get(jid);
  if (!filePath) return null;
  try {
    return Math.round(fs.statSync(filePath).mtimeMs);
  } catch {
    return null;
  }
}

// Serve a foto enviada reduzida (as de 700px pesariam demais numa grade de
// membros que pede dezenas de fotos); cache em memoria por data de alteracao.
const AVATAR_FROM_UPLOAD_PX = 192;
async function serveUploadedAvatar(filePath, res) {
  try {
    const stat = await fs.promises.stat(filePath);
    const key = `${filePath}#${AVATAR_FROM_UPLOAD_PX}`;
    let cached = imageCache.get(key);
    if (!cached || cached.mtimeMs !== stat.mtimeMs) {
      const sharp = (await import('sharp')).default;
      const buffer = await sharp(filePath).resize(AVATAR_FROM_UPLOAD_PX, AVATAR_FROM_UPLOAD_PX, { fit: 'cover' }).jpeg({ quality: 82 }).toBuffer();
      cached = { mtimeMs: stat.mtimeMs, buffer };
      imageCache.set(key, cached);
    }
    // Cache curto: se o admin trocar a foto, aparece logo.
    res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=60' });
    res.end(cached.buffer);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Nao encontrado');
  }
}

function isAuthorized(req) {
  if (!DASHBOARD_PASS) return true; // sem senha configurada, nao bloqueia (fallback pro comportamento antigo)
  return getSession(req) !== null;
}

function isAdmin(req) {
  return getSession(req)?.role === 'admin';
}

// Converte uma data (YYYY-MM-DD, fuso de Brasilia) + hora local num timestamp
// unix. Brasil nao tem horario de verao desde 2019, entao o offset fixo -03:00 e seguro.
function timestampBR(dateStr, hour) {
  const [year, month, day] = dateStr.split('-').map(Number);
  return Math.floor(Date.UTC(year, month - 1, day, hour + 3, 0, 0) / 1000);
}

function getBrasiliaToday() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date());
}

/**
 * Ranking de mensagens de hoje entre duas horas (horario de Brasilia), do
 * grupo principal (o mais ativo) — mesma logica do !ranking/relatorio, exposta pro
 * painel poder mostrar isso ao vivo. hourUntil pode ser 24 (meia-noite do dia
 * seguinte) pra cobrir o dia inteiro.
 */
function getTodayRanking(hourSince, hourUntil, date) {
  const groupJid = getMainGroupJid();
  const today = date || getBrasiliaToday();
  if (!groupJid) return { date: today, total: 0, ranking: [] };

  const counts = getCountsBetween(groupJid, timestampBR(today, hourSince), timestampBR(today, hourUntil));
  const total = counts.reduce((sum, c) => sum + c.total, 0);
  return {
    date: today,
    total,
    ranking: counts.map((c, i) => ({ posicao: i + 1, nome: formatDisplayName(c.sender_name), jid: c.sender_jid, mensagens: c.total, percentual: total ? Math.round((c.total / total) * 100) : 0 })),
  };
}

export const DASHBOARD_HTML = `<!doctype html>
<html lang="pt-BR">
<head>
<meta charset="utf-8" />
<title>Bothierry Comichosas</title>
${FAVICON_TAGS}
<script src="https://cdn.jsdelivr.net/npm/chart.js@4"></script><style>
  :root {
    color-scheme: light;
    /* Cores semanticas do sistema Apple (iOS/macOS HIG), so modo claro. */
    --bg-gradient:
      radial-gradient(1200px 700px at 12% -10%, rgba(0,122,255,.16), transparent 60%),
      radial-gradient(1000px 650px at 95% 0%, rgba(175,82,222,.14), transparent 55%),
      radial-gradient(900px 600px at 50% 100%, rgba(52,199,89,.12), transparent 60%),
      linear-gradient(180deg, #eef1f6 0%, #e9edf5 100%);
    --text-primary: rgba(0,0,0,.85);
    --text-secondary: rgba(60,60,67,.6);
    --glass-bg: rgba(255,255,255,.58);
    --glass-border: rgba(255,255,255,.6);
    --glass-shadow: 0 8px 32px rgba(31,41,55,.10), inset 0 1px 0 rgba(255,255,255,.7);
    --divider: rgba(60,60,67,.12);
    --accent-green: #34c759;
    --accent-red: #ff3b30;
    --accent-orange: #ff9500;
    --accent-blue: #007aff;
    --pill-bg: rgba(118,118,128,.12);
    --accent-purple: #af52de;
    /* Curvas de easing mais fortes que as nativas do CSS — entram rapido
       (ease-out), nunca usam ease-in (parece lento/hesitante numa UI). */
    --ease-out: cubic-bezier(0.23, 1, 0.32, 1);
    --radius-lg: 18px;
    --radius-md: 12px;
  }
  * { box-sizing: border-box; }
  @media (prefers-reduced-motion: reduce) {
    *, *::before, *::after { animation-duration: 0.01ms !important; transition-duration: 0.01ms !important; }
  }
  @keyframes float-blob {
    0%, 100% { transform: translate(0,0) scale(1); }
    50% { transform: translate(24px,-18px) scale(1.06); }
  }
  @keyframes fade-up {
    from { opacity: 0; transform: translateY(14px); }
    to { opacity: 1; transform: translateY(0); }
  }
  .blob { position: fixed; border-radius: 50%; filter: blur(10px); pointer-events: none; z-index: 0; animation: float-blob 16s ease-in-out infinite; }
  .blob-1 { top: -120px; left: -80px; width: 420px; height: 420px; background: radial-gradient(circle at 30% 30%, rgba(0,122,255,.30), rgba(0,122,255,0) 70%); }
  .blob-2 { top: 260px; right: -140px; width: 480px; height: 480px; background: radial-gradient(circle at 60% 40%, rgba(175,82,222,.26), rgba(175,82,222,0) 70%); animation-direction: reverse; animation-duration: 20s; }
  body {
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Display", "SF Pro Text", "Segoe UI", Roboto, sans-serif;
    background: var(--bg-gradient);
    background-attachment: fixed;
    color: var(--text-primary);
    margin: 0;
    padding: 32px;
    -webkit-font-smoothing: antialiased;
    position: relative;
  }
  body > *:not(.blob) { position: relative; z-index: 1; }
  h1 { font-size: 28px; font-weight: 700; letter-spacing: -.02em; margin: 0; line-height: 1.1; }
  .brand { display: flex; align-items: center; gap: 12px; margin-bottom: 6px; }
  .brand-photo { width: 44px; height: 44px; border-radius: 50%; object-fit: cover; box-shadow: 0 2px 8px rgba(0,0,0,.14); }
  .eyebrow { font-size: 12px; font-weight: 600; letter-spacing: .06em; text-transform: uppercase; color: var(--accent-blue); margin: 0 0 2px; }
  .topbar {
    border-radius: var(--radius-lg);
    padding: 14px 20px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
    flex-wrap: wrap;
    margin-bottom: 28px;
    background: rgba(255,255,255,.72);
    backdrop-filter: blur(32px) saturate(180%);
    -webkit-backdrop-filter: blur(32px) saturate(180%);
  }
  .topbar .brand { margin-bottom: 0; }
  /* Muitas abas (ate 10 pro root): a barra rola sozinha em vez de alargar a pagina inteira no celular. */
  .topbar .tabs { max-width: 100%; overflow-x: auto; -webkit-overflow-scrolling: touch; scrollbar-width: none; }
  .topbar .tabs::-webkit-scrollbar { display: none; }
  .topbar .tab-btn { flex: none; white-space: nowrap; }
  .header-status { display: flex; flex-direction: column; align-items: flex-end; gap: 8px; }
  .live-pill { display: flex; align-items: center; gap: 8px; font-size: 12px; font-weight: 600; color: var(--text-secondary); }
  .logout-link { font-size: 12px; font-weight: 600; color: var(--text-secondary); text-decoration: none; padding: 6px 12px; border-radius: 999px; border: 1px solid var(--glass-border); transition: color .15s var(--ease-out), background .15s var(--ease-out); }
  .logout-link:hover { color: var(--accent-red); background: rgba(255,59,48,.08); }
  .live-dot { width: 9px; height: 9px; border-radius: 50%; background: var(--accent-green); display: inline-block; animation: pulse-dot 2.2s ease-out infinite; }
  .section-head { margin-bottom: 14px; }
  /* Titulo/subtitulo de card sao globais (nao so dentro de .section-head) —
     assim todo card segue o mesmo padrao visual, nao so quem usa esse
     wrapper especifico. */
  .title { font-size: 16px; font-weight: 700; letter-spacing: -.01em; color: var(--text-primary); }
  /* So pro subtitulo de card (abaixo do .title) — NAO no .label generico
     usado tambem em rotulos de filtro inline ("Data:", "Periodo:"), que
     precisam continuar em linha, nao quebrando pra bloco. */
  .subtitle { font-size: 13px; margin-top: 1px; display: block; }
  .person { display: flex; align-items: center; gap: 8px; }
  .avatar-mini, .avatar-fallback { width: 26px; height: 26px; border-radius: 50%; flex-shrink: 0; box-shadow: 0 0 0 2px #fff, 0 3px 8px rgba(0,0,0,.1); }
  /* Fileira dos "reis da hora", de verdade em HTML (nao desenhada no canvas
     do grafico) — fica ACIMA do grafico, nao sobreposta aos dados. Padding
     a esquerda aproxima do inicio da area de plotagem (depois do eixo Y). */
  /* Posicionado em cima da barra de verdade: cada .hour-champion e absolute,
     com "left" calculado em JS a partir da posicao real da barra no Chart.js
     (nao uma aproximacao fixa) — centraliza de verdade mesmo quando o
     grafico redimensiona. */
  /* Em telas estreitas (celular), 24 barras espremidas deixam as fotos/nomes
     sobrepostos — em vez de comprimir, o grafico vira horizontalmente
     rolavel e mantem a largura minima confortavel por hora (contra o
     celular ficar ilegivel, prefere rolar a espremer — mesma logica de
     "wide tables get overflow-x:auto"). No desktop a largura disponivel ja
     cobre 760px, entao nunca aparece barra de rolagem ali. */
  .chart-scroll { overflow-x: auto; width: 100%; }
  /* position:relative e obrigatorio aqui — e assim que o Chart.js (com
     responsive:true) calcula o tamanho do canvas a partir do container pai;
     sem isso ele nao redimensiona direito ao mudar o tamanho da tela. */
  .chart-scroll-inner { position: relative; width: 100%; min-width: 760px; }
  .hour-champions { position: relative; height: 76px; margin-bottom: 4px; }
  .hour-champion { position: absolute; top: 0; transform: translateX(-50%); width: 56px; display: flex; flex-direction: column; align-items: center; gap: 3px; }
  .hour-champion .crown { font-size: 13px; line-height: 1; }
  .hour-champion .avatar-mini, .hour-champion .avatar-fallback { width: 30px; height: 30px; font-size: 11px; }
  .hour-champion .name { font-size: 10px; font-weight: 600; color: var(--text-secondary); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 100%; }
  .ranking-list { display: flex; flex-direction: column; gap: 14px; }
  .ranking-row { display: flex; align-items: center; gap: 12px; }
  .ranking-pos { font-size: 13px; font-weight: 800; color: rgba(60,60,67,.45); width: 18px; flex-shrink: 0; }
  .ranking-row .avatar-mini, .ranking-row .avatar-fallback { width: 34px; height: 34px; font-size: 12px; }
  .ranking-name { font-size: 13px; font-weight: 700; color: var(--text-primary); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .ranking-bar-track { height: 6px; border-radius: 999px; background: rgba(118,118,128,.14); margin-top: 5px; overflow: hidden; }
  .ranking-bar-fill { height: 100%; border-radius: 999px; background: linear-gradient(90deg, var(--accent-blue), var(--accent-purple)); transition: width .5s var(--ease-out); }
  .ranking-count { font-size: 13px; font-weight: 700; color: var(--text-primary); flex-shrink: 0; }
  .events-list { display: flex; flex-direction: column; gap: 12px; }
  .events-row { display: flex; align-items: center; gap: 10px; }
  .events-detail { font-size: 12px; color: var(--text-secondary); flex: 1; }
  .events-time { font-size: 11px; color: rgba(60,60,67,.45); flex-shrink: 0; }
  .avatar-mini { object-fit: cover; }
  .avatar-fallback { display: flex; align-items: center; justify-content: center; background: var(--accent-blue); color: #fff; font-size: 10px; font-weight: 700; }
  .sub { color: var(--text-secondary); font-size: 13px; margin-bottom: 24px; }
  .label { color: var(--text-secondary); }
  .cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 14px; margin-bottom: 28px; }
  .card, .chart-box {
    background: var(--glass-bg);
    backdrop-filter: blur(28px) saturate(180%);
    -webkit-backdrop-filter: blur(28px) saturate(180%);
    border: 1px solid var(--glass-border);
    border-radius: var(--radius-lg);
    padding: 20px;
    box-shadow: var(--glass-shadow);
    animation: fade-up .5s var(--ease-out) both;
    transition: transform .35s var(--ease-out), box-shadow .35s var(--ease-out);
  }
  .card:hover, .chart-box:hover {
    transform: translateY(-3px);
    box-shadow: 0 16px 40px rgba(31,41,55,.14), inset 0 1px 0 rgba(255,255,255,.8);
  }
  .card { position: relative; overflow: hidden; }
  .card::before {
    content: ''; position: absolute; top: -30px; right: -30px; width: 90px; height: 90px;
    border-radius: 50%; background: var(--dot-color, var(--accent-blue)); opacity: .12; pointer-events: none;
  }
  .card .label { font-size: 12px; font-weight: 600; text-transform: uppercase; letter-spacing: .05em; display: flex; align-items: center; gap: 6px; position: relative; }
  .card .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--dot-color, var(--accent-blue)); flex-shrink: 0; }
  .card .value { font-size: 32px; font-weight: 700; letter-spacing: -.025em; margin-top: 8px; line-height: 1.05; position: relative; }
  .cards .card:nth-child(1) { animation-delay: .02s; }
  .cards .card:nth-child(2) { animation-delay: .07s; }
  .cards .card:nth-child(3) { animation-delay: .12s; }
  .cards .card:nth-child(4) { animation-delay: .17s; }
  .cards .card:nth-child(5) { animation-delay: .22s; }
  .status-online { color: var(--accent-green); }
  @keyframes pulse-dot {
    0%, 100% { box-shadow: 0 0 0 0 rgba(52,199,89,.5); }
    70% { box-shadow: 0 0 0 7px rgba(52,199,89,0); }
  }
  .cards .card:first-child .dot { animation: pulse-dot 2.2s ease-out infinite; }
  .status-offline { color: var(--accent-red); }
  .status-starting { color: var(--accent-orange); }
  .charts { display: grid; grid-template-columns: minmax(0, 1fr); gap: 24px; margin-bottom: 24px; }
  .chart-box { min-width: 0; }
  .grid2 { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 24px; margin-bottom: 24px; }
  @media (max-width: 800px) { .grid2 { grid-template-columns: 1fr; } }
  .empty-row td { color: var(--text-secondary); font-style: italic; }
  #heatmap table { border-collapse: separate; border-spacing: 3px; font-size: 11px; }
  #heatmap th { color: var(--text-secondary); font-weight: 500; padding: 2px 4px; text-align: center; }
  #heatmap td { width: 24px; height: 22px; text-align: center; color: var(--text-primary); border-radius: 5px; }
  #heatmap .weekday-label { text-align: right; color: var(--text-secondary); padding-right: 8px; white-space: nowrap; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th, td { text-align: left; padding: 8px; border-bottom: 1px solid var(--divider); }
  th { color: var(--text-secondary); font-weight: 500; }
  .badge { padding: 3px 10px; border-radius: 999px; font-size: 12px; font-weight: 600; }
  .badge-connected { background: rgba(48,209,88,.15); color: var(--accent-green); }
  .badge-disconnected { background: rgba(255,59,48,.15); color: var(--accent-red); }
  input[type="date"], select {
    font-family: inherit;
    font-size: 13px;
    color: var(--text-primary);
    background: var(--pill-bg);
    border: 1px solid var(--glass-border);
    border-radius: 8px;
    padding: 6px 10px;
  }
  .tabs { display: inline-flex; gap: 2px; margin-bottom: 24px; padding: 3px; background: var(--pill-bg); border-radius: 12px; }
  .tab-btn, .range-btn {
    background: none;
    border: none;
    padding: 8px 16px;
    font-size: 13px;
    font-weight: 600;
    cursor: pointer;
    color: var(--text-secondary);
    border-radius: 9px;
    transition: background .15s var(--ease-out), color .15s var(--ease-out), transform .1s var(--ease-out);
  }
  .tab-btn.active, .range-btn.active { color: var(--text-primary); background: var(--glass-bg); box-shadow: 0 1px 3px rgba(0,0,0,.08); }
  /* Feedback no instante do clique (pointer-down), nao so no resultado —
     confirma na hora que a interface "ouviu" o toque. */
  .tab-btn:active, .range-btn:active { transform: scale(0.96); }
  .tab-panel { display: none; }
  .tab-panel.active {
    display: block;
    animation: fade-in .2s var(--ease-out);
  }
  @keyframes fade-in {
    from { opacity: 0; }
    to { opacity: 1; }
  }
  .tab-panel.active { display: block; }

  /* Aba Membros */
  /* Colunas estilo "mural": cada card tem a altura do proprio conteudo (antes, a
     grade esticava todos pra altura do maior da linha e um card pequeno ficava
     enorme e vazio). */
  .menu-grid { column-width: 320px; column-gap: 14px; }
  .menu-grid > .card, .menu-grid > .member-empty { break-inside: avoid; margin-bottom: 14px; }
  /* Comandos: colunas fixas (a ordem da esquerda pra direita nao depende da altura dos cartoes). */
  .menu-cols { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 14px; align-items: start; }
  .menu-col { display: flex; flex-direction: column; gap: 14px; min-width: 0; }
  .menu-title { font-size: 15px; font-weight: 700; color: var(--text-primary); margin-bottom: 12px; }
  .menu-item { padding: 8px 0; border-top: 1px solid rgba(60,60,67,.08); }
  .menu-item:first-of-type { border-top: none; }
  .menu-cmd { display: inline-block; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 13px; font-weight: 700; color: var(--accent-blue); background: rgba(0,122,255,.1); padding: 2px 8px; border-radius: 8px; }
  .menu-desc { font-size: 13px; color: var(--text-secondary); margin-top: 4px; }
  .menu-birthday { display: flex; gap: 10px; align-items: baseline; padding: 5px 8px; margin: 0 -8px; border-radius: 10px; font-size: 13px; color: var(--text-primary); }
  .menu-birthday { align-items: center; }
  .menu-birthday .avatar-mini, .menu-birthday .avatar-fallback { width: 30px; height: 30px; font-size: 11px; box-shadow: 0 0 0 2px #fff, 0 2px 6px rgba(0,0,0,.12); }
  .avatar-unknown { display: flex; align-items: center; justify-content: center; background: #c7c7cc; color: #fff; font-weight: 800; }
  .bday-name { display: flex; flex-direction: column; min-width: 0; }
  .bday-name small { font-size: 11px; font-weight: 500; color: var(--text-secondary); margin-top: 1px; }
  .menu-birthday .when { margin-left: auto; font-size: 11px; font-weight: 600; color: var(--text-secondary); white-space: nowrap; }
  .menu-birthday.past { opacity: .42; }
  .menu-birthday.next { background: linear-gradient(90deg, rgba(0,122,255,.16), rgba(175,82,222,.16)); font-weight: 700; padding-top: 8px; padding-bottom: 8px; }
  .menu-birthday.next .when { color: var(--accent-blue); }
  .menu-birthday.today { background: rgba(255,204,0,.28); font-weight: 800; padding-top: 8px; padding-bottom: 8px; }
  .menu-birthday.today .when { color: #b25e00; }
  .bday-next { border-radius: 16px; padding: 14px 16px; margin: 12px 0 4px; color: #fff; background: linear-gradient(135deg, #2F8BFF, #8F6BFF); box-shadow: 0 8px 22px rgba(80,100,255,.28); }
  .bday-next.is-today { background: linear-gradient(135deg, #ffb300, #ff7a00); box-shadow: 0 8px 22px rgba(255,140,0,.3); }
  .bday-next .lbl { font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: .05em; opacity: .85; }
  .bday-next .nm { font-size: 20px; font-weight: 800; margin-top: 2px; }
  .bday-next .dt { font-size: 13px; font-weight: 600; opacity: .92; margin-top: 2px; }
  /* ---- Aba Aniversarios: faixa dos proximos + resumo + grade dos 12 meses ---- */
  .bd-sec { font-size: 12px; font-weight: 800; letter-spacing: .06em; text-transform: uppercase; color: var(--text-secondary); margin: 4px 2px 12px; }
  .bd-hero { display: flex; gap: 14px; overflow-x: auto; scroll-snap-type: x proximity; padding: 4px 2px 18px; margin: 0 -2px 6px; }
  .bd-hcard { flex: 1 1 250px; min-width: 230px; scroll-snap-align: start; border-radius: 22px; padding: 18px 16px; background: var(--glass-bg); border: 1px solid var(--glass-border); box-shadow: var(--glass-shadow); display: flex; flex-direction: column; align-items: center; text-align: center; gap: 5px; }
  .bd-hcard.first { color: #fff; background: linear-gradient(135deg, #2F8BFF, #8F6BFF); box-shadow: 0 10px 28px rgba(80,100,255,.32); border-color: transparent; }
  .bd-hcard.first.is-today { background: linear-gradient(135deg, #ffb300, #ff7a00); box-shadow: 0 10px 28px rgba(255,140,0,.34); }
  .bd-hcard .avatar-mini, .bd-hcard .avatar-fallback { width: 76px; height: 76px; font-size: 28px; margin-bottom: 4px; box-shadow: 0 0 0 3px #fff, 0 8px 18px rgba(0,0,0,.18); }
  .bd-hname { font-size: 18px; font-weight: 800; letter-spacing: -.01em; line-height: 1.2; }
  .bd-hdate { font-size: 13px; font-weight: 600; opacity: .8; }
  .bd-pill { margin-top: 6px; font-size: 12px; font-weight: 800; padding: 4px 14px; border-radius: 999px; background: rgba(0,122,255,.12); color: var(--accent-blue); }
  .bd-hcard.first .bd-pill { background: rgba(255,255,255,.24); color: #fff; }
  .bd-overview { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 2fr); gap: 14px; margin-bottom: 20px; }
  .bd-stats { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; }
  .bd-stat, .bd-year { background: var(--glass-bg); border: 1px solid var(--glass-border); border-radius: 18px; box-shadow: var(--glass-shadow); }
  .bd-stat { padding: 16px 8px; text-align: center; display: flex; flex-direction: column; justify-content: center; }
  .bd-stat b { font-size: 26px; font-weight: 800; letter-spacing: -.02em; line-height: 1.1; }
  .bd-stat span { margin-top: 4px; font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: .04em; color: var(--text-secondary); }
  .bd-year { padding: 14px 16px 12px; }
  .bd-bars { display: grid; grid-template-columns: repeat(12, minmax(0, 1fr)); gap: 6px; align-items: end; height: 122px; }
  .bd-bar { display: flex; flex-direction: column; align-items: center; justify-content: flex-end; height: 100%; gap: 4px; cursor: pointer; }
  .bd-bar i { display: block; width: 100%; max-width: 36px; border-radius: 8px 8px 4px 4px; background: linear-gradient(180deg, var(--accent-blue), var(--accent-purple)); opacity: .7; transition: opacity .15s var(--ease-out), transform .15s var(--ease-out); }
  .bd-bar:hover i { opacity: 1; transform: translateY(-2px); }
  .bd-bar.current i { opacity: 1; box-shadow: 0 0 0 2px rgba(0,122,255,.35); }
  .bd-bar.zero i { background: var(--divider); opacity: 1; }
  .bd-bar em { font-style: normal; font-size: 11px; font-weight: 800; color: var(--text-primary); }
  .bd-bar small { font-size: 10px; font-weight: 700; text-transform: uppercase; color: var(--text-secondary); }
  .bd-bar.current small { color: var(--accent-blue); }
  .bd-grid { display: grid; gap: 14px; grid-template-columns: minmax(0, 1fr); grid-auto-rows: 1fr; }
  @media (min-width: 460px) { .bd-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
  @media (min-width: 700px) { .bd-grid { grid-template-columns: repeat(3, minmax(0, 1fr)); } }
  @media (min-width: 1000px) { .bd-grid { grid-template-columns: repeat(4, minmax(0, 1fr)); } }
  @media (min-width: 1400px) { .bd-grid { grid-template-columns: repeat(6, minmax(0, 1fr)); } }
  @media (max-width: 900px) { .bd-overview { grid-template-columns: minmax(0, 1fr); } }
  .bd-tile { padding: 18px 10px 8px; scroll-margin-top: 16px; display: flex; flex-direction: column; container-type: inline-size; }
  .bd-tile::after { content: ''; position: absolute; left: 0; right: 0; top: 0; height: 5px; background: linear-gradient(90deg, rgba(0,122,255,.55), rgba(175,82,222,.55)); }
  .bd-tile.past-month::after { background: linear-gradient(90deg, rgba(60,60,67,.22), rgba(60,60,67,.22)); }
  .bd-tile.current::after { height: 7px; background: linear-gradient(90deg, #2F8BFF, #8F6BFF); }
  .bd-tile.current { box-shadow: 0 0 0 2px var(--accent-blue), var(--glass-shadow); }
  .bd-tile.empty { opacity: .6; }
  .bd-th { display: flex; align-items: center; justify-content: space-between; margin: 0 6px 8px; }
  .bd-th b { font-size: 16px; font-weight: 800; letter-spacing: -.01em; }
  .bd-th b em { font-style: normal; margin-left: 8px; font-size: 10px; font-weight: 800; text-transform: uppercase; letter-spacing: .05em; color: var(--accent-blue); }
  .bd-count { font-size: 12px; font-weight: 800; padding: 2px 10px; border-radius: 999px; background: var(--pill-bg); }
  .bd-emptymsg { font-size: 13px; color: var(--text-secondary); flex: 1; display: flex; align-items: center; justify-content: center; padding: 10px 6px 18px; text-align: center; }
  .bd-person { display: flex; align-items: center; gap: 8px; padding: 4px 4px; border-radius: 12px; }
  .bd-person + .bd-person { margin-top: 2px; }
  .bd-person .avatar-mini, .bd-person .avatar-fallback { width: 30px; height: 30px; font-size: 11px; }
  .bd-day { width: 34px; height: 34px; border-radius: 12px; display: flex; flex-direction: column; align-items: center; justify-content: center; background: rgba(0,122,255,.10); color: var(--accent-blue); font-weight: 800; font-size: 16px; line-height: 1; flex-shrink: 0; }
  .bd-day small { font-size: 7.5px; font-weight: 800; text-transform: uppercase; margin-top: 2px; letter-spacing: .03em; }
  .bd-who { flex: 1; min-width: 0; display: flex; flex-direction: column; }
  .bd-who b { font-size: 13px; font-weight: 700; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .bd-who small { font-size: 11px; color: var(--text-secondary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .bd-when { font-size: 10.5px; font-weight: 700; color: var(--text-secondary); white-space: nowrap; }
  /* cartoes estreitos (6 colunas): some o texto secundario e deixa so o essencial */
  @container (max-width: 215px) { .bd-who small { display: none; } .bd-when { display: none; } .bd-person.today .bd-when, .bd-person.next .bd-when { display: block; } }
  .bd-person.past { opacity: .72; }
  .bd-person.next { background: linear-gradient(90deg, rgba(0,122,255,.14), rgba(175,82,222,.14)); }
  .bd-person.next .bd-when { color: var(--accent-blue); }
  .bd-person.today { background: rgba(255,204,0,.28); }
  .bd-person.today .bd-day { background: #ffb300; color: #fff; }
  .bd-person.today .bd-when { color: #b25e00; }
  .menu-date { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; font-weight: 700; color: var(--text-secondary); min-width: 38px; }
  .admin-only { display: none !important; }
  body.is-admin .admin-only { display: revert !important; }
  .danger-btn, .action-btn { font-family: inherit; font-size: 13px; font-weight: 600; padding: 8px 14px; border-radius: 12px; border: 1px solid rgba(60,60,67,.14); background: rgba(255,255,255,.7); color: var(--text-primary); cursor: pointer; }
  .danger-btn { color: #d70015; border-color: rgba(215,0,21,.25); }
  .danger-btn:active, .action-btn:active { transform: scale(0.96); }
  .chip-del { border: none; background: none; color: #d70015; font-size: 14px; font-weight: 700; padding: 0 0 0 6px; cursor: pointer; }
  .log-box { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; line-height: 1.5; color: var(--text-primary); background: rgba(255,255,255,.55); border-radius: 12px; padding: 12px; max-height: 360px; overflow: auto; white-space: pre-wrap; word-break: break-all; margin-top: 12px; }
  .ev-label { display: block; font-size: 12px; font-weight: 700; color: var(--text-secondary); margin: 10px 0 4px; text-transform: uppercase; letter-spacing: .03em; }
  .ev-input { max-width: none !important; width: 100%; margin-bottom: 0 !important; box-sizing: border-box; }
  .rsvp-row { display: flex; gap: 8px; margin-top: 14px; }
  .rsvp-btn { flex: 1; font-family: inherit; font-size: 14px; font-weight: 700; padding: 10px 12px; border-radius: 12px; border: 1px solid rgba(60,60,67,.14); background: rgba(255,255,255,.7); color: var(--text-primary); cursor: pointer; }
  .rsvp-btn:active { transform: scale(0.97); }
  .rsvp-btn.on-going { background: #34c759; border-color: #34c759; color: #fff; }
  .rsvp-btn.on-not { background: #ff3b30; border-color: #ff3b30; color: #fff; }
  .people-list { font-size: 13px; color: var(--text-primary); margin-top: 6px; }
  .bday-row { display: flex; align-items: center; gap: 10px; padding: 8px 0; border-top: 1px solid rgba(60,60,67,.08); flex-wrap: wrap; }
  .bday-row:first-child { border-top: none; }
  .bday-row .who { flex: 1; min-width: 150px; font-size: 14px; font-weight: 600; }
  .bday-row .who small { display: block; font-size: 11px; font-weight: 500; color: var(--text-secondary); }
  .bday-row select { font-family: inherit; font-size: 13px; padding: 7px 8px; border-radius: 10px; border: 1px solid rgba(60,60,67,.18); background: rgba(255,255,255,.8); max-width: 100%; }
  .bday-row .tag { font-size: 11px; font-weight: 700; padding: 2px 8px; border-radius: 999px; }
  .tag-manual { background: rgba(0,122,255,.14); color: var(--accent-blue); }
  .tag-auto { background: rgba(52,199,89,.16); color: #1f8f3d; }
  .tag-none { background: rgba(255,59,48,.12); color: #d70015; }
  .bk-row { display: grid; grid-template-columns: 92px 120px minmax(0, 1fr) minmax(0, 1fr); gap: 4px 14px; align-items: center; padding: 11px 0; border-top: 1px solid var(--divider); font-size: 13px; }
  .bk-row:first-child { border-top: none; }
  .bk-day b { font-size: 15px; } .bk-day small { color: var(--text-secondary); font-weight: 600; }
  .bk-tag { justify-self: start; font-size: 12px; font-weight: 700; padding: 3px 10px; border-radius: 999px; white-space: nowrap; }
  .bk-ok { background: rgba(52,199,89,.16); color: #1a7a34; }
  .bk-so_vm { background: rgba(255,149,0,.18); color: #9a5200; }
  .bk-sem_copia { background: rgba(255,59,48,.12); color: #d70015; }
  .bk-aguardando, .bk-desconhecido { background: rgba(118,118,128,.14); color: var(--text-secondary); }
  .bk-err { grid-column: 3 / -1; font-size: 12px; color: var(--text-secondary); overflow-wrap: anywhere; }
  @media (max-width: 640px) { .bk-row { grid-template-columns: minmax(0, 1fr) auto; } .bk-tag { justify-self: end; } .bk-row > .bk-place, .bk-err { grid-column: 1 / -1; } }
  .menu-chips { display: flex; flex-wrap: wrap; gap: 6px; }
  .ver-item { display: flex; gap: 14px; align-items: flex-start; padding: 14px 16px; margin-bottom: 10px; border-radius: 16px; background: var(--glass-bg); border: 1px solid var(--glass-border); }
  .ver-num { flex: none; min-width: 52px; text-align: center; font-size: 13px; font-weight: 800; color: var(--accent-blue); background: rgba(0,122,255,.1); border-radius: 999px; padding: 4px 10px; }
  .ver-title { font-size: 15px; font-weight: 700; color: var(--text-primary); }
  .ver-desc { font-size: 13px; color: var(--text-secondary); margin-top: 2px; }
  .ver-meta { font-size: 12px; color: var(--text-secondary); margin-top: 6px; }
  .ver-meta a { color: var(--accent-blue); text-decoration: none; font-weight: 600; }
  .ver-live { display: inline-block; margin-left: 8px; font-size: 11px; font-weight: 800; color: #fff; background: var(--accent-green); border-radius: 999px; padding: 2px 8px; vertical-align: middle; }
  .prof-head { display: flex; align-items: center; gap: 16px; margin-bottom: 18px; flex-wrap: wrap; }
  .prof-head img, .prof-head .avatar-fallback { width: 72px; height: 72px; border-radius: 50%; object-fit: cover; font-size: 26px; box-shadow: 0 0 0 3px #fff, 0 6px 16px rgba(0,0,0,.14); }
  .prof-name { font-size: 24px; font-weight: 800; color: var(--text-primary); }
  .prof-badge { display: inline-block; margin-top: 4px; font-size: 12px; font-weight: 800; color: #2b0f5e; background: linear-gradient(90deg, #ffd166, #ff8fb8); border-radius: 999px; padding: 3px 12px; }
  .prof-bars { display: flex; align-items: flex-end; gap: 3px; height: 90px; }
  .prof-bars div { flex: 1; background: var(--accent-blue); opacity: .85; border-radius: 3px 3px 0 0; min-height: 2px; }
  .prof-wrapped { max-width: 340px; width: 100%; border-radius: 22px; box-shadow: 0 10px 30px rgba(0,0,0,.18); display: block; }
  .wc-box { position: relative; width: 100%; height: 480px; overflow: hidden; }
  .wc-word { position: absolute; line-height: 1; white-space: nowrap; font-weight: 800; letter-spacing: -.02em; cursor: default; transition: transform .15s var(--ease-out); }
  .wc-word:hover { transform: scale(1.08); }
  .wc-empty { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; font-size: 14px; color: var(--text-secondary); }
  .member-search { width: 100%; max-width: 320px; font-size: 14px; font-family: inherit; padding: 10px 14px; border-radius: 12px; border: 1px solid rgba(60,60,67,.14); background: rgba(255,255,255,.7); color: var(--text-primary); outline: none; margin-bottom: 20px; transition: border-color .15s var(--ease-out), box-shadow .15s var(--ease-out); }
  .member-search:focus { border-color: var(--accent-blue); box-shadow: 0 0 0 4px rgba(0,122,255,.14); }
  .member-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 14px; }
  /* Sem backdrop-filter aqui de proposito — com muitos membros na grade,
     um blur POR CARD (dezenas de camadas desfocadas ao mesmo tempo) deixa a
     aba muito pesada pra renderizar. Fundo solido simula o "vidro" sem esse
     custo, que so vale a pena quando tem 1-2 elementos na tela (ex: modal). */
  .member-card {
    cursor: pointer; display: flex; align-items: center; gap: 12px;
    background: rgba(255,255,255,.72);
    border: 1px solid var(--glass-border); border-radius: var(--radius-lg); box-shadow: 0 4px 16px rgba(31,41,55,.08);
    padding: 14px; transition: transform .15s var(--ease-out), box-shadow .15s var(--ease-out), background .15s var(--ease-out);
  }
  .member-card:hover { background: rgba(255,255,255,.88); transform: translateY(-2px); box-shadow: 0 12px 30px rgba(31,41,55,.14); }
  .is-admin .member-card .avatar-mini, .is-admin .member-card .avatar-fallback, .is-admin .modal-header .avatar-mini, .is-admin .modal-header .avatar-fallback { cursor: pointer; transition: transform .15s var(--ease-out); }
  .is-admin .member-card .avatar-mini:hover, .is-admin .member-card .avatar-fallback:hover { transform: scale(1.12); }
  .photo-menu { max-width: 340px !important; padding: 22px !important; }
  .photo-menu-btn { display: block; width: 100%; text-align: center; margin-top: 8px; box-sizing: border-box; padding: 12px; font-size: 14px; cursor: pointer; }
  .photo-menu .photo-remove { color: #d70015; border-color: rgba(215,0,21,.25); }
  .member-card:active { transform: scale(0.98); }
  .member-card .avatar-mini, .member-card .avatar-fallback { width: 44px; height: 44px; font-size: 15px; }
  .member-card-name { font-size: 14px; font-weight: 700; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .member-card-sub { font-size: 12px; color: var(--text-secondary); margin-top: 1px; }
  .member-empty { color: var(--text-secondary); font-size: 13px; padding: 20px 0; }

  /* Modal de detalhes do membro */
  /* "body > :not(.blob)" (acima) tambem bate nesse elemento (e filho direto
     do body, adicionado via appendChild) com a MESMA especificidade — "body
     > .modal-overlay" empata nisso e, vindo depois no arquivo, vence. */
  body > .modal-overlay { position: fixed; inset: 0; z-index: 50; background: rgba(20,20,25,.32); display: flex; align-items: center; justify-content: center; padding: 20px; animation: fade-in .15s var(--ease-out); }
  .modal-card {
    width: 100%; max-width: 980px; max-height: 92vh; overflow-y: auto; box-sizing: border-box;
    background: rgba(255,255,255,.82); backdrop-filter: blur(32px) saturate(180%); -webkit-backdrop-filter: blur(32px) saturate(180%);
    border: 1px solid var(--glass-border); border-radius: 22px; box-shadow: 0 24px 64px rgba(31,41,55,.28), inset 0 1px 0 rgba(255,255,255,.8);
    padding: 32px; animation: fade-up .25s var(--ease-out);
  }
  .modal-close { float: right; width: 28px; height: 28px; border-radius: 50%; border: none; cursor: pointer; background: rgba(118,118,128,.14); color: var(--text-secondary); font-size: 14px; font-weight: 700; line-height: 28px; text-align: center; }
  .modal-header { display: flex; align-items: center; gap: 14px; margin-bottom: 20px; clear: both; }
  .modal-header .avatar-mini, .modal-header .avatar-fallback { width: 76px; height: 76px; font-size: 26px; box-shadow: 0 6px 16px rgba(0,0,0,.12); }
  .modal-header-name { font-size: 24px; font-weight: 800; letter-spacing: -.01em; }
  .modal-header-sub { font-size: 12.5px; color: var(--text-secondary); margin-top: 2px; }
  .modal-section-label { font-size: 12px; font-weight: 700; color: var(--text-secondary); margin-bottom: 8px; text-transform: uppercase; letter-spacing: .04em; }
  .modal-totals { display: grid; grid-template-columns: repeat(3, minmax(0,1fr)); gap: 10px; margin-bottom: 18px; }
  .modal-totals > div { background: rgba(255,255,255,.6); border: 1px solid var(--glass-border); border-radius: 14px; padding: 12px; }
  .modal-totals .n { font-size: 28px; font-weight: 800; margin-top: 2px; }
  .podium-row { display: flex; gap: 10px; margin-bottom: 20px; }
  .podium-chip { flex: 1; display: flex; align-items: center; gap: 8px; border-radius: 12px; padding: 10px 12px; }
  .podium-chip .medal { width: 22px; height: 22px; border-radius: 50%; color: #fff; font-size: 11px; font-weight: 800; display: flex; align-items: center; justify-content: center; flex-shrink: 0; }
  .podium-chip .n { font-size: 18px; font-weight: 800; }
  .podium-gold { background: rgba(255,214,0,.14); } .podium-gold .medal { background: #e8b400; }
  .podium-silver { background: rgba(142,142,147,.14); } .podium-silver .medal { background: #9a9ca0; }
  .podium-bronze { background: rgba(205,127,50,.14); } .podium-bronze .medal { background: #c97a3d; }
  .mini-heatmap-scroll { overflow-x: auto; margin-bottom: 12px; padding-bottom: 4px; }
  .mini-heatmap { display: flex; flex-direction: column; gap: 3px; min-width: 700px; }
  .mini-heatmap-row { display: flex; align-items: center; gap: 6px; }
  .mini-heatmap-row .wd { width: 34px; font-size: 12px; font-weight: 600; color: var(--text-secondary); flex-shrink: 0; }
  .mini-heatmap-row .tot { width: 40px; text-align: right; font-size: 12px; font-weight: 700; color: var(--text-primary); flex-shrink: 0; }
  .mini-heatmap-row.head .wd, .mini-heatmap-row.head .tot { height: auto; }
  .mini-heatmap-cells { display: flex; gap: 2px; flex: 1; }
  .mini-heatmap-cells > div { flex: 1; min-width: 0; height: 30px; border-radius: 5px; display: flex; align-items: center; justify-content: center; font-size: 11px; font-weight: 700; color: var(--text-primary); font-variant-numeric: tabular-nums; }
  .mini-heatmap-cells > div.hot { color: #fff; }
  .mini-heatmap-row.head .mini-heatmap-cells > div { height: auto; font-size: 10px; font-weight: 600; color: var(--text-secondary); }
  .modal-peaks { display: flex; gap: 18px; margin-bottom: 22px; font-size: 14px; color: var(--text-secondary); }
  .modal-peaks b { color: var(--text-primary); }
  .trend-sparkline { display: flex; align-items: flex-end; gap: 4px; background: rgba(255,255,255,.5); border-radius: 10px; padding: 10px 8px 6px; box-sizing: border-box; }
  .trend-nav { display: flex; align-items: center; gap: 8px; margin-bottom: 8px; }
  .trend-nav .modal-section-label { flex: 1; margin-bottom: 0; text-align: center; }
  .trend-nav-btn { width: 28px; height: 28px; border-radius: 50%; border: none; background: rgba(255,255,255,.7); color: var(--text-primary); font-size: 18px; line-height: 1; cursor: pointer; display: flex; align-items: center; justify-content: center; }
  .trend-nav-btn:hover:not(:disabled) { background: #fff; }
  .trend-nav-btn:disabled { opacity: .3; cursor: default; }
  .trend-bar { flex: 1; display: flex; flex-direction: column; align-items: center; gap: 3px; }
  .trend-bar .n { font-size: 12px; font-weight: 700; color: var(--text-secondary); }
  .trend-bar .bar { width: 100%; min-height: 2px; border-radius: 3px; background: linear-gradient(180deg, var(--accent-blue), var(--accent-purple)); }
  .trend-bar .d { font-size: 11px; color: var(--text-secondary); white-space: nowrap; }
</style>
</head>
<body>
  <div class="blob blob-1"></div>
  <div class="blob blob-2"></div>
  <div class="glass topbar">
    <div class="brand">
      <img src="/bot-photo.png" alt="Bothierry" class="brand-photo" />
      <div>
        <div class="eyebrow">Painel</div>
        <h1>Bothierry</h1>
      </div>
    </div>

    <div class="tabs" style="margin-bottom:0;">
      <button class="tab-btn active" data-tab="overview">Visão geral</button>
      <button class="tab-btn" data-tab="activity">Atividade</button>
      <button class="tab-btn" data-tab="cloud">Nuvem</button>
      <button class="tab-btn" data-tab="members">Membros</button>
      <button class="tab-btn" data-tab="profiles">Perfis</button>
      <button class="tab-btn" data-tab="birthdays">Aniversários</button>
      <button class="tab-btn" data-tab="menu">Comandos</button>
      <button class="tab-btn" data-tab="events">Eventos</button>
      <button class="tab-btn" data-tab="system">Sistema</button>
      <button class="tab-btn" data-tab="server">Servidor</button>
      <button class="tab-btn admin-only" data-tab="usage">Consumo</button>
      <button class="tab-btn admin-only" data-tab="agent">Agente</button>
      <button class="tab-btn admin-only" data-tab="backup">Backup</button>
      <button class="tab-btn admin-only" data-tab="versions">Versões</button>
    </div>

    <div class="header-status">
      <div class="live-pill"><span class="live-dot" id="headerLiveDot"></span><span id="headerLiveLabel">Online agora</span></div>
      <a href="/logout" class="logout-link" title="Sair">Sair</a>
    </div>
  </div>

  <div id="tab-overview" class="tab-panel active">
  <div class="sub">Status do bot agora e volume de mensagens de hoje · atualiza a cada 5s</div>

  <div class="charts">
    <div class="chart-box">
      <div style="display:flex; align-items:center; justify-content:space-between; margin-bottom:12px; flex-wrap:wrap; gap:8px;">
        <div class="section-head" style="margin-bottom:0;">
          <div class="title">Mensagens por Hora</div>
          <span class="label subtitle">Visão hora a hora, mostrando no topo o usuário que mais enviou mensagens no período</span>
        </div>
        <div style="display:flex; align-items:center; gap:6px;">
          <label for="chartDate" class="label">Data:</label>
          <input type="date" id="chartDate" />
        </div>
      </div>
      <div class="chart-scroll">
        <div class="chart-scroll-inner">
          <div id="hourChampions" class="hour-champions"></div>
          <canvas id="messagesChart" height="80"></canvas>
        </div>
      </div>
    </div>
  </div>

  <div class="charts">
    <div class="chart-box">
      <div style="display:flex; align-items:center; justify-content:space-between; margin-bottom:12px; flex-wrap:wrap; gap:8px;">
        <div>
          <div class="title">Ranking</div>
          <span class="label subtitle" id="rankingSubtitle">Dia: — · Total de mensagens: —</span>
        </div>
        <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
          <div class="tabs" id="rankingToggle" style="margin-bottom:0;">
            <button class="range-btn active" data-range="expediente">Expediente (08h-18h)</button>
            <button class="range-btn" data-range="completo">Dia completo</button>
          </div>
          <input type="date" id="rankingDate" />
        </div>
      </div>
      <div id="rankingList" class="ranking-list"></div>
    </div>
  </div>
  </div>

  <div id="tab-activity" class="tab-panel">
  <div class="sub">Quem está mais ativo no grupo e em que horários · atualiza a cada 5s</div>

  <div class="charts">
    <div class="chart-box">
      <div style="display:flex; align-items:center; justify-content:space-between; margin-bottom:12px; flex-wrap:wrap; gap:8px;">
        <div>
          <div class="title">Tendência de mensagens por pessoa</div>
          <div class="label subtitle">Top participantes do período — mensagens por dia</div>
        </div>
        <div style="display:flex; align-items:center; gap:6px;">
          <label for="trendDays" class="label">Período:</label>
          <select id="trendDays">
            <option value="7">Últimos 7 dias</option>
            <option value="14" selected>Últimos 14 dias</option>
            <option value="30">Últimos 30 dias</option>
          </select>
        </div>
      </div>
      <canvas id="trendChart" height="90"></canvas>
    </div>
  </div>

  <div class="charts">
    <div class="chart-box">
      <div class="section-head">
        <div class="title">Mapa de calor — horário de pico</div>
        <span class="label subtitle">Mensagens por dia da semana x hora, em todo o histórico do grupo</span>
      </div>
      <div id="heatmap" style="overflow-x:auto;"></div>
    </div>
  </div>
  </div>

  <div id="tab-cloud" class="tab-panel">
  <div class="sub">As palavras mais faladas no grupo no dia · quanto maior a palavra, mais vezes ela apareceu</div>
  <div class="chart-box">
    <div style="display:flex; align-items:center; justify-content:space-between; margin-bottom:12px; flex-wrap:wrap; gap:8px;">
      <div>
        <div class="title">Nuvem de palavras</div>
        <span class="label subtitle" id="cloudSubtitle">Dia: — · Mensagens: —</span>
      </div>
      <input type="date" id="cloudDate" />
    </div>
    <div id="cloudBox" class="wc-box"></div>
  </div>
  </div>

  <div id="tab-members" class="tab-panel">
  <div class="sub">Todas as pessoas do grupo, em ordem de mensagens hoje (quem não falou fica por último) · clique em alguém pra ver os detalhes</div>
  <div style="display:flex; gap:10px; align-items:flex-start; flex-wrap:wrap;">
    <input type="text" id="memberSearch" class="member-search" placeholder="Buscar por nome..." />
    <button class="action-btn admin-only" id="addPersonBtn">➕ Adicionar pessoa</button>
  </div>
  <div id="memberGrid" class="member-grid"></div>
  </div>

  <div id="tab-profiles" class="tab-panel">
  <div class="sub">A página de cada membro: números do ano, histórico, palavras favoritas e o Wrapped</div>
  <select id="profileSelect" class="member-search" style="max-width:320px;"><option value="">Escolha uma pessoa…</option></select>
  <div id="profileBody"></div>
  </div>

  <div id="tab-birthdays" class="tab-panel">
  <div class="sub">Quem faz aniversário e quando · o bot avisa às 9h no dia, com o cartão e a foto no grupo</div>
  <input type="text" id="bdaySearch" class="member-search" placeholder="Buscar aniversariante..." />
  <div id="bdayHero"></div>
  <div id="bdayOverview"></div>
  <div id="bdayList"></div>
  <div class="chart-box admin-only" style="margin-top:16px;">
    <div class="section-head">Aniversariantes</div>
    <div class="menu-desc" style="margin:0 0 12px;">Escolha qual membro é cada aniversariante (o nome e a foto do membro saem no cartão e na lista). "Automático" usa o nome (só quando bate com uma pessoa só). Para trocar uma foto, toque nela na aba Membros.</div>
    <div id="bdayLinks">Carregando...</div>
  </div>
  </div>

  <div id="tab-menu" class="tab-panel">
  <div class="sub">Todos os comandos do bot · mande no grupo começando com ! (ou /)</div>
  <input type="text" id="menuSearch" class="member-search" placeholder="Buscar comando..." />
  <div id="menuGrid" class="menu-cols"></div>
  </div>

  <div id="tab-events" class="tab-panel">
  <div class="sub" id="eventsSub">Próximos eventos do grupo</div>
  <button class="action-btn" id="newEventBtn" style="margin-bottom:16px;">➕ Criar evento</button>
  <div id="eventsGrid" class="menu-grid"></div>
  </div>

  <div id="tab-system" class="tab-panel">
  <div class="sub">Saúde técnica do bot — use pra investigar quando algo der errado · atualiza a cada 5s</div>

  <div id="qrCard" class="chart-box" style="display:none; margin-bottom:20px;">
    <div class="title">WhatsApp desconectado: leia o QR</div>
    <span class="label subtitle">No celular do bot: WhatsApp → Configurações → Aparelhos conectados → Conectar um aparelho. O QR troca a cada ~20 segundos.</span>
    <div id="qrBox" style="margin-top:16px; max-width:340px;"></div>
  </div>

  <div class="cards">
    <div class="card"><div class="label"><span class="dot" style="--dot-color:var(--accent-green)"></span>Status agora</div><div class="value" id="status">—</div></div>
    <div class="card"><div class="label"><span class="dot" style="--dot-color:var(--accent-blue)"></span>Uptime (24h)</div><div class="value" id="uptime">—</div></div>
    <div class="card"><div class="label"><span class="dot" style="--dot-color:var(--accent-orange)"></span>Quedas (24h)</div><div class="value" id="disconnects">—</div></div>
    <div class="card"><div class="label"><span class="dot" style="--dot-color:var(--accent-purple)"></span>Mensagens (última hora)</div><div class="value" id="messages">—</div></div>
    <div class="card"><div class="label"><span class="dot" style="--dot-color:#8e8e93"></span>Memória (RSS)</div><div class="value" id="memory">—</div></div>
  </div>

  <div class="grid2">
    <div class="chart-box">
      <div class="section-head">
        <div class="title">Eventos de conexão recentes</div>
        <span class="label subtitle">Últimas quedas e reconexões do bot com o WhatsApp</span>
      </div>
      <div id="eventsList" class="events-list"></div>
    </div>

    <div class="chart-box">
      <div class="section-head">
        <div class="title">Erros recentes</div>
        <span class="label subtitle">Mensagens de erro registradas pelo bot</span>
      </div>
      <table>
        <thead><tr><th>Quando</th><th>Mensagem</th></tr></thead>
        <tbody id="errorsBody"></tbody>
      </table>
    </div>
  </div>

  <div class="grid2">
    <div class="chart-box">
      <div class="section-head">
        <div class="title">Comandos mais usados</div>
        <span class="label subtitle">Comandos mais executados pelo grupo nas últimas 24h</span>
      </div>
      <table>
        <thead><tr><th>Comando</th><th>Vezes</th></tr></thead>
        <tbody id="commandsBody"></tbody>
      </table>
    </div>

    <div class="chart-box">
      <div class="section-head">
        <div class="title">Última execução dos crons</div>
        <span class="label subtitle">Quando cada tarefa agendada rodou pela última vez</span>
      </div>
      <table>
        <thead><tr><th>Tarefa</th><th>Última vez</th></tr></thead>
        <tbody id="cronsBody"></tbody>
      </table>
    </div>
  </div>
  <div class="chart-box admin-only" style="margin-top:16px;">
    <div class="section-head">Ações</div>
    <div style="display:flex; gap:10px; flex-wrap:wrap; align-items:center;">
      <button class="danger-btn" id="restartBtn">Reiniciar bot</button>
      <span class="menu-desc" id="actionMsg" style="margin:0;"></span>
    </div>
    <div style="display:flex; gap:10px; flex-wrap:wrap; align-items:center; margin-top:18px;">
      <div class="section-head" style="margin:0;">Logs</div>
      <select id="logKind"><option value="out">Saída</option><option value="error">Erros</option></select>
      <button class="action-btn" id="logRefresh">Atualizar</button>
    </div>
    <div class="log-box" id="logBox">Clique em Atualizar.</div>
  </div>
  </div>

  <div id="tab-usage" class="tab-panel">
  <div class="sub" id="usageSub">Consumo da OpenAI pelo bot · só o root vê esta aba</div>
  <div id="usageBudget" class="chart-box" style="display:none; margin-bottom:20px;"></div>
  <div class="cards" id="usageCards"></div>
  <div class="chart-box" style="margin-bottom:20px;">
    <div class="title">Custo por dia (últimos 30 dias, US$ estimado)</div>
    <div id="usageBars" style="margin-top:14px;"></div>
  </div>
  <div class="charts">
    <div class="chart-box"><div class="title">Por funcionalidade (30 dias)</div><div id="usageByFeature" style="margin-top:10px;"></div></div>
    <div class="chart-box"><div class="title">Por modelo (30 dias)</div><div id="usageByModel" style="margin-top:10px;"></div></div>
  </div>
  <div class="sub" style="margin-top:16px;">Valores <b>estimados</b> a partir dos tokens que o bot registrou desde que esta aba existe, com a tabela de preços do código (<code>src/usage.js</code>). O valor oficial está em platform.openai.com → Usage.</div>
  </div>

  <div id="tab-agent" class="tab-panel">
  <div class="sub" id="agentSub">O que o agente de IA fez em cada pergunta (passos, funções consultadas, custo) · só o root vê esta aba</div>
  <div class="chart-box" style="margin-bottom:20px;">
    <div class="title">Fila de respostas</div>
    <div class="ver-desc">Cada pergunta ao bot entra numa fila: no máximo 3 ao mesmo tempo, em ordem, e a resposta é reenviada se o WhatsApp cair.</div>
    <div class="cards" id="queueCards" style="margin-top:12px;"></div>
    <div id="queueRecent"></div>
  </div>
  <div class="cards" id="agentCards"></div>
  <div class="charts">
    <div class="chart-box"><div class="title">Funções mais usadas (30 dias)</div><div id="agentTools" style="margin-top:10px;"></div></div>
    <div class="chart-box"><div class="title">Como as perguntas terminaram (30 dias)</div><div id="agentOutcomes" style="margin-top:10px;"></div></div>
  </div>
  <div class="chart-box" style="margin-top:20px;">
    <div class="title">Últimas perguntas</div>
    <div id="agentRecent" style="margin-top:10px;"></div>
  </div>
  </div>

  <div id="tab-backup" class="tab-panel">
  <div class="sub" id="backupSub">Backup de todo dia às 03h40 · só o root vê esta aba</div>
  <div class="cards" id="backupCards"></div>
  <div class="chart-box">
    <div class="title">Dia a dia</div>
    <div class="ver-desc" id="backupNote"></div>
    <div id="backupDays" style="margin-top:10px;"></div>
  </div>
  </div>

  <div id="tab-versions" class="tab-panel">
  <div class="sub">Histórico do que foi implementado, um item por PR mergeado · só o root vê esta aba</div>
  <div id="versionsList"></div>
  </div>

  <div id="tab-server" class="tab-panel">
  <div class="sub">Uso de recursos da máquina (VM) onde o bot roda · atualiza a cada 5s</div>

  <div class="cards">
    <div class="card"><div class="label"><span class="dot" style="--dot-color:var(--accent-blue)"></span>CPU</div><div class="value" id="cpuPercent">—</div></div>
    <div class="card"><div class="label"><span class="dot" style="--dot-color:var(--accent-green)"></span>Memória</div><div class="value" id="memPercent">—</div></div>
    <div class="card"><div class="label"><span class="dot" style="--dot-color:var(--accent-purple)"></span>Armazenamento</div><div class="value" id="diskPercent">—</div></div>
    <div class="card"><div class="label"><span class="dot" style="--dot-color:#8e8e93"></span>Núcleos de CPU</div><div class="value" id="cpuCores">—</div></div>
  </div>

  <div class="charts">
    <div class="chart-box">
      <div style="display:flex; align-items:center; justify-content:space-between; margin-bottom:12px; flex-wrap:wrap; gap:8px;">
        <div>
          <div class="title">Histórico de uso</div>
          <div class="label subtitle">CPU e memória ao longo do tempo</div>
        </div>
        <div style="display:flex; align-items:center; gap:6px;">
          <label for="systemHistoryHours" class="label">Período:</label>
          <select id="systemHistoryHours">
            <option value="6">Últimas 6h</option>
            <option value="24" selected>Últimas 24h</option>
            <option value="168">Últimos 7 dias</option>
          </select>
        </div>
      </div>
      <canvas id="systemHistoryChart" height="80"></canvas>
    </div>
  </div>
  </div>

<script>
document.querySelectorAll('.tabs:not(#rankingToggle) > .tab-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tabs:not(#rankingToggle) > .tab-btn').forEach((b) => b.classList.remove('active'));
    document.querySelectorAll('.tab-panel').forEach((p) => p.classList.remove('active'));
    btn.classList.add('active');
    btn.scrollIntoView({ inline: 'center', block: 'nearest', behavior: 'smooth' }); // mantem a aba escolhida a vista na barra que rola
    document.getElementById('tab-' + btn.dataset.tab).classList.add('active');
    // Chart.js mede o canvas no momento em que ele e criado — se a aba
    // "Atividade" nunca tiver sido aberta antes, o canvas do trendChart
    // nasce com largura 0 (container escondido). Um resize() ao abrir a
    // aba corrige isso, recalculando o tamanho com o container ja visivel.
    if (btn.dataset.tab === 'activity' && trendChart) trendChart.resize();
    if (btn.dataset.tab === 'server' && systemHistoryChart) systemHistoryChart.resize();
    if (btn.dataset.tab === 'cloud') loadCloud();
    if (btn.dataset.tab === 'versions') loadVersions();
    if (btn.dataset.tab === 'backup') loadBackup();
    if (btn.dataset.tab === 'usage') loadUsage();
    if (btn.dataset.tab === 'agent') loadAgent();
    if (btn.dataset.tab === 'members') loadMembers();
    if (btn.dataset.tab === 'profiles') loadProfilesList();
    if (btn.dataset.tab === 'menu') loadMenu();
    if (btn.dataset.tab === 'birthdays') loadBirthdaysTab();
    if (btn.dataset.tab === 'events') loadEvents();
  });
});
let chart;

function fmtTime(ts) {
  return new Date(ts).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit', second: '2-digit', day: '2-digit', month: '2-digit' });
}

function todayBR() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date());
}

// Plugin custom do Chart.js — desenha, acima de cada barra que teve
// mensagem, a foto (ou iniciais, se nao tiver foto) e o primeiro nome de
// quem mais mandou mensagem naquela hora. O datalabels (numero) so faz
// texto, por isso isso aqui e um plugin a parte, desenhando direto no
// canvas via drawImage/arc.
// So o numero, perto do topo de cada barra — a foto/coroa/nome de quem mais
// mandou mensagem naquela hora NAO fica mais desenhada no canvas (ficava
// "flutuando" por cima do grafico); agora e uma fileira HTML de verdade,
// ACIMA do grafico inteiro (ver renderHourChampions / .hour-champions).
const HOUR_LABEL_GAP = 14;

// Posiciona cada .hour-champion exatamente em cima do centro da barra
// correspondente, usando a coordenada x real que o Chart.js calculou — nao
// uma estimativa de largura fixa, que desalinha quando o grafico redimensiona
// ou quando o eixo Y muda de largura (numeros com mais digitos etc).
function positionHourChampions(chartInstance) {
  const meta = chartInstance.getDatasetMeta(0);
  const container = document.getElementById('hourChampions');
  const cells = container.querySelectorAll('.hour-champion');
  meta.data.forEach((bar, i) => {
    const cell = cells[i];
    if (!cell) return;
    const { x } = bar.getProps(['x'], true);
    cell.style.left = x + 'px';
  });
}

const topSenderAvatarsPlugin = {
  id: 'topSenderAvatars',
  afterDatasetsDraw(chartInstance) {
    const meta = chartInstance.getDatasetMeta(0);
    const ctx = chartInstance.ctx;
    const counts = chartInstance.data.datasets[0].data;

    meta.data.forEach((bar, i) => {
      const count = counts[i];
      if (!count) return;
      const { x, y } = bar.getProps(['x', 'y'], true);
      ctx.save();
      ctx.font = '700 12px -apple-system, BlinkMacSystemFont, sans-serif';
      ctx.fillStyle = '#1d1d1f';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'alphabetic';
      ctx.fillText(String(count), x, y - HOUR_LABEL_GAP);
      ctx.restore();
    });
  },
  // Roda sempre que o Chart.js recalcula o layout — tanto em refresh de dado
  // quanto em resize da janela (responsive:true chama resize() internamente,
  // que tambem dispara update) — assim a fileira nunca fica desalinhada.
  afterUpdate(chartInstance) {
    positionHourChampions(chartInstance);
  },
};

// Monta a fileira HTML (fora do canvas, acima do grafico) com foto + coroa +
// primeiro nome de quem mais mandou mensagem em cada hora do dia.
function renderHourChampions(hourKeys, topSenderPerHour) {
  const el = document.getElementById('hourChampions');
  el.innerHTML = hourKeys
    .map((h) => {
      const top = topSenderPerHour[h];
      if (!top) return '<div class="hour-champion"></div>';
      return (
        '<div class="hour-champion">' +
        '<span class="crown">👑</span>' +
        avatarImg(top.jid, top.senderName, 'avatar-mini') +
        '<span class="name">' + escapeHtml(top.senderName.split(' ')[0]) + '</span>' +
        '</div>'
      );
    })
    .join('');
}

async function refreshChart(date) {
  const res = await fetch('/api/messages-per-hour?date=' + date);
  const data = await res.json();

  const hourKeys = Object.keys(data.hours).sort();
  const labels = hourKeys.map((h) => h + 'h');
  const counts = hourKeys.map((h) => data.hours[h]);

  if (!chart) {
    chart = new Chart(document.getElementById('messagesChart'), {
      type: 'bar',
      plugins: [topSenderAvatarsPlugin],
      data: {
        labels,
        datasets: [
          {
            label: 'Mensagens',
            data: counts,
            // Gradiente vertical (verde Apple no topo, esmaecendo pra baixo)
            // em vez de cor solida "chapada" — reavaliado a cada redesenho,
            // ja que a area do grafico so existe depois do primeiro layout.
            // Mesmo gradiente azul->roxo da barra de progresso do Ranking,
            // pra padronizar as cores entre os dois cards.
            backgroundColor(context) {
              const { ctx: c, chartArea } = context.chart;
              if (!chartArea) return '#007aff';
              const gradient = c.createLinearGradient(0, chartArea.top, 0, chartArea.bottom);
              gradient.addColorStop(0, '#007aff');
              gradient.addColorStop(1, '#af52de');
              return gradient;
            },
            borderRadius: { topLeft: 8, topRight: 8, bottomLeft: 3, bottomRight: 3 },
            borderSkipped: false,
          },
        ],
      },
      options: {
        responsive: true,
        animation: false, // atualiza sozinho a cada 5s — reanimar toda vez cansa visualmente
        // Espaco extra no topo pro numero da barra mais alta nao cortar na borda.
        layout: { padding: { top: 24 } },
        plugins: { legend: { display: false } },
        scales: {
          x: { ticks: { color: '#8e8e93' }, grid: { color: 'rgba(142,142,147,.15)' }, title: { display: true, text: 'Hora do dia', color: '#8e8e93' } },
          y: { ticks: { color: '#8e8e93' }, grid: { color: 'rgba(142,142,147,.15)' }, beginAtZero: true, title: { display: true, text: 'Mensagens', color: '#8e8e93' } },
        },
      },
    });
  } else {
    chart.data.labels = labels;
    chart.data.datasets[0].data = counts;
  }
  renderHourChampions(hourKeys, data.topSenderPerHour);
  chart.update();
}

document.getElementById('chartDate').value = todayBR();
document.getElementById('chartDate').max = todayBR();
refreshChart(todayBR());
document.getElementById('chartDate').addEventListener('change', (e) => {
  if (e.target.value) refreshChart(e.target.value);
});

// Paleta com cores bem distintas entre si (nao graduais), pra diferenciar
// ate 8 linhas no mesmo grafico sem confundir visualmente.
const TREND_COLORS = ['#1a9d68', '#2563eb', '#dc2626', '#d97706', '#7c3aed', '#0891b2', '#db2777', '#65a30d'];

let trendChart;

async function refreshTrend(days) {
  const res = await fetch('/api/trend?days=' + days);
  const data = await res.json();

  const labels = data.dates.map((d) => {
    const [, m, day] = d.split('-');
    return day + '/' + m;
  });
  const datasets = data.series.map((s, i) => ({
    label: s.name,
    data: s.data,
    borderColor: TREND_COLORS[i % TREND_COLORS.length],
    backgroundColor: TREND_COLORS[i % TREND_COLORS.length],
    tension: 0.25,
    pointRadius: 2,
  }));

  if (!trendChart) {
    trendChart = new Chart(document.getElementById('trendChart'), {
      type: 'line',
      data: { labels, datasets },
      options: {
        responsive: true,
        animation: false, // atualiza sozinho a cada 5s — reanimar toda vez cansa visualmente
        plugins: { legend: { position: 'bottom', labels: { color: '#8e8e93', boxWidth: 12 } } },
        scales: {
          x: { ticks: { color: '#8e8e93' }, grid: { color: 'rgba(142,142,147,.15)' } },
          y: { ticks: { color: '#8e8e93' }, grid: { color: 'rgba(142,142,147,.15)' }, beginAtZero: true, title: { display: true, text: 'Mensagens', color: '#8e8e93' } },
        },
      },
    });
  } else {
    trendChart.data.labels = labels;
    trendChart.data.datasets = datasets;
    trendChart.update();
  }
}

const trendDaysEl = document.getElementById('trendDays');
refreshTrend(trendDaysEl.value);
trendDaysEl.addEventListener('change', (e) => refreshTrend(e.target.value));

// Verde mais forte quanto maior o valor, relativo ao maximo da matriz inteira
// (nao por linha/coluna), pra comparar horarios entre si de forma justa.
function heatColor(value, max) {
  if (value === 0 || max === 0) return '#f9fafb';
  const intensity = value / max;
  const lightness = 92 - Math.round(intensity * 62); // 92% (quase branco) ate 30% (verde forte)
  return 'hsl(152, 55%, ' + lightness + '%)';
}

async function refreshHeatmap() {
  const res = await fetch('/api/heatmap');
  const data = await res.json();
  if (!data.matrix || data.matrix.length === 0) {
    document.getElementById('heatmap').innerHTML = '<div class="label">Sem dados suficientes ainda.</div>';
    return;
  }

  const max = Math.max(...data.matrix.flat());
  const hourHeaders = Array.from({ length: 24 }, (_, h) => '<th>' + h + '</th>').join('');
  const rows = data.matrix
    .map((row, dayIdx) => {
      const cells = row
        .map((value) => '<td style="background:' + heatColor(value, max) + '" title="' + value + ' mensagens">' + (value > 0 ? value : '') + '</td>')
        .join('');
      return '<tr><td class="weekday-label">' + data.weekdayNames[dayIdx] + '</td>' + cells + '</tr>';
    })
    .join('');

  document.getElementById('heatmap').innerHTML =
    '<table><thead><tr><th></th>' + hourHeaders + '</tr></thead><tbody>' + rows + '</tbody></table>';
}

refreshHeatmap();
setInterval(refreshHeatmap, 30000);

async function refreshServerCards() {
  const res = await fetch('/api/system');
  const data = await res.json();

  document.getElementById('cpuPercent').textContent = data.cpu.usedPercent + '%';
  document.getElementById('memPercent').textContent = data.memory.usedPercent + '% (' + data.memory.usedMb + ' MB)';
  document.getElementById('cpuCores').textContent = data.cpu.cores;
  document.getElementById('diskPercent').textContent = data.disk
    ? data.disk.usedPercent + '% (' + data.disk.usedGb + ' de ' + data.disk.totalGb + ' GB)'
    : 'indisponível';
}

let systemHistoryChart;

async function refreshSystemHistory(hours) {
  const res = await fetch('/api/system-history?hours=' + hours);
  const points = await res.json();

  const labels = points.map((p) => new Date(p.ts).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit' }));
  const cpuData = points.map((p) => p.cpuPercent);
  const memData = points.map((p) => p.memPercent);

  const datasets = [
    { label: 'CPU %', data: cpuData, borderColor: '#007aff', backgroundColor: '#007aff', tension: 0.25, pointRadius: 0 },
    { label: 'Memória %', data: memData, borderColor: '#34c759', backgroundColor: '#34c759', tension: 0.25, pointRadius: 0 },
  ];

  if (!systemHistoryChart) {
    systemHistoryChart = new Chart(document.getElementById('systemHistoryChart'), {
      type: 'line',
      data: { labels, datasets },
      options: {
        responsive: true,
        animation: false, // atualiza sozinho a cada 5s — reanimar toda vez cansa visualmente
        plugins: { legend: { position: 'bottom', labels: { color: '#8e8e93', boxWidth: 12 } } },
        scales: {
          x: { ticks: { color: '#8e8e93', maxRotation: 0, autoSkip: true, maxTicksLimit: 10 }, grid: { color: 'rgba(142,142,147,.15)' } },
          y: { ticks: { color: '#8e8e93' }, grid: { color: 'rgba(142,142,147,.15)' }, beginAtZero: true, max: 100, title: { display: true, text: '%', color: '#8e8e93' } },
        },
      },
    });
  } else {
    systemHistoryChart.data.labels = labels;
    systemHistoryChart.data.datasets = datasets;
    systemHistoryChart.update();
  }
}

refreshServerCards();
setInterval(refreshServerCards, 15000);

const systemHistoryHoursEl = document.getElementById('systemHistoryHours');
refreshSystemHistory(systemHistoryHoursEl.value);
systemHistoryHoursEl.addEventListener('change', (e) => refreshSystemHistory(e.target.value));
setInterval(() => refreshSystemHistory(systemHistoryHoursEl.value), 30000);

async function refresh() {
  const res = await fetch('/api/metrics');
  const data = await res.json();

  const statusEl = document.getElementById('status');
  const statusLabel = { connected: 'Online', disconnected: 'Offline', starting: 'Iniciando' }[data.currentStatus] || data.currentStatus;
  const statusClass = { connected: 'status-online', disconnected: 'status-offline', starting: 'status-starting' }[data.currentStatus] || '';
  statusEl.textContent = statusLabel;
  statusEl.className = 'value ' + statusClass;

  const headerDotColor = { connected: 'var(--accent-green)', disconnected: 'var(--accent-red)', starting: 'var(--accent-orange)' }[data.currentStatus] || 'var(--accent-green)';
  document.getElementById('headerLiveDot').style.background = headerDotColor;
  document.getElementById('headerLiveLabel').textContent = data.currentStatus === 'connected' ? 'Online agora' : statusLabel;

  document.getElementById('uptime').textContent = data.uptimePercent + '%';
  document.getElementById('disconnects').textContent = data.disconnectsLast24h;
  document.getElementById('messages').textContent = data.messagesLastHour;

  document.getElementById('memory').textContent = data.memory.rssMb + ' MB';

  const eventsList = document.getElementById('eventsList');
  eventsList.innerHTML = data.recentEvents.length
    ? data.recentEvents
        .map((e) => {
          const badgeClass = e.status === 'connected' ? 'badge-connected' : 'badge-disconnected';
          const badgeLabel = e.status === 'connected' ? 'Conectou' : 'Caiu';
          const detail = e.status === 'disconnected'
            ? (e.willReconnect ? 'Reconectando em ' + Math.round((e.nextDelayMs || 0) / 1000) + 's' : 'Sessão deslogada')
            : 'Conexão reestabelecida';
          return (
            '<div class="events-row">' +
            '<span class="badge ' + badgeClass + '">' + badgeLabel + '</span>' +
            '<div class="events-detail">' + detail + '</div>' +
            '<div class="events-time">' + fmtTime(e.ts) + '</div>' +
            '</div>'
          );
        })
        .join('')
    : '<div class="label" style="font-style:italic;">Nenhum evento ainda</div>';

  const commandsBody = document.getElementById('commandsBody');
  commandsBody.innerHTML = data.topCommands.length
    ? data.topCommands.map((c) => '<tr><td>!' + c.name + '</td><td>' + c.count + '</td></tr>').join('')
    : '<tr class="empty-row"><td colspan="2">Nenhum comando usado ainda</td></tr>';

  const CRON_LABELS = {
    archive: 'Arquivamento de mensagens',
    aniversario: 'Checagem de aniversário',
    foto_bot_tema: 'Foto temática do bot',
    bom_dia: 'Mensagem de bom dia',
    fim_expediente: 'Mensagem de fim de expediente',
    foto_grupo_noticia: 'Foto do grupo (notícia)',
    ranking_semanal: 'Ranking semanal',
    resumo_semanal: 'Resumo semanal (domingo 21h)',
    inatividade: 'Regra dos 90 dias sem mensagem (11h)',
    conta_de_luz: 'Lembrete da conta de luz do Daniel (dias 27 a 31, 10h)',
    noticias_games: 'Notícia de games (12h e 19h)',
    atualizacoes_apple: 'Atualizações da Apple (confere a cada minuto; aqui, a última mudança)',
    backup: 'Backup dos dados (03h40)',
    wrapped_grupo: 'Wrapped do grupo (31/12, 18h30)',
    estreia_gtavi: 'Cartão da estreia do GTA VI (19/11, 00h)',
  };
  const cronsBody = document.getElementById('cronsBody');
  const cronRows = Object.entries(CRON_LABELS).filter(([key]) => key !== 'inatividade' || isAdminUser).map(([key, label]) => {
    const ts = data.cronLastRuns[key];
    return '<tr><td>' + label + '</td><td>' + (ts ? fmtTime(ts) : '— ainda não rodou') + '</td></tr>';
  });
  cronsBody.innerHTML = cronRows.join('');

  const errorsBody = document.getElementById('errorsBody');
  errorsBody.innerHTML = data.recentErrors.length
    ? data.recentErrors
        .slice(0, 15)
        .map((e) => '<tr><td>' + fmtTime(e.ts) + '</td><td>' + escapeHtml(e.message) + '</td></tr>')
        .join('')
    : '<tr class="empty-row"><td colspan="2">Nenhum erro registrado 🎉</td></tr>';
}

function fmtDateBR(dateStr) {
  const [y, m, d] = dateStr.split('-');
  return d + '/' + m + '/' + y;
}

const RANKING_RANGES = {
  expediente: { endpoint: '/api/ranking', emptyMsg: 'Nenhuma mensagem ainda hoje entre 08h e 18h' },
  completo: { endpoint: '/api/ranking-full', emptyMsg: 'Nenhuma mensagem ainda hoje' },
};
let rankingRange = 'expediente';

// Escapa texto vindo de fora (nome de exibicao do WhatsApp, 100% controlado
// por quem manda mensagem no grupo) antes de colocar em innerHTML — sem
// isso, alguem poderia configurar o proprio nome como "<img
// onerror=...>" e rodar script no navegador de quem abre o painel (XSS
// armazenado). Nunca confie em texto de usuario indo direto pro HTML.
function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str ?? '';
  return div.innerHTML;
}

// Letras do nome pra mostrar num circulo colorido quando a pessoa nao tem
// foto de perfil cacheada (ou bloqueou por privacidade) — nunca deixa a
// celula vazia/quebrada.
function initials(name) {
  const parts = name.trim().split(/\s+/);
  return ((parts[0]?.[0] || '') + (parts[1]?.[0] || '')).toUpperCase();
}

// Troca a propria tag <img> pelo circulo de iniciais quando a foto falha ao
// carregar (404 — sem foto cacheada) — funcao global chamada pelo onerror,
// em vez de montar o fallback como string HTML dentro do atributo (isso
// quebrava o HTML: JSON.stringify usa aspas duplas, que colidiam com as
// aspas duplas do proprio atributo onerror="...").
function avatarFallback(img) {
  const div = document.createElement('div');
  div.className = 'avatar-fallback';
  div.textContent = img.dataset.initials || '';
  img.replaceWith(div);
}

// jid -> versao da foto (muda quando o admin troca a foto): fura o cache do navegador.
const avatarBust = {};

function avatarImg(jid, name, cls) {
  const src = '/avatar?jid=' + encodeURIComponent(jid) + (avatarBust[jid] ? '&v=' + avatarBust[jid] : '');
  return '<img class="' + cls + '" src="' + src + '" alt="" data-initials="' + escapeHtml(initials(name)) + '" onerror="avatarFallback(this)" />';
}

function personCell(jid, name) {
  return '<div class="person">' + avatarImg(jid, name, 'avatar-mini') + '<span>' + escapeHtml(name) + '</span></div>';
}

// Aba Membros — lista carregada uma vez (sob demanda, na primeira vez que a
// aba abre) e filtrada so no navegador, sem bater no servidor a cada letra
// digitada na busca.
let allMembers = null;

let membersLoadedAt = 0;

async function loadMembers() {
  // A ordem depende das mensagens de hoje, entao recarrega ao abrir a aba
  // (com um respiro de 30s pra nao refazer a consulta a cada clique).
  if (allMembers && Date.now() - membersLoadedAt < 30000) return;
  membersLoadedAt = Date.now();
  const res = await fetch('/api/members');
  allMembers = await res.json();
  renderMemberGrid(allMembers);
}

function renderMemberGrid(members) {
  members.forEach((m) => { if (m.photoV) avatarBust[m.jid] = m.photoV; });
  const grid = document.getElementById('memberGrid');
  if (members.length === 0) {
    grid.innerHTML = '<div class="member-empty">Nenhum membro encontrado.</div>';
    return;
  }
  grid.innerHTML = members
    .map(
      (m) =>
        '<div class="member-card" data-jid="' + escapeHtml(m.jid) + '"' + (m.manual ? ' data-manual="1"' : '') + '>' +
        avatarImg(m.jid, m.name, 'avatar-mini') +
        '<div style="min-width:0;">' +
        '<div class="member-card-name">' + escapeHtml(m.name) + '</div>' +
        '<div class="member-card-sub">' + (m.manual ? 'adicionado(a) na mão' : m.todayCount + ' msgs hoje') + '</div>' +
        '</div></div>',
    )
    .join('');
}

document.getElementById('memberSearch').addEventListener('input', (e) => {
  if (!allMembers) return;
  const q = e.target.value.trim().toLowerCase();
  renderMemberGrid(q ? allMembers.filter((m) => m.name.toLowerCase().includes(q)) : allMembers);
});

// Delegado (em vez de onclick por card) — evita qualquer problema de escape
// de aspas ao colocar o JID (que pode ter caracteres especiais) direto num
// atributo onclick.
document.getElementById('memberGrid').addEventListener('click', (e) => {
  const card = e.target.closest('.member-card');
  if (!card) return;
  // Admin: tocar na FOTO abre o menu de foto (enviar / remover); no resto do card, os detalhes.
  if (isAdminUser && (card.dataset.manual || e.target.closest('.avatar-mini, .avatar-fallback'))) {
    openPhotoMenu(card.dataset.jid, card.querySelector('.member-card-name').textContent);
    return;
  }
  if (card.dataset.manual) return; // sem mensagens, nao ha detalhes pra mostrar
  openMemberModal(card.dataset.jid);
});

document.getElementById('addPersonBtn').addEventListener('click', async () => {
  const name = prompt('Nome da pessoa (ex.: Vini ou Felipe Lopes):');
  if (!name || !name.trim()) return;
  try {
    const res = await fetch('/api/admin/extra-members', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'panel' },
      body: JSON.stringify({ name: name.trim() }),
    });
    const data = await res.json();
    if (!data.ok) { alert('Não deu: ' + (data.error || 'erro')); return; }
    allMembers = null;
    membersLoadedAt = 0;
    await loadMembers();
    if (typeof loadBdayAdmin === 'function') loadBdayAdmin();
    menuData = null;
  } catch {
    alert('Não consegui falar com o bot. Tenta de novo.');
  }
});

// Menu da foto de um membro (so admin): enviar/trocar uma foto da galeria, ou
// remover a enviada (volta pra do WhatsApp, se houver).
function openPhotoMenu(jid, name) {
  const member = (allMembers || []).find((m) => m.jid === jid);
  const hasUpload = !!(member && member.photoV);
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';
  overlay.style.zIndex = 60;
  overlay.onclick = (e) => { if (e.target === overlay) overlay.remove(); };
  overlay.innerHTML =
    '<div class="modal-card photo-menu">' +
    '<div class="modal-header" style="margin-bottom:14px;">' + avatarImg(jid, name, 'avatar-mini') +
    '<div><div class="modal-header-name" style="font-size:18px;">' + escapeHtml(name) + '</div>' +
    '<div class="modal-header-sub">' + (hasUpload ? 'Foto enviada por você' : 'Foto do WhatsApp ou inicial') + '</div></div></div>' +
    '<label class="action-btn photo-menu-btn">📷 ' + (hasUpload ? 'Trocar foto' : 'Enviar foto') + '<input type="file" accept="image/*" hidden /></label>' +
    (hasUpload ? '<button class="action-btn photo-menu-btn photo-remove">🗑️ Remover foto enviada</button>' : '') +
    (member && member.manual ? '<button class="action-btn photo-menu-btn photo-remove photo-remove-person">Remover ' + escapeHtml(name) + ' da lista</button>' : '') +
    '<button class="action-btn photo-menu-btn photo-cancel">Cancelar</button>' +
    '<div class="photo-menu-msg menu-desc" style="margin-top:8px;"></div></div>';
  document.body.appendChild(overlay);
  const msg = overlay.querySelector('.photo-menu-msg');

  async function finish(res) {
    const data = await res.json().catch(() => ({}));
    if (!data.ok) { msg.textContent = 'Não deu: ' + (data.error || 'erro'); return; }
    avatarBust[jid] = Date.now();
    overlay.remove();
    closeMemberModal();
    allMembers = null;
    membersLoadedAt = 0;
    await loadMembers();
    if (typeof loadBdayAdmin === 'function') loadBdayAdmin();
    menuData = null;
  }

  overlay.querySelector('input[type=file]').addEventListener('change', async (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    msg.textContent = 'Enviando...';
    try {
      finish(await fetch('/api/admin/member-photo?jid=' + encodeURIComponent(jid), {
        method: 'POST',
        headers: { 'X-Requested-With': 'panel', 'Content-Type': file.type || 'application/octet-stream' },
        body: file,
      }));
    } catch { msg.textContent = 'Não consegui enviar. Tenta de novo.'; }
  });
  const removePerson = overlay.querySelector('.photo-remove-person');
  if (removePerson) removePerson.addEventListener('click', async () => {
    if (!confirm('Remover ' + name + ' da lista de membros? A foto enviada e as ligações dele também saem.')) return;
    try {
      finish(await fetch('/api/admin/extra-members/delete?jid=' + encodeURIComponent(jid), { method: 'POST', headers: { 'X-Requested-With': 'panel' } }));
    } catch { msg.textContent = 'Não consegui remover. Tenta de novo.'; }
  });
  const remove = overlay.querySelector('.photo-remove:not(.photo-remove-person)');
  if (remove) remove.addEventListener('click', async () => {
    if (!confirm('Remover a foto enviada de ' + name + '?')) return;
    try {
      finish(await fetch('/api/admin/member-photo/delete?jid=' + encodeURIComponent(jid), { method: 'POST', headers: { 'X-Requested-With': 'panel' } }));
    } catch { msg.textContent = 'Não consegui remover. Tenta de novo.'; }
  });
  overlay.querySelector('.photo-cancel').addEventListener('click', () => overlay.remove());
}

const WEEKDAY_SHORT = ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'];
const HEAT_COLORS = ['rgba(0,122,255,.08)', 'rgba(0,122,255,.28)', 'rgba(0,122,255,.5)', 'rgba(0,122,255,.75)', 'rgba(0,122,255,1)'];

function heatLevel(count, max) {
  if (!max || count === 0) return 0;
  return Math.max(1, Math.min(4, Math.ceil((count / max) * 4)));
}

async function openMemberModal(jid) {
  closeMemberModal(); // evita empilhar modais se clicar em outro membro rapido
  const res = await fetch('/api/member?jid=' + encodeURIComponent(jid));
  if (!res.ok) return;
  const s = await res.json();

  const maxCell = Math.max(1, ...s.heatmap.matrix.flat());
  const hourHead =
    '<div class="mini-heatmap-row head"><div class="wd"></div><div class="mini-heatmap-cells">' +
    Array.from({ length: 24 }, (_, h) => '<div>' + h + '</div>').join('') +
    '</div><div class="tot">Total</div></div>';
  const heatmapHtml = hourHead + s.heatmap.matrix
    .map((row, d) => {
      const dayTotal = row.reduce((a, b) => a + b, 0);
      return (
        '<div class="mini-heatmap-row"><div class="wd">' + WEEKDAY_SHORT[d] + '</div><div class="mini-heatmap-cells">' +
        row.map((count, h) => {
          const level = heatLevel(count, maxCell);
          return '<div class="' + (level >= 3 ? 'hot' : '') + '" style="background:' + HEAT_COLORS[level] + '" title="' +
            WEEKDAY_SHORT[d] + ' ' + String(h).padStart(2, '0') + 'h: ' + count + ' msgs">' + (count > 0 ? count : '') + '</div>';
        }).join('') +
        '</div><div class="tot">' + dayTotal + '</div></div>'
      );
    })
    .join('');

  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';
  overlay.onclick = (e) => {
    if (e.target === overlay) { closeMemberModal(); return; }
    if (isAdminUser && e.target.closest('.modal-header .avatar-mini, .modal-header .avatar-fallback')) openPhotoMenu(s.jid, s.name);
  };
  overlay.innerHTML =
    '<div class="modal-card">' +
    '<button class="modal-close" onclick="closeMemberModal()">✕</button>' +
    '<div class="modal-header">' +
    avatarImg(s.jid, s.name, 'avatar-mini') +
    '<div><div class="modal-header-name">' + escapeHtml(s.name) + '</div>' +
    '<div class="modal-header-sub">Mensurado desde ' + fmtDateBR(s.since) + '</div></div>' +
    '</div>' +
    '<div class="modal-totals">' +
    '<div><div class="label">Total</div><div class="n">' + s.total + '</div></div>' +
    '<div><div class="label">Hoje</div><div class="n">' + s.todayCount + '</div></div>' +
    '<div><div class="label">Posição hoje</div><div class="n">' + s.rankToday + '</div></div>' +
    '</div>' +
    '<div class="modal-section-label">Pódio diário (expediente, histórico)</div>' +
    '<div class="podium-row">' +
    '<div class="podium-chip podium-gold"><div class="medal">1º</div><div class="n">' + s.gold + '</div></div>' +
    '<div class="podium-chip podium-silver"><div class="medal">2º</div><div class="n">' + s.silver + '</div></div>' +
    '<div class="podium-chip podium-bronze"><div class="medal">3º</div><div class="n">' + s.bronze + '</div></div>' +
    '</div>' +
    '<div class="modal-section-label">Mapa de calor pessoal (mensagens por dia da semana e hora)</div>' +
    '<div class="mini-heatmap-scroll"><div class="mini-heatmap">' + heatmapHtml + '</div></div>' +
    '<div class="modal-peaks">' +
    '<div>Horário preferido: <b>' + String(s.peakHour).padStart(2, '0') + 'h</b></div>' +
    '<div>Dia preferido: <b>' + s.peakDayName + '</b></div>' +
    '</div>' +
    '<div class="trend-nav">' +
    '<button type="button" class="trend-nav-btn" data-dir="-1" title="14 dias anteriores">‹</button>' +
    '<div class="modal-section-label trend-label"></div>' +
    '<button type="button" class="trend-nav-btn" data-dir="1" title="14 dias seguintes">›</button>' +
    '</div>' +
    '<div class="trend-sparkline"></div>' +
    '</div>';
  document.body.appendChild(overlay);

  // Grafico de 14 dias com setas: offset 0 = periodo que termina hoje; cada
  // clique em ‹ volta 14 dias. Nao passa de hoje nem de antes do 1º registro.
  let trendOffset = 0;
  const renderTrend = () => {
    const dates = memberTrendDates(s.today, trendOffset);
    const counts = dates.map((d) => s.dailyCounts[d] || 0);
    const maxTrend = Math.max(1, ...counts);
    const TREND_BAR_MAX_PX = 96;
    overlay.querySelector('.trend-sparkline').innerHTML = counts
      .map((c, i) => {
        const [, m, d] = dates[i].split('-');
        const barPx = Math.max(2, Math.round((c / maxTrend) * TREND_BAR_MAX_PX));
        return (
          '<div class="trend-bar">' +
          '<div class="n">' + c + '</div>' +
          '<div class="bar" style="height:' + barPx + 'px"></div>' +
          '<div class="d">' + d + '/' + m + '</div>' +
          '</div>'
        );
      })
      .join('');
    overlay.querySelector('.trend-label').textContent = trendOffset === 0
      ? 'Últimos 14 dias'
      : fmtDateBR(dates[0]) + ' – ' + fmtDateBR(dates[dates.length - 1]);
    overlay.querySelector('.trend-nav-btn[data-dir="1"]').disabled = trendOffset === 0;
    overlay.querySelector('.trend-nav-btn[data-dir="-1"]').disabled = dates[0] <= s.since;
  };
  overlay.querySelectorAll('.trend-nav-btn').forEach((btn) => {
    btn.onclick = () => {
      if (btn.disabled) return;
      trendOffset = Math.max(0, trendOffset - Number(btn.dataset.dir));
      renderTrend();
    };
  });
  renderTrend();
}

// Datas (YYYY-MM-DD) dos 14 dias do bloco: offset 0 termina hoje,
// offset 1 termina 14 dias antes, e assim por diante.
function memberTrendDates(today, offset) {
  const dates = [];
  for (let i = 13; i >= 0; i--) {
    const d = new Date(today + 'T12:00:00Z');
    d.setUTCDate(d.getUTCDate() - i - offset * 14);
    dates.push(d.toISOString().slice(0, 10));
  }
  return dates;
}

function closeMemberModal() {
  document.querySelectorAll('.modal-overlay').forEach((el) => el.remove());
}

// Papel de quem esta logado — admin ve os botoes de apagar/reiniciar/logs
// (o servidor tambem barra essas rotas pra quem nao e admin).
let isAdminUser = false;
fetch('/api/me').then((r) => r.json()).then((me) => {
  if (me.role === 'admin') { isAdminUser = true; document.body.classList.add('is-admin'); loadBdayAdmin(); }
  // Quem entrou pelo link do !painel veio pra marcar presenca: ja abre em Eventos.
  if (me.role === 'member') document.querySelector('button[data-tab=events]').click();
}).catch(() => {});


// ---------- Nuvem de palavras ----------
// Layout em espiral: as palavras mais frequentes entram primeiro, no centro, e
// cada uma procura o primeiro lugar livre girando pra fora (sem sobreposicao).
let cloudWords = [];
const CLOUD_COLORS = ['#007aff', '#af52de', '#ff9500', '#34c759', '#ff2d55', '#5856d6'];

function layoutCloud() {
  layoutWordsInto(document.getElementById('cloudBox'), cloudWords, 'Ninguém falou nada nesse dia 🤐', 480, 680);
}

// Desenha uma nuvem de palavras dentro do elemento box (alturas: desktop / celular).
function layoutWordsInto(box, cloudWords, emptyText, heightDesktop, heightMobile) {
  box.innerHTML = '';
  if (cloudWords.length === 0) {
    box.innerHTML = '<div class="wc-empty">' + emptyText + '</div>';
    return;
  }
  // No celular a caixa e estreita: fica mais alta pra caberem mais palavras.
  box.style.height = (box.clientWidth < 600 ? heightMobile : heightDesktop) + 'px';
  const W = box.clientWidth;
  const H = box.clientHeight;
  const maxCount = cloudWords[0].count;
  const minCount = cloudWords[cloudWords.length - 1].count;
  const maxSize = Math.min(86, W / 6);
  const minSize = 15;
  const placed = [];
  cloudWords.forEach((w, i) => {
    const ratio = maxCount === minCount ? 1 : (w.count - minCount) / (maxCount - minCount);
    const size = Math.round(minSize + Math.sqrt(ratio) * (maxSize - minSize));
    const el = document.createElement('span');
    el.className = 'wc-word';
    el.textContent = w.word;
    el.title = w.word + ' · ' + w.count + (w.count === 1 ? ' vez' : ' vezes');
    el.style.fontSize = size + 'px';
    el.style.color = CLOUD_COLORS[i % CLOUD_COLORS.length];
    el.style.visibility = 'hidden';
    box.appendChild(el);
    const bw = el.offsetWidth + 8;
    const bh = el.offsetHeight + 4;
    let spot = null;
    for (let t = 0; t < 4000 && !spot; t += 1) {
      const angle = t * 0.35;
      const radius = 2 * angle;
      const x = W / 2 + radius * Math.cos(angle) * 1.6 - bw / 2;
      const y = H / 2 + radius * Math.sin(angle) - bh / 2;
      if (x < 0 || y < 0 || x + bw > W || y + bh > H) continue;
      if (!placed.some((p) => x < p.x + p.w && x + bw > p.x && y < p.y + p.h && y + bh > p.y)) spot = { x, y, w: bw, h: bh };
    }
    if (!spot) { el.remove(); return; }
    placed.push(spot);
    el.style.left = (spot.x + 4) + 'px';
    el.style.top = (spot.y + 2) + 'px';
    el.style.visibility = 'visible';
  });
}

async function loadCloud() {
  const input = document.getElementById('cloudDate');
  const dateParam = input.value || todayBR();
  try {
    const data = await fetch('/api/wordcloud?date=' + encodeURIComponent(dateParam)).then((r) => r.json());
    cloudWords = data.words || [];
    document.getElementById('cloudSubtitle').textContent =
      'Dia: ' + data.date.split('-').reverse().join('/') + ' · Mensagens: ' + data.totalMessages + ' · Palavras diferentes: ' + data.distinctWords;
    layoutCloud();
  } catch (err) {
    document.getElementById('cloudBox').innerHTML = '<div class="wc-empty">Não consegui carregar a nuvem agora.</div>';
  }
}
document.getElementById('cloudDate').value = todayBR();
document.getElementById('cloudDate').max = todayBR();
document.getElementById('cloudDate').addEventListener('change', loadCloud);
window.addEventListener('resize', () => {
  if (document.getElementById('tab-cloud').classList.contains('active')) layoutCloud();
});

// QR de pareamento (admin): aparece na aba Sistema enquanto o bot esta deslogado esperando leitura.
async function checkPairingQr() {
  if (!isAdminUser) return;
  try {
    const data = await fetch('/api/admin/qr').then((r) => r.json());
    const card = document.getElementById('qrCard');
    card.style.display = data.waiting ? 'block' : 'none';
    if (data.waiting) document.getElementById('qrBox').innerHTML = data.svg;
  } catch (err) {
    // sem resposta agora: tenta de novo no proximo ciclo
  }
}
setInterval(checkPairingQr, 4000);

// ---------- Perfis ----------
let profilesLoaded = false;
async function loadProfilesList() {
  if (profilesLoaded) return;
  profilesLoaded = true;
  const members = await fetch('/api/members').then((r) => r.json());
  members.forEach((m) => { if (m.photoV) avatarBust[m.jid] = m.photoV; });
  const sel = document.getElementById('profileSelect');
  sel.innerHTML = '<option value="">Escolha uma pessoa…</option>' +
    members.slice().sort((a, b) => a.name.localeCompare(b.name, 'pt-BR')).map((m) => {
      // Dois com o mesmo nome (ex.: um cadastro manual e um membro de verdade): o final do numero desempata.
      const dup = members.filter((o) => o.name === m.name).length > 1;
      const label = m.name + (dup ? ' (' + (m.manual ? 'manual' : '…' + m.jid.split('@')[0].slice(-4)) + ')' : '');
      return '<option value="' + escapeHtml(m.jid) + '" data-name="' + escapeHtml(m.name) + '">' + escapeHtml(label) + '</option>';
    }).join('');
}

function profileTiles(items) {
  return '<div class="cards">' + items.map((i) => '<div class="card"><div class="label">' + i[0] + '</div><div class="value" style="font-size:24px;">' + i[1] + '</div><div class="label">' + i[2] + '</div></div>').join('') + '</div>';
}

async function showProfile(jid, name) {
  const body = document.getElementById('profileBody');
  if (!jid) { body.innerHTML = ''; return; }
  body.innerHTML = '<div class="ver-desc">Carregando…</div>';
  const res = await fetch('/api/profile?jid=' + encodeURIComponent(jid));
  if (!res.ok) { body.innerHTML = '<div class="chart-box">Ainda não há mensagens dessa pessoa no histórico.</div>'; return; }
  const p = await res.json();
  const st = p.stats;
  const fmtD = (d) => d.split('-').reverse().join('/');
  let html = '<div class="prof-head">' + avatarImg(jid, name, 'avatar-mini') + '<div><div class="prof-name">' + escapeHtml(name) + '</div>' +
    (st ? '<span class="prof-badge">' + escapeHtml(st.badge.title) + ' · ' + escapeHtml(st.badge.desc) + '</span>' : '') + '</div></div>';
  html += profileTiles([
    ['Mensagens em ' + p.year, st ? st.total.toLocaleString('pt-BR') : '0', st ? '#' + st.rank + ' de ' + st.of + ' · ' + st.percent + '% do grupo' : 'nenhuma neste ano'],
    ['Total de sempre', p.totalAllTime.toLocaleString('pt-BR'), 'desde ' + fmtD(p.firstDate)],
    ['Dia mais movimentado', fmtD(p.busiestDate), p.busiestCount + ' mensagens'],
    ['Maior sequência', st ? st.streak + ' dias' : '—', 'falando todo dia'],
    ['Campeão do dia', st ? st.championDays + 'x' : '—', 'dias em 1º lugar'],
    ['Horário favorito', st ? st.peakHour + 'h' : '—', st ? st.favoriteWeekday : ''],
  ].concat(p.insults ? [['Insultos ao bot', String(p.insults.total_insultos), p.insults.vezes_expulso ? 'expulso ' + p.insults.vezes_expulso + 'x do grupo' : 'nunca foi expulso']] : []));
  const max60 = Math.max(1, ...p.daily.map((d) => d.count));
  html += '<div class="chart-box" style="margin-bottom:20px;"><div class="title">Últimos 60 dias</div><div class="prof-bars" style="margin-top:12px;">' +
    p.daily.map((d) => '<div title="' + fmtD(d.date) + ': ' + d.count + '" style="height:' + Math.max(2, Math.round((d.count / max60) * 90)) + 'px;"></div>').join('') + '</div></div>';
  const maxH = Math.max(1, ...p.perHour);
  html += '<div class="charts"><div class="chart-box"><div class="title">Por hora do dia</div><div class="prof-bars" style="margin-top:12px;">' +
    p.perHour.map((n, h) => '<div title="' + h + 'h: ' + n + '" style="height:' + Math.max(2, Math.round((n / maxH) * 90)) + 'px;"></div>').join('') + '</div></div></div>';
  html += '<div class="chart-box" style="margin-bottom:20px;"><div class="title">Palavras favoritas</div><div id="profileCloud" class="wc-box" style="margin-top:10px;"></div></div>';
  if (st) {
    html += '<div class="chart-box"><div class="title">Bothierry Wrapped ' + p.year + '</div><div style="margin-top:12px;">' +
      '<img class="prof-wrapped" src="/api/profile-wrapped.png?jid=' + encodeURIComponent(jid) + '" alt="Wrapped" />' +
      '<div class="ver-meta"><a href="/api/profile-wrapped.png?jid=' + encodeURIComponent(jid) + '" download="wrapped-' + escapeHtml(name) + '.png">baixar o cartão</a></div></div></div>';
  }
  body.innerHTML = html;
  layoutWordsInto(document.getElementById('profileCloud'), p.words, 'Sem palavras suficientes ainda.', 300, 420);
}
document.getElementById('profileSelect').addEventListener('change', (e) => {
  const opt = e.target.selectedOptions[0];
  showProfile(e.target.value, opt ? opt.dataset.name : '');
});

// ---------- Consumo da OpenAI (admin) ----------
function fmtUsd(v) { return 'US$ ' + (v >= 1 ? v.toFixed(2) : v.toFixed(4)); }
function fmtTok(n) { return n >= 1000000 ? (n / 1000000).toFixed(2) + ' mi' : n >= 1000 ? (n / 1000).toFixed(1) + ' mil' : String(n); }
function usageRows(list) {
  if (!list.length) return '<div class="ver-desc">Ainda sem chamadas registradas.</div>';
  return '<table style="width:100%;"><tr><th style="text-align:left;">Nome</th><th>Chamadas</th><th>Tokens (ent./saída)</th><th>Custo</th></tr>' +
    list.map((r) => '<tr><td>' + escapeHtml(r.name) + '</td><td style="text-align:center;">' + r.calls + '</td><td style="text-align:center;">' + fmtTok(r.inTok) + ' / ' + fmtTok(r.outTok) + '</td><td style="text-align:right;">' + fmtUsd(r.costUsd) + (r.unpriced ? ' <span title="chamadas sem preço cadastrado">+?</span>' : '') + '</td></tr>').join('') + '</table>';
}
async function loadUsage() {
  try {
    const u = await fetch('/api/admin/usage').then((r) => r.json());
    if (!u.totals) { document.getElementById('usageSub').textContent = 'Não consegui carregar o consumo.'; return; }
    document.getElementById('usageSub').textContent = u.since ? 'Consumo da OpenAI pelo bot, registrado desde ' + u.since.split('-').reverse().join('/') + ' · só o root vê esta aba' : 'Ainda sem chamadas registradas — o consumo aparece aqui conforme o bot usar a OpenAI.';
    const b = u.budget;
    const box = document.getElementById('usageBudget');
    if (b && b.limitUsd > 0) {
      const pct = Math.min(100, Math.round((b.usedUsd / b.limitUsd) * 100));
      box.style.display = 'block';
      box.innerHTML = '<div class="title">' + (b.exceeded ? '⛔ Limite mensal de IA atingido — a IA está pausada até ' + b.resetsOn.split('-').reverse().join('/') : 'Limite mensal de IA') + '</div>' +
        '<div class="ver-desc">' + fmtUsd(b.usedUsd) + ' de ' + fmtUsd(b.limitUsd) + ' em ' + b.period.split('-').reverse().join('/') + ' (' + pct + '%) · zera em ' + b.resetsOn.split('-').reverse().join('/') + ' · muda com AI_MONTHLY_BUDGET_USD no .env da VM (0 desliga)</div>' +
        '<div style="height:10px; border-radius:6px; background:rgba(0,0,0,.08); margin-top:10px; overflow:hidden;"><div style="height:100%; width:' + pct + '%; background:' + (b.exceeded ? 'var(--accent-red)' : pct > 70 ? 'var(--accent-orange)' : 'var(--accent-green)') + ';"></div></div>';
    } else {
      box.style.display = 'none';
    }
    const card = (label, t, color) => '<div class="card"><div class="label"><span class="dot" style="--dot-color:' + color + '"></span>' + label + '</div><div class="value" style="font-size:26px;">' + fmtUsd(t.costUsd) + '</div><div class="label">' + t.calls + ' chamadas · ' + fmtTok(t.inTok + t.outTok) + ' tokens</div></div>';
    document.getElementById('usageCards').innerHTML = card('Hoje', u.totals.today, 'var(--accent-green)') + card('7 dias', u.totals.week, 'var(--accent-blue)') + card('Este mês', u.totals.calendarMonth, 'var(--accent-red)') + card('30 dias', u.totals.month, 'var(--accent-orange)') + card('Total', u.totals.all, 'var(--accent-purple)');
    const max = Math.max(0.0001, ...u.daily.map((d) => d.costUsd));
    const H = 140;
    const dm = (d) => d.date.slice(8, 10) + '/' + d.date.slice(5, 7);
    const lastIdx = u.daily.length - 1;
    const maxCost = Math.max(...u.daily.map((d) => d.costUsd));
    const withCost = u.daily.filter((x) => x.costUsd > 0).length;
    document.getElementById('usageBars').innerHTML =
      '<div class="ver-meta" style="margin:0 0 6px;">topo do gráfico = ' + fmtUsd(max) + ' · o valor aparece em cima das barras</div>' +
      '<div style="display:flex; align-items:flex-end; gap:3px; height:' + (H + 22) + 'px; border-bottom:1px solid var(--divider); padding-top:22px;">' +
      u.daily.map((d, i) => {
        const h = d.costUsd > 0 ? Math.max(4, Math.round((d.costUsd / max) * H)) : 2;
        const showVal = d.costUsd > 0 && (d.costUsd === maxCost || i === lastIdx || withCost <= 8);
        return '<div title="' + dm(d) + ': ' + fmtUsd(d.costUsd) + '" style="flex:1; min-width:0; display:flex; flex-direction:column; justify-content:flex-end; align-items:center; height:100%; position:relative;">' +
          (showVal ? '<span style="position:absolute; bottom:' + (h + 2) + 'px; font-size:10px; font-weight:700; color:var(--text-primary); white-space:nowrap;">' + (d.costUsd >= 1 ? d.costUsd.toFixed(2) : d.costUsd.toFixed(3)) + '</span>' : '') +
          '<div style="width:100%; background:' + (d.costUsd > 0 ? 'var(--accent-blue)' : 'var(--divider)') + '; border-radius:3px 3px 0 0; height:' + h + 'px;"></div></div>';
      }).join('') + '</div>' +
      '<div style="display:flex; gap:3px; margin-top:4px;">' +
      u.daily.map((d, i) => '<div style="flex:1; min-width:0; text-align:center; font-size:10px; color:var(--text-secondary); white-space:nowrap; overflow:visible;">' + (i % 5 === 0 || i === lastIdx ? dm(d) : '') + '</div>').join('') + '</div>';
    document.getElementById('usageByFeature').innerHTML = usageRows(u.byFeature);
    document.getElementById('usageByModel').innerHTML = usageRows(u.byModel);
  } catch (err) {
    document.getElementById('usageSub').textContent = 'Não consegui carregar o consumo.';
  }
}

// ---------- Agente de IA (admin) ----------
const OUTCOME_LABELS = { ok: 'Respondeu normal', max_steps: 'Bateu o limite de passos', cost_cap: 'Bateu o teto de custo', empty: 'Sem resposta', budget: 'Limite mensal de gasto', error: 'Erro' };
var QUEUE_STATUS = { enviada: 'Enviada', falhou: 'Falhou', expirada: 'Expirou' };
var QUEUE_KIND = { contingencia: 'resposta de contingência', orcamento: 'limite de gasto', foto_perdida: 'foto perdida no reinício' };
async function loadQueue() {
  try {
    const q = await fetch('/api/admin/queue').then((r) => r.json());
    if (q.pending === undefined) return;
    const card = (label, value, sub, color) => '<div class="card"><div class="label"><span class="dot" style="--dot-color:' + color + '"></span>' + label + '</div><div class="value" style="font-size:26px;">' + value + '</div><div class="label">' + sub + '</div></div>';
    const s = q.send || {};
    document.getElementById('queueCards').innerHTML =
      card('Na fila agora', String(q.pending), q.running + ' respondendo · ' + q.waitingRetry + ' esperando reenvio', q.pending ? 'var(--accent-orange)' : 'var(--accent-green)') +
      card('Enviadas (24 h)', String(q.sent24h), 'espera média ' + (q.avgWaitMs / 1000).toFixed(1) + ' s · total ' + (q.avgTotalMs / 1000).toFixed(1) + ' s', 'var(--accent-blue)') +
      card('Não entregues (24 h)', String(q.failed24h), q.failed24h ? 'veja a lista abaixo' : 'nenhuma', q.failed24h ? 'var(--accent-red)' : 'var(--accent-green)') +
      card('Envios ao WhatsApp', String(s.sent || 0), (s.retried || 0) + ' reenvios · ' + (s.waitedForConnection || 0) + ' esperas por reconexão · ' + (s.failed || 0) + ' falhas', 'var(--accent-purple)');
    const rows = (q.recent || []).filter((h) => h.status !== 'enviada' || h.kind);
    document.getElementById('queueRecent').innerHTML = rows.length
      ? '<table style="width:100%; margin-top:10px;"><tr><th style="text-align:left;">Pergunta</th><th>Resultado</th><th style="text-align:left;">Detalhe</th></tr>' + rows.map((h) => '<tr><td>' + escapeHtml(h.asker || '?') + ': ' + escapeHtml(h.question || '') + '</td><td style="text-align:center;">' + (h.status === 'enviada' ? '✅' : '⚠️') + ' ' + escapeHtml(QUEUE_STATUS[h.status] || h.status) + '</td><td>' + escapeHtml((h.error || '') + (h.kind ? (h.error ? ' · ' : '') + (QUEUE_KIND[h.kind] || h.kind) : '')) + '</td></tr>').join('') + '</table>'
      : '<div class="ver-desc" style="margin-top:10px;">Nenhuma pergunta com problema nas últimas respostas 👍</div>';
  } catch (err) {
    // sem a fila, o resto da aba continua
  }
}
async function loadAgent() {
  loadQueue();
  try {
    const a = await fetch('/api/admin/agent').then((r) => r.json());
    if (a.questions === undefined) { document.getElementById('agentSub').textContent = 'Não consegui carregar o agente.'; return; }
    document.getElementById('agentSub').textContent = a.questions ? 'O que o agente de IA fez nos últimos ' + a.days + ' dias · só o root vê esta aba' : 'Ainda sem perguntas registradas — elas aparecem aqui conforme o grupo falar com o bot.';
    const card = (label, value, sub, color) => '<div class="card"><div class="label"><span class="dot" style="--dot-color:' + color + '"></span>' + label + '</div><div class="value" style="font-size:26px;">' + value + '</div><div class="label">' + sub + '</div></div>';
    document.getElementById('agentCards').innerHTML =
      card('Perguntas', String(a.questions), 'últimos ' + a.days + ' dias', 'var(--accent-blue)') +
      card('Passos por pergunta', a.avgSteps.toFixed(1), 'rodadas de IA (1 = respondeu direto)', 'var(--accent-purple)') +
      card('Custo por pergunta', fmtUsd(a.avgCostUsd), 'total ' + fmtUsd(a.totalCostUsd), 'var(--accent-red)') +
      card('Tempo médio', (a.avgMs / 1000).toFixed(1) + ' s', 'da mensagem até a resposta', 'var(--accent-green)');
    document.getElementById('agentTools').innerHTML = a.tools.length
      ? '<table style="width:100%;"><tr><th style="text-align:left;">Função</th><th>Chamadas</th><th>Com erro</th></tr>' + a.tools.map((t) => '<tr><td>' + escapeHtml(t.name) + '</td><td style="text-align:center;">' + t.calls + '</td><td style="text-align:center;">' + (t.errors ? '<b style="color:var(--accent-red)">' + t.errors + '</b>' : '0') + '</td></tr>').join('') + '</table>'
      : '<div class="ver-desc">Nenhuma função chamada ainda.</div>';
    document.getElementById('agentOutcomes').innerHTML = Object.keys(a.outcomes).length
      ? '<table style="width:100%;">' + Object.entries(a.outcomes).map(([k, v]) => '<tr><td>' + escapeHtml(OUTCOME_LABELS[k] || k) + '</td><td style="text-align:right;">' + v + '</td></tr>').join('') + '</table>'
      : '<div class="ver-desc">Sem dados.</div>';
    document.getElementById('agentRecent').innerHTML = a.recent.length ? a.recent.map((t) => {
      const when = new Date(t.ts * 1000).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
      const stepsHtml = t.steps.map((s) => '<div class="ver-meta" style="margin:2px 0;">passo ' + s.n + ' · ' + fmtTok((s.inTok || 0) + (s.outTok || 0)) + ' tokens · ' + fmtUsd(s.costUsd || 0) + (s.tools.length ? ' → ' + s.tools.map((c) => escapeHtml(c.name) + '(' + escapeHtml(c.args) + ') ' + c.ms + 'ms' + (c.erro ? ' ⚠ ' + escapeHtml(c.erro) : '') + (c.reused ? ' (repetida)' : '')).join('; ') : ' → resposta') + '</div>').join('');
      return '<details class="ver-item" style="display:block;"><summary style="cursor:pointer;"><b>' + escapeHtml(t.asker || '?') + '</b>: ' + escapeHtml(t.question || '') + ' ' + (t.image ? '📷' : '') + ' <span class="ver-meta">· ' + when + ' · ' + t.steps.length + ' passo(s) · ' + fmtUsd(t.costUsd || 0) + ' · ' + escapeHtml(OUTCOME_LABELS[t.outcome] || t.outcome) + '</span></summary>' +
        (t.answer ? '<div class="ver-desc" style="margin-top:6px;">' + escapeHtml(t.answer) + '</div>' : '') + (t.error ? '<div class="ver-desc">Erro: ' + escapeHtml(t.error) + '</div>' : '') + stepsHtml + '</details>';
    }).join('') : '<div class="ver-desc">Ainda sem perguntas.</div>';
  } catch (err) {
    document.getElementById('agentSub').textContent = 'Não consegui carregar o agente.';
  }
}

// ---------- Backup (admin) ----------
const BK_STATUS = { ok: '✅ Feito', so_vm: '⚠️ Só na VM', sem_copia: '❌ Sem cópia', aguardando: '⏳ Aguardando', desconhecido: 'Drive não respondeu' };
const BK_VM = { guardado: 'guardado', apagado: 'já saiu pela limpeza', falhou: 'falhou ao criar', nao_tem: 'não tem' };
const BK_DRIVE = { ok: 'guardado', expirou: 'já saiu pela limpeza', falta: 'não tem', desligado: 'cópia desligada', desconhecido: 'não deu pra conferir' };
function bkMb(bytes) { return (bytes / 1024 / 1024).toFixed(1).replace('.', ',') + ' MB'; }
async function loadBackup() {
  const sub = document.getElementById('backupSub');
  sub.textContent = 'Conferindo a VM e o Google Drive…';
  try {
    const b = await fetch('/api/admin/backups').then((r) => r.json());
    if (!b.days) { sub.textContent = 'Não consegui carregar os backups.'; return; }
    sub.textContent = 'Backup de todo dia às 03h40 · só o root vê esta aba';
    const dm = (d) => d.slice(8, 10) + '/' + d.slice(5, 7);
    const card = (label, value, text, color) => '<div class="card"><div class="label"><span class="dot" style="--dot-color:' + color + '"></span>' + label + '</div><div class="value" style="font-size:26px;">' + value + '</div><div class="label">' + text + '</div></div>';
    const last = b.days.find((d) => d.status === 'ok');
    const bad = b.days.filter((d) => d.status === 'so_vm' || d.status === 'sem_copia');
    document.getElementById('backupCards').innerHTML =
      card('Último backup completo', last ? dm(last.day) : '—', last ? (last.bytes ? bkMb(last.bytes) : '') + (last.at ? ' · às ' + fmtTime(last.at).slice(-8, -3) : '') : 'nenhum ainda', last ? 'var(--accent-green)' : 'var(--accent-red)') +
      card('No Google Drive', b.drive.configured ? (b.drive.count === null ? '?' : String(b.drive.count)) : '—', b.drive.configured ? 'diários guardados por ' + b.keepRemoteDays + ' dias' : 'cópia desligada', 'var(--accent-blue)') +
      card('Na VM', String(b.localCount), 'guarda os ' + b.keepLocal + ' mais recentes', 'var(--accent-purple)') +
      card('Dias com problema', String(bad.length), bad.length ? bad.slice(0, 4).map((d) => dm(d.day)).join(', ') + (bad.length > 4 ? '…' : '') : 'nenhum', bad.length ? 'var(--accent-orange)' : 'var(--accent-green)');
    document.getElementById('backupNote').textContent = !b.drive.configured
      ? 'A cópia pro Google Drive está desligada (BACKUP_RCLONE_REMOTE no .env da VM).'
      : b.drive.live ? 'Conferido agora no Google Drive. O que ficar só na VM é reenviado na noite seguinte.'
        : 'O Google Drive não respondeu agora. ' + (b.drive.at ? 'Mostrando a última conferência, de ' + fmtTime(b.drive.at).slice(0, -3) + '.' : 'Mostrando só o que a VM sabe.');
    document.getElementById('backupDays').innerHTML = b.days.length ? b.days.map((d) => {
      const extra = d.drive === 'ok' && d.late ? ' (enviado depois)' : d.drive === 'ok' && d.attempts > 1 ? ' (na ' + d.attempts + 'ª tentativa)' : '';
      const waiting = d.status === 'aguardando';
      return '<div class="bk-row"><div class="bk-day"><b>' + dm(d.day) + '</b> <small>' + WEEKDAY_SHORT[new Date(d.day + 'T12:00:00Z').getUTCDay()] + '</small></div>' +
        '<span class="bk-tag bk-' + d.status + '">' + BK_STATUS[d.status] + '</span>' +
        '<div class="bk-place">VM: ' + (waiting && d.vm === 'nao_tem' ? 'roda às 03h40' : BK_VM[d.vm]) + (d.vm === 'guardado' && d.bytes ? ' · ' + bkMb(d.bytes) : '') + '</div>' +
        '<div class="bk-place">Drive: ' + (waiting ? 'aguardando' : BK_DRIVE[d.drive]) + extra + '</div>' +
        (d.failures.length
          ? '<div class="bk-err">' + d.failures.map((f, i) => (i + 1) + 'ª tentativa falhou às ' + fmtTime(f.at).slice(-8, -3) + ': ' + escapeHtml(f.error)).join('<br/>') + '</div>'
          : d.error ? '<div class="bk-err">' + escapeHtml(d.error) + '</div>' : '') + '</div>';
    }).join('') : '<div class="ver-desc">Nenhum backup ainda.</div>';
  } catch (err) {
    sub.textContent = 'Não consegui carregar os backups.';
  }
}

// ---------- Versoes (admin) ----------
async function loadVersions() {
  const box = document.getElementById('versionsList');
  try {
    const data = await fetch('/api/admin/versions').then((r) => r.json());
    if (!data.items) { box.textContent = 'Não consegui carregar o histórico.'; return; }
    box.innerHTML = data.items.map((v) => {
      const when = v.date ? new Date(v.date).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
      const meta = [when, v.hash].filter(Boolean).map(escapeHtml).join(' · ');
      const link = v.link ? ' · <a href="' + escapeHtml(v.link) + '" target="_blank" rel="noopener">ver no GitHub</a>' : '';
      return '<div class="ver-item"><div class="ver-num">#' + v.pr + '</div><div>' +
        '<div class="ver-title">' + escapeHtml(v.titulo) + (v.live ? '<span class="ver-live">NO AR</span>' : '') + '</div>' +
        (v.resumo ? '<div class="ver-desc">' + escapeHtml(v.resumo) + '</div>' : '') +
        '<div class="ver-meta">' + meta + link + '</div></div></div>';
    }).join('');
  } catch (err) {
    box.textContent = 'Não consegui carregar o histórico.';
  }
}

let menuData = null;

async function loadMenu() {
  if (menuData) return;
  const res = await fetch('/api/commands');
  menuData = await res.json();
  renderMenu('');
}

// ---------- Aba Aniversarios ----------
async function loadBirthdaysTab() {
  await loadMenu();
  renderBirthdaysTab(document.getElementById('bdaySearch').value);
}

var BD_MONTHS = ['Janeiro', 'Fevereiro', 'Março', 'Abril', 'Maio', 'Junho', 'Julho', 'Agosto', 'Setembro', 'Outubro', 'Novembro', 'Dezembro'];
var BD_MONTHS_SHORT = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];
var BD_WEEKDAYS = ['dom', 'seg', 'ter', 'qua', 'qui', 'sex', 'sáb'];
var BD_SIGNS = [['♑', 'Capricórnio'], ['♒', 'Aquário'], ['♓', 'Peixes'], ['♈', 'Áries'], ['♉', 'Touro'], ['♊', 'Gêmeos'], ['♋', 'Câncer'], ['♌', 'Leão'], ['♍', 'Virgem'], ['♎', 'Libra'], ['♏', 'Escorpião'], ['♐', 'Sagitário']];
var BD_SIGN_CUT = [20, 19, 21, 20, 21, 21, 23, 23, 23, 23, 22, 22];

// Signo pelo dia/mes (so pra enfeitar a lista).
function bdSign(day, month) {
  return BD_SIGNS[day >= BD_SIGN_CUT[month - 1] ? month % 12 : month - 1];
}

// Foto do aniversariante: a enviada na mao, a do membro ligado ou um "?".
function bdAvatar(b, cls) {
  if (b.photoV) return '<img class="' + cls + '" src="/birthday-photo?name=' + encodeURIComponent(b.name) + '&v=' + b.photoV + '" alt="" />';
  if (b.jid) return avatarImg(b.jid, b.member || b.name, cls);
  return '<div class="avatar-fallback avatar-unknown" title="sem membro ligado">?</div>';
}

function bdWhen(b) {
  return b.isToday ? 'hoje 🎉' : b.days === 1 ? 'amanhã' : 'em ' + b.days + ' dias';
}

function renderBirthdaysTab(query) {
  const q = query.trim().toLowerCase();
  const info = birthdayInfo(menuData.birthdays);
  const pad = (n) => String(n).padStart(2, '0');
  const all = info.list;
  const dateLabel = (b) => BD_WEEKDAYS[new Date(Date.UTC(b.year, b.month - 1, b.day)).getUTCDay()] + ', ' + b.day + ' ' + BD_MONTHS_SHORT[b.month - 1];
  const hero = document.getElementById('bdayHero');
  const overview = document.getElementById('bdayOverview');
  const listBox = document.getElementById('bdayList');

  // Faixa dos proximos aniversarios (some quando ha busca).
  if (!q && all.length > 0) {
    const upcoming = all.slice().sort((a, b) => a.days - b.days || a.month - b.month || a.day - b.day).slice(0, 6);
    const todayHas = upcoming[0].isToday;
    hero.innerHTML = '<div class="bd-sec">' + (todayHas ? '🎉 Hoje tem aniversário!' : '🎂 Próximos aniversários') + '</div><div class="bd-hero">' +
      upcoming.map((b) => {
        const sg = bdSign(b.day, b.month);
        return '<div class="bd-hcard' + (b.isNext ? ' first' : '') + (b.isToday ? ' is-today' : '') + '">' + bdAvatar(b, 'avatar-mini') +
          '<div class="bd-hname">' + escapeHtml(b.display || b.name) + '</div>' +
          '<div class="bd-hdate">' + dateLabel(b) + ' · ' + sg[0] + ' ' + sg[1] + '</div>' +
          '<div class="bd-pill">' + bdWhen(b) + '</div></div>';
      }).join('') + '</div>';
  } else {
    hero.innerHTML = '';
  }

  // Resumo + grafico de aniversarios por mes (some quando ha busca).
  if (!q && all.length > 0) {
    const counts = new Array(12).fill(0);
    all.forEach((b) => { counts[b.month - 1] += 1; });
    const max = Math.max(1, ...counts);
    const busiest = counts.indexOf(Math.max(...counts));
    overview.innerHTML = '<div class="bd-overview"><div class="bd-stats">' +
      '<div class="bd-stat"><b>' + all.length + '</b><span>cadastrados</span></div>' +
      '<div class="bd-stat"><b>' + counts[info.today.m - 1] + '</b><span>em ' + BD_MONTHS_SHORT[info.today.m - 1] + '</span></div>' +
      '<div class="bd-stat"><b>' + BD_MONTHS[busiest] + '</b><span>mês mais cheio (' + counts[busiest] + ')</span></div></div>' +
      '<div class="bd-year"><div class="bd-sec" style="margin-bottom:8px;">Aniversários por mês · toque num mês pra ir até ele</div><div class="bd-bars">' +
      counts.map((n, i) => '<div class="bd-bar' + (i + 1 === info.today.m ? ' current' : '') + (n === 0 ? ' zero' : '') + '" data-month="' + (i + 1) + '" title="' + BD_MONTHS[i] + ': ' + n + '">' +
        '<em>' + (n || '') + '</em><i style="height:' + (n === 0 ? 4 : Math.max(10, Math.round((n / max) * 78))) + 'px;"></i><small>' + BD_MONTHS_SHORT[i] + '</small></div>').join('') +
      '</div></div></div>';
  } else {
    overview.innerHTML = '';
  }

  const list = all
    .filter((b) => !q || b.name.toLowerCase().includes(q) || (b.display || '').toLowerCase().includes(q))
    .sort((a, b) => a.month - b.month || a.day - b.day);
  if (list.length === 0) {
    listBox.innerHTML = '<div class="member-empty">Nenhum aniversariante encontrado.</div>';
    return;
  }
  // Os 12 meses viram cartoes do MESMO tamanho, em ordem: a grade (CSS) pega 6 por linha em tela larga —
  // primeira linha de janeiro a junho, segunda de julho a dezembro — e 4, 3, 2 ou 1 em telas menores.
  let html = '';
  for (let month = 1; month <= 12; month++) {
    const inMonth = list.filter((b) => b.month === month);
    if (q && inMonth.length === 0) continue;
    const current = !q && month === info.today.m;
    const pastMonth = !q && month < info.today.m;
    html += '<div id="bd-m-' + month + '" class="card bd-tile' + (current ? ' current' : '') + (pastMonth ? ' past-month' : '') + (inMonth.length === 0 ? ' empty' : '') + '">' +
      '<div class="bd-th"><b>' + BD_MONTHS[month - 1] + (current ? '<em>este mês</em>' : '') + '</b><span class="bd-count">' + inMonth.length + '</span></div>' +
      (inMonth.length === 0 ? '<div class="bd-emptymsg">Sem aniversários 🎈</div>' : inMonth.map((b) => {
        const sg = bdSign(b.day, b.month);
        const nick = (b.display || b.name).toLowerCase() !== b.name.toLowerCase() ? escapeHtml(b.name) + ' · ' : '';
        return '<div class="bd-person' + (b.isToday ? ' today' : b.isNext ? ' next' : b.past ? ' past' : '') + '" title="' + escapeHtml(b.display || b.name) + '">' +
          '<span class="bd-day">' + b.day + '<small>' + BD_WEEKDAYS[new Date(Date.UTC(b.year, b.month - 1, b.day)).getUTCDay()] + '</small></span>' +
          bdAvatar(b, 'avatar-mini') +
          '<span class="bd-who"><b>' + escapeHtml(b.display || b.name) + '</b><small>' + nick + sg[0] + ' ' + sg[1] + '</small></span>' +
          '<span class="bd-when">' + (b.past && !b.isNext ? '✓' : bdWhen(b)) + '</span></div>';
      }).join('')) + '</div>';
  }
  listBox.innerHTML = '<div class="bd-grid">' + html + '</div>';
}


document.getElementById('bdayOverview').addEventListener('click', (e) => {
  const bar = e.target.closest('.bd-bar');
  if (!bar) return;
  const tile = document.getElementById('bd-m-' + bar.dataset.month);
  if (tile) tile.scrollIntoView({ behavior: 'smooth', block: 'start' });
});

document.getElementById('bdaySearch').addEventListener('input', (e) => {
  if (menuData) renderBirthdaysTab(e.target.value);
});

// Marca cada aniversariante como ja passou (este ano) / hoje / proximo / futuro,
// com quantos dias faltam (se ja passou, conta pro ano que vem — usado pra achar
// o proximo mesmo em dezembro). Data de "hoje" no fuso de Brasilia.
function birthdayInfo(birthdays) {
  const [ty, tm, td] = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date()).split('-').map(Number);
  const todayUtc = Date.UTC(ty, tm - 1, td);
  const list = birthdays.map((b) => {
    const thisYear = Date.UTC(ty, b.month - 1, b.day);
    const past = thisYear < todayUtc;
    const days = Math.round(((past ? Date.UTC(ty + 1, b.month - 1, b.day) : thisYear) - todayUtc) / 86400000);
    return { ...b, past, days, isToday: days === 0, year: past ? ty + 1 : ty };
  });
  const minDays = list.length ? Math.min(...list.map((b) => b.days)) : null;
  list.forEach((b) => { b.isNext = b.days === minDays; });
  return { list, next: list.filter((b) => b.isNext), today: { y: ty, m: tm, d: td } };
}

function renderMenu(query) {
  const q = query.trim().toLowerCase().replace(/^[!/]/, '');
  const grid = document.getElementById('menuGrid');
  const blocks = {}; // titulo da categoria -> html do cartao
  menuData.categories.forEach((cat) => {
    const items = cat.commands.filter((c) => !q || c.name.includes(q) || c.description.toLowerCase().includes(q));
    // Conteudo dinamico que mora dentro do card da categoria: audios salvos
    // no card "Áudios" (a lista de aniversariantes agora tem aba propria).
    let extra = '';
    let extraCount = 0;
    if (cat.title === 'Áudios') {
      const audios = menuData.audios.filter((a) => !q || a.includes(q));
      extraCount = audios.length;
      if (audios.length > 0) {
        extra =
          '<div class="modal-section-label" style="margin-top:14px;">Áudios salvos (mande !nome pra tocar)</div>' +
          '<div class="menu-chips">' + audios.map((a) =>
            '<span class="menu-cmd">!' + escapeHtml(a) +
            (a === 'repetido' ? '' : '<button class="chip-del admin-only" data-audio="' + escapeHtml(a) + '" title="Apagar">✕</button>') +
            '</span>'
          ).join('') + '</div>';
      }
    }
    if (items.length === 0 && extraCount === 0) return;
    blocks[cat.title] = (
      '<div class="card"><div class="menu-title">' + escapeHtml(cat.emoji) + ' ' + escapeHtml(cat.title) + '</div>' +
      items.map((c) =>
        '<div class="menu-item"><span class="menu-cmd">!' + escapeHtml(c.name) + '</span>' +
        '<div class="menu-desc">' + escapeHtml(c.description) + '</div></div>'
      ).join('') + extra + '</div>'
    );
  });
  // Colunas, da esquerda pra direita. O cartao de Áudios fica ao lado esquerdo do Outros.
  // Categoria nova que nao esteja aqui entra na ultima coluna.
  const COLUMN_LAYOUT = [['Ranking e regras', 'Eventos'], ['Aniversários'], ['Áudios'], ['Outros']];
  const placed = new Set(COLUMN_LAYOUT.flat());
  const cols = COLUMN_LAYOUT.map((titles) => titles.map((t) => blocks[t]).filter(Boolean));
  Object.keys(blocks).filter((t) => !placed.has(t)).forEach((t) => cols[cols.length - 1].push(blocks[t]));
  const html = cols.filter((c) => c.length > 0).map((c) => '<div class="menu-col">' + c.join('') + '</div>').join('');
  grid.innerHTML = html || '<div class="member-empty">Nenhum comando encontrado.</div>';
}

document.getElementById('menuSearch').addEventListener('input', (e) => {
  if (menuData) renderMenu(e.target.value);
});

document.getElementById('menuGrid').addEventListener('click', async (e) => {
  const btn = e.target.closest('.chip-del');
  if (!btn) return;
  const name = btn.dataset.audio;
  if (!confirm('Apagar o áudio !' + name + '? Não dá pra desfazer.')) return;
  try {
    const res = await fetch('/api/audios/delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'panel' },
      body: JSON.stringify({ name }),
    });
    const data = await res.json();
    if (!data.ok) { alert('Não apaguei: ' + (data.error || 'erro')); return; }
    menuData = null;
    await loadMenu();
  } catch {
    alert('Não consegui falar com o bot. Tenta de novo.');
  }
});

async function loadLogs() {
  const box = document.getElementById('logBox');
  box.textContent = 'Carregando...';
  try {
    const kind = document.getElementById('logKind').value;
    const res = await fetch('/api/logs?kind=' + kind + '&lines=120', { headers: { 'X-Requested-With': 'panel' } });
    const data = await res.json();
    box.textContent = data.lines && data.lines.length ? data.lines.join(String.fromCharCode(10)) : (data.error || 'Sem linhas.');
    box.scrollTop = box.scrollHeight;
  } catch {
    box.textContent = 'Não consegui carregar os logs.';
  }
}
document.getElementById('logRefresh').addEventListener('click', loadLogs);
document.getElementById('logKind').addEventListener('change', loadLogs);

document.getElementById('restartBtn').addEventListener('click', async () => {
  if (!confirm('Reiniciar o bot agora? Ele fica fora do ar por uns segundos.')) return;
  const msg = document.getElementById('actionMsg');
  try {
    const res = await fetch('/api/restart', { method: 'POST', headers: { 'X-Requested-With': 'panel' } });
    const data = await res.json();
    if (!data.ok) { msg.textContent = 'Não reiniciou: ' + (data.error || 'erro'); return; }
    msg.textContent = 'Reiniciando… a página recarrega sozinha.';
    setTimeout(() => location.reload(), 15000);
  } catch {
    msg.textContent = 'Não consegui falar com o bot.';
  }
});

async function loadBdayAdmin() {
  const box = document.getElementById('bdayLinks');
  try {
    const res = await fetch('/api/admin/birthday-links', { headers: { 'X-Requested-With': 'panel' } });
    if (!res.ok) { box.textContent = 'Não consegui carregar.'; return; }
    const data = await res.json();
    const pad = (n) => String(n).padStart(2, '0');
    box.innerHTML = data.birthdays.map((b, i) => {
      const tag = b.source === 'manual' ? '<span class="tag tag-manual">manual</span>'
        : b.source === 'auto' ? '<span class="tag tag-auto">automático</span>'
        : '<span class="tag tag-none">sem ligação</span>';
      const options = '<option value="">(automático)</option>' + data.members.map((m) =>
        '<option value="' + escapeHtml(m.jid) + '"' + (b.source === 'manual' && b.jid === m.jid ? ' selected' : '') + '>' + escapeHtml(m.name) + '</option>'
      ).join('');
      const photo = b.photoV
        ? '<img class="avatar-mini" src="/birthday-photo?name=' + encodeURIComponent(b.name) + '&v=' + b.photoV + '" alt="" />'
        : b.jid ? avatarImg(b.jid, b.name, 'avatar-mini') : '';
      return '<div class="bday-row">' + photo +
        '<div class="who">' + escapeHtml(b.name) + '<small>' + pad(b.day) + '/' + pad(b.month) + '</small></div>' + tag +
        '<select data-idx="' + i + '">' + options + '</select>' +
        (b.suggestions || []).map((m) => '<button class="action-btn bday-suggest" data-idx="' + i + '" data-jid="' + escapeHtml(m.jid) + '">Usar ' + escapeHtml(m.name) + '</button>').join('') +
        '</div>';
    }).join('');
    box.dataset.names = JSON.stringify(data.birthdays.map((b) => b.name));
  } catch {
    box.textContent = 'Não consegui carregar.';
  }
}

async function saveBdayLink(idx, jid) {
  const names = JSON.parse(document.getElementById('bdayLinks').dataset.names || '[]');
  try {
    const res = await fetch('/api/admin/birthday-links', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'panel' },
      body: JSON.stringify({ name: names[Number(idx)], jid: jid || null }),
    });
    const data = await res.json();
    if (!data.ok) alert('Não salvou: ' + (data.error || 'erro'));
    await loadBdayAdmin();
  } catch {
    alert('Não consegui falar com o bot. Tenta de novo.');
  }
}

document.getElementById('bdayLinks').addEventListener('click', (e) => {
  const btn = e.target.closest('.bday-suggest');
  if (btn) saveBdayLink(btn.dataset.idx, btn.dataset.jid);
});

document.getElementById('bdayLinks').addEventListener('change', async (e) => {
  const sel = e.target.closest('select');
  if (sel) saveBdayLink(sel.dataset.idx, sel.value);
});

let eventsMe = null;

function fmtEventDate(d) {
  const p = d.split('-');
  return p[2] + '/' + p[1] + '/' + p[0];
}

async function loadEvents() {
  const res = await fetch('/api/events');
  const data = await res.json();
  eventsMe = data.me;
  document.getElementById('eventsSub').textContent = data.me
    ? 'Olá, ' + data.me.name + '! Marque se você vai ou não em cada evento.'
    : 'Próximos eventos do grupo · pra marcar presença, mande !painel no grupo e abra o link que o bot te enviar no privado.';
  const grid = document.getElementById('eventsGrid');
  if (data.events.length === 0) {
    grid.innerHTML = '<div class="member-empty">Nenhum evento futuro cadastrado.</div>';
    return;
  }
  grid.innerHTML = data.events.map((e, i) => {
    const extras = Object.keys(e.extra).map((k) => '<div class="menu-desc">' + escapeHtml(k) + ': ' + escapeHtml(e.extra[k]) + '</div>').join('');
    const names = (list) => list.length ? list.map((n) => '<div>' + escapeHtml(n) + '</div>').join('') : '—';
    const buttons = data.me
      ? '<div class="rsvp-row">' +
        '<button class="rsvp-btn' + (e.myStatus === 'going' ? ' on-going' : '') + '" data-idx="' + i + '" data-status="going">✅ Vou</button>' +
        '<button class="rsvp-btn' + (e.myStatus === 'not' ? ' on-not' : '') + '" data-idx="' + i + '" data-status="not">❌ Não vou</button>' +
        '</div>'
      : '';
    return '<div class="card"><div class="menu-title">📅 ' + escapeHtml(e.title) + '</div>' +
      '<div class="menu-desc">' + fmtEventDate(e.date) + ' · ' + escapeHtml(e.time || '') + '</div>' +
      '<div class="menu-desc">📍 ' + escapeHtml(e.location || '') + '</div>' + extras +
      '<div class="modal-section-label" style="margin-top:14px;">Confirmados (' + e.attendees.length + ')</div>' +
      '<div class="people-list">' + names(e.attendees) + '</div>' +
      '<div class="modal-section-label" style="margin-top:10px;">Ausentes (' + e.absentees.length + ')</div>' +
      '<div class="people-list">' + names(e.absentees) + '</div>' + buttons +
      '<button class="action-btn event-delete" data-idx="' + i + '" style="margin-top:12px;color:#d70015;">🗑️ Excluir evento</button></div>';
  }).join('');
  grid.dataset.titles = JSON.stringify(data.events.map((e) => e.title));
}

document.getElementById('newEventBtn').addEventListener('click', () => {
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';
  overlay.onclick = (e) => { if (e.target === overlay) overlay.remove(); };
  overlay.innerHTML =
    '<div class="modal-card event-form" style="max-width:460px;">' +
    '<button class="modal-close" type="button" id="evClose">✕</button>' +
    '<div class="modal-header-name" style="margin-bottom:14px;">Criar evento</div>' +
    '<label class="ev-label">Nome do evento *</label><input id="evTitle" class="member-search ev-input" maxlength="80" placeholder="Ex.: Churrasco de fim de ano" />' +
    '<div style="display:flex;gap:10px;flex-wrap:wrap;">' +
    '<div style="flex:1;min-width:150px;"><label class="ev-label">Data *</label><input id="evDate" type="date" class="member-search ev-input" /></div>' +
    '<div style="flex:1;min-width:130px;"><label class="ev-label">Horário</label><input id="evTime" type="time" class="member-search ev-input" /></div></div>' +
    '<label class="ev-label">Local</label><input id="evPlace" class="member-search ev-input" maxlength="100" placeholder="Ex.: Casa do Thierry" />' +
    '<label class="ev-label">Detalhes extras (um por linha, "Rótulo: valor")</label>' +
    '<textarea id="evExtra" class="member-search ev-input" rows="3" placeholder="Bebida: cada um leva a sua"></textarea>' +
    '<div id="evMsg" class="menu-desc" style="margin:6px 0;color:#d70015;"></div>' +
    '<button class="action-btn" id="evSave" style="width:100%;padding:12px;font-size:15px;background:#007aff;color:#fff;border-color:#007aff;">Criar evento</button></div>';
  document.body.appendChild(overlay);
  overlay.querySelector('#evClose').addEventListener('click', () => overlay.remove());
  overlay.addEventListener('input', () => { overlay.querySelector('#evMsg').textContent = ''; });
  overlay.querySelector('#evSave').addEventListener('click', async () => {
    const msg = overlay.querySelector('#evMsg');
    const time = overlay.querySelector('#evTime').value; // "13:30" -> "13h30"
    const timeText = time ? Number(time.slice(0, 2)) + 'h' + (time.slice(3) === '00' ? '' : time.slice(3)) : '';
    const extra = {};
    overlay.querySelector('#evExtra').value.split(String.fromCharCode(10)).forEach((line) => {
      const i = line.indexOf(':');
      if (i > 0 && line.slice(i + 1).trim()) extra[line.slice(0, i).trim()] = line.slice(i + 1).trim();
    });
    msg.textContent = '';
    try {
      const res = await fetch('/api/events/create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'panel' },
        body: JSON.stringify({
          title: overlay.querySelector('#evTitle').value,
          date: overlay.querySelector('#evDate').value,
          time: timeText,
          location: overlay.querySelector('#evPlace').value,
          extra,
        }),
      });
      const data = await res.json();
      if (!data.ok) { msg.textContent = data.error || 'erro'; return; }
      overlay.remove();
      await loadEvents();
    } catch {
      msg.textContent = 'Não consegui falar com o bot. Tenta de novo.';
    }
  });
});

document.getElementById('eventsGrid').addEventListener('click', async (e) => {
  const del = e.target.closest('.event-delete');
  if (del) {
    const titles = JSON.parse(document.getElementById('eventsGrid').dataset.titles || '[]');
    const title = titles[Number(del.dataset.idx)];
    if (!confirm('Excluir o evento "' + title + '"? A lista de confirmados dele também some.')) return;
    try {
      const res = await fetch('/api/events/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'panel' },
        body: JSON.stringify({ title }),
      });
      const data = await res.json();
      if (!data.ok) { alert('Não deu: ' + (data.error || 'erro')); return; }
      await loadEvents();
    } catch {
      alert('Não consegui falar com o bot. Tenta de novo.');
    }
    return;
  }
  const btn = e.target.closest('.rsvp-btn');
  if (!btn) return;
  const titles = JSON.parse(document.getElementById('eventsGrid').dataset.titles || '[]');
  try {
    const res = await fetch('/api/events/rsvp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'panel' },
      body: JSON.stringify({ title: titles[Number(btn.dataset.idx)], status: btn.dataset.status }),
    });
    const data = await res.json();
    if (!data.ok) { alert('Não deu: ' + (data.error || 'erro')); return; }
    await loadEvents();
  } catch {
    alert('Não consegui falar com o bot. Tenta de novo.');
  }
});

async function refreshRanking() {
  const { endpoint, emptyMsg } = RANKING_RANGES[rankingRange];
  const dateParam = document.getElementById('rankingDate').value || todayBR();
  const res = await fetch(endpoint + '?date=' + dateParam);
  const data = await res.json();

  document.getElementById('rankingSubtitle').textContent = 'Dia: ' + fmtDateBR(data.date) + ' · Total de mensagens: ' + data.total;

  const list = document.getElementById('rankingList');
  const topCount = data.ranking[0]?.mensagens || 1;
  list.innerHTML = data.ranking.length
    ? data.ranking
        .map(
          (r) =>
            '<div class="ranking-row">' +
            '<div class="ranking-pos">' + r.posicao + '</div>' +
            avatarImg(r.jid, r.nome, 'avatar-mini') +
            '<div style="flex:1; min-width:0;">' +
            '<div class="ranking-name">' + escapeHtml(r.nome) + '</div>' +
            '<div class="ranking-bar-track"><div class="ranking-bar-fill" style="width:' + Math.round((r.mensagens / topCount) * 100) + '%"></div></div>' +
            '</div>' +
            '<div style="text-align:right;">' +
            '<div class="ranking-count">' + r.mensagens + '</div>' +
            '<div style="font-size:11px; color:var(--text-secondary); font-weight:600;">' + r.percentual + '%</div>' +
            '</div>' +
            '</div>'
        )
        .join('')
    : '<div class="label" style="font-style:italic;">' + emptyMsg + '</div>';
}

document.querySelectorAll('#rankingToggle > .range-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('#rankingToggle > .range-btn').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    rankingRange = btn.dataset.range;
    refreshRanking();
  });
});

document.getElementById('rankingDate').value = todayBR();
document.getElementById('rankingDate').max = todayBR();
document.getElementById('rankingDate').addEventListener('change', (e) => {
  if (e.target.value) refreshRanking();
});

// 15s em vez de 5s — a VM tem CPU/RAM bem apertados, e atualizar a cada 5s
// so importa enquanto alguem esta de olho no painel. 15s ainda parece "ao
// vivo" pra esse uso (status do bot, ranking do dia), so com 1/3 das
// requisicoes.
const DASHBOARD_REFRESH_MS = 15000;
refresh();
refreshRanking();
setInterval(refresh, DASHBOARD_REFRESH_MS);
setInterval(refreshRanking, DASHBOARD_REFRESH_MS);
setInterval(() => refreshChart(document.getElementById('chartDate').value || todayBR()), DASHBOARD_REFRESH_MS);
</script>
</body>
</html>`;

// Pagina de login — mesmo estilo "Apple glass" do painel, so que com um
// cartao de vidro centralizado em vez do dashboard inteiro.
function renderLoginPage(hasError) {
  return `<!doctype html>
<html lang="pt-BR">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Entrar — Bothierry</title>
${FAVICON_TAGS}
<style>
  :root {
    color-scheme: light;
    --bg-gradient:
      radial-gradient(1200px 700px at 12% -10%, rgba(0,122,255,.16), transparent 60%),
      radial-gradient(1000px 650px at 95% 0%, rgba(175,82,222,.14), transparent 55%),
      radial-gradient(900px 600px at 50% 100%, rgba(52,199,89,.12), transparent 60%),
      linear-gradient(180deg, #eef1f6 0%, #e9edf5 100%);
    --text-primary: rgba(0,0,0,.85);
    --text-secondary: rgba(60,60,67,.6);
    --glass-bg: rgba(255,255,255,.62);
    --glass-border: rgba(255,255,255,.6);
    --glass-shadow: 0 8px 32px rgba(31,41,55,.12), inset 0 1px 0 rgba(255,255,255,.7);
    --accent-blue: #007aff;
    --accent-red: #ff3b30;
    --accent-purple: #af52de;
    --ease-out: cubic-bezier(0.23, 1, 0.32, 1);
  }
  * { box-sizing: border-box; }
  @media (prefers-reduced-motion: reduce) {
    *, *::before, *::after { animation-duration: 0.01ms !important; transition-duration: 0.01ms !important; }
  }
  @keyframes float-blob {
    0%, 100% { transform: translate(0,0) scale(1); }
    50% { transform: translate(24px,-18px) scale(1.06); }
  }
  @keyframes fade-up {
    from { opacity: 0; transform: translateY(14px); }
    to { opacity: 1; transform: translateY(0); }
  }
  @keyframes shake {
    10%, 90% { transform: translateX(-1px); }
    20%, 80% { transform: translateX(2px); }
    30%, 50%, 70% { transform: translateX(-4px); }
    40%, 60% { transform: translateX(4px); }
  }
  .blob { position: fixed; border-radius: 50%; filter: blur(10px); pointer-events: none; z-index: 0; animation: float-blob 16s ease-in-out infinite; }
  .blob-1 { top: -120px; left: -100px; width: 420px; height: 420px; background: radial-gradient(circle at 30% 30%, rgba(0,122,255,.30), rgba(0,122,255,0) 70%); }
  .blob-2 { bottom: -160px; right: -140px; width: 480px; height: 480px; background: radial-gradient(circle at 60% 40%, rgba(175,82,222,.26), rgba(175,82,222,0) 70%); animation-direction: reverse; animation-duration: 20s; }
  body {
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Display", "SF Pro Text", "Segoe UI", Roboto, sans-serif;
    background: var(--bg-gradient);
    background-attachment: fixed;
    color: var(--text-primary);
    margin: 0;
    min-height: 100vh;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 24px;
    -webkit-font-smoothing: antialiased;
    position: relative;
  }
  .login-card {
    position: relative;
    z-index: 1;
    width: 100%;
    max-width: 360px;
    background: var(--glass-bg);
    -webkit-backdrop-filter: blur(24px) saturate(180%);
    backdrop-filter: blur(24px) saturate(180%);
    border: 1px solid var(--glass-border);
    box-shadow: var(--glass-shadow);
    border-radius: 22px;
    padding: 36px 32px;
    animation: fade-up .5s var(--ease-out);
    ${hasError ? 'animation: fade-up .5s var(--ease-out), shake .4s var(--ease-out) .5s;' : ''}
  }
  .login-logo {
    width: 56px; height: 56px; border-radius: 16px; object-fit: cover;
    display: block; margin: 0 auto 16px;
    box-shadow: 0 6px 18px rgba(0,0,0,.12);
  }
  .login-title { font-size: 20px; font-weight: 700; letter-spacing: -.01em; text-align: center; margin: 0 0 4px; }
  .login-sub { font-size: 13px; color: var(--text-secondary); text-align: center; margin: 0 0 28px; }
  .field { margin-bottom: 14px; }
  .field label { display: block; font-size: 12px; font-weight: 600; color: var(--text-secondary); margin-bottom: 6px; padding-left: 2px; }
  .field input {
    width: 100%;
    font-size: 15px;
    font-family: inherit;
    padding: 12px 14px;
    border-radius: 12px;
    border: 1px solid rgba(60,60,67,.14);
    background: rgba(255,255,255,.7);
    color: var(--text-primary);
    outline: none;
    transition: border-color .15s var(--ease-out), box-shadow .15s var(--ease-out), background .15s var(--ease-out);
  }
  .field input:focus {
    border-color: var(--accent-blue);
    background: rgba(255,255,255,.95);
    box-shadow: 0 0 0 4px rgba(0,122,255,.14);
  }
  .error-msg {
    display: ${hasError ? 'flex' : 'none'};
    align-items: center;
    gap: 6px;
    font-size: 12.5px;
    font-weight: 600;
    color: var(--accent-red);
    background: rgba(255,59,48,.1);
    border-radius: 10px;
    padding: 9px 12px;
    margin-bottom: 16px;
  }
  .submit-btn {
    width: 100%;
    font-size: 15px;
    font-weight: 700;
    font-family: inherit;
    color: #fff;
    background: linear-gradient(135deg, var(--accent-blue), var(--accent-purple));
    border: none;
    border-radius: 12px;
    padding: 13px;
    margin-top: 6px;
    cursor: pointer;
    box-shadow: 0 6px 16px rgba(0,122,255,.28);
    transition: transform .15s var(--ease-out), box-shadow .15s var(--ease-out), opacity .15s var(--ease-out);
  }
  .submit-btn:hover { transform: translateY(-1px); box-shadow: 0 8px 22px rgba(0,122,255,.34); }
  .submit-btn:active { transform: translateY(0); opacity: .9; }
  .login-footer { text-align: center; font-size: 11px; color: var(--text-secondary); margin-top: 22px; opacity: .7; }
</style>
</head>
<body>
  <div class="blob blob-1"></div>
  <div class="blob blob-2"></div>
  <div class="login-card">
    <img src="/bot-photo.png" alt="Bothierry" class="login-logo" onerror="this.style.display='none'" />
    <div class="login-title">Painel Bothierry</div>
    <div class="login-sub">Entre com suas credenciais para continuar</div>
    <div class="error-msg">⚠️ Usuário ou senha incorretos</div>
    <form method="POST" action="/login">
      <div class="field">
        <label for="user">Usuário</label>
        <input type="text" id="user" name="user" autocomplete="username" autofocus required />
      </div>
      <div class="field">
        <label for="pass">Senha</label>
        <input type="password" id="pass" name="pass" autocomplete="current-password" required />
      </div>
      <button type="submit" class="submit-btn">Entrar</button>
    </form>
    <div class="login-footer">Acesso restrito · Bothierry</div>
  </div>
</body>
</html>`;
}

// Links de acesso gerados pelo !painel: uso unico, valem 5 minutos e ficam so
// em memoria (reiniciar o bot invalida todos, o que e o desejado).
const LOGIN_TOKEN_TTL_MS = 5 * 60 * 1000;
const LOGIN_TOKEN_COOLDOWN_MS = 20 * 1000;
const loginTokens = new Map(); // token -> { jid, name, expires }
const lastTokenByJid = new Map(); // jid -> timestamp

// Escape de HTML no servidor (a pagina /entrar mostra o nome vindo do WhatsApp).
function escapeHtmlServer(str) {
  return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function pruneLoginTokens() {
  const now = Date.now();
  for (const [token, entry] of loginTokens) if (entry.expires < now) loginTokens.delete(token);
  for (const [jid, ts] of lastTokenByJid) if (now - ts > LOGIN_TOKEN_COOLDOWN_MS) lastTokenByJid.delete(jid);
}

// Chamado pelo !painel. Retorna { token } ou { wait: segundos } se a pessoa
// pediu outro link cedo demais. Pedir um novo invalida o anterior da pessoa.
export function createLoginToken({ jid, name }) {
  pruneLoginTokens();
  const last = lastTokenByJid.get(jid);
  if (last && Date.now() - last < LOGIN_TOKEN_COOLDOWN_MS) {
    return { wait: Math.ceil((LOGIN_TOKEN_COOLDOWN_MS - (Date.now() - last)) / 1000) };
  }
  for (const [token, entry] of loginTokens) if (entry.jid === jid) loginTokens.delete(token);
  const token = crypto.randomBytes(24).toString('base64url');
  loginTokens.set(token, { jid, name, expires: Date.now() + LOGIN_TOKEN_TTL_MS });
  lastTokenByJid.set(jid, Date.now());
  return { token };
}

function peekLoginToken(token) {
  pruneLoginTokens();
  return typeof token === 'string' ? loginTokens.get(token) || null : null;
}

// Pagina simples (mesmo visual do login) usada pelo /entrar. O link do WhatsApp
// abre uma pagina com um botao — o token so e gasto no clique (POST), pra
// previa de link ou robo que apenas abra a URL nao queimar o acesso da pessoa.
function renderEntrarPage({ title, message, token }) {
  const form = token
    ? '<form method="POST" action="/entrar"><input type="hidden" name="t" value="' + token + '" /><button type="submit" class="submit-btn">Entrar no painel</button></form>'
    : '';
  const card =
    '<div class="login-card"><img src="/bot-photo.png" alt="Bothierry" class="login-logo" onerror="this.style.display=\'none\'" />' +
    '<div class="login-title">' + title + '</div><div class="login-sub">' + message + '</div>' + form +
    '<div class="login-footer">Acesso por link · Bothierry</div></div>';
  return renderLoginPage(false).replace(/<div class="login-card">[\s\S]*<\/div>\s*<\/body>/, () => card + '\n</body>');
}

// Valida os dados de um evento novo vindo do formulario do painel (admin).
// Retorna { event } ou { error }. Mesmo formato do !addevento do WhatsApp.
function validateNewEvent(data) {
  const text = (v, max) => (typeof v === 'string' ? v.trim().replace(/\s+/g, ' ').slice(0, max) : '');
  const title = text(data.title, 80);
  if (title.length < 2) return { error: 'dê um nome ao evento' };
  if (eventTitleExists(title)) return { error: 'já existe um evento com esse nome (o nome identifica o evento)' };
  const date = typeof data.date === 'string' ? data.date.trim() : '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(`${date}T12:00:00Z`)) || new Date(`${date}T12:00:00Z`).toISOString().slice(0, 10) !== date) {
    return { error: 'data inválida' };
  }
  if (date < getBrasiliaToday()) return { error: 'essa data já passou' };
  const extra = {};
  if (data.extra && typeof data.extra === 'object') {
    for (const [label, value] of Object.entries(data.extra).slice(0, 10)) {
      const l = text(label, 30);
      const v = text(value, 100);
      if (l && v) extra[l] = v;
    }
  }
  return {
    event: {
      title,
      date,
      location: text(data.location, 100) || '(local não informado)',
      time: text(data.time, 20) || '(horário não informado)',
      extra,
    },
  };
}

// Acoes de administracao do painel (apagar audio, reiniciar, ver logs) — so
// aceitas via POST/GET com o cabecalho X-Requested-With (o fetch do proprio
// painel manda; um formulario/imagem de outro site nao consegue), alem do
// login por cookie que ja protege todas as rotas.
function isPanelRequest(req) {
  return req.headers['x-requested-with'] === 'panel';
}

function readJsonBody(req, callback) {
  let body = '';
  req.on('data', (chunk) => {
    body += chunk;
    if (body.length > 10_000) req.destroy();
  });
  req.on('end', () => {
    try {
      callback(null, body ? JSON.parse(body) : {});
    } catch (err) {
      callback(err);
    }
  });
}

// Corpo cru (upload de foto), com limite de tamanho; passa { tooLarge } se estourar.
const PHOTO_UPLOAD_MAX_BYTES = 15 * 1024 * 1024;
function readRawBody(req, maxBytes, callback) {
  const chunks = [];
  let size = 0;
  let aborted = false;
  req.on('data', (chunk) => {
    if (aborted) return;
    size += chunk.length;
    if (size > maxBytes) {
      aborted = true;
      callback({ tooLarge: true });
      req.resume(); // descarta o resto sem derrubar a conexao antes da resposta
      return;
    }
    chunks.push(chunk);
  });
  req.on('end', () => { if (!aborted) callback(null, Buffer.concat(chunks)); });
  req.on('error', () => { if (!aborted) { aborted = true; callback({ failed: true }); } });
}

function sendJson(res, status, payload) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(payload));
}

// Ultimas linhas do log do PM2 (saida normal ou erros). Le so o final do
// arquivo (logs crescem muito numa VM pequena) e tira as linhas "[debug]",
// que trazem o texto das mensagens do grupo — nao faz sentido mostrar isso
// aqui, e polui o log.
const LOG_TAIL_BYTES = 256 * 1024;
async function readLogTail(kind, maxLines) {
  const pm2Home = process.env.PM2_HOME || path.join(os.homedir(), '.pm2');
  const file = path.join(pm2Home, 'logs', `Bothierry-${kind === 'error' ? 'error' : 'out'}.log`);
  const handle = await fs.promises.open(file, 'r');
  try {
    const { size } = await handle.stat();
    const length = Math.min(size, LOG_TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, size - length);
    return buffer
      .toString('utf-8')
      .split('\n')
      .filter((line) => line && !line.includes('[debug]'))
      .slice(-maxLines);
  } finally {
    await handle.close();
  }
}

/**
 * Sobe um servidor HTTP local, bem simples, com um painel de monitoramento
 * (status de conexao, uptime, mensagens por hora, eventos recentes). So
 * modulo nativo 'http' — nenhuma dependencia nova no projeto.
 */
export function startDashboardServer(
  port,
  {
    getCommandsMenu = () => ({ categories: [], audios: [], birthdays: [] }),
    deleteAudio = () => ({ ok: false, error: 'indisponível' }),
    announceEvent = async () => {},
    getPairingQr = () => null,
    getHealth = () => ({ connected: true, since: Date.now(), loggedOut: false }),
    getQueueStats = () => null,
  } = {},
) {
  const server = http.createServer((req, res) => {
    const ip = req.socket.remoteAddress || 'unknown';
    const urlObj = new URL(req.url, 'http://localhost');

    // Saude do bot: publica e sem login, pra um monitor externo (UptimeRobot etc.) avisar quando o
    // WhatsApp cair. 200 = conectado; 503 = desconectado ou deslogado. Nao expoe nada alem disso.
    if (req.method === 'GET' && urlObj.pathname === '/health') {
      const h = getHealth();
      const body = JSON.stringify({ status: h.connected ? 'ok' : h.loggedOut ? 'deslogado' : 'desconectado', desdeSeg: Math.round((Date.now() - h.since) / 1000) });
      res.writeHead(h.connected ? 200 : 503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(body);
      return;
    }

    // Favicon: publico (a pagina de login tambem usa) e antes de qualquer checagem de login.
    if (req.method === 'GET' && /^\/(favicon\.ico|favicon-32\.png|apple-touch-icon\.png)$/.test(urlObj.pathname)) {
      getFavicon(urlObj.pathname)
        .then((png) => {
          res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400' });
          res.end(png);
        })
        .catch(() => {
          res.writeHead(404);
          res.end();
        });
      return;
    }

    if (urlObj.pathname === '/login' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(renderLoginPage(urlObj.searchParams.get('error') === '1'));
      return;
    }

    if (urlObj.pathname === '/login' && req.method === 'POST') {
      if (isRateLimited(ip)) {
        res.writeHead(429, { 'Content-Type': 'text/plain', 'Retry-After': '300' });
        res.end('Muitas tentativas de login — tente novamente em alguns minutos.');
        return;
      }
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
        if (body.length > 10_000) req.destroy(); // corpo absurdamente grande, corta
      });
      req.on('end', () => {
        const params = new URLSearchParams(body);
        const user = params.get('user') || '';
        const pass = params.get('pass') || '';
        const isAdminLogin = ADMIN_PASS !== '' && safeEqual(user, ADMIN_USER) && safeEqual(pass, ADMIN_PASS);
        const isViewerLogin = safeEqual(user, DASHBOARD_USER) && safeEqual(pass, DASHBOARD_PASS);
        if (isAdminLogin || isViewerLogin) {
          res.writeHead(302, {
            'Set-Cookie': `${SESSION_COOKIE_NAME}=${makeSessionCookieValue(isAdminLogin ? 'admin' : 'viewer')}; HttpOnly; Path=/; Max-Age=${Math.floor(SESSION_MAX_AGE_MS / 1000)}; SameSite=Lax`,
            Location: '/',
          });
          res.end();
        } else {
          recordFailedLogin(ip);
          res.writeHead(302, { Location: '/login?error=1' });
          res.end();
        }
      });
      return;
    }

    if (urlObj.pathname === '/entrar' && req.method === 'GET') {
      const entry = peekLoginToken(urlObj.searchParams.get('t'));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        entry
          ? renderEntrarPage({ title: 'Olá, ' + escapeHtmlServer(entry.name ? formatDisplayName(entry.name) : 'amigo') + '!', message: 'Toque no botão pra entrar no painel e marcar presença nos eventos.', token: urlObj.searchParams.get('t') })
          : renderEntrarPage({ title: 'Link expirado', message: 'Esse link já foi usado ou venceu. Mande !painel no grupo pra receber outro.' }),
      );
      return;
    }

    if (urlObj.pathname === '/entrar' && req.method === 'POST') {
      if (isRateLimited(ip)) {
        res.writeHead(429, { 'Content-Type': 'text/plain', 'Retry-After': '300' });
        res.end('Muitas tentativas — tente novamente em alguns minutos.');
        return;
      }
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
        if (body.length > 10_000) req.destroy();
      });
      req.on('end', () => {
        const token = new URLSearchParams(body).get('t') || '';
        const entry = peekLoginToken(token);
        if (!entry) {
          recordFailedLogin(ip);
          res.writeHead(302, { Location: '/entrar?t=' });
          res.end();
          return;
        }
        loginTokens.delete(token); // uso unico
        console.log(`[painel] ${entry.name || entry.jid} entrou pelo link do !painel`);
        res.writeHead(302, {
          'Set-Cookie': `${SESSION_COOKIE_NAME}=${makeSessionCookieValue('member', { jid: entry.jid, name: entry.name })}; HttpOnly; Path=/; Max-Age=${Math.floor(SESSION_MAX_AGE_MS / 1000)}; SameSite=Lax`,
          Location: '/',
        });
        res.end();
      });
      return;
    }

    if (urlObj.pathname === '/logout') {
      res.writeHead(302, { 'Set-Cookie': `${SESSION_COOKIE_NAME}=; HttpOnly; Path=/; Max-Age=0`, Location: '/login' });
      res.end();
      return;
    }

    if (isRateLimited(ip)) {
      res.writeHead(429, { 'Content-Type': 'text/plain', 'Retry-After': '300' });
      res.end('Muitas tentativas de login — tente novamente em alguns minutos.');
      return;
    }
    if (!isAuthorized(req)) {
      res.writeHead(302, { Location: '/login' });
      res.end();
      return;
    }

    if (req.url === '/api/metrics') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(getDashboardData()));
    } else if (req.url.startsWith('/api/messages-per-hour')) {
      const url = new URL(req.url, 'http://localhost');
      const date = url.searchParams.get('date') || new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date());
      const groupJid = getMainGroupJid();
      const topSenderPerHour = groupJid ? getTopSenderPerHour(groupJid, date) : {};
      // Formata o nome de exibicao aqui (camada de apresentacao), sem mexer
      // no sender_name bruto guardado no historico.
      for (const hour of Object.keys(topSenderPerHour)) {
        const top = topSenderPerHour[hour];
        if (top) top.senderName = formatDisplayName(top.senderName);
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ date, hours: getMessagesPerHourForDate(date), topSenderPerHour }));
    } else if (req.url.startsWith('/api/ranking-full')) {
      const url = new URL(req.url, 'http://localhost');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(getTodayRanking(0, 24, url.searchParams.get('date'))));
    } else if (req.url.startsWith('/api/ranking')) {
      const url = new URL(req.url, 'http://localhost');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(getTodayRanking(8, 18, url.searchParams.get('date'))));
    } else if (req.url.startsWith('/api/trend')) {
      const url = new URL(req.url, 'http://localhost');
      const days = Math.min(Math.max(Number(url.searchParams.get('days')) || 14, 1), 90);
      const groupJid = getMainGroupJid();
      const trend = groupJid ? getMessageTrend(groupJid, days) : { dates: [], series: [] };
      trend.series = trend.series.map((s) => ({ ...s, name: formatDisplayName(s.name) }));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(trend));
    } else if (req.url.startsWith('/api/wordcloud')) {
      const url = new URL(req.url, 'http://localhost');
      const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date());
      const asked = url.searchParams.get('date');
      const date = asked && /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(asked) ? asked : today;
      const groupJid = getMainGroupJid();
      const cloud = groupJid ? buildWordCloud(getTextsForDate(groupJid, date)) : { totalMessages: 0, distinctWords: 0, words: [] };
      sendJson(res, 200, { date, ...cloud });
    } else if (req.url.startsWith('/api/profile-wrapped.png')) {
      // Cartao Wrapped da pessoa (o mesmo do !wrapped), desenhado na hora.
      const jid = new URL(req.url, 'http://localhost').searchParams.get('jid');
      const groupJid = getMainGroupJid();
      const year = Number(new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date()).slice(0, 4));
      const stats = groupJid && jid ? computeWrapped(getAllRecordsForGroup(groupJid), year)?.people.get(jid) : null;
      if (!stats) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('sem dados');
      } else {
        (async () => {
          let photoUri = null;
          try {
            const photoPath = getUploadedPhotoMap().get(jid) || getAvatarPath(jid);
            if (photoPath) photoUri = await photoToDataUri(await fs.promises.readFile(photoPath));
          } catch {
            // sem foto: o cartao usa a inicial
          }
          res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' });
          res.end(renderWrappedPersonCard(stats, year, photoUri));
        })().catch(() => {
          res.writeHead(500);
          res.end();
        });
      }
    } else if (req.url.startsWith('/api/profile?') || req.url === '/api/profile') {
      const jid = new URL(req.url, 'http://localhost').searchParams.get('jid');
      const groupJid = getMainGroupJid();
      const profile = groupJid && jid ? buildProfile(getAllRecordsForGroup(groupJid), jid) : null;
      if (!profile) return sendJson(res, 404, { error: 'sem mensagens dessa pessoa' });
      profile.insults = getInsultStatsByJid(jid); // historico de insultos ao bot / expulsoes (null se nunca)
      sendJson(res, 200, profile);
    } else if (req.url === '/api/admin/versions' && req.method === 'GET') {
      if (!isAdmin(req)) return sendJson(res, 403, { error: 'só o administrador pode ver isso' });
      sendJson(res, 200, getVersionHistory());
    } else if (req.url === '/api/admin/backups' && req.method === 'GET') {
      if (!isAdmin(req)) return sendJson(res, 403, { error: 'só o administrador pode ver isso' });
      getBackupOverview()
        .then((data) => sendJson(res, 200, data))
        .catch((err) => {
          console.error('Erro ao montar a aba Backup:', err);
          sendJson(res, 500, { error: 'não consegui ler os backups' });
        });
    } else if (req.url === '/api/admin/usage' && req.method === 'GET') {
      if (!isAdmin(req)) return sendJson(res, 403, { error: 'só o administrador pode ver isso' });
      sendJson(res, 200, getUsageSummary());
    } else if (req.url === '/api/admin/queue' && req.method === 'GET') {
      if (!isAdmin(req)) return sendJson(res, 403, { error: 'só o administrador pode ver isso' });
      sendJson(res, 200, getQueueStats() || {});
    } else if (req.url === '/api/admin/agent' && req.method === 'GET') {
      if (!isAdmin(req)) return sendJson(res, 403, { error: 'só o administrador pode ver isso' });
      sendJson(res, 200, getAgentOverview());
    } else if (req.url === '/api/admin/qr' && req.method === 'GET') {
      // QR de pareamento do WhatsApp: so existe enquanto o bot esta deslogado esperando leitura.
      if (!isAdmin(req)) return sendJson(res, 403, { error: 'só o administrador pode ver isso' });
      const current = getPairingQr();
      sendJson(res, 200, current ? { waiting: true, svg: qrToSvg(current.qr), ageSec: Math.round((Date.now() - current.at) / 1000) } : { waiting: false });
    } else if (req.url === '/api/me') {
      const session = getSession(req);
      sendJson(res, 200, { role: session?.role || 'viewer', name: session?.role === 'member' ? session.name : null });
    } else if (req.url === '/api/events') {
      const session = getSession(req);
      const me = session?.role === 'member' ? session : null;
      const today = getBrasiliaToday();
      const events = loadEvents()
        .filter((e) => e.date >= today)
        .sort((a, b) => a.date.localeCompare(b.date))
        .map((e) => ({
          title: e.title,
          date: e.date,
          time: e.time,
          location: e.location,
          extra: e.extra || {},
          attendees: (e.attendees || []).map((a) => formatDisplayName(a.name)),
          absentees: (e.absentees || []).map((a) => formatDisplayName(a.name)),
          myStatus: me
            ? (e.attendees || []).some((a) => a.jid === me.jid) ? 'going'
              : (e.absentees || []).some((a) => a.jid === me.jid) ? 'not' : null
            : null,
        }));
      sendJson(res, 200, { me: me ? { name: formatDisplayName(me.name) } : null, events });
    } else if (req.url === '/api/events/create' && req.method === 'POST') {
      // Qualquer pessoa com acesso ao painel (login ja exigido acima) pode criar evento.
      if (!isPanelRequest(req)) return sendJson(res, 403, { ok: false, error: 'requisição inválida' });
      const session = getSession(req);
      readJsonBody(req, (err, data) => {
        if (err || !data || typeof data !== 'object') return sendJson(res, 400, { ok: false, error: 'pedido inválido' });
        const result = validateNewEvent(data);
        if (result.error) return sendJson(res, 400, { ok: false, error: result.error });
        addEvent(result.event);
        const createdBy = session?.role === 'member' ? formatDisplayName(session.name) : null;
        console.log(`[painel] evento criado${createdBy ? ' por ' + createdBy : ''}: "${result.event.title}" (${result.event.date})`);
        // Avisa no WhatsApp; se o aviso falhar, o evento ja foi criado.
        Promise.resolve(announceEvent(result.event, createdBy)).catch((e) => console.error('Erro ao avisar evento novo no grupo:', e));
        sendJson(res, 200, { ok: true });
      });
    } else if (req.url === '/api/events/delete' && req.method === 'POST') {
      if (!isPanelRequest(req)) return sendJson(res, 403, { ok: false, error: 'requisição inválida' });
      readJsonBody(req, (err, data) => {
        if (err || typeof data.title !== 'string') return sendJson(res, 400, { ok: false, error: 'pedido inválido' });
        if (!deleteEvent(data.title)) return sendJson(res, 404, { ok: false, error: 'evento não encontrado' });
        console.log(`[painel] evento apagado: "${data.title}"`);
        sendJson(res, 200, { ok: true });
      });
    } else if (req.url === '/api/events/rsvp' && req.method === 'POST') {
      const session = getSession(req);
      if (session?.role !== 'member') return sendJson(res, 403, { ok: false, error: 'entre pelo link do !painel pra marcar presença' });
      if (!isPanelRequest(req)) return sendJson(res, 403, { ok: false, error: 'requisição inválida' });
      readJsonBody(req, (err, data) => {
        if (err || typeof data.title !== 'string' || (data.status !== 'going' && data.status !== 'not')) {
          return sendJson(res, 400, { ok: false, error: 'pedido inválido' });
        }
        const person = { jid: session.jid, name: session.name };
        const updated = (data.status === 'going' ? addAttendee : addAbsentee)(data.title, person);
        if (!updated) return sendJson(res, 404, { ok: false, error: 'evento não encontrado' });
        console.log(`[painel] ${person.name} marcou ${data.status === 'going' ? 'presença' : 'ausência'} em "${data.title}"`);
        sendJson(res, 200, { ok: true });
      });
    } else if (req.url === '/api/audios/delete' && req.method === 'POST') {
      if (!isAdmin(req)) return sendJson(res, 403, { ok: false, error: 'só o administrador pode fazer isso' });
      if (!isPanelRequest(req)) return sendJson(res, 403, { ok: false, error: 'requisição inválida' });
      readJsonBody(req, (err, data) => {
        if (err || typeof data.name !== 'string') return sendJson(res, 400, { ok: false, error: 'pedido inválido' });
        const result = deleteAudio(data.name);
        console.log(`[painel] apagar áudio "${data.name}": ${result.ok ? 'ok' : result.error}`);
        sendJson(res, result.ok ? 200 : 400, result);
      });
    } else if (req.url === '/api/restart' && req.method === 'POST') {
      if (!isAdmin(req)) return sendJson(res, 403, { ok: false, error: 'só o administrador pode fazer isso' });
      if (!isPanelRequest(req)) return sendJson(res, 403, { ok: false, error: 'requisição inválida' });
      // So reinicia se estiver rodando sob o PM2 (que sobe o processo de novo);
      // fora dele, sair derrubaria o bot de vez.
      if (process.env.pm_id === undefined) return sendJson(res, 409, { ok: false, error: 'o bot não está rodando no PM2' });
      console.log('[painel] reinício do bot pedido pelo painel');
      sendJson(res, 200, { ok: true });
      setTimeout(() => process.exit(0), 500);
    } else if (req.url.startsWith('/api/logs')) {
      if (!isAdmin(req)) return sendJson(res, 403, { lines: [], error: 'só o administrador pode ver os logs' });
      const url = new URL(req.url, 'http://localhost');
      const kind = url.searchParams.get('kind') === 'error' ? 'error' : 'out';
      const lines = Math.min(Math.max(Number(url.searchParams.get('lines')) || 100, 10), 300);
      readLogTail(kind, lines)
        .then((list) => sendJson(res, 200, { lines: list }))
        .catch((e) => sendJson(res, 500, { lines: [], error: e.code === 'ENOENT' ? 'arquivo de log não encontrado' : 'não consegui ler o log' }));
    } else if (req.url === '/api/admin/birthday-links' && req.method === 'GET') {
      if (!isAdmin(req)) return sendJson(res, 403, { error: 'só o administrador pode ver isso' });
      const members = getMembersWithExtras();
      const birthdays = [...loadBirthdays()]
        .sort((a, b) => a.month - b.month || a.day - b.day)
        .map((b) => {
          const match = resolveBirthdayMember(b, members);
          return {
            name: b.name, day: b.day, month: b.month, jid: match?.jid || null, source: match?.source || null,
            suggestions: match ? [] : suggestBirthdayMembers(b, members),
            photoV: birthdayPhotoVersion(b.name),
          };
        });
      sendJson(res, 200, {
        birthdays,
        members: members.map((m) => ({ jid: m.jid, name: formatDisplayName(m.name) })).sort((a, b) => a.name.localeCompare(b.name, 'pt-BR')),
      });
    } else if (req.url === '/api/admin/birthday-links' && req.method === 'POST') {
      if (!isAdmin(req)) return sendJson(res, 403, { ok: false, error: 'só o administrador pode fazer isso' });
      if (!isPanelRequest(req)) return sendJson(res, 403, { ok: false, error: 'requisição inválida' });
      readJsonBody(req, (err, data) => {
        if (err || typeof data.name !== 'string' || (data.jid !== null && typeof data.jid !== 'string')) {
          return sendJson(res, 400, { ok: false, error: 'pedido inválido' });
        }
        const exists = loadBirthdays().some((b) => normalizeName(b.name) === normalizeName(data.name));
        if (!exists) return sendJson(res, 404, { ok: false, error: 'aniversariante não encontrado' });
        const members = getMembersWithExtras();
        if (data.jid && !members.some((m) => m.jid === data.jid)) return sendJson(res, 400, { ok: false, error: 'membro não encontrado' });
        setBirthdayLink(data.name, data.jid || null);
        invalidateUploadedPhotoMap();
        console.log(`[painel] ligação do aniversariante "${data.name}": ${data.jid || 'automático'}`);
        sendJson(res, 200, { ok: true });
      });
    } else if (req.url === '/api/admin/extra-members' && req.method === 'POST') {
      if (!isAdmin(req)) return sendJson(res, 403, { ok: false, error: 'só o administrador pode fazer isso' });
      if (!isPanelRequest(req)) return sendJson(res, 403, { ok: false, error: 'requisição inválida' });
      readJsonBody(req, (err, data) => {
        if (err || typeof data.name !== 'string') return sendJson(res, 400, { ok: false, error: 'pedido inválido' });
        const result = addExtraMember(data.name);
        if (result.ok) {
          invalidateUploadedPhotoMap();
          console.log(`[painel] pessoa adicionada na mão: "${result.member.name}"`);
        }
        sendJson(res, result.ok ? 200 : 400, result);
      });
    } else if (req.url.startsWith('/api/admin/extra-members/delete') && req.method === 'POST') {
      if (!isAdmin(req)) return sendJson(res, 403, { ok: false, error: 'só o administrador pode fazer isso' });
      if (!isPanelRequest(req)) return sendJson(res, 403, { ok: false, error: 'requisição inválida' });
      req.resume();
      const jid = new URL(req.url, 'http://localhost').searchParams.get('jid') || '';
      if (!removeExtraMember(jid)) return sendJson(res, 404, { ok: false, error: 'pessoa não encontrada (só dá pra remover as adicionadas na mão)' });
      deleteMemberPhoto(jid);
      invalidateUploadedPhotoMap();
      console.log(`[painel] pessoa adicionada na mão removida: ${jid}`);
      sendJson(res, 200, { ok: true });
    } else if (req.url.startsWith('/api/admin/member-photo') && req.method === 'POST') {
      if (!isAdmin(req)) return sendJson(res, 403, { ok: false, error: 'só o administrador pode fazer isso' });
      if (!isPanelRequest(req)) return sendJson(res, 403, { ok: false, error: 'requisição inválida' });
      const url = new URL(req.url, 'http://localhost');
      const jid = url.searchParams.get('jid') || '';
      const isDelete = url.pathname.endsWith('/delete');
      const members = getMembersWithExtras();
      if (!members.some((m) => m.jid === jid)) {
        req.resume();
        return sendJson(res, 404, { ok: false, error: 'membro não encontrado' });
      }
      if (isDelete) {
        req.resume();
        deleteMemberPhoto(jid);
        // Tira tambem a foto enviada pelo nome de um aniversariante ligado a esse membro,
        // senao ela ficaria valendo no lugar.
        for (const b of loadBirthdays()) {
          if (birthdayPhotoVersion(b.name) && resolveBirthdayMember(b, members)?.jid === jid) deleteBirthdayPhoto(b.name);
        }
        invalidateUploadedPhotoMap();
        console.log(`[painel] foto enviada do membro ${jid} removida`);
        return sendJson(res, 200, { ok: true });
      }
      readRawBody(req, PHOTO_UPLOAD_MAX_BYTES, async (err, buffer) => {
        if (err?.tooLarge) return sendJson(res, 413, { ok: false, error: 'foto grande demais (máx. 15 MB)' });
        if (err || !buffer || buffer.length === 0) return sendJson(res, 400, { ok: false, error: 'não recebi a foto' });
        try {
          await saveMemberPhoto(jid, buffer);
          invalidateUploadedPhotoMap();
          console.log(`[painel] foto enviada pro membro ${jid} (${Math.round(buffer.length / 1024)} KB)`);
          sendJson(res, 200, { ok: true });
        } catch {
          sendJson(res, 400, { ok: false, error: 'esse arquivo não parece uma imagem válida' });
        }
      });
    } else if (req.url.startsWith('/birthday-photo')) {
      const name = new URL(req.url, 'http://localhost').searchParams.get('name') || '';
      serveCachedImage(birthdayPhotoPath(name), 'image/jpeg', res);
    } else if (req.url === '/api/commands') {
      const menu = getCommandsMenu();
      // Junta a cada aniversariante o membro ligado (foto + nome), pra conferir
      // na lista se a pessoa certa foi associada.
      const members = getMembersWithExtras();
      menu.birthdays = (menu.birthdays || []).map((b) => {
        const match = resolveBirthdayMember(b, members);
        const member = match ? members.find((m) => m.jid === match.jid) : null;
        const memberName = member ? formatDisplayName(member.name) : null;
        // display = o nome padronizado (o mesmo do ranking); sem membro ligado, o da lista.
        return { ...b, jid: match?.jid || null, member: memberName, display: memberName || b.name, photoV: birthdayPhotoVersion(b.name) };
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(menu));
    } else if (req.url === '/api/heatmap') {
      const groupJid = getMainGroupJid();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(groupJid ? getActivityHeatmap(groupJid) : { weekdayNames: [], matrix: [] }));
    } else if (req.url === '/api/members') {
      const members = getMembersWithExtras();
      members.forEach((m) => { m.name = formatDisplayName(m.name); });
      // Ranking de hoje: mais mensagens primeiro; empates (inclusive os com 0, que
      // ficam por ultimo naturalmente) desempatam em ordem alfabetica.
      members.sort((a, b) => b.todayCount - a.todayCount || a.name.localeCompare(b.name, 'pt-BR'));
      // photoV: versao da foto enviada na mao (null = usa a do WhatsApp/inicial).
      members.forEach((m) => { m.photoV = uploadedPhotoVersionFor(m.jid); });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(members));
    } else if (req.url.startsWith('/api/member')) {
      const url = new URL(req.url, 'http://localhost');
      const jid = url.searchParams.get('jid');
      const groupJid = getMainGroupJid();
      const stats = groupJid && jid ? getMemberStats(groupJid, jid) : null;
      if (!stats) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Membro nao encontrado' }));
      } else {
        stats.name = formatDisplayName(stats.name);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(stats));
      }
    } else if (req.url === '/api/system') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(getSystemStats()));
    } else if (req.url.startsWith('/api/system-history')) {
      const url = new URL(req.url, 'http://localhost');
      const hours = Math.min(Math.max(Number(url.searchParams.get('hours')) || 24, 1), 720);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(getSystemStatsHistory(hours)));
    } else if (req.url === '/' || req.url === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(DASHBOARD_HTML);
    } else if (req.url === '/bot-photo.png') {
      serveCachedImage(BOT_PHOTO_PATH, 'image/png', res);
    } else if (req.url.startsWith('/avatar')) {
      const url = new URL(req.url, 'http://localhost');
      const jid = url.searchParams.get('jid');
      const uploaded = jid ? getUploadedPhotoMap().get(jid) : null;
      const avatarPath = jid ? getAvatarPath(jid) : null;
      if (uploaded) {
        serveUploadedAvatar(uploaded, res);
      } else if (avatarPath) {
        serveCachedImage(avatarPath, 'image/jpeg', res);
      } else {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('Nao encontrado');
      }
    } else {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Nao encontrado');
    }
  });

  // DASHBOARD_HOST=127.0.0.1 faz o painel responder SO pra maquina local (o tunel do Cloudflare
  // e quem expoe o painel na internet, com HTTPS) — fecha o acesso direto por http://IP:porta.
  // Sem a variavel, escuta em todas as interfaces, como sempre foi.
  const host = process.env.DASHBOARD_HOST || undefined;
  const onListening = () => console.log(`📊 Painel de monitoramento em http://${host || 'localhost'}:${port}${host ? ' (so local)' : ''}`);
  if (host) server.listen(port, host, onListening);
  else server.listen(port, onListening);

  return server;
}
