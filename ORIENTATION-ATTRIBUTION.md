# Attribution du coaching

Le script Webflow conserve uniquement un handoff signé opaque dans sessionStorage et le transmet aux parcours Klarna et PayPal, sans email ni téléphone dans ce stockage. Les sessions Stripe personnalisées conservent la référence dans session.metadata et payment_intent.metadata; PayPal dans custom_id et le pending-order Redis. Le montant et les produits restent calculés par le catalogue existant. Aucun prix, rail ou webhook existant n’est remplacé.

ORIENTATION_ATTRIBUTION_KEY est une clé de service partagée uniquement avec Orientation. Elle valide le handoff et protège POST /orientation/paid (lecture seule des reçus Redis). Une référence invalide n’interrompt pas le checkout, mais ne peut pas attribuer la vente.

Après confirmation native du paiement fournisseur et seulement pour un produit coaching, le reçu est enregistré en Redis. Les paiements carte Webflow natifs sont rapprochables par hash SHA256 de l’email normalisé exact : ce rapprochement identifie un acheteur, PAS une acquisition WhatsApp. Aucune corrélation par nom. Aucune valeur envoyée par le navigateur ne peut déclarer un achat.

Les webhooks conservent leur contrat at-most-once existant; aucun replay d’email ajouté. La récupération des reçus par Orientation actualise son CRM et arrête les relances. Un audit manuel achats/conversation/consentement reste obligatoire avant une relance. La lecture des conversations WhatsApp n’est pas couverte par ce module.

Tests: npm test. Pas de commande de paiement réel ni envoi de message dans les tests. La suite Redis réelle est ignorée si redis-server est absent; la persistance doit alors être vérifiée contre Redis déployé sans fausse preuve de paiement.
