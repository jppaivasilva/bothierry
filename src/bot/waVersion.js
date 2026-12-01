// Versao do WhatsApp Web que o bot anuncia ao conectar. O Baileys traz uma versao EMBUTIDA no codigo e o
// WhatsApp recusa versoes antigas demais com o codigo 405 ("Connection Failure") — foi o que derrubou o
// bot em 01/12/2026 (embutida: 2.3000.1043857760; a do site: 2.3000.1056616254). Por isso buscamos a versao
// ATUAL no proprio WhatsApp Web (fetchLatestWaWebVersion do Baileys) e a passamos ao socket; se a busca
// falhar, usa a embutida (como antes). Override manual no .env: WA_WEB_VERSION=2.3000.1056616254 fixa uma
// versao; WA_WEB_VERSION=embutida desliga a busca.
import { fetchLatestWaWebVersion } from '@whiskeysockets/baileys';

const OK_CACHE_MS = 30 * 60_000;
const FAIL_CACHE_MS = 2 * 60_000;
let cache = null; // { version|null, source, at, ttl }

/** "2.3000.1056616254" (ou com virgulas) -> [2,3000,1056616254]; "embutida" -> 'embutida'; outro -> null. */
export function parseVersionOverride(raw) {
  const s = String(raw ?? '').trim().toLowerCase();
  if (!s) return null;
  if (s === 'embutida' || s === 'default' || s === 'baileys') return 'embutida';
  const m = /^(\d+)[.,](\d+)[.,](\d+)$/.exec(s);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

const plausible = (v) => Array.isArray(v) && v.length === 3 && v.every((n) => Number.isInteger(n) && n > 0) && v[2] > 1_000_000;

/** Devolve { version: [a,b,c] | null, source }. version null = deixa o Baileys usar a embutida. Nunca lanca erro. */
export async function resolveWaVersion({ fetcher = fetchLatestWaWebVersion, now = Date.now(), env = process.env.WA_WEB_VERSION } = {}) {
  const override = parseVersionOverride(env);
  if (override === 'embutida') return { version: null, source: 'embutida (WA_WEB_VERSION)' };
  if (override) return { version: override, source: 'fixada (WA_WEB_VERSION)' };
  if (cache && now - cache.at < cache.ttl) return { version: cache.version, source: cache.source };
  let result;
  try {
    const res = await fetcher({ signal: AbortSignal.timeout(8000) });
    result = res?.isLatest && plausible(res.version) ? { version: res.version, source: 'atualizada do WhatsApp Web' } : { version: null, source: 'embutida (nao consegui buscar a atual)' };
  } catch {
    result = { version: null, source: 'embutida (nao consegui buscar a atual)' };
  }
  cache = { ...result, at: now, ttl: result.version ? OK_CACHE_MS : FAIL_CACHE_MS };
  return result;
}

/** So pra testes. */
export const _resetWaVersionCache = () => {
  cache = null;
};

// Texto curto do motivo de uma queda, pelo codigo (aparece no log em vez de so "Conexao fechada").
const CLOSE_REASONS = {
  401: 'sessao deslogada',
  403: 'conta restrita pelo WhatsApp',
  405: 'versao do WhatsApp Web recusada',
  408: 'tempo esgotado',
  428: 'conexao fechada',
  440: 'sessao aberta em outro lugar',
  500: 'erro do servidor',
  503: 'servidor indisponivel',
  515: 'reinicio pedido pelo WhatsApp',
};
export const closeReason = (code) => (code == null ? 'sem codigo' : `codigo ${code}${CLOSE_REASONS[code] ? `: ${CLOSE_REASONS[code]}` : ''}`);
