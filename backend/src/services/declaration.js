/**
 * Déclaration de paiement sur plusieurs mois — LOT 8.
 *
 * Jusqu'ici un membre ne pouvait déclarer qu'un mois à la fois : trois mois
 * d'arriérés réglés d'un seul transfert Mobile Money demandaient trois
 * déclarations, trois fois la même photo du reçu, et trois validations au
 * trésorier. Une déclaration couvre désormais PLUSIEURS MOIS, passés
 * (régularisation) ou à venir (paiement d'avance), avec UN SEUL justificatif.
 *
 * LE MODÈLE NE CHANGE PAS : chaque mois reste UNE LIGNE dans « cotisations »,
 * une par date_paiement. C'est la condition pour que les écrans, les exports,
 * les impayés, la séance et les mesures continuent de compter mois par mois
 * sans rien savoir du regroupement. Deux colonnes seulement les relient :
 *
 *   groupe_declaration  UUID commun aux lignes nées d'une même déclaration.
 *                       Elles partagent le justificatif S3, le moyen et la date
 *                       de versement.
 *   type_mois           'courant', 'arriere' ou 'avance', calculé À LA CRÉATION
 *                       par rapport au mois en cours, puis figé : un arriéré
 *                       d'août reste un arriéré l'année suivante.
 *
 * LES TROIS DATES GARDENT LEUR SENS, et c'est tout l'intérêt du découpage en
 * lignes : date_paiement porte le mois dû (une valeur par ligne),
 * date_versement le jour de l'encaissement (la même pour tout le groupe),
 * date_validation le contrôle du trésorier.
 *
 * Ce module ne touche pas la base pour écrire : il LIT et il VALIDE. L'écriture
 * reste dans src/routes/cotisations.js, au plus près du dépôt S3.
 */
'use strict';

const crypto = require('node:crypto');

const {
  CONTRIBUTION_MAX,
  contributionDe,
  reglagesDe,
  moisValide,
  moisCourant,
  moisDecale,
  moisAnneeEnLettres,
  moisAdhesion,
  moisEncoreDansLesTemps,
  aujourdhui,
} = require('./arrieres');

/**
 * Nombre de mois qu'une seule déclaration peut couvrir.
 *
 * Le minimum dit l'évidence ; le maximum protège de deux choses. D'abord d'une
 * saisie aberrante — personne ne régularise treize mois d'un coup sans en
 * parler au bureau. Ensuite du trésorier : une carte de validation qui
 * annoncerait vingt mois ne se lit plus, et « Tout valider » deviendrait un
 * geste à l'aveugle.
 */
const MOIS_MIN = 1;
const MOIS_MAX = 12;

/**
 * Horizon des paiements d'avance, en mois.
 *
 * Un membre qui part en mission peut régler l'année devant lui ; au-delà, la
 * somme dort en caisse sans que personne sache à quel exercice la rattacher.
 */
const AVANCE_MAX_MOIS = 12;

/** Identifiant d'un groupe de déclaration. */
function nouveauGroupe() {
  return crypto.randomUUID();
}

/**
 * Nature d'un mois déclaré, par rapport au mois en cours.
 *
 * @param {string} mois mois déclaré, AAAA-MM
 * @param {string} [reference] mois en cours, AAAA-MM
 * @returns {'courant'|'arriere'|'avance'}
 */
function typeMois(mois, reference = moisCourant()) {
  if (mois === reference) return 'courant';
  return mois < reference ? 'arriere' : 'avance';
}

/** Date de mois dû d'une ligne : le 5 du mois, à midi en temps universel. */
function datePaiementDe(mois) {
  return `${mois}-05T12:00:00Z`;
}

/**
 * Lit le champ « mois » d'une requête, dans l'ancien comme dans le nouveau format.
 *
 * TROIS FORMES SONT ACCEPTÉES, et ce n'est pas de la complaisance : la version 8
 * de l'application est installée sur les téléphones des trente-neuf membres de
 * SDE001, et elle n'envoie qu'un mois. Elle doit continuer de fonctionner sans
 * mise à jour.
 *
 *   « 2026-11 »                                         un mois (ancien format)
 *   [{ mois: '2026-11', montant: 10000 }, …]            plusieurs mois
 *   ['2026-11', '2026-12']                              plusieurs mois, montant par défaut
 *
 * En multipart/form-data — c'est le cas d'une déclaration, qui porte une photo —
 * tout arrive en chaîne de caractères : un tableau est donc reçu sous sa forme
 * JSON et analysé ici.
 *
 * @param {*} valeur champ « mois » reçu
 * @returns {{demandes: Array<{mois: string, montant: *}>}|{erreur: string}}
 */
