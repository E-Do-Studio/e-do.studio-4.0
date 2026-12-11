import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { cors } from 'hono/cors';
import { secureHeaders } from 'hono/secure-headers';
import { z } from 'zod';
import { isValidSiren } from '../../../src/lib/booking-engine.ts';
import { raiseAlert } from './alerts.ts';
import {
  type Actor,
  appendHistory,
  availability,
  cancelBooking,
  confirmBooking,
  createStudioBooking,
  createWebsiteBooking,
  DomainError,
  findIdByReference,
  historyFor,
  LIST_ORDERS,
  listBookings,
  loadBundle,
  notifyBooking,
  registryFor,
  removeSessions,
  requestResync,
  rescheduleBooking,
  setBlockedDate,
} from './bookings.ts';
import { deleteSlotBlock, listSlotBlocks, putSlotBlock } from './blocks.ts';
import { registryErrors } from './calendar-sync.ts';
import { type Db, pgCode } from './db.ts';
import { handleChat } from './chat/chat.ts';
import { invalidateKnowledge } from './chat/knowledge.ts';
import { handleContact } from './contact/contact.ts';
import { bookingFeed, studioFeed } from './ical-feed.ts';
import { EMAIL_ASSETS } from './email-templates.ts';
import { renderTunnelFailure } from './mailer.ts';
import { captureServer, scrubbed, trackService } from './posthog.ts';
import { hashIp, rateLimit } from './rate-limit.ts';
import { enqueue } from './queue.ts';
import {
  type CreateBookingInput,
  durationFits,
  fromSimpleBooking,
  type QuoteResult,
  SIMPLE_DURATIONS,
  SIMPLE_PLATEAUX,
  type SimpleBookingInput,
  simpleQuote,
  TECHNICIAN_HOURS,
} from './quote.ts';

export interface AppDeps {
  db: Db;
  apiKeys: Map<string, string>;
  allowedOrigins: string[];
  /** localhost et réseau privé : le développement seulement. */
  allowLocalOrigins?: boolean;
  studioEmail?: string;
  geminiKey?: string;
  zaiKey?: string;
  turnstileSecret?: string;
  /** Dossier des images des e-mails (symbole, photos des plateaux). */
  emailAssetsDir?: string;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
}

type Env = { Variables: { caller: string } };

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const uuid = z.string().uuid();
const hour = z.number().int().min(0).max(23);
const minute = z.number().int().min(0).max(59);

const ymd = z.object({ y: z.number().int(), m: z.number().int(), d: z.number().int() });

// Identifiant du blocage chez l'appelant (un cuid côté etouch).
const blockId = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/);

const slotBlockSchema = z.object({
  reason: z.string().min(1).max(40),
  note: z.string().max(500).nullish(),
  actor: z.string().max(200).nullish(),
  lines: z
    .array(
      z
        .object({
          plateauKey: z.string().min(1).max(60).nullable(),
          date: isoDate,
          fromMinute: z.number().int().min(0).max(1439).default(0),
          toMinute: z.number().int().min(1).max(1440).default(1440),
        })
        .refine((line) => line.toMinute > line.fromMinute, {
          message: 'toMinute doit suivre fromMinute',
        }),
    )
    .min(1)
    .max(400),
});

const websiteBookingSchema = z.object({
  mode: z.enum(['quote', 'booking', 'request']),
  contact: z.object({
    nom: z.string().max(100).default(''),
    prenom: z.string().max(100).default(''),
    email: z.string().trim().max(254).regex(/^[^@\s]+@[^@\s]+\.[^@\s]+$/),
    tel: z.string().max(40).default(''),
    societe: z.string().max(160).default(''),
    siren: z.string().max(40).default(''),
    adresseFacturation: z.string().max(400).default(''),
    marque: z.string().max(160).default(''),
    autresInfos: z.string().max(4000).default(''),
  }),
  projectType: z.string().max(100).nullable().default(null),
  urgency: z.string().max(100).nullable().default(null),
  sessions: z
    .array(
      z.object({
        plateauKey: z.string().min(1).max(60),
        slotType: z.string().max(30).nullable(),
        hours: z.number().min(0).max(240),
        date: ymd.nullable(),
        arrivalHour: hour.nullable(),
        cycloMode: z.string().max(30).nullable(),
        productType: z.string().max(100).nullable(),
        method: z.string().max(100).nullable(),
        submethod: z.string().max(100).nullable(),
        media: z.array(z.string().max(60)).max(20),
        views: z.array(z.string().max(60)).max(20),
        viewsCount: z.number().int().min(0).max(1000),
        quantity: z.number().int().min(0).max(100000),
        postprodEnabled: z.boolean(),
        postprodVideo: z.boolean(),
      }),
    )
    .min(1)
    .max(20),
  quote: z
    .object({ rows: z.array(z.unknown()).default([]), total: z.number().default(0) })
    .default({ rows: [], total: 0 }),
  preferredDate: ymd.nullable().default(null),
  arrivalHour: hour.nullable().default(null),
});

