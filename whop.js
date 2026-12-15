'use strict';

/**
 * Whop : checkout carte bancaire (pas de paiement fractionné) pour le panier Webflow.
 *
 * Activé par WHOP_ENABLED=true. Doc :
 *  - https://docs.whop.com/developer/payments/sell-a-product.md (POST /checkout_configurations, variante en ligne)
 *  - https://docs.whop.com/developer/guides/webhooks.md (Standard Webhooks, secret ws_…)
 *  - Spécification : https://api.whop.com/api/v1/openapi.json (version 2026-12-14)
 *
 * Le panier est validé et chiffré par checkout-security.js (catalogue, quantités,
 * DEFAULT_PROMOTION_RULES), exactement comme /checkout-klarna et /checkout-paypal.
 * Whop reçoit le total final dans une variante en ligne : pas de code promo côté Whop.
 */

const crypto = require('node:crypto');
const fetch = require('node-fetch');

const WHOP_DEFAULT_API_VERSION = '2026-12-14';
const WHOP_WEBHOOK_TOLERANCE_SECONDS = 5 * 60;

class WhopApiError extends Error {
  constructor(message, status = 0, body = null) {
    super(message);
    this.name = 'WhopApiError';
    this.status = status;
    this.body = body;
  }
}

class WhopWebhookVerificationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'WhopWebhookVerificationError';
  }
}

function isWhopEnabled(env = process.env) {
  return ['1', 'true', 'yes', 'on'].includes(String(env.WHOP_ENABLED || '').trim().toLowerCase());
}

function list(value, fallback) {
  if (value === undefined) return fallback;
  return String(value).split(',').map((item) => item.trim().toLowerCase()).filter(Boolean);
}

function whopTaxType(value) {
  const v = String(value || 'inclusive').trim().toLowerCase();
  if (v === 'account' || v === 'default') return null;
  return ['inclusive', 'exclusive', 'unspecified'].includes(v) ? v : 'inclusive';
}

function readWhopConfig(env = process.env) {
  const environment = String(env.WHOP_ENV || 'production').trim().toLowerCase() === 'sandbox' ? 'sandbox' : 'production';
  const productId = String(env.WHOP_PRODUCT_ID || '').trim();
  return {
    apiKey: String(env.WHOP_API_KEY || '').trim(),
    companyId: String(env.WHOP_COMPANY_ID || '').trim(),
    webhookSecret: String(env.WHOP_WEBHOOK_SECRET || '').trim(),
    apiVersion: String(env.WHOP_API_VERSION || WHOP_DEFAULT_API_VERSION).trim(),
    environment,
    baseUrl: environment === 'sandbox' ? 'https://sandbox-api.whop.com/api/v1' : 'https://api.whop.com/api/v1',
    productId: /^prod_[A-Za-z0-9]+$/.test(productId) ? productId : null,
    // PayPal reste sur son propre rail (/checkout-paypal) : désactivé dans le checkout Whop.
    disabledPaymentMethods: list(env.WHOP_DISABLED_PAYMENT_METHODS, ['paypal', 'paypal_express']),
    enabledPaymentMethods: list(env.WHOP_ENABLED_PAYMENT_METHODS, []),
    // Prix du site = TTC. Sans cela, Whop ajoute la TVA par-dessus (compte en « exclusive » par défaut,
    // vu en sandbox le 15/12/2026 : 79,20 € facturés 95,03 €). WHOP_TAX_TYPE=account pour suivre le réglage du compte.
    taxType: whopTaxType(env.WHOP_TAX_TYPE),
    // Adaptive pricing Whop coupé par défaut : l'acheteur voit et paie le prix du site en EUR
    // (sinon Whop affiche p. ex. $10.84 « Converted from EUR » selon le pays). WHOP_ADAPTIVE_PRICING=true pour le rallumer.
    adaptivePricing: ['1', 'true', 'yes', 'on'].includes(String(env.WHOP_ADAPTIVE_PRICING || '').trim().toLowerCase()),
  };
}

function missingWhopConfig(env = process.env) {
  const config = readWhopConfig(env);
  return [
    !config.apiKey && 'WHOP_API_KEY',
    !config.companyId && 'WHOP_COMPANY_ID',
    !config.webhookSecret && 'WHOP_WEBHOOK_SECRET',
  ].filter(Boolean);
}

