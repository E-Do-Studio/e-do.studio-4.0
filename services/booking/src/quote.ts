// Devis recalculé côté serveur avec le moteur du site (même module que le
// tunnel et que l'ancienne fonction create-booking) : le total envoyé par le
// navigateur n'est jamais cru.
import { randomBytes } from 'node:crypto';
import {
  type CreateBookingInput,
  computePriceBreakdown,
  EQUIPE,
  firstSessionOutsideHours,
  type QuoteLabels,
  type SlotState,
} from '../../../src/lib/booking-engine.ts';

export type { CreateBookingInput };

export interface QuoteResult {
  rows: { lbl: string; amt: number; onReq?: boolean; estimate?: boolean }[];
  total: number;
}
export { firstSessionOutsideHours };

// Le moteur est sans i18n : ces libellés ne servent qu'aux lignes persistées
// du devis, reprises telles quelles de create-booking.
const LABELS: QuoteLabels = {
  cyclo5h: 'Cyclorama · 5h',
  cyclo10h: 'Cyclorama · 10h',
  cyclo10hEditorial: 'Cyclorama · 10h éditorial',
  cycloPaint: 'Peinture fraîche du cyclo',
  electricity: 'Électricité additionnelle',
  studioVisit: 'Visite du studio',
  halfDay: 'Demi-journée',
  fullDayWithHours: (count: number) =>
    count > 1 ? 'journées (8h)' : 'journée (8h)',
  proRataDay: 'au prorata',
  postProduction: 'Post-production',
  images: 'images',
  videoEditing: 'Montage vidéo',
  onRequest: 'Sur demande',
};

const REF_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function generateReference(prefix: string): string {
  let code = '';
  for (const b of randomBytes(6)) code += REF_CHARS[b % REF_CHARS.length];
  return prefix + code;
}

export function referencePrefix(mode: CreateBookingInput['mode']): string {
  return mode === 'quote' ? 'EDO-Q-' : mode === 'booking' ? 'EDO-R-' : 'EDO-';
}

export const dateToIso = (d: { y: number; m: number; d: number }) =>
  `${d.y}-${String(d.m + 1).padStart(2, '0')}-${String(d.d).padStart(2, '0')}`;

export function recomputeQuote(input: CreateBookingInput) {
  const slots: Record<string, SlotState> = {};
  const slotIds: string[] = [];
  input.sessions.forEach((s, i) => {
    const id = `${s.plateauKey}#${i}`;
    slotIds.push(id);
    slots[id] = {
      plateauKey: s.plateauKey,
      slotType: s.slotType,
      hours: s.hours,
      cycloMode: s.cycloMode,
      // Les extras ne transitent pas par le tunnel : leur valeur neutre
      // empêche qu'un client les injecte.
      paint: false,
      kwh: 0,
      team: {},
      postprod: { enabled: s.postprodEnabled, video: s.postprodVideo },
      date: s.date,
      arrivalHour: s.arrivalHour ?? undefined,
    } as SlotState;
  });
  return computePriceBreakdown({
    plateau: input.sessions[0]?.plateauKey ?? null,
    slotIds,
    slots,
    lang: 'fr',
    labels: LABELS,
  });
}

// ─── Demande simplifiée (site 5.0) ─────────────────────────────────────────
//
// Le site 5.0 allège le tunnel : un nom en un seul champ, un téléphone, une
// société, un message ; plusieurs machines, une durée par machine, une seule
// date sans heure d'arrivée, un technicien pour toute la demande et la
// post-production en oui / non. Un SIREN facultatif ; pas d'adresse de
// facturation ni de CGV : le studio les recueille en confirmant.
//
// Elle est traduite ici dans l'entrée du tunnel complet, puis passe par le
// même chemin (createWebsiteBooking) : même table, même devis recalculé, même
// file d'agenda et d'e-mails.
//
// Avec une date, chaque machine porte son heure d'arrivée : c'est une
// réservation (EDO-R-, en attente) qui retient ses créneaux, refusée en 409
// `slot_taken` si l'un chevauche une autre réservation, un blocage du studio
// ou un jour fermé — la même garde que le tunnel complet. Sans date, c'est une
// demande (EDO-, brouillon) qui ne retient rien : le studio fixe tout en
// confirmant.

export const SIMPLE_PLATEAUX = ['live', 'eclipse', 'horizontal', 'vertical', 'cyclorama'] as const;
export type SimplePlateau = (typeof SIMPLE_PLATEAUX)[number];

/** Durées proposées par le site, et leur traduction en créneau du moteur. */
export const SIMPLE_DURATIONS = {
  hour: { slotType: 'hour', hours: 1, cycloMode: null },
  halfDay: { slotType: 'half', hours: 4, cycloMode: null },
  day: { slotType: 'full', hours: 8, cycloMode: null },
  h5: { slotType: 'half', hours: 5, cycloMode: 'halfH' },
  h10: { slotType: 'full', hours: 10, cycloMode: 'fullH' },
} as const;
export type SimpleDuration = keyof typeof SIMPLE_DURATIONS;