// Demande simplifiée du site 5.0 : voir `fromSimpleBooking` (quote.ts).
const PHONE = /^[+\d][\d\s().-]{5,39}$/;
const simpleBookingSchema = z
  .object({
    contact: z.object({
      name: z.string().trim().min(1).max(200),
      email: z.string().trim().max(254).regex(/^[^@\s]+@[^@\s]+\.[^@\s]+$/),
      phone: z.string().trim().regex(PHONE),
      company: z.string().trim().min(1).max(160),
      // Facultatif ; s'il est donné, un SIREN ou SIRET valide, sans espaces.
      siren: z
        .string()
        .max(40)
        .transform((v) => v.replace(/[\s.]/g, ''))
        .refine((v) => v === '' || isValidSiren(v), 'SIREN invalide')
        .default(''),
      message: z.string().trim().max(4000).default(''),
    }),
    machines: z
      .array(
        z.object({
          plateauKey: z.enum(SIMPLE_PLATEAUX),
          duration: z.enum(Object.keys(SIMPLE_DURATIONS) as [keyof typeof SIMPLE_DURATIONS]),
          arrivalHour: hour.nullable().default(null),
        }),
      )
      .min(1)
      .max(SIMPLE_PLATEAUX.length),
    date: isoDate.nullable().default(null),
    technician: z.enum(Object.keys(TECHNICIAN_HOURS) as [keyof typeof TECHNICIAN_HOURS]),
    postProduction: z.boolean(),
    total: z.number().min(0).max(1_000_000).optional(),
  })
  .superRefine((input, ctx) => {
    const keys = input.machines.map((m) => m.plateauKey);
    if (new Set(keys).size !== keys.length) {
      ctx.addIssue({ code: 'custom', path: ['machines'], message: 'machine en double' });
    }
    input.machines.forEach((m, i) => {
      // Une date fixe une réservation : chaque machine dit à quelle heure.
      // Sans date, une heure ne voudrait rien dire.
      if (input.date && m.arrivalHour == null) {
        ctx.addIssue({ code: 'custom', path: ['machines', i, 'arrivalHour'], message: 'heure requise avec une date' });
      }
      if (!input.date && m.arrivalHour != null) {
        ctx.addIssue({ code: 'custom', path: ['machines', i, 'arrivalHour'], message: 'heure sans date' });
      }
      if (!durationFits(m.plateauKey, m.duration)) {
        ctx.addIssue({
          code: 'custom',
          path: ['machines', i, 'duration'],
          message: `durée ${m.duration} indisponible pour ${m.plateauKey}`,
        });
      }
    });
  });

/** Aujourd'hui à Paris, en AAAA-MM-JJ : la date du studio, pas celle du serveur. */
function parisToday(now = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Paris' }).format(now);
}

/** L'heure qu'il est à Paris (0–23). */
function parisHour(now = new Date()): number {
  return Number(
    new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Paris', hour: '2-digit', hourCycle: 'h23' }).format(now),
  );
}

/**
 * Une date réelle (pas un 31 février), pas passée, à moins de deux ans ; et
 * aujourd'hui, aucune heure d'arrivée déjà passée.
 */
function checkRequestDate(iso: string | null, arrivalHours: (number | null)[] = []): void {
  if (!iso) return;
  const [y, m, d] = iso.split('-').map(Number);
  const parsed = new Date(Date.UTC(y, m - 1, d));
  const real =
    parsed.getUTCFullYear() === y && parsed.getUTCMonth() === m - 1 && parsed.getUTCDate() === d;
  const today = parisToday();
  const [ty, tm, td] = today.split('-').map(Number);
  const limit = new Date(Date.UTC(ty + 2, tm - 1, td)).toISOString().slice(0, 10);
  if (!real || iso < today || iso > limit) {
    throw new DomainError(400, 'invalid_date', 'La date doit être aujourd’hui ou plus tard, à moins de deux ans.');
  }
  if (iso === today && arrivalHours.some((h) => h != null && h <= parisHour())) {
    throw new DomainError(400, 'invalid_date', 'Cette heure est déjà passée.');
  }
}

