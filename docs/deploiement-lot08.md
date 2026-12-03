# Déploiement du LOT 8 sur l'instance

Trois commandes à exécuter sur l'instance EC2 `sde-api` (15.237.45.39,
eu-west-3), par SSH. **Je n'ai pas de clé SSH pour cette instance sur ce poste :
rien de ce qui suit n'a été joué, tout est à jouer.**

Le code est poussé sur `master`. La migration est ADDITIVE et REJOUABLE : elle
ajoute deux colonnes à `cotisations` et un paramètre par association, sans
toucher une ligne existante.

---

## Avant de commencer — sauvegarde

Trente secondes, et c'est le seul filet si quelque chose se passe mal. La
migration n'efface rien, mais une sauvegarde datée coûte moins cher qu'un doute.

```bash
sudo mkdir -p /var/backups/sde
sudo sqlite3 /var/lib/sde/sde.db ".backup '/var/backups/sde/avant-lot08-$(date +%F).db'"
sudo sh -c 'for f in /var/lib/sde/associations/*.db; do \
  sqlite3 "$f" ".backup \"/var/backups/sde/avant-lot08-$(basename $f .db)-$(date +%F).db\""; done'
ls -l /var/backups/sde/
```

**Doit s'afficher** : un fichier `avant-lot08-AAAA-MM-JJ.db` et un par
association (`avant-lot08-SDE001-…`, `avant-lot08-ASS330-…`), chacun de taille
non nulle.

---

## Les trois commandes

### 1. Récupérer le code

```bash
cd /opt/sde/app && sudo -u sde git pull origin master
```

**Doit s'afficher** : la liste des fichiers modifiés, dont
`backend/src/services/declaration.js` (nouveau), `backend/src/bd/migration.js`,
`backend/src/routes/cotisations.js`, et la ligne `Fast-forward`. Si `git pull`
annonce un conflit ou des modifications locales, **arrêtez-vous** : l'instance
porte des changements non versionnés, et il faut les regarder avant tout.

### 2. Installer les dépendances

```bash
cd /opt/sde/app/backend && sudo -u sde npm ci --omit=dev
```

**Doit s'afficher** : `added N packages … in Xs` sans aucune ligne `npm ERR!`.
Le LOT 8 n'ajoute AUCUNE dépendance — `crypto.randomUUID` vient de Node lui-même
— donc `npm ci` ne devrait rien changer. On le joue quand même : un `node_modules`
désynchronisé est la cause la plus fréquente de `Cannot find module` au
redémarrage.

### 3. Redémarrer le service

```bash
sudo systemctl restart sde-api && sleep 3 && sudo systemctl status sde-api --no-pager
```

**Doit s'afficher** : `Active: active (running)`, et dans les dernières lignes du
journal, pour CHAQUE base d'association :

```
[migration] colonne ajoutée : cotisations.groupe_declaration
[migration] colonne ajoutée : cotisations.type_mois
[migration] date d'effet des mesures posée au 2026-10-06 (base en service)
[migration] schéma appliqué sur SDE001
```

Pour SDE001, la date d'effet **doit** être `2026-10-06` et la mention **doit**
être `base en service` : c'est ce qui prouve que la décision d'assemblée est
conservée. Pour une association créée après coup et sans aucune cotisation, la
mention sera `association neuve` et la date le premier jour du mois suivant.

Au second redémarrage, les lignes `colonne ajoutée` disparaissent — la migration
est rejouable et ne refait pas ce qui est fait. C'est normal.

---

## Vérifications, dans l'ordre

```bash
# 1. L'API répond
curl -s https://sde-api.atlastech.cm/api/health
#    → {"status":"ok", …}

# 2. SDE001 est intacte : 39 membres, et ses chiffres n'ont pas bougé
curl -s -H 'X-Association: SDE001' https://sde-api.atlastech.cm/api/stats \
  | python3 -c 'import json,sys; d=json.load(sys.stdin); print(len(d["members"]), "membres")'
#    → 39 membres

# 3. La date d'effet des mesures de SDE001
sudo sqlite3 /var/lib/sde/associations/SDE001.db \
  "SELECT valeur, definit_par FROM parametres WHERE cle='date_effet_mesures'"
#    → 2026-10-06|defaut

# 4. Les deux colonnes sont là, et vides sur l'existant
sudo sqlite3 /var/lib/sde/associations/SDE001.db \
  "SELECT COUNT(*), COUNT(groupe_declaration) FROM cotisations"
#    → 253|0   (253 cotisations, aucune rattachée à un groupe : normal,
#               elles n'ont pas été déclarées en groupe)

# 5. La nouvelle route répond (member_id d'un membre existant)
curl -s -H 'X-Association: SDE001' \
  'https://sde-api.atlastech.cm/api/cotisations/mois-declarables?member_id=1' \
  | python3 -c 'import json,sys; d=json.load(sys.stdin); print(len(d["mois"]), "mois")'
#    → 25 mois
```

Si la vérification 2 ne rend pas 39, ou si le point 4 montre un `COUNT(*)`
différent de ce qu'il était avant, **revenez en arrière** :

```bash
sudo systemctl stop sde-api
sudo cp /var/backups/sde/avant-lot08-SDE001-$(date +%F).db /var/lib/sde/associations/SDE001.db
cd /opt/sde/app && sudo -u sde git checkout <commit-du-lot-7>
sudo systemctl start sde-api
```

---

## Version web

La version web est le même code Flutter. L'artefact est produit sur le poste de
développement (`flutter build web --release`), puis déposé sur l'instance :

```bash
# Sur le poste : produire et transférer
flutter build web --release
tar czf web-lot08.tgz -C build/web .
scp web-lot08.tgz ec2-user@15.237.45.39:/tmp/

# Sur l'instance : remplacer le contenu servi
sudo rm -rf /tmp/web-build && mkdir -p /tmp/web-build
tar xzf /tmp/web-lot08.tgz -C /tmp/web-build
sudo rsync -a --delete /tmp/web-build/ /var/www/sde-web/
sudo nginx -t && sudo systemctl reload nginx
curl -sI https://app.santedesextremes.com | head -3
#    → HTTP/2 200
```

`--delete` n'est pas optionnel : les fichiers de la construction précédente
doivent disparaître, sans quoi un ancien `main.dart.js` peut rester servi.
`index.html`, `flutter_service_worker.js` et `version.json` ne sont pas mis en
cache par nginx — c'est ce qui permet aux membres de voir la nouvelle version
sans vider leur navigateur.

---

## Ce que le LOT 8 ne demande PAS

- **Aucune variable d'environnement nouvelle.** `DATE_EFFET_MESURES` existe
  toujours comme surcharge d'urgence, mais elle n'est pas posée en production et
  ne doit pas l'être : la date d'effet appartient désormais aux paramètres de
  chaque association, et une variable d'environnement l'emporterait sur toutes.
- **Aucun script de migration à lancer à la main.** Tout passe par la migration
  au démarrage, contrairement au LOT 7 qui demandait
  `node scripts/migrer-vers-multi.js`.
- **Aucune dépendance npm nouvelle.**
