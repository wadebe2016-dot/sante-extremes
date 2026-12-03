/**
 * Route d'enregistrement des paiements de cotisation.
 *   POST /api/cotisations  (trésorier — multipart/form-data)
 *   champs : member_id, montant, moyen, date_versement, mois (facultatif),
 *            fichier (facultatif)
 *
 * Le justificatif est déposé sur S3, puis la cotisation est écrite en base.
 *
 * LOT 3 : la route passe sous le code trésorier, et accepte un mois de
 * rattrapage (saisie d'un paiement reçu au titre d'un mois antérieur).
 *
 * LOT 8 : le champ « mois » accepte aussi une LISTE — « [{"mois":"2026-08",
 * "montant":10000}, …] » — et écrit alors une ligne par mois, toutes rattachées
 * au même « groupe_declaration ». L'ancien format, un mois en chaîne de
 * caractères, reste accepté TEL QUEL et conserve exactement ses règles : la
 * version 8 de l'application est installée sur les téléphones des trente-neuf
 * membres de SDE001, et elle ne doit pas cesser de fonctionner le jour du
 * déploiement. Les deux formats sont décrits dans src/services/declaration.js.
 *
 * TROIS DATES, TROIS USAGES — la confusion entre les deux premières faisait
 * disparaître de l'argent du solde de caisse :
 *
 *   date_paiement    MOIS DÛ. Le 5 du mois concerné, par convention du champ
 *                    « mois ». Sert à la répartition mensuelle : statut
 *                    payé/impayé, historique annuel, exports. UNE VALEUR PAR
 *                    LIGNE — c'est ce qui permet à une déclaration de trois
 *                    mois de rester trois lignes.
 *   date_versement   ENTRÉE EN CAISSE. Le jour où l'argent a été remis, saisi
 *                    par le membre ou le trésorier. OBLIGATOIRE. Sert à la
 *                    trésorerie, et à elle seule. La MÊME pour tout un groupe :
 *                    un seul versement a eu lieu.
 *   date_validation  CONTRÔLE DU TRÉSORIER. Posée à la validation. Sert à la
 *                    traçabilité et au journal.
 *
 * Une cotisation dont le mois dû précède le mois du versement est une
 * « régularisation » : le drapeau est calculé, jamais stocké.
 */
'use strict';

const express = require('express');
const { exigerRole, memeMembre } = require('../middleware/auth');
const { fenetreVersement, reglagesDe } = require('../services/arrieres');
const declaration = require('../services/declaration');
const {
  recevoirJustificatif,
  recevoirRecu,
  televerserJustificatif,
  televerserJustificatifDetaille,
  urlPresignee,
  gererErreursUpload,
} = require('../middleware/s3upload');

const routeur = express.Router();
const MOYENS_AUTORISES = ['Mobile Money', 'Espèce'];

/**
 * Ramène le moyen de paiement reçu à sa valeur canonique, en tolérant la casse
 * et l'absence d'accent (certains clients envoient « Espece »).
 * @returns {string|null} valeur canonique ou null si le moyen est inconnu
 */
function normaliserMoyen(valeur) {
  const brut = String(valeur || '')
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '') // retire les accents
    .trim()
    .toLowerCase();

  if (brut === 'mobile money') return 'Mobile Money';
  if (brut === 'espece' || brut === 'especes') return 'Espèce';
  return null;
}

/**
 * Le champ « mois » reçu est-il une LISTE de mois (format du LOT 8) ?
 *
 * C'est ce test, et lui seul, qui décide des règles appliquées :
 *
 *   · liste  → règles du LOT 8 : du mois d'adhésion à mois courant + 12, un
 *              mois ne peut être redéclaré, un montant par mois ;
 *   · chaîne → règles d'avant, mot pour mot. Un client de la version 8 doit
 *              obtenir la même réponse qu'hier, y compris ses refus.
 *
 * En multipart/form-data tout arrive en texte : une liste s'y reconnaît à son
 * crochet ouvrant. En JSON, c'est un vrai tableau.
 */
function estListeDeMois(valeur) {
  if (Array.isArray(valeur)) return true;
  return typeof valeur === 'string' && valeur.trim().startsWith('[');
}

/**
 * Convertit un mois de cotisation « AAAA-MM » en date de paiement.
 *
 * On retient le 5 du mois à 12:00Z : une date en milieu de journée et de
 * première semaine reste dans le bon mois quel que soit le fuseau de lecture,
 * là où le 1ᵉʳ à minuit basculerait sur le mois précédent à l'ouest de Greenwich.
 *
 * LOT 4 — LE MOIS SUIVANT EST ACCEPTÉ PENDANT LA FENÊTRE DE VERSEMENT.
 *
 * La cotisation du mois M se verse entre le 25 de M-1 et le 5 de M : à partir du
 * 25 septembre, ce qu'on règle est la cotisation d'OCTOBRE. Le refus sec de tout
 * mois à venir rendait donc impossible le versement le plus vertueux qui soit —
 * celui fait dans les délais. Hors de cette fenêtre, le refus tient : on
 * n'enregistre pas en mars un paiement pour décembre.
 *
 * LOT 8 — cette borne ne vaut QUE pour l'ancien format, un mois à la fois. Une
 * déclaration en liste peut porter jusqu'à douze mois d'avance : c'est l'objet
 * même du lot, et la validation en vit dans src/services/declaration.js.
 *
 * @param {object} bd connexion de l'association (fenêtre de versement réglée)
 * @param {string} valeur mois demandé, au format AAAA-MM
 * @returns {{date: string}|{erreur: string}} date ISO à enregistrer, ou motif de refus
 */
function convertirMoisEnDate(bd, valeur) {
  const mois = String(valeur || '').trim();

  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(mois)) {
    return { erreur: 'Mois invalide (format attendu : AAAA-MM)' };
  }

  // Comparaison lexicographique : le format AAAA-MM la rend équivalente à une
  // comparaison chronologique.
  const moisMaximal = fenetreVersement(undefined, reglagesDe(bd)).mois_concerne;
  if (mois > moisMaximal) {
    return { erreur: 'Impossible d’enregistrer un paiement pour un mois à venir' };
  }

  return { date: `${mois}-05T12:00:00Z` };
}

