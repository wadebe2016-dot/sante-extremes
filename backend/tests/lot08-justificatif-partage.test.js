/**
 * UN justificatif pour N mois — LOT 8.
 *
 *   npm test        (node --test "tests/**\/*.test.js")
 *
 * C'est la promesse du lot, celle qui fait tout son intérêt pratique : trois
 * mois d'arriérés réglés d'un seul transfert ne demandent QU'UNE photo du reçu.
 * Ce fichier le prouve là où les autres tests s'arrêtent — sur le dépôt du
 * fichier et sur ce que les trois lignes en gardent.
 *
 * Ce qu'il tient :
 *
 *   UN SEUL DÉPÔT    une déclaration de trois mois appelle le téléversement UNE
 *                    fois, pas trois. Trois appels auraient triplé la facture
 *                    S3 et, sur une connexion mobile, le temps d'attente.
 *   MÊME CLÉ         les trois lignes portent la même clé S3 et la même URL :
 *                    le trésorier voit une pièce, et une seule.
 *   PHOTO ET PDF     les deux sont acceptés. Un reçu Mobile Money arrive
 *                    souvent en PDF par courriel, et c'est le second parcours
 *                    demandé pour la recette sur téléphone.
 *   REFUS DE TYPE    un fichier qui n'est ni image ni PDF est refusé, et RIEN
 *                    n'est écrit : une déclaration à moitié créée serait pire
 *                    qu'un refus.
 *
 * LE DÉPÔT S3 EST REMPLACÉ PAR UN DOUBLE, et c'est volontaire : un test ne doit
 * ni écrire dans le compartiment de production ni exiger des identifiants AWS
 * pour tourner en intégration continue. Le double est posé AVANT le require du
 * routeur, qui capture les fonctions par déstructuration au chargement.
 */
'use strict';

const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

const aide = require('./aide-lot07');
const { moisCourant, moisDecale } = require('../src/services/arrieres');

// --- Double du dépôt S3, posé AVANT le require du routeur -------------------
const s3 = require('../src/middleware/s3upload');

/** Dépôts observés : un par appel réel au téléversement. */
const depots = [];

s3.televerserJustificatifDetaille = async (fichier, idMembre) => {
  depots.push({
    idMembre,
    taille: fichier.size,
    // Le mimetype a été CORRIGÉ par la détection par signature : c'est le type
    // réel du fichier, pas celui que le client a annoncé.
    mimetype: fichier.mimetype,
    nom: fichier.originalname,
  });
  const cle = `cotisations/membre-${idMembre}/essai-${depots.length}.bin`;
  return { cle, url: `https://exemple.test/${cle}` };
};

s3.urlPresignee = async (cle) => `https://exemple.test/${cle}?signature=essai`;

// Le routeur déstructure les fonctions ci-dessus à son chargement : il doit donc
// être requis APRÈS leur remplacement.
const routeurCotisations = require('../src/routes/cotisations');

const CHEMIN_BD = path.join(os.tmpdir(), `sde-test-lot08-piece-${process.pid}.db`);
const CODE_TRESORIER = 'TRES09';

let bd;
let serveur;
let base;

/** Jour courant, AAAA-MM-JJ. */
function aujourdhui() {
  return new Date().toISOString().slice(0, 10);
}

/** JPEG minimal, mais réellement reconnu par la détection par signature. */
function photoJpeg() {
  return Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]),
    Buffer.from('JFIF\0', 'latin1'),
    Buffer.alloc(300, 0x20),
    Buffer.from([0xff, 0xd9]),
  ]);
}

/** PDF minimal, en-tête « %PDF » comprise. */
function recuPdf() {
  return Buffer.from(
    '%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n',
    'latin1'
  );
}

/** Fichier qui n'est ni image ni PDF : le refus doit être net. */
function fichierTexte() {
  return Buffer.from('Ceci est un reçu, promis.\n', 'utf8');
}

