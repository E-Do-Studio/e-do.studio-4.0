// E-mails : envoi Resend et travaux qui les composent.
//
// Un travail = un e-mail, envoyé avec une clé d'idempotence Resend dérivée du
// travail : une reprise après une coupure ne double jamais l'envoi.
import {
  type ClientTemplate,
  renderClientEmail,
  renderContactClientEmail,
  renderContactStudioEmail,
  renderReminderEmail,
  renderStudioEmail,
} from './email-templates.ts';
import type { ReminderPayload } from './reminders.ts';
import {
  BOOK_PLATEAUX,
  rentalHoursFor,
  type SlotState,
} from '../../../src/lib/booking-engine.ts';
import type { Alert } from './alerts.ts';
import { loadBundle, registryFor, type EmailPayload } from './bookings.ts';
import type { Db } from './db.ts';
import { buildClientIcs, type IcsEntry, type IcsMethod } from './ics.ts';
import type { BookingBundle, CalendarEntry, Session } from './types.ts';

export interface Attachment {
  filename: string;
  content: string;
  contentType: string;
}

export interface OutgoingEmail {
  to: string;
  subject: string;
  html: string;
  replyTo?: string;
  attachments?: Attachment[];
  idempotencyKey?: string;
}

export interface Mailer {
  send(email: OutgoingEmail): Promise<void>;
}

/**
 * Ne laisse passer que les destinataires listés (instance de test). Un envoi
 * refusé ne part pas et réussit quand même, pour ne pas faire retenter la file.
 */
export function allowlistMailer(
  inner: Mailer,
  allowlist: string[],
  log?: (msg: string, extra?: Record<string, unknown>) => void,
): Mailer {
  if (allowlist.length === 0) return inner;
  const allowed = new Set(allowlist.map((a) => a.toLowerCase()));
  return {
    async send(email) {
      if (!allowed.has(email.to.trim().toLowerCase())) {
        log?.('e-mail retenu : destinataire hors liste blanche', { subject: email.subject });
        return;
      }
      await inner.send(email);
    },
  };
}

export function createResendMailer(
  apiKey: string,
  from: string,
  fetchImpl: typeof fetch = fetch,
): Mailer {
  return {
    async send(email) {
      const res = await fetchImpl('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          ...(email.idempotencyKey
            ? { 'Idempotency-Key': email.idempotencyKey }
            : {}),
        },
        body: JSON.stringify({
          from,
          to: [email.to],
          subject: email.subject,
          html: email.html,
          reply_to: email.replyTo,
          attachments: email.attachments?.map((a) => ({
            filename: a.filename,
            content: Buffer.from(a.content, 'utf8').toString('base64'),
            content_type: a.contentType,
          })),
        }),
        signal: AbortSignal.timeout(20_000),
      });
      if (!res.ok) {
        throw new Error(`Resend ${res.status} : ${(await res.text()).slice(0, 500)}`);
      }
    },
  };
}

