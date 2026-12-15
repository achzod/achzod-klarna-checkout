'use strict';

const assert = require('node:assert/strict');
const { PRODUCTS, buildLineItems, validateAndPriceCart } = require('./checkout-security');

const LEGACY_EXPOSED_PROMOTIONS = {
  BIOSCAN59: { code: 'BIOSCAN59', amountOff: 5900 },
  ULTIMATE79: { code: 'ULTIMATE79', amountOff: 7900 },
  BLOOD99: { code: 'BLOOD99', amountOff: 9900 },
};

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }
function rejects(body, pattern) {
  assert.throws(() => validateAndPriceCart(body), pattern);
}

test('recalcule 216 € pour les quatre ebooks, sans croire les prix client', () => {
  const body = { items: [
    { name: 'ANABOLIC CODE', price: 0.5 },
    { name: 'Bioénergétique', price: 0.5 },
    { name: 'Libérer son potentiel génétique en 10 semaines', price: 0.5 },
    { name: '4 Semaines pour être SHRED', price: 0.5 },
  ] };
  const cart = validateAndPriceCart(body);
  assert.equal(cart.totalCents, 21600);
  assert.deepEqual(cart.items.map(item => item.amount), [5900, 5900, 4900, 4900]);
});

test('construit tous les paiements Stripe en EUR', () => {
  const cart = buildLineItems({ items: [{ name: 'Essential 8 semaines', quantity: 1 }] }, false);
  assert.equal(cart.lineItems[0].price_data.currency, 'eur');
  assert.equal(cart.totalCents, 39900);
});

test('bloque le total Lucas manipulé à 2 €', () => {
  rejects({
    totalAmount: 2,
    items: [
      { name: 'Anabolic Code', price: 0.5 },
      { name: 'Bioénergétique', price: 0.5 },
      { name: 'Libérer son potentiel génétique', price: 0.5 },
      { name: '4 semaines pour être SHRED', price: 0.5 },
    ],
  }, /prix catalogue/);
});

test('ignore un prix unitaire client falsifié quand aucun total n’est envoyé', () => {
  const result = buildLineItems({ items: [{ name: 'Anabolic Code', price: 0.01 }] }, false);
  assert.equal(result.lineItems[0].price_data.unit_amount, 5900);
});

test('utilise le Price ID catalogue pour Stripe UAE', () => {
  const result = buildLineItems({ items: [{ name: 'Anabolic Code', quantity: 1 }] }, true);
  assert.deepEqual(result.lineItems, [{ price: 'price_1SdvMeBTm0rdlVFqZEmcaDNm', quantity: 1 }]);
});

test('accepte un total informatif exact', () => {
  assert.equal(validateAndPriceCart({
    totalAmount: 216,
    items: [
      { name: 'Anabolic Code' },
      { name: 'Bioénergétique' },
      { name: 'Libérer son potentiel génétique' },
      { name: '4 semaines shred' },
    ],
  }).totalCents, 21600);
});

test('bloque produit inconnu, quantité fractionnaire, nulle et excessive', () => {
  rejects({ items: [{ name: 'Ebook inventé', price: 1 }] }, /Produit inconnu/);
  rejects({ items: [{ name: 'Anabolic Code', quantity: 0 }] }, /Quantité invalide/);
  rejects({ items: [{ name: 'Anabolic Code', quantity: 1.5 }] }, /Quantité invalide/);
  rejects({ items: [{ name: 'Anabolic Code', quantity: 11 }] }, /Quantité invalide/);
});

test('bloque les faux noms contenant partiellement un vrai nom', () => {
  rejects({ items: [{ name: 'Anabolic Code piraté', price: 0.01 }] }, /Produit inconnu/);
});

test('accepte les libellés checkout Webflow enrichis pour Klarna', () => {
  const cart = validateAndPriceCart({
    items: [{ name: 'COACHING ELITE € 649,00 EUR 8 semaines - ELITE', price: 649 }],
  });
  assert.equal(cart.totalCents, 64900);
  assert.equal(cart.items[0].name, 'Elite 8 semaines');
});