function lireMoisDemandes(valeur) {
  let brut = valeur;

  if (typeof brut === 'string') {
    const texte = brut.trim();
    if (texte === '') return { erreur: 'Aucun mois déclaré' };

    // Une chaîne qui commence par un crochet est un tableau JSON passé en
    // multipart ; tout le reste est un mois unique de l'ancien format.
    if (texte.startsWith('[')) {
      try {
        brut = JSON.parse(texte);
      } catch (erreur) {
        return { erreur: 'Liste de mois illisible' };
      }
    } else {
      brut = [texte];
    }
  }

  if (brut === undefined || brut === null) return { erreur: 'Aucun mois déclaré' };
  if (!Array.isArray(brut)) brut = [brut];

  if (brut.length < MOIS_MIN) return { erreur: 'Aucun mois déclaré' };
  if (brut.length > MOIS_MAX) {
    return { erreur: `Une déclaration couvre ${MOIS_MAX} mois au maximum` };
  }

  const demandes = [];
  for (const entree of brut) {
    if (entree === null || entree === undefined) return { erreur: 'Mois invalide (entrée vide)' };

    if (typeof entree === 'object') {
      demandes.push({ mois: String(entree.mois || '').trim(), montant: entree.montant });
      continue;
    }

    demandes.push({ mois: String(entree).trim(), montant: undefined });
  }

  return { demandes };
}

/**
 * Lit le montant d'une ligne de déclaration.
 *
 * Absent, c'est la contribution du membre qui s'applique : c'est le cas
 * courant, et celui qui évite de retaper quatre zéros douze fois. Présent, il
 * est retenu tel quel — une régularisation partielle est permise, le bureau
 * accepte qu'un membre rattrape août à moitié.
 *
 * @returns {{montant: number}|{erreur: string}}
 */
function lireMontantLigne(valeur, defaut, mois) {
  if (valeur === undefined || valeur === null || String(valeur).trim() === '') {
    return { montant: defaut };
  }

  const montant = Number.parseFloat(String(valeur).replace(',', '.'));
  if (!Number.isFinite(montant) || montant <= 0) {
    return { erreur: `Montant invalide pour ${moisAnneeEnLettres(mois)}` };
  }
  if (montant > CONTRIBUTION_MAX) {
    return { erreur: `Montant trop élevé pour ${moisAnneeEnLettres(mois)}` };
  }

  // Les francs CFA n'ont pas de centimes : arrondir ici évite qu'une saisie au
  // centime près fasse diverger le total affiché du total enregistré.
  return { montant: Math.round(montant) };
}

/**
 * Valide une déclaration complète et prépare les lignes à écrire.
 *
 * LES CINQ REFUS, tous nommés en français et tous désignant LE MOIS EN CAUSE —
 * un « déclaration refusée » sec sur une sélection de six mois obligerait le
 * membre à deviner lequel pose problème :
 *
 *   1. mois antérieur au mois d'adhésion : il ne devait rien à l'époque ;
 *   2. mois au-delà de l'horizon d'avance (mois courant + 12) ;
 *   3. mois répété dans la même déclaration ;
 *   4. mois déjà réglé, ou déjà en attente de validation, pour ce membre ;
 *   5. montant nul, négatif ou aberrant.
 *
 * Aucune contrainte de contiguïté : un membre règle août et octobre sans
 * septembre s'il le veut. C'est son argent et son choix.
 *
 * @param {object} bd connexion de l'association
 * @param {object} membre fiche du membre (id, contribution, date_adhesion, created_at)
 * @param {*} moisRecus champ « mois » de la requête
 * @returns {Promise<{lignes: Array<object>, total: number, groupe: string}|{erreur: string}>}
 */
