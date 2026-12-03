/**
 * Cycle de cotisation, arriérés et mesures — Santé des extrêmes (LOT 4).
 *
 * Un seul endroit calcule « qui doit quoi » : /api/arrieres, /api/seance,
 * /api/mesures et la feuille « Arriérés » de l'export en dépendent tous. Trois
 * versions de la même règle auraient divergé au premier ajustement, et les
 * censeurs auraient lu à l'entrée du terrain un chiffre différent de celui du
 * trésorier.
 *
 * RÈGLES DU BUREAU EXÉCUTIF
 *
 *   Fenêtre  La cotisation du mois M se verse entre le 25 de M-1 et le 5 de M
 *            inclus. Au-delà du 5, le membre est en retard.
 *   Terrain  Plus de crédit : la cotisation du mois doit être versée ET validée
 *            avant le coup d'envoi.
 *   Mesures  1 mois de retard → pénalité de 1 000 ; 2 mois → 2 000 ;
 *            3 mois ou plus → mise à l'écart proposée, sans pénalité en plus.
 *   Date     Aucune mesure n'est proposée avant le 6 octobre 2026. L'état des
 *            arriérés, lui, est disponible immédiatement.
 *
 * LE POINT DE DÉPART EST LA DATE D'ADHÉSION, JAMAIS JANVIER. Compter depuis le
 * début de l'année attribuait à un membre entré en mai quatre mois d'arriérés
 * qu'il ne devait pas — c'est le défaut que ce module corrige.
 *
 * Rien n'est appliqué ici : ce module PROPOSE. Les pénalités et les mises à
 * l'écart ne sont écrites qu'après confirmation d'un responsable, par les
 * routes POST de src/routes/mesures.js.
 */
'use strict';

const parametres = require('./parametres');

/**
 * Contribution mensuelle PAR DÉFAUT, en francs CFA.
 *
 * Ce n'est qu'un repli : le montant attendu est propre à chaque membre et vit
 * dans « members.contribution ». La cotisation n'a jamais été uniforme —
 * certains membres sont à 5 000, d'autres à 10 000 — et appliquer un montant
 * unique surestimait les arriérés de la moitié de l'effectif.
 *
 * Cette valeur ne sert donc qu'à deux choses : la contribution d'un membre créé
 * sans montant explicite, et le repli sur une fiche dont la colonne serait
 * vide. La variable d'environnement permet de la corriger sans reprendre le
 * code si l'assemblée change le barème de base.
 */
const COTISATION_MENSUELLE =
  Number(process.env.COTISATION_MENSUELLE) > 0 ? Number(process.env.COTISATION_MENSUELLE) : 10000;

/** Plafond de saisie d'une contribution : au-delà, c'est une faute de frappe. */
const CONTRIBUTION_MAX = 1000000;

/**
 * Réglages métier d'une association — LOT 7.
 *
 * Tout ce qui suit était écrit en dur : le barème des pénalités, le seuil de
 * mise à l'écart, les bornes de la fenêtre de versement, le jour de séance. Ces
 * valeurs sont celles de « Santé des extrêmes » ; une association qui joue le
 * dimanche et pénalise à 500 aurait eu besoin d'un fork du produit.
 *
 * Les fonctions de ce module prennent donc un objet de réglages en dernier
 * argument, et retombent sur les VALEURS HISTORIQUES quand il n'est pas fourni.
 * Ce repli n'est pas de la complaisance : il garantit que les tests des lots
 * précédents, et tout appel oublié, produisent exactement les mêmes nombres
 * qu'avant le LOT 7.
 */
const REGLAGES_HISTORIQUES = Object.freeze({
  contributionDefaut: COTISATION_MENSUELLE,
  penalites: Object.freeze({ 1: 1000, 2: 2000 }),
  seuilEcart: 3,
  jourOuverture: 25,
  jourEcheance: 5,
  jourSeance: 6, // samedi, au sens de Date.getUTCDay
});

