# Tea Time · Anglais

App web (mobile d'abord) pour apprendre l'anglais du niveau A1 au B1, façon jeu.

- 3 niveaux, 34 unités, 136 leçons d'environ 5 minutes.
  - **A1 Débutant** : se présenter, nombres, famille, restaurant, heure, courses, voyage, directions, loisirs, météo.
  - **A2 Élémentaire** : pièges du niveau A1, passé, travail, « J'écris aux 3 temps » (phrases à écrire au présent simple, au présent en -ing et au passé simple, sans étiquettes), module « Verbes irréguliers » (2 unités : le passé des 24 verbes les plus courants, avec étiquettes pièges comme *goed* ou *buyed*), santé, maison, vêtements, projets, comparaisons, téléphone, invitations, émotions.
  - **B1 Intermédiaire** : expériences (present perfect), entretien d'embauche, opinions, réclamations, conseils et obligations, conditionnel, imprévus en voyage, bien-être, actualité, relations.
- La difficulté monte avec le niveau : plus de phrases à écrire soi-même, plus de dictées, plus d'étiquettes pièges.
- Test d'entrée (20 questions, 80 %) pour débloquer un niveau sans refaire le précédent.
- Exercices : nouveau mot, QCM, paires, phrase à construire, dictée, écoute, saisie, phrase à trous, prononciation (micro).
- Dans une leçon de phrases, chaque phrase n'apparaît qu'une seule fois, sous une seule forme ; la fin de leçon reprend des phrases des leçons précédentes.
- Une erreur revient en fin de séance sous une autre forme (jamais le même exercice), puis en révision à partir du lendemain.
- Correction tolérante (majuscules, ponctuation, contractions, petites fautes de frappe).
- Révision des erreurs par répétition espacée, par petite dose : 10 éléments par jour (les plus anciennes erreurs d'abord), chacun sous une forme différente de la dernière fois. Une séance bonus reste possible.
- « Mes points faibles » : les règles de grammaire et les mots les plus ratés, avec une séance dédiée.
- Journal des erreurs (les 400 dernières réponses fausses) inclus dans l'export de la progression.
- Pas de vies, pas de pub, pas de notifications.
- Série de jours (1 jour de repos par semaine), objectif quotidien, XP, rangs, statistiques.
- Fonctionne hors ligne et s'installe sur l'écran d'accueil. Progression enregistrée sur l'appareil (export/import possible).

Aucune dépendance, aucun build : `index.html`, `styles.css`, `data.js` (A1), `data-a2.js`, `data-b1.js`, `app.js`, `sw.js`.
Pour l'essayer en local : `python3 -m http.server` puis ouvrir http://localhost:8000.

## Atelier : modifier l'app depuis l'iPhone

`atelier.html` permet de modifier l'app en discutant avec Claude (Opus 5.5, effort élevé) :

1. On décrit le changement, avec une capture d'écran si besoin.
2. Claude prépare les modifications, puis on les relit (résumé et changements ligne par ligne).
3. « Publier » les enregistre sur `main` après une vérification de syntaxe. Elles sont en ligne en 1 à 2 minutes. Le menu permet d'« Annuler la dernière modification publiée ».

- Il faut une clé API Claude et un jeton GitHub *fine-grained* limité à ce dépôt (Contents : Read and write). Les deux sont chiffrés sur l'appareil avec un code de 4 à 6 chiffres.
- Le coût de chaque demande est affiché. Le plafond de dépense mensuel se règle dans la console Anthropic.
- Fichiers : `atelier.html`, `atelier.js`, `atelier.webmanifest`, `icons/atelier*`, `vendor/anthropic-sdk.mjs` (SDK officiel d'Anthropic, utilisé seulement par l'atelier et jamais mis en cache hors ligne).