async function declarer({ membre, mois, fichier, nom, type }) {
  const corps = new FormData();
  corps.set('member_id', String(membre));
  corps.set('mois', JSON.stringify(mois));
  corps.set('moyen', 'Mobile Money');
  corps.set('date_versement', aujourdhui());
  if (fichier) {
    corps.set('fichier', new Blob([fichier], { type }), nom);
  }

  const reponse = await fetch(`${base}/api/cotisations/declarer`, {
    method: 'POST',
    body: corps,
  });
  return { code: reponse.status, corps: await reponse.json() };
}

async function fileDeValidation() {
  const reponse = await fetch(`${base}/api/cotisations/en-attente`, {
    headers: { Authorization: `Bearer ${CODE_TRESORIER}` },
  });
  return { code: reponse.status, corps: await reponse.json() };
}

/** Nombre de cotisations en base — un refus ne doit rien écrire. */
async function compterCotisations() {
  const ligne = await bd.lireUne('SELECT COUNT(*) AS nombre FROM cotisations');
  return Number(ligne.nombre);
}

test.before(async () => {
  bd = await aide.ouvrirBase(CHEMIN_BD);

  await bd.executer(
    `INSERT INTO members (id, name, date_adhesion, contribution, statut)
     VALUES (1, 'Jean Bosco Ngend', ?, 5000, 'actif'), (2, 'Junior Mbarga', ?, 5000, 'actif')`,
    [`${moisDecale(moisCourant(), -8)}-01`, `${moisDecale(moisCourant(), -8)}-01`]
  );
  await aide.poserCode(bd, {
    role: 'tresorier',
    code: CODE_TRESORIER,
    membreId: 2,
    libelle: 'Junior Mbarga',
  });

  const application = express();
  application.use(express.json());
  application.use(aide.injecter(bd));
  application.use('/api/cotisations', routeurCotisations);

  serveur = application.listen(0);
  await once(serveur, 'listening');
  base = `http://127.0.0.1:${serveur.address().port}`;
});

test.after(async () => {
  if (serveur) {
    serveur.close();
    await once(serveur, 'close');
  }
  await aide.fermerBase(bd);
});

test('trois mois, une photo : un seul dépôt et une seule pièce', async () => {
  depots.length = 0;
  const mois = [-2, -1, 0].map((pas) => moisDecale(moisCourant(), pas));

  const envoi = await declarer({
    membre: 1,
    mois: mois.map((valeur) => ({ mois: valeur, montant: 5000 })),
    fichier: photoJpeg(),
    nom: 'recu.jpg',
    type: 'image/jpeg',
  });

  assert.equal(envoi.code, 201, JSON.stringify(envoi.corps));
  assert.equal(envoi.corps.nb_mois, 3);

  // UN SEUL dépôt pour trois mois.
  assert.equal(depots.length, 1);
  assert.equal(depots[0].idMembre, 1);
  // Le type réel a remplacé le type annoncé : c'est lui qui part en ContentType.
  assert.equal(depots[0].mimetype, 'image/jpeg');

  // Les trois lignes portent la MÊME clé et la MÊME url.
  const lignes = await bd.lireToutes(
    `SELECT cle_s3, fichier_s3_url FROM cotisations WHERE groupe_declaration = ?`,
    [envoi.corps.groupe_declaration]
  );
  assert.equal(lignes.length, 3);
  assert.equal(new Set(lignes.map((ligne) => ligne.cle_s3)).size, 1);
  assert.equal(new Set(lignes.map((ligne) => ligne.fichier_s3_url)).size, 1);
  assert.ok(lignes[0].cle_s3, 'la clé privée doit être enregistrée');
});