const esc = (v: unknown) =>
  String(v ?? '').replace(
    /[&<>"]/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] as string,
  );

/** URL publique du service : images des e-mails, flux .ics du bouton. */
export const DEFAULT_PUBLIC_URL = 'https://booking.e-do.studio';

/** Objets des copies au studio, inchangés : des règles de tri en dépendent. */
const STUDIO_SUBJECT: Record<Exclude<ClientTemplate, 'created'>, string> = {
  confirmed: 'Réservation confirmée',
  rescheduled: 'Réservation reportée',
  cancelled: 'Réservation annulée',
  updated: 'Mise à jour de votre réservation',
};

// Les instantanés importés (lignes libérées, format etouch #1526) ne portent
// que l'horaire : le reste reprend les valeurs neutres d'une ligne.
function sessionFromSnapshot(snapshot: Partial<Session>): Session {
  return {
    slot_type: 'hour',
    hours: null,
    session_date: null,
    arrival_hour: null,
    arrival_minute: null,
    cyclo_mode: null,
    product_type: null,
    method: null,
    submethod: null,
    media: [],
    views: [],
    views_count: 0,
    quantity: 1,
    postprod_enabled: false,
    postprod_video: false,
    created_at: '',
    blocks_slot: false,
    ...snapshot,
  } as Session;
}

function icsAttachment(
  method: IcsMethod,
  bundle: BookingBundle,
  entries: CalendarEntry[],
  organizerEmail: string,
  now: Date,
): { attachment: Attachment; entries: IcsEntry[] } | null {
  const icsEntries: IcsEntry[] = [];
  for (const e of entries) {
    const session =
      bundle.sessions.find((s) => s.id === e.session_id) ??
      (e.snapshot ? sessionFromSnapshot(e.snapshot) : null);
    if (session) icsEntries.push({ uid: e.uid, sequence: e.sequence, session });
  }
  const ics = buildClientIcs({
    method,
    booking: bundle.booking,
    entries: icsEntries,
    quoteRows: bundle.quote?.rows ?? [],
    quoteTotal: bundle.quote?.total ?? null,
    organizerEmail,
    now,
  });
  if (!ics) return null;
  return {
    entries: icsEntries,
    attachment: {
      filename:
        method === 'CANCEL'
          ? `${bundle.booking.reference}-annulation.ics`
          : `${bundle.booking.reference}.ics`,
      content: ics,
      contentType: `text/calendar; charset=utf-8; method=${method}`,
    },
  };
}

/** L'e-mail au client, avec ses .ics (invitation et/ou annulation). */
export async function sendClientEmail(
  db: Db,
  mailer: Mailer,
  studioEmail: string,
  payload: EmailPayload,
  job: { id: number; created_at: string },
  publicUrl: string = DEFAULT_PUBLIC_URL,
): Promise<void> {
  const bundle = await loadBundle(db, payload.bookingId);
  if (!bundle) throw new Error(`réservation ${payload.bookingId} introuvable`);
  const registry = await registryFor(db, payload.bookingId);
  const pick = (uids: string[]) =>
    registry.filter((e) => uids.includes(e.uid));
  const cancelledAtClient = (e: CalendarEntry) =>
    e.client_method === 'CANCEL' && (e.client_sequence ?? -1) >= e.sequence;
  // DTSTAMP figé sur le travail : une reprise renvoie exactement le même
  // contenu, ce que la clé d'idempotence de Resend exige.
  const stamp = new Date(job.created_at);

  // Une invitation en retard (reprise après une panne) ne doit pas faire
  // revivre chez le client ce qui a été annulé entre-temps.
  const toRequest =
    bundle.booking.status === 'cancelled'
      ? []
      : pick(payload.requestUids).filter(
          (e) =>
            bundle.sessions.some((s) => s.id === e.session_id) &&
            !cancelledAtClient(e),
        );
  const request = icsAttachment('REQUEST', bundle, toRequest, studioEmail, stamp);
  // Une annulation déjà envoyée pour ce SEQUENCE ne se renvoie pas.
  const toCancel = pick(payload.cancelUids).filter((e) => !cancelledAtClient(e));
  const cancel = icsAttachment('CANCEL', bundle, toCancel, studioEmail, stamp);
  const attachments = [request?.attachment, cancel?.attachment].filter(
    (a): a is Attachment => a != null,
  );

  const { subject, html } = renderClientEmail(
    payload.template,
    bundle,
    { publicUrl },
    payload.message ?? null,
  );

  await mailer.send({
    to: bundle.booking.client_email,
    subject,
    html,
    replyTo: studioEmail,
    attachments,
    idempotencyKey: `job-${job.id}`,
  });

  for (const [method, part] of [
    ['REQUEST', request],
    ['CANCEL', cancel],
  ] as const) {
    for (const e of part?.entries ?? []) {
      await db.query(
        `UPDATE calendar_events SET client_sequence = $2, client_method = $3, updated_at = now()
         WHERE uid = $1`,
        [e.uid, e.sequence, method],
      );
    }
  }
}

export async function sendStudioEmail(
  db: Db,
  mailer: Mailer,
  studioEmail: string,
  payload: EmailPayload,
  jobId: number,
  publicUrl: string = DEFAULT_PUBLIC_URL,
): Promise<void> {
  const bundle = await loadBundle(db, payload.bookingId);
  if (!bundle) throw new Error(`réservation ${payload.bookingId} introuvable`);
  const b = bundle.booking;
  const subject =
    payload.template === 'created'
      ? `Nouvelle réservation ${b.reference}, ${b.client_name}`
      : `${STUDIO_SUBJECT[payload.template]}\u202f: ${b.reference}`;
  const { html } = renderStudioEmail(
    payload.template,
    bundle,
    { publicUrl },
    subject,
    payload.message ?? null,
  );
  await mailer.send({
    to: studioEmail,
    subject,
    html,
    replyTo: b.client_email,
    idempotencyKey: `job-${jobId}`,
  });
}

/**
 * Le rappel de la veille. Relu au moment d'envoyer : une réservation annulée,
 * redevenue en attente ou déplacée entre-temps ne reçoit rien.
 */
export async function sendReminderEmail(
  db: Db,
  mailer: Mailer,
  studioEmail: string,
  payload: ReminderPayload,
  jobId: number,
  publicUrl: string = DEFAULT_PUBLIC_URL,
): Promise<'sent' | 'skipped'> {
  const bundle = await loadBundle(db, payload.bookingId);
  if (!bundle || bundle.booking.status !== 'confirmed') return 'skipped';
  const onDate = bundle.sessions.some(
    (s) => (s.session_date ?? bundle.booking.preferred_date) === payload.date && s.arrival_hour != null,
  );
  if (!onDate) return 'skipped';
  const { subject, html } = renderReminderEmail(bundle, payload.date, { publicUrl });
  await mailer.send({
    to: bundle.booking.client_email,
    subject,
    html,
    replyTo: studioEmail,
    idempotencyKey: `job-${jobId}`,
  });
  return 'sent';
}

/** Un e-mail du formulaire de contact : accusé au visiteur, ou copie au studio. */
export async function sendContactEmail(
  mailer: Mailer,
  studioEmail: string,
  payload: {
    recipient: 'client' | 'studio';
    nom: string;
    email: string;
    telephone: string;
    societe: string;
    message: string;
  },
  jobId: number,
  publicUrl: string = DEFAULT_PUBLIC_URL,
): Promise<void> {
  const ctx = { publicUrl };
  if (payload.recipient === 'client') {
    const { subject, html } = renderContactClientEmail(payload, ctx);
    await mailer.send({
      to: payload.email,
      subject,
      html,
      replyTo: studioEmail,
      idempotencyKey: `job-${jobId}`,
    });
    return;
  }
  const { subject, html } = renderContactStudioEmail(payload, ctx);
  await mailer.send({
    to: studioEmail,
    subject,
    html,
    replyTo: payload.email,
    idempotencyKey: `job-${jobId}`,
  });
}

// ─── Alertes ───────────────────────────────────────────────────────────────

const SEVERITY_LABEL = { info: 'Info', warning: 'Attention', critical: 'Urgent' };

function alertBlock(a: Alert): string {
  return `<div style="margin:0 0 16px;padding:12px 14px;border-left:3px solid ${
    a.severity === 'critical' ? '#c0392b' : a.severity === 'warning' ? '#E2641A' : '#888'
  };background:#fafafa">
    <p style="margin:0 0 6px"><strong>${esc(SEVERITY_LABEL[a.severity])} : ${esc(a.subject)}</strong></p>
    <p style="margin:0 0 6px;white-space:pre-wrap">${esc(a.body)}</p>
    <p style="margin:0;color:#888;font-size:12px">Vu ${a.occurrences} fois depuis le ${esc(
      new Date(a.first_seen_at).toLocaleString('fr-FR', { timeZone: 'Europe/Paris' }),
    )}</p>
  </div>`;
}

const wrap = (title: string, inner: string) =>
  `<div style="font-family:system-ui,sans-serif;font-size:14px;line-height:1.5;color:#111;max-width:640px">
    <p style="margin:0 0 16px;font-size:16px"><strong>${esc(title)}</strong></p>${inner}
    <p style="margin:16px 0 0;color:#888;font-size:12px">Service de réservation e-do. État détaillé : GET /v1/admin/status.</p>
  </div>`;

export function renderAlertEmail(alerts: Alert[]): { subject: string; html: string } {
  const worst = alerts.some((a) => a.severity === 'critical') ? '🚨' : '⚠️';
  const subject =
    alerts.length === 1
      ? `${worst} ${alerts[0].subject}`
      : `${worst} ${alerts.length} alertes réservations`;
  return { subject, html: wrap(subject, alerts.map(alertBlock).join('')) };
}

/** Alerte d'un échec du tunnel côté navigateur : rien n'existe en base. */
interface FailedSession {
  plateauKey: string;
  date: { y: number; m: number; d: number } | null;
  arrivalHour: number | null;
  slotType: string | null;
  hours: number;
  cycloMode: string | null;
}

// Une ligne par créneau demandé. Sans elle, le 24/11, le studio savait qui
// rappeler mais pas pour quel jour : la date n'était nulle part.
function failedSessionLine(s: FailedSession): string {
  const plateau = BOOK_PLATEAUX.find((p) => p.k === s.plateauKey);
  const day = s.date
    ? `le ${String(s.date.d).padStart(2, '0')}/${String(s.date.m + 1).padStart(2, '0')}/${s.date.y}`
    : 'date non choisie';
  const arrival = s.arrivalHour != null ? `, arrivée à ${s.arrivalHour}h` : '';
  const hours = rentalHoursFor(s as SlotState, plateau);
  return `- ${plateau?.fr ?? s.plateauKey}, ${day}${arrival}, ${hours}h de location`;
}

export function renderTunnelFailure(input: {
  error: string;
  mode: string;
  contactName?: string;
  contactEmail?: string;
  contactPhone?: string;
  pageUrl?: string;
  sessions?: FailedSession[];
  total?: number;
}): string {
  const contact = [input.contactName, input.contactEmail, input.contactPhone]
    .filter(Boolean)
    .join(' — ');
  const sessions = input.sessions?.length
    ? `\nCréneaux demandés :\n${input.sessions.map(failedSessionLine).join('\n')}`
    : '';
  const total = input.total != null ? `\nDevis affiché : ${input.total} € HT` : '';
  return `Le tunnel a rendu une erreur au client, aucune réservation n'a été créée.
Erreur : ${input.error}
Mode : ${input.mode}
Page : ${input.pageUrl ?? 'inconnue'}${sessions}${total}
${contact ? `Client à rappeler : ${contact}` : "Le client n'avait pas encore laissé ses coordonnées."}`;
}