/** Le cyclorama se loue en 5 h ou 10 h, les machines à l'heure, demi-journée ou journée. */
export function durationFits(plateau: SimplePlateau, duration: SimpleDuration): boolean {
  const cyclo = duration === 'h5' || duration === 'h10';
  return plateau === 'cyclorama' ? cyclo : !cyclo;
}

/** Technicien de la demande : une prise en main d'1 h, ou toute la journée (8 h). */
export const TECHNICIAN_HOURS = { none: 0, hour: 1, fullDay: 8 } as const;
export type TechnicianChoice = keyof typeof TECHNICIAN_HOURS;

export interface SimpleBookingInput {
  contact: {
    name: string;
    email: string;
    phone: string;
    company: string;
    /** Chiffres seuls, ou '' : facultatif. Absent d'un site plus ancien. */
    siren?: string;
    message: string;
  };
  /** `arrivalHour` : heure pleine, requise avec une date, absente sans. */
  machines: { plateauKey: SimplePlateau; duration: SimpleDuration; arrivalHour?: number | null }[];
  /** AAAA-MM-JJ, ou null : date à définir avec le studio. */
  date: string | null;
  technician: TechnicianChoice;
  postProduction: boolean;
  /** Estimation affichée par le site, comparée au devis recalculé. */
  total?: number;
}

/** « Camille Durand » → prénom Camille, nom Durand ; un seul mot → nom. */
export function splitName(name: string): { prenom: string; nom: string } {
  const [first, ...rest] = name.trim().split(/\s+/);
  return rest.length > 0 ? { prenom: first, nom: rest.join(' ') } : { prenom: '', nom: first ?? '' };
}

const isoToYmd = (iso: string) => {
  const [y, m, d] = iso.split('-').map(Number);
  return { y, m: m - 1, d };
};

export function fromSimpleBooking(input: SimpleBookingInput): CreateBookingInput {
  const date = input.date ? isoToYmd(input.date) : null;
  const timed = date !== null && input.machines.every((m) => m.arrivalHour != null);
  return {
    mode: timed ? 'booking' : 'request',
    contact: {
      ...splitName(input.contact.name),
      email: input.contact.email,
      tel: input.contact.phone,
      societe: input.contact.company,
      siren: input.contact.siren ?? '',
      adresseFacturation: '',
      marque: '',
      autresInfos: input.contact.message,
    },
    projectType: null,
    urgency: null,
    sessions: input.machines.map((m) => ({
      plateauKey: m.plateauKey,
      ...SIMPLE_DURATIONS[m.duration],
      date,
      arrivalHour: timed ? (m.arrivalHour ?? null) : null,
      productType: null,
      method: null,
      submethod: null,
      media: [],
      views: [],
      viewsCount: 0,
      quantity: 0,
      postprodEnabled: input.postProduction,
      postprodVideo: false,
    })),
    quote: { rows: [], total: input.total ?? 0 },
    preferredDate: date,
    arrivalHour: timed ? (input.machines[0]?.arrivalHour ?? null) : null,
  };
}

const OPERATOR_RATE = EQUIPE.find((e) => e.k === 'operateur')?.price ?? 67.5;

/**
 * Devis d'une demande simplifiée : celui du moteur, plus le technicien, qui
 * vaut pour toute la demande et non par machine (le moteur, lui, facture
 * l'équipe sur la durée de chaque créneau). La post-production, cochée une
 * fois sur le site, n'apparaît qu'une fois « sur demande ».
 */
export function simpleQuote(booking: CreateBookingInput, technician: TechnicianChoice): QuoteResult {
  const breakdown = recomputeQuote(booking);
  const seen = new Set<string>();
  const rows: QuoteResult['rows'] = breakdown.rows
    .filter((r) => {
      if (!r.onReq || r.amt !== 0) return true;
      if (seen.has(r.lbl)) return false;
      seen.add(r.lbl);
      return true;
    })
    .map(({ lbl, amt, onReq, estimate }) => ({
      lbl,
      amt,
      ...(onReq ? { onReq } : {}),
      ...(estimate ? { estimate } : {}),
    }));
  const hours = TECHNICIAN_HOURS[technician];
  if (hours > 0) {
    rows.push({
      lbl: hours === 1 ? 'Technicien · 1h' : `Technicien · journée (${hours}h)`,
      amt: +(OPERATOR_RATE * hours).toFixed(2),
    });
  }
  const total = +rows.reduce((sum, r) => sum + r.amt, 0).toFixed(2);
  return { rows, total };
}
