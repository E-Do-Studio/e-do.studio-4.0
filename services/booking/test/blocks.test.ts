import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { blockOver, listSlotBlocks, putSlotBlock } from '../src/blocks.ts';
import { createStudioBooking, createWebsiteBooking, DomainError } from '../src/bookings.ts';
import { pgBookingsClient } from '../src/chat/bookings-client.ts';
import { computeFreeSlots, fetchSafeBookings } from '../src/chat/availability.ts';
import type { Db } from '../src/db.ts';
import { createApp } from '../src/http.ts';
import { futureYmd, isoOf, websiteInput } from './fakes.ts';
import { createTestDb } from './pglite.ts';

const KEY = 'etouch-secret-0123456789abcdef';
const etouch = { name: 'Thomas', source: 'etouch' };
let db: Db;
let app: ReturnType<typeof createApp>;

afterEach(async () => {
  await db.close();
});

beforeEach(async () => {
  db = await createTestDb();
  app = createApp({
    db,
    apiKeys: new Map([[KEY, 'etouch']]),
    allowedOrigins: ['https://e-do.studio'],
  });
});

// biome-ignore lint/suspicious/noExplicitAny: corps JSON lus par les assertions
const read = async (res: Response): Promise<any> => res.json();

const call = (path: string, init: RequestInit & { json?: unknown; key?: string } = {}) =>
  app.request(path, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      Origin: 'https://e-do.studio',
      ...(init.key ? { Authorization: `Bearer ${init.key}` } : {}),
    },
    body: init.json === undefined ? init.body : JSON.stringify(init.json),
  });

const day = (days: number) => isoOf(futureYmd(days));

/** Live bloqué de 10 h à 14 h dans `days` jours. */
const liveMaintenance = (days: number) => ({
  reason: 'maintenance',
  note: 'Changement du plateau tournant',
  lines: [{ plateauKey: 'live', date: day(days), fromMinute: 600, toMinute: 840 }],
});

describe('créneau bloqué sur un plateau', () => {
  it('le site refuse le créneau, en 409 slot_taken avec la plage bloquée', async () => {
    await putSlotBlock(db, 'blk1', liveMaintenance(6), 'Thomas');
    const res = await call('/v1/public/bookings', {
      method: 'POST',
      json: websiteInput([{ plateauKey: 'live', days: 6, hour: 12, hours: 3 }]),
    });
    expect(res.status).toBe(409);
    expect(await read(res)).toMatchObject({
      error: 'slot_taken',
      conflict: { plateau: 'live', date: day(6), fromHour: 10, toHour: 14 },
    });
    const [{ n }] = await db.query<{ n: number }>('SELECT count(*)::int AS n FROM bookings');
    expect(n).toBe(0);
  });

  it('un créneau qui touche le blocage, un autre plateau et un autre jour passent', async () => {
    await putSlotBlock(db, 'blk1', liveMaintenance(6), 'Thomas');
    for (const slot of [
      { plateauKey: 'live', days: 6, hour: 14, hours: 2 },
      { plateauKey: 'vertical', days: 6, hour: 10, hours: 4 },
      { plateauKey: 'live', days: 7, hour: 10, hours: 4 },
    ]) {
      await expect(createWebsiteBooking(db, websiteInput([slot]))).resolves.toMatchObject({
        reference: expect.stringMatching(/^EDO-R-/),
      });
    }
  });

  it('une demande de devis ne retient aucun créneau : elle passe', async () => {
    await putSlotBlock(db, 'blk1', liveMaintenance(6), 'Thomas');
    const input = websiteInput([{ plateauKey: 'live', days: 6, hour: 10, hours: 2 }]);
    await expect(createWebsiteBooking(db, { ...input, mode: 'quote' })).resolves.toBeTruthy();
  });

  it('le studio réserve quand même sur un créneau bloqué', async () => {
    await putSlotBlock(db, 'blk1', liveMaintenance(6), 'Thomas');
    const created = await createStudioBooking(
      db,
      {
        clientName: 'Sato',
        clientEmail: 'sato@example.com',
        notifyClient: false,
        sessions: [
          { plateauKey: 'live', slotType: 'hour', hours: 2, sessionDate: day(6), arrivalHour: 10 },
        ],
      },
      etouch,
    );
    expect(created.sessions).toHaveLength(1);
  });
});

describe('blocage de tout le studio', () => {
  it('sans plateau ni heures, ferme chaque plateau la journée entière', async () => {
    await putSlotBlock(
      db,
      'vacances',
      { reason: 'holiday', lines: [{ plateauKey: null, date: day(8), fromMinute: 0, toMinute: 1440 }] },
      'Thomas',
    );
    for (const plateauKey of ['live', 'vertical', 'horizontal']) {
      await expect(
        createWebsiteBooking(db, websiteInput([{ plateauKey, days: 8, hour: 10, hours: 2 }])),
      ).rejects.toMatchObject({ code: 'slot_taken' } satisfies Partial<DomainError>);
    }
    expect(
      await blockOver(db, { plateauKey: 'cyclorama', date: day(8), fromMinute: 540, toMinute: 1140 }),
    ).toMatchObject({ reason: 'holiday', plateau_key: null });
    expect(
      await blockOver(db, { plateauKey: 'eclipse', date: day(9), fromMinute: 600, toMinute: 720 }),
    ).toBeNull();
  });
});

