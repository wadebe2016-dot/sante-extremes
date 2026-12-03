/**
 * Une association qui vient de naître — LOT 8, section 1 bis.
 *
 *   npm test        (node --test "tests/**\/*.test.js")
 *
 * LE DÉFAUT CORRIGÉ ICI, signalé par l'architecte : une association créée le
 * jour même, avec deux membres, ouvrait sur « 2 à mettre à l'écart ». Un
 * président qui découvre le produit sur Google Play voyait donc son premier
 * écran lui proposer d'exclure ses deux seuls membres. Deux causes, toutes deux
 * héritées de Santé des extrêmes :
 *
 *   1. LA DATE D'EFFET DES MESURES était une constante du produit — le 6 octobre
 *      2026, décision d'assemblée de SDE001 — donc déjà passée pour toute
 *      association née après. Elle devient un paramètre par association, posé
 *      par défaut au premier jour du MOIS SUIVANT la création.
 *
 *   2. LE MOIS EN COURS était compté en arriéré dès le 1ᵉʳ, alors que la fenêtre
 *      de versement court jusqu'au 5. Une association créée le 2 voyait tous ses
 *      membres en retard avant d'avoir eu le droit de payer.
 *
 * Ce fichier monte l'APPLICATION COMPLÈTE — le vrai src/index.js, son annuaire
 * sur disque et ses routes publiques — et crée l'association comme le ferait un
 * président depuis son téléphone. C'est le seul moyen de prouver que le défaut
 * ne revient pas par le chemin réel.
 */
'use strict';

const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const { once } = require('node:events');

// L'annuaire et les bases vivent dans un dossier temporaire, posé AVANT tout
// require : src/bd/annuaire.js lit DATA_DIR au chargement.
const DOSSIER = path.join(os.tmpdir(), `deuxzero-test-lot08-neuve-${process.pid}`);
process.env.DATA_DIR = DOSSIER;
process.env.NODE_ENV = 'test';
process.env.SERVEUR_SANS_ECOUTE = '1';
process.env.SMS_FOURNISSEUR = 'journal';
process.env.CREATIONS_MAX = '100';
// La surcharge d'environnement l'emporterait sur le paramètre d'association :
// c'est exactement ce que ce fichier doit éprouver, donc elle ne doit pas être
// posée. Les autres fichiers de test la posent pour leurs propres besoins et
// node --test les exécute dans des processus distincts.
delete process.env.DATE_EFFET_MESURES;
delete process.env.ADMIN_PASSWORD;
delete process.env.TRESORIERS;

const test = require('node:test');
const assert = require('node:assert/strict');

const application = require('../src/index');
const annuaire = require('../src/bd/annuaire');
const locataires = require('../src/bd/locataires');
const { moisCourant, moisDecale } = require('../src/services/arrieres');

let serveur;
let base;
const neuve = { code: null, president: null };

/** Appel JSON, l'en-tête X-Association aussi explicite qu'en production. */
async function appeler(chemin, { methode = 'GET', code = null, association = null, corps = null } = {}) {
  const reponse = await fetch(`${base}${chemin}`, {
    method: methode,
    headers: {
      Accept: 'application/json',
      ...(corps ? { 'Content-Type': 'application/json' } : {}),
      ...(code ? { Authorization: `Bearer ${code}` } : {}),
      ...(association ? { 'X-Association': association } : {}),
    },
    ...(corps ? { body: JSON.stringify(corps) } : {}),
  });

  const type = reponse.headers.get('content-type') || '';
  return {
    code: reponse.status,
    corps: type.includes('application/json') ? await reponse.json() : await reponse.text(),
  };
}

test.before(async () => {
  fs.rmSync(DOSSIER, { recursive: true, force: true });
  fs.mkdirSync(DOSSIER, { recursive: true });

  serveur = application.listen(0);
  await once(serveur, 'listening');
  base = `http://127.0.0.1:${serveur.address().port}`;

  const creation = await appeler('/api/associations', {
    methode: 'POST',
    corps: {
      nom: 'Les Lions de Bonabéri',
      ville: 'Douala',
      telephone_president: '+237699111222',
      nom_president: 'Armand Essomba',
      contribution_defaut: 5000,
    },
  });
  assert.equal(creation.code, 201, JSON.stringify(creation.corps));
  neuve.code = creation.corps.code_association;
  neuve.president = creation.corps.code_president;

  // Deux membres, exactement le cas signalé par l'architecte.
  for (const nom of ['Blaise Ndongo', 'Serge Atangana']) {
    const ajout = await appeler('/api/admin/members', {
      methode: 'POST',
      code: neuve.president,
      association: neuve.code,
      corps: { name: nom },
    });
    assert.equal(ajout.code, 201, JSON.stringify(ajout.corps));
  }
});