/**
 * Réglages en vigueur pour une base d'association.
 *
 * Les paramètres sont lus du cache chargé par le middleware d'association : la
 * lecture est synchrone, ce qui permet d'appeler ces fonctions des centaines de
 * fois par requête — une fois par membre et par mois — sans multiplier les
 * allers-retours vers SQLite.
 *
 * @param {object} bd connexion de l'association
 */
function reglagesDe(bd) {
  if (!bd) return REGLAGES_HISTORIQUES;
  return {
    contributionDefaut: parametres.entier(bd, 'contribution_defaut', COTISATION_MENSUELLE),
    penalites: {
      1: parametres.entier(bd, 'penalite_un_mois', 1000),
      2: parametres.entier(bd, 'penalite_deux_mois', 2000),
    },
    seuilEcart: parametres.entier(bd, 'seuil_exclusion_mois', 3),
    jourOuverture: parametres.entier(bd, 'fenetre_cotisation_debut', 25),
    jourEcheance: parametres.entier(bd, 'fenetre_cotisation_fin', 5),
    jourSeance: parametres.jourSeance(bd),
  };
}

/**
 * Contribution mensuelle attendue d'un membre.
 *
 * Repli sur la valeur par défaut si la colonne est absente, nulle ou aberrante :
 * une fiche mal renseignée ne doit pas faire disparaître ses arriérés.
 */
function contributionDe(membre, reglages = REGLAGES_HISTORIQUES) {
  const montant = Number(membre && membre.contribution);
  if (Number.isFinite(montant) && montant > 0) return montant;
  const defaut = Number(reglages && reglages.contributionDefaut);
  return Number.isFinite(defaut) && defaut > 0 ? defaut : COTISATION_MENSUELLE;
}

/**
 * Valeurs historiques, conservées pour la compatibilité des appels sans réglages.
 *
 * Elles ne pilotent plus rien : le barème, le seuil et la fenêtre viennent des
 * paramètres de l'association (cf. reglagesDe). Elles restent exportées parce
 * que les tests des lots 4 à 6 s'y réfèrent, et parce qu'elles documentent d'où
 * partent les valeurs par défaut posées à la création d'une base.
 */
const PENALITES = REGLAGES_HISTORIQUES.penalites;
const SEUIL_ECART = REGLAGES_HISTORIQUES.seuilEcart;
const JOUR_OUVERTURE = REGLAGES_HISTORIQUES.jourOuverture;
const JOUR_ECHEANCE = REGLAGES_HISTORIQUES.jourEcheance;

/**
 * Date à partir de laquelle les mesures peuvent être appliquées.
 *
 * Avant elle, les listes sont calculées et consultables — le bureau veut voir
 * venir — mais les POST sont refusés en 409. C'est une décision d'assemblée :
 * elle est écrite ici, en clair, et se lit dans l'interface.
 *
 * La variable d'environnement n'existe que pour deux usages : éprouver les deux
 * côtés de l'échéance dans les tests, et déplacer la date si l'assemblée en
 * décide autrement sans reprendre le code. En production, elle n'est pas posée.
 */
const DATE_EFFET_MESURES = '2026-10-06';

/**
 * Date d'effet réellement en vigueur pour une association.
 *
 * LOT 8 — elle est devenue un PARAMÈTRE D'ASSOCIATION. Jusqu'ici c'était une
 * constante du produit : une association créée aujourd'hui héritait de la date
 * d'assemblée de Santé des extrêmes, déjà passée, et son premier écran
 * proposait d'écarter ses deux seuls membres.
 *
 * Trois sources, dans cet ordre :
 *   1. la variable d'environnement, qui ne sert qu'aux tests et à un
 *      déplacement d'urgence sans reprise du code ;
 *   2. le paramètre de l'association ;
 *   3. la date d'assemblée, pour un appel sans base — les tests des lots 4 à 6
 *      s'y réfèrent et doivent produire les mêmes nombres qu'avant.
 *
 * @param {object} [bd] connexion de l'association
 */