/** Ancienneté maximale acceptée pour une date de versement, en mois. */
const VERSEMENT_ANTERIORITE_MOIS = 12;

/** Jour courant au format AAAA-MM-JJ, en temps universel. */
function aujourdhui() {
  return new Date().toISOString().slice(0, 10);
}

/**
 * Valide la date de versement — le jour où l'argent a été remis.
 *
 * C'est la date qui fait entrer la somme en caisse, donc la seule que le
 * trésorier ne peut pas laisser deviner : elle est OBLIGATOIRE. Le serveur ne
 * lui substitue aucune valeur par défaut, faute de quoi une saisie de rattrapage
 * faite un mois plus tard serait comptée au mauvais moment sans que personne
 * ne s'en aperçoive.
 *
 * Deux bornes, pour les mêmes raisons :
 *   - pas de date à venir : on ne constate pas un versement qui n'a pas eu lieu ;
 *   - pas plus de douze mois en arrière : au-delà, c'est une erreur de frappe
 *     bien plus souvent qu'un versement oublié, et la somme retomberait avant
 *     tout solde d'ouverture raisonnable.
 *
 * @param {*} valeur date reçue, au format AAAA-MM-JJ
 * @returns {{date: string}|{erreur: string}} date ISO à enregistrer, ou motif de refus
 */
function lireDateVersement(valeur) {
  const brut = String(valeur === undefined || valeur === null ? '' : valeur).trim();

  if (brut === '') {
    return { erreur: 'La date du versement est obligatoire' };
  }

  if (!/^\d{4}-\d{2}-\d{2}$/.test(brut)) {
    return { erreur: 'Date de versement invalide (format attendu : AAAA-MM-JJ)' };
  }

  // La forme ne suffit pas : « 2026-02-31 » passe l'expression régulière. Un
  // aller-retour par Date le démasque, le 31 février devenant le 3 mars.
  const horodatage = Date.parse(`${brut}T12:00:00Z`);
  if (Number.isNaN(horodatage) || new Date(horodatage).toISOString().slice(0, 10) !== brut) {
    return { erreur: 'Date de versement invalide (jour inexistant)' };
  }

  const jour = aujourdhui();
  if (brut > jour) {
    return { erreur: 'La date du versement ne peut pas être dans le futur' };
  }

  // Comparaison lexicographique : le format AAAA-MM-JJ la rend chronologique.
  const maintenant = new Date();
  const borne = new Date(
    Date.UTC(
      maintenant.getUTCFullYear(),
      maintenant.getUTCMonth() - VERSEMENT_ANTERIORITE_MOIS,
      maintenant.getUTCDate()
    )
  )
    .toISOString()
    .slice(0, 10);

  if (brut < borne) {
    return {
      erreur: `La date du versement ne peut pas être antérieure de plus de ${VERSEMENT_ANTERIORITE_MOIS} mois`,
    };
  }

  // Midi en temps universel, comme la date de mois dû : la journée reste la même
  // quel que soit le fuseau de lecture.
  return { date: `${brut}T12:00:00Z` };
}

/**
 * Une cotisation est-elle une régularisation ?
 *
 * Vrai lorsque le mois dû précède le mois du versement : l'argent a été remis
 * après le mois qu'il couvre. C'est ce qui distingue « Cotisation de septembre »
 * de « Cotisation de mai versée le 18 sept ».
 *
 * @param {string} moisDu date de mois dû (date_paiement)
 * @param {string} versement date de versement
 * @returns {boolean}
 */
function estRegularisation(moisDu, versement) {
  const du = String(moisDu || '').slice(0, 7);
  const remis = String(versement || '').slice(0, 7);
  if (du.length !== 7 || remis.length !== 7) return false;
  return du < remis;
}

/** Fiche minimale d'un membre, telle que la validation d'une déclaration l'exige. */
const CHAMPS_MEMBRE =
  'id, name, contribution, date_adhesion, created_at';

/**
 * Montant formaté pour un message rendu au membre : « 15 000 XAF ».
 *
 * Séparateur de milliers posé à la main, avec une espace ordinaire :
 * « toLocaleString » produit selon les plates-formes une espace fine insécable
 * que certains claviers de téléphone affichent en carré vide.
 */
function montantLisible(montant) {
  const entier = String(Math.round(Math.abs(montant)));
  const groupes = entier.replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  return `${montant < 0 ? '-' : ''}${groupes} XAF`;
}

