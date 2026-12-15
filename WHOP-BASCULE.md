# Bascule carte / paiement en plusieurs fois vers Whop

Désactivée par défaut. Tant que `WHOP_ENABLED` n'est pas `true`, le serveur et le script Webflow se comportent exactement comme avant (Klarna 3x via Stripe FR, PayPal 4x, carte Webflow native).

## Ce que fait `WHOP_ENABLED=true`

- `POST /checkout-whop` : prend le panier Webflow (même format que `/checkout-klarna`), le valide avec `checkout-security.js` (catalogue, quantités, `DEFAULT_PROMOTION_RULES`, cohérence avec le total affiché) et crée une checkout configuration Whop (`POST /checkout_configurations`) avec une variante en ligne au total final (remise comprise). Retour sur `https://achzodcoaching.com/order-confirmation?session_id=wr_…&provider=whop`.
- `/checkout-klarna` et `/checkout` redirigent vers ce même flux Whop (anciens scripts en cache) : plus aucune session Stripe n'est créée.
- `POST /webhook-whop` : signature Standard Webhooks (`WHOP_WEBHOOK_SECRET`), dédoublonnage par `webhook-id` (Redis), réponse 200 immédiate. `payment.succeeded` déclenche la même livraison que Stripe/PayPal : notification vendeur, email client + liens ebooks, sync Apex (exclusion relances), SendPulse « My emails », attribution orientation (`provider: whop`). Chaque effet est « au plus une fois » par paiement (`whop_payment:<pay_…>`). `dispute.created` (et litige perdu) envoie une alerte à l'admin ; les remboursements sont journalisés.
- `/order-data` et `/download-links` acceptent `session_id=wr_…` : commande payée enregistrée par le webhook, sinon paiement relu chez Whop et même livraison idempotente.
- `/paypal/config` (et `/checkout/config`) renvoie `{ enabled, paypal, whop, hideNativeCheckout }`.
- Script `webflow-klarna.js` :
  - `/checkout` : la barre affiche « Carte / plusieurs fois* » (Whop) + « PayPal 4x* » au lieu de « Klarna 3x* ». Le paiement carte natif Webflow (Stripe) est masqué, sauf si `WHOP_HIDE_WEBFLOW_CARD=false`.
  - Panier latéral : un champ code promo + « Carte / plusieurs fois* » + « PayPal 4x* » au-dessus du bouton Commander, pour payer sans passer par le checkout natif Webflow.
- PayPal (`/checkout-paypal`, `/paypal/return`) n'est pas modifié. Il est désactivé dans le checkout Whop pour rester sur son propre rail.

## Variables d'environnement (Render, service achzod-klarna-checkout)

| Variable | Valeur |
|---|---|
| `WHOP_ENABLED` | `true` pour activer |
| `WHOP_API_KEY` | clé API Whop de la company (`checkout_configuration:create`, `checkout_configuration:delete`, `payment:basic:read`, probablement `plan:create` pour la variante en ligne) |
| `WHOP_COMPANY_ID` | `biz_quhZVVIF5yqbAp` |
| `WHOP_WEBHOOK_SECRET` | secret `ws_…` du webhook ci-dessous |
| `WHOP_API_VERSION` | `2026-12-14` |
| facultatif `WHOP_ENV` | `sandbox` pour `sandbox-api.whop.com` |
| facultatif `WHOP_PRODUCT_ID` | produit Whop de rattachement (`prod_…`) |
| facultatif `WHOP_HIDE_WEBFLOW_CARD` | `false` pour laisser visible la carte native Webflow |
| facultatif `ADMIN_EMAIL` | destinataire des alertes litige (défaut coaching@achzodcoaching.com) |

`REDIS_URL` reste obligatoire (commandes en attente, idempotence).

## Webhook Whop

URL : `https://achzod-klarna-checkout.onrender.com/webhook-whop`, version `2026-12-14`, événements `payment.succeeded`, `refund.created`, `refund.updated`, `dispute.created`, `dispute.updated`.

Un webhook Whop envoie les événements de toute la company : les paiements Apex (sans `metadata.source = achzodcoaching_webflow`) sont ignorés ici, et inversement côté Apex.

## Tests

`npm run test:whop` (inclus dans `npm test`).
