// Ajout de l'acheteur dans SendPulse « My emails » (carnet 128647) après un
// paiement confirmé (Klarna / PayPal / carte), demandé par Achzod le 2026-12-09.
// Passe par Apex (POST /api/admin/contacts/my-emails-sync), qui applique la
// liste de suppression (désinscrits, plaintes, rebonds) et parle à SendPulse.
// Fire-and-forget : ne bloque jamais, ne lève jamais, n'envoie aucun mail.
const fetch = require('node-fetch');

function offerSlug(productNames) {
  const first = String((Array.isArray(productNames) && productNames[0]) || 'commande');
  const slug = first
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\bx\d+\b/g, '')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40);
  return slug || 'commande';
}

function buildMyEmailsSource(channel, productNames) {
  const prefix = ['klarna', 'paypal', 'stripe'].includes(channel) ? channel : 'checkout';
  return `${prefix}_achat_${offerSlug(productNames)}`;
}

async function syncBuyerToMyEmails({ email, name, productNames, channel }, options = {}) {
  const cleanEmail = String(email || '').trim().toLowerCase();
  if (!cleanEmail || !cleanEmail.includes('@')) return { status: 'skipped', reason: 'invalid_email' };
  const env = options.env || process.env;
  if (env.SENDPULSE_LIST_SYNC_ENABLED === '0') return { status: 'skipped', reason: 'disabled' };
  const adminKey = env.APEXLABS_ADMIN_KEY || '';
  if (!adminKey) return { status: 'skipped', reason: 'missing_admin_key' };
  const baseUrl = String(env.APEXLABS_BASE_URL || 'https://apexlabs.achzodcoaching.com').replace(/\/+$/, '');
  const source = buildMyEmailsSource(channel, productNames);
  const firstName = String(name || '').trim().split(/\s+/)[0] || '';
  const doFetch = options.fetchImpl || fetch;
  const response = await doFetch(`${baseUrl}/api/admin/contacts/my-emails-sync`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-admin-key': adminKey },
    body: JSON.stringify({ email: cleanEmail, firstName, source }),
    timeout: options.timeoutMs || 8000,
  });
  if (!response.ok) return { status: 'error', reason: `http_${response.status}`, source };
  return { status: 'queued', source };
}

// Point d'entrée des parcours de paiement : jamais d'await, jamais d'exception.
function queueBuyerToMyEmails(input, options = {}) {
  try {
    const domain = String(input?.email || '').split('@')[1] || '?';
    Promise.resolve()
      .then(() => syncBuyerToMyEmails(input, options))
      .then((result) => {
        console.info(JSON.stringify({ component: 'my_emails_sync', domain, ...result }));
      })
      .catch((error) => {
        console.error(JSON.stringify({ component: 'my_emails_sync', domain, status: 'error', reason: String(error?.message || error).slice(0, 120) }));
      });
  } catch (error) {
    console.error('my_emails_sync erreur inattendue:', error?.message || error);
  }
}

module.exports = { offerSlug, buildMyEmailsSource, syncBuyerToMyEmails, queueBuyerToMyEmails };