async function whopRequest(method, path, options = {}) {
  const config = options.config || readWhopConfig();
  if (!config.apiKey) throw new WhopApiError('WHOP_API_KEY manquante');
  const url = new URL(`${config.baseUrl}${path}`);
  for (const [key, value] of Object.entries(options.query || {})) {
    if (value === undefined || value === null || value === '') continue;
    url.searchParams.set(key, String(value));
  }
  const headers = {
    Authorization: `Bearer ${config.apiKey}`,
    'Api-Version-Date': config.apiVersion,
    Accept: 'application/json',
  };
  let body;
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(options.body);
  }
  const doFetch = options.fetchImpl || fetch;
  const response = await doFetch(url.toString(), { method, headers, body, timeout: options.timeoutMs || 15000 });
  const text = await response.text();
  let parsed = null;
  if (text) {
    try { parsed = JSON.parse(text); } catch { parsed = text; }
  }
  if (!response.ok) {
    const message = parsed && typeof parsed === 'object'
      ? String(parsed.error?.message || parsed.message || parsed.error || `HTTP ${response.status}`)
      : `HTTP ${response.status}`;
    throw new WhopApiError(`Whop ${method} ${path} : ${message}`, response.status, parsed);
  }
  return parsed;
}

/** Montant Whop (nombre, chaîne « 10.00 » ou objet Money { amount, currency }) en centimes. */
function whopAmountToCents(value) {
  if (value === null || value === undefined) return null;
  const raw = typeof value === 'object' ? value.amount : value;
  if (raw === null || raw === undefined || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.round(n * 100) : null;
}

/** Total EUR d'un paiement (présenté à l'acheteur si le règlement est dans une autre devise). */
function whopPaymentEurCents(payment) {
  const candidates = [
    [payment?.presentment_total, null],
    [payment?.total, payment?.currency],
    [payment?.subtotal, payment?.currency],
  ];
  for (const [value, fallbackCurrency] of candidates) {
    const cents = whopAmountToCents(value);
    const currency = String((value && typeof value === 'object' ? value.currency : null) || fallbackCurrency || '').toLowerCase();
    if (cents !== null && currency === 'eur') return cents;
  }
  return null;
}

function newWhopRef() {
  return `wr_${crypto.randomBytes(18).toString('hex')}`;
}

function isWhopRef(value) {
  return typeof value === 'string' && /^wr_[a-f0-9]{36}$/.test(value);
}

function cartTitle(cart) {
  const names = cart.items.map((item) => (item.quantity > 1 ? `${item.name} x${item.quantity}` : item.name));
  const title = `Commande AchZod : ${names.join(' + ')}`;
  return title.length <= 80 ? title : `${title.slice(0, 77)}...`;
}

function sanitizeMetadata(metadata) {
  const out = {};
  for (const [key, value] of Object.entries(metadata || {})) {
    if (value === undefined || value === null || value === '') continue;
    out[String(key).slice(0, 100)] = String(value).slice(0, 500);
  }
  return out;
}

/**
 * Corps de POST /checkout_configurations : variante en ligne, paiement unique,
 * en euros, au total validé par checkout-security (remise comprise).
 */
function buildWhopCheckoutBody({ cart, customerEmail, ref, leadRef, redirectUrl }, config = readWhopConfig()) {
  if (!Number.isSafeInteger(cart.totalCents) || cart.totalCents < 100) {
    // Whop : « A paid variant charges at least 1.00 ».
    throw new WhopApiError(`Montant Whop invalide (${cart.totalCents} centimes, minimum 1 €)`);
  }
  return {
    account_id: config.companyId,
    mode: 'payment',
    variant: {
      ...(config.productId ? { product_id: config.productId } : {}),
      billing_type: 'one_time',
      initial_price: cart.totalCents / 100,
      currency: 'eur',
      title: cartTitle(cart),
      description: cart.items.map((item) => `${item.name} x${item.quantity}`).join(' | ').slice(0, 1000),
      visibility: 'hidden',
      unlimited_stock: true,
      ...(config.taxType ? { override_tax_type: config.taxType } : {}),
    },
    metadata: sanitizeMetadata({
      ref,
      source: 'achzodcoaching_webflow',
      merchant_name: 'achzodcoaching',
      customer_email: customerEmail || '',
      cart_total_cents: cart.totalCents,
      cart_subtotal_cents: cart.subtotalCents,
      discount_cents: cart.discountCents || 0,
      promotion_code: cart.promotionCode || 'none',
      cart_items: cart.items.map((item) => `${item.name} x${item.quantity}`).join(' | '),
      orientation_lead_ref: leadRef || '',
    }),
    redirect_url: redirectUrl,
    payment_method_configuration: {
      include_platform_defaults: true,
      disabled: config.disabledPaymentMethods,
      // Whop exige un tableau `enabled` (vide = défauts plateforme + financement approuvé), vu en sandbox le 15/12/2026.
      enabled: config.enabledPaymentMethods,
    },
  };
}

async function createWhopCheckoutConfiguration(input, options = {}) {
  const config = options.config || readWhopConfig();
  if (!config.companyId) throw new WhopApiError('WHOP_COMPANY_ID manquant');
  const created = await whopRequest('POST', '/checkout_configurations', {
    ...options,
    config,
    body: buildWhopCheckoutBody(input, config),
  });
  if (!created || !created.id || !created.purchase_url) {
    throw new WhopApiError('Réponse Whop sans id ou purchase_url', 0, created);
  }
  await ensureEurOnlyVariant(created, { ...options, config });
  return created;
}

/**
 * POST /checkout_configurations n'accepte pas `adaptive_pricing_enabled` dans la variante en ligne
 * (spec 2026-12-14) et Whop la crée avec `true`. On la coupe par PATCH /variants/{id}
 * (permission plan:update). Vérifié en prod le 15/12/2026 : la config renvoie ensuite `false`.
 * Échec = journalisé, le checkout reste utilisable (l'acheteur peut choisir « Pay in EUR »).
 */
async function ensureEurOnlyVariant(created, options = {}) {
  const config = options.config || readWhopConfig();
  const variant = created && created.variant;
  if (config.adaptivePricing || !variant || !variant.id || variant.adaptive_pricing_enabled === false) return created;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const updated = await whopRequest('PATCH', `/variants/${encodeURIComponent(variant.id)}`, {
        ...options,
        config,
        body: { adaptive_pricing_enabled: false },
      });
      variant.adaptive_pricing_enabled = updated && typeof updated.adaptive_pricing_enabled === 'boolean'
        ? updated.adaptive_pricing_enabled
        : false;
      return created;
    } catch (error) {
      console.error(`Whop adaptive pricing non coupé (variante ${variant.id}, essai ${attempt}) :`, error.message || error);
    }
  }
  return created;
}

