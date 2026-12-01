// Cartao do lembrete da conta de luz (dias 27 a 31): o Bothierry, de tesoura
// na mao, prestes a cortar o fio que leva luz pra casa do Daniel. Mesmo visual
// "festa escura" dos outros cartoes (fundo roxo-noite, Inter, anel dourado,
// rodape "Bothierry"). SVG -> PNG com o resvg.
import path from 'path';
import { fileURLToPath } from 'url';
import { Resvg } from '@resvg/resvg-js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FONT_FILES = ['Medium', 'SemiBold', 'Bold', 'ExtraBold'].map((w) => path.join(__dirname, '..', 'assets', 'fonts', `Inter-${w}.otf`));
const BOT_PHOTO_PATH = path.join(__dirname, '..', 'assets', 'bot-photo.png');

const W = 1080;
const H = 1350;
const GOLD = '#f5b942';

const esc = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const text = (x, y, t, size, weight, fill, anchor = 'middle', extra = '') =>
  `<text x="${x}" y="${y}" font-family="Inter" font-size="${size}" font-weight="${weight}" fill="${fill}" text-anchor="${anchor}" ${extra}>${esc(t)}</text>`;

async function botPhotoDataUri() {
  try {
    const sharp = (await import('sharp')).default;
    const buffer = await sharp(BOT_PHOTO_PATH).resize(320, 320).png().toBuffer();
    return `data:image/png;base64,${buffer.toString('base64')}`;
  } catch {
    return null;
  }
}

// Foto redonda com anel dourado; sem foto, usa a inicial sobre um gradiente.
function avatar(id, cx, cy, r, photoUri, initial) {
  const inner = photoUri
    ? `<image href="${photoUri}" x="${cx - r}" y="${cy - r}" width="${r * 2}" height="${r * 2}" clip-path="url(#${id})" preserveAspectRatio="xMidYMid slice"/>`
    : `<circle cx="${cx}" cy="${cy}" r="${r}" fill="url(#av)"/>` + text(cx, cy + r * 0.36, initial, r, 800, '#fff');
  return (
    `<clipPath id="${id}"><circle cx="${cx}" cy="${cy}" r="${r}"/></clipPath>` +
    `<circle cx="${cx}" cy="${cy}" r="${r + 16}" fill="${GOLD}"/><circle cx="${cx}" cy="${cy}" r="${r + 7}" fill="#fff"/>` +
    inner
  );
}

// Tesoura aberta, desenhada com a ponta virada pra direita, centrada em (0,0)
// (o ponto do parafuso). Quem chama posiciona e gira com transform.
function scissors() {
  const blade = (rot) =>
    `<g transform="rotate(${rot})">` +
    `<path d="M -10 -14 L 175 -6 Q 190 0 175 6 L -10 14 Z" fill="#e9edf3" stroke="#9aa4b2" stroke-width="3"/>` +
    `<path d="M 0 -4 L 170 -2" stroke="#ffffff" stroke-width="3" opacity=".8"/>` +
    `<path d="M -10 -12 L -70 -22" stroke="#e74c5e" stroke-width="22" stroke-linecap="round"/>` +
    `<ellipse cx="-112" cy="-30" rx="46" ry="32" fill="none" stroke="#e74c5e" stroke-width="18"/>` +
    `</g>`;
  return blade(-17) + blade(17) + `<circle r="11" fill="#5b6472"/><circle r="5" fill="#c7cdd6"/>`;
}

