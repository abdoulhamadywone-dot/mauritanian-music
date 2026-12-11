# Mauritanian Music

**La plateforme de découverte et d'écoute de la musique mauritanienne.**

Mauritanian Music est une plateforme de streaming pensée pour mettre en avant les artistes, les langues et les scènes musicales de Mauritanie. Son interface reprend les repères familiers des grandes plateformes musicales tout en donnant une place centrale aux artistes locaux.

## Fonctionnalités disponibles

- Catalogue public alimenté par les morceaux publiés dans Cloudflare R2, avec pagination pour les catalogues dépassant 1 000 titres.
- Lecture audio intégrée avec lecture en continu, commandes du lecteur, lecture aléatoire, répétition d'un morceau et prise en charge des requêtes HTTP Range. Raccourcis clavier : Espace pour lecture/pause, flèches gauche/droite pour avancer ou reculer de 5 secondes, N/P pour changer de morceau.
- Identification visuelle et accessible du morceau en cours de lecture dans les cartes et la liste du catalogue.
- Playlists locales avec création, renommage, suppression et retrait de morceaux ; l’ordre personnalisé des titres est respecté à l’affichage et pendant la lecture, sans être remplacé par le tri général du catalogue.
- Partage d'un morceau avec un lien direct qui ouvre sa fiche dans le lecteur de la plateforme.
- Recherche, filtres accessibles par genre et langue avec état de sélection annoncé, réinitialisation rapide des filtres, et tri du catalogue par nouveautés, titre ou artiste. La recherche couvre aussi les albums, la ville et la biographie des artistes.
- Message de récupération avec bouton de nouvelle tentative lorsque le catalogue ne peut pas être chargé.
- États vides adaptés aux favoris, playlists, artistes suivis, albums et résultats filtrés, avec raccourcis vers la bonne section.
- Pages artistes avec ville, biographie, réseaux sociaux, morceaux et albums renseignés dans les métadonnées.
- Bibliothèque personnelle sur l'appareil : favoris, playlists, historique récent et artistes suivis. Le volume du lecteur est également mémorisé sur l'appareil.
- Interface responsive avec navigation adaptée aux téléphones.
- Comptes et Studio Artiste (désactivés par défaut, voir [l'activation](docs/ACCOUNTS-ACTIVATION.md)) : inscription avec confirmation de l'adresse e-mail, connexion, mot de passe oublié, profils d'artiste, sorties en brouillon, envoi de morceaux, écoute privée, publication immédiate ou programmée, archivage, équipe avec invitations d'éditeurs, et badge vérifié accordé par un administrateur. Tant que les comptes ne sont pas activés, le Studio reste un aperçu en lecture seule construit à partir du catalogue.
- Installation possible comme application web progressive (PWA). Le mode hors ligne conserve uniquement l'enveloppe de l'application ; l'écoute et le catalogue nécessitent une connexion.

## Monétisation (publicités)

- **Écoutes qualifiées** : une écoute compte après 30 secondes réellement jouées (ticket à usage unique, empreinte d'appareil hachée sans IP stockée, plafonds par jour).
- **Publicités maison** : l'admin crée des campagnes audio (jouées entre les morceaux) ou bannières (en haut des pages), avec un prix et un nombre de diffusions achetées. Une diffusion vaut `prix / diffusions`.
- **Partage** : chaque pub est attribuée à l'artiste du morceau écouté ; l'artiste reçoit sa part (60 % par défaut, réglable). Les pubs sans morceau reviennent à la plateforme.
- **Suivi** : onglets Publicités, Revenus (par mois, export CSV, enregistrement des paiements mobile money), Écoutes et Réglages dans l'admin ; bloc « Écoutes et revenus » dans le Studio Artiste.
- Les paiements restent manuels (Bankily, Masrvi, Sedad…) et sont enregistrés dans l'admin.

## Architecture

- **Frontend :** JavaScript natif, Vite et CSS.
- **Application et API :** Cloudflare Worker.
- **Fichiers audio :** Cloudflare R2, bucket `mauritanian-music-audio`.
- **Comptes, profils et sorties :** Cloudflare D1, binding Worker `DB` (code serveur dans `src/server/`).
- **E-mails :** API Resend (confirmation, réinitialisation, invitations).
- **Tests :** Node.js test runner pour les routes Worker, les comptes et le Studio (contre une vraie base SQLite construite à partir des migrations), et Python standard library pour les migrations.

Le catalogue public lit toujours R2. Un morceau envoyé depuis le Studio est stocké dans R2 avec la marque `source: studio` : il n'apparaît dans le catalogue et n'est lisible publiquement qu'une fois sa sortie publiée dans D1. Si D1 est indisponible, ces morceaux sont masqués, jamais exposés. Les morceaux téléversés par l'administrateur ne changent pas.

## Développement local

Prérequis : Node.js 22 ou version compatible et Python 3.

```bash
npm install
npm run dev
```

Construire la version de production :

```bash
npm run build
```

Vérifier le Worker et les migrations :

```bash
node --test scripts/test-worker.test.mjs scripts/test-accounts.test.mjs
python3 scripts/test-migrations.py
```

## Déploiement et configuration

La configuration Cloudflare se trouve dans `wrangler.jsonc`. Les noms de bindings existants sont :
- `ASSETS` pour les fichiers frontend.
- `MUSIC_STORE` pour le bucket audio R2.
- `DB` pour la future base D1.

Le jeton d'administration des téléversements doit rester un secret Cloudflare Worker nommé `UPLOAD_TOKEN`. Ne jamais le placer dans le code frontend, dans Git ou dans un message.

Les migrations D1 distantes disposent d'un workflow GitHub Actions manuel et protégé, documenté dans [docs/D1-SETUP.md](docs/D1-SETUP.md). Les étapes complètes pour ouvrir les comptes (migrations, e-mails, premier administrateur) sont dans [docs/ACCOUNTS-ACTIVATION.md](docs/ACCOUNTS-ACTIVATION.md).

Pour tester les comptes en local, crée un fichier `.dev.vars` (ignoré par Git) avec `ACCOUNTS_ENABLED=true`, applique les migrations avec `npx wrangler d1 migrations apply "Mauritanian Music DB" --local`, puis lance `npx wrangler dev`.

## Sécurité et limites actuelles

- L'API de téléversement reste protégée par le secret administrateur existant.
- Les comptes restent fermés tant que `ACCOUNTS_ENABLED` ne vaut pas `"true"` ; l'inscription exige en plus un service d'e-mails configuré.
- Mots de passe hachés avec PBKDF2-SHA256 (100 000 itérations, sel aléatoire) ; seuls les hachages des jetons de session et des liens à usage unique sont stockés.
- Sessions dans un cookie `__Host-` Secure, HttpOnly, SameSite=Lax ; toute modification exige la même origine et un corps JSON (protection CSRF).
- Limitation du nombre d'essais côté serveur (inscription, connexion, réinitialisation, invitations, envois), réponses génériques qui ne révèlent pas si une adresse existe.
- Chaque action du Studio vérifie l'appartenance à l'équipe de l'artiste dans D1 ; le badge vérifié n'est accordé que par un administrateur.
- Les favoris, playlists, suivis et l'historique des auditeurs restent stockés localement sur l'appareil.
- Les morceaux audio restent dans R2 ; les migrations D1 ne déplacent ni ne suppriment les fichiers.
- Le service worker ne met jamais en cache les réponses `/api/*`.

## Documents du projet

- [Activer les comptes et le Studio Artiste](docs/ACCOUNTS-ACTIVATION.md)
- [Configuration D1 et migrations](docs/D1-SETUP.md)
- [Contrat API comptes et espace artiste](docs/ACCOUNT-API-CONTRACT.md)
- [Sécurité des comptes](docs/ACCOUNT-SECURITY.md)
- [Studio Artiste et sorties](docs/ARTIST-STUDIO.md)
- [Plan de synchronisation R2 vers D1](docs/CATALOGUE-R2-D1-SYNC.md)
- [Installation PWA et mode hors ligne](docs/PWA.md)
