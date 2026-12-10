# Application installable et mode hors connexion

Mauritanian Music fournit un manifeste Web App et enregistre un service worker pour permettre aux navigateurs compatibles de proposer l'installation de l'application.

## Comportement

- Nom, langue française, couleurs de marque, orientation et mode d'affichage autonome sont déclarés dans `public/manifest.webmanifest`.
- Le service worker conserve une copie de secours de la page d'accueil et des ressources statiques déjà chargées.
- Lorsqu'une connexion est disponible, les documents et ressources statiques sont demandés au serveur en priorité : une nouvelle version publiée devient visible au prochain chargement ou à la prochaine navigation.
- Si le réseau est indisponible, les ressources mises en cache peuvent servir de secours.
- Les anciennes versions du cache sont supprimées lors de l'activation d'une nouvelle version du service worker.
- Les réponses `/api/*` ne sont jamais mises en cache : catalogue, téléversements, comptes futurs et fichiers audio restent hors du cache hors ligne.

## Limites actuelles

Le mode hors connexion concerne uniquement l'enveloppe de l'application et les ressources statiques déjà visitées. L'écoute, le chargement du catalogue et les opérations d'administration nécessitent une connexion. Les favoris et playlists actuels restent stockés localement dans le navigateur.

## Publication et mise à jour

- Les contrôles automatiques s'exécutent sur chaque Pull Request vers `main`.
- Une fois une modification fusionnée dans `main`, le déploiement en production dépend de l'intégration GitHub–Cloudflare configurée pour le Worker.
- Après publication, le service worker privilégie le réseau pour récupérer la dernière version et garde le cache uniquement comme secours hors connexion.
- Si le navigateur conserve encore une ancienne page ouverte, un rechargement permet de récupérer la nouvelle version.

## Vérifications avant publication

Après fusion et déploiement HTTPS :
1. Ouvrir le site dans Chrome sur Android.
2. Attendre le chargement complet, puis ouvrir le menu du navigateur.
3. Vérifier si « Installer l'application » ou « Ajouter à l'écran d'accueil » est proposé.
4. Installer et ouvrir l'application.
5. Publier une nouvelle version de test et vérifier qu'un rechargement connecté récupère les nouvelles ressources.
6. Vérifier qu'une ouverture hors connexion affiche l'enveloppe du site et que les appels API restent indisponibles sans réseau.

L'installation proposée dépend du navigateur et de ses critères d'éligibilité. Cette amélioration ne modifie pas le Worker, R2 ni les routes audio.
