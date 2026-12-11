// Demande simplifiée du site 5.0 : `POST /v1/public/booking-requests`.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cancelBooking } from '../src/bookings.ts';
import type { Db } from '../src/db.ts';
import { createApp } from '../src/http.ts';
import { createMemoryCalendar } from '../src/memory-calendar.ts';
import { fromSimpleBooking, type SimpleBookingInput, simpleQuote, splitName } from '../src/quote.ts';
import { deps, drain, FakeCalendar, FakeMailer, futureYmd, isoOf, websiteInput } from './fakes.ts';
import { createTestDb } from './pglite.ts';

let db: Db;
let app: ReturnType<typeof createApp>;

beforeEach(async () => {
  db = await createTestDb();
  app = createApp({ db, apiKeys: new Map(), allowedOrigins: ['https://site.example'] });
});

afterEach(async () => {
  await db.close();
});

// biome-ignore lint/suspicious/noExplicitAny: corps JSON lus par les assertions
const read = async (res: Response): Promise<any> => res.json();

const inDays = (days: number) => isoOf(futureYmd(days));

function request(over: Partial<SimpleBookingInput> = {}): SimpleBookingInput {
  return {
    contact: {
      name: 'Camille Durand',
      email: 'camille@marque.fr',
      phone: '06 12 34 56 78',
      company: 'Marque',
      message: 'Shooting de la collection été.',
    },
    machines: [
      { plateauKey: 'live', duration: 'day', arrivalHour: 10 },
      { plateauKey: 'cyclorama', duration: 'h5', arrivalHour: 9 },
    ],
    date: inDays(10),
    technician: 'fullDay',
    postProduction: true,
    total: 1120 + 650 + 540,
    ...over,
  };
}

const post = (body: unknown, headers: Record<string, string> = {}) =>
  app.request('/v1/public/booking-requests', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://site.example', ...headers },
    body: JSON.stringify(body),
  });

