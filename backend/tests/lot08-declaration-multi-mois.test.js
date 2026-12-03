/**
 * Déclaration sur plusieurs mois — LOT 8.
 *
 *   npm test        (node --test "tests/**\/*.test.js")
 *
 * Ce que ces tests tiennent :
 *
 *   MODÈLE         une déclaration de trois mois écrit TROIS lignes, une par
 *                  mois dû, rattachées au même « groupe_declaration » et au
 *                  même justificatif. C'est ce qui permet aux impayés, aux
 *                  mesures et aux exports de continuer à compter mois par mois.
 *
 *   COMPATIBILITÉ  l'ancien format — un mois en chaîne de caractères — répond
 *                  exactement comme avant. La version 8 de l'application est
 *                  dans les téléphones des trente-neuf membres de SDE001 et ne
 *                  doit pas cesser de fonctionner le jour du déploiement.
 *
 *   REFUS NOMMÉS   mois déjà réglé, mois déjà en attente, mois antérieur à
 *                  l'adhésion, mois au-delà de douze mois d'avance, montant
 *                  nul : chaque refus DÉSIGNE LE MOIS EN CAUSE. Sur une
 *                  sélection de six mois, « déclaration refusée » obligerait le
 *                  membre à deviner lequel pose problème.
 *
 *   SÉPARATION     un trésorier ne valide jamais sa propre cotisation, et la
 *                  règle vaut aussi pour la validation groupée.
 *
 *   ÉTANCHÉITÉ     un groupe créé dans SDE001 est INVISIBLE depuis ASS330, à la
 *                  lecture comme à la validation.
 *
 * Deux bases d'association sont ouvertes, et le routeur reçoit celle que
 * désigne l'en-tête X-Association — comme en production, où c'est
 * src/middleware/association.js qui le fait.
 */
'use strict';

const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

const aide = require('./aide-lot07');
const {
  moisCourant,
  moisDecale,
  JOUR_ECHEANCE,
  construireSituation,
  classerMesures,
} = require('../src/services/arrieres');
const declarationService = require('../src/services/declaration');

const CHEMIN_SDE = path.join(os.tmpdir(), `sde-test-lot08-sde-${process.pid}.db`);
const CHEMIN_AUTRE = path.join(os.tmpdir(), `sde-test-lot08-ass330-${process.pid}.db`);

/** Codes de rôle posés en base, hachés comme en production. */
const CODE_TRESORIER_SDE = 'TRES01';
const CODE_TRESORIER_MEMBRE = 'TRES02'; // trésorier qui est AUSSI le déclarant
const CODE_TRESORIER_AUTRE = 'TRES03';

const AUTRE_ASSOCIATION = Object.freeze({
  id: 2,
  code: 'ASS330',
  nom: 'Association de contrôle',
  ville: 'Yaoundé',
  statut: 'active',
  fichier_db: 'associations/ASS330.db',
});

let bdSde;
let bdAutre;
let serveur;
let base;

/** Jour courant, AAAA-MM-JJ : la date de versement est obligatoire. */
function aujourdhui() {
  return new Date().toISOString().slice(0, 10);
}

/**
 * Middleware de test : la base servie dépend de l'en-tête X-Association.
 *
 * C'est le strict minimum de src/middleware/association.js, et c'est tout ce
 * dont ces tests ont besoin : prouver qu'une requête ASS330 ne voit aucune
 * ligne de SDE001 demande deux bases et un aiguillage, pas un annuaire.
 */
function aiguiller(requete, reponse, suite) {
  const code = requete.get('X-Association') || 'SDE001';
  if (code === 'SDE001') {
    requete.db = bdSde;
    requete.association = aide.ASSOCIATION;
  } else if (code === 'ASS330') {
    requete.db = bdAutre;
    requete.association = AUTRE_ASSOCIATION;
  } else {
    return reponse.status(404).json({ error: 'Association inconnue' });
  }
  return suite();
}