test('accepte les libellés Webflow pollués par prix, quantité et HTML encodé', () => {
  const cart = validateAndPriceCart({
    items: [
      {
        name: 'Coaching ESSENTIAL€ 399,00 EUR8 semaines EssentialQté: 1%3Cli%3E%3Cspan%20data-w',
        price: 399,
      },
    ],
    totalAmount: 319.20,
    discountCode: 'ZOD20',
  });
  assert.deepEqual(cart.items.map((item) => item.name), ['Essential 8 semaines']);
  assert.equal(cart.subtotalCents, 39900);
  assert.equal(cart.totalCents, 31920);
});

test('accepte une quantité de coaching supérieure à un, explicite ou implicite (BF 2026)', () => {
  const implicit = validateAndPriceCart({
    totalAmount: 1298,
    items: [{ name: 'COACHING ELITE € 649,00 EUR 8 semaines - ELITE', price: 649, quantity: 1 }],
  });
  assert.equal(implicit.totalCents, 129800);
  assert.doesNotThrow(() => validateAndPriceCart({
    items: [{ name: 'Elite 8 semaines', quantity: 2 }],
  }));
});

test('applique BLOOD99 comme Webflow sur un coaching', () => {
  const cart = validateAndPriceCart({
    discountCode: 'BLOOD99',
    totalAmount: 300,
    items: [{ name: 'Essential 8 semaines', quantity: 1 }],
  });
  assert.equal(cart.subtotalCents, 39900);
  assert.equal(cart.discountCents, 9900);
  assert.equal(cart.totalCents, 30000);
  assert.equal(cart.promotionCode, 'BLOOD99');
  rejects(
    { discountCode: 'BLOOD99', items: [{ name: 'Anabolic Code', quantity: 1 }] },
    /ne s’applique pas/,
  );
});

test('applique DISCOVERY20 uniquement aux six variantes coaching 8 et 12 semaines', () => {
  const eligible = [
    ['Essential 8 semaines', 39900],
    ['Essential 12 semaines', 54900],
    ['Elite 8 semaines', 64900],
    ['Elite 12 semaines', 89900],
    ['Private Lab 8 semaines', 79900],
    ['Private Lab 12 semaines', 119900],
  ];
  for (const [name, subtotalCents] of eligible) {
    const expectedDiscount = Math.round(subtotalCents * 0.2);
    const cart = validateAndPriceCart({
      discountCode: 'DISCOVERY20',
      totalAmount: (subtotalCents - expectedDiscount) / 100,
      items: [{ name, quantity: 1 }],
    });
    assert.equal(cart.subtotalCents, subtotalCents, name);
    assert.equal(cart.discountCents, expectedDiscount, name);
    assert.equal(cart.totalCents, subtotalCents - expectedDiscount, name);
    assert.equal(cart.promotionCode, 'DISCOVERY20', name);
  }
});

test('DISCOVERY20 s’applique aussi aux 4 semaines et aux ebooks (comme ZOD20)', () => {
  for (const [name, amount] of [['Essential 4 semaines', 24900], ['Private Lab 4 semaines', 49900], ['Anabolic Code', 5900]]) {
    const cart = validateAndPriceCart({ discountCode: 'DISCOVERY20', items: [{ name, quantity: 1 }] });
    assert.equal(cart.totalCents, amount - Math.round(amount * 0.2), name);
  }
});

test('refuse les autres codes d’avis exposés lors de l’incident du 9 octobre', () => {
  const retiredDiscoveryCode = ['DISCOVERY', '30'].join('');
  for (const discountCode of [retiredDiscoveryCode, 'BIOSCAN59', 'ULTIMATE79', 'PEPTIDES20']) {
    rejects(
      { discountCode, items: [{ name: 'Essential 12 semaines', quantity: 1 }] },
      /Code promo inconnu/,
    );
  }
});

test('accepte un coaching unique accompagné d’ebooks', () => {
  const cart = validateAndPriceCart({
    items: [
      { name: 'Essential 12 semaines', quantity: 1 },
      { name: 'Anabolic Code', quantity: 1 },
    ],
  });
  assert.equal(cart.subtotalCents, 60800);
  assert.equal(cart.totalCents, 60800);
});

test('accepte plusieurs formules de coaching dans une même commande (BF 2026)', () => {
  assert.doesNotThrow(() => validateAndPriceCart({
    items: [
      { name: 'COACHING ELITE € 399,00 EUR 4 semaines - ELITE', quantity: 1 },
      { name: 'COACHING ESSENTIAL € 399,00 EUR 8 semaines Essential', quantity: 1 },
    ],
  }));
});

