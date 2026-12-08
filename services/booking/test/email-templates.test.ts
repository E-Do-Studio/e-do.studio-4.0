// Gabarits de l'identité de marque (page 14 Emails du fichier Figma).
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cancelBooking, confirmBooking, createWebsiteBooking, loadBundle } from '../src/bookings.ts';
import type { Db } from '../src/db.ts';
import {
  bookingRows,
  durationLabel,
  hoursRange,
  quoteLabel,
  renderClientEmail,
  renderContactClientEmail,
  renderStudioEmail,
} from '../src/email-templates.ts';
import { fromSimpleBooking, simpleQuote } from '../src/quote.ts';
import type { BookingBundle, Session } from '../src/types.ts';
import { deps, drain, FakeCalendar, FakeMailer, futureYmd, isoOf } from './fakes.ts';
import { createTestDb } from './pglite.ts';

const ctx = { publicUrl: 'https://booking.example' };
let db: Db;

beforeEach(async () => {
  db = await createTestDb();
});
afterEach(async () => {
  await db.close();
});

async function book(
  machines: Parameters<typeof fromSimpleBooking>[0]['machines'],
  technician: 'none' | 'hour' | 'fullDay' = 'hour',
  date: string | null = isoOf(futureYmd(12)),
) {
  const input = fromSimpleBooking({
    contact: { name: 'Camille Durand', email: 'camille@marque.fr', phone: '06 12 34 56 78', company: 'Marque & Fils', message: '<b>20 looks</b>' },
    machines,
    date,
    technician,
    postProduction: true,
  });
  const { id } = await createWebsiteBooking(db, input, simpleQuote(input, technician));
  return { id, bundle: (await loadBundle(db, id)) as BookingBundle };
}

describe('récapitulatif', () => {
  it('une machine : plateau, date, arrivée, durée ; confirmée : horaires et total', async () => {
    const { bundle } = await book([{ plateauKey: 'live', duration: 'halfDay', arrivalHour: 10 }]);
    const labels = (rows: ReturnType<typeof bookingRows>) => rows.map(([l]) => l);
    expect(labels(bookingRows(bundle, 'demande'))).toEqual([
      'Référence', 'Plateau', 'Date', 'Arrivée', 'Durée', 'Technicien', 'Post-production', 'Estimation',
    ]);
    const confirmed = bookingRows(bundle, 'confirmee');
    expect(labels(confirmed)).toEqual(['Référence', 'Plateau', 'Date', 'Horaires', 'Technicien', 'Post-production', 'Total']);
    expect(confirmed.find(([l]) => l === 'Horaires')?.[1]).toBe('10h–14h');
    expect(confirmed.find(([l]) => l === 'Technicien')?.[1]).toBe('Oui, 1\u202fh de prise en main');
    expect(confirmed.find(([l]) => l === 'Total')?.[1]).toBe('687,50\u202f€ HT');
  });

  it('plusieurs machines : la date une fois, puis une ligne par machine', async () => {
    const { bundle } = await book(
      [
        { plateauKey: 'live', duration: 'day', arrivalHour: 10 },
        { plateauKey: 'cyclorama', duration: 'h5', arrivalHour: 9 },
      ],
      'none',
    );
    const rows = bookingRows(bundle, 'demande');
    expect(rows.find(([l]) => l === '01 Live')?.[1]).toBe('Journée, 10h–18h');
    expect(rows.find(([l]) => l === '05 Cyclorama')?.[1]).toBe('5\u202fh, 9h–14h');
    expect(rows.find(([l]) => l === 'Technicien')?.[1]).toBe('Non');
    expect(rows.filter(([l]) => l === 'Date')).toHaveLength(1);
  });

  it('durées et libellés de devis lisibles', () => {
    const s = (over: Partial<Session>) => ({ plateau_key: 'live', slot_type: 'hour', hours: 1, cyclo_mode: null, arrival_hour: 10, arrival_minute: 30, ...over }) as Session;
    expect(durationLabel(s({}))).toBe('1 heure');
    expect(durationLabel(s({ slot_type: 'full', hours: 16 }))).toBe('2 journées');
    expect(durationLabel(s({ plateau_key: 'cyclorama', cyclo_mode: 'fullH' }))).toBe('10\u202fh');
    expect(hoursRange(s({}))).toBe('10h30–11h30');
    expect(quoteLabel('Cyclorama · Cyclorama · 5h')).toBe('Cyclorama, 5\u202fh');
    expect(quoteLabel('Live · Demi-journée (4h)')).toBe('Live, Demi-journée (4\u202fh)');
  });
});