describe('demande simplifiée — contrat HTTP', () => {
  it('crée une réservation multi-machines et ne renvoie que la référence et le total', async () => {
    const res = await post(request());
    expect(res.status).toBe(201);
    const body = await read(res);
    expect(Object.keys(body).sort()).toEqual(['reference', 'total']);
    // Date et heures : une réservation ferme, comme le tunnel complet.
    expect(body.reference).toMatch(/^EDO-R-[A-Z2-9]{6}$/);
    expect(body.total).toBe(2310);
    expect(res.headers.get('access-control-allow-origin')).toBe('https://site.example');
  });

  it('écrit le client, une ligne par machine à son heure, qui retient son créneau, et le devis', async () => {
    const date = inDays(12);
    const { reference } = await read(await post(request({ date })));

    const [b] = await db.query<Record<string, unknown>>(
      'SELECT * FROM bookings WHERE reference = $1',
      [reference],
    );
    expect(b).toMatchObject({
      status: 'pending',
      source: 'website',
      client_name: 'Camille Durand',
      client_first_name: 'Camille',
      client_last_name: 'Durand',
      client_email: 'camille@marque.fr',
      client_phone: '06 12 34 56 78',
      client_company: 'Marque',
      client_siren: null,
      client_billing_address: null,
      notes: 'Shooting de la collection été.',
      preferred_date: date,
      arrival_hour: 10,
      total_estimate: 2310,
    });

    const sessions = await db.query<Record<string, unknown>>(
      `SELECT plateau_key, slot_type, hours, cyclo_mode, session_date, arrival_hour,
              postprod_enabled, blocks_slot
         FROM booking_sessions WHERE booking_id = $1 ORDER BY plateau_key`,
      [b.id],
    );
    expect(sessions).toEqual([
      {
        plateau_key: 'cyclorama',
        slot_type: 'half',
        hours: 5,
        cyclo_mode: 'halfH',
        session_date: date,
        arrival_hour: 9,
        postprod_enabled: true,
        blocks_slot: true,
      },
      {
        plateau_key: 'live',
        slot_type: 'full',
        hours: 8,
        cyclo_mode: null,
        session_date: date,
        arrival_hour: 10,
        postprod_enabled: true,
        blocks_slot: true,
      },
    ]);

    const [quote] = await db.query<{ rows: { lbl: string; amt: number; onReq?: boolean }[]; total: number }>(
      'SELECT rows, total FROM booking_quotes WHERE booking_id = $1',
      [b.id],
    );
    expect(quote.total).toBe(2310);
    expect(quote.rows).toEqual([
      { lbl: 'Live · 1 journée (8h)', amt: 1120 },
      { lbl: 'Post-production', amt: 0, onReq: true },
      { lbl: 'Cyclorama · Cyclorama · 5h', amt: 650 },
      { lbl: 'Technicien · journée (8h)', amt: 540 },
    ]);
  });

  it('garde le SIREN facultatif, sans ses espaces', async () => {
    const base = request();
    const { reference } = await read(
      await post({ ...base, contact: { ...base.contact, siren: '732 829 320' } }),
    );
    const [b] = await db.query<{ client_siren: string | null }>(
      'SELECT client_siren FROM bookings WHERE reference = $1',
      [reference],
    );
    expect(b.client_siren).toBe('732829320');
  });

  it('sans date, une demande (EDO-, brouillon) qui ne retient aucun créneau', async () => {
    const undated = request({
      date: null,
      machines: [{ plateauKey: 'eclipse', duration: 'day' }],
      total: 990 + 540,
    });
    const res = await post(undated);
    expect(res.status).toBe(201);
    expect((await read(res)).reference).toMatch(/^EDO-[A-Z2-9]{6}$/);
    expect((await post({ ...undated, contact: { ...undated.contact, email: 'autre@marque.fr' } })).status).toBe(201);
    const rows = await db.query<{ status: string; preferred_date: string | null }>(
      'SELECT status, preferred_date FROM bookings',
    );
    expect(rows).toEqual([
      { status: 'draft', preferred_date: null },
      { status: 'draft', preferred_date: null },
    ]);
  });

  it.each([
    ['une machine en double', { machines: [{ plateauKey: 'live', duration: 'day' }, { plateauKey: 'live', duration: 'hour' }] }],
    ['le cyclorama à la journée de 8 h', { machines: [{ plateauKey: 'cyclorama', duration: 'day' }] }],
    ['une machine en 5 h', { machines: [{ plateauKey: 'vertical', duration: 'h5' }] }],
    ['aucune machine', { machines: [] }],
    ['une machine inconnue', { machines: [{ plateauKey: 'visite', duration: 'hour' }] }],
    ['un technicien inconnu', { technician: 'demi' }],
    ['une date sans heure', { machines: [{ plateauKey: 'live', duration: 'hour' }] }],
    ['une heure sans date', { date: null, machines: [{ plateauKey: 'live', duration: 'hour', arrivalHour: 11 }] }],
    ['une heure impossible', { machines: [{ plateauKey: 'live', duration: 'hour', arrivalHour: 24 }] }],
  ])('400 sur %s', async (_label, over) => {
    const res = await post({ ...request(), ...over });
    expect(res.status).toBe(400);
    expect(await read(res)).toMatchObject({ error: 'invalid_payload' });
  });

  it.each([
    ['vide', { name: '' }],
    ['sans téléphone', { phone: '' }],
    ['au téléphone illisible', { phone: 'appelez-moi' }],
    ['sans société', { company: '' }],
    ['au SIREN invalide', { siren: '123456789' }],
    ["à l'e-mail invalide", { email: 'camille' }],
  ])('400 sur un contact %s', async (_label, over) => {
    const base = request();
    const res = await post({ ...base, contact: { ...base.contact, ...over } });
    expect(res.status).toBe(400);
  });

  it.each([
    ['passée', inDays(-2)],
    ['inexistante', '2027-02-30'],
    ['à plus de deux ans', inDays(800)],
  ])('400 invalid_date sur une date %s', async (_label, date) => {
    const res = await post(request({ date }));
    expect(res.status).toBe(400);
    expect(await read(res)).toMatchObject({ error: 'invalid_date' });
  });

  it('400 outside_opening_hours sur un créneau qui sort des horaires', async () => {
    // Une journée de 8 h ne tient qu'à 10 h (10 h–18 h) ; le cyclorama 10 h, qu'à 9 h.
    for (const machines of [
      [{ plateauKey: 'live', duration: 'day', arrivalHour: 11 }],
      [{ plateauKey: 'vertical', duration: 'hour', arrivalHour: 9 }],
      [{ plateauKey: 'cyclorama', duration: 'h10', arrivalHour: 10 }],
    ] as SimpleBookingInput['machines'][]) {
      const res = await post(request({ machines }));
      expect(res.status).toBe(400);
      expect(await read(res)).toMatchObject({ error: 'outside_opening_hours' });
    }
  });

  it("partage le plafond par IP du tunnel complet : changer de route n'en donne pas un second", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 11; i += 1) {
      // Un jour différent à chaque fois : seul le plafond doit refuser.
      const base = request({ date: inDays(20 + i) });
      const res = await post(
        { ...base, contact: { ...base.contact, email: `p${i}@x.fr` } },
        { 'X-Forwarded-For': '203.0.113.7' },
      );
      statuses.push(res.status);
    }
    expect(statuses.slice(0, 10).every((s) => s === 201)).toBe(true);
    expect(statuses[10]).toBe(429);
  });

  it("plafonne par adresse e-mail comme le tunnel complet", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 6; i += 1) {
      statuses.push((await post(request(), { 'X-Forwarded-For': `198.51.100.${i}` })).status);
    }
    expect(statuses[5]).toBe(429);
  });
});