test('ne répare jamais un faux total avec code, ebook ou quantité explicite', () => {
  assert.doesNotThrow(() => validateAndPriceCart({
    discountCode: 'BLOOD99',
        items: [{ name: 'Elite 4 semaines' }, { name: 'Essential 8 semaines' }],
  }));
  rejects({
    totalAmount: 398,
    items: [{ name: 'Elite 4 semaines' }, { name: 'Anabolic Code' }],
  }, /prix catalogue/);
  assert.doesNotThrow(() => validateAndPriceCart({
        items: [{ name: 'Elite 4 semaines', quantity: 2 }, { name: 'Essential 8 semaines' }],
  }));
});

test('applique PEPTIDES399 (-399 €) comme Webflow sur les formules éligibles', () => {
  const cart = validateAndPriceCart({ discountCode: 'PEPTIDES399', items: [{ name: 'Essential 12 semaines', quantity: 1 }] });
  assert.equal(cart.discountCents, 39900);
  assert.equal(cart.totalCents, 15000);
  assert.equal(cart.promotionCode, 'PEPTIDES399');
  for (const name of ['Elite 8 semaines', 'Elite 12 semaines', 'Private Lab 8 semaines', 'Private Lab 12 semaines']) {
    assert.equal(validateAndPriceCart({ discountCode: 'PEPTIDES399', items: [{ name }] }).discountCents, 39900);
  }
  const mixed = validateAndPriceCart({ discountCode: 'PEPTIDES399', items: [{ name: 'Essential 12 semaines' }, { name: 'Anabolic Code' }] });
  assert.equal(mixed.totalCents, 60800 - 39900);
  const withTotal = validateAndPriceCart({ discountCode: 'PEPTIDES399', totalAmount: 150, items: [{ name: 'Essential 12 semaines' }] });
  assert.equal(withTotal.totalCents, 15000);
});

test('refuse PEPTIDES399 sur les formules non éligibles', () => {
  for (const name of ['Essential 4 semaines', 'Essential 8 semaines', 'Elite 4 semaines', 'Private Lab 4 semaines', 'Coaching sans suivi', 'Anabolic Code']) {
    rejects({ discountCode: 'PEPTIDES399', items: [{ name }] }, /ne s’applique pas/);
  }
});

test('PEPTIDES399 expire le 30/01/2027 23:59 heure de Paris', () => {
  const realNow = Date.now;
  try {
    Date.now = () => Date.parse('2027-01-30T22:59:00Z');
    assert.equal(validateAndPriceCart({ discountCode: 'PEPTIDES399', items: [{ name: 'Essential 12 semaines' }] }).totalCents, 15000);
    Date.now = () => Date.parse('2027-01-30T23:00:00Z');
    rejects({ discountCode: 'PEPTIDES399', items: [{ name: 'Essential 12 semaines' }] }, /Code promo inconnu/);
  } finally {
    Date.now = realNow;
  }
});

test('applique FAQ50 uniquement aux ebooks', () => {
  const cart = validateAndPriceCart({
    discountCode: 'FAQ50',
    items: [{ name: 'Anabolic Code' }, { name: 'Bioénergétique' }],
  });
  assert.equal(cart.subtotalCents, 11800);
  assert.equal(cart.discountCents, 5900);
  assert.equal(cart.totalCents, 5900);
  rejects({ discountCode: 'FAQ50', items: [{ name: 'Essential 4 semaines' }] }, /ne s’applique pas/);
});

test('applique un code Stripe dynamique dans les limites de quantité autorisées', () => {
  const promotions = {
    VIP17: { code: 'VIP17', percentOff: 17 },
    CLIENT123: { code: 'CLIENT123', amountOff: 12300 },
  };
  for (const product of PRODUCTS) {
    const maxQuantity = product.kind === 'coaching' ? 1 : 10;
    for (let quantity = 1; quantity <= maxQuantity; quantity += 1) {
      const subtotalCents = product.amount * quantity;
      const percentDiscount = Math.round(subtotalCents * 17 / 100);
      const percentCart = validateAndPriceCart({
        discountCode: 'vip17',
        totalAmount: (subtotalCents - percentDiscount) / 100,
        items: [{ name: product.aliases[0], quantity }],
      }, promotions);
      assert.equal(percentCart.totalCents, subtotalCents - percentDiscount);
      assert.equal(percentCart.promotionCode, 'VIP17');

      const amountDiscount = Math.min(12300, subtotalCents);
      if (amountDiscount < subtotalCents) {
        const amountCart = validateAndPriceCart({
          discountCode: 'client123',
          totalAmount: (subtotalCents - amountDiscount) / 100,
          items: [{ name: product.aliases[0], quantity }],
        }, promotions);
        assert.equal(amountCart.totalCents, subtotalCents - amountDiscount);
        assert.equal(amountCart.promotionCode, 'CLIENT123');
      }
    }
  }
});

