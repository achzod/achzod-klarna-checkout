'use strict';

process.env.NODE_ENV = 'test';
process.env.WHOP_ENABLED = 'true';
process.env.WHOP_API_KEY = 'apik_test';
process.env.WHOP_COMPANY_ID = 'biz_quhZVVIF5yqbAp';
process.env.WHOP_WEBHOOK_SECRET = 'ws_test_secret';
process.env.WHOP_API_VERSION = '2026-12-14';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const whop = require('./whop');
const { buildLineItems } = require('./checkout-security');
const { MemoryFulfillmentStore } = require('./fulfillment-store');
const {
  createWhopCheckout,
  createWhopWebhookHandler,
  formatSellerNotificationDate,
  fulfillWhopPayment,
  resolveWhopOrderForConfirmation,
} = require('./index');

function fakeRes() {
  return {
    statusCode: 200,
    body: undefined,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
    send(payload) { this.body = payload; return this; },
  };
}

function fakeReq(body, headers = {}) {
  return {
    body,
    headers,
    ip: '1.2.3.4',
    get(name) { return headers[String(name).toLowerCase()]; },
  };
}

function fakeWhopFetch(calls) {
  return async (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers, body: init.body ? JSON.parse(init.body) : undefined });
    if (init.method === 'POST') {
      return { ok: true, status: 200, text: async () => JSON.stringify({ id: 'ch_abc', purchase_url: 'https://whop.com/checkout/ch_abc', variant: { id: 'plan_abc', currency: 'eur', adaptive_pricing_enabled: true } }) };
    }
    if (init.method === 'PATCH') {
      return { ok: true, status: 200, text: async () => JSON.stringify({ id: 'plan_abc', currency: 'eur', adaptive_pricing_enabled: false }) };
    }
    return { ok: true, status: 200, text: async () => '' };
  };
}

