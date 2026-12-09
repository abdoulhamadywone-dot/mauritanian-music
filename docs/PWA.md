# Application installable et mode hors connexion

Mauritanian Music fournit un manifeste Web App et enregistre un service worker pour permettre aux navigateurs compatibles de proposer l'installation de l'application.

## Comportement

- Nom, langue française, couleurs de marque, orientation et mode d'affichage autonome sont déclarés dans `public/manifest.webmanifest`.
- Le service worker met en cache la page d'accueil et les ressources statiques chargées par l'application.
- Lorsqu'une connexion est indisponible, la page d'accueil mise en cache peut être affichée.
- Les réponses `/api/*` ne sont jamais mises en cache : le catalogue, les téléversements, les comptes futurs et les fichiers audio ne sont pas copiés dans le cache hors ligne.
- Le navigateur télécharge les nouvelles ressources statiques lorsqu'il est connecté et conserve une copie pour les ouvertures suivantes.

## Limites actuelles

Le mode hors connexion concerne uniquement l'enveloppe de l'application et les ressources statiques déjà visitées. L'écoute, le chargement du catalogue et les opérations d'administration nécessitent une connexion. Les favoris et playlists actuels restent stockés localement dans le navigateur.

## Vérifications avant publication

Après fusion et déploiement HTTPS :
1. Ouvrir le site dans Chrome sur Android.
2. Attendre le chargement complet, puis ouvrir le menu du navigateur.
3. Vérifier si « Installer l'application » ou « Ajouter à l'écran d'accueil » est proposé.
4. Installer et ouvrir l'application.
5. Vérifier qu'une ouverture hors connexion affiche l'enveloppe du site et que les appels API restent indisponibles sans réseau.

L'installation proposée dépend du navigateur et de ses critères d'éligibilité. Cette amélioration ne modifie pas le Worker, R2 ni les routes audio.