test('le trésorier voit une carte, trois mois et un justificatif', async () => {
  const file = await fileDeValidation();

  assert.equal(file.code, 200, JSON.stringify(file.corps));
  assert.equal(file.corps.total, 3);
  assert.equal(file.corps.groupes.length, 1);

  const groupe = file.corps.groupes[0];
  assert.equal(groupe.member_name, 'Jean Bosco Ngend');
  assert.equal(groupe.nb_mois, 3);
  assert.equal(groupe.total, 15000);
  assert.match(groupe.mois_libelle, /^3 mois \(/);
  assert.match(groupe.justificatif_url, /signature=essai/);
  assert.ok(groupe.justificatif_cotisation_id, 'la pièce doit désigner sa ligne');

  // Une seule pièce, même en regardant les trois lignes : les URL pré-signées
  // portent la même clé.
  const clesSignees = new Set(
    file.corps.declarations.map((ligne) => String(ligne.justificatif_url).split('?')[0])
  );
  assert.equal(clesSignees.size, 1);
});

test('un mois d’avance avec un PDF : accepté, et reconnu comme PDF', async () => {
  depots.length = 0;

  const envoi = await declarer({
    membre: 1,
    mois: [{ mois: moisDecale(moisCourant(), 2), montant: 5000 }],
    fichier: recuPdf(),
    nom: 'recu-momo.pdf',
    type: 'application/pdf',
  });

  assert.equal(envoi.code, 201, JSON.stringify(envoi.corps));
  assert.equal(envoi.corps.nb_mois, 1);
  assert.equal(envoi.corps.lignes[0].type_mois, 'avance');

  assert.equal(depots.length, 1);
  // Détection par signature : « %PDF » l'emporte sur ce que le client annonce.
  assert.equal(depots[0].mimetype, 'application/pdf');
});

test('un fichier qui n’est ni image ni PDF est refusé, et rien n’est écrit', async () => {
  depots.length = 0;
  const avant = await compterCotisations();

  const envoi = await declarer({
    membre: 1,
    mois: [{ mois: moisDecale(moisCourant(), 3), montant: 5000 }],
    fichier: fichierTexte(),
    nom: 'recu.txt',
    // Le client annonce une image : seul le contenu fait foi.
    type: 'image/jpeg',
    });

  assert.equal(envoi.code, 400, JSON.stringify(envoi.corps));
  assert.match(envoi.corps.error, /Fichier non image ou PDF/);
  assert.equal(depots.length, 0, 'aucun dépôt ne doit avoir lieu');
  assert.equal(await compterCotisations(), avant);
});

test('le reçu reste obligatoire en Mobile Money, même sur plusieurs mois', async () => {
  const avant = await compterCotisations();

  const corps = new FormData();
  corps.set('member_id', '1');
  corps.set('mois', JSON.stringify([{ mois: moisDecale(moisCourant(), 4), montant: 5000 }]));
  corps.set('moyen', 'Mobile Money');
  corps.set('date_versement', aujourdhui());

  const reponse = await fetch(`${base}/api/cotisations/declarer`, { method: 'POST', body: corps });
  const charge = await reponse.json();

  assert.equal(reponse.status, 400);
  assert.match(charge.error, /reçu est obligatoire/);
  assert.equal(await compterCotisations(), avant);
});

test('en espèces, la déclaration part sans reçu', async () => {
  const corps = new FormData();
  corps.set('member_id', '1');
  corps.set(
    'mois',
    JSON.stringify([
      { mois: moisDecale(moisCourant(), 5), montant: 5000 },
      { mois: moisDecale(moisCourant(), 6), montant: 5000 },
    ])
  );
  corps.set('moyen', 'Espèce');
  corps.set('date_versement', aujourdhui());

  const reponse = await fetch(`${base}/api/cotisations/declarer`, { method: 'POST', body: corps });
  const charge = await reponse.json();

  assert.equal(reponse.status, 201, JSON.stringify(charge));
  assert.equal(charge.nb_mois, 2);

  // Aucune pièce : la carte du trésorier le dira, et il tranchera sur sa seule
  // connaissance de la remise.
  const lignes = await bd.lireToutes(
    'SELECT cle_s3 FROM cotisations WHERE groupe_declaration = ?',
    [charge.groupe_declaration]
  );
  assert.equal(lignes.length, 2);
  assert.ok(lignes.every((ligne) => ligne.cle_s3 === null));
});
