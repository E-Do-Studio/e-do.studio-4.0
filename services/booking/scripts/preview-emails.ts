// Aperçus des e-mails de marque, rendus avec des réservations d'exemple :
//   node scripts/preview-emails.ts [dossier] [url publique]
// Écrit un .html par gabarit, à ouvrir dans un navigateur.
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  renderClientEmail,
  renderContactClientEmail,
  renderContactStudioEmail,
  renderReminderEmail,
  renderStudioEmail,
} from '../src/email-templates.ts';
import type { BookingBundle, Session } from '../src/types.ts';

const out = process.argv[2] ?? 'email-previews';
const ctx = { publicUrl: process.argv[3] ?? 'http://localhost:3000' };

const session = (over: Partial<Session>): Session => ({
  id: crypto.randomUUID(),
  booking_id: 'b',
  plateau_key: 'live',
  slot_type: 'half',
  hours: 4,
  session_date: '2027-03-12',
  arrival_hour: 9,
  arrival_minute: null,
  cyclo_mode: null,
  product_type: null,
  method: null,
  submethod: null,
  media: [],
  views: [],
  views_count: 0,
  quantity: 0,
  postprod_enabled: false,
  postprod_video: false,
  created_at: '',
  blocks_slot: true,
  ...over,
});

const bundle = (sessions: Session[], over: Partial<BookingBundle['booking']> = {}): BookingBundle => ({
  booking: {
    id: 'b',
    reference: 'EDO-R-7K2M9Q',
    status: 'pending',
    source: 'website',
    client_name: 'Camille Durand',
    client_first_name: 'Camille',
    client_last_name: 'Durand',
    client_email: 'camille@marque.fr',
    client_phone: '06 12 34 56 78',
    client_company: 'Marque',
    client_brand: null,
    client_billing_address: null,
    client_siren: null,
    project_type: null,
    urgency: null,
    total_estimate: 620,
    notes: 'Une vingtaine de looks, arrivée possible dès 8 h 45.',
    preferred_date: '2027-03-12',
    arrival_hour: 9,
    arrival_minute: null,
    created_at: '',
    updated_at: '',
    cancelled_at: null,
    calendar_synced_at: null,
    calendar_sync_error: null,
    ...over,
  },
  sessions,
  quote: {
    id: 'q',
    booking_id: 'b',
    reference: 'EDO-Q-7K2M9Q',
    rows: [
      { lbl: 'Live · Demi-journée (4h)', amt: 620 },
      { lbl: 'Technicien · 1h', amt: 67.5 },
    ],
    total: 687.5,
    generated_at: '',
  },
});

const one = bundle([session({})], { total_estimate: 687.5 });
const several = bundle(
  [
    session({ plateau_key: 'live', slot_type: 'half', hours: 4, arrival_hour: 10, postprod_enabled: true }),
    session({ plateau_key: 'cyclorama', slot_type: 'half', hours: 5, cyclo_mode: 'halfH', arrival_hour: 14, postprod_enabled: true }),
  ],
  { total_estimate: 1337.5 },
);
several.quote = {
  ...several.quote!,
  rows: [
    { lbl: 'Live · Demi-journée (4h)', amt: 620 },
    { lbl: 'Post-production', amt: 0, onReq: true },
    { lbl: 'Cyclorama · Cyclorama · 5h', amt: 650 },
    { lbl: 'Technicien · 1h', amt: 67.5 },
  ],
  total: 1337.5,
};
const confirmed = { ...one, booking: { ...one.booking, status: 'confirmed' as const } };
const withoutDate = {
  ...one,
  booking: { ...one.booking, status: 'draft' as const, reference: 'EDO-7K2M9Q', preferred_date: null },
  sessions: one.sessions.map((s) => ({ ...s, session_date: null, arrival_hour: null })),
};
const contact = {
  nom: 'Camille Durand',
  email: 'camille@marque.fr',
  telephone: '06 12 34 56 78',
  societe: 'Marque',
  message: 'Bonjour, nous préparons une campagne pour avril et aimerions visiter le studio.',
};

const emails = {
  '01-reservation-faite': renderClientEmail('created', one, ctx),
  '01b-reservation-faite-plusieurs-plateaux': renderClientEmail('created', several, ctx),
  '01c-demande-sans-date': renderClientEmail('created', withoutDate, ctx),
  '02-reservation-confirmee': renderClientEmail('confirmed', confirmed, ctx),
  '02b-rappel-la-veille': renderReminderEmail(confirmed, '2027-03-12', ctx),
  '03-creneau-deplace': renderClientEmail('rescheduled', confirmed, ctx, 'Le plateau Live est en maintenance le matin, nous vous proposons l’après-midi.'),
  '04-reservation-annulee': renderClientEmail('cancelled', one, ctx),
  '05-reservation-mise-a-jour': renderClientEmail('updated', confirmed, ctx),
  '06-message-recu': renderContactClientEmail(contact, ctx),
  '07-studio-nouvelle-reservation': renderStudioEmail('created', several, ctx, 'Nouvelle réservation EDO-R-7K2M9Q, Camille Durand'),
  '08-studio-contact': renderContactStudioEmail(contact, ctx),
};

await mkdir(out, { recursive: true });
for (const [name, { subject, html }] of Object.entries(emails)) {
  await writeFile(path.join(out, `${name}.html`), html);
  console.log(`${name}.html — ${subject}`);
}
