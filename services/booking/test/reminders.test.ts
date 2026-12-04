// Rappel la veille de la séance.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cancelBooking, confirmBooking, createWebsiteBooking, loadBundle, rescheduleBooking } from '../src/bookings.ts';
import type { Db } from '../src/db.ts';
import { renderReminderEmail } from '../src/email-templates.ts';
import { fromSimpleBooking, simpleQuote } from '../src/quote.ts';
import { scheduleReminders } from '../src/reminders.ts';
import type { BookingBundle } from '../src/types.ts';
import { deps, drain, FakeCalendar, FakeMailer, futureYmd, isoOf } from './fakes.ts';
import { createTestDb } from './pglite.ts';

let db: Db;
beforeEach(async () => {
  db = await createTestDb();
});
afterEach(async () => {
  await db.close();
});

const studio = { name: 'studio', source: 'etouch' };
const day = (days: number) => isoOf(futureYmd(days));
const dayBefore = (iso: string) => {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
};
// 17 h 30 UTC = 18 h 30 ou 19 h 30 à Paris : après l'heure du rappel. 10 h UTC : avant.
const evening = (iso: string) => new Date(`${dayBefore(iso)}T17:30:00Z`);
const morning = (iso: string) => new Date(`${dayBefore(iso)}T10:00:00Z`);

async function book(date: string, machines = [{ plateauKey: 'live', duration: 'halfDay', arrivalHour: 10 }] as Parameters<typeof fromSimpleBooking>[0]['machines']) {
  const input = fromSimpleBooking({
    contact: { name: 'Camille Durand', email: 'camille@marque.fr', phone: '06 12 34 56 78', company: 'Marque', message: '' },
    machines,
    date,
    technician: 'none',
    postProduction: false,
  });
  const { id } = await createWebsiteBooking(db, input, simpleQuote(input, 'none'));
  return id;
}

async function flushCreation(mailer: FakeMailer) {
  await drain(deps(db, new FakeCalendar(), mailer));
  mailer.sent = [];
}

describe('programmation', () => {
  it('à partir de 17 h la veille, une fois par réservation confirmée', async () => {
    const date = day(10);
    const id = await book(date);
    await confirmBooking(db, id, studio);
    expect(await scheduleReminders(db, morning(date))).toBe(0);
    expect(await scheduleReminders(db, evening(date))).toBe(1);
    // Le planificateur repasse toutes les 10 minutes : rien de plus.
    expect(await scheduleReminders(db, new Date(evening(date).getTime() + 600_000))).toBe(0);
  });

  it('rien pour une demande pas encore confirmée, ni pour une séance plus lointaine', async () => {
    const date = day(10);
    await book(date);
    const later = await book(day(11), [{ plateauKey: 'eclipse', duration: 'hour', arrivalHour: 11 }]);
    await confirmBooking(db, later, studio);
    expect(await scheduleReminders(db, evening(date))).toBe(0);
  });

  it('un report vers un autre jour reprogramme un rappel', async () => {
    const first = day(10);
    const id = await book(first);
    await confirmBooking(db, id, studio);
    expect(await scheduleReminders(db, evening(first))).toBe(1);
    const next = day(14);
    const bundle = (await loadBundle(db, id)) as BookingBundle;
    await rescheduleBooking(db, id, studio, {
      notifyClient: false,
      preferredDate: next,
      arrivalHour: 10,
      sessions: [{ id: bundle.sessions[0].id, sessionDate: next, arrivalHour: 10 }],
    });
    expect(await scheduleReminders(db, evening(next))).toBe(1);
  });
});

describe('envoi', () => {
  it('« À demain, 10 h » au client seul, avec l’itinéraire', async () => {
    const date = day(10);
    const id = await book(date);
    await confirmBooking(db, id, studio);
    const mailer = new FakeMailer();
    await flushCreation(mailer);
    await scheduleReminders(db, evening(date));
    await drain(deps(db, new FakeCalendar(), mailer));
    expect(mailer.sent).toHaveLength(1);
    const [mail] = mailer.sent;
    expect(mail.to).toBe('camille@marque.fr');
    expect(mail.subject).toBe('À demain, 10 h');
    expect(mail.html).toContain('Tout est prêt pour votre séance sur le plateau 01 Live.');
    expect(mail.html).toContain('Itinéraire →');
    expect(mail.html).toContain('https://www.google.com/maps/search/');
  });

  it('une réservation annulée entre-temps ne reçoit rien', async () => {
    const date = day(10);
    const id = await book(date);
    await confirmBooking(db, id, studio);
    const mailer = new FakeMailer();
    await flushCreation(mailer);
    await scheduleReminders(db, evening(date));
    await cancelBooking(db, id, studio, { notifyClient: false });
    await drain(deps(db, new FakeCalendar(), mailer));
    expect(mailer.sent).toHaveLength(0);
  });

  it('plusieurs plateaux le même jour : arrivée au plus tôt, une ligne par plateau', async () => {
    const date = day(10);
    const id = await book(date, [
      { plateauKey: 'eclipse', duration: 'hour', arrivalHour: 15 },
      { plateauKey: 'cyclorama', duration: 'h5', arrivalHour: 9 },
    ]);
    await confirmBooking(db, id, studio);
    const bundle = (await loadBundle(db, id)) as BookingBundle;
    const { subject, html } = renderReminderEmail(bundle, date, { publicUrl: 'https://booking.example' });
    expect(subject).toBe('À demain, 9 h');
    expect(html).toContain('sur les plateaux 05 Cyclorama et 02 Eclipse.');
    expect(html).toContain('9 h – 14 h');
    expect(html).toContain('15 h – 16 h');
  });
});