/** POST multipart sur /api/cotisations ou /api/cotisations/declarer. */
async function envoyer(chemin, champs, { code = null, association = 'SDE001' } = {}) {
  const corps = new FormData();
  for (const [cle, valeur] of Object.entries(champs)) {
    if (valeur === undefined || valeur === null) continue;
    corps.set(cle, typeof valeur === 'string' ? valeur : JSON.stringify(valeur));
  }

  const reponse = await fetch(`${base}${chemin}`, {
    method: 'POST',
    headers: {
      'X-Association': association,
      ...(code ? { Authorization: `Bearer ${code}` } : {}),
    },
    body: corps,
  });

  return { code: reponse.status, corps: await reponse.json() };
}

/** Appel JSON (GET, ou POST avec un corps). */
async function appeler(chemin, { methode = 'GET', code = null, association = 'SDE001', corps = null } = {}) {
  const reponse = await fetch(`${base}${chemin}`, {
    method: methode,
    headers: {
      Accept: 'application/json',
      'X-Association': association,
      ...(corps ? { 'Content-Type': 'application/json' } : {}),
      ...(code ? { Authorization: `Bearer ${code}` } : {}),
    },
    ...(corps ? { body: JSON.stringify(corps) } : {}),
  });

  const type = reponse.headers.get('content-type') || '';
  return {
    code: reponse.status,
    corps: type.includes('application/json') ? await reponse.json() : await reponse.text(),
  };
}

/** Membre de test, avec son mois d'adhésion et sa contribution. */
async function ajouterMembre(bd, id, nom, adhesion, contribution = 10000) {
  await bd.executer(
    `INSERT INTO members (id, name, date_adhesion, contribution, statut)
     VALUES (?, ?, ?, ?, 'actif')`,
    [id, nom, `${adhesion}-01`, contribution]
  );
}

test.before(async () => {
  bdSde = await aide.ouvrirBase(CHEMIN_SDE);
  bdAutre = await aide.ouvrirBase(CHEMIN_AUTRE);

  await ajouterMembre(bdSde, 1, 'Jean Bosco Ngend', moisDecale(moisCourant(), -8));
  await ajouterMembre(bdSde, 2, 'Junior Mbarga', moisDecale(moisCourant(), -8));
  await ajouterMembre(bdSde, 3, 'Nouvelle Recrue', moisDecale(moisCourant(), -1));
  // Membre sans aucun rôle : c'est sur lui que les saisies du trésorier portent,
  // puisqu'un trésorier ne peut pas traiter sa propre cotisation.
  await ajouterMembre(bdSde, 4, 'Paul Ekani', moisDecale(moisCourant(), -8));
  await ajouterMembre(bdAutre, 1, 'Membre De Controle', moisDecale(moisCourant(), -8));

  // Deux trésoriers dans SDE001 : l'un étranger aux déclarations éprouvées,
  // l'autre qui EST le membre déclarant — c'est lui qui doit se voir refuser la
  // validation de son propre versement.
  await aide.poserCode(bdSde, {
    role: 'tresorier',
    code: CODE_TRESORIER_SDE,
    membreId: 2,
    libelle: 'Junior Mbarga',
  });
  await aide.poserCode(bdSde, {
    role: 'tresorier',
    code: CODE_TRESORIER_MEMBRE,
    membreId: 1,
    libelle: 'Jean Bosco Ngend',
  });
  await aide.poserCode(bdAutre, {
    role: 'tresorier',
    code: CODE_TRESORIER_AUTRE,
    membreId: 1,
    libelle: 'Membre De Controle',
  });

  const application = express();
  application.use(express.json());
  application.use(aiguiller);
  application.use('/api/cotisations', require('../src/routes/cotisations'));
  application.use('/api/journal', require('../src/routes/journal'));

  serveur = application.listen(0);
  await once(serveur, 'listening');
  base = `http://127.0.0.1:${serveur.address().port}`;
});

test.after(async () => {
  if (serveur) {
    serveur.close();
    await once(serveur, 'close');
  }
  await aide.fermerBase(bdSde);
  await aide.fermerBase(bdAutre);
});

