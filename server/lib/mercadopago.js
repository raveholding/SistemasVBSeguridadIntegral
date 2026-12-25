'use strict';
/**
 * Cobro de estadías con Mercado Pago (opcional). No necesita exponer la PC a internet:
 *  1) se crea una preferencia de pago con external_reference = id del ticket,
 *  2) el servidor consulta los pagos aprobados con esa referencia (sin webhooks).
 * Requiere el Access Token de producción de la cuenta (Mercado Pago → Tus integraciones → Credenciales).
 */
const API = () => (process.env.MP_API || 'https://api.mercadopago.com').replace(/\/$/, '');

async function createPreference(token, { title, amount, ref, currency = 'ARS' }) {
  const r = await fetch(`${API()}/checkout/preferences`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      items: [{ title: String(title).slice(0, 120), quantity: 1, unit_price: Math.round(Number(amount) * 100) / 100, currency_id: currency }],
      external_reference: ref,
      expires: true,
      expiration_date_to: new Date(Date.now() + 30 * 60000).toISOString(),
    }),
    signal: AbortSignal.timeout(10000),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.init_point) throw new Error(j.message || `Mercado Pago respondió ${r.status}`);
  return { id: j.id, url: j.init_point };
}

/** Busca un pago aprobado para la referencia. Devuelve {paid, amount, id} */
async function findApproved(token, ref) {
  const r = await fetch(`${API()}/v1/payments/search?external_reference=${encodeURIComponent(ref)}&status=approved&sort=date_created&criteria=desc`, {
    headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10000),
  });
  if (!r.ok) return { paid: false };
  const j = await r.json().catch(() => ({}));
  const p = (j.results || []).find((x) => x.status === 'approved' && x.external_reference === ref);
  return p ? { paid: true, amount: Number(p.transaction_amount) || 0, id: String(p.id) } : { paid: false };
}

module.exports = { createPreference, findApproved };