async function preparerDeclaration(bd, membre, moisRecus) {
  const lecture = lireMoisDemandes(moisRecus);
  if (lecture.erreur) return { erreur: lecture.erreur };

  const reglages = reglagesDe(bd);
  const contribution = contributionDe(membre, reglages);
  const reference = moisCourant();
  const adhesion = moisAdhesion(membre);
  const horizon = moisDecale(reference, AVANCE_MAX_MOIS);

  const lignes = [];
  const vus = new Set();

  for (const demande of lecture.demandes) {
    const mois = demande.mois;

    if (!moisValide(mois)) {
      return { erreur: `Mois invalide « ${mois} » (format attendu : AAAA-MM)` };
    }

    if (vus.has(mois)) {
      return { erreur: `${moisAnneeEnLettres(mois)} est déclaré deux fois` };
    }
    vus.add(mois);

    // Comparaisons lexicographiques : le format AAAA-MM les rend chronologiques.
    if (mois < adhesion) {
      return {
        erreur:
          `${moisAnneeEnLettres(mois)} précède l’adhésion de ce membre ` +
          `(${moisAnneeEnLettres(adhesion)})`,
      };
    }

    if (mois > horizon) {
      return {
        erreur:
          `${moisAnneeEnLettres(mois)} est trop loin : les paiements d’avance ` +
          `s’arrêtent à ${moisAnneeEnLettres(horizon)}`,
      };
    }

    const montant = lireMontantLigne(demande.montant, contribution, mois);
    if (montant.erreur) return { erreur: montant.erreur };

    lignes.push({
      mois,
      montant: montant.montant,
      date_paiement: datePaiementDe(mois),
      type_mois: typeMois(mois, reference),
    });
  }

  // Un seul aller-retour vers SQLite pour tous les mois : la file de validation
  // s'ouvre sur une connexion mobile, et douze requêtes là où une suffit se
  // paient à chaque déclaration.
  const occupes = await moisDejaPris(bd, membre.id, lignes.map((ligne) => ligne.mois));
  for (const ligne of lignes) {
    const statut = occupes.get(ligne.mois);
    if (!statut) continue;
    return {
      erreur:
        statut === 'validee'
          ? `${moisAnneeEnLettres(ligne.mois)} est déjà réglé pour ce membre`
          : `Une déclaration est déjà en attente pour ${moisAnneeEnLettres(ligne.mois)}`,
    };
  }

  // Ordre chronologique : c'est celui dans lequel le trésorier lira les mois,
  // et celui des lignes écrites en base.
  lignes.sort((a, b) => (a.mois < b.mois ? -1 : a.mois > b.mois ? 1 : 0));

  return {
    lignes,
    total: lignes.reduce((somme, ligne) => somme + ligne.montant, 0),
    groupe: nouveauGroupe(),
  };
}

/**
 * Mois déjà réglés ou déjà en attente, parmi ceux demandés.
 *
 * « validee » l'emporte sur « en_attente » si les deux existent : le message le
 * plus exact est celui qui dit que le mois est réglé.
 *
 * @returns {Promise<Map<string, string>>} mois → statut
 */
async function moisDejaPris(bd, idMembre, mois) {
  if (mois.length === 0) return new Map();

  const trous = mois.map(() => '?').join(', ');
  const lignes = await bd.lireToutes(
    `SELECT strftime('%Y-%m', date_paiement) AS mois, statut
       FROM cotisations
      WHERE member_id = ?
        AND statut IN ('validee', 'en_attente')
        AND strftime('%Y-%m', date_paiement) IN (${trous})`,
    [idMembre, ...mois]
  );

  const occupes = new Map();
  for (const ligne of lignes) {
    if (ligne.statut === 'validee' || !occupes.has(ligne.mois)) {
      occupes.set(ligne.mois, ligne.statut);
    }
  }
  return occupes;
}

/**
 * Grille des mois déclarables pour un membre — ce que l'écran de déclaration affiche.
 *
 * VINGT-CINQ MOIS : les douze derniers, le mois en cours, les douze suivants.
 * Chacun porte son état, et surtout s'il est SÉLECTIONNABLE — un mois déjà réglé
 * ou déjà en attente ne peut pas être redéclaré, et un mois antérieur à
 * l'adhésion n'a jamais été dû.
 *
 * LE CALCUL VIT ICI, PAS DANS L'APPLICATION. C'est le serveur qui refusera un
 * mois hors plage ; si la grille était calculée côté téléphone, le membre
 * cocherait des mois que l'envoi rejetterait sans qu'il comprenne pourquoi. Une
 * règle, un endroit.
 *
 * Quatre états, et un drapeau :
 *   paye        une cotisation validée couvre ce mois ;
 *   en_attente  une déclaration attend le trésorier ;
 *   impaye      rien pour ce mois, et il est arrivé ;
 *   a_venir     rien pour ce mois, et il n'est pas encore là ;
 *   en_retard   faux pour le mois en cours tant que la fenêtre de versement
 *               n'est pas close. « Impayé » et « en retard » ne sont pas la
 *               même chose : jusqu'au 5, le mois est dû mais pas en retard, et
 *               l'écran doit dire « À régler » plutôt que de crier au retard.
 *
 * @param {object} bd connexion de l'association
 * @param {object} membre fiche du membre
 * @returns {Promise<object>} grille complète, prête à être servie
 */