describe('demande simplifiée — conflits', () => {
  const date = inDays(15);
  const other = (email: string, machines: SimpleBookingInput['machines']) => {
    const base = request({ date, machines });
    return { ...base, contact: { ...base.contact, email } };
  };

  it('409 slot_taken, en nommant le créneau, quand une machine chevauche une autre réservation', async () => {
    expect((await post(other('a@x.fr', [{ plateauKey: 'live', duration: 'halfDay', arrivalHour: 10 }]))).status).toBe(201);
    const res = await post(
      other('b@x.fr', [
        { plateauKey: 'eclipse', duration: 'hour', arrivalHour: 10 },
        { plateauKey: 'live', duration: 'hour', arrivalHour: 13 },
      ]),
    );
    expect(res.status).toBe(409);
    expect(await read(res)).toMatchObject({
      error: 'slot_taken',
      conflict: { plateau: 'live', date, fromHour: 10, toHour: 14 },
    });
    // Rien n'est écrit de la demande refusée, pas même la machine libre.
    const [{ n }] = await db.query<{ n: number }>('SELECT count(*)::int AS n FROM bookings');
    expect(n).toBe(1);
  });

  it('accepte la même machine juste après, et une autre machine à la même heure', async () => {
    expect((await post(other('a@x.fr', [{ plateauKey: 'live', duration: 'halfDay', arrivalHour: 10 }]))).status).toBe(201);
    expect((await post(other('b@x.fr', [{ plateauKey: 'live', duration: 'halfDay', arrivalHour: 14 }]))).status).toBe(201);
    expect((await post(other('c@x.fr', [{ plateauKey: 'eclipse', duration: 'halfDay', arrivalHour: 10 }]))).status).toBe(201);
  });

  it('une réservation du tunnel complet bloque aussi la demande allégée', async () => {
    const full = await app.request('/v1/public/bookings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://site.example' },
      body: JSON.stringify(websiteInput([{ plateauKey: 'vertical', days: 15, hour: 12, hours: 2 }])),
    });
    expect(full.status).toBe(201);
    const res = await post(other('b@x.fr', [{ plateauKey: 'vertical', duration: 'hour', arrivalHour: 13 }]));
    expect(res.status).toBe(409);
  });

  it('409 sur un créneau bloqué par le studio', async () => {
    await db.query(
      `INSERT INTO slot_blocks (external_id, plateau_key, block_date, from_minute, to_minute, reason)
       VALUES ('maintenance-1', 'horizontal', $1, 840, 1080, 'maintenance')`,
      [date],
    );
    const res = await post(other('b@x.fr', [{ plateauKey: 'horizontal', duration: 'halfDay', arrivalHour: 12 }]));
    expect(res.status).toBe(409);
    expect(await read(res)).toMatchObject({ conflict: { plateau: 'horizontal', fromHour: 14, toHour: 18 } });
  });

  it('409 sur un jour fermé par le studio', async () => {
    await db.query(`INSERT INTO blocked_dates (date, reason) VALUES ($1, 'fermeture')`, [date]);
    const res = await post(other('b@x.fr', [{ plateauKey: 'eclipse', duration: 'hour', arrivalHour: 11 }]));
    expect(res.status).toBe(409);
    expect(await read(res)).toMatchObject({ error: 'slot_taken', conflict: { date } });
  });

  it('une réservation annulée libère son créneau', async () => {
    await post(other('a@x.fr', [{ plateauKey: 'live', duration: 'hour', arrivalHour: 15 }]));
    const [{ id }] = await db.query<{ id: string }>('SELECT id FROM bookings');
    await cancelBooking(db, id, { name: 'studio', source: 'etouch' }, { notifyClient: false });
    expect((await post(other('b@x.fr', [{ plateauKey: 'live', duration: 'hour', arrivalHour: 15 }]))).status).toBe(201);
  });
});