(async () => {
  // 1. Signature : exemple officiel docs.whop.com/developer/guides/webhooks.md
  const docSecret = 'ws_0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  const docBody = '{"id":"msg_bQPHmO2eBnHYtWWuxAN9K3Xd","type":"payment.succeeded","api_version":"v1"}';
  assert.equal(
    whop.computeWhopSignature(docSecret, 'msg_bQPHmO2eBnHYtWWuxAN9K3Xd', '1786381404', docBody),
    '046B11XXOpx7zrQSTM+XYW8FwYZ+NqHCuvMDAF5Wr/A=',
  );
  assert.throws(() => whop.verifyWhopWebhook(Buffer.from(docBody), {
    'webhook-id': 'msg_bQPHmO2eBnHYtWWuxAN9K3Xd', 'webhook-timestamp': '1786381404', 'webhook-signature': 'v1,046B11XXOpx7zrQSTM+XYW8FwYZ+NqHCuvMDAF5Wr/A=',
  }, docSecret), /tolérance/);
  assert.equal(whop.verifyWhopWebhook(Buffer.from(docBody), {
    'Webhook-Id': 'msg_bQPHmO2eBnHYtWWuxAN9K3Xd', 'webhook-timestamp': '1786381404', 'webhook-signature': 'v1,046B11XXOpx7zrQSTM+XYW8FwYZ+NqHCuvMDAF5Wr/A=',
  }, docSecret, { nowSeconds: 1786381404 }).type, 'payment.succeeded');

  // 2. Corps du checkout : panier validé par checkout-security (ZOD20 = -20 %), prix final en euros.
  const cart = buildLineItems({ items: [{ name: 'Elite 8 semaines', quantity: 1 }, { name: 'Anabolic Code', quantity: 1 }], discountCode: 'ZOD20' }, false);
  assert.equal(cart.totalCents, Math.round((64900 + 5900) * 0.8));
  const body = whop.buildWhopCheckoutBody({ cart, customerEmail: 'a@b.fr', ref: 'wr_x', redirectUrl: 'https://achzodcoaching.com/order-confirmation?session_id=wr_x' });
  assert.equal(body.account_id, 'biz_quhZVVIF5yqbAp');
  assert.equal(body.variant.billing_type, 'one_time');
  assert.equal(body.variant.currency, 'eur');
  assert.equal(body.variant.initial_price, cart.totalCents / 100);
  assert.ok(body.variant.title.length <= 80);
  assert.equal(body.metadata.promotion_code, 'ZOD20');
  assert.equal(body.metadata.cart_items, 'Elite 8 semaines x1 | Anabolic Code x1');
  assert.deepEqual(body.payment_method_configuration.disabled, ['paypal', 'paypal_express']);
  assert.throws(() => buildLineItems({ items: [{ name: 'Elite 8 semaines' }], discountCode: 'INCONNU' }, false), /Code promo inconnu/);
  assert.equal(
    whop.buildWhopRedirectUrl('https://achzodcoaching.com/order-confirmation?session_id={CHECKOUT_SESSION_ID}', 'wr_abc'),
    'https://achzodcoaching.com/order-confirmation?session_id=wr_abc&provider=whop',
  );

  // 3. /checkout-whop : checkout créé, commande en attente stockée, double clic réutilisé.
  const store = new MemoryFulfillmentStore();
  const calls = [];
  const whopOptions = { fetchImpl: fakeWhopFetch(calls) };
  const reqBody = {
    items: [{ name: 'Essential 12 semaines', quantity: 1 }],
    customerEmail: 'Client@Example.fr',
    successUrl: 'https://achzodcoaching.com/order-confirmation',
    cancelUrl: 'https://achzodcoaching.com/checkout',
  };
  const res1 = fakeRes();
  await createWhopCheckout(fakeReq(reqBody, { 'x-checkout-attempt': 'attempt_123456789' }), res1, { store, whop: whopOptions });
  assert.equal(res1.statusCode, 200, JSON.stringify(res1.body));
  assert.equal(res1.body.url, 'https://whop.com/checkout/ch_abc');
  assert.ok(whop.isWhopRef(res1.body.ref));
  assert.equal(calls[0].url, 'https://api.whop.com/api/v1/checkout_configurations');
  assert.equal(calls[0].headers['Api-Version-Date'], '2026-12-14');
  assert.equal(calls[0].body.variant.initial_price, 549);
  assert.equal(calls[0].body.redirect_url, `https://achzodcoaching.com/order-confirmation?session_id=${res1.body.ref}&provider=whop`);
  // Adaptive pricing coupé juste après la création : prix affiché et payé en EUR.
  assert.equal(calls[1].method, 'PATCH');
  assert.equal(calls[1].url, 'https://api.whop.com/api/v1/variants/plan_abc');
  assert.deepEqual(calls[1].body, { adaptive_pricing_enabled: false });
  const pending = await store.getJson({ key: `whop_order:${res1.body.ref}` });
  assert.equal(pending.checkoutId, 'ch_abc');
  assert.equal(pending.customerEmail, 'client@example.fr');
  const res2 = fakeRes();
  await createWhopCheckout(fakeReq(reqBody, { 'x-checkout-attempt': 'attempt_123456789' }), res2, { store, whop: whopOptions });
  assert.equal(res2.body.ref, res1.body.ref);
  assert.equal(calls.length, 2, 'un double clic ne crée pas un second checkout');

  // 3 bis. Adaptive pricing : rien si déjà false ou WHOP_ADAPTIVE_PRICING=true ; échec PATCH = checkout gardé.
  {
    const c = [];
    const okFetch = fakeWhopFetch(c);
    const already = { id: 'ch_y', variant: { id: 'plan_y', adaptive_pricing_enabled: false } };
    await whop.ensureEurOnlyVariant(already, { fetchImpl: okFetch });
    assert.equal(c.length, 0);
    const on = { id: 'ch_z', variant: { id: 'plan_z', adaptive_pricing_enabled: true } };
    await whop.ensureEurOnlyVariant(on, { fetchImpl: okFetch, config: whop.readWhopConfig({ ...process.env, WHOP_ADAPTIVE_PRICING: 'true' }) });
    assert.equal(c.length, 0);
    assert.equal(whop.readWhopConfig({}).adaptivePricing, false);
    let n = 0;
    const failFetch = async () => { n += 1; return { ok: false, status: 500, text: async () => '{"error":{"message":"boom"}}' }; };
    const origError = console.error; console.error = () => {};
    const kept = await whop.ensureEurOnlyVariant({ id: 'ch_f', variant: { id: 'plan_f', adaptive_pricing_enabled: true } }, { fetchImpl: failFetch });
    console.error = origError;
    assert.equal(n, 2, 'un nouvel essai puis abandon');
    assert.equal(kept.id, 'ch_f');
  }
  const res3 = fakeRes();
  await createWhopCheckout(fakeReq({ ...reqBody, discountCode: 'FAQ50' }), res3, { store, whop: whopOptions });
  assert.equal(res3.statusCode, 400, 'FAQ50 ne s’applique pas à un coaching');

  // 4. Livraison : même traitement que les autres rails, au plus une fois par paiement.
  const sent = [];
  const fulfillment = {
    store,
    sendOrderNotification: async (...args) => { sent.push(['admin', ...args]); return true; },
    sendCustomerOrderEmail: async (...args) => { sent.push(['customer', ...args]); return true; },
    notifyApexLabsCoachingBuyer: async (...args) => { sent.push(['apex', ...args]); return true; },
    queueBuyerToMyEmails: (input) => { sent.push(['sendpulse', input.channel]); },
  };
  const payment = {
    id: 'pay_123',
    status: 'paid',
    currency: 'usd',
    total: { amount: '600.00', currency: 'usd' },
    presentment_total: { amount: '549.00', currency: 'eur' },
    checkout_configuration_id: 'ch_abc',
    payment_method_type: 'card',
    customer_email: 'autre@whop.fr',
    user: { name: 'Jean Dupont' },
    metadata: { ref: res1.body.ref, source: 'achzodcoaching_webflow', cart_items: 'Essential 12 semaines x1' },
  };
  const first = await fulfillWhopPayment(payment, fulfillment);
  assert.equal(first.delivered, true);
  const admin = sent.find((entry) => entry[0] === 'admin');
  assert.deepEqual(admin.slice(1, 6), ['client@example.fr', 'Jean Dupont', ['Essential 12 semaines'], '549.00', 'Whop (card)']);
  assert.ok(sent.some((entry) => entry[0] === 'sendpulse' && entry[1] === 'whop'));
  const before = sent.length;
  const second = await fulfillWhopPayment(payment, fulfillment);
  assert.equal(second.adminNotification.skipped, true);
  assert.equal(sent.filter((entry) => entry[0] === 'admin').length, 1);
  assert.ok(sent.length - before <= 1, 'seul SendPulse (fire-and-forget idempotent côté Apex) peut repartir');
  assert.equal((await fulfillWhopPayment({ ...payment, id: 'pay_x', metadata: {} }, fulfillment)).ignored, true);
  assert.equal((await fulfillWhopPayment({ ...payment, status: 'open' }, fulfillment)).pending, true);

  // 5. Page de confirmation : lit la commande payée enregistrée par la livraison.
  const resolved = await resolveWhopOrderForConfirmation(res1.body.ref, { store });
  assert.equal(resolved.status, 'paid');
  assert.equal(resolved.order.paymentId, 'pay_123');
  assert.equal(resolved.order.totalCents, 54900);
  assert.equal((await resolveWhopOrderForConfirmation('wr_' + 'f'.repeat(36), { store })).status, 'unknown');

  // 6. Webhook : signature, dédoublonnage sur webhook-id, réponse immédiate.
  const processed = [];
  const handler = createWhopWebhookHandler({
    store,
    secret: 'ws_test_secret',
    fulfillment: { ...fulfillment },
    onProcessed: (result) => processed.push(result),
  });
  const eventBody = JSON.stringify({ id: 'msg_1', type: 'payment.succeeded', data: { ...payment, id: 'pay_456' } });
  const ts = String(Math.floor(Date.now() / 1000));
  const headers = {
    'webhook-id': 'msg_1',
    'webhook-timestamp': ts,
    'webhook-signature': `v1,${whop.computeWhopSignature('ws_test_secret', 'msg_1', ts, eventBody)}`,
  };
  const wr1 = fakeRes();
  await handler(fakeReq(Buffer.from(eventBody), headers), wr1);
  assert.deepEqual(wr1.body, { received: true });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(processed.length, 1);
  assert.equal(processed[0].delivered, true);
  const wr2 = fakeRes();
  await handler(fakeReq(Buffer.from(eventBody), headers), wr2);
  assert.equal(wr2.body.duplicate, true);
  const wr3 = fakeRes();
  await handler(fakeReq(Buffer.from(eventBody), { ...headers, 'webhook-signature': 'v1,AAAA' }), wr3);
  assert.equal(wr3.statusCode, 400);

  // 7. Script Webflow : bouton Whop dans la barre du checkout et dans le panier latéral, PayPal conservé.
  const script = fs.readFileSync(path.join(__dirname, 'webflow-klarna.js'), 'utf8');
  assert.match(script, /checkout-whop/);
  // Libellé : Whop ne propose pas de paiement fractionné → « Carte bancaire », sans astérisque ni promesse.
  assert.match(script, /var WHOP_CARD_LABEL = 'Carte bancaire';/);
  assert.equal((script.match(/>' \+ WHOP_CARD_LABEL \+ '<\/button>/g) || []).length, 2, 'bouton Whop « Carte bancaire » dans la barre /checkout et le panier');
  assert.doesNotMatch(script, /Carte \/ plusieurs fois/);
  assert.doesNotMatch(script, /carte bancaire ou en plusieurs fois/);
  const whopNote = script.match(/var WHOP_PAYMENT_NOTE = '([^']*)'/)[1];
  assert.equal(whopNote, 'Paiement sécurisé par Whop, en EUR. *4x PayPal sous réserve d’éligibilité.');
  assert.doesNotMatch(whopNote, /plusieurs fois|Klarna|3x/);
  // Mode Stripe/Klarna (Whop off) inchangé.
  assert.match(script, />Klarna 3x\*<\/button>/);
  assert.match(script, /Paiement en EUR\. \*3x Klarna et 4x PayPal sous réserve d’éligibilité\./);
  assert.equal((script.match(/PayPal 4x\*<\/button>/g) || []).length, 2);
  assert.match(script, /w-commerce-commercecartfooter/);
  assert.match(script, /var cardRail = whopEnabled \? WHOP_RAIL : KLARNA_RAIL;/);
  assert.match(script, /PAYPAL_API_URL = 'https:\/\/achzod-klarna-checkout\.onrender\.com\/checkout-paypal'/);

  // 8. Notif vendeur « Vente Whop » : heure de Dubaï (11:36 UTC = 15:36 Dubaï), pas Paris/UTC.
  const saleAt = new Date('2026-12-15T11:36:00Z');
  assert.match(formatSellerNotificationDate(saleAt), /15:36:00 \(heure de Dubaï\)$/);
  assert.doesNotMatch(formatSellerNotificationDate(saleAt), /1[12]:36/);
  assert.match(formatSellerNotificationDate(saleAt, 'Europe/Paris'), /12:36:00 \(Europe\/Paris\)$/);
  assert.match(formatSellerNotificationDate(saleAt, 'Pas/UnFuseau'), /15:36:00 \(heure de Dubaï\)$/);
  assert.match(fs.readFileSync(path.join(__dirname, 'index.js'), 'utf8'), /\$\{formatSellerNotificationDate\(new Date\(\)\)\}/);

  console.log('test-whop: OK (signature, checkout, livraison au plus une fois, confirmation, webhook, script, heure Dubaï)');
  process.exit(0);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});

// PEPTIDES199 / PEPTIDES299 acceptés sur les formules éligibles, refusés ailleurs.
{
  const { buildLineItems: bli } = require('./checkout-security');
  const pl8 = bli({ items: [{ name: 'Private Lab 8 semaines', quantity: 1 }], discountCode: 'PEPTIDES199' }, false);
  assert.equal(pl8.totalCents, 79900 - 19900);
  const el12 = bli({ items: [{ name: 'Elite 12 semaines', quantity: 1 }], discountCode: 'PEPTIDES299' }, false);
  assert.equal(el12.promotionCode, 'PEPTIDES299');
  assert.throws(() => bli({ items: [{ name: 'Private Lab 4 semaines', quantity: 1 }], discountCode: 'PEPTIDES199' }, false), /ne s’applique pas/);
  console.log('ok PEPTIDES199/299');
}