async function grilleMois(bd, membre) {
  const reglages = reglagesDe(bd);
  const reference = moisCourant();
  const jour = aujourdhui();
  const adhesion = moisAdhesion(membre);
  const contribution = contributionDe(membre, reglages);

  const premier = moisDecale(reference, -12);
  const dernier = moisDecale(reference, AVANCE_MAX_MOIS);

  const etats = await bd.lireToutes(
    `SELECT strftime('%Y-%m', date_paiement) AS mois, statut, SUM(montant) AS montant
       FROM cotisations
      WHERE member_id = ?
        AND statut IN ('validee', 'en_attente')
        AND strftime('%Y-%m', date_paiement) BETWEEN ? AND ?
      GROUP BY mois, statut`,
    [membre.id, premier, dernier]
  );

  const connus = new Map();
  for (const ligne of etats) {
    // « validee » l'emporte : un mois réglé est réglé, même si une déclaration
    // oubliée traîne encore en attente à côté.
    const precedent = connus.get(ligne.mois);
    if (!precedent || ligne.statut === 'validee') {
      connus.set(ligne.mois, { statut: ligne.statut, montant: Number(ligne.montant) || 0 });
    }
  }

  const mois = [];
  for (let pas = -12; pas <= AVANCE_MAX_MOIS; pas += 1) {
    const cle = moisDecale(reference, pas);
    const connu = connus.get(cle);
    const avantAdhesion = cle < adhesion;

    let statut;
    if (connu) statut = connu.statut === 'validee' ? 'paye' : 'en_attente';
    else if (cle > reference) statut = 'a_venir';
    else statut = 'impaye';

    mois.push({
      mois: cle,
      libelle: moisAnneeEnLettres(cle),
      statut,
      type_mois: typeMois(cle, reference),
      // Le mois en cours n'est en retard qu'une fois la fenêtre close.
      en_retard: statut === 'impaye' && !avantAdhesion && !moisEncoreDansLesTemps(cle, jour, reglages),
      avant_adhesion: avantAdhesion,
      montant_attendu: contribution,
      montant_connu: connu ? connu.montant : 0,
      // Un mois réglé ou déjà déclaré est grisé ; un mois d'avant l'adhésion
      // aussi — il n'a jamais été dû.
      selectionnable: !connu && !avantAdhesion,
    });
  }

  return {
    member_id: membre.id,
    member_name: membre.name,
    mois_courant: reference,
    mois_adhesion: adhesion,
    horizon: dernier,
    contribution,
    mois_min: MOIS_MIN,
    mois_max: MOIS_MAX,
    mois,
  };
}

/**
 * Libellé d'un groupe de mois, pour un message ou un journal.
 *
 * « 3 mois (août, sept., oct.) » plutôt qu'une liste de dates ISO : c'est ce que
 * le trésorier lit sur sa carte de validation, et il doit pouvoir le reconnaître
 * d'un coup d'œil.
 */
function libelleMois(moisListe) {
  const noms = moisListe.map((mois) => moisAnneeEnLettres(mois).split(' ')[0]);
  const nombre = moisListe.length;
  return nombre === 1 ? moisAnneeEnLettres(moisListe[0]) : `${nombre} mois (${noms.join(', ')})`;
}

module.exports = {
  MOIS_MIN,
  MOIS_MAX,
  AVANCE_MAX_MOIS,
  nouveauGroupe,
  typeMois,
  datePaiementDe,
  lireMoisDemandes,
  lireMontantLigne,
  preparerDeclaration,
  grilleMois,
  moisDejaPris,
  libelleMois,
};