async function deleteWhopCheckoutConfiguration(id, options = {}) {
  return whopRequest('DELETE', `/checkout_configurations/${encodeURIComponent(id)}`, options);
}

async function getWhopPayment(id, options = {}) {
  return whopRequest('GET', `/payments/${encodeURIComponent(id)}`, options);
}

/** Paiement réglé d'un checkout (recherche dans les paiements récents du compte). */
async function findPaidWhopPayment({ checkoutId, ref, since }, options = {}) {
  const config = options.config || readWhopConfig();
  const sinceDate = since ? new Date(new Date(since).getTime() - 5 * 60 * 1000) : null;
  let after;
  for (let page = 0; page < 3; page += 1) {
    const result = await whopRequest('GET', '/payments', {
      ...options,
      config,
      query: {
        account_id: config.companyId,
        status: 'paid',
        created_after: sinceDate ? sinceDate.toISOString() : undefined,
        direction: 'desc',
        first: 50,
        after,
      },
    });
    for (const payment of result?.data || []) {
      const meta = payment?.metadata || {};
      const sameCheckout = checkoutId && payment?.checkout_configuration_id === checkoutId;
      const sameRef = ref && String(meta.ref || '') === ref;
      if ((sameCheckout || sameRef) && payment?.status === 'paid') return payment;
    }
    if (!result?.page_info?.has_next_page || !result.page_info.end_cursor) break;
    after = result.page_info.end_cursor;
  }
  return null;
}