test.after(async () => {
  if (serveur) {
    serveur.close();
    await once(serveur, 'close');
  }
  // Les connexions SQLite doivent être refermées avant d'effacer le dossier :
  // sous Windows, un fichier encore ouvert ne se supprime pas.
  await locataires.fermerToutes();
  await annuaire.fermerAnnuaire();
  fs.rmSync(DOSSIER, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Le premier écran d'une association neuve
// ---------------------------------------------------------------------------

test('la date d’effet des mesures est posée au mois suivant, pas au 6 octobre 2026', async () => {
  const { code, corps } = await appeler('/api/parametres', {
    code: neuve.president,
    association: neuve.code,
  });

  assert.equal(code, 200, JSON.stringify(corps));

  const attendue = premierJourDuMoisSuivant();
  assert.equal(corps.parametres.date_effet_mesures, attendue);
  // La date d'assemblée de SDE001 n'a rien à faire ici.
  assert.notEqual(corps.parametres.date_effet_mesures, '2026-10-06');
});

test('aucune mesure n’est proposée, et aucune ne peut être appliquée', async () => {
  const { code, corps } = await appeler('/api/mesures', { association: neuve.code });

  assert.equal(code, 200, JSON.stringify(corps));
  assert.equal(corps.applicable, false);
  assert.equal(corps.date_effet, premierJourDuMoisSuivant());
  assert.deepEqual(corps.a_penaliser, []);
  assert.deepEqual(corps.a_ecarter, []);
  assert.equal(corps.resume.a_penaliser, 0);
  assert.equal(corps.resume.a_ecarter, 0);
  // Les trois membres — le président en est un — peuvent tous jouer.
  assert.equal(corps.resume.a_jour, 3);

  // Et le serveur refuse l'application, même demandée explicitement.
  const ecarts = await appeler('/api/mesures/ecarts', {
    methode: 'POST',
    code: neuve.president,
    association: neuve.code,
    corps: { mois: moisCourant(), member_ids: [2], motif: 'Essai' },
  });
  assert.equal(ecarts.code, 409);
  assert.match(ecarts.corps.error, /Mesures applicables à partir du/);
});

test('aucun arriéré : le mois en cours n’est pas encore dû', async () => {
  const { code, corps } = await appeler('/api/arrieres', { association: neuve.code });

  assert.equal(code, 200, JSON.stringify(corps));
  assert.equal(corps.resume.total_arrieres, 0);
  assert.ok(
    corps.membres.every((membre) => membre.nb_mois === 0),
    'aucun membre ne doit devoir un mois le jour de son adhésion'
  );
});

test('les raccourcis de l’écran d’accueil n’annoncent rien à faire', async () => {
  const { code, corps } = await appeler('/api/stats', { association: neuve.code });

  assert.equal(code, 200, JSON.stringify(corps));
  const raccourcis = corps.raccourcis;
  assert.equal(raccourcis.total_arrieres, 0);
  assert.equal(raccourcis.mesures_a_penaliser, 0);
  assert.equal(raccourcis.mesures_a_ecarter, 0);
  assert.equal(raccourcis.mesures_en_attente, 0);
  assert.equal(raccourcis.mesures_applicable, false);
});

test('chaque membre créé porte une date d’adhésion, jamais le 1ᵉʳ janvier', async () => {
  const { code, corps } = await appeler('/api/admin/members', {
    code: neuve.president,
    association: neuve.code,
  });

  assert.equal(code, 200, JSON.stringify(corps));
  assert.equal(corps.members.length, 3);
  for (const membre of corps.members) {
    assert.ok(membre.date_adhesion, `${membre.name} doit avoir une date d'adhésion`);
    // Le mois d'adhésion est celui de la création, et c'est tout l'enjeu : un
    // repli sur janvier réclamerait onze mois à un membre inscrit en décembre.
    assert.equal(String(membre.date_adhesion).slice(0, 7), moisCourant());
  }
});

// ---------------------------------------------------------------------------
// Deux mois plus tard : une pénalité, pas une exclusion
// ---------------------------------------------------------------------------

test('deux mois sans paiement : la première pénalité, pas la mise à l’écart', async () => {
  // On vieillit l'association de deux mois plutôt que d'attendre : les deux
  // membres adhèrent deux mois plus tôt, et la date d'effet des mesures est
  // ramenée en arrière par le président, comme le ferait une assemblée.
  const ilYaDeuxMois = moisDecale(moisCourant(), -2);
  const moisExamine = moisDecale(moisCourant(), -1);

  for (const identifiant of [2, 3]) {
    const correction = await appeler(`/api/admin/members/${identifiant}`, {
      methode: 'PATCH',
      code: neuve.president,
      association: neuve.code,
      corps: { date_adhesion: ilYaDeuxMois },
    });
    assert.equal(correction.code, 200, JSON.stringify(correction.corps));
  }

  const reglage = await appeler('/api/parametres', {
    methode: 'PUT',
    code: neuve.president,
    association: neuve.code,
    corps: { date_effet_mesures: `${ilYaDeuxMois}-01` },
  });
  assert.equal(reglage.code, 200, JSON.stringify(reglage.corps));

  // Mois examiné : le mois DERNIER. Deux mois dus, bornes comprises — le mois en
  // cours n'entre pas en jeu, et le résultat ne dépend donc pas du jour où ce
  // test est joué.
  const { code, corps } = await appeler(`/api/mesures?mois=${moisExamine}`, {
    association: neuve.code,
  });

  assert.equal(code, 200, JSON.stringify(corps));
  assert.equal(corps.applicable, true);

  const concernes = corps.a_penaliser.filter((ligne) => [2, 3].includes(ligne.id));
  assert.equal(concernes.length, 2, 'les deux membres doivent être proposés à la pénalité');
  for (const ligne of concernes) {
    assert.equal(ligne.mois_de_retard, 2);
    // Barème : deux mois → 2 000. Le seuil d'exclusion est à trois.
    assert.equal(ligne.penalite_proposee, 2000);
  }

  // PERSONNE n'est proposé à la mise à l'écart : c'est le point du test.
  assert.deepEqual(corps.a_ecarter, []);
});

/** Premier jour du mois suivant, AAAA-MM-JJ — la date d'effet par défaut. */
function premierJourDuMoisSuivant() {
  const maintenant = new Date();
  return new Date(Date.UTC(maintenant.getUTCFullYear(), maintenant.getUTCMonth() + 1, 1))
    .toISOString()
    .slice(0, 10);
}