routeur.post(
  '/',
  // 1. Contrôle du code trésorier AVANT de lire le fichier : inutile de
  //    téléverser quoi que ce soit si l'appelant n'est pas autorisé.
  exigerRole('tresorier'),
  // 2. Réception du fichier en mémoire (images, 5 Mo max)
  (requete, reponse, suite) => recevoirJustificatif(requete, reponse, (erreur) =>
    gererErreursUpload(erreur, requete, reponse, suite)
  ),
  // 3. Validation, dépôt S3 puis écriture en base
  async (requete, reponse) => {
    const idMembre = Number.parseInt(requete.body?.member_id, 10);
    const montant = Number.parseFloat(requete.body?.montant);
    const moyen = normaliserMoyen(requete.body?.moyen);
    const moisDemande = requete.body?.mois;
    const plusieursMois = estListeDeMois(moisDemande);

    if (!Number.isInteger(idMembre) || idMembre <= 0) {
      console.warn(`[cotisations] refus : member_id invalide « ${requete.body?.member_id} »`);
      return reponse.status(400).json({ error: 'Identifiant de membre invalide' });
    }

    // En déclaration multi-mois, le montant est porté PAR LIGNE : le champ
    // global n'a plus de sens, chaque mois pouvant être réglé partiellement.
    if (!plusieursMois && (!Number.isFinite(montant) || montant <= 0)) {
      console.warn(`[cotisations] refus : montant invalide « ${requete.body?.montant} »`);
      return reponse.status(400).json({ error: 'Le montant doit être un nombre strictement positif' });
    }

    if (!moyen) {
      console.warn(`[cotisations] refus : moyen de paiement inconnu « ${requete.body?.moyen} »`);
      return reponse
        .status(400)
        .json({ error: `Moyen de paiement invalide (attendu : ${MOYENS_AUTORISES.join(' ou ')})` });
    }

    // Mois facultatif : absent, la cotisation est datée de maintenant (défaut SQL).
    let datePaiement = null;
    if (
      !plusieursMois &&
      moisDemande !== undefined &&
      moisDemande !== null &&
      String(moisDemande).trim() !== ''
    ) {
      const conversion = convertirMoisEnDate(requete.db, moisDemande);
      if (conversion.erreur) {
        console.warn(`[cotisations] refus : mois « ${moisDemande} » — ${conversion.erreur}`);
        return reponse.status(400).json({ error: conversion.erreur });
      }
      datePaiement = conversion.date;
    }

    // Date de remise de l'argent : obligatoire, c'est elle qui fait la caisse.
    const versement = lireDateVersement(requete.body?.date_versement);
    if (versement.erreur) {
      console.warn(`[cotisations] refus : date de versement — ${versement.erreur}`);
      return reponse.status(400).json({ error: versement.erreur });
    }

    try {
      const membre = await requete.db.lireUne(
        `SELECT ${CHAMPS_MEMBRE} FROM members WHERE id = ?`,
        [idMembre]
      );
      if (!membre) {
        console.warn(`[cotisations] refus : membre #${idMembre} introuvable`);
        return reponse.status(404).json({ error: 'Membre introuvable' });
      }

      // Séparation des pouvoirs (LOT 3 ter) : un trésorier ne constate pas son
      // propre versement. L'autre trésorier, ou l'admin, le fait.
      if (requete.tresorier && memeMembre(membre.name, requete.tresorier)) {
        console.warn(`[cotisations] refus : ${requete.tresorier} saisit sa propre cotisation`);
        return reponse.status(403).json({
          error: 'Un trésorier ne peut pas traiter sa propre cotisation',
        });
      }

      // --- LOT 8 : saisie couvrant plusieurs mois -------------------------
      if (plusieursMois) {
        const preparation = await declaration.preparerDeclaration(requete.db, membre, moisDemande);
        if (preparation.erreur) {
          console.warn(`[cotisations] refus (multi-mois) : ${preparation.erreur}`);
          return reponse.status(400).json({ error: preparation.erreur });
        }

        // Un seul justificatif pour tout le groupe : un seul versement a eu lieu.
        let depot = { url: null, cle: null };
        if (requete.file) {
          depot = await televerserJustificatifDetaille(requete.file, idMembre);
        }

        const lignes = [];
        for (const ligne of preparation.lignes) {
          const resultat = await requete.db.executer(
            `INSERT INTO cotisations
               (member_id, montant, moyen, fichier_s3_url, cle_s3, date_paiement, date_versement,
                statut, date_validation, valide_par, groupe_declaration, type_mois)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'validee', strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), ?, ?, ?)`,
            [
              idMembre,
              ligne.montant,
              moyen,
              depot.url,
              depot.cle,
              ligne.date_paiement,
              versement.date,
              requete.agent,
              preparation.groupe,
              ligne.type_mois,
            ]
          );

          lignes.push({
            id: resultat.id,
            member_id: idMembre,
            mois: ligne.mois,
            montant: ligne.montant,
            moyen,
            date_paiement: ligne.date_paiement,
            date_versement: versement.date,
            type_mois: ligne.type_mois,
            groupe_declaration: preparation.groupe,
            regularisation: estRegularisation(ligne.date_paiement, versement.date),
            statut: 'validee',
          });
        }

        const libelle = declaration.libelleMois(preparation.lignes.map((ligne) => ligne.mois));
        console.log(
          `[cotisations] saisie groupée : ${membre.name} — ${libelle} — ` +
            `${preparation.total} (${moyen}) — versé le ${versement.date.slice(0, 10)} ` +
            `— groupe ${preparation.groupe}`
        );

        return reponse.status(201).json({
          groupe_declaration: preparation.groupe,
          nb_mois: lignes.length,
          total: preparation.total,
          moyen,
          date_versement: versement.date,
          statut: 'validee',
          lignes,
          message: `${lignes.length} mois enregistré${lignes.length > 1 ? 's' : ''} pour ${montantLisible(preparation.total)}.`,
        });
      }

      // --- Ancien format : un mois, ou aucun ------------------------------
      // Le justificatif est facultatif : un paiement en espèce peut être saisi sans photo
      let urlJustificatif = null;
      if (requete.file) {
        urlJustificatif = await televerserJustificatif(requete.file, idMembre);
      } else {
        console.log(`[cotisations] paiement sans justificatif pour le membre #${idMembre}`);
      }

      // Saisie par le trésorier : la cotisation est validée d'emblée.
      const resultat = datePaiement
        ? await requete.db.executer(
            `INSERT INTO cotisations (member_id, montant, moyen, fichier_s3_url, date_paiement, date_versement, statut, date_validation, valide_par, type_mois)
             VALUES (?, ?, ?, ?, ?, ?, 'validee', strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), ?, ?)`,
            [
              idMembre,
              montant,
              moyen,
              urlJustificatif,
              datePaiement,
              versement.date,
              requete.agent,
              declaration.typeMois(String(datePaiement).slice(0, 7)),
            ]
          )
        : await requete.db.executer(
            `INSERT INTO cotisations (member_id, montant, moyen, fichier_s3_url, date_versement, statut, date_validation, valide_par, type_mois)
             VALUES (?, ?, ?, ?, ?, 'validee', strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), ?, 'courant')`,
            [idMembre, montant, moyen, urlJustificatif, versement.date, requete.agent]
          );

      const cotisation = await requete.db.lireUne(
        `SELECT id, member_id, montant, moyen, fichier_s3_url, date_paiement, date_versement,
                valide_par, groupe_declaration, type_mois
           FROM cotisations WHERE id = ?`,
        [resultat.id]
      );
      cotisation.regularisation = estRegularisation(
        cotisation.date_paiement,
        cotisation.date_versement
      );

      const mention = datePaiement ? ` — rattrapage ${String(moisDemande).trim()}` : '';
      console.log(
        `[cotisations] paiement enregistré : #${cotisation.id} — ${membre.name} — ${montant} (${moyen})` +
          `${mention} — versé le ${versement.date.slice(0, 10)}`
      );
      return reponse.status(201).json(cotisation);
    } catch (erreur) {
      console.error(`[cotisations] échec de l'enregistrement : ${erreur.message}`);
      return reponse.status(500).json({ error: erreur.message || "Impossible d'enregistrer le paiement" });
    }
  }
);