function headerValue(headers, name) {
  const key = Object.keys(headers || {}).find((candidate) => candidate.toLowerCase() === name);
  const value = key ? headers[key] : undefined;
  return Array.isArray(value) ? String(value[0] || '') : String(value || '');
}

function computeWhopSignature(secret, webhookId, timestamp, rawBody) {
  const body = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody);
  // Clé = octets UTF-8 du secret ws_… complet (pas de décodage base64, contrairement à whsec_).
  return crypto.createHmac('sha256', Buffer.from(secret, 'utf8'))
    .update(`${webhookId}.${timestamp}.${body}`)
    .digest('base64');
}

function verifyWhopWebhook(rawBody, headers, secret, options = {}) {
  if (!secret) throw new WhopWebhookVerificationError('WHOP_WEBHOOK_SECRET manquant');
  if (rawBody === undefined || rawBody === null || (typeof rawBody === 'object' && !Buffer.isBuffer(rawBody))) {
    throw new WhopWebhookVerificationError('Corps brut absent');
  }
  const webhookId = headerValue(headers, 'webhook-id').trim();
  const timestamp = headerValue(headers, 'webhook-timestamp').trim();
  const signatureHeader = headerValue(headers, 'webhook-signature').trim();
  if (!webhookId || !timestamp || !signatureHeader) {
    throw new WhopWebhookVerificationError('En-têtes webhook-id / webhook-timestamp / webhook-signature manquants');
  }
  if (!/^\d+$/.test(timestamp)) throw new WhopWebhookVerificationError('Horodatage invalide');
  const tolerance = options.toleranceSeconds ?? WHOP_WEBHOOK_TOLERANCE_SECONDS;
  const now = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (tolerance > 0 && Math.abs(now - Number(timestamp)) > tolerance) {
    throw new WhopWebhookVerificationError('Horodatage hors tolérance (5 min)');
  }
  const expected = Buffer.from(computeWhopSignature(secret, webhookId, timestamp, rawBody));
  const valid = signatureHeader.split(/\s+/).some((part) => {
    const [version, signature] = part.split(',', 2);
    if (version !== 'v1' || !signature) return false;
    const candidate = Buffer.from(signature);
    return candidate.length === expected.length && crypto.timingSafeEqual(candidate, expected);
  });
  if (!valid) throw new WhopWebhookVerificationError('Signature invalide');
  let event;
  try {
    event = JSON.parse(Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody));
  } catch {
    throw new WhopWebhookVerificationError('JSON invalide');
  }
  if (!event || typeof event.type !== 'string') throw new WhopWebhookVerificationError('Événement sans type');
  event.id = String(event.id || webhookId);
  return event;
}

/** URL de retour : la page /order-confirmation existante, avec la référence wr_… et provider=whop. */
function buildWhopRedirectUrl(successUrl, ref) {
  const url = new URL(String(successUrl).replace('{CHECKOUT_SESSION_ID}', ref));
  url.searchParams.set('session_id', ref);
  url.searchParams.set('provider', 'whop');
  return url.toString();
}

/** Noms de produits d'un paiement : commande en attente (Redis) sinon metadata.cart_items. */
function whopProductNames(payment, pendingOrder) {
  if (pendingOrder && Array.isArray(pendingOrder.productNames) && pendingOrder.productNames.length) {
    return pendingOrder.productNames;
  }
  const raw = String(payment?.metadata?.cart_items || '');
  return raw
    .split(' | ')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => part.replace(/ x1$/, ''));
}

module.exports = {
  WHOP_DEFAULT_API_VERSION,
  WhopApiError,
  WhopWebhookVerificationError,
  buildWhopCheckoutBody,
  buildWhopRedirectUrl,
  cartTitle,
  computeWhopSignature,
  createWhopCheckoutConfiguration,
  ensureEurOnlyVariant,
  deleteWhopCheckoutConfiguration,
  findPaidWhopPayment,
  getWhopPayment,
  isWhopEnabled,
  isWhopRef,
  missingWhopConfig,
  newWhopRef,
  readWhopConfig,
  verifyWhopWebhook,
  whopAmountToCents,
  whopPaymentEurCents,
  whopProductNames,
  whopRequest,
};