function dateEffetMesures(bd) {
  const surcharge = String(process.env.DATE_EFFET_MESURES || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(surcharge)) return surcharge;
  if (bd) return parametres.dateEffet(bd);
  return DATE_EFFET_MESURES;
}

/** Mois en toutes lettres, index 0 = janvier. */
const MOIS_LONGS = Object.freeze([
  'janvier', 'février', 'mars', 'avril', 'mai', 'juin',
  'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre',
]);

/** Jour courant au format AAAA-MM-JJ, en temps universel. */
function aujourdhui() {
  return new Date().toISOString().slice(0, 10);
}

/** Mois courant au format AAAA-MM. */
function moisCourant() {
  return aujourdhui().slice(0, 7);
}

/** Un mois est-il au format AAAA-MM et plausible ? */
function moisValide(valeur) {
  return /^\d{4}-(0[1-9]|1[0-2])$/.test(String(valeur || ''));
}

/** Une date est-elle au format AAAA-MM-JJ et réellement existante ? */
function jourValide(valeur) {
  const brut = String(valeur || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(brut)) return false;
  const horodatage = Date.parse(`${brut}T12:00:00Z`);
  // « 2026-02-31 » passe l'expression régulière ; l'aller-retour le démasque.
  return !Number.isNaN(horodatage) && new Date(horodatage).toISOString().slice(0, 10) === brut;
}

/**
 * Décale un mois AAAA-MM de [pas] mois, en avant ou en arrière.
 * @returns {string} mois au même format
 */
function moisDecale(mois, pas) {
  const annee = Number(String(mois).slice(0, 4));
  const numero = Number(String(mois).slice(5, 7));
  const rang = annee * 12 + (numero - 1) + pas;
  const anneeCible = Math.floor(rang / 12);
  const moisCible = rang - anneeCible * 12 + 1;
  return `${String(anneeCible).padStart(4, '0')}-${String(moisCible).padStart(2, '0')}`;
}

/** Nombre de mois entre deux mois AAAA-MM ; négatif si [fin] précède [debut]. */
function ecartMois(debut, fin) {
  const rang = (mois) => Number(String(mois).slice(0, 4)) * 12 + Number(String(mois).slice(5, 7));
  return rang(fin) - rang(debut);
}

/**
 * Tous les mois de [debut] à [fin] inclus.
 *
 * Le plafond n'est pas décoratif : une date d'adhésion saisie à l'envers
 * (« 1926 » pour « 2026 ») produirait douze cents lignes dans la réponse.
 *
 * @returns {string[]} mois au format AAAA-MM, dans l'ordre chronologique
 */
function listeMois(debut, fin, plafond = 120) {
  const mois = [];
  let courant = debut;
  while (courant <= fin && mois.length < plafond) {
    mois.push(courant);
    courant = moisDecale(courant, 1);
  }
  return mois;
}

/** Mois en toutes lettres : « octobre ». Chaîne vide si le mois est illisible. */
function moisEnLettres(mois) {
  const numero = Number(String(mois || '').slice(5, 7));
  return numero >= 1 && numero <= 12 ? MOIS_LONGS[numero - 1] : '';
}

/** Mois et année en toutes lettres : « octobre 2026 ». */
function moisAnneeEnLettres(mois) {
  const lettres = moisEnLettres(mois);
  return lettres ? `${lettres} ${String(mois).slice(0, 4)}` : String(mois || '');
}

/** Jour au format JJ/MM, pour les motifs affichés : « suspendu jusqu'au 12/10 ». */
function jourCourt(valeur) {
  const brut = String(valeur || '');
  if (brut.length < 10) return brut;
  return `${brut.slice(8, 10)}/${brut.slice(5, 7)}`;
}