// ---------------------------------------------------------------------------
// Déclaration de paiement par le membre
//
// Le membre déclare lui-même son versement, reçu à l'appui ; la cotisation naît
// « en_attente » et ne compte nulle part tant que le trésorier ne l'a pas
// validée. Aucun code n'est requis : c'est le service ouvert à tous les membres.
// ---------------------------------------------------------------------------

// Garde-fou : la route est publique et écrit en base. Sans plafond, un robot
// remplirait la file d'attente du trésorier. Compteur en mémoire, remis à zéro
// au redémarrage — suffisant pour une instance unique.
//
// LOT 8 — le quota compte les DÉCLARATIONS, pas les mois. Une régularisation de
// douze mois est un seul geste et doit en coûter un seul : compter les lignes
// aurait épuisé le quota d'un membre consciencieux dès sa première saisie.
const FENETRE_DECLARATIONS_MS = 60 * 60 * 1000;
const DECLARATIONS_MAX = 10;
const declarationsParSource = new Map();

/** @returns {boolean} true si la source a dépassé son quota horaire */
function quotaDeclarationsDepasse(source) {
  const maintenant = Date.now();

  for (const [cle, suivi] of declarationsParSource) {
    if (maintenant - suivi.debut > FENETRE_DECLARATIONS_MS) declarationsParSource.delete(cle);
  }

  const suivi = declarationsParSource.get(source);
  if (!suivi || maintenant - suivi.debut > FENETRE_DECLARATIONS_MS) {
    declarationsParSource.set(source, { debut: maintenant, nombre: 1 });
    return false;
  }

  suivi.nombre += 1;
  return suivi.nombre > DECLARATIONS_MAX;
}

/**
 * POST /api/cotisations/declarer — déclaration par le membre (PUBLIQUE).
 * multipart : member_id, mois, date_versement (AAAA-MM-JJ), montant, moyen,
 * fichier (obligatoire en Mobile Money).
 *
 * Le membre déclare deux choses distinctes : le ou les mois qu'il règle, et le
 * jour où il a remis l'argent. La seconde est celle qui comptera en caisse.
 *
 * LOT 8 — « mois » accepte une liste : « [{"mois":"2026-08","montant":10000},
 * …] ». Une ligne est écrite par mois, toutes rattachées au même groupe et au
 * même justificatif. Un mois seul en chaîne de caractères garde ses règles
 * d'avant, à la virgule près.
 */
