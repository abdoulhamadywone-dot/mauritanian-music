# Activer les comptes et le Studio Artiste

Le code des comptes, des sessions et du Studio Artiste est en place et testé, mais **désactivé par défaut** (`ACCOUNTS_ENABLED = "false"` dans `wrangler.jsonc`). Tant que ce réglage reste à `false`, le site se comporte exactement comme avant : catalogue public, lecteur, téléversement administrateur et aperçu du Studio en lecture seule.

Suis les étapes dans l'ordre. Aucune clé ni aucun mot de passe ne doit être écrit dans Git, dans le code ou dans un message.

## 1 et 2. Code et migrations : faits

Le code est fusionné dans `main` et déployé par l'intégration GitHub de Cloudflare (Workers Builds), qui publie le site à chaque mise à jour de `main`. Les migrations 0001 à 0004 ont été appliquées à la base D1 de production le 11 décembre 2026.

Pour une future migration 0005 : `npx wrangler d1 migrations apply "Mauritanian Music DB" --remote`, ou le workflow GitHub **Apply D1 migrations** si les secrets `CLOUDFLARE_API_TOKEN` (avec le droit D1 Edit) et `CLOUDFLARE_ACCOUNT_ID` sont à jour dans GitHub.

**Prérequis pour la suite : un nom de domaine.** Resend n'envoie d'e-mails à tous les destinataires que depuis un domaine vérifié qui t'appartient ; une adresse `workers.dev` ne suffit pas. Un domaine peut s'acheter directement dans Cloudflare (Domain Registration) puis être relié au Worker (Workers → mauritanian-music → Settings → Domains & Routes).

## 3. Configurer l'envoi d'e-mails (Resend)

Les e-mails servent à confirmer les adresses, réinitialiser les mots de passe et inviter des éditeurs.

1. Crée un compte sur resend.com et vérifie ton nom de domaine (enregistrements DNS fournis par Resend).
2. Crée une clé API, puis enregistre-la comme secret du Worker :
   ```bash
   npx wrangler secret put RESEND_API_KEY
   ```
3. Dans le tableau de bord Cloudflare → Workers → `mauritanian-music` → **Settings** → **Variables**, ajoute deux variables en texte :
   - `EMAIL_FROM` : par exemple `Mauritanian Music <compte@ton-domaine>` (adresse du domaine vérifié) ;
   - `APP_ORIGIN` : l'adresse publique du site en `https://`, sans barre finale.

   `keep_vars` est activé dans `wrangler.jsonc`, donc les prochains déploiements ne les effaceront pas.

## 4. Activer les comptes

Dans `wrangler.jsonc`, remplace `"ACCOUNTS_ENABLED": "false"` par `"true"`, puis fusionne ce changement dans `main`. Ensuite, ouvre `https://<ton-site>/api/health` : `accountsEnabled` et `registrationOpen` doivent valoir `true`.

## 5. Créer le premier administrateur

1. Sur le site, ouvre **Studio Artiste** → **Créer un compte**, puis confirme ton adresse grâce à l'e-mail reçu.
2. Donne-toi le rôle d'administrateur de la plateforme (il ne peut jamais être obtenu par le site lui-même) :
   ```bash
   npx wrangler d1 execute "Mauritanian Music DB" --remote --command "UPDATE users SET is_platform_admin = 1 WHERE email = 'ton-adresse@exemple.com'"
   ```
3. Reconnecte-toi : l'onglet **Vérifications** apparaît dans le Studio.

## Ce que les artistes peuvent faire

- créer un compte, confirmer leur adresse, se connecter, changer ou réinitialiser leur mot de passe ;
- créer un profil d'artiste (ville, biographie, liens) et en devenir propriétaire ;
- créer des sorties (single, EP, album, compilation), y envoyer des morceaux, les écouter en privé, puis publier tout de suite ou programmer une date ;
- archiver une sortie publiée (elle disparaît du catalogue) ou la remettre en brouillon ;
- inviter des éditeurs par e-mail et gérer l'équipe ;
- demander le badge vérifié, accordé uniquement par un administrateur.

## Revenir en arrière

Remets `ACCOUNTS_ENABLED` à `"false"` et redéploie. Les comptes et le Studio se ferment aussitôt. Les sorties déjà publiées restent dans le catalogue, et aucune donnée D1 ni aucun fichier R2 n'est supprimé.

## Exploitation

- Les sorties programmées sont publiées par une tâche Cloudflare (cron) toutes les 5 minutes.
- Pour suspendre un compte : `UPDATE users SET status = 'suspended' WHERE email = '…'`. Ses sessions sont refusées dès la requête suivante.
- Les actions sensibles sont tracées dans la table `security_audit_log`, sans aucun secret.
- Le téléversement administrateur (`#admin` avec `UPLOAD_TOKEN`) continue de fonctionner comme avant.