/**
 * État de la fenêtre de versement à une date donnée.
 *
 * Du 25 au 5, la fenêtre est ouverte et l'échéance à venir ; du 6 au 24, elle
 * est dépassée pour le mois en cours. C'est ce qui décide du bandeau de l'écran
 * État et du mois proposé par défaut à la déclaration.
 *
 * @param {string} [jour] date AAAA-MM-JJ ; aujourd'hui par défaut
 * @returns {{jour: string, ouverte: boolean, depassee: boolean,
 *            mois_concerne: string, echeance: string, mois_libelle: string}}
 */
function fenetreVersement(jour = aujourdhui(), reglages = REGLAGES_HISTORIQUES) {
  const numeroJour = Number(String(jour).slice(8, 10));
  const mois = String(jour).slice(0, 7);
  const ouverture = reglages.jourOuverture;
  const cloture = reglages.jourEcheance;

  // À partir du jour d'ouverture, c'est déjà la cotisation du mois SUIVANT qui
  // se verse — sauf si la fenêtre tient dans un seul mois (ouverture <= clôture),
  // cas d'une association qui n'accepte les versements que du 1er au 5.
  const anticipee = ouverture > cloture && numeroJour >= ouverture;
  const moisConcerne = anticipee ? moisDecale(mois, 1) : mois;
  const echeance = `${moisConcerne}-${String(cloture).padStart(2, '0')}`;
  const ouverte =
    ouverture > cloture
      ? numeroJour >= ouverture || numeroJour <= cloture
      : numeroJour >= ouverture && numeroJour <= cloture;

  return {
    jour,
    ouverte,
    depassee: !ouverte,
    mois_concerne: moisConcerne,
    echeance,
    mois_libelle: moisEnLettres(moisConcerne),
  };
}

/**
 * Un versement est-il intervenu dans les délais pour le mois qu'il couvre ?
 *
 * Vrai entre le 25 de M-1 et le 5 de M inclus. Un versement du 28 septembre
 * pour octobre est donc dans les délais — en avance, pas en retard.
 *
 * @param {string} moisDu mois couvert, AAAA-MM
 * @param {string} dateVersement jour de la remise, AAAA-MM-JJ (ou ISO complet)
 */
function dansLesDelais(moisDu, dateVersement, reglages = REGLAGES_HISTORIQUES) {
  const jour = String(dateVersement || '').slice(0, 10);
  if (!moisValide(moisDu) || jour.length !== 10) return false;

  const jourOuverture = String(reglages.jourOuverture).padStart(2, '0');
  const jourEcheance = String(reglages.jourEcheance).padStart(2, '0');
  // Fenêtre à cheval sur deux mois (du 25 au 5) ou tenant dans le mois dû (du
  // 1er au 5) : c'est le mois de l'ouverture qui change, pas la logique.
  const moisOuverture =
    reglages.jourOuverture > reglages.jourEcheance ? moisDecale(moisDu, -1) : moisDu;
  const ouverture = `${moisOuverture}-${jourOuverture}`;
  const echeance = `${moisDu}-${jourEcheance}`;
  // Comparaison lexicographique : le format AAAA-MM-JJ la rend chronologique.
  return jour >= ouverture && jour <= echeance;
}

/**
 * Samedi de la semaine en cours, au format AAAA-MM-JJ.
 *
 * L'association joue le samedi : c'est la date que l'écran d'accueil annonce et
 * celle sur laquelle la feuille de séance s'ouvre. Le dimanche, le samedi de la
 * semaine est derrière nous — on prend alors celui de la semaine suivante,
 * puisque c'est la prochaine séance.
 *
 * Midi en temps universel, comme partout ailleurs dans le projet : une date
 * posée à minuit bascule de jour à l'ouest de Greenwich.
 *
 * @param {string} [jour] date de référence, AAAA-MM-JJ ; aujourd'hui par défaut
 */