routeur.post(
  '/declarer',
  (requete, reponse, suite) => recevoirRecu(requete, reponse, (erreur) =>
    gererErreursUpload(erreur, requete, reponse, suite)
  ),
  async (requete, reponse) => {
    const source = requete.ip || 'inconnue';
    const idMembre = Number.parseInt(requete.body?.member_id, 10);
    const montant = Number.parseFloat(requete.body?.montant);
    const moyen = normaliserMoyen(requete.body?.moyen);
    const moisRecu = requete.body?.mois;
    const plusieursMois = estListeDeMois(moisRecu);
    const moisDemande = plusieursMois ? null : String(moisRecu || '').trim();

    if (!Number.isInteger(idMembre) || idMembre <= 0) {
      return reponse.status(400).json({ error: 'Identifiant de membre invalide' });
    }

    if (!plusieursMois && (!Number.isFinite(montant) || montant <= 0)) {
      return reponse.status(400).json({ error: 'Le montant doit être un nombre strictement positif' });
    }

    if (!moyen) {
      return reponse
        .status(400)
        .json({ error: `Moyen de paiement invalide (attendu : ${MOYENS_AUTORISES.join(' ou ')})` });
    }

    let conversion = null;
    if (!plusieursMois) {
      conversion = convertirMoisEnDate(requete.db, moisDemande);
      if (conversion.erreur) {
        return reponse.status(400).json({ error: conversion.erreur });
      }
    }

    const versement = lireDateVersement(requete.body?.date_versement);
    if (versement.erreur) {
      console.warn(`[declaration] refus : date de versement — ${versement.erreur}`);
      return reponse.status(400).json({ error: versement.erreur });
    }

    // Reçu obligatoire en Mobile Money, facultatif en espèces (LOT 3 bis) :
    // un transfert laisse toujours une trace consultable, une remise de billets
    // de la main à la main n'en laisse aucune. Exiger une pièce impossible à
    // fournir reviendrait à fermer la déclaration aux paiements en espèces.
    if (!requete.file && moyen === 'Mobile Money') {
      console.warn(`[declaration] refus : aucun reçu joint en Mobile Money (membre #${idMembre})`);
      return reponse
        .status(400)
        .json({ error: 'Le reçu est obligatoire pour un paiement Mobile Money' });
    }

    if (quotaDeclarationsDepasse(source)) {
      console.warn(`[declaration] quota horaire dépassé depuis ${source}`);
      return reponse
        .status(429)
        .json({ error: 'Trop de déclarations envoyées, réessayez dans une heure' });
    }

    try {
      const membre = await requete.db.lireUne(
        `SELECT ${CHAMPS_MEMBRE} FROM members WHERE id = ?`,
        [idMembre]
      );
      if (!membre) {
        return reponse.status(404).json({ error: 'Membre introuvable' });
      }

      // --- LOT 8 : déclaration couvrant plusieurs mois --------------------
      if (plusieursMois) {
        const preparation = await declaration.preparerDeclaration(requete.db, membre, moisRecu);
        if (preparation.erreur) {
          console.warn(`[declaration] refus (multi-mois) : ${preparation.erreur}`);
          // 409 quand le refus porte sur un mois déjà pris — c'est un conflit
          // d'état, pas une saisie malformée, et l'application le distingue.
          const conflit = /déjà/.test(preparation.erreur);
          return reponse.status(conflit ? 409 : 400).json({ error: preparation.erreur });
        }

        const depot = requete.file
          ? await televerserJustificatifDetaille(requete.file, idMembre)
          : { url: null, cle: null };

        const lignes = [];
        for (const ligne of preparation.lignes) {
          const resultat = await requete.db.executer(
            `INSERT INTO cotisations
               (member_id, montant, moyen, fichier_s3_url, cle_s3, statut, date_paiement,
                date_versement, groupe_declaration, type_mois)
             VALUES (?, ?, ?, ?, ?, 'en_attente', ?, ?, ?, ?)`,
            [
              idMembre,
              ligne.montant,
              moyen,
              depot.url,
              depot.cle,
              ligne.date_paiement,
              versement.date,
              preparation.groupe,
              ligne.type_mois,
            ]
          );

          lignes.push({
            id: resultat.id,
            member_id: idMembre,
            mois: ligne.mois,
            montant: ligne.montant,
            type_mois: ligne.type_mois,
            date_paiement: ligne.date_paiement,
            regularisation: estRegularisation(ligne.date_paiement, versement.date),
          });
        }

        const libelle = declaration.libelleMois(preparation.lignes.map((ligne) => ligne.mois));
        console.log(
          `[declaration] déclaration groupée reçue : ${membre.name} — ${libelle} — ` +
            `${preparation.total} (${moyen}), versé le ${versement.date.slice(0, 10)} ` +
            `— groupe ${preparation.groupe}`
        );

        const pluriel = lignes.length > 1 ? 's' : '';
        return reponse.status(201).json({
          groupe_declaration: preparation.groupe,
          member_id: idMembre,
          nb_mois: lignes.length,
          total: preparation.total,
          moyen,
          date_versement: versement.date,
          statut: 'en_attente',
          lignes,
          message:
            `${lignes.length} mois déclaré${pluriel} pour ${montantLisible(preparation.total)}. ` +
            'En attente de validation par le trésorier.',
        });
      }

      // --- Ancien format : un seul mois -----------------------------------
      // Un mois déjà réglé — ou déjà déclaré — ne se déclare pas deux fois.
      const existante = await requete.db.lireUne(
        `SELECT id, statut FROM cotisations
          WHERE member_id = ?
            AND strftime('%Y-%m', date_paiement) = ?
            AND statut IN ('validee', 'en_attente')
          LIMIT 1`,
        [idMembre, moisDemande]
      );

      if (existante) {
        const message = existante.statut === 'validee'
          ? 'Ce mois est déjà réglé pour ce membre'
          : 'Une déclaration est déjà en attente pour ce mois';
        console.warn(`[declaration] doublon refusé : membre #${idMembre}, mois ${moisDemande}`);
        return reponse.status(409).json({ error: message });
      }

      // Sans reçu (espèces), la déclaration part quand même : le trésorier
      // tranchera sur sa seule connaissance de la remise.
      const depot = requete.file
        ? await televerserJustificatifDetaille(requete.file, idMembre)
        : { url: null, cle: null };

      const resultat = await requete.db.executer(
        `INSERT INTO cotisations (member_id, montant, moyen, fichier_s3_url, cle_s3, statut, date_paiement, date_versement, type_mois)
         VALUES (?, ?, ?, ?, ?, 'en_attente', ?, ?, ?)`,
        [
          idMembre,
          montant,
          moyen,
          depot.url,
          depot.cle,
          conversion.date,
          versement.date,
          declaration.typeMois(moisDemande),
        ]
      );

      console.log(
        `[declaration] déclaration reçue : #${resultat.id} — ${membre.name} — ` +
          `${montant} (${moyen}) pour ${moisDemande}, versé le ${versement.date.slice(0, 10)}`
      );

      return reponse.status(201).json({
        id: resultat.id,
        member_id: idMembre,
        montant,
        moyen,
        mois: moisDemande,
        date_versement: versement.date,
        regularisation: estRegularisation(conversion.date, versement.date),
        statut: 'en_attente',
        message: 'Déclaration envoyée, en attente de validation par le trésorier',
      });
    } catch (erreur) {
      console.error(`[declaration] échec : ${erreur.message}`);
      return reponse.status(500).json({ error: erreur.message || "Impossible d'envoyer la déclaration" });
    }
  }
);

/**
 * GET /api/cotisations/en-attente — file de validation du trésorier.
 *
 * LOT 8 — la réponse porte DEUX vues des mêmes lignes :
 *
 *   declarations  la liste plate, ligne par ligne, telle qu'elle a toujours été
 *                 servie. La version 8 de l'application ne lit que celle-là et
 *                 continue de fonctionner sans mise à jour.
 *   groupes       une entrée par déclaration. C'est elle qui permet au trésorier
 *                 de lire « Jean Bosco NGEND — 3 mois (août, sept., oct.) —
 *                 15 000 XAF — 1 justificatif » au lieu de trois cartes
 *                 identiques portant la même photo.
 *
 * Les lignes sans groupe — tout l'historique d'avant le LOT 8, et les
 * déclarations d'un mois faites par un ancien client — forment chacune un
 * groupe d'une seule ligne. L'écran n'a donc qu'une forme à traiter.
 */
