// Converte um numero/JID configurado no .env (ex: APPLE_UPDATES_JID) num JID do WhatsApp.

/** "5511999999999" ou "5511999999999@s.whatsapp.net" (ou @lid) -> JID; vazio -> null. */
export function normalizeTargetJid(value) {
  const v = String(value ?? '').trim();
  if (!v) return null;
  if (v.includes('@')) return v;
  const digits = v.replace(/\D/g, '');
  return digits ? `${digits}@s.whatsapp.net` : null;
}