const failureSchema = z.object({
  error: z.string().max(2000),
  mode: z.string().max(60),
  contactName: z.string().max(200).optional(),
  contactEmail: z.string().max(254).optional(),
  contactPhone: z.string().max(40).optional(),
  pageUrl: z.string().max(500).optional(),
  sessions: z
    .array(
      z.object({
        plateauKey: z.string().max(60),
        date: z
          .object({ y: z.number().int(), m: z.number().int(), d: z.number().int() })
          .nullable(),
        arrivalHour: z.number().int().min(0).max(23).nullable(),
        slotType: z.string().max(20).nullable(),
        hours: z.number().min(0).max(240),
        cycloMode: z.string().max(20).nullable(),
      }),
    )
    .max(10)
    .optional(),
  total: z.number().min(0).max(1_000_000).optional(),
});

const studioBookingSchema = z.object({
  clientName: z.string().min(1).max(200),
  clientEmail: z.string().max(254),
  clientCompany: z.string().max(200).nullish(),
  clientPhone: z.string().max(40).nullish(),
  projectType: z.string().max(100).nullish(),
  urgency: z.string().max(100).nullish(),
  notes: z.string().max(4000).nullish(),
  totalEstimate: z.number().nullish(),
  preferredDate: isoDate.nullish(),
  arrivalHour: hour.nullish(),
  arrivalMinute: minute.nullish(),
  notifyClient: z.boolean().default(true),
  actor: z.string().max(200).nullish(),
  sessions: z
    .array(
      z.object({
        plateauKey: z.string().min(1).max(60),
        slotType: z.string().max(30),
        hours: z.number().min(0).max(240),
        sessionDate: isoDate.nullish(),
        arrivalHour: hour.nullish(),
        arrivalMinute: minute.nullish(),
        quantity: z.number().int().nullish(),
        productType: z.string().max(100).nullish(),
        method: z.string().max(100).nullish(),
        media: z.array(z.string().max(60)).nullish(),
        viewsCount: z.number().int().nullish(),
        postprodEnabled: z.boolean().nullish(),
        postprodVideo: z.boolean().nullish(),
      }),
    )
    .max(20),
});

const notifySchema = z.object({
  notifyClient: z.boolean().default(true),
  message: z.string().max(4000).nullish(),
  actor: z.string().max(200).nullish(),
});

const rescheduleSchema = notifySchema.extend({
  preferredDate: isoDate.nullish(),
  arrivalHour: hour.nullish(),
  arrivalMinute: minute.nullish(),
  sessions: z
    .array(
      z.object({
        id: uuid,
        sessionDate: isoDate,
        arrivalHour: hour.nullish(),
        arrivalMinute: minute.nullish(),
        slotType: z.string().max(30).nullish(),
        hours: z.number().min(0).max(240).nullish(),
      }),
    )
    .default([]),
});

const removeSessionsSchema = notifySchema.extend({
  sessionIds: z.array(uuid).min(1),
  // Retirer une machine n'écrit pas au client, sauf demande explicite.
  notifyClient: z.boolean().default(false),
});

const historySchema = z.object({
  action: z.string().min(1).max(60),
  sessionId: uuid.optional(),
  plateauKey: z.string().max(60).optional(),
  data: z.record(z.string(), z.unknown()).optional(),
  actor: z.string().max(200).nullish(),
});

// Traefik (Coolify) ajoute en fin de X-Forwarded-For l'adresse qui lui parle :
// c'est la seule valeur sûre, le début de la liste est écrit par le client. Un
// CDN placé devant changerait l'entrée à lire.
function clientIp(c: Context): string {
  const hops = (c.req.header('x-forwarded-for') ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return hops.at(-1) || c.req.header('x-real-ip') || 'unknown';
}

const sha256 = (v: string) => createHash('sha256').update(v).digest('base64');

function isLocalOrigin(origin: string): boolean {
  try {
    const host = new URL(origin).hostname;
    if (host === 'localhost' || host === '127.0.0.1' || host === '::1') return true;
    return /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host);
  } catch {
    return false;
  }
}