routeur.get('/en-attente', exigerRole('tresorier'), async (requete, reponse) => {
  try {
    const lignes = await requete.db.lireToutes(
      `SELECT c.id, c.member_id, m.name AS member_name, c.montant, c.moyen,
              c.date_paiement, c.date_versement, c.cle_s3, c.fichier_s3_url,
              c.groupe_declaration, c.type_mois
         FROM cotisations c
         JOIN members m ON m.id = c.member_id
        WHERE c.statut = 'en_attente'
        ORDER BY c.date_paiement ASC, c.id ASC`
    );

    // Une URL pré-signée par déclaration : le justificatif reste privé et ne
    // sort jamais de l'écran du trésorier.
    const declarations = await Promise.all(
      lignes.map(async (ligne) => {
        let url = null;
        if (ligne.cle_s3) {
          try {
            url = await urlPresignee(ligne.cle_s3);
          } catch (erreur) {
            console.warn(`[declaration] justificatif #${ligne.id} indisponible : ${erreur.message}`);
          }
        }

        return {
          id: ligne.id,
          member_id: ligne.member_id,
          member_name: ligne.member_name,
          montant: Number(ligne.montant),
          moyen: ligne.moyen,
          mois: String(ligne.date_paiement).slice(0, 7),
          date_paiement: ligne.date_paiement,
          // Le trésorier doit voir la date de remise avant de valider : c'est
          // elle qui décidera du solde, et lui seul peut la contester.
          date_versement: ligne.date_versement || null,
          regularisation: estRegularisation(ligne.date_paiement, ligne.date_versement),
          groupe_declaration: ligne.groupe_declaration || null,
          type_mois: ligne.type_mois || null,
          justificatif_url: url,
        };
      })
    );

    const groupes = regrouperDeclarations(declarations);

    console.log(
      `[declaration] file de validation servie : ${declarations.length} ligne(s) en attente, ` +
        `${groupes.length} déclaration(s)`
    );
    return reponse.status(200).json({
      declarations,
      total: declarations.length,
      groupes,
      total_groupes: groupes.length,
    });
  } catch (erreur) {
    console.error(`[declaration] lecture de la file impossible : ${erreur.message}`);
    return reponse.status(500).json({ error: 'Impossible de charger les déclarations' });
  }
});

/**
 * Rassemble les lignes en attente par déclaration d'origine.
 *
 * Une ligne sans « groupe_declaration » forme son propre groupe : l'écran du
 * trésorier n'a ainsi qu'une seule forme à afficher, et l'historique d'avant le
 * LOT 8 s'y range sans traitement particulier.
 *
 * @param {Array<object>} declarations lignes mises en forme
 * @returns {Array<object>} groupes, dans l'ordre du premier mois dû
 */
function regrouperDeclarations(declarations) {
  const parGroupe = new Map();

  for (const ligne of declarations) {
    // Une ligne isolée porte une clé qui ne peut appartenir à aucune autre.
    const cle = ligne.groupe_declaration
      ? `g:${ligne.groupe_declaration}`
      : `l:${ligne.id}`;

    if (!parGroupe.has(cle)) {
      parGroupe.set(cle, {
        groupe: cle,
        groupe_declaration: ligne.groupe_declaration,
        member_id: ligne.member_id,
        member_name: ligne.member_name,
        moyen: ligne.moyen,
        date_versement: ligne.date_versement,
        mois: [],
        lignes: [],
        total: 0,
        justificatif_url: null,
        justificatif_cotisation_id: null,
      });
    }

    const groupe = parGroupe.get(cle);
    groupe.mois.push(ligne.mois);
    groupe.lignes.push(ligne);
    groupe.total += ligne.montant;
    // Un seul justificatif par groupe : le premier rencontré est le bon, les
    // lignes d'une même déclaration partageant la même clé S3.
    if (!groupe.justificatif_url && ligne.justificatif_url) {
      groupe.justificatif_url = ligne.justificatif_url;
      groupe.justificatif_cotisation_id = ligne.id;
    }
  }

  return [...parGroupe.values()]
    .map((groupe) => ({
      ...groupe,
      nb_mois: groupe.mois.length,
      mois_libelle: declaration.libelleMois(groupe.mois),
      // Une déclaration d'une seule ligne se valide par sa ligne ; le bouton
      // « Tout valider » n'a de sens qu'au-delà, et seulement si le groupe
      // existe réellement en base.
      validation_groupee: Boolean(groupe.groupe_declaration) && groupe.mois.length > 1,
      regularisation: groupe.lignes.some((ligne) => ligne.regularisation),
    }))
    .sort((a, b) => {
      if (a.mois[0] !== b.mois[0]) return a.mois[0] < b.mois[0] ? -1 : 1;
      return a.member_name.localeCompare(b.member_name, 'fr');
    });
}

/** GET /api/cotisations/:id/justificatif — URL pré-signée (trésorier). */
routeur.get('/:id/justificatif', exigerRole('tresorier'), async (requete, reponse) => {
  const identifiant = Number.parseInt(requete.params.id, 10);
  if (!Number.isInteger(identifiant) || identifiant <= 0) {
    return reponse.status(400).json({ error: 'Identifiant de cotisation invalide' });
  }

  try {
    const cotisation = await requete.db.lireUne('SELECT id, cle_s3 FROM cotisations WHERE id = ?', [identifiant]);
    if (!cotisation) {
      return reponse.status(404).json({ error: 'Cotisation introuvable' });
    }

    if (!cotisation.cle_s3) {
      return reponse.status(404).json({ error: 'Aucun justificatif pour cette cotisation' });
    }

    const url = await urlPresignee(cotisation.cle_s3);
    console.log(`[declaration] justificatif consulté : cotisation #${identifiant}`);
    return reponse.status(200).json({ url });
  } catch (erreur) {
    console.error(`[declaration] justificatif #${identifiant} : ${erreur.message}`);
    return reponse.status(500).json({ error: 'Impossible de charger le justificatif' });
  }
});