describe('demande simplifiée — de bout en bout', () => {
  it("écrit au client et au studio, et pose chaque machine à son heure dans l'agenda", async () => {
    const date = inDays(9);
    const { reference } = await read(await post(request({ date })));
    const calendar = new FakeCalendar();
    const mailer = new FakeMailer();
    await drain(deps(db, calendar, mailer));

    const to = mailer.sent.map((m) => m.to).sort();
    expect(to).toEqual(['camille@marque.fr', 'contact@e-do.studio']);
    const client = mailer.sent.find((m) => m.to === 'camille@marque.fr');
    // Avec une date, la réservation est faite : « C’est réservé » ; les
    // plateaux dans l’ordre des horaires.
    expect(client?.subject).toMatch(/^C’est réservé\u202f: Cyclorama \+ Live, /);
    expect(client?.html).toContain('Vos créneaux sont confirmés.');
    expect(client?.html).toContain(reference);

    const starts = [...calendar.events.values()].map((e) => e.start?.dateTime?.slice(0, 16)).sort();
    expect(starts).toEqual([`${date}T09:00`, `${date}T10:00`]);
  });

  it("l'agenda en mémoire d'une instance de test se comporte comme Google pour la synchro", async () => {
    await post(request());
    const calendar = createMemoryCalendar();
    await drain({ ...deps(db, new FakeCalendar(), new FakeMailer()), calendar });
    expect(await calendar.list('', '')).toHaveLength(2);
    const [{ id }] = await calendar.list('', '');
    expect(await calendar.remove(id)).toBe('deleted');
    expect(await calendar.remove(id)).toBe('gone');
  });

  it("recrée sans alerter quand l'agenda en mémoire repart vide (redémarrage)", async () => {
    await post(request());
    const d = deps(db, new FakeCalendar(), new FakeMailer());
    await drain({ ...d, calendar: createMemoryCalendar() });
    // Redémarrage : nouvel agenda vide, puis réconciliation.
    const fresh = createMemoryCalendar();
    await db.query(`INSERT INTO jobs (kind, payload) VALUES ('calendar.reconcile', '{}')`);
    await drain({ ...d, calendar: fresh });
    expect(await fresh.list('', '')).toHaveLength(2);
    const [{ n }] = await db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM alerts WHERE key LIKE 'calendar:recreated:%'`,
    );
    expect(n).toBe(0);
  });
});

describe('demande simplifiée — traduction', () => {
  it('sépare prénom et nom, un seul mot devient le nom', () => {
    expect(splitName('  Camille   de La Tour ')).toEqual({ prenom: 'Camille', nom: 'de La Tour' });
    expect(splitName('Prince')).toEqual({ prenom: '', nom: 'Prince' });
  });

  it('chiffre chaque durée comme le site, technicien compris', () => {
    const total = (machines: SimpleBookingInput['machines'], technician: SimpleBookingInput['technician']) =>
      simpleQuote(fromSimpleBooking(request({ date: null, machines, technician, postProduction: false })), technician)
        .total;
    expect(total([{ plateauKey: 'live', duration: 'hour' }], 'none')).toBe(185);
    expect(total([{ plateauKey: 'eclipse', duration: 'halfDay' }], 'hour')).toBe(560 + 67.5);
    expect(total([{ plateauKey: 'horizontal', duration: 'day' }], 'none')).toBe(740);
    expect(total([{ plateauKey: 'cyclorama', duration: 'h10' }], 'none')).toBe(880);
    expect(
      total(
        [
          { plateauKey: 'live', duration: 'hour' },
          { plateauKey: 'eclipse', duration: 'hour' },
          { plateauKey: 'horizontal', duration: 'hour' },
          { plateauKey: 'vertical', duration: 'hour' },
          { plateauKey: 'cyclorama', duration: 'h5' },
        ],
        'fullDay',
      ),
    ).toBe(185 + 160 + 120 + 120 + 650 + 540);
  });
});