describe('ce que voient le site et le chat', () => {
  it('availability compte le blocage comme une occupation, sans motif ni note', async () => {
    await putSlotBlock(
      db,
      'blk1',
      {
        reason: 'maintenance',
        note: 'Technicien Profoto',
        lines: [{ plateauKey: 'live', date: day(6), fromMinute: 630, toMinute: 750 }],
      },
      'Thomas',
    );
    const res = await call(`/v1/public/availability?plateau=live&from=${day(6)}&to=${day(6)}`);
    const body = await read(res);
    // 10:30–12:30 ferme 10 h, 11 h et 12 h : le calendrier du site compte en heures entières.
    expect(body.sessions).toEqual([
      { session_date: day(6), arrival_hour: 10, arrival_minute: null, hours: 3 },
    ]);
    expect(JSON.stringify(body)).not.toMatch(/maintenance|Profoto|Thomas/);
    const other = await call(`/v1/public/availability?plateau=vertical&from=${day(6)}&to=${day(6)}`);
    expect((await read(other)).sessions).toEqual([]);
  });

  it('le chat ne propose aucun créneau sur les heures bloquées', async () => {
    await putSlotBlock(db, 'blk1', liveMaintenance(6), 'Thomas');
    const rows = await fetchSafeBookings(pgBookingsClient(db), day(6), day(6), 'live');
    const slots = computeFreeSlots(rows, { from: day(6), to: day(6), plateauKey: 'live', minHours: 1 });
    const starts = slots.map((s) => s.start_hour);
    expect(starts).not.toContain(10);
    expect(starts).not.toContain(13);
    expect(starts).toContain(14);
  });
});

describe('API privée', () => {
  it('PUT remplace le blocage entier, GET le liste, DELETE le retire', async () => {
    const put = (json: unknown) => call('/v1/blocks/cmblock123', { method: 'PUT', key: KEY, json });
    expect((await put(liveMaintenance(6))).status).toBe(200);
    const second = await put({
      reason: 'exclusive',
      lines: [
        { plateauKey: 'vertical', date: day(6) },
        { plateauKey: 'eclipse', date: day(6), fromMinute: 600, toMinute: 840 },
      ],
    });
    expect(await read(second)).toMatchObject({ ok: true, lines: 2, overlaps: [] });

    const listed = await read(await call(`/v1/blocks?from=${day(6)}&to=${day(6)}`, { key: KEY }));
    expect(
      listed.blocks.map((b: { plateau_key: string; from_minute: number; to_minute: number; reason: string }) => [
        b.plateau_key,
        b.from_minute,
        b.to_minute,
        b.reason,
      ]),
    ).toEqual([
      ['eclipse', 600, 840, 'exclusive'],
      ['vertical', 0, 1440, 'exclusive'],
    ]);

    const del = await call('/v1/blocks/cmblock123', { method: 'DELETE', key: KEY });
    expect(await read(del)).toEqual({ ok: true, removed: 2 });
    expect(await listSlotBlocks(db, day(6), day(6))).toEqual([]);
    await expect(
      createWebsiteBooking(db, websiteInput([{ plateauKey: 'vertical', days: 6, hour: 10, hours: 2 }])),
    ).resolves.toBeTruthy();
  });

  it('PUT signale les réservations déjà posées sur le créneau, sans y toucher', async () => {
    const booked = await createWebsiteBooking(
      db,
      websiteInput([{ plateauKey: 'live', days: 6, hour: 11, hours: 2 }]),
    );
    const res = await call('/v1/blocks/cmblock123', { method: 'PUT', key: KEY, json: liveMaintenance(6) });
    expect((await read(res)).overlaps).toEqual([
      { reference: booked.reference, plateau: 'live', date: day(6), fromHour: 11, toHour: 13 },
    ]);
    const [{ status }] = await db.query<{ status: string }>(
      'SELECT status FROM bookings WHERE id = $1',
      [booked.id],
    );
    expect(status).toBe('pending');
  });

  it('refuse sans clé, et une plage à l’envers', async () => {
    expect((await call('/v1/blocks/x', { method: 'PUT', json: liveMaintenance(6) })).status).toBe(401);
    const res = await call('/v1/blocks/x', {
      method: 'PUT',
      key: KEY,
      json: { reason: 'other', lines: [{ plateauKey: 'live', date: day(6), fromMinute: 840, toMinute: 600 }] },
    });
    expect(res.status).toBe(400);
  });
});