/** POST /api/cotisations/:id/valider — le trésorier confirme la déclaration. */
routeur.post('/:id/valider', exigerRole('tresorier'), async (requete, reponse) => {
  const identifiant = Number.parseInt(requete.params.id, 10);
  if (!Number.isInteger(identifiant) || identifiant <= 0) {
    return reponse.status(400).json({ error: 'Identifiant de cotisation invalide' });
  }

  try {
    const cotisation = await requete.db.lireUne(
      `SELECT c.*, m.name AS member_name
         FROM cotisations c JOIN members m ON m.id = c.member_id
        WHERE c.id = ?`,
      [identifiant]
    );

    if (!cotisation) {
      return reponse.status(404).json({ error: 'Cotisation introuvable' });
    }

    if (cotisation.statut === 'validee') {
      return reponse.status(409).json({ error: 'Cette cotisation est déjà validée' });
    }

    if (requete.tresorier && memeMembre(cotisation.member_name, requete.tresorier)) {
      console.warn(`[declaration] refus : ${requete.tresorier} valide sa propre cotisation`);
      return reponse.status(403).json({
        error: 'Un trésorier ne peut pas traiter sa propre cotisation',
      });
    }

    await requete.db.executer(
      `UPDATE cotisations
          SET statut = 'validee',
              motif_refus = NULL,
              valide_par = ?,
              date_validation = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
        WHERE id = ?`,
      [requete.agent, identifiant]
    );

    console.log(
      `[declaration] validée : #${identifiant} — ${cotisation.member_name} — ${cotisation.montant}`
    );

    return reponse.status(200).json({
      id: identifiant,
      member_id: cotisation.member_id,
      member_name: cotisation.member_name,
      montant: Number(cotisation.montant),
      statut: 'validee',
      valide_par: requete.agent,
    });
  } catch (erreur) {
    console.error(`[declaration] validation #${identifiant} : ${erreur.message}`);
    return reponse.status(500).json({ error: 'Impossible de valider la cotisation' });
  }
});

/** POST /api/cotisations/:id/refuser — le trésorier écarte la déclaration. */
routeur.post('/:id/refuser', exigerRole('tresorier'), async (requete, reponse) => {
  const identifiant = Number.parseInt(requete.params.id, 10);
  const motif = typeof requete.body?.motif === 'string' ? requete.body.motif.trim() : '';

  if (!Number.isInteger(identifiant) || identifiant <= 0) {
    return reponse.status(400).json({ error: 'Identifiant de cotisation invalide' });
  }

  // Un refus sans motif est incompréhensible pour le membre qui le reçoit.
  if (!motif) {
    return reponse.status(400).json({ error: 'Le motif du refus est obligatoire' });
  }

  try {
    const cotisation = await requete.db.lireUne(
      `SELECT c.*, m.name AS member_name
         FROM cotisations c JOIN members m ON m.id = c.member_id
        WHERE c.id = ?`,
      [identifiant]
    );

    if (!cotisation) {
      return reponse.status(404).json({ error: 'Cotisation introuvable' });
    }

    if (cotisation.statut === 'refusee') {
      return reponse.status(409).json({ error: 'Cette déclaration est déjà refusée' });
    }

    if (requete.tresorier && memeMembre(cotisation.member_name, requete.tresorier)) {
      console.warn(`[declaration] refus : ${requete.tresorier} refuse sa propre cotisation`);
      return reponse.status(403).json({
        error: 'Un trésorier ne peut pas traiter sa propre cotisation',
      });
    }

    await requete.db.executer(
      `UPDATE cotisations
          SET statut = 'refusee', motif_refus = ?, valide_par = ?, date_validation = NULL
        WHERE id = ?`,
      [motif.slice(0, 200), requete.agent, identifiant]
    );

    console.log(`[declaration] refusée : #${identifiant} — ${cotisation.member_name} — ${motif}`);

    return reponse.status(200).json({
      id: identifiant,
      member_id: cotisation.member_id,
      member_name: cotisation.member_name,
      statut: 'refusee',
      motif_refus: motif,
      valide_par: requete.agent,
    });
  } catch (erreur) {
    console.error(`[declaration] refus #${identifiant} : ${erreur.message}`);
    return reponse.status(500).json({ error: 'Impossible de refuser la déclaration' });
  }
});

// ---------------------------------------------------------------------------
// LOT 8 — Validation et refus GROUPÉS
//
// Trois mois régularisés d'un seul versement se jugent en un seul geste : le
// trésorier reconnaît le transfert, ou il ne le reconnaît pas. Lui faire
// répéter trois fois la même décision était la vraie raison pour laquelle les
// régularisations traînaient dans la file.
//
// Les règles ne bougent pas d'un pouce :
//   · code trésorier exigé ;
//   · UN TRÉSORIER NE VALIDE JAMAIS SA PROPRE COTISATION — la vérification
//     porte sur le membre du groupe, et un groupe n'appartient qu'à un membre ;
//   · le refus exige un motif ;
//   · seules les lignes encore « en_attente » sont touchées : rejouer l'envoi
//     après une coupure réseau ne défait rien et ne compte rien deux fois.
//
// La validation ligne par ligne reste ouverte, et c'est voulu : le trésorier
// peut déplier un groupe pour valider août et refuser octobre.
// ---------------------------------------------------------------------------

/** Longueur maximale d'un identifiant de groupe accepté en paramètre d'URL. */
const GROUPE_MAX = 64;

/**
 * Lit les lignes d'un groupe et vérifie que le trésorier a le droit d'y toucher.
 *
 * @returns {Promise<{lignes: Array<object>, membre: string}|{code: number, erreur: string}>}
 */
async function lireGroupe(requete, groupe) {
  if (!groupe || groupe.length > GROUPE_MAX || !/^[A-Za-z0-9-]+$/.test(groupe)) {
    return { code: 400, erreur: 'Identifiant de groupe invalide' };
  }

  const lignes = await requete.db.lireToutes(
    `SELECT c.id, c.member_id, c.montant, c.statut, c.date_paiement, m.name AS member_name
       FROM cotisations c JOIN members m ON m.id = c.member_id
      WHERE c.groupe_declaration = ?
      ORDER BY c.date_paiement ASC, c.id ASC`,
    [groupe]
  );

  if (lignes.length === 0) {
    return { code: 404, erreur: 'Déclaration groupée introuvable' };
  }

  const membre = lignes[0].member_name;

  if (requete.tresorier && memeMembre(membre, requete.tresorier)) {
    console.warn(`[declaration] refus : ${requete.tresorier} traite sa propre déclaration groupée`);
    return { code: 403, erreur: 'Un trésorier ne peut pas traiter sa propre cotisation' };
  }

  return { lignes, membre };
}