describe('gabarits', () => {
  it('une réservation avec date reçoit « C’est réservé » dès sa création', async () => {
    const { bundle } = await book([{ plateauKey: 'eclipse', duration: 'hour', arrivalHour: 11 }]);
    expect(bundle.booking.status).toBe('pending');
    const { subject, html } = renderClientEmail('created', bundle, ctx);
    expect(subject).toMatch(/^C’est réservé\u202f: Eclipse, \d+ \S+$/);
    expect(html).toContain('Votre créneau est confirmé.');
    expect(html).not.toMatch(/Demande reçue|Rien n’est réservé|Confirmation à suivre/);
    const studio = renderStudioEmail('created', bundle, ctx, 'Nouvelle réservation');
    expect(studio.html).toContain(`Réservée. Référence ${bundle.booking.reference}.`);
    expect(studio.html).not.toContain('En attente de confirmation');
  });

  it('« Demande reçue » sans date : objet, préheader, prénom, images servies par le service', async () => {
    const { bundle } = await book([{ plateauKey: 'eclipse', duration: 'hour', arrivalHour: null }], 'hour', null);
    expect(bundle.booking.status).toBe('draft');
    const { subject, html } = renderClientEmail('created', bundle, ctx);
    expect(subject).toBe('Demande reçue\u202f: Eclipse');
    expect(html).toContain(`Référence ${bundle.booking.reference}. Confirmation à suivre.`);
    expect(html).toContain('Bonjour Camille,');
    expect(html).toContain('https://booking.example/email/symbole-noir.png');
    expect(html).toContain('(Réservation)');
    // Aucun SVG : Gmail et Outlook ne l'affichent pas.
    expect(html).not.toMatch(/\.svg|<svg/);
  });

  it('« C’est réservé » : photo du plateau, un seul bouton vers le flux .ics', async () => {
    const { bundle } = await book([{ plateauKey: 'vertical', duration: 'halfDay', arrivalHour: 10 }]);
    const { subject, html } = renderClientEmail('confirmed', bundle, ctx);
    expect(subject).toMatch(/^C’est réservé\u202f: Vertical, /);
    expect(html).toContain('https://booking.example/email/plateau-vertical.jpg');
    expect(html).toContain(`https://booking.example/v1/public/ical/${bundle.booking.reference}`);
    expect(html.match(/class="btn"/g)).toHaveLength(1);
    expect(html).toContain('Préparer votre venue');
  });

  it('échappe tout ce qui vient du client', async () => {
    const { bundle } = await book([{ plateauKey: 'live', duration: 'hour', arrivalHour: 12 }]);
    const { html } = renderStudioEmail('created', bundle, ctx, 'Nouvelle réservation');
    expect(html).toContain('&lt;b&gt;20 looks&lt;/b&gt;');
    expect(html).toContain('Marque &amp; Fils');
    expect(html).not.toContain('<b>20 looks</b>');
    const contact = renderContactClientEmail(
      { nom: '<script>', email: 'a@b.fr', telephone: '', societe: '', message: '"><img src=x>' },
      ctx,
    );
    expect(contact.html).not.toContain('<script>');
    expect(contact.html).not.toContain('<img src=x>');
  });
});

describe('envoi', () => {
  it('confirmer avec notifyClient envoie « C’est réservé » au client et une copie au studio', async () => {
    const { id, bundle } = await book([{ plateauKey: 'live', duration: 'hour', arrivalHour: 15 }]);
    const mailer = new FakeMailer();
    const d = { ...deps(db, new FakeCalendar(), mailer), publicUrl: ctx.publicUrl };
    await drain(d);
    mailer.sent = [];
    await confirmBooking(db, id, { name: 'studio', source: 'etouch' }, { notifyClient: true });
    await drain(d);
    const client = mailer.sent.find((m) => m.to === 'camille@marque.fr');
    expect(client?.subject).toMatch(/^C’est réservé\u202f: Live, /);
    expect(client?.attachments?.[0]?.content).toContain('METHOD:REQUEST');
    expect(mailer.sent.find((m) => m.to === 'contact@e-do.studio')?.subject).toBe(
      `Réservation confirmée\u202f: ${bundle.booking.reference}`,
    );
  });

  it('confirmer sans notifyClient ne prévient personne, comme avant', async () => {
    const { id } = await book([{ plateauKey: 'live', duration: 'hour', arrivalHour: 16 }]);
    const mailer = new FakeMailer();
    const d = deps(db, new FakeCalendar(), mailer);
    await drain(d);
    mailer.sent = [];
    await confirmBooking(db, id, { name: 'studio', source: 'etouch' });
    await drain(d);
    expect(mailer.sent).toHaveLength(0);
  });

  it('une annulation garde le gabarit et l’objet du studio', async () => {
    const { id, bundle } = await book([{ plateauKey: 'live', duration: 'hour', arrivalHour: 17 }]);
    const mailer = new FakeMailer();
    const d = deps(db, new FakeCalendar(), mailer);
    await drain(d);
    mailer.sent = [];
    await cancelBooking(db, id, { name: 'studio', source: 'etouch' }, { notifyClient: true });
    await drain(d);
    expect(mailer.sent.find((m) => m.to === 'camille@marque.fr')?.subject).toBe(
      `Réservation annulée\u202f: ${bundle.booking.reference}`,
    );
    expect(mailer.sent.find((m) => m.to === 'contact@e-do.studio')?.subject).toBe(
      `Réservation annulée\u202f: ${bundle.booking.reference}`,
    );
  });
});
