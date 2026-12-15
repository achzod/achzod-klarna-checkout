(function () {
  'use strict';


  // Attribution opaque uniquement : aucun email/téléphone dans le stockage navigateur.
  function orientationLeadRef(){
    try {
      var incoming=new URLSearchParams(window.location.search||'').get('lead_ref');
      var pattern=/^OR[A-Z0-9]{3,24}\.\d{10}\.[a-f0-9]{32}$/;
      if(incoming&&pattern.test(incoming))sessionStorage.setItem('orientation_lead_ref',incoming);
      var ref=incoming||sessionStorage.getItem('orientation_lead_ref')||'';
      if(!pattern.test(ref)||Number(ref.split('.')[1])*1000<=Date.now())return '';
      return ref;
    } catch(_){return ''}
  }
  orientationLeadRef();

  var API_URL = 'https://achzod-klarna-checkout.onrender.com/checkout-klarna';
  var PAYPAL_API_URL = 'https://achzod-klarna-checkout.onrender.com/checkout-paypal';
  var PAYPAL_CONFIG_URL = 'https://achzod-klarna-checkout.onrender.com/paypal/config';
  // Whop (carte bancaire, sans paiement fractionné) : activé côté serveur par WHOP_ENABLED,
  // annoncé par /paypal/config (champ `whop`). PayPal reste sur son propre rail.
  var WHOP_API_URL = 'https://achzod-klarna-checkout.onrender.com/checkout-whop';
  var DRAWER_BAR_ID = 'achzod-cart-drawer-pay';
  var CART_ITEM_SELECTOR = '.w-commerce-commercecartitem';
  var NATIVE_CARD_SELECTORS = [
    '.w-commerce-commercecheckoutplaceorderbutton',
    '[data-node-type="commerce-checkout-place-order-button"]',
    '.w-commerce-commercecheckoutpaymentinfowrapper',
    '.w-commerce-commercecheckoutbillingaddresswrapper',
    '[data-node-type="commerce-checkout-quick-checkout-actions"]',
    '.w-commerce-commercequickcheckoutactions'
  ];
  var lastCheckoutConfig = null;
  var BUTTON_ID = 'achzod-klarna-checkout';
  var LEGACY_IDS = ['klarna-fixed-btn', 'ac-klarna-fixed', 'ac-klarna-btn'];
  var LEGACY_PAYPAL_SELECTORS = [
    '[data-wf-paypal-button]',
    '[data-wf-paypal-element]',
    '.paypal-2'
  ];
  var LEGACY_BACKUP_KEYS = ['achzod_cart_backup', 'achzod_cart_timestamp'];
  var LEGACY_BACKUP_COOKIE = 'achzod_cart';
  var PROMO_STORAGE_KEY = 'achzod_klarna_promo';
  var CHECKOUT_ITEM_SELECTOR = '.w-commerce-commercecheckoutorderitem';
  var CHECKOUT_TOTAL_SELECTOR = '.w-commerce-commercecheckoutsummarytotal';
  var DOM_READY_TIMEOUT_MS = 4000;
  var DOM_READY_INTERVAL_MS = 120;

  // Purge tout état hérité du vieux système de backup pour éviter que d'anciens
  // paniers accumulés côté localStorage/cookie ne remontent dans Klarna.
  function purgeLegacyBackups() {
    try {
      LEGACY_BACKUP_KEYS.forEach(function (key) {
        localStorage.removeItem(key);
        sessionStorage.removeItem(key);
      });
    } catch (_) {}
    try {
      document.cookie = LEGACY_BACKUP_COOKIE + '=;expires=Thu, 01 Jan 1970 00:00:00 UTC;path=/;domain=.achzodcoaching.com';
      document.cookie = LEGACY_BACKUP_COOKIE + '=;expires=Thu, 01 Jan 1970 00:00:00 UTC;path=/';
    } catch (_) {}
    try {
      window.getAchzodCartBackup = function () { return []; };
      window.clearAchzodCart = function () {};
    } catch (_) {}
  }

  function parseEuro(value) {
    var text = String(value || '').replace(/\u00a0/g, ' ');
    var match = text.match(/([\d\s]+)[,.](\d{2})/);
    if (!match) return null;
    var amount = Number(match[1].replace(/\s/g, '') + '.' + match[2]);
    return Number.isFinite(amount) && amount > 0 ? amount : null;
  }

  function parseQuantity(row) {
    var input = row.querySelector('input[type="number"], input[name*="quantity" i]');
    if (input && Number.isSafeInteger(Number(input.value)) && Number(input.value) > 0) {
      return Number(input.value);
    }
    var quantityNode = row.querySelector(
      '.w-commerce-commercecheckoutorderitemquantitywrapper, [class*="quantity" i]'
    );
    var text = quantityNode ? quantityNode.textContent : row.textContent;
    var normalizedText = String(text || '').trim();
    var match = normalizedText.match(/(?:qt[ée]|qty|quantit[ée])\s*:?\s*(\d+)/i);
    if (!match && quantityNode) match = normalizedText.match(/^\s*(\d+)\s*$/);
    var quantity = match ? Number(match[1]) : 1;
    return Number.isSafeInteger(quantity) && quantity >= 1 && quantity <= 10 ? quantity : 1;
  }

  function decodeWebflowText(value) {
    var text = String(value || '');
    try {
      text = decodeURIComponent(text);
    } catch (_) {}
    return text;
  }

  function cleanProductName(value) {
    var original = decodeWebflowText(value);
    var normalized = original
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/<[^>]*>/g, ' ')
      .replace(/[^a-z0-9]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    // Webflow colle parfois la devise et la durée: "EUR8 semaines".
    var durationMatch = normalized.match(/(?:^|[^0-9])(4|8|12)\s+semaines?\b/);
    var duration = durationMatch ? durationMatch[1] : '';

    if (normalized.indexOf('private lab') !== -1 && duration) return 'Private Lab ' + duration + ' semaines';
    if (normalized.indexOf('essential') !== -1 && duration) return 'Essential ' + duration + ' semaines';
    if (normalized.indexOf('elite') !== -1 && duration) return 'Elite ' + duration + ' semaines';
    if (normalized.indexOf('coaching sans suivi') !== -1) return 'Coaching sans suivi';
    if (normalized.indexOf('anabolic code') !== -1) return 'Anabolic Code';
    if (normalized.indexOf('bioenergetique') !== -1) return 'Bioénergétique et timing de la nutrition';
    if (normalized.indexOf('liberer son potentiel') !== -1) return 'Libérer son potentiel génétique';
    if (normalized.indexOf('shred') !== -1) return '4 semaines pour être SHRED';
    return original.trim().slice(0, 120);
  }

  // Source de vérité : le DOM du checkout Webflow. On ne s'appuie plus sur
  // aucun backup localStorage/cookie — c'était la source du bug où les produits
  // s'accumulaient au retour depuis Klarna.
  function readDomItems() {
    return Array.prototype.map.call(
      document.querySelectorAll(CHECKOUT_ITEM_SELECTOR),
      function (row) {
        // Webflow peut laisser d'anciennes lignes cachées dans le DOM après un
        // retour navigateur. Elles ne font pas partie du panier affiché.
        var style = window.getComputedStyle(row);
        var rect = row.getBoundingClientRect();
        if (style.display === 'none' || style.visibility === 'hidden'
          || style.opacity === '0' || rect.width === 0 || rect.height === 0) {
          return null;
        }
        var nameNode = row.querySelector('.w-commerce-commercecheckoutorderitemdescriptionwrapper');
        var priceNode = row.querySelector('.w-commerce-commercecheckoutorderitemprice');
        var name = cleanProductName(nameNode ? nameNode.textContent : row.textContent);
        var price = parseEuro(priceNode ? priceNode.textContent : row.textContent);
        return name && price ? { name: name.slice(0, 120), price: price, quantity: parseQuantity(row) } : null;
      }
    ).filter(Boolean);
  }

  function waitForDomItems() {
    return new Promise(function (resolve) {
      var startedAt = Date.now();
      function poll() {
        var items = readDomItems();
        if (items.length > 0) return resolve(items);
        if (Date.now() - startedAt >= DOM_READY_TIMEOUT_MS) return resolve([]);
        window.setTimeout(poll, DOM_READY_INTERVAL_MS);
      }
      poll();
    });
  }

  function normalizePromotionCode(value) {
    return String(value || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 64);
  }

  function rememberPromotionCode() {
    var input = document.querySelector('[data-node-type="commerce-checkout-discount-input"]');
    var code = normalizePromotionCode(input ? input.value : '');
    try {
      if (code) sessionStorage.setItem(PROMO_STORAGE_KEY, code);
      else sessionStorage.removeItem(PROMO_STORAGE_KEY);
    } catch (_) {}
  }

  function readAppliedPromotionCode() {
    var text = String(document.body ? document.body.innerText : '');
    var match = text.match(/(?:discount|remise|r[ée]duction)\s*\(\s*([a-z0-9_-]{1,64})\s*\)/i);
    return normalizePromotionCode(match ? match[1] : '');
  }

  function readPromotionCode() {
    var appliedCode = readAppliedPromotionCode();
    if (appliedCode) return appliedCode;
    try {
      return normalizePromotionCode(sessionStorage.getItem(PROMO_STORAGE_KEY));
    } catch (_) {
      return '';
    }
  }

  function trackPromotionForm() {
    var form = document.querySelector('[data-node-type="commerce-checkout-discount-form"]');
    if (!form) return;
    form.addEventListener('submit', rememberPromotionCode, true);
    var button = form.querySelector('button');
    if (button) button.addEventListener('click', rememberPromotionCode, true);
  }

  async function buildPayload() {
    var items = await waitForDomItems();
    var totalNode = document.querySelector(CHECKOUT_TOTAL_SELECTOR);
    var totalAmount = parseEuro(totalNode ? totalNode.textContent : '');
    // Webflow rend actuellement le champ email du checkout en `type="text"`.
    // Garder les fallbacks standards pour ne pas casser une future migration.
    var emailNode = document.querySelector(
      '.w-commerce-commercecheckoutemailinput, input[name="email"], input[type="email"]'
    );
    var payload = {
      items: items,
      customerEmail: emailNode ? emailNode.value : '',
      successUrl: 'https://achzodcoaching.com/order-confirmation',
      cancelUrl: 'https://achzodcoaching.com/checkout',
    };
    if (totalAmount) payload.totalAmount = totalAmount;
    var discountCode = readPromotionCode();
    if (discountCode) payload.discountCode = discountCode;
    return payload;
  }

  function newAttemptId() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') {
      return window.crypto.randomUUID();
    }
    return 'checkout_' + Date.now() + '_' + Math.random().toString(36).slice(2);
  }

  function track(eventName, details) {
    window.dataLayer = window.dataLayer || [];
    window.dataLayer.push(Object.assign({ event: eventName }, details || {}));
  }

  function removeLegacyButtons(root) {
    root = root || document;
    LEGACY_IDS.forEach(function (id) {
      var node = root.nodeType === Node.ELEMENT_NODE && root.id === id
        ? root
        : root.querySelector && root.querySelector('#' + id);
      if (node) node.remove();
    });
    LEGACY_PAYPAL_SELECTORS.forEach(function (selector) {
      nodesMatching(root, selector).forEach(function (node) {
        if (node && node.id !== BUTTON_ID && !node.closest('#' + BUTTON_ID)) node.remove();
      });
    });
  }

  var KLARNA_RAIL = {
    url: API_URL,
    opening: 'Ouverture de Klarna...',
    event: 'klarna_checkout',
    unavailable: 'Klarna est momentanément indisponible. Réessaie dans un instant.'
  };
  var WHOP_RAIL = {
    url: WHOP_API_URL,
    opening: 'Ouverture du paiement...',
    event: 'whop_checkout',
    unavailable: 'Le paiement par carte est momentanément indisponible. Réessaie dans un instant ou utilise PayPal.'
  };

  function isWhopEnabled() {
    return !!(lastCheckoutConfig && lastCheckoutConfig.whop === true);
  }

  async function openKlarnaCheckout(button, errorBox, rail, payloadBuilder) {
    if (button && button.disabled) return;
    rail = rail || KLARNA_RAIL;

    var payload;
    try {
      payload = await (payloadBuilder || buildPayload)();
    } catch (_) {
      payload = { items: [] };
    }

    if (!payload.items.length) {
      if (errorBox) {
        errorBox.textContent = 'Ton panier semble vide. Recharge la page puis réessaie.';
        errorBox.style.display = 'block';
      }
      return;
    }

    var original = button ? button.innerHTML : '';
    if (button) {
      button.disabled = true;
      button.style.opacity = '.72';
      button.textContent = rail.opening;
    }
    if (errorBox) errorBox.style.display = 'none';

    var attemptId = newAttemptId();
    track(rail.event + '_started', {
      cart_quantity: payload.items.reduce(function (sum, item) { return sum + item.quantity; }, 0),
    });

    try {
      var response = await fetch(rail.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Checkout-Attempt': attemptId },
        body: JSON.stringify(Object.assign({},payload,{lead_ref:orientationLeadRef()})),
      });
      var data = await response.json().catch(function () { return {}; });
      if (!response.ok || !data.url) throw new Error(data.error || 'Le paiement ne répond pas');
      track(rail.event + '_ready');
      window.location.assign(data.url);
    } catch (error) {
      track(rail.event + '_error', { message: String(error.message || 'unknown').slice(0, 120) });
      if (errorBox) {
        errorBox.textContent = String(error.message || rail.unavailable);
        errorBox.style.display = 'block';
      }
      if (button) {
        button.disabled = false;
        button.style.opacity = '1';
        button.innerHTML = original;
      }
    }
  }

  async function isPayPalAvailable() {
    try {
      var controller = window.AbortController ? new AbortController() : null;
      var timeout = window.setTimeout(function () {
        if (controller) controller.abort();
      }, 1200);
      var response = await fetch(PAYPAL_CONFIG_URL, {
        method: 'GET',
        signal: controller ? controller.signal : undefined,
      });
      window.clearTimeout(timeout);
      var data = await response.json().catch(function () { return {}; });
      if (response.ok) lastCheckoutConfig = data;
      if (response.ok) return data.enabled !== false;
      // Une panne réseau/config transitoire ne doit pas faire disparaître
      // silencieusement PayPal. Le clic conservera son message d’erreur dédié.
      return true;
    } catch (_) {
      return true;
    }
  }

  async function openPayPalCheckout(button, errorBox, payloadBuilder) {
    if (button && button.disabled) return;

    var payload;
    try {
      payload = await (payloadBuilder || buildPayload)();
    } catch (_) {
      payload = { items: [] };
    }

    if (!payload.items.length) {
      if (errorBox) {
        errorBox.textContent = 'Ton panier semble vide. Recharge la page puis réessaie.';
        errorBox.style.display = 'block';
      }
      return;
    }

    var original = button ? button.innerHTML : '';
    if (button) {
      button.disabled = true;
      button.style.opacity = '.72';
      button.textContent = 'Ouverture de PayPal...';
    }
    if (errorBox) errorBox.style.display = 'none';

    var attemptId = newAttemptId();
    track('paypal_checkout_started', {
      cart_quantity: payload.items.reduce(function (sum, item) { return sum + item.quantity; }, 0),
    });

    try {
      var response = await fetch(PAYPAL_API_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Checkout-Attempt': attemptId },
        body: JSON.stringify(Object.assign({},payload,{lead_ref:orientationLeadRef()})),
      });
      var data = await response.json().catch(function () { return {}; });
      if (!response.ok || !data.url) throw new Error(data.error || 'Le paiement PayPal ne répond pas');
      track('paypal_checkout_ready');
      window.location.assign(data.url);
    } catch (error) {
      track('paypal_checkout_error', { message: String(error.message || 'unknown').slice(0, 120) });
      if (errorBox) {
        errorBox.textContent = String(error.message || (isWhopEnabled()
          ? 'PayPal est momentanément indisponible. Utilise la carte bancaire.'
          : 'PayPal est momentanément indisponible. Utilise Klarna ou carte bancaire.'));
        errorBox.style.display = 'block';
      }
      if (button) {
        button.disabled = false;
        button.style.opacity = '1';
        button.innerHTML = original;
      }
    }
  }

  function currentPageLabel() {
    var path = String(window.location.pathname || '/');
    var title = String(document.title || '').replace(/\s+/g, ' ').trim();
    if (/\/coaching/i.test(path)) return 'Page coaching';
    if (/\/product|\/produit|\/checkout|\/cart|\/panier/i.test(path)) return 'Page offre / panier';
    if (/\/blog|\/articles?/i.test(path)) return 'Article / contenu Achzod';
    return title ? title.slice(0, 80) : 'achzodcoaching.com';
  }

  function readUtmParams() {
    var params = new URLSearchParams(window.location.search || '');
    var utm = {};
    ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term'].forEach(function (key) {
      var value = params.get(key);
      if (value) utm[key] = value.slice(0, 160);
    });
    return utm;
  }

  function buildCoachingWhatsAppMessage(data) {
    var lines = [
      'Salut Achzod, je viens de ton site coaching.',
      '',
      'Page : ' + currentPageLabel()
    ];
    if (data.goal) lines.push('Objectif : ' + data.goal);
    if (data.blocker) lines.push('Blocage : ' + data.blocker);
    if (data.urgency) lines.push('Timing : ' + data.urgency);
    if (data.email) lines.push('Email : ' + data.email);
    if (data.phone) lines.push('Tel : ' + data.phone);
    if (data.details) lines.push('Contexte : ' + data.details);
    lines.push('', 'Je veux rejoindre ton coaching et choisir le niveau de suivi adapté à mon objectif.');
    return lines.join('\n');
  }

  function openCoachingWhatsApp(data) {
    window.open(
      'https://wa.me/971585210514?text=' + encodeURIComponent(buildCoachingWhatsAppMessage(data || {})),
      '_blank',
      'noopener,noreferrer'
    );
  }

  function trackCoachingLead(payload) {
    var safePayload = Object.assign({
      eventType: 'click',
      offer: 'Achzod Coaching',
      tier: 'coaching_direct',
      page: currentPageLabel(),
      placement: 'achzodcoaching_global',
      sourceUrl: String(window.location.href || '').slice(0, 500),
      referrer: String(document.referrer || '').slice(0, 500),
      utm: readUtmParams()
    }, payload || {});

    try {
      if (typeof window.gtag === 'function') {
        window.gtag('event', safePayload.eventType === 'form' ? 'generate_lead' : 'contact', {
          event_category: 'coaching_whatsapp',
          event_label: safePayload.placement,
          offer: safePayload.offer
        });
      }
    } catch (_) {}

    try {
      if (typeof window.fbq === 'function') {
        window.fbq('track', safePayload.eventType === 'form' ? 'Lead' : 'Contact', {
          content_name: safePayload.offer,
          content_category: 'coaching'
        });
      }
    } catch (_) {}

    try {
      fetch('https://apexlabs.achzodcoaching.com/api/track/whatsapp-lead', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        keepalive: true,
        body: JSON.stringify(safePayload)
      }).catch(function () {});
    } catch (_) {}
  }

  function injectCoachingWhatsAppHub() {
    if (document.getElementById('achzod-coaching-whatsapp-hub')) return;

    var style = document.createElement('style');
    style.id = 'achzod-coaching-whatsapp-hub-styles';
    style.textContent = [
      '#achzod-coaching-whatsapp-hub{position:fixed;right:18px;bottom:104px;z-index:2147483000;font-family:proxima-nova,Arial,sans-serif;color:#fff}',
      '#achzod-coaching-whatsapp-hub *{box-sizing:border-box}',
      '#achzod-coaching-wa-card{display:none;width:min(360px,calc(100vw - 28px));max-height:calc(100vh - 140px);margin-bottom:12px;border:1px solid rgba(255,255,255,.18);border-radius:16px;background:#101114;box-shadow:0 22px 60px rgba(0,0,0,.36);overflow:hidden;overflow-y:auto;-webkit-overflow-scrolling:touch}',
      '#achzod-coaching-wa-card.is-open{display:block}',
      '#achzod-coaching-wa-card.is-open+.achzod-coaching-wa-pulse{display:none}',
      '.achzod-coaching-wa-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;padding:16px 16px 10px;background:linear-gradient(135deg,#14181a,#102316)}',
      '.achzod-coaching-wa-kicker{margin:0 0 5px;color:#7cf4a8;font-size:11px;font-weight:900;letter-spacing:.08em;text-transform:uppercase}',
      '.achzod-coaching-wa-title{margin:0;color:#fff;font-size:18px;font-weight:900;line-height:1.08}',
      '.achzod-coaching-wa-sub{margin:6px 0 0;color:rgba(255,255,255,.78);font-size:13px;line-height:1.35}',
      '.achzod-coaching-wa-close{width:30px;height:30px;border:0;border-radius:50%;background:rgba(255,255,255,.12);color:#fff;font-size:20px;line-height:1;cursor:pointer}',
      '.achzod-coaching-wa-form{display:grid;gap:9px;padding:13px 16px 16px}',
      '.achzod-coaching-wa-row{display:grid;grid-template-columns:1fr 1fr;gap:8px}',
      '.achzod-coaching-wa-form input,.achzod-coaching-wa-form select,.achzod-coaching-wa-form textarea{width:100%;border:1px solid rgba(255,255,255,.14);border-radius:10px;background:#181a1f;color:#fff;padding:11px 12px;font:600 13px proxima-nova,Arial,sans-serif;outline:none}',
      '.achzod-coaching-wa-form textarea{min-height:70px;resize:vertical}',
      '.achzod-coaching-wa-form input::placeholder,.achzod-coaching-wa-form textarea::placeholder{color:rgba(255,255,255,.46)}',
      '.achzod-coaching-wa-error{display:none;color:#ffb2b2;font-size:12px;font-weight:700;line-height:1.3}',
      '.achzod-coaching-wa-submit{border:0;border-radius:11px;background:#25d366;color:#07140b;padding:12px 14px;font-size:14px;font-weight:950;cursor:pointer;box-shadow:0 12px 26px rgba(37,211,102,.28)}',
      '.achzod-coaching-wa-pulse{display:flex;align-items:center;gap:10px;min-height:56px;border:0;border-radius:999px;background:#25d366;color:#07140b;padding:10px 16px 10px 12px;font-weight:950;box-shadow:0 16px 42px rgba(37,211,102,.34);cursor:pointer}',
      '.achzod-coaching-wa-pulse span:first-child{display:grid;place-items:center;width:36px;height:36px;border-radius:50%;background:rgba(255,255,255,.38);font-size:19px}',
      '.achzod-coaching-wa-pulse small{display:block;color:rgba(7,20,11,.72);font-size:11px;font-weight:800;text-align:left}',
      '.achzod-coaching-wa-pulse strong{display:block;font-size:14px;line-height:1;text-align:left}',
      '@media(max-width:520px){html.achzod-wa-hub-mounted .apexlabs-sticky{display:none!important}#achzod-coaching-whatsapp-hub{left:12px;right:auto;bottom:96px}.achzod-coaching-wa-card{width:calc(100vw - 24px);max-height:calc(100vh - 128px);margin-bottom:0}.achzod-coaching-wa-row{grid-template-columns:1fr}.achzod-coaching-wa-pulse{padding-right:14px}}'
    ].join('');
    document.head.appendChild(style);
    document.documentElement.classList.add('achzod-wa-hub-mounted');

    var hub = document.createElement('div');
    hub.id = 'achzod-coaching-whatsapp-hub';
    if (/\/checkout\/?$/.test(window.location.pathname || '')) {
      hub.style.bottom = '102px';
    }
    hub.innerHTML = [
      '<div id="achzod-coaching-wa-card" role="dialog" aria-label="Orientation coaching WhatsApp">',
      '<div class="achzod-coaching-wa-head">',
      '<div><p class="achzod-coaching-wa-kicker">Orientation gratuite</p>',
      '<p class="achzod-coaching-wa-title">Tu veux le coaching ? Envoie ton cas.</p>',
      '<p class="achzod-coaching-wa-sub">Laisse ton contact et ton blocage. Le message WhatsApp part déjà structuré pour t’orienter rapidement.</p></div>',
      '<button type="button" class="achzod-coaching-wa-close" aria-label="Fermer">x</button>',
      '</div>',
      '<form class="achzod-coaching-wa-form">',
      '<div class="achzod-coaching-wa-row"><input name="email" type="email" placeholder="Email"><input name="phone" type="tel" placeholder="WhatsApp / tel"></div>',
      '<input name="goal" required placeholder="Objectif principal">',
      '<select name="blocker" required><option value="">Blocage principal</option><option>Perte de gras bloquée</option><option>Prise de muscle / recomposition</option><option>Manque de cadre et suivi</option><option>Énergie / sommeil / hormones</option><option>Je ne sais pas quoi choisir</option></select>',
      '<select name="urgency" required><option value="">Timing</option><option>Maintenant</option><option>Cette semaine</option><option>Ce mois-ci</option><option>Je compare encore</option></select>',
      '<textarea name="details" placeholder="Contexte rapide : niveau, poids, objectif, ce que tu as déjà essayé"></textarea>',
      '<div class="achzod-coaching-wa-error">Laisse au moins ton e-mail ou ton téléphone pour qu’on puisse te recontacter proprement.</div>',
      '<button type="submit" class="achzod-coaching-wa-submit">Envoyer sur WhatsApp</button>',
      '</form>',
      '</div>',
      '<button type="button" class="achzod-coaching-wa-pulse" aria-label="Contacter Achzod sur WhatsApp"><span>☎</span><span><small>Coaching Achzod</small><strong>Parler à Achzod</strong></span></button>'
    ].join('');
    document.body.appendChild(hub);

    var card = hub.querySelector('#achzod-coaching-wa-card');
    var pulse = hub.querySelector('.achzod-coaching-wa-pulse');
    var close = hub.querySelector('.achzod-coaching-wa-close');
    var form = hub.querySelector('form');
    var error = hub.querySelector('.achzod-coaching-wa-error');

    function setOpen(open) {
      card.classList.toggle('is-open', !!open);
    }

    pulse.addEventListener('click', function () {
      trackCoachingLead({ eventType: 'click', placement: 'achzodcoaching_floating_button' });
      setOpen(!card.classList.contains('is-open'));
    });
    close.addEventListener('click', function () { setOpen(false); });
    form.addEventListener('submit', function (event) {
      event.preventDefault();
      var data = {
        email: String(form.email.value || '').trim(),
        phone: String(form.phone.value || '').trim(),
        goal: String(form.goal.value || '').trim(),
        blocker: String(form.blocker.value || '').trim(),
        urgency: String(form.urgency.value || '').trim(),
        details: String(form.details.value || '').trim()
      };
      if (!data.email && !data.phone) {
        error.style.display = 'block';
        return;
      }
      error.style.display = 'none';
      trackCoachingLead(Object.assign({
        eventType: 'form',
        placement: 'achzodcoaching_global_form',
        contactEmail: data.email
      }, data));
      openCoachingWhatsApp(data);
      setOpen(false);
    });

    try {
      if (!sessionStorage.getItem('achzod_coaching_whatsapp_prompted_v1')) {
        sessionStorage.setItem('achzod_coaching_whatsapp_prompted_v1', '1');
        window.setTimeout(function () { setOpen(true); }, 12000);
      }
    } catch (_) {
      window.setTimeout(function () { setOpen(true); }, 12000);
    }
  }

  function replaceVisibleText(root, replacements) {
    if (!root) return;
    var textNodes = [];
    if (root.nodeType === Node.TEXT_NODE) {
      textNodes.push(root);
    } else if (document.createTreeWalker) {
      var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) textNodes.push(walker.currentNode);
    }
    textNodes.forEach(function (node) {
      var parentTag = node.parentElement && node.parentElement.tagName;
      if (!parentTag || /^(SCRIPT|STYLE|NOSCRIPT|TEXTAREA)$/i.test(parentTag)) return;
      var value = node.nodeValue;
      replacements.forEach(function (entry) {
        value = value.replace(entry[0], entry[1]);
      });
      if (value !== node.nodeValue) node.nodeValue = value;
    });
  }

  function nodesMatching(root, selector) {
    if (!root || root.nodeType !== Node.ELEMENT_NODE && root.nodeType !== Node.DOCUMENT_NODE) return [];
    var nodes = [];
    if (root.nodeType === Node.ELEMENT_NODE && root.matches(selector)) nodes.push(root);
    return nodes.concat(Array.prototype.slice.call(root.querySelectorAll(selector)));
  }

  function localizeCountrySelectors(root) {
    if (!window.Intl || typeof window.Intl.DisplayNames !== 'function') return;
    var names;
    try {
      names = new window.Intl.DisplayNames(['fr'], { type: 'region' });
    } catch (_) {
      return;
    }
    nodesMatching(
      root,
      'select[name*="country" i], select[class*="country" i], select[data-node-type*="country" i]'
    ).forEach(function (select) {
      Array.prototype.forEach.call(select.options || [], function (option) {
        var regionCode = String(
          option.value || option.getAttribute('data-country-code') || option.getAttribute('data-code') || ''
        ).trim().toUpperCase();
        if (/^[A-Z]{2}$/.test(regionCode)) {
          try {
            var translated = names.of(regionCode);
            if (translated && option.textContent !== translated) option.textContent = translated;
          } catch (_) {}
        }
      });
    });
  }

  // Ces libellés relèvent du parcours de paiement servi par ce dépôt. Les
  // contenus éditoriaux, metas, avis, prix et placeholders du site restent la
  // responsabilité de Webflow et ne sont volontairement plus réécrits ici.
  var CHECKOUT_TRANSLATIONS = [
    [/Pay with browser\.?/gi, 'Payer avec ce navigateur'],
    [/Shipping Address/gi, 'Adresse de livraison'],
    [/Billing address same as shipping/gi, 'L’adresse de facturation est identique à l’adresse de livraison'],
    [/No shipping methods are available for the address given\.?/gi, 'Aucun mode de livraison n’est disponible pour cette adresse.'],
    [/Full Name/gi, 'Nom complet'],
    [/Street Address/gi, 'Adresse'],
    [/State\/Province/gi, 'État / Province'],
    [/Zip\/Postal Code/gi, 'Code postal'],
    [/\bCountry\b/g, 'Pays'],
    [/\bRequired\b/g, 'Champ obligatoire'],
    [/Apply Discount/gi, 'Appliquer la remise'],
    [/THIS DISCOUNT IS INVALID\.?/gi, 'Ce code promotionnel est invalide.']
  ];

  function applyCheckoutLocalizations(root) {
    replaceVisibleText(root, CHECKOUT_TRANSLATIONS);
    localizeCountrySelectors(root);
    nodesMatching(root, 'input[type="submit"], input[type="button"], button').forEach(function (control) {
      if (control.tagName === 'INPUT') {
        var value = String(control.value || '');
        CHECKOUT_TRANSLATIONS.forEach(function (entry) { value = value.replace(entry[0], entry[1]); });
        if (value !== control.value) control.value = value;
      }
      var label = String(control.getAttribute('aria-label') || '');
      CHECKOUT_TRANSLATIONS.forEach(function (entry) { label = label.replace(entry[0], entry[1]); });
      if (label) control.setAttribute('aria-label', label);
    });
  }

  function enforceSingleCoachingQuantity(root) {
    // BF 2026-11-28 : plusieurs coachings et quantités > 1 autorisés (ex. 12 mois = 4 blocs).
    return;
    nodesMatching(root || document, '.w-commerce-commercecartitem').forEach(function (row) {
      var nameNode = row.querySelector(
        '.w-commerce-commercecartproductname, [data-node-type="commerce-cart-product-link"], [class*="productname" i]'
      );
      var productName = cleanProductName(nameNode ? nameNode.textContent : row.textContent);
      if (!/^(?:Coaching sans suivi|Essential|Elite|Private Lab)/.test(productName)) return;
      var input = row.querySelector('input[type="number"], input[name*="quantity" i]');
      if (!input) return;
      input.min = '1';
      input.max = '1';
      input.setAttribute('aria-label', 'Quantité fixée à 1 pour les coachings');
      if (Number(input.value) !== 1) {
        input.value = '1';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
      }
      var wrapper = input.closest('[class*="quantity" i]');
      if (wrapper) wrapper.style.display = 'none';
    });
  }

  function mountCoachingQuantityGuard() {
    function enforceSoon() {
      [0, 150, 600, 1500].forEach(function (delay) {
        window.setTimeout(function () { enforceSingleCoachingQuantity(document); }, delay);
      });
    }
    enforceSoon();
    document.addEventListener('click', function (event) {
      var target = event.target && event.target.closest
        ? event.target.closest('[data-node-type="commerce-add-to-cart-button"], .w-commerce-commerceaddtocartbutton')
        : null;
      if (target) enforceSoon();
    }, true);
    var observer = new MutationObserver(function (mutations) {
      mutations.forEach(function (mutation) {
        Array.prototype.forEach.call(mutation.addedNodes || [], function (node) {
          enforceSingleCoachingQuantity(node);
        });
      });
    });
    observer.observe(document.body, { childList: true, subtree: true });
  }

  // ---------------------------------------------------------------------------
  // Panier latéral (cart drawer) : quand Whop est actif, carte bancaire
  // via Whop + PayPal 4x directement depuis le panier, sans passer par le
  // checkout natif Webflow (qui exige Stripe pour la carte).
  // ---------------------------------------------------------------------------
  // Whop n'offre pas de paiement fractionné par carte : libellé « Carte bancaire »,
  // seul PayPal 4x garde l'astérisque d'éligibilité.
  var WHOP_CARD_LABEL = 'Carte bancaire';
  var WHOP_CARD_ARIA = 'Payer par carte bancaire';
  var WHOP_PAYMENT_NOTE = 'Paiement sécurisé par Whop, en EUR. *4x PayPal sous réserve d’éligibilité.';
  var checkoutConfigPromise = null;

  function loadCheckoutConfig() {
    if (!checkoutConfigPromise) {
      checkoutConfigPromise = isPayPalAvailable().then(function (paypal) {
        return { paypal: paypal, whop: isWhopEnabled() };
      });
    }
    return checkoutConfigPromise;
  }

  function readDrawerItems() {
    return Array.prototype.map.call(document.querySelectorAll(CART_ITEM_SELECTOR), function (row) {
      var style = window.getComputedStyle(row);
      if (style.display === 'none' || style.visibility === 'hidden') return null;
      var info = row.querySelector('.w-commerce-commercecartiteminfo') || row;
      var name = cleanProductName(info.textContent);
      var input = row.querySelector('input.w-commerce-commercecartquantity, input[type="number"], input[name*="quantity" i]');
      var quantity = input && Number.isSafeInteger(Number(input.value)) && Number(input.value) > 0 ? Number(input.value) : 1;
      return name ? { name: name.slice(0, 120), quantity: Math.min(quantity, 10) } : null;
    }).filter(Boolean);
  }

  function buildDrawerPayloadFrom(bar) {
    return function () {
      var promoInput = bar.querySelector('.ac-drawer-promo');
      var payload = {
        items: readDrawerItems(),
        customerEmail: '',
        successUrl: 'https://achzodcoaching.com/order-confirmation',
        cancelUrl: 'https://achzodcoaching.com/checkout',
      };
      var code = normalizePromotionCode(promoInput ? promoInput.value : '');
      if (code) payload.discountCode = code;
      return Promise.resolve(payload);
    };
  }

  function renderDrawerBar(footer, config) {
    if (!footer || document.getElementById(DRAWER_BAR_ID)) return;
    var bar = document.createElement('div');
    bar.id = DRAWER_BAR_ID;
    bar.setAttribute('style', 'margin:12px 0 6px;font-family:inherit');
    bar.innerHTML = '<input type="text" class="ac-drawer-promo" autocomplete="off" placeholder="Code promo (facultatif)" aria-label="Code promo" style="width:100%;margin:0 0 8px;padding:10px 12px;border:1px solid rgba(0,0,0,.2);border-radius:8px;font-size:14px">'
      + '<div class="ac-payment-grid" style="display:grid;grid-template-columns:' + (config.paypal ? '1fr 1fr' : '1fr') + ';gap:8px">'
      + '<button type="button" class="ac-whop-btn" aria-label="' + WHOP_CARD_ARIA + '" style="width:100%;padding:13px 10px;background:#0A0B09;color:#fff;font-weight:800;font-size:14px;border:0;border-radius:10px;cursor:pointer;white-space:nowrap">' + WHOP_CARD_LABEL + '</button>'
      + (config.paypal ? '<button type="button" class="ac-paypal-btn" aria-label="Payer avec PayPal en 4 fois sous réserve d’éligibilité" style="width:100%;display:flex;align-items:center;justify-content:center;gap:8px;padding:13px 10px;background:#fff;color:#003087;font-weight:800;font-size:14px;border:1px solid rgba(0,0,0,.12);border-radius:10px;cursor:pointer;white-space:nowrap"><img src="https://www.paypalobjects.com/webstatic/icon/pp258.png" alt="PayPal" style="height:18px">PayPal 4x*</button>' : '')
      + '</div><div class="ac-payment-note" style="margin:6px 0 0;font-size:11px;line-height:1.25;text-align:center;opacity:.8">' + WHOP_PAYMENT_NOTE + '</div>'
      + '<div role="alert" aria-live="polite" style="display:none;margin:6px 0 0;font-size:13px;font-weight:700;text-align:center"></div>';
    var checkoutButton = footer.querySelector('.w-commerce-commercecartcheckoutbutton, [data-node-type="cart-checkout-button"]');
    if (checkoutButton && checkoutButton.parentNode) checkoutButton.parentNode.insertBefore(bar, checkoutButton);
    else footer.appendChild(bar);

    var errorBox = bar.querySelector('[role="alert"]');
    var promo = bar.querySelector('.ac-drawer-promo');
    var payloadBuilder = buildDrawerPayloadFrom(bar);
    // Le champ est dans le formulaire du panier Webflow : Entrée ne doit pas le soumettre.
    promo.addEventListener('keydown', function (event) {
      if (event.key === 'Enter') event.preventDefault();
    });
    var whopButton = bar.querySelector('.ac-whop-btn');
    whopButton.addEventListener('click', function () {
      return openKlarnaCheckout(whopButton, errorBox, WHOP_RAIL, payloadBuilder);
    });
    var paypalButton = bar.querySelector('.ac-paypal-btn');
    if (paypalButton) paypalButton.addEventListener('click', function () {
      return openPayPalCheckout(paypalButton, errorBox, payloadBuilder);
    });
  }

  function ensureDrawerBar() {
    var footer = document.querySelector('.w-commerce-commercecartfooter');
    if (!footer || document.getElementById(DRAWER_BAR_ID)) return;
    if (!document.querySelector(CART_ITEM_SELECTOR)) return;
    loadCheckoutConfig().then(function (config) {
      if (config.whop) renderDrawerBar(document.querySelector('.w-commerce-commercecartfooter'), config);
    }).catch(function () {});
  }

  function setupCartDrawerPayments() {
    function soon() {
      [150, 600, 1500].forEach(function (delay) { window.setTimeout(ensureDrawerBar, delay); });
    }
    // Ouverture du panier, ajout au panier ou changement de quantité : Webflow
    // re-rend le panier, on remet la barre si elle a disparu.
    document.addEventListener('click', function (event) {
      var target = event.target && event.target.closest
        ? event.target.closest('[data-node-type="commerce-cart-open-link"], .w-commerce-commercecartopenlink, [data-node-type="commerce-add-to-cart-button"], .w-commerce-commerceaddtocartbutton, .w-commerce-commercecartcontainerwrapper')
        : null;
      if (target) soon();
    }, true);
    document.addEventListener('change', function (event) {
      if (event.target && event.target.closest && event.target.closest('.w-commerce-commercecartcontainerwrapper')) soon();
    }, true);
  }

  function hideNativeCardCheckout() {
    if (!lastCheckoutConfig || lastCheckoutConfig.hideNativeCheckout !== true) return;
    var style = document.createElement('style');
    style.id = 'achzod-hide-native-card';
    style.textContent = NATIVE_CARD_SELECTORS.join(',') + '{display:none!important}';
    document.head.appendChild(style);
  }

  var isCheckoutPage = /\/checkout\/?$/.test(window.location.pathname);

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mountCoachingQuantityGuard);
  } else {
    mountCoachingQuantityGuard();
  }

  if (isCheckoutPage) {
    // Les widgets WhatsApp flottants passent au-dessus de la barre de paiement
    // sur certains mobiles et interceptent le clic PayPal/Klarna.
    var checkoutOverlayGuard = document.createElement('style');
    checkoutOverlayGuard.id = 'achzod-checkout-overlay-guard';
    checkoutOverlayGuard.textContent = [
      'html body #achzod-chat-footer{display:none!important;visibility:hidden!important;opacity:0!important;pointer-events:none!important}',
      'html body #achzod-coaching-whatsapp-hub{display:none!important;visibility:hidden!important;opacity:0!important;pointer-events:none!important}',
      'html body .apexlabs-sticky{display:none!important;visibility:hidden!important;opacity:0!important;pointer-events:none!important}',
      '@media(max-width:420px){#achzod-klarna-checkout{padding:8px 10px calc(8px + env(safe-area-inset-bottom))!important}#achzod-klarna-checkout button{min-height:48px!important;padding:11px 7px!important;gap:6px!important;font-size:13px!important;white-space:nowrap!important}#achzod-klarna-checkout .ac-klarna-btn img{height:18px!important}#achzod-klarna-checkout .ac-paypal-btn img{height:18px!important}}',
      '@media(max-width:360px){#achzod-klarna-checkout .ac-payment-grid{grid-template-columns:1fr!important}}'
    ].join('');
    document.head.appendChild(checkoutOverlayGuard);

  } else if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', injectCoachingWhatsAppHub);
    document.addEventListener('DOMContentLoaded', setupCartDrawerPayments);
  } else {
    injectCoachingWhatsAppHub();
    setupCartDrawerPayments();
  }

  if (!isCheckoutPage) return;

  // Webflow inclut encore ce fichier globalement, mais aucun préflight PayPal,
  // appel Klarna ni observer de paiement n'est démarré hors du checkout.

  // Recharge complète du checkout Webflow quand la page revient du cache
  // (bouton retour navigateur, retour depuis Stripe/Klarna). Force la lecture
  // du panier réel côté serveur Webflow au lieu du snapshot mis en cache.
  function setupBFCacheReload() {
    window.addEventListener('pageshow', function (event) {
      var navigation = window.performance && window.performance.getEntriesByType
        ? window.performance.getEntriesByType('navigation')[0]
        : null;
      if (event.persisted || (navigation && navigation.type === 'back_forward')) {
        window.location.reload();
      }
    });
  }

  async function mount() {
    purgeLegacyBackups();
    applyCheckoutLocalizations(document.body);
    removeLegacyButtons();
    var checkoutObserver = new MutationObserver(function (mutations) {
      mutations.forEach(function (mutation) {
        Array.prototype.forEach.call(mutation.addedNodes || [], function (node) {
          applyCheckoutLocalizations(node);
          removeLegacyButtons(node);
        });
      });
    });
    checkoutObserver.observe(document.body, { childList: true, subtree: true });
    setupBFCacheReload();
    if (document.getElementById(BUTTON_ID)) return;
    trackPromotionForm();
    var paypalAvailable = await isPayPalAvailable();

    var wrap = document.createElement('div');
    wrap.id = BUTTON_ID;
    wrap.setAttribute('style', 'position:fixed;bottom:0;left:0;right:0;z-index:99999;padding:12px 15px;background:#FFB3C7;box-shadow:0 -4px 18px rgba(0,0,0,.25)');
    var whopEnabled = isWhopEnabled();
    var firstButton = whopEnabled
      ? '<button type="button" class="ac-klarna-btn ac-whop-btn" aria-label="' + WHOP_CARD_ARIA + '" style="width:100%;display:flex;align-items:center;justify-content:center;gap:10px;padding:15px 14px;background:#0A0B09;color:#fff;font-weight:800;font-size:15px;border:0;border-radius:10px;cursor:pointer">' + WHOP_CARD_LABEL + '</button>'
      : '<button type="button" class="ac-klarna-btn" aria-label="Payer avec Klarna en 3 fois sous réserve d’éligibilité" style="width:100%;display:flex;align-items:center;justify-content:center;gap:10px;padding:15px 14px;background:#0A0B09;color:#fff;font-weight:800;font-size:15px;border:0;border-radius:10px;cursor:pointer"><img src="https://x.klarnacdn.net/payment-method/assets/badges/generic/klarna.svg" alt="Klarna" style="height:22px">Klarna 3x*</button>';
    var paymentNote = whopEnabled
      ? WHOP_PAYMENT_NOTE
      : 'Paiement en EUR. *3x Klarna et 4x PayPal sous réserve d’éligibilité.';
    wrap.innerHTML = '<div class="ac-payment-grid" style="width:100%;max-width:520px;margin:0 auto;display:grid;grid-template-columns:' + (paypalAvailable ? '1fr 1fr' : '1fr') + ';gap:10px">' + firstButton + (paypalAvailable ? '<button type="button" class="ac-paypal-btn" aria-label="Payer avec PayPal en 4 fois sous réserve d’éligibilité" style="width:100%;display:flex;align-items:center;justify-content:center;gap:10px;padding:15px 14px;background:#fff;color:#003087;font-weight:800;font-size:15px;border:0;border-radius:10px;cursor:pointer"><img src="https://www.paypalobjects.com/webstatic/icon/pp258.png" alt="PayPal" style="height:20px">PayPal 4x*</button>' : '') + '</div><div class="ac-payment-note" style="max-width:520px;margin:7px auto 0;color:#0A0B09;font-size:11px;line-height:1.25;text-align:center">' + paymentNote + '</div><div role="alert" aria-live="polite" style="display:none;max-width:520px;margin:8px auto 0;color:#0A0B09;font-size:13px;font-weight:700;text-align:center"></div>';
    if (whopEnabled) hideNativeCardCheckout();
    document.body.appendChild(wrap);

    function reserveCheckoutBarSpace() {
      document.body.style.paddingBottom = Math.ceil(wrap.getBoundingClientRect().height + 12) + 'px';
    }
    reserveCheckoutBarSpace();
    if (typeof window.ResizeObserver === 'function') {
      new window.ResizeObserver(reserveCheckoutBarSpace).observe(wrap);
    } else {
      window.addEventListener('resize', reserveCheckoutBarSpace);
    }

    var klarnaButton = wrap.querySelector('.ac-klarna-btn');
    var paypalButton = wrap.querySelector('.ac-paypal-btn');
    var errorBox = wrap.querySelector('[role="alert"]');
    var cardRail = whopEnabled ? WHOP_RAIL : KLARNA_RAIL;
    window.klarnaGo = function () {
      return openKlarnaCheckout(klarnaButton, errorBox, cardRail);
    };
    window.paypalGo = function () {
      return openPayPalCheckout(paypalButton, errorBox);
    };
    klarnaButton.addEventListener('click', function () {
      return openKlarnaCheckout(klarnaButton, errorBox, cardRail);
    });
    if (paypalButton) paypalButton.addEventListener('click', function () {
      return openPayPalCheckout(paypalButton, errorBox);
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount);
  else mount();
})();