/** POST /api/cotisations/groupe/:groupe/valider — valide tous les mois du groupe. */
routeur.post('/groupe/:groupe/valider', exigerRole('tresorier'), async (requete, reponse) => {
  const groupe = String(requete.params.groupe || '').trim();

  try {
    const lecture = await lireGroupe(requete, groupe);
    if (lecture.erreur) return reponse.status(lecture.code).json({ error: lecture.erreur });

    const aValider = lecture.lignes.filter((ligne) => ligne.statut === 'en_attente');
    if (aValider.length === 0) {
      return reponse.status(409).json({ error: 'Aucun mois de cette déclaration n’est en attente' });
    }

    const resultat = await requete.db.executer(
      `UPDATE cotisations
          SET statut = 'validee',
              motif_refus = NULL,
              valide_par = ?,
              date_validation = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
        WHERE groupe_declaration = ? AND statut = 'en_attente'`,
      [requete.agent, groupe]
    );

    const mois = aValider.map((ligne) => String(ligne.date_paiement).slice(0, 7));
    const total = aValider.reduce((somme, ligne) => somme + Number(ligne.montant), 0);

    console.log(
      `[declaration] groupe validé : ${lecture.membre} — ${declaration.libelleMois(mois)} — ` +
        `${total} — ${resultat.changements} ligne(s) — par ${requete.agent}`
    );

    return reponse.status(200).json({
      groupe_declaration: groupe,
      member_id: aValider[0].member_id,
      member_name: lecture.membre,
      nb_mois: resultat.changements,
      mois,
      mois_libelle: declaration.libelleMois(mois),
      total,
      statut: 'validee',
      valide_par: requete.agent,
      message: `${resultat.changements} mois validé${resultat.changements > 1 ? 's' : ''} pour ${montantLisible(total)}.`,
    });
  } catch (erreur) {
    console.error(`[declaration] validation du groupe ${groupe} : ${erreur.message}`);
    return reponse.status(500).json({ error: 'Impossible de valider la déclaration groupée' });
  }
});

/** POST /api/cotisations/groupe/:groupe/refuser — refuse tous les mois du groupe. */
routeur.post('/groupe/:groupe/refuser', exigerRole('tresorier'), async (requete, reponse) => {
  const groupe = String(requete.params.groupe || '').trim();
  const motif = typeof requete.body?.motif === 'string' ? requete.body.motif.trim() : '';

  // Un refus sans motif est incompréhensible pour le membre qui le reçoit —
  // d'autant plus quand il porte sur plusieurs mois d'un coup.
  if (!motif) {
    return reponse.status(400).json({ error: 'Le motif du refus est obligatoire' });
  }

  try {
    const lecture = await lireGroupe(requete, groupe);
    if (lecture.erreur) return reponse.status(lecture.code).json({ error: lecture.erreur });

    const aRefuser = lecture.lignes.filter((ligne) => ligne.statut === 'en_attente');
    if (aRefuser.length === 0) {
      return reponse.status(409).json({ error: 'Aucun mois de cette déclaration n’est en attente' });
    }

    const resultat = await requete.db.executer(
      `UPDATE cotisations
          SET statut = 'refusee', motif_refus = ?, valide_par = ?, date_validation = NULL
        WHERE groupe_declaration = ? AND statut = 'en_attente'`,
      [motif.slice(0, 200), requete.agent, groupe]
    );

    const mois = aRefuser.map((ligne) => String(ligne.date_paiement).slice(0, 7));

    console.log(
      `[declaration] groupe refusé : ${lecture.membre} — ${declaration.libelleMois(mois)} — ` +
        `${resultat.changements} ligne(s) — ${motif}`
    );

    return reponse.status(200).json({
      groupe_declaration: groupe,
      member_id: aRefuser[0].member_id,
      member_name: lecture.membre,
      nb_mois: resultat.changements,
      mois,
      mois_libelle: declaration.libelleMois(mois),
      statut: 'refusee',
      motif_refus: motif,
      valide_par: requete.agent,
    });
  } catch (erreur) {
    console.error(`[declaration] refus du groupe ${groupe} : ${erreur.message}`);
    return reponse.status(500).json({ error: 'Impossible de refuser la déclaration groupée' });
  }
});

/**
 * GET /api/cotisations/mois-declarables?member_id=… — grille des mois.
 *
 * L'écran de déclaration propose une grille de vingt-cinq mois, chacun marqué
 * « payé », « en attente », « impayé » ou « à venir ». Le calcul vit ici et non
 * dans l'application : c'est le serveur qui refusera un mois hors plage, et deux
 * versions de la même règle auraient fini par ne plus dire la même chose — le
 * membre aurait coché un mois que l'envoi aurait rejeté sans qu'il comprenne.
 *
 * PUBLIQUE, comme la déclaration elle-même : un membre ne dispose d'aucun code.
 * Elle ne révèle rien de plus que le tableau public — quels mois sont réglés.
 */
routeur.get('/mois-declarables', async (requete, reponse) => {
  const idMembre = Number.parseInt(requete.query.member_id, 10);
  if (!Number.isInteger(idMembre) || idMembre <= 0) {
    return reponse.status(400).json({ error: 'Identifiant de membre invalide' });
  }

  try {
    const membre = await requete.db.lireUne(
      `SELECT ${CHAMPS_MEMBRE} FROM members WHERE id = ?`,
      [idMembre]
    );
    if (!membre) return reponse.status(404).json({ error: 'Membre introuvable' });

    const grille = await declaration.grilleMois(requete.db, membre);

    console.log(
      `[declaration] grille servie pour ${membre.name} : ` +
        `${grille.mois.filter((mois) => mois.selectionnable).length} mois sélectionnables`
    );
    return reponse.status(200).json(grille);
  } catch (erreur) {
    console.error(`[declaration] grille impossible pour #${idMembre} : ${erreur.message}`);
    return reponse.status(500).json({ error: 'Impossible de charger les mois déclarables' });
  }
});

module.exports = routeur;
// Partagés avec /api/stats, /api/journal et les exports : la règle de la
// régularisation doit être la même partout, et la validation de la date de
// versement ne doit exister qu'en un seul endroit.
module.exports.estRegularisation = estRegularisation;
module.exports.lireDateVersement = lireDateVersement;
module.exports.regrouperDeclarations = regrouperDeclarations;
module.exports.estListeDeMois = estListeDeMois;