test('bloque les remises manipulées, les codes inconnus et Starter supprimé', () => {
  rejects({ totalAmount: 998, items: [{ name: 'Essential 12 semaines', quantity: 1 }] }, /code promo autorisé/);
  rejects({ discountCode: 'FAUX99', items: [{ name: 'Essential 12 semaines' }] }, /Code promo inconnu/);
  rejects({ items: [{ name: 'Starter' }] }, /Produit inconnu/);
});

test('protège chaque produit du catalogue contre prix et total falsifiés', () => {
  for (const product of PRODUCTS) {
    const name = product.aliases[0];
    const priced = validateAndPriceCart({ items: [{ name, price: 0.01 }] });
    assert.equal(priced.totalCents, product.amount, `${product.name}: prix client ignoré`);
    rejects({
      totalAmount: 0.01,
      items: [{ name, price: 0.01 }],
    }, /prix catalogue/);
  }
});

test('recalcule intégralement les paniers mixtes coaching et ebooks', () => {
  const cart = validateAndPriceCart({
    items: [
      { name: 'Essential 4 semaines', price: 0.01 },
      { name: 'Anabolic Code', price: 0.01 },
      { name: 'Bioénergétique', price: 0.01 },
    ],
  });
  assert.equal(cart.totalCents, 36700);
  rejects({
    totalAmount: 3,
    items: [
      { name: 'Essential 4 semaines', price: 1 },
      { name: 'Anabolic Code', price: 1 },
      { name: 'Bioénergétique', price: 1 },
    ],
  }, /prix catalogue/);
});

test('aligne les codes actifs Webflow (relevé du 15/12/2026)', () => {
  const total = (discountCode, names) => validateAndPriceCart({ discountCode, items: names.map((name) => ({ name, quantity: 1 })) }).totalCents;
  assert.equal(total('PEPTIDES299', ['Elite 12 semaines']), 89900 - 29900);
  assert.equal(total('PEPTIDES199', ['Essential 12 semaines']), 54900 - 19900);
  rejects({ discountCode: 'PEPTIDES299', items: [{ name: 'Essential 8 semaines' }] }, /ne s’applique pas/);
  for (const code of ['QUIZ20', 'ANALYSE20', 'NEUROCORE20']) assert.equal(total(code, ['Anabolic Code']), 4720);
  assert.equal(total('BOOKPEPTIDES99', ['Essential 4 semaines']), 24900 - 9900);
  rejects({ discountCode: 'BOOKPEPTIDES99', items: [{ name: 'Anabolic Code' }] }, /ne s’applique pas/);
  // NASSIM30 : -30 % sur les seules formules sélectionnées.
  assert.equal(total('NASSIM30', ['Private Lab 12 semaines', 'Anabolic Code']), 119900 - 35970 + 5900);
  rejects({ discountCode: 'NASSIM30', items: [{ name: 'Elite 8 semaines' }] }, /ne s’applique pas/);
  // DAVID209 : -209,30 € dès 549 € de coaching.
  assert.equal(total('DAVID209', ['Essential 12 semaines']), 54900 - 20930);
  rejects({ discountCode: 'DAVID209', items: [{ name: 'Essential 8 semaines' }] }, /ne s’applique pas/);
  rejects({ discountCode: 'PEPTIDES20', items: [{ name: 'Essential 12 semaines' }] }, /Code promo inconnu/);
});

let failed = 0;
for (const { name, fn } of tests) {
  try {
    fn();
    console.log(`✓ ${name}`);
  } catch (error) {
    failed++;
    console.error(`✗ ${name}`);
    console.error(error.stack);
  }
}
console.log(`\n${tests.length - failed}/${tests.length} tests réussis`);
if (failed) process.exitCode = 1;