function prochaineSeance(jour = aujourdhui(), reglages = REGLAGES_HISTORIQUES) {
  const date = new Date(`${String(jour).slice(0, 10)}T12:00:00Z`);
  if (Number.isNaN(date.getTime())) return jour;

  const cible = Number.isInteger(reglages.jourSeance) ? reglages.jourSeance : 6;
  const jourSemaine = date.getUTCDay(); // 0 = dimanche, 6 = samedi
  // Le jour de séance déjà passé cette semaine : la prochaine est la semaine
  // suivante. Le modulo ramène l'écart dans l'intervalle [0, 6], et rend zéro
  // le jour même — la séance du jour est bien la prochaine.
  const ecart = (cible - jourSemaine + 7) % 7;

  date.setUTCDate(date.getUTCDate() + ecart);
  return date.toISOString().slice(0, 10);
}

/**
 * Alias historique de prochaineSeance.
 *
 * Le jour de séance est devenu un paramètre d'association au LOT 7 : le mot
 * « samedi » ne dit plus la vérité pour une association qui joue le dimanche.
 * L'alias reste parce que les tests des lots 4 à 6 s'y réfèrent, et parce qu'un
 * appel sans réglages donne bien le samedi.
 *
 * @deprecated utiliser prochaineSeance
 */
function samediDeLaSemaine(jour = aujourdhui(), reglages = REGLAGES_HISTORIQUES) {
  return prochaineSeance(jour, reglages);
}

/** Pénalité proposée pour un nombre de mois dus ; 0 au-delà du seuil d'écart. */
function penaliteProposee(nbMois, reglages = REGLAGES_HISTORIQUES) {
  if (nbMois >= reglages.seuilEcart) return 0; // mise à l'écart, pas de pénalité en plus
  return reglages.penalites[nbMois] || 0;
}

/**
 * Les mesures sont-elles applicables à cette date, pour cette association ?
 *
 * @param {string} [jour] jour de référence, AAAA-MM-JJ
 * @param {object} [bd] connexion de l'association ; sans elle, date d'assemblée
 */
function mesuresApplicables(jour = aujourdhui(), bd = undefined) {
  return String(jour) >= dateEffetMesures(bd);
}

/**
 * Le mois [mois] est-il encore dans les temps au jour [jour] ?
 *
 * LOT 8 — LE DÉFAUT CORRIGÉ ICI : le mois de référence était compté en arriéré
 * dès le 1ᵉʳ, alors que la fenêtre de versement court jusqu'au 5. Une
 * association créée le 2 du mois voyait donc tous ses membres en retard d'un
 * mois avant même d'avoir eu le droit de payer, et son premier écran proposait
 * des pénalités.
 *
 * Ne vaut que pour le mois EN COURS : un mois passé est en retard, quelle que
 * soit l'heure qu'il est. Au-delà de l'échéance, le mois en cours redevient un
 * mois dû comme les autres — c'est la règle du bureau depuis le LOT 4.
 *
 * @param {string} mois mois examiné, AAAA-MM
 * @param {string} jour jour de référence, AAAA-MM-JJ
 */
function moisEncoreDansLesTemps(mois, jour, reglages = REGLAGES_HISTORIQUES) {
  if (String(mois) !== String(jour).slice(0, 7)) return false;
  const echeance = `${mois}-${String(reglages.jourEcheance).padStart(2, '0')}`;
  // Comparaison lexicographique : le format AAAA-MM-JJ la rend chronologique.
  return String(jour) <= echeance;
}

/**
 * Mois d'adhésion d'un membre, au format AAAA-MM.
 *
 * Trois sources, dans cet ordre : la colonne « date_adhesion », le mois de
 * création de la fiche, puis le mois courant. La cascade évite qu'une fiche
 * ancienne sans date d'adhésion ne fasse remonter les arriérés à l'infini.
 */
function moisAdhesion(membre) {
  const adhesion = String(membre.date_adhesion || '').slice(0, 7);
  if (moisValide(adhesion)) return adhesion;

  const creation = String(membre.created_at || '').slice(0, 7);
  if (moisValide(creation)) return creation;

  return moisCourant();
}

/** Statut d'un membre, avec repli sur « actif » pour les fiches d'avant le LOT 4. */
function statutMembre(membre) {
  return membre.statut === 'ecarte' ? 'ecarte' : 'actif';
}