// Faisca de corte: estrela amarela + alguns tracos.
function spark(cx, cy, s = 1) {
  const pts = [];
  for (let i = 0; i < 16; i++) {
    const a = (Math.PI * 2 * i) / 16;
    const r = (i % 2 ? 16 : 46) * s;
    pts.push(`${(cx + Math.cos(a) * r).toFixed(1)},${(cy + Math.sin(a) * r).toFixed(1)}`);
  }
  let rays = '';
  for (let i = 0; i < 6; i++) {
    const a = (Math.PI * 2 * i) / 6 + 0.3;
    rays += `<line x1="${cx + Math.cos(a) * 58 * s}" y1="${cy + Math.sin(a) * 58 * s}" x2="${cx + Math.cos(a) * 82 * s}" y2="${cy + Math.sin(a) * 82 * s}" stroke="#ffe066" stroke-width="6" stroke-linecap="round"/>`;
  }
  return `<polygon points="${pts.join(' ')}" fill="#ffe066"/><circle cx="${cx}" cy="${cy}" r="${12 * s}" fill="#fff"/>${rays}`;
}

// Lampada acesa (com brilho) com o soquete em (cx, top); o fio chega por cima.
function bulb(cx, top) {
  const cy = top + 150;
  return (
    `<circle cx="${cx}" cy="${cy}" r="170" fill="url(#bulbGlow)"/>` +
    `<rect x="${cx - 26}" y="${top + 60}" width="52" height="44" rx="8" fill="#8a8fa0"/>` +
    `<line x1="${cx - 26}" y1="${top + 76}" x2="${cx + 26}" y2="${top + 76}" stroke="#5b6472" stroke-width="4"/>` +
    `<line x1="${cx - 26}" y1="${top + 90}" x2="${cx + 26}" y2="${top + 90}" stroke="#5b6472" stroke-width="4"/>` +
    `<path d="M ${cx - 26} ${top + 104} C ${cx - 26} ${top + 120}, ${cx - 70} ${top + 130}, ${cx - 70} ${cy + 10} A 70 70 0 1 0 ${cx + 70} ${cy + 10} C ${cx + 70} ${top + 130}, ${cx + 26} ${top + 120}, ${cx + 26} ${top + 104} Z" fill="#ffe8a3" stroke="#ffd25e" stroke-width="4"/>` +
    `<path d="M ${cx - 18} ${top + 112} L ${cx - 8} ${cy} L ${cx} ${cy - 14} L ${cx + 8} ${cy} L ${cx + 18} ${top + 112}" fill="none" stroke="#e08a1e" stroke-width="5" stroke-linejoin="round"/>`
  );
}

// Fio grosso (contorno escuro + capa cinza).
const cable = (d) => `<path d="${d}" fill="none" stroke="#0b0b12" stroke-width="16" stroke-linecap="round" stroke-linejoin="round"/><path d="${d}" fill="none" stroke="#3a3f4b" stroke-width="9" stroke-linecap="round" stroke-linejoin="round"/>`;

/**
 * Gera o cartao (PNG, Buffer). opts = {
 *   name: nome de quem vai levar o lembrete (ex: "Daniel"),
 *   daysLeft: dias que faltam pro fim do mes (0 = hoje e o ultimo dia),
 *   photoUri?: data URI da foto da pessoa (sem foto, usa a inicial)
 * }
 */