export function createApp(deps: AppDeps): Hono<Env> {
  const { db } = deps;
  const app = new Hono<Env>();
  const originAllowed = (origin: string) =>
    deps.allowedOrigins.includes(origin) || (!!deps.allowLocalOrigins && isLocalOrigin(origin));

  // Les images des e-mails s'affichent depuis une autre origine (Apple Mail,
  // webmails) : avec la politique `same-origin` par défaut, WebKit les bloque.
  // secureHeaders pose ses en-têtes après la route et écraserait la sienne.
  const headers = secureHeaders();
  const emailAssetHeaders = secureHeaders({ crossOriginResourcePolicy: 'cross-origin' });
  app.use('*', (c, next) =>
    c.req.path.startsWith('/email/') ? emailAssetHeaders(c, next) : headers(c, next),
  );

  // Une ligne par requête (méthode, route, statut, durée, appelant), sans
  // corps ni en-tête : de quoi retrouver n'importe quel appel dans PostHog Logs.
  app.use('*', async (c, next) => {
    const started = Date.now();
    await next();
    if (c.req.path === '/healthz') return;
    deps.log?.(`${c.req.method} ${c.req.routePath} ${c.res.status} ${Date.now() - started}ms`, {
      method: c.req.method,
      route: c.req.routePath,
      status: c.res.status,
      durationMs: Date.now() - started,
      caller: c.get('caller') ?? 'public',
    });
  });

  app.onError((err, c) => {
    if (err instanceof DomainError) {
      return c.json(
        { error: err.code, message: err.message, ...err.details },
        err.status,
      );
    }
    if (err instanceof z.ZodError) {
      return c.json({ error: 'invalid_payload', issues: err.issues }, 400);
    }
    if (err instanceof SyntaxError) {
      return c.json({ error: 'invalid_json' }, 400);
    }
    deps.log?.('erreur API', { path: c.req.path, error: String(err) });
    trackService('booking_api_error', {
      method: c.req.method,
      path: c.req.routePath,
      error: scrubbed(String(err)),
    });
    return c.json({ error: 'internal_error' }, 500);
  });

  app.get('/healthz', async (c) => {
    await db.query('SELECT 1');
    const [beat] = await db.query<{ updated_at: string }>(
      "SELECT updated_at FROM service_state WHERE key = 'worker.heartbeat'",
    );
    return c.json({
      ok: true,
      workerHeartbeatAgeSeconds: beat
        ? Math.round((Date.now() - Date.parse(beat.updated_at)) / 1000)
        : null,
    });
  });

  // Images des e-mails : une liste fermée, rien d'autre n'est lu sur le disque.
  // Les messageries les mettent en cache de leur côté (proxy Gmail, Apple).
  app.get('/email/:file', async (c) => {
    const file = c.req.param('file');
    if (!deps.emailAssetsDir || !(EMAIL_ASSETS as readonly string[]).includes(file)) {
      return c.json({ error: 'not_found' }, 404);
    }
    const body = await readFile(path.join(deps.emailAssetsDir, file));
    return c.body(body, 200, {
      'Content-Type': file.endsWith('.png') ? 'image/png' : 'image/jpeg',
      'Cache-Control': 'public, max-age=604800',
    });
  });

  // ─── Public : le site ────────────────────────────────────────────────────

  const pub = new Hono<Env>();
  pub.use(
    '*',
    cors({
      origin: (origin) => (originAllowed(origin) ? origin : null),
      allowMethods: ['GET', 'POST', 'OPTIONS'],
      allowHeaders: ['Content-Type'],
    }),
  );
  // La plus grosse charge légitime est une conversation du chat (40 messages).
  pub.use(
    '*',
    bodyLimit({
      maxSize: 1024 * 1024,
      onError: (c) => c.json({ error: 'payload_too_large' }, 413),
    }),
  );

  type Analytics = {
    distinct_id?: string;
    session_id?: string;
    source?: string;
    funnel?: string | null;
  };

  // La session PostHog du visiteur rattache l'événement à sa visite (page
  // d'entrée, canal, campagne). Un identifiant de session est un UUID : tout
  // le reste (vide, sentinelle cookieless, valeur forgée) est ignoré.
  const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const sessionOf = (analytics: Analytics) =>
    typeof analytics.session_id === 'string' && SESSION_ID_RE.test(analytics.session_id)
      ? { $session_id: analytics.session_id }
      : {};

  // Une réservation du site, quel que soit le tunnel : plafonds (IP, adresse
  // e-mail, tout le site), suivi PostHog, écriture.
  async function submitWebsiteBooking(
    c: Context<Env>,
    input: CreateBookingInput,
    analytics: Analytics,
    quote?: QuoteResult,
  ) {
    // Chaque réservation écrit au client : sans plafond par adresse, le
    // formulaire servirait à inonder une boîte depuis notre domaine.
    if (
      !(await rateLimit(db, 'booking-email', sha256(input.contact.email.toLowerCase()), 5, 86_400))
    ) {
      return c.json({ error: 'rate_limited' }, 429);
    }
    if (!(await rateLimit(db, 'booking-global', 'all', 40, 3600))) {
      await raiseAlert(db, {
        key: 'abuse:booking-global',
        severity: 'warning',
        subject: 'Plus de 40 réservations en une heure : le site les refuse',
        body: "Le plafond horaire des réservations du site est atteint. Vérifier dans /v1/admin/status et PostHog s'il s'agit d'un afflux réel ou d'un robot ; les clients refusés voient une erreur.",
      });
      return c.json({ error: 'rate_limited' }, 429);
    }
    const track = (event: string, reference: string, props: Record<string, unknown> = {}) =>
      captureServer(event, analytics.distinct_id, `booking:${reference}`, {
        reference,
        submit_mode: input.mode,
        source: analytics.source ?? null,
        funnel: analytics.funnel ?? null,
        session_count: input.sessions.length,
        ...sessionOf(analytics),
        ...props,
      });
    let result: Awaited<ReturnType<typeof createWebsiteBooking>>;
    try {
      result = await createWebsiteBooking(db, input, quote);
    } catch (err) {
      if (err instanceof DomainError && err.code === 'slot_taken') {
        await track('booking_slot_conflict', 'unknown', { stage: 'insert' });
      } else if (!(err instanceof DomainError)) {
        await track('booking_server_error', 'unknown', { stage: 'insert', message: String(err) });
      }
      throw err;
    }
    if (Math.abs(result.total - result.clientTotal) > 0.01) {
      deps.log?.('total divergent', {
        reference: result.reference,
        client: result.clientTotal,
        server: result.total,
      });
      await track('booking_total_mismatch', result.reference, {
        client_total: result.clientTotal,
        server_total: result.total,
      });
    }
    await track('booking_created', result.reference, {
      total: result.total,
      plateaux: input.sessions.map((s) => s.plateauKey),
    });
    return c.json({ reference: result.reference, total: result.total }, 201);
  }

  const analyticsOf = (raw: unknown): Analytics =>
    (raw as { analytics?: Analytics } | null)?.analytics ?? {};

  pub.post('/bookings', async (c) => {
    if (!(await rateLimit(db, 'booking', hashIp(clientIp(c)), 10, 600))) {
      return c.json({ error: 'rate_limited' }, 429);
    }
    const raw = await c.req.json();
    const input = websiteBookingSchema.parse(raw);
    return submitWebsiteBooking(c, input as CreateBookingInput, analyticsOf(raw));
  });

  // Tunnel allégé du site 5.0 : plusieurs machines, une date, une heure par machine.
  // Même plafond par IP que /bookings, partagé : changer de route n'en donne
  // pas un second.
  pub.post('/booking-requests', async (c) => {
    if (!(await rateLimit(db, 'booking', hashIp(clientIp(c)), 10, 600))) {
      return c.json({ error: 'rate_limited' }, 429);
    }
    const raw = await c.req.json();
    const simple = simpleBookingSchema.parse(raw) as SimpleBookingInput;
    checkRequestDate(simple.date, simple.machines.map((m) => m.arrivalHour ?? null));
    const input = fromSimpleBooking(simple);
    return submitWebsiteBooking(c, input, analyticsOf(raw), simpleQuote(input, simple.technician));
  });

  pub.get('/availability', async (c) => {
    if (!(await rateLimit(db, 'availability', hashIp(clientIp(c)), 300, 600))) {
      return c.json({ error: 'rate_limited' }, 429);
    }
    const q = z
      .object({ plateau: z.string().min(1).max(60), from: isoDate, to: isoDate })
      .parse(c.req.query());
    trackService('availability_checked', { plateau: q.plateau, from: q.from, to: q.to });
    return c.json(await availability(db, q.plateau, q.from, q.to));
  });

  // Un échec du tunnel côté navigateur : rien en base, seul le studio peut
  // rappeler le client. Alerte immédiate.
  pub.post('/booking-failures', async (c) => {
    if (!(await rateLimit(db, 'failure', hashIp(clientIp(c)), 5, 600))) {
      return c.json({ error: 'rate_limited' }, 429);
    }
    const input = failureSchema.parse(await c.req.json());
    if (!(await rateLimit(db, 'failure-global', 'all', 20, 3600))) {
      return c.json({ error: 'rate_limited' }, 429);
    }
    trackService('booking_tunnel_failed', { mode: input.mode, error: scrubbed(input.error) });
    await raiseAlert(db, {
      key: `tunnel:${createHash('sha256').update(`${input.error}|${input.contactEmail ?? ''}`).digest('hex').slice(0, 16)}`,
      severity: 'critical',
      subject: "Une réservation n'a pas pu être enregistrée",
      body: renderTunnelFailure(input),
    });
    return c.json({ ok: true });
  });

  pub.post('/contact', async (c) => {
    const origin = c.req.header('origin');
    const result = await handleContact(
      { db, turnstileSecret: deps.turnstileSecret },
      await c.req.json(),
      clientIp(c),
      !!origin && originAllowed(origin),
    );
    return c.json(result.body, result.status as 200);
  });

  pub.post('/chat', async (c) => {
    const result = await handleChat(
      { db, geminiKey: deps.geminiKey, zaiKey: deps.zaiKey },
      await c.req.json(),
      clientIp(c),
    );
    return c.json(result.body, result.status as 200);
  });

  // Le flux porte les coordonnées du client : une référence ne se devine pas
  // en quelques essais, mais elle s'énumère sans plafond.
  pub.get('/ical/:reference', async (c) => {
    if (!(await rateLimit(db, 'ical', hashIp(clientIp(c)), 60, 600))) {
      return c.json({ error: 'rate_limited' }, 429);
    }
    const ics = await bookingFeed(
      db,
      c.req.param('reference'),
      deps.studioEmail ?? 'contact@e-do.studio',
    );
    if (!ics) throw new DomainError(404, 'not_found', 'Réservation introuvable.');
    trackService('ical_feed_served', { scope: 'booking', reference: c.req.param('reference') });
    return c.body(ics, 200, {
      'Content-Type': 'text/calendar; charset=utf-8',
      'Cache-Control': 'no-cache, must-revalidate',
    });
  });

  app.route('/v1/public', pub);

  // ─── Privé : etouch, admin ─────────────────────────────────────────────

  const priv = new Hono<Env>();
  priv.use('*', async (c, next) => {
    const token = c.req.header('authorization')?.replace(/^Bearer\s+/i, '');
    const caller = token ? deps.apiKeys.get(token) : undefined;
    if (!caller) {
      const allowed = await rateLimit(db, 'auth-failure', hashIp(clientIp(c)), 20, 600);
      return allowed
        ? c.json({ error: 'unauthorized' }, 401)
        : c.json({ error: 'rate_limited' }, 429);
    }
    c.set('caller', caller);
    await next();
  });

  const actorOf = (c: Context<Env>, name?: string | null): Actor => ({
    name: name ?? null,
    source: c.get('caller'),
  });

  const lifecycle = async (
    event: string,
    c: Context<Env>,
    id: string,
    extra: Record<string, unknown> = {},
  ) => {
    const [row] = await db.query<{ reference: string; status: string }>(
      'SELECT reference, status FROM bookings WHERE id = $1',
      [id],
    );
    trackService(
      event,
      { booking_id: id, reference: row?.reference, status: row?.status, caller: c.get('caller'), ...extra },
      `booking:${row?.reference ?? id}`,
    );
  };

  const fullBooking = async (id: string) => {
    const bundle = await loadBundle(db, id);
    if (!bundle) throw new DomainError(404, 'not_found', 'Réservation introuvable.');
    return {
      ...bundle,
      calendar: (await registryFor(db, id)).map((e) => ({
        uid: e.uid,
        sessionId: e.session_id,
        googleEventId: e.google_event_id,
        googleState: e.google_state,
        sequence: e.sequence,
        lastError: e.last_error,
      })),
      history: await historyFor(db, id),
    };
  };

  priv.get('/bookings', async (c) => {
    const q = z
      .object({
        updatedSince: z.string().datetime({ offset: true }).optional(),
        status: z
          .string()
          .transform((v) => v.split(','))
          .pipe(z.array(z.enum(['draft', 'pending', 'confirmed', 'cancelled'])))
          .optional(),
        from: isoDate.optional(),
        to: isoDate.optional(),
        order: z.enum(Object.keys(LIST_ORDERS) as [keyof typeof LIST_ORDERS]).optional(),
        limit: z.coerce.number().int().min(1).max(500).default(100),
      })
      .parse(c.req.query());
    return c.json({
      bookings: await listBookings(db, { ...q, statuses: q.status }),
    });
  });

  priv.get('/bookings/by-reference/:reference', async (c) => {
    const id = await findIdByReference(db, c.req.param('reference'));
    if (!id) throw new DomainError(404, 'not_found', 'Réservation introuvable.');
    return c.json(await fullBooking(id));
  });

  priv.get('/bookings/:id', async (c) =>
    c.json(await fullBooking(uuid.parse(c.req.param('id')))),
  );

  priv.post('/bookings', async (c) => {
    const input = studioBookingSchema.parse(await c.req.json());
    const bundle = await createStudioBooking(
      db,
      input,
      actorOf(c, input.actor),
    );
    await lifecycle('booking_created', c, bundle.booking.id, {
      source: c.get('caller'),
      // Même propriété que les réservations du site : le revenu se lit au
      // même endroit, quelle que soit l'origine.
      total: bundle.quote?.total ?? bundle.booking.total_estimate ?? null,
      notify_client: input.notifyClient,
      plateaux: input.sessions.map((s) => s.plateauKey),
      session_count: input.sessions.length,
    });
    return c.json(await fullBooking(bundle.booking.id), 201);
  });

  priv.post('/bookings/:id/confirm', async (c) => {
    const id = uuid.parse(c.req.param('id'));
    const body = z
      .object({
        actor: z.string().max(200).nullish(),
        // « C'est réservé » au client (et copie au studio). Faux par défaut :
        // un appelant qui prévenait déjà par /notify n'envoie pas deux fois.
        notifyClient: z.boolean().default(false),
        message: z.string().max(4000).nullish(),
      })
      .parse(await c.req.json().catch(() => ({})));
    await confirmBooking(db, id, actorOf(c, body.actor), {
      notifyClient: body.notifyClient,
      message: body.message ?? null,
    });
    await lifecycle('booking_confirmed', c, id);
    return c.json(await fullBooking(id));
  });

  priv.post('/bookings/:id/cancel', async (c) => {
    const id = uuid.parse(c.req.param('id'));
    const body = notifySchema.parse(await c.req.json().catch(() => ({})));
    await cancelBooking(db, id, actorOf(c, body.actor), body);
    await lifecycle('booking_cancelled', c, id, { notify_client: body.notifyClient });
    return c.json(await fullBooking(id));
  });

  priv.post('/bookings/:id/reschedule', async (c) => {
    const id = uuid.parse(c.req.param('id'));
    const body = rescheduleSchema.parse(await c.req.json());
    await rescheduleBooking(db, id, actorOf(c, body.actor), body);
    await lifecycle('booking_rescheduled', c, id, {
      notify_client: body.notifyClient,
      sessions_moved: body.sessions.length,
    });
    return c.json(await fullBooking(id));
  });

  priv.post('/bookings/:id/sessions/remove', async (c) => {
    const id = uuid.parse(c.req.param('id'));
    const body = removeSessionsSchema.parse(await c.req.json());
    await removeSessions(db, id, body.sessionIds, actorOf(c, body.actor), body);
    await lifecycle('booking_sessions_removed', c, id, {
      notify_client: body.notifyClient,
      sessions_removed: body.sessionIds.length,
    });
    return c.json(await fullBooking(id));
  });

  priv.post('/bookings/:id/notify', async (c) => {
    const id = uuid.parse(c.req.param('id'));
    const body = z
      .object({
        template: z.enum(['created', 'confirmed', 'rescheduled', 'cancelled', 'updated']),
        message: z.string().max(4000).nullish(),
      })
      .parse(await c.req.json());
    await notifyBooking(db, id, body.template, body.message ?? null);
    await lifecycle('booking_client_notified', c, id, { template: body.template });
    return c.json({ ok: true }, 202);
  });

  priv.post('/bookings/:id/events', async (c) => {
    const id = uuid.parse(c.req.param('id'));
    const body = historySchema.parse(await c.req.json());
    await appendHistory(db, id, actorOf(c, body.actor), body);
    return c.json({ ok: true }, 201);
  });

  priv.post('/bookings/:id/resync', async (c) => {
    const id = uuid.parse(c.req.param('id'));
    await requestResync(db, id);
    await lifecycle('booking_resync_requested', c, id);
    return c.json({ ok: true }, 202);
  });

  priv.put('/blocked-dates/:date', async (c) => {
    const date = isoDate.parse(c.req.param('date'));
    const body = z
      .object({ reason: z.string().max(200).nullish() })
      .parse(await c.req.json().catch(() => ({})));
    await setBlockedDate(db, date, body.reason ?? null, true);
    return c.json({ ok: true });
  });

  priv.delete('/blocked-dates/:date', async (c) => {
    await setBlockedDate(db, isoDate.parse(c.req.param('date')), null, false);
    return c.json({ ok: true });
  });

  // Créneaux bloqués par le studio (fermeture, vacances, maintenance, plateaux
  // gardés pour un client). PUT remplace le blocage entier : le renvoyer est
  // sans effet de bord.
  priv.get('/blocks', async (c) => {
    const q = z.object({ from: isoDate, to: isoDate }).parse(c.req.query());
    return c.json({ blocks: await listSlotBlocks(db, q.from, q.to) });
  });

  priv.put('/blocks/:externalId', async (c) => {
    const externalId = blockId.parse(c.req.param('externalId'));
    const body = slotBlockSchema.parse(await c.req.json());
    const result = await putSlotBlock(
      db,
      externalId,
      body,
      body.actor ?? c.get('caller'),
    );
    trackService('slot_block_set', {
      reason: body.reason,
      lines: result.lines,
      overlaps: result.overlaps.length,
      caller: c.get('caller'),
    });
    return c.json({ ok: true, ...result });
  });

  priv.delete('/blocks/:externalId', async (c) => {
    const removed = await deleteSlotBlock(db, blockId.parse(c.req.param('externalId')));
    trackService('slot_block_removed', { lines: removed, caller: c.get('caller') });
    return c.json({ ok: true, removed });
  });

  priv.get('/ical', async (c) => {
    const plateau = c.req.query('plateau') || undefined;
    const ics = await studioFeed(db, deps.studioEmail ?? 'contact@e-do.studio', plateau);
    trackService('ical_feed_served', { scope: 'studio', plateau: plateau ?? null, caller: c.get('caller') });
    return c.body(ics, 200, {
      'Content-Type': 'text/calendar; charset=utf-8',
      'Content-Disposition': 'attachment; filename="e-do-studio-bookings.ics"',
      'Cache-Control': 'no-cache, must-revalidate',
    });
  });

  // Base de connaissances du chat, écrite par scripts/build-chat-knowledge.mjs.
  priv.get('/admin/chat-knowledge', async (c) =>
    c.json({
      chunks: await db.query(
        'SELECT id, content_hash, embedding FROM chat_knowledge_chunks ORDER BY id',
      ),
    }),
  );

  priv.post('/admin/chat-knowledge', async (c) => {
    const body = z
      .object({
        upsert: z
          .array(
            z.object({
              id: z.string().min(1).max(300),
              kind: z.string().min(1).max(60),
              slug: z.string().max(300).nullable(),
              lang: z.enum(['fr', 'en']),
              title: z.string().max(500),
              url: z.string().max(1000).nullable(),
              body: z.string().max(100_000),
              tags: z.array(z.string().max(200)).max(100).default([]),
              content_hash: z.string().max(200).nullable(),
              embedding: z.array(z.number()).max(4096).nullable(),
            }),
          )
          .max(1000)
          .default([]),
        delete: z.array(z.string().max(300)).max(10_000).default([]),
      })
      .parse(await c.req.json());
    await db.tx(async (q) => {
      for (const ch of body.upsert) {
        await q.query(
          `INSERT INTO chat_knowledge_chunks
             (id, kind, slug, lang, title, url, body, tags, content_hash, embedding, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, now())
           ON CONFLICT (id) DO UPDATE SET kind = EXCLUDED.kind, slug = EXCLUDED.slug,
             lang = EXCLUDED.lang, title = EXCLUDED.title, url = EXCLUDED.url,
             body = EXCLUDED.body, tags = EXCLUDED.tags, content_hash = EXCLUDED.content_hash,
             -- Un fragment inchangé arrive sans embedding (le script ne le
             -- recalcule pas) : on garde le sien.
             embedding = COALESCE(EXCLUDED.embedding, CASE
               WHEN chat_knowledge_chunks.content_hash = EXCLUDED.content_hash
               THEN chat_knowledge_chunks.embedding END),
             updated_at = now()`,
          [ch.id, ch.kind, ch.slug, ch.lang, ch.title, ch.url, ch.body, ch.tags, ch.content_hash, ch.embedding],
        );
      }
      if (body.delete.length > 0) {
        await q.query('DELETE FROM chat_knowledge_chunks WHERE id = ANY($1)', [body.delete]);
      }
    });
    invalidateKnowledge();
    return c.json({ upserted: body.upsert.length, deleted: body.delete.length });
  });

  priv.get('/admin/status', async (c) => {
    const jobs = await db.query(
      `SELECT kind, status, count(*)::int AS n FROM jobs
       WHERE status IN ('queued', 'running', 'dead') GROUP BY kind, status ORDER BY kind`,
    );
    const dead = await db.query(
      `SELECT id, kind, payload, attempts, last_error, updated_at FROM jobs
       WHERE status = 'dead' ORDER BY updated_at DESC LIMIT 50`,
    );
    const alerts = await db.query(
      `SELECT id, key, severity, subject, body, occurrences, first_seen_at, last_seen_at, notified_at
       FROM alerts WHERE resolved_at IS NULL ORDER BY first_seen_at DESC`,
    );
    const state = await db.query(
      `SELECT key, value, updated_at FROM service_state ORDER BY key`,
    );
    return c.json({
      jobs,
      deadJobs: dead,
      openAlerts: alerts,
      state,
      calendarErrors: await registryErrors(db),
    });
  });

  priv.post('/admin/reconcile', async (c) => {
    await enqueue(db, 'calendar.reconcile', {}, { dedupeKey: 'calendar.reconcile' });
    return c.json({ ok: true }, 202);
  });

  priv.post('/admin/jobs/:id/retry', async (c) => {
    const id = z.coerce.number().int().parse(c.req.param('id'));
    const rows = await db
      .query(
        `UPDATE jobs SET status = 'queued', attempts = 0, run_at = now(), updated_at = now()
         WHERE id = $1 AND status = 'dead' RETURNING id`,
        [id],
      )
      .catch((err) => {
        if (pgCode(err) === '23505') {
          throw new DomainError(409, 'already_queued', 'Une demande identique est déjà en file.');
        }
        throw err;
      });
    if (rows.length === 0) {
      throw new DomainError(404, 'not_found', 'Aucun travail abandonné de cet id.');
    }
    return c.json({ ok: true }, 202);
  });

  app.route('/v1', priv);
  return app;
}