/**
 * Situation complète de tous les membres au regard d'un mois donné.
 *
 * Une seule lecture de la base sert les trois routes : chacune projette ensuite
 * ce dont elle a besoin. Les requêtes sont agrégées plutôt que jouées par
 * membre — l'écran Séance se recharge à chaque tirer-pour-rafraîchir, à
 * l'entrée du terrain, sur une connexion mobile.
 *
 * @param {object} bd connexion de l'association (requete.db)
 * @param {string} mois mois de référence, AAAA-MM
 * @param {string} [jour] jour de référence pour les suspensions, AAAA-MM-JJ
 * @returns {Promise<Array<object>>} un état par membre, trié par nom
 */
async function construireSituation(bd, mois, jour = aujourdhui()) {
  const reglages = reglagesDe(bd);

  const membres = await bd.lireToutes(
    `SELECT id, name, date_adhesion, contribution, statut, created_at
       FROM members
      ORDER BY name COLLATE NOCASE ASC`
  );

  // Cotisations validées : un mois réglé est un mois qui ne compte plus comme
  // dû. Le mois retenu est le MOIS DÛ (date_paiement), pas celui du versement.
  const reglees = await bd.lireToutes(
    `SELECT member_id,
            substr(date_paiement, 1, 7) AS mois,
            SUM(montant) AS montant,
            MAX(COALESCE(date_versement, date_validation, date_paiement)) AS versement
       FROM cotisations
      WHERE statut = 'validee'
      GROUP BY member_id, mois`
  );

  // Déclarations encore en attente du trésorier : elles ne mettent personne à
  // jour, mais elles expliquent pourquoi un membre ne peut pas fouler le
  // terrain — « déclaration en attente » n'est pas « rien versé ».
  const enAttente = await bd.lireToutes(
    `SELECT member_id, substr(date_paiement, 1, 7) AS mois
       FROM cotisations
      WHERE statut = 'en_attente'
      GROUP BY member_id, mois`
  );

  const sanctions = await bd.lireToutes(
    `SELECT member_id, type, statut, montant, date_fin
       FROM sanctions
      WHERE statut = 'due'`
  );

  // Pénalités de retard déjà prononcées, par mois de cotisation : c'est elles
  // qui portent l'idempotence des mesures.
  const penalitesParMois = await bd.lireToutes(
    `SELECT member_id, mois_concerne
       FROM sanctions
      WHERE type = 'penalite'
        AND statut <> 'annulee'
        AND mois_concerne IS NOT NULL`
  );

  const regleesParMembre = new Map();
  const versementsParMembre = new Map();
  for (const ligne of reglees) {
    if (!regleesParMembre.has(ligne.member_id)) regleesParMembre.set(ligne.member_id, new Map());
    regleesParMembre.get(ligne.member_id).set(ligne.mois, {
      montant: Number(ligne.montant) || 0,
      versement: ligne.versement || null,
    });

    // Dernier versement connu, tous mois confondus.
    const connu = versementsParMembre.get(ligne.member_id);
    if (ligne.versement && (!connu || ligne.versement > connu)) {
      versementsParMembre.set(ligne.member_id, ligne.versement);
    }
  }

  const attenteParMembre = new Map();
  for (const ligne of enAttente) {
    if (!attenteParMembre.has(ligne.member_id)) attenteParMembre.set(ligne.member_id, new Set());
    attenteParMembre.get(ligne.member_id).add(ligne.mois);
  }

  const sanctionsParMembre = new Map();
  for (const ligne of sanctions) {
    if (!sanctionsParMembre.has(ligne.member_id)) {
      sanctionsParMembre.set(ligne.member_id, { penalite_due: 0, suspendu: false, date_fin: null });
    }
    const entree = sanctionsParMembre.get(ligne.member_id);

    if (ligne.type === 'penalite') {
      entree.penalite_due += Number(ligne.montant) || 0;
      continue;
    }

    // Une suspension échue reste « due » en base : c'est la date qui fait foi.
    if (ligne.type === 'suspension' && ligne.date_fin && ligne.date_fin >= jour) {
      entree.suspendu = true;
      // Suspensions multiples : on retient le terme le plus lointain.
      if (!entree.date_fin || ligne.date_fin > entree.date_fin) entree.date_fin = ligne.date_fin;
    }
  }

  const penalisesParMembre = new Map();
  for (const ligne of penalitesParMois) {
    if (!penalisesParMembre.has(ligne.member_id)) penalisesParMembre.set(ligne.member_id, new Set());
    penalisesParMembre.get(ligne.member_id).add(ligne.mois_concerne);
  }

  return membres.map((membre) => {
    const adhesion = moisAdhesion(membre);
    const payes = regleesParMembre.get(membre.id) || new Map();
    const attentes = attenteParMembre.get(membre.id) || new Set();
    const sanction = sanctionsParMembre.get(membre.id) || {
      penalite_due: 0,
      suspendu: false,
      date_fin: null,
    };

    // Adhésion postérieure au mois demandé : le membre n'était pas encore là,
    // il ne doit rien et n'a rien à régulariser.
    const pasEncoreAdherent = ecartMois(adhesion, mois) < 0;

    // Un mois est dû s'il est postérieur ou égal au mois d'adhésion, antérieur
    // ou égal au mois demandé, et sans cotisation validée.
    //
    // LOT 8 — le mois en cours est retiré tant que la fenêtre de versement n'est
    // pas close : on ne doit pas encore ce qu'on a jusqu'au 5 pour régler. Sans
    // cela, une association créée le 2 du mois ouvrait sur des pénalités.
    const moisDus = pasEncoreAdherent
      ? []
      : listeMois(adhesion, mois).filter(
          (candidat) =>
            !payes.has(candidat) && !moisEncoreDansLesTemps(candidat, jour, reglages)
        );

    const cotisationDuMois = payes.get(mois) || null;
    const penalitesDues = Math.round(sanction.penalite_due);
    // Le montant attendu est celui de CE membre, pas un barème uniforme.
    const contribution = contributionDe(membre, reglages);
    const montantDu = moisDus.length * contribution;

    return {
      id: membre.id,
      name: membre.name,
      statut: statutMembre(membre),
      adhesion,
      date_adhesion: membre.date_adhesion || null,
      contribution,
      pas_encore_adherent: pasEncoreAdherent,
      mois_dus: moisDus,
      nb_mois: moisDus.length,
      montant_du: montantDu,
      penalites_dues: penalitesDues,
      total_du: montantDu + penalitesDues,
      dernier_versement: versementsParMembre.get(membre.id)
        ? String(versementsParMembre.get(membre.id)).slice(0, 10)
        : null,
      cotisation_mois_validee: cotisationDuMois !== null,
      montant_verse_mois: cotisationDuMois ? Math.round(cotisationDuMois.montant) : 0,
      date_versement_mois: cotisationDuMois
        ? String(cotisationDuMois.versement || '').slice(0, 10) || null
        : null,
      declaration_en_attente: attentes.has(mois),
      suspendu: sanction.suspendu,
      date_fin_suspension: sanction.date_fin,
      deja_penalise: (penalisesParMembre.get(membre.id) || new Set()).has(mois),
    };
  });
}