export async function renderLightBillCard({ name, daysLeft, photoUri = null }) {
  const botPhoto = await botPhotoDataUri();
  const first = String(name).trim().split(/\s+/)[0] || 'Daniel';
  const initial = (first[0] || '?').toUpperCase();
  const countdown = daysLeft <= 0 ? 'HOJE É O ÚLTIMO DIA DO MÊS' : daysLeft === 1 ? 'FALTA 1 DIA PRO FIM DO MÊS' : `FALTAM ${daysLeft} DIAS PRO FIM DO MÊS`;

  // Fio: sai do relogio de luz (esquerda), passa embaixo da cena, contorna o
  // Daniel pela direita e desce ate a lampada em cima dele. Cortado no meio.
  const CUT_X = 585;
  const CUT_Y = 800;
  const wire =
    cable(`M 150 760 C 300 790, 450 805, ${CUT_X - 14} ${CUT_Y}`) +
    cable(`M ${CUT_X + 14} ${CUT_Y} C 760 800, 990 830, 990 700 L 990 290 Q 990 250 950 250 L 860 250 Q 820 250 820 290 L 820 300`) +
    `<path d="M ${CUT_X - 16} ${CUT_Y} l 8 -12 l 4 14" fill="none" stroke="#d98a4e" stroke-width="5"/>` +
    `<path d="M ${CUT_X + 16} ${CUT_Y} l -8 -12 l -4 14" fill="none" stroke="#d98a4e" stroke-width="5"/>`;

  // Relogio de luz (caixinha) na esquerda, de onde sai o fio.
  const meter =
    `<rect x="40" y="690" width="110" height="150" rx="14" fill="#2b2f3a" stroke="#5b6472" stroke-width="4"/>` +
    `<circle cx="95" cy="745" r="32" fill="#cfd6df"/><line x1="95" y1="745" x2="112" y2="728" stroke="#e74c5e" stroke-width="5" stroke-linecap="round"/>` +
    `<rect x="62" y="792" width="66" height="22" rx="4" fill="#111"/>` + text(95, 809, '00042', 16, 700, '#7CFF8A');

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#0f0b2e"/><stop offset=".55" stop-color="#2a1652"/><stop offset="1" stop-color="#3d1748"/></linearGradient>
    <radialGradient id="bulbGlow" cx=".5" cy=".5" r=".5"><stop offset="0" stop-color="#ffe066" stop-opacity=".55"/><stop offset="1" stop-color="#ffe066" stop-opacity="0"/></radialGradient>
    <radialGradient id="roomGlow" cx=".76" cy=".36" r=".42"><stop offset="0" stop-color="#ffcc66" stop-opacity=".28"/><stop offset="1" stop-color="#ffcc66" stop-opacity="0"/></radialGradient>
    <linearGradient id="av" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#2F8BFF"/><stop offset="1" stop-color="#8F6BFF"/></linearGradient>
  </defs>
  <rect width="${W}" height="${H}" fill="url(#bg)"/>
  <rect width="${W}" height="${H}" fill="url(#roomGlow)"/>

  ${text(540, 100, 'LEMBRETE DO MÊS', 30, 700, GOLD)}
  ${text(540, 180, 'CONTA DE LUZ', 86, 800, '#fff')}

  ${wire}
  ${bulb(820, 240)}
  ${avatar('dan', 820, 600, 100, photoUri, initial)}
  ${meter}
  ${avatar('bot', 250, 450, 110, botPhoto, 'B')}
  <g transform="translate(512 722) rotate(48)">${scissors()}</g>
  ${spark(CUT_X, CUT_Y, 0.8)}

  <rect x="${820 - 110}" y="722" width="220" height="54" rx="27" fill="#12061f" fill-opacity=".85"/>
  ${text(820, 759, first, first.length > 10 ? 28 : 34, 800, '#fff')}
  <rect x="${250 - 110}" y="582" width="220" height="54" rx="27" fill="#12061f" fill-opacity=".85"/>
  ${text(250, 619, 'Bothierry', 34, 800, GOLD)}

  <rect x="60" y="890" width="960" height="330" rx="44" fill="#ffffff" fill-opacity=".09"/>
  ${text(540, 965, countdown, 30, 700, GOLD)}
  ${text(540, 1055, `PAGA A LUZ, ${first.toUpperCase()}!`, first.length > 8 ? 60 : 72, 800, '#fff')}
  ${text(540, 1120, 'O Bothierry já tá com a tesoura na mão', 34, 600, 'rgba(255,255,255,.85)')}
  ${text(540, 1168, 'e não tem medo de usar.', 34, 600, 'rgba(255,255,255,.85)')}
  ${text(540, 1290, 'Bothierry', 26, 700, 'rgba(255,255,255,.5)')}
</svg>`;

  return new Resvg(svg, { font: { fontFiles: FONT_FILES, loadSystemFonts: false, defaultFontFamily: 'Inter' } }).render().asPng();
}
