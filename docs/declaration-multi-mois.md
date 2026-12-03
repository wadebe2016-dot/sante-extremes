# Déclaration sur plusieurs mois — LOT 8

## Le défaut

Un membre ne pouvait déclarer qu'un mois à la fois. Trois mois d'arriérés réglés
par un seul transfert Mobile Money demandaient donc trois déclarations, trois
fois la même photo du reçu, et au trésorier trois validations de la même chose.
C'est la raison pour laquelle les régularisations traînaient : ni le membre ni le
trésorier n'avaient envie de recommencer.

## Le modèle : une ligne par mois, et deux colonnes pour les relier

**Chaque mois reste UNE LIGNE dans `cotisations`**, une par `date_paiement`.
C'est le choix central du lot, et il n'est pas négociable : les impayés, les
mesures du mois, la feuille de séance, l'historique annuel et les exports
comptent mois par mois. Une ligne unique de 15 000 au titre de « trois mois »
aurait fait apparaître deux mois comme toujours impayés, ou un mois comme payé
au triple.

Deux colonnes, strictement additives, disent seulement d'où vient une ligne :

| Colonne | Contenu | Sur l'existant |
|---|---|---|
| `groupe_declaration` | UUID commun aux lignes nées d'une même déclaration. Elles partagent le justificatif S3, le moyen et la date de versement. | `NULL` — les 253 cotisations de SDE001 n'ont pas été déclarées en groupe, et leur inventer un identifiant commun les afficherait comme un lot de 253 mois. |
| `type_mois` | `courant`, `arriere` ou `avance`, calculé **à la création** par rapport au mois en cours, puis figé. | `NULL` |

`type_mois` est figé et non recalculé à la lecture : un arriéré d'août reste un
arriéré l'année suivante, et recalculer l'étiquette ferait changer le classement
d'une ligne déjà tranchée.

**Les trois dates gardent leur sens**, et c'est précisément ce que le découpage
en lignes permet :

- `date_paiement` — le mois dû, **une valeur par ligne** ;
- `date_versement` — le jour de l'encaissement, **la même pour tout le groupe** :
  un seul versement a eu lieu ;
- `date_validation` — le contrôle du trésorier.

## Règles de validité

Elles vivent en un seul endroit, `src/services/declaration.js`, et sont les
mêmes pour la déclaration du membre et pour la saisie du trésorier.

| Règle | Refus |
|---|---|
| Mois autorisés : du mois d'adhésion du membre à mois courant + 12 | « septembre 2025 précède l'adhésion de ce membre (mars 2026) », « janvier 2028 est trop loin : les paiements d'avance s'arrêtent à décembre 2027 » |
| Un mois déjà payé ou déjà en attente ne se redéclare pas | « août 2026 est déjà réglé pour ce membre », « une déclaration est déjà en attente pour août 2026 » |
| 1 à 12 mois par déclaration | « une déclaration couvre 12 mois au maximum » |
| Montant strictement positif, par mois | « montant invalide pour août 2026 » |
| Aucun mois répété dans la même déclaration | « août 2026 est déclaré deux fois » |

**Chaque refus nomme le mois en cause.** Sur une sélection de six mois, un
« déclaration refusée » sec obligerait le membre à deviner lequel pose problème,
et il recommencerait à l'identique.

**Aucune contrainte de contiguïté** : un membre règle août et octobre sans
septembre s'il le veut. Le montant par défaut est sa contribution
(`members.contribution`), modifiable ligne par ligne — une régularisation
partielle est permise.

## API

### Déclarer

```
POST /api/cotisations/declarer     (public, multipart)
POST /api/cotisations              (trésorier, multipart)
```

Le champ `mois` accepte **trois formes** :

```
mois=2026-11                                            un mois (ancien format)
mois=[{"mois":"2026-11","montant":10000}, …]            plusieurs mois
mois=["2026-11","2026-12"]                              plusieurs mois, montant par défaut
```

**L'ancien format conserve ses règles à la lettre** — borne de la fenêtre de
versement comprise. La version 8 de l'application est installée sur les
téléphones des trente-neuf membres de SDE001 et doit continuer de fonctionner le
jour du déploiement, refus identiques inclus. C'est la présence d'un crochet
ouvrant qui fait basculer sur les règles du LOT 8, et rien d'autre.

Réponse en liste (201) :

```json
{
  "groupe_declaration": "c0ffee…",
  "nb_mois": 3,
  "total": 15000,
  "statut": "en_attente",
  "lignes": [ { "id": 412, "mois": "2026-08", "montant": 5000, "type_mois": "arriere" }, … ],
  "message": "3 mois déclarés pour 15 000 XAF. En attente de validation par le trésorier."
}
```

### La grille des mois

```
GET /api/cotisations/mois-declarables?member_id=…        (public)
```

Vingt-cinq mois : les douze derniers, le mois en cours, les douze suivants.
Chacun porte `statut` (`paye`, `en_attente`, `impaye`, `a_venir`),
`selectionnable`, `montant_attendu`, et `en_retard`.

**`impaye` et `en_retard` ne sont pas la même chose** : jusqu'au jour de clôture
de la fenêtre, le mois en cours est dû sans que personne soit en faute, et
l'écran affiche « à régler » plutôt que « impayé ».

Le calcul est côté serveur, et c'est volontaire : lui seul connaît le mois
d'adhésion, les mois réglés et les déclarations en attente. Une grille calculée
dans l'application ferait cocher des mois que l'envoi refuserait.

### Valider, refuser

```
PUT  /api/cotisations/:id/valider                        ligne par ligne (inchangé)
POST /api/cotisations/:id/refuser                        ligne par ligne (inchangé)
POST /api/cotisations/groupe/:groupe/valider             tout le groupe
POST /api/cotisations/groupe/:groupe/refuser             tout le groupe, motif obligatoire
```

Les règles ne bougent pas : code trésorier exigé, **un trésorier ne traite jamais
sa propre cotisation** (la vérification porte sur le membre du groupe, et un
groupe n'appartient qu'à un membre), le refus exige un motif, et seules les
lignes encore `en_attente` sont touchées — rejouer l'envoi après une coupure
réseau ne défait rien et ne compte rien deux fois (409 « aucun mois de cette
déclaration n'est en attente »).

La validation ligne par ligne reste ouverte : le trésorier peut déplier un
groupe pour valider août et refuser octobre.

### La file du trésorier

```
GET /api/cotisations/en-attente                          (trésorier)
```

Rend **deux vues des mêmes lignes** :

- `declarations` — la liste plate, ligne par ligne, inchangée. La version 8 de
  l'application ne lit que celle-là et continue de fonctionner.
- `groupes` — une entrée par déclaration : « Jean Bosco NGEND — 3 mois (août,
  septembre, octobre) — 15 000 XAF — 1 justificatif ». Une ligne sans groupe
  forme un groupe d'une ligne, de sorte que l'écran n'a qu'une forme à traiter.

## Étanchéité

Un `groupe_declaration` ne vaut que dans la base de son association. Les bases
étant séparées depuis le LOT 7, un groupe de SDE001 est invisible depuis ASS330,
à la lecture comme à la validation : la validation croisée répond 404, et la
ligne de SDE001 reste intacte. C'est éprouvé par
`tests/lot08-declaration-multi-mois.test.js`.

## Journal

Une régularisation de trois mois produit trois événements — un mois reste un
mois — mais chacun porte « déclaré avec 2 autres mois ». Sans ce repère, le
journal donnerait à lire trois versements là où il n'y en a eu qu'un.