/**
 * Motif d'inéligibilité d'un membre à une séance, ou null s'il peut jouer.
 *
 * L'ORDRE COMPTE, et le premier motif rencontré l'emporte :
 *
 *   a. suspension active (terme non échu) → « suspendu jusqu'au JJ/MM »
 *   b. membre mis à l'écart               → « mis à l'écart »
 *   c. cotisation du mois validée         → ÉLIGIBLE
 *   d. déclaration en attente             → « déclaration en attente de validation »
 *   e. adhésion postérieure au mois       → « adhésion à partir de … »
 *   f. sinon                              → « cotisation de <mois> non versée »
 *
 * Une suspension PRIME sur une cotisation à jour : un membre suspendu qui a payé
 * ne joue pas pour autant. À l'inverse, les pénalités dues n'entrent pas dans ce
 * calcul — elles sont signalées, jamais bloquantes.
 *
 * Vit ici plutôt que dans la route : /api/seance la sert, et /api/stats compte
 * les éligibles du jour pour le raccourci de l'écran d'accueil. Deux copies de
 * cette cascade auraient fini par ne plus dire la même chose.
 *
 * @param {object} membre état issu de construireSituation
 * @param {string} mois mois de la séance, AAAA-MM
 * @returns {string|null} motif, ou null si le membre peut jouer
 */
