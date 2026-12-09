const assert = require('node:assert/strict');
const { offerSlug, buildMyEmailsSource, syncBuyerToMyEmails, queueBuyerToMyEmails } = require('./my-emails-sync');

(async () => {
  assert.equal(offerSlug(['Coaching Élite - 12 semaines x2']), 'coaching_elite_12_semaines');
  assert.equal(offerSlug([]), 'commande');
  assert.equal(buildMyEmailsSource('klarna', ['Essential 8 semaines']), 'klarna_achat_essential_8_semaines');
  assert.equal(buildMyEmailsSource('paypal', ['Anabolic Code']), 'paypal_achat_anabolic_code');

  const calls = [];
  const okFetch = async (url, init) => { calls.push({ url, init }); return { ok: true, status: 200 }; };
  const env = { APEXLABS_ADMIN_KEY: 'k', APEXLABS_BASE_URL: 'https://apex.test/' };
  const r = await syncBuyerToMyEmails({ email: ' A@B.FR ', name: 'Jean Dupont', productNames: ['Essential 8 semaines'], channel: 'paypal' }, { env, fetchImpl: okFetch });
  assert.equal(r.status, 'queued');
  assert.equal(calls[0].url, 'https://apex.test/api/admin/contacts/my-emails-sync');
  assert.equal(calls[0].init.headers['x-admin-key'], 'k');
  assert.deepEqual(JSON.parse(calls[0].init.body), { email: 'a@b.fr', firstName: 'Jean', source: 'paypal_achat_essential_8_semaines' });

  assert.equal((await syncBuyerToMyEmails({ email: 'a@b.fr', channel: 'klarna' }, { env: { ...env, SENDPULSE_LIST_SYNC_ENABLED: '0' }, fetchImpl: okFetch })).status, 'skipped');
  assert.equal((await syncBuyerToMyEmails({ email: 'a@b.fr', channel: 'klarna' }, { env: {}, fetchImpl: okFetch })).status, 'skipped');
  assert.equal((await syncBuyerToMyEmails({ email: 'a@b.fr', channel: 'klarna' }, { env, fetchImpl: async () => ({ ok: false, status: 500 }) })).status, 'error');

  // Une panne (exception) ne remonte jamais à l'appelant.
  assert.doesNotThrow(() => queueBuyerToMyEmails({ email: 'a@b.fr', channel: 'klarna' }, { env, fetchImpl: async () => { throw new Error('boom'); } }));
  assert.doesNotThrow(() => queueBuyerToMyEmails(null));
  await new Promise((r2) => setTimeout(r2, 20));
  console.log('test-my-emails-sync: OK');
})().catch((e) => { console.error(e); process.exit(1); });