// ---------------------------------------------------------------------------
// Compatibilité : l'ancien format n'a pas bougé
// ---------------------------------------------------------------------------

test('déclaration d’un seul mois, ancien format : réponse inchangée', async () => {
  const mois = moisDecale(moisCourant(), -7);

  const { code, corps } = await envoyer('/api/cotisations/declarer', {
    member_id: '1',
    mois,
    montant: '10000',
    moyen: 'Espèce',
    date_versement: aujourdhui(),
  });

  assert.equal(code, 201, JSON.stringify(corps));
  // Les champs de l'ancien format, à la lettre : l'application en version 8 les
  // lit tels quels.
  assert.equal(corps.mois, mois);
  assert.equal(corps.montant, 10000);
  assert.equal(corps.statut, 'en_attente');
  assert.equal(corps.message, 'Déclaration envoyée, en attente de validation par le trésorier');
  assert.ok(Number.isInteger(corps.id));
  // Pas de groupe : une ligne isolée reste isolée.
  assert.equal(corps.groupe_declaration, undefined);

  const ligne = await bdSde.lireUne('SELECT groupe_declaration, type_mois FROM cotisations WHERE id = ?', [
    corps.id,
  ]);
  assert.equal(ligne.groupe_declaration, null);
  assert.equal(ligne.type_mois, 'arriere');

  await bdSde.executer('DELETE FROM cotisations WHERE id = ?', [corps.id]);
});

// ---------------------------------------------------------------------------
// Déclaration sur trois mois
// ---------------------------------------------------------------------------

test('déclaration de trois mois : trois lignes, un groupe, un justificatif', async () => {
  const mois = [-3, -2, -1].map((pas) => moisDecale(moisCourant(), pas));

  const { code, corps } = await envoyer('/api/cotisations/declarer', {
    member_id: '1',
    mois: mois.map((valeur) => ({ mois: valeur, montant: 5000 })),
    moyen: 'Espèce',
    date_versement: aujourdhui(),
  });

  assert.equal(code, 201, JSON.stringify(corps));
  assert.equal(corps.nb_mois, 3);
  assert.equal(corps.total, 15000);
  assert.equal(corps.statut, 'en_attente');
  assert.match(corps.message, /^3 mois déclarés pour 15 000 XAF\./);
  assert.match(corps.message, /En attente de validation par le trésorier\.$/);
  assert.ok(corps.groupe_declaration);

  // TROIS LIGNES, une par mois dû, toutes du même groupe et toutes en attente.
  const lignes = await bdSde.lireToutes(
    `SELECT strftime('%Y-%m', date_paiement) AS mois, montant, statut, groupe_declaration,
            type_mois, date_versement
       FROM cotisations WHERE groupe_declaration = ? ORDER BY date_paiement`,
    [corps.groupe_declaration]
  );

  assert.equal(lignes.length, 3);
  assert.deepEqual(lignes.map((ligne) => ligne.mois), mois);
  assert.deepEqual(lignes.map((ligne) => ligne.montant), [5000, 5000, 5000]);
  assert.deepEqual(lignes.map((ligne) => ligne.statut), ['en_attente', 'en_attente', 'en_attente']);
  // Un seul versement a eu lieu : une seule date d'entrée en caisse.
  assert.equal(new Set(lignes.map((ligne) => ligne.date_versement)).size, 1);
  // Trois mois passés : trois arriérés.
  assert.deepEqual(lignes.map((ligne) => ligne.type_mois), ['arriere', 'arriere', 'arriere']);
});

