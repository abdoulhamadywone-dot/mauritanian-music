# Préparer la base Cloudflare D1

Cette migration prépare les tables de Mauritanian Music : artistes, albums, morceaux, playlists, favoris et abonnements aux artistes.

## État actuel

- Le catalogue public et les fichiers audio continuent d'utiliser R2.
- Cette migration n'a pas encore été appliquée.
- Aucun identifiant D1 ni binding `DB` n'est configuré dans `wrangler.jsonc`.
- Les comptes utilisateurs et l'authentification ne sont pas encore disponibles.
- Les colonnes `user_id` sont des emplacements pour une future identité authentifiée, pas une protection d'accès.

## Quand la base sera créée

1. Dans le tableau de bord Cloudflare, ouvrir **Workers & Pages → D1 SQL Database**.
2. Créer une base nommée `mauritanian-music-db`.
3. Copier son identifiant D1.
4. Ajouter un binding D1 nommé `DB` dans la configuration Worker, avec le nom de base et l'identifiant exacts.
5. Depuis un environnement de développement avec Wrangler connecté au bon compte, exécuter :

```bash
npx wrangler d1 execute mauritanian-music-db --remote --file=migrations/0001_catalogue_and_community.sql
```

6. Vérifier les tables avant d'activer des fonctionnalités qui écrivent dans D1.

## Sécurité obligatoire avant les écritures

Ne jamais accepter un `user_id` envoyé librement par le navigateur comme preuve d'identité. Il faudra d'abord mettre en place une authentification, vérifier la session côté Worker et dériver l'identité depuis cette session. Les actions de vérification d'artiste et les opérations d'administration devront être réservées à un rôle autorisé.

Ne pas supprimer ni déplacer les fichiers R2 existants pendant cette préparation. La migration D1 est une étape de fondation et ne modifie pas le catalogue actuellement en service.
