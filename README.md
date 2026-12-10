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
- Espace Studio Artiste en aperçu en lecture seule, construit à partir du catalogue réel.
- Installation possible comme application web progressive (PWA). Le mode hors ligne conserve uniquement l'enveloppe de l'application ; l'écoute et le catalogue nécessitent une connexion.

## Architecture

- **Frontend :** JavaScript natif, Vite et CSS.
- **Application et API :** Cloudflare Worker.
- **Fichiers audio :** Cloudflare R2, bucket `mauritanian-music-audio`.
- **Données relationnelles en préparation :** Cloudflare D1, binding Worker `DB`.
- **Tests :** Node.js test runner pour les routes Worker et Python standard library pour les migrations SQLite.

Le catalogue public et la lecture audio continuent d'utiliser R2. La déclaration D1 dans la branche de développement prépare la prochaine étape ; les migrations distantes et l'import du catalogue ne sont pas encore exécutés.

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
node --test scripts/test-worker.test.mjs
python3 scripts/test-migrations.py
```

## Déploiement et configuration

La configuration Cloudflare se trouve dans `wrangler.jsonc`. Les noms de bindings existants sont :
- `ASSETS` pour les fichiers frontend.
- `MUSIC_STORE` pour le bucket audio R2.
- `DB` pour la future base D1.

Le jeton d'administration des téléversements doit rester un secret Cloudflare Worker nommé `UPLOAD_TOKEN`. Ne jamais le placer dans le code frontend, dans Git ou dans un message.

Les migrations D1 distantes disposent d'un workflow GitHub Actions manuel et protégé, documenté dans [docs/D1-SETUP.md](docs/D1-SETUP.md). Il ne doit être lancé qu'après fusion de la configuration, vérification du compte Cloudflare et ajout des secrets GitHub requis.

## Sécurité et limites actuelles

- L'API de téléversement reste protégée par le secret administrateur existant.
- Aucun compte artiste, système de connexion ou API de publication autonome n'est encore activé.
- Le Studio Artiste est une prévisualisation en lecture seule, pas un système d'authentification.
- Les favoris, playlists, suivis et l'historique sont stockés localement sur l'appareil.
- Les morceaux audio restent dans R2 ; les migrations D1 ne déplacent ni ne suppriment les fichiers.
- Le service worker ne met jamais en cache les réponses `/api/*`.

## Documents du projet

- [Configuration D1 et migrations](docs/D1-SETUP.md)
- [Contrat API comptes et espace artiste](docs/ACCOUNT-API-CONTRACT.md)
- [Sécurité des comptes](docs/ACCOUNT-SECURITY.md)
- [Studio Artiste et sorties](docs/ARTIST-STUDIO.md)
- [Plan de synchronisation R2 vers D1](docs/CATALOGUE-R2-D1-SYNC.md)
- [Installation PWA et mode hors ligne](docs/PWA.md)