test('la file du trésorier rassemble les trois mois en une seule carte', async () => {
  const { code, corps } = await appeler('/api/cotisations/en-attente', { code: CODE_TRESORIER_SDE });

  assert.equal(code, 200, JSON.stringify(corps));
  // La liste plate reste servie telle quelle : l'application en version 8 ne
  // lit que celle-là.
  assert.equal(corps.declarations.length, 3);
  assert.equal(corps.total, 3);

  assert.equal(corps.groupes.length, 1);
  const groupe = corps.groupes[0];
  assert.equal(groupe.member_name, 'Jean Bosco Ngend');
  assert.equal(groupe.nb_mois, 3);
  assert.equal(groupe.total, 15000);
  assert.equal(groupe.validation_groupee, true);
  assert.match(groupe.mois_libelle, /^3 mois \(/);
  assert.equal(groupe.lignes.length, 3);
});

// ---------------------------------------------------------------------------
// Les cinq refus, chacun nommant son mois
// ---------------------------------------------------------------------------

test('un mois déjà en attente ne peut pas être redéclaré', async () => {
  // Les trois mois du test précédent sont encore en attente.
  const mois = moisDecale(moisCourant(), -2);

  const { code, corps } = await envoyer(
    '/api/cotisations',
    {
      member_id: '1',
      mois: [{ mois, montant: 10000 }],
      moyen: 'Espèce',
      date_versement: aujourdhui(),
    },
    { code: CODE_TRESORIER_SDE }
  );

  assert.equal(code, 400);
  assert.match(corps.error, /déjà en attente/);
  // Le mois est nommé : « une déclaration est déjà en attente pour août 2026 ».
  assert.match(corps.error, new RegExp(declarationService.libelleMois([mois])));
});

test('un mois déjà réglé ne peut pas être redéclaré', async () => {
  const mois = moisDecale(moisCourant(), -6);
  await bdSde.executer(
    `INSERT INTO cotisations (member_id, montant, moyen, date_paiement, date_versement, statut)
     VALUES (1, 10000, 'Espèce', ?, ?, 'validee')`,
    [`${mois}-05T12:00:00Z`, `${aujourdhui()}T12:00:00Z`]
  );

  const { code, corps } = await envoyer(
    '/api/cotisations',
    {
      member_id: '1',
      mois: [{ mois, montant: 10000 }],
      moyen: 'Espèce',
      date_versement: aujourdhui(),
    },
    { code: CODE_TRESORIER_SDE }
  );

  assert.equal(code, 400);
  assert.match(corps.error, /déjà réglé/);
  assert.match(corps.error, new RegExp(declarationService.libelleMois([mois])));
});

test('un mois antérieur à l’adhésion est refusé, adhésion nommée', async () => {
  // Nouvelle Recrue a adhéré le mois dernier : l'avant-dernier ne lui a jamais
  // été dû, et le lui réclamer serait le défaut que le LOT 4 avait corrigé.
  const mois = moisDecale(moisCourant(), -3);

  const { code, corps } = await envoyer(
    '/api/cotisations',
    {
      member_id: '3',
      mois: [{ mois, montant: 10000 }],
      moyen: 'Espèce',
      date_versement: aujourdhui(),
    },
    { code: CODE_TRESORIER_SDE }
  );

  assert.equal(code, 400);
  assert.match(corps.error, /précède l’adhésion/);
  assert.match(corps.error, new RegExp(declarationService.libelleMois([mois])));
});

test('un mois au-delà de douze mois d’avance est refusé', async () => {
  const mois = moisDecale(moisCourant(), 13);

  const { code, corps } = await envoyer(
    '/api/cotisations',
    {
      member_id: '1',
      mois: [{ mois, montant: 10000 }],
      moyen: 'Espèce',
      date_versement: aujourdhui(),
    },
    { code: CODE_TRESORIER_SDE }
  );

  assert.equal(code, 400);
  assert.match(corps.error, /trop loin/);
  assert.match(corps.error, new RegExp(declarationService.libelleMois([mois])));
});

test('douze mois d’avance, à la limite exacte, sont acceptés', async () => {
  const mois = moisDecale(moisCourant(), 12);

  const { code, corps } = await envoyer(
    '/api/cotisations',
    {
      member_id: '4',
      mois: [{ mois, montant: 10000 }],
      moyen: 'Espèce',
      date_versement: aujourdhui(),
    },
    { code: CODE_TRESORIER_SDE }
  );

  assert.equal(code, 201, JSON.stringify(corps));
  assert.equal(corps.lignes[0].type_mois, 'avance');

  await bdSde.executer('DELETE FROM cotisations WHERE groupe_declaration = ?', [
    corps.groupe_declaration,
  ]);
});

test('un montant nul est refusé, et rien n’est écrit', async () => {
  const avant = await compterCotisations(bdSde);
  const mois = moisDecale(moisCourant(), -4);

  const { code, corps } = await envoyer(
    '/api/cotisations',
    {
      member_id: '1',
      mois: [{ mois, montant: 0 }],
      moyen: 'Espèce',
      date_versement: aujourdhui(),
    },
    { code: CODE_TRESORIER_SDE }
  );

  assert.equal(code, 400);
  assert.match(corps.error, /Montant invalide/);
  assert.equal(await compterCotisations(bdSde), avant);
});

test('plus de douze mois dans une déclaration : refus', async () => {
  const mois = Array.from({ length: 13 }, (_, index) => ({
    mois: moisDecale(moisCourant(), -index - 1),
    montant: 10000,
  }));

  const { code, corps } = await envoyer(
    '/api/cotisations',
    { member_id: '1', mois, moyen: 'Espèce', date_versement: aujourdhui() },
    { code: CODE_TRESORIER_SDE }
  );

  assert.equal(code, 400);
  assert.match(corps.error, /12 mois au maximum/);
});

test('un mois répété dans la même déclaration : refus', async () => {
  const mois = moisDecale(moisCourant(), -4);

  const { code, corps } = await envoyer(
    '/api/cotisations',
    {
      member_id: '1',
      mois: [{ mois, montant: 10000 }, { mois, montant: 10000 }],
      moyen: 'Espèce',
      date_versement: aujourdhui(),
    },
    { code: CODE_TRESORIER_SDE }
  );

  assert.equal(code, 400);
  assert.match(corps.error, /déclaré deux fois/);
});

test('aucune contrainte de contiguïté : deux mois non consécutifs passent', async () => {
  const aout = moisDecale(moisCourant(), -5);
  const octobre = moisDecale(moisCourant(), -3);

  const { code, corps } = await envoyer(
    '/api/cotisations',
    {
      member_id: '4',
      mois: [{ mois: aout, montant: 10000 }, { mois: octobre, montant: 4000 }],
      moyen: 'Espèce',
      date_versement: aujourdhui(),
    },
    { code: CODE_TRESORIER_SDE }
  );

  assert.equal(code, 201, JSON.stringify(corps));
  assert.equal(corps.nb_mois, 2);
  // Régularisation partielle : 4 000 là où 10 000 étaient attendus.
  assert.equal(corps.total, 14000);
  assert.deepEqual(corps.lignes.map((ligne) => ligne.mois), [aout, octobre]);
});

// ---------------------------------------------------------------------------
// Validation et refus groupés
// ---------------------------------------------------------------------------

test('le trésorier lui-même membre du groupe ne peut pas le valider', async () => {
  const groupe = await bdSde.lireUne(
    `SELECT groupe_declaration FROM cotisations
      WHERE member_id = 1 AND statut = 'en_attente' AND groupe_declaration IS NOT NULL
      LIMIT 1`
  );
  assert.ok(groupe, 'un groupe en attente doit exister');

  // CODE_TRESORIER_MEMBRE appartient à Jean Bosco Ngend, qui EST le déclarant.
  const { code, corps } = await appeler(
    `/api/cotisations/groupe/${groupe.groupe_declaration}/valider`,
    { methode: 'POST', code: CODE_TRESORIER_MEMBRE }
  );

  assert.equal(code, 403);
  assert.match(corps.error, /ne peut pas traiter sa propre cotisation/);

  // Rien n'a bougé : les trois mois sont toujours en attente.
  const restantes = await bdSde.lireUne(
    `SELECT COUNT(*) AS nombre FROM cotisations
      WHERE groupe_declaration = ? AND statut = 'en_attente'`,
    [groupe.groupe_declaration]
  );
  assert.equal(Number(restantes.nombre), 3);
});

test('un autre trésorier valide les trois mois d’un coup', async () => {
  const groupe = await bdSde.lireUne(
    `SELECT groupe_declaration FROM cotisations
      WHERE member_id = 1 AND statut = 'en_attente' AND groupe_declaration IS NOT NULL
      LIMIT 1`
  );

  const { code, corps } = await appeler(
    `/api/cotisations/groupe/${groupe.groupe_declaration}/valider`,
    { methode: 'POST', code: CODE_TRESORIER_SDE }
  );

  assert.equal(code, 200, JSON.stringify(corps));
  assert.equal(corps.nb_mois, 3);
  assert.equal(corps.total, 15000);
  assert.equal(corps.statut, 'validee');
  assert.equal(corps.valide_par, 'Junior Mbarga');
  assert.match(corps.message, /^3 mois validés pour 15 000 XAF\./);

  const lignes = await bdSde.lireToutes(
    'SELECT statut, valide_par, date_validation FROM cotisations WHERE groupe_declaration = ?',
    [groupe.groupe_declaration]
  );
  assert.equal(lignes.length, 3);
  for (const ligne of lignes) {
    assert.equal(ligne.statut, 'validee');
    assert.equal(ligne.valide_par, 'Junior Mbarga');
    assert.ok(ligne.date_validation, 'la date de validation doit être posée');
  }
});

test('rejouer la validation groupée ne compte rien deux fois', async () => {
  const groupe = await bdSde.lireUne(
    `SELECT groupe_declaration FROM cotisations
      WHERE member_id = 1 AND statut = 'validee' AND groupe_declaration IS NOT NULL
      LIMIT 1`
  );

  const { code, corps } = await appeler(
    `/api/cotisations/groupe/${groupe.groupe_declaration}/valider`,
    { methode: 'POST', code: CODE_TRESORIER_SDE }
  );

  assert.equal(code, 409);
  assert.match(corps.error, /n’est en attente/);
});

test('refus groupé : motif obligatoire, puis les mois sont refusés ensemble', async () => {
  const mois = [-2, -1].map((pas) => moisDecale(moisCourant(), pas));
  const envoi = await envoyer('/api/cotisations/declarer', {
    member_id: '4',
    mois: mois.map((valeur) => ({ mois: valeur, montant: 10000 })),
    moyen: 'Espèce',
    date_versement: aujourdhui(),
  });
  assert.equal(envoi.code, 201, JSON.stringify(envoi.corps));
  const groupe = envoi.corps.groupe_declaration;

  const sansMotif = await appeler(`/api/cotisations/groupe/${groupe}/refuser`, {
    methode: 'POST',
    code: CODE_TRESORIER_SDE,
    corps: {},
  });
  assert.equal(sansMotif.code, 400);
  assert.match(sansMotif.corps.error, /motif du refus est obligatoire/);

  const refus = await appeler(`/api/cotisations/groupe/${groupe}/refuser`, {
    methode: 'POST',
    code: CODE_TRESORIER_SDE,
    corps: { motif: 'Reçu illisible' },
  });
  assert.equal(refus.code, 200, JSON.stringify(refus.corps));
  assert.equal(refus.corps.nb_mois, 2);

  const lignes = await bdSde.lireToutes(
    'SELECT statut, motif_refus FROM cotisations WHERE groupe_declaration = ?',
    [groupe]
  );
  assert.equal(lignes.length, 2);
  for (const ligne of lignes) {
    assert.equal(ligne.statut, 'refusee');
    assert.equal(ligne.motif_refus, 'Reçu illisible');
  }

  // Un mois refusé redevient déclarable : c'est tout l'intérêt du motif.
  const reprise = await envoyer(
    '/api/cotisations',
    {
      member_id: '4',
      mois: [{ mois: mois[0], montant: 10000 }],
      moyen: 'Espèce',
      date_versement: aujourdhui(),
    },
    { code: CODE_TRESORIER_SDE }
  );
  assert.equal(reprise.code, 201, JSON.stringify(reprise.corps));
});

test('un groupe inconnu répond 404, un identifiant difforme 400', async () => {
  const inconnu = await appeler('/api/cotisations/groupe/11111111-2222-3333-4444-555555555555/valider', {
    methode: 'POST',
    code: CODE_TRESORIER_SDE,
  });
  assert.equal(inconnu.code, 404);

  const difforme = await appeler('/api/cotisations/groupe/pas%20un%20groupe/valider', {
    methode: 'POST',
    code: CODE_TRESORIER_SDE,
  });
  assert.equal(difforme.code, 400);
});

// ---------------------------------------------------------------------------
// Étanchéité entre associations
// ---------------------------------------------------------------------------

test('un groupe de SDE001 est invisible depuis ASS330', async () => {
  const mois = [-3, -2].map((pas) => moisDecale(moisCourant(), pas));

  // Un groupe dans chaque association, le même jour et les mêmes mois.
  const chezSde = await envoyer(
    '/api/cotisations/declarer',
    {
      member_id: '3',
      mois: [{ mois: moisDecale(moisCourant(), -1), montant: 10000 }],
      moyen: 'Espèce',
      date_versement: aujourdhui(),
    },
    { association: 'SDE001' }
  );
  assert.equal(chezSde.code, 201, JSON.stringify(chezSde.corps));

  const chezAutre = await envoyer(
    '/api/cotisations/declarer',
    {
      member_id: '1',
      mois: mois.map((valeur) => ({ mois: valeur, montant: 10000 })),
      moyen: 'Espèce',
      date_versement: aujourdhui(),
    },
    { association: 'ASS330' }
  );
  assert.equal(chezAutre.code, 201, JSON.stringify(chezAutre.corps));

  // La file d'ASS330 ne montre que ses propres lignes.
  const fileAutre = await appeler('/api/cotisations/en-attente', {
    code: CODE_TRESORIER_AUTRE,
    association: 'ASS330',
  });
  assert.equal(fileAutre.code, 200);
  assert.equal(fileAutre.corps.groupes.length, 1);
  assert.equal(fileAutre.corps.groupes[0].member_name, 'Membre De Controle');
  assert.ok(
    fileAutre.corps.declarations.every((ligne) => ligne.member_name === 'Membre De Controle'),
    'aucune ligne de SDE001 ne doit apparaître dans la file d’ASS330'
  );

  // Et la validation croisée ne trouve rien : le groupe de SDE001 n'existe pas
  // dans la base d'ASS330.
  const croisee = await appeler(
    `/api/cotisations/groupe/${chezSde.corps.groupe_declaration}/valider`,
    { methode: 'POST', code: CODE_TRESORIER_AUTRE, association: 'ASS330' }
  );
  assert.equal(croisee.code, 404);

  // La ligne de SDE001 est intacte.
  const intacte = await bdSde.lireUne(
    "SELECT statut FROM cotisations WHERE groupe_declaration = ? LIMIT 1",
    [chezSde.corps.groupe_declaration]
  );
  assert.equal(intacte.statut, 'en_attente');
});

// ---------------------------------------------------------------------------
// Grille des mois déclarables
// ---------------------------------------------------------------------------

test('la grille couvre vingt-cinq mois et grise ce qui n’est pas déclarable', async () => {
  const { code, corps } = await appeler('/api/cotisations/mois-declarables?member_id=3');

  assert.equal(code, 200, JSON.stringify(corps));
  assert.equal(corps.mois.length, 25); // 12 passés + le mois en cours + 12 à venir
  assert.equal(corps.mois_courant, moisCourant());
  assert.equal(corps.mois[0].mois, moisDecale(moisCourant(), -12));
  assert.equal(corps.mois[24].mois, moisDecale(moisCourant(), 12));

  // Nouvelle Recrue a adhéré le mois dernier : tout ce qui précède est grisé.
  const avant = corps.mois.filter((entree) => entree.mois < corps.mois_adhesion);
  assert.ok(avant.length > 0);
  assert.ok(avant.every((entree) => entree.avant_adhesion && !entree.selectionnable));

  // Le mois dernier est en attente (déclaré au test d'étanchéité) : grisé aussi.
  const moisDernier = corps.mois.find((entree) => entree.mois === moisDecale(moisCourant(), -1));
  assert.equal(moisDernier.statut, 'en_attente');
  assert.equal(moisDernier.selectionnable, false);

  // Les mois à venir sont sélectionnables, et marqués comme tels.
  const aVenir = corps.mois.find((entree) => entree.mois === moisDecale(moisCourant(), 3));
  assert.equal(aVenir.statut, 'a_venir');
  assert.equal(aVenir.type_mois, 'avance');
  assert.equal(aVenir.selectionnable, true);
});

test('la grille d’un membre inconnu répond 404', async () => {
  const { code } = await appeler('/api/cotisations/mois-declarables?member_id=999');
  assert.equal(code, 404);
});

// ---------------------------------------------------------------------------
// Le mois en cours n'est pas un arriéré avant la fin de la fenêtre
// ---------------------------------------------------------------------------

test('le mois en cours ne compte en arriéré qu’après l’échéance', async () => {
  const bd = await aide.ouvrirBase(path.join(os.tmpdir(), `sde-test-lot08-fenetre-${process.pid}.db`));
  try {
    const mois = moisCourant();
    await ajouterMembre(bd, 1, 'Adherent Du Mois', mois);

    const echeance = String(JOUR_ECHEANCE).padStart(2, '0');
    const avant = await construireSituation(bd, mois, `${mois}-${echeance}`);
    const apres = await construireSituation(bd, mois, `${mois}-${String(JOUR_ECHEANCE + 1).padStart(2, '0')}`);

    // Le jour de l'échéance, le mois est dû mais pas en retard.
    assert.deepEqual(avant[0].mois_dus, []);
    assert.equal(avant[0].nb_mois, 0);
    assert.equal(avant[0].montant_du, 0);
    assert.equal(classerMesures(avant).a_penaliser.length, 0);

    // Le lendemain, il entre dans les arriérés.
    assert.deepEqual(apres[0].mois_dus, [mois]);
    assert.equal(apres[0].nb_mois, 1);
    assert.equal(classerMesures(apres).a_penaliser.length, 1);
  } finally {
    await aide.fermerBase(bd);
  }
});

test('le journal signale qu’un mois a été déclaré avec d’autres', async () => {
  const annee = new Date().getUTCFullYear();
  const { code, corps } = await appeler(`/api/journal?annee=${annee}`);

  assert.equal(code, 200, JSON.stringify(corps));

  // Les trois mois validés en groupe forment trois événements — un mois reste
  // un mois — mais chacun dit qu'il ne voyage pas seul.
  const groupes = corps.evenements.filter((evenement) => evenement.groupe_nb_mois === 3);
  assert.equal(groupes.length, 3);
  for (const evenement of groupes) {
    assert.equal(evenement.groupe_libelle, 'déclaré avec 2 autres mois');
    assert.ok(evenement.groupe_declaration);
  }

  // Une cotisation isolée n'en porte aucun : le repère ne s'invente pas.
  const isolees = corps.evenements.filter(
    (evenement) => evenement.type === 'cotisation_validee' && !evenement.groupe_declaration
  );
  assert.ok(isolees.every((evenement) => evenement.groupe_libelle === undefined));
});

/** Nombre de cotisations en base — un refus ne doit rien écrire. */
async function compterCotisations(bd) {
  const ligne = await bd.lireUne('SELECT COUNT(*) AS nombre FROM cotisations');
  return Number(ligne.nombre);
}