function motifInegibilite(membre, mois) {
  if (membre.suspendu) {
    const terme = jourCourt(membre.date_fin_suspension);
    return terme ? `suspendu jusqu\u2019au ${terme}` : 'suspendu';
  }

  if (membre.statut === 'ecarte') return 'mis \u00e0 l\u2019\u00e9cart';
  if (membre.cotisation_mois_validee) return null;
  if (membre.declaration_en_attente) return 'd\u00e9claration en attente de validation';
  if (membre.pas_encore_adherent) {
    return `adh\u00e9sion \u00e0 partir de ${moisAnneeEnLettres(membre.adhesion)}`;
  }

  return `cotisation de ${moisEnLettres(mois)} non vers\u00e9e`;
}

/**
 * Répartit une situation entre les trois listes de mesures du mois.
 *
 * Les membres DÉJÀ ÉCARTÉS ne sont proposés à rien : ils ne figurent que dans
 * les compteurs. Un membre à trois mois ou plus n'apparaît jamais parmi ceux à
 * pénaliser — la mise à l'écart remplace la pénalité, elle ne s'y ajoute pas.
 *
 * Renvoie les entrées brutes de la situation : /api/mesures les met en forme
 * pour l'écran, /api/stats n'en compte que les longueurs.
 *
 * @param {Array<object>} situation issue de construireSituation
 */
function classerMesures(situation, reglages = REGLAGES_HISTORIQUES) {
  const seuil = reglages.seuilEcart;
  const actifs = situation.filter((membre) => membre.statut === 'actif');

  return {
    a_penaliser: actifs.filter(
      (membre) => membre.nb_mois > 0 && membre.nb_mois < seuil && !membre.deja_penalise
    ),
    a_ecarter: actifs.filter((membre) => membre.nb_mois >= seuil),
    peuvent_jouer: actifs.filter((membre) => membre.nb_mois === 0),
    ecartes_deja: situation.filter((membre) => membre.statut === 'ecarte').length,
    // Déjà pénalisés pour CE mois : hors des propositions, mais le bureau doit
    // savoir qu'ils ont été traités, sans quoi la liste paraît trop courte.
    penalises_deja: actifs.filter(
      (membre) => membre.deja_penalise && membre.nb_mois > 0 && membre.nb_mois < seuil
    ).length,
  };
}

module.exports = {
  COTISATION_MENSUELLE,
  CONTRIBUTION_MAX,
  REGLAGES_HISTORIQUES,
  reglagesDe,
  contributionDe,
  PENALITES,
  SEUIL_ECART,
  JOUR_OUVERTURE,
  JOUR_ECHEANCE,
  DATE_EFFET_MESURES,
  dateEffetMesures,
  aujourdhui,
  moisCourant,
  moisValide,
  jourValide,
  moisDecale,
  ecartMois,
  listeMois,
  moisEnLettres,
  moisAnneeEnLettres,
  jourCourt,
  prochaineSeance,
  samediDeLaSemaine,
  fenetreVersement,
  dansLesDelais,
  penaliteProposee,
  mesuresApplicables,
  moisEncoreDansLesTemps,
  moisAdhesion,
  statutMembre,
  construireSituation,
  motifInegibilite,
  classerMesures,
};
