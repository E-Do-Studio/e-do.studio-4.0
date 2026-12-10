// Gabarits d'e-mail de la marque — fichier Figma « e-do.studio — Identité de
// marque », page 14 Emails. Mode Email des collections :
//   Typographie : titre 36 (interligne 1, approche −3 %), sous-titre 22
//                 (1,15, −2 %), texte 16 (1,35), légende 12 (1,4)
//   Espace      : marge 48, gouttière 16, respiration 32, bloc 64
//   Couleur     : Clair fond #FFF, texte #000, secondaire #767676, réservé #EEE
//                 Sombre fond #000, texte #FFF, secondaire #9A9A9A, réservé #1A1A1A
// Composants : En-tête (logo, catégorie entre parenthèses), Ligne (libellé gris,
// valeur noire), Bouton (une seule action par e-mail), Pied (adresse, liens,
// mention de contexte).
//
// Écrit pour les messageries, pas pour le navigateur : tableaux, styles en
// ligne, images en PNG/JPEG servies par le service (Gmail et Outlook ignorent
// le SVG). Le mode sombre passe par prefers-color-scheme là où il est lu
// (Apple Mail, iOS) ; ailleurs l'e-mail reste clair, comme dessiné.
import {
  BOOK_PLATEAUX,
  dailyOccupancyHoursFor,
  type SlotState,
} from '../../../src/lib/booking-engine.ts';
import { ARROW_FONT_FACE } from './email-arrows.ts';
import type { Booking, BookingBundle, QuoteLine, Session } from './types.ts';

// ─── Tokens ────────────────────────────────────────────────────────────────

const FONT = "'Helvetica Neue',Helvetica,Arial,sans-serif";
/** Espace fine insécable : avant ? : ; ! et entre un nombre et son unité (« 5 h », « 620 € »). */
const NB = '\u202f';
const C = { fond: '#ffffff', texte: '#000000', secondaire: '#767676', reserve: '#eeeeee' };
const S = { marge: 48, gouttiere: 16, respiration: 32, bloc: 64 };
const T = {
  titre: 'font-size:36px;line-height:36px;letter-spacing:-1.08px',
  sousTitre: 'font-size:22px;line-height:25px;letter-spacing:-0.44px',
  texte: 'font-size:16px;line-height:22px',
  legende: 'font-size:12px;line-height:17px',
};

export const STUDIO = {
  name: 'E-do studio',
  /** Le bâtiment et le parc d'abord : l'adresse postale seule ne mène pas à la bonne porte. */
  building: 'Bâtiment 6.7, Parc d’activités Victor Hugo',
  street: '69 bd Victor Hugo, 93400 Saint-Ouen',
  address: 'Bâtiment 6.7, Parc d’activités Victor Hugo, 69 bd Victor Hugo, 93400 Saint-Ouen',
  // Trait d'union insécable : « Saint-Ouen » ne se coupe pas en fin de ligne.
  access: 'Métro Garibaldi ou Mairie de Saint\u2011Ouen',
  phone: '01 44 04 11 49',
  phoneHref: 'tel:+33144041149',
  email: 'contact@e-do.studio',
  site: 'https://e-do.studio',
  terms: 'https://e-do.studio/fr/legal?doc=cgv',
  maps: 'https://www.google.com/maps/search/?api=1&query=Parc%20d%27activit%C3%A9s%20Victor%20Hugo%2C%20B%C3%A2t%206.7%2C%2069%20boulevard%20Victor%20Hugo%2C%2093400%20Saint-Ouen',
  social: [
    ['Instagram', 'https://www.instagram.com/edostudio/'],
    ['LinkedIn', 'https://www.linkedin.com/company/e-do/'],
    ['TikTok', 'https://www.tiktok.com/@edostudio'],
  ] as const,
};

/** Fichiers servis par le service sous /email/ (voir http.ts). */
export const EMAIL_ASSETS = [
  'symbole-noir.png',
  'symbole-blanc.png',
  'plateau-live.jpg',
  'plateau-eclipse.jpg',
  'plateau-horizontal.jpg',
  'plateau-vertical.jpg',
  'plateau-cyclorama.jpg',
] as const;

export interface EmailContext {
  /** URL publique du service, pour les images et le flux .ics. */
  publicUrl: string;
}

export interface RenderedEmail {
  subject: string;
  html: string;
}

// ─── Formats ───────────────────────────────────────────────────────────────

export const esc = (v: unknown) =>
  String(v ?? '').replace(
    /[&<>"']/g,
    (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string,
  );

const PLATEAU_NUMBER: Record<string, string> = {
  live: '01',
  eclipse: '02',
  horizontal: '03',
  vertical: '04',
  cyclorama: '05',
};

const plateauName = (key: string) => BOOK_PLATEAUX.find((p) => p.k === key)?.fr ?? key;

/** « 01 Live » ; la visite n'a pas de numéro. */
export const plateauLabel = (key: string) =>
  PLATEAU_NUMBER[key] ? `${PLATEAU_NUMBER[key]} ${plateauName(key)}` : plateauName(key);

const euro = (n: number) =>
  `${n.toLocaleString('fr-FR', { maximumFractionDigits: 2, minimumFractionDigits: Number.isInteger(n) ? 0 : 2 })}${NB}€ HT`;

/** Heure d'horloge, sans espace (chapitre 08 Écriture) : 9 → « 9h », 9 h 30 → « 9h30 ». */
const clock = (minutes: number) => {
  const h = Math.floor(minutes / 60) % 24;
  const m = Math.round(minutes % 60);
  return m ? `${h}h${String(m).padStart(2, '0')}` : `${h}h`;
};

/** « Jeudi 12 mars », l'année seulement si ce n'est pas l'année en cours. */
export function longDate(iso: string, now = new Date()): string {
  const d = new Date(`${iso}T12:00:00Z`);
  const text = d.toLocaleDateString('fr-FR', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    ...(d.getUTCFullYear() !== now.getUTCFullYear() ? { year: 'numeric' } : {}),
    timeZone: 'Europe/Paris',
  });
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** « 12 mars », pour les objets. */
const shortDate = (iso: string) =>
  new Date(`${iso}T12:00:00Z`).toLocaleDateString('fr-FR', {
    day: 'numeric',
    month: 'long',
    timeZone: 'Europe/Paris',
  });

const slotOf = (s: Session): SlotState => ({
  plateauKey: s.plateau_key,
  slotType: s.slot_type,
  hours: s.hours ?? undefined,
  cycloMode: s.cyclo_mode,
});

export function durationLabel(s: Session): string {
  if (s.plateau_key === 'cyclorama') {
    if (s.cyclo_mode === 'halfH') return `5${NB}h`;
    if (s.cyclo_mode === 'editorial') return `10${NB}h, éditorial`;
    return `10${NB}h`;
  }
  const h = s.hours ?? 0;
  if (s.slot_type === 'hour') return h === 1 ? '1 heure' : `${h} heures`;
  if (s.slot_type === 'half') return h && h !== 4 ? `Demi-journée (${h}${NB}h)` : 'Demi-journée';
  const days = Math.floor((h || 8) / 8);
  const rest = (h || 8) - days * 8;
  return `${days > 1 ? `${days} journées` : 'Journée'}${rest ? ` et ${rest}${NB}h` : ''}`;
}

/** « 9h–13h », ou null sans heure d'arrivée. */
export function hoursRange(s: Session): string | null {
  if (s.arrival_hour == null) return null;
  const start = s.arrival_hour * 60 + (s.arrival_minute ?? 0);
  const plateau = BOOK_PLATEAUX.find((p) => p.k === s.plateau_key);
  const length = dailyOccupancyHoursFor(slotOf(s), plateau) * 60;
  return `${clock(start)}–${clock(start + length)}`;
}

const arrival = (s: Session) =>
  s.arrival_hour == null ? null : clock(s.arrival_hour * 60 + (s.arrival_minute ?? 0));

/** Le technicien d'après le devis : site 5.0 (« Technicien · … ») ou tunnel 4.0 (équipe). */
function technicianOf(rows: QuoteLine[]): string {
  const labels: string[] = [];
  for (const { lbl } of rows) {
    if (lbl === 'Technicien · 1h') labels.push(`Oui, 1${NB}h de prise en main`);
    else if (/^Technicien · journée/.test(lbl)) labels.push('Oui, toute la journée');
    else if (/^(Opérateur machine|Styliste)/.test(lbl)) labels.push(lbl.replace(/ · /g, ', '));
  }
  return labels.length ? labels.join(' + ') : 'Non';
}

const firstName = (b: Booking) =>
  b.client_first_name?.trim() || b.client_name?.trim().split(/\s+/).slice(0, -1)[0] || '';

const greeting = (b: Booking) => {
  const name = firstName(b);
  return name ? `Bonjour ${name},` : 'Bonjour,';
};

/** « Live + Eclipse, 12 mars » pour les objets. */
function subjectSlot(bundle: BookingBundle): string {
  const names = [...new Set(bundle.sessions.map((s) => plateauName(s.plateau_key)))].join(' + ');
  const date = bundle.sessions.find((s) => s.session_date)?.session_date ?? bundle.booking.preferred_date;
  return date ? `${names}, ${shortDate(date)}` : names || bundle.booking.reference;
}

const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

// ─── Composants ────────────────────────────────────────────────────────────

const px = `padding-left:${S.marge}px;padding-right:${S.marge}px`;

/** Bloc vertical du corps, séparé du précédent par la respiration. */
const block = (inner: string, top = S.respiration) =>
  `<tr><td class="px" style="${px};padding-top:${top}px">${inner}</td></tr>`;

const p = (text: string, tone: 'texte' | 'secondaire' = 'texte') =>
  `<p class="${tone === 'texte' ? 'fg' : 'mute'}" style="margin:0;font-family:${FONT};${T.texte};color:${C[tone]}">${text}</p>`;

function header(category: string, ctx: EmailContext): string {
  const logo = (file: string, cls: string, hidden: boolean) =>
    `<img class="${cls}" src="${ctx.publicUrl}/email/${file}" width="18" height="18" alt="" style="display:${hidden ? 'none' : 'block'};width:18px;height:18px;border:0"${hidden ? ' aria-hidden="true"' : ''}>`;
  return `<tr><td class="px" style="${px};padding-top:${S.respiration}px;padding-bottom:${S.respiration}px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>
<td style="vertical-align:middle"><table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
<td style="vertical-align:middle;width:18px">${logo('symbole-noir.png', 'logo-clair', false)}<!--[if !mso]><!-->${logo('symbole-blanc.png', 'logo-sombre', true)}<!--<![endif]--></td>
<td class="fg" style="vertical-align:middle;padding-left:7px;font-family:${FONT};font-size:18px;line-height:18px;font-weight:700;letter-spacing:-0.36px;color:${C.texte};white-space:nowrap">E-do studio</td>
</tr></table></td>
<td class="mute" align="right" style="vertical-align:middle;font-family:${FONT};${T.legende};color:${C.secondaire};white-space:nowrap">(${esc(category)})</td>
</tr></table></td></tr>`;
}

const title = (text: string) =>
  `<h1 class="fg title" style="margin:0;font-family:${FONT};${T.titre};font-weight:400;color:${C.texte}">${esc(text)}</h1>`;

const subtitle = (text: string) =>
  `<h2 class="fg" style="margin:0;font-family:${FONT};${T.sousTitre};font-weight:400;color:${C.texte}">${esc(text)}</h2>`;

/** Salutation, ligne vide, texte : comme le bloc de texte des gabarits. */
const intro = (hello: string, ...paragraphs: string[]) =>
  [p(esc(hello)), ...paragraphs.map((t) => p(esc(t)))].join(
    `<div style="height:22px;line-height:22px;font-size:1px">&nbsp;</div>`,
  );

export type Row = [label: string, value: string, opts?: { html?: boolean }];

/** Récapitulatif : fond réservé, padding 24, une Ligne par entrée, 10 entre elles. */
function panel(rows: Row[]): string {
  const lines = rows
    .map(
      ([label, value, opts], i) => `<tr>
<td class="mute lbl" width="160" style="width:160px;padding-top:${i ? 10 : 0}px;padding-right:${S.gouttiere}px;vertical-align:top;font-family:${FONT};${T.texte};color:${C.secondaire}">${esc(label)}</td>
<td class="fg val" style="padding-top:${i ? 10 : 0}px;vertical-align:top;font-family:${FONT};${T.texte};color:${C.texte}">${opts?.html ? value : esc(value)}</td>
</tr>`,
    )
    .join('');
  return `<table role="presentation" class="panel" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${C.reserve}"><tr><td style="padding:24px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">${lines}</table>
</td></tr></table>`;
}

/** Texte libre dans le fond réservé (message reproduit tel quel). */
const quoteBlock = (text: string) =>
  `<table role="presentation" class="panel" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${C.reserve}"><tr><td class="fg" style="padding:24px;font-family:${FONT};${T.texte};color:${C.texte};white-space:pre-wrap">${esc(text)}</td></tr></table>`;

/** L'unique action de l'e-mail. */
const button = (label: string, href: string) =>
  `<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td class="btn" style="background:${C.texte}"><a class="btn-a" href="${esc(href)}" style="display:inline-block;padding:16px 24px;font-family:${FONT};${T.texte};color:${C.fond};text-decoration:none">${esc(label)}</a></td></tr></table>`;

const link = (label: string, href: string, tone: 'texte' | 'secondaire' = 'texte') =>
  `<a class="${tone === 'texte' ? 'fg' : 'mute'}" href="${esc(href)}" style="color:${C[tone]};text-decoration:none">${esc(label)}</a>`;

function footer(mention: string): string {
  const small = `font-family:${FONT};${T.legende}`;
  const links = [...STUDIO.social.map(([l, h]) => link(l, h)), link('e-do.studio →', STUDIO.site)].join(
    '&nbsp;&nbsp;&nbsp;',
  );
  return `<tr><td class="px" style="${px};padding-top:${S.bloc}px;padding-bottom:${S.marge}px">
<p class="fg" style="margin:0;${small};color:${C.texte}">${esc(STUDIO.name)}<br>${esc(STUDIO.building)}<br>${esc(STUDIO.street)}<br>${link(STUDIO.phone, STUDIO.phoneHref)}<br>${link(STUDIO.email, `mailto:${STUDIO.email}`)}</p>
<p class="fg" style="margin:16px 0 0;${small};color:${C.texte}">${links}</p>
<p class="mute" style="margin:16px 0 0;${small};color:${C.secondaire}">${esc(mention)}</p>
</td></tr>`;
}

function photo(session: Session | undefined, ctx: EmailContext): string {
  const key = session?.plateau_key;
  if (!key || !EMAIL_ASSETS.includes(`plateau-${key}.jpg` as (typeof EMAIL_ASSETS)[number])) return '';
  return `<tr><td style="padding:0;font-size:0;line-height:0"><img src="${ctx.publicUrl}/email/plateau-${key}.jpg" width="600" height="360" alt="${esc(`Le plateau ${plateauName(key)}`)}" class="photo" style="display:block;width:100%;max-width:600px;height:auto;border:0"></td></tr>`;
}

/** Le cadre commun : 600 px, fond clair, en-tête, corps, pied. */
function layout(opts: {
  subject: string;
  preheader: string;
  category: string;
  body: string;
  mention: string;
  ctx: EmailContext;
  hero?: string;
}): string {
  return `<!doctype html>
<html lang="fr" xmlns="http://www.w3.org/1999/xhtml">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="x-apple-disable-message-reformatting">
<meta name="color-scheme" content="light dark">
<meta name="supported-color-schemes" content="light dark">
<title>${esc(opts.subject)}</title>
<style>
body{margin:0;padding:0;background:${C.fond};-webkit-text-size-adjust:100%}
a{text-decoration:none}
@media (max-width:480px){
.px{padding-left:24px!important;padding-right:24px!important}
.title{font-size:30px!important;line-height:30px!important}
.lbl,.val{display:block!important;width:auto!important}
.val{padding-top:2px!important}
}
@media (prefers-color-scheme:dark){
body,.bg{background:#000000!important}
.fg{color:#ffffff!important}
.mute{color:#9a9a9a!important}
.panel{background:#1a1a1a!important}
.btn{background:#ffffff!important}
.btn-a{color:#000000!important}
.logo-clair{display:none!important}
.logo-sombre{display:block!important}
}
</style>
<style>
${ARROW_FONT_FACE}
@media screen{body *{font-family:'E-Do Arrows',${FONT}!important}}
</style>
</head>
<body class="bg" style="margin:0;padding:0;background:${C.fond}">
<div style="display:none;max-height:0;overflow:hidden;mso-hide:all">${esc(opts.preheader)}${'&#8199;&#847;'.repeat(40)}</div>
<table role="presentation" class="bg" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${C.fond}"><tr><td align="center">
<table role="presentation" class="bg" width="600" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:600px;background:${C.fond}">
${header(opts.category, opts.ctx)}
${opts.hero ?? ''}
${opts.body}
${footer(opts.mention)}
</table>
</td></tr></table>
</body>
</html>`;
}

// ─── Récapitulatif de réservation ───────────────────────────────────────────

/** Ligne « Adresse » d'un seul tenant, comme dans Figma : un retour forcé laissait « Hugo » seul. */
const addressRow: Row = [
  'Adresse',
  esc(`${STUDIO.building}, ${STUDIO.street}`).replace(
    /Saint-Ouen/,
    '<span style="white-space:nowrap">Saint-Ouen</span>',
  ),
  { html: true },
];

/**
 * Une réservation avec date est faite dès sa création : le créneau est
 * retenu (`pending`), le studio n'a rien à valider. Seule une demande sans
 * date (`draft`) attend l'équipe.
 */
export const isReserved = (b: { status: string }) =>
  b.status === 'pending' || b.status === 'confirmed';

/**
 * Les Lignes du récapitulatif. Une machine : Plateau, Date, Arrivée, Durée
 * (ou Horaires une fois confirmée). Plusieurs : Date si commune, puis une
 * ligne par machine (« 02 Eclipse » : « 1 heure, 11h–12h »).
 */
export function bookingRows(bundle: BookingBundle, mode: 'demande' | 'confirmee'): Row[] {
  const { booking, sessions, quote } = bundle;
  const rows: Row[] = [['Référence', booking.reference]];
  const dates = [...new Set(sessions.map((s) => s.session_date ?? booking.preferred_date))];
  const commonDate = dates.length === 1 ? dates[0] : undefined;

  if (sessions.length === 1) {
    const s = sessions[0];
    const date = s.session_date ?? booking.preferred_date;
    rows.push(['Plateau', plateauLabel(s.plateau_key)]);
    rows.push(['Date', date ? longDate(date) : 'À définir avec l’équipe']);
    if (mode === 'confirmee') {
      const range = hoursRange(s);
      if (range) rows.push(['Horaires', range]);
      else rows.push(['Durée', durationLabel(s)]);
    } else {
      if (arrival(s)) rows.push(['Arrivée', arrival(s) as string]);
      rows.push(['Durée', durationLabel(s)]);
    }
  } else {
    rows.push(['Date', commonDate ? longDate(commonDate) : commonDate === null ? 'À définir avec l’équipe' : 'Selon le plateau']);
    for (const s of sessions) {
      const date = s.session_date ?? booking.preferred_date;
      const parts = [
        commonDate === undefined && date ? longDate(date) : null,
        durationLabel(s),
        hoursRange(s),
      ].filter(Boolean);
      rows.push([plateauLabel(s.plateau_key), parts.join(', ')]);
    }
  }

  rows.push(['Technicien', technicianOf(quote?.rows ?? [])]);
  const postprod = sessions.some((s) => s.postprod_enabled);
  if (mode === 'demande' || postprod) {
    rows.push(['Post-production', postprod ? 'Oui, chiffrée sur devis' : 'Non']);
  }
  const total = booking.total_estimate ?? quote?.total ?? null;
  rows.push([mode === 'confirmee' ? 'Total' : 'Estimation', total ? euro(Number(total)) : 'Sur devis']);
  return rows;
}

// ─── E-mails au client ───────────────────────────────────────────────────

export type ClientTemplate = 'created' | 'confirmed' | 'rescheduled' | 'cancelled' | 'updated';

export function renderClientEmail(
  template: ClientTemplate,
  bundle: BookingBundle,
  ctx: EmailContext,
  message: string | null = null,
): RenderedEmail {
  const b = bundle.booking;
  const several = bundle.sessions.length > 1;
  const studioNote = message
    ? block(subtitle('Le mot de l’équipe')) + block(quoteBlock(message), 16)
    : '';
  const question = block(p(`Une question${NB}? Répondez simplement à cet email.`, 'secondaire'));
  const mention = 'Vous recevez cet email à la suite de votre demande sur e-do.studio.';

  // Une réservation avec date reçoit « C’est réservé » dès sa création.
  if (template === 'confirmed' || (template === 'created' && isReserved(b))) {
    const first = bundle.sessions[0];
    const range = first ? hoursRange(first) : null;
    const subject = `C’est réservé${NB}: ${subjectSlot(bundle)}`;
    return {
      subject,
      html: layout({
        subject,
        preheader: capitalize([range, 'bâtiment 6.7, Parc d’activités Victor Hugo, Saint-Ouen'].filter(Boolean).join(', ')) + '.',
        category: 'Réservation',
        ctx,
        mention,
        hero: photo(first, ctx),
        body: [
          block(title('C’est réservé')),
          block(intro(greeting(b), several
            ? 'Vos créneaux sont confirmés. Les plateaux sont préparés avant votre arrivée.'
            : 'Votre créneau est confirmé. Le plateau est préparé avant votre arrivée.')),
          block(panel(bookingRows(bundle, 'confirmee'))),
          block(button('Ajouter au calendrier →', `${ctx.publicUrl}/v1/public/ical/${encodeURIComponent(b.reference)}`)),
          studioNote,
          block(subtitle('Préparer votre venue')),
          block(panel([
            addressRow,
            ['Accès', STUDIO.access],
          ]), 16),
          block(p(`Pour décaler ou annuler, répondez à cet email. ${link('Conditions d’annulation sur e-do.studio →', STUDIO.terms, 'secondaire')}`, 'secondaire')),
        ].join('\n'),
      }),
    };
  }

  // Demande sans date : rien n'est retenu tant que l'équipe n'a pas fixé le créneau.
  if (template === 'created') {
    const subject = `Demande reçue${NB}: ${subjectSlot(bundle)}`;
    return {
      subject,
      html: layout({
        subject,
        preheader: `Référence ${b.reference}. Confirmation à suivre.`,
        category: 'Réservation',
        ctx,
        mention,
        body: [
          block(title('Demande reçue'), S.bloc),
          block(intro(
            greeting(b),
            `Merci pour votre demande. Nous revenons vers vous pour fixer la date et réserver ${several ? 'les plateaux' : 'le plateau'}.`,
          )),
          block(panel(bookingRows(bundle, 'demande'))),
          question,
        ].join('\n'),
      }),
    };
  }

  const copy = {
    rescheduled: {
      subject: `Créneau déplacé${NB}: ${subjectSlot(bundle)}`,
      preheader: 'Votre nouveau créneau, et l’invitation de votre agenda mise à jour.',
      title: 'Créneau déplacé',
      text: `Votre réservation a été déplacée. Voici le nouveau créneau${NB}; l’invitation jointe met votre agenda à jour.`,
    },
    cancelled: {
      subject: `Réservation annulée${NB}: ${b.reference}`,
      preheader: 'Nous ne pouvons pas donner suite à ce créneau.',
      title: 'Réservation annulée',
      text: 'Nous ne pouvons pas donner suite à votre demande pour ce créneau. Répondez à cet email ou appelez-nous pour trouver une autre date.',
    },
    updated: {
      subject: `Réservation mise à jour${NB}: ${subjectSlot(bundle)}`,
      preheader: `Référence ${b.reference}. Le récapitulatif à jour.`,
      title: 'Réservation mise à jour',
      text: 'Votre réservation a été modifiée. Voici le récapitulatif à jour.',
    },
  }[template];

  return {
    subject: copy.subject,
    html: layout({
      subject: copy.subject,
      preheader: copy.preheader,
      category: 'Réservation',
      ctx,
      mention,
      body: [
        block(title(copy.title), S.bloc),
        block(intro(greeting(b), copy.text)),
        studioNote,
        block(panel(bookingRows(bundle, isReserved(b) ? 'confirmee' : 'demande'))),
        template === 'cancelled'
          ? block(p(`Pour une autre date${NB}: ${link(STUDIO.phone, STUDIO.phoneHref, 'secondaire')}.`, 'secondaire'))
          : question,
      ].join('\n'),
    }),
  };
}

/**
 * Libellé de devis lisible : le moteur écrit « Cyclorama · Cyclorama · 5h »
 * (préfixe du plateau + libellé du mode) et « 4h » sans espace ; l'e-mail
 * affiche « Cyclorama, 5 h ».
 */
export function quoteLabel(lbl: string): string {
  return lbl
    .split(' · ')
    .filter((part, i, all) => part !== all[i - 1])
    .join(', ')
    .replace(/(\d)h\b/g, `$1${NB}h`);
}

// ─── Rappel la veille ─────────────────────────────────────────────────────

/**
 * « À demain, 9h » : la veille de la séance, le jour, l'heure d'arrivée,
 * l'adresse et le téléphone du jour ; une seule action, l'itinéraire. Pour une
 * réservation sur plusieurs jours, `date` dit quelle journée est rappelée.
 */
export function renderReminderEmail(bundle: BookingBundle, date: string, ctx: EmailContext): RenderedEmail {
  const b = bundle.booking;
  const today = bundle.sessions
    .filter((s) => (s.session_date ?? b.preferred_date) === date && s.arrival_hour != null)
    .sort((x, y) => (x.arrival_hour ?? 0) * 60 + (x.arrival_minute ?? 0) - ((y.arrival_hour ?? 0) * 60 + (y.arrival_minute ?? 0)));
  const first = today[0];
  const start = first ? (arrival(first) as string) : null;
  const names = today.map((s) => plateauLabel(s.plateau_key));
  const where =
    names.length > 1
      ? `les plateaux ${names.slice(0, -1).join(', ')} et ${names.at(-1)}`
      : `le plateau ${names[0] ?? ''}`;
  const subject = start ? `À demain, ${start}` : 'À demain';
  const rows: Row[] = [['Arrivée', [longDate(date), start].filter(Boolean).join(', ')]];
  if (today.length > 1) {
    for (const s of today) rows.push([plateauLabel(s.plateau_key), hoursRange(s) ?? durationLabel(s)]);
  }
  rows.push(addressRow);
  rows.push(['Téléphone', link(STUDIO.phone, STUDIO.phoneHref), { html: true }]);
  return {
    subject,
    html: layout({
      subject,
      preheader: 'Adresse, accès et contact du jour.',
      category: 'Réservation',
      ctx,
      mention: 'Vous recevez cet email à la suite de votre demande sur e-do.studio.',
      body: [
        block(title(subject), S.bloc),
        block(intro(greeting(b), `Tout est prêt pour votre séance sur ${where}. Voici l’adresse et le contact du jour.`)),
        block(panel(rows)),
        block(button('Itinéraire →', STUDIO.maps)),
      ].join('\n'),
    }),
  };
}

// ─── E-mails au studio ───────────────────────────────────────────────────

const STUDIO_TITLE: Record<ClientTemplate, string> = {
  created: 'Nouvelle demande',
  confirmed: 'Réservation confirmée',
  rescheduled: 'Créneau déplacé',
  cancelled: 'Réservation annulée',
  updated: 'Réservation mise à jour',
};

/** Copie interne : le client, la réservation, le devis ligne à ligne. */
export function renderStudioEmail(
  template: ClientTemplate,
  bundle: BookingBundle,
  ctx: EmailContext,
  subject: string,
  message: string | null = null,
): RenderedEmail {
  const b = bundle.booking;
  const client: Row[] = [
    ['Nom', b.client_name],
    ...(b.client_company ? ([['Société', b.client_company]] as Row[]) : []),
    ['Email', link(b.client_email, `mailto:${b.client_email}`), { html: true }],
    ...(b.client_phone
      ? ([['Téléphone', link(b.client_phone, `tel:${b.client_phone.replace(/[^\d+]/g, '')}`), { html: true }]] as Row[])
      : []),
    ...(b.client_brand ? ([['Marque', b.client_brand]] as Row[]) : []),
    ...(b.client_siren ? ([['SIREN', b.client_siren]] as Row[]) : []),
    ...(b.client_billing_address ? ([['Facturation', b.client_billing_address]] as Row[]) : []),
  ];
  const statusLabel = { draft: 'Demande sans créneau', pending: 'Réservée', confirmed: 'Confirmée', cancelled: 'Annulée' }[b.status];
  const quote: Row[] = (bundle.quote?.rows ?? []).map((r) => [
    quoteLabel(r.lbl),
    r.onReq ? 'Sur demande' : euro(r.amt),
  ]);
  if (bundle.quote) quote.push(['Total', euro(Number(bundle.quote.total))]);

  return {
    subject,
    html: layout({
      subject,
      preheader: `${b.client_name}${b.client_company ? `, ${b.client_company}` : ''}, ${subjectSlot(bundle)}`,
      category: 'Studio',
      ctx,
      mention: 'Copie interne du service de réservation. Répondre écrit directement au client.',
      body: [
        block(title(template === 'created' && isReserved(b) ? 'Nouvelle réservation' : STUDIO_TITLE[template]), S.bloc),
        block(p(esc(`${statusLabel}. Référence ${b.reference}.`))),
        message ? block(subtitle('Message envoyé au client')) + block(quoteBlock(message), 16) : '',
        block(subtitle('Client')),
        block(panel(client), 16),
        block(subtitle('Réservation')),
        block(panel(bookingRows(bundle, isReserved(b) ? 'confirmee' : 'demande')), 16),
        b.notes ? block(subtitle('Message du client')) + block(quoteBlock(b.notes), 16) : '',
        quote.length ? block(subtitle('Devis')) + block(panel(quote), 16) : '',
      ].join('\n'),
    }),
  };
}

// ─── Formulaire de contact ───────────────────────────────────────────────

export interface ContactMessage {
  nom: string;
  email: string;
  telephone: string;
  societe: string;
  message: string;
}

export function renderContactClientEmail(m: ContactMessage, ctx: EmailContext): RenderedEmail {
  const subject = 'Message reçu';
  const name = m.nom.trim().split(/\s+/)[0];
  return {
    subject,
    html: layout({
      subject,
      preheader: 'Nous lisons chaque message et revenons vers vous.',
      category: 'Contact',
      ctx,
      mention: 'Vous recevez cet email à la suite de votre message sur e-do.studio.',
      body: [
        block(title('Message reçu'), S.bloc),
        block(intro(
          name ? `Bonjour ${name},` : 'Bonjour,',
          'Merci de nous avoir écrit. Nous lisons chaque message et revenons vers vous rapidement. Pour rappel, voici ce que vous nous avez envoyé.',
        )),
        block(quoteBlock(m.message)),
        block(p(`Pour une demande urgente${NB}: ${link(STUDIO.phone, STUDIO.phoneHref, 'secondaire')}.`, 'secondaire')),
      ].join('\n'),
    }),
  };
}

export function renderContactStudioEmail(m: ContactMessage, ctx: EmailContext): RenderedEmail {
  const subject = `Contact${NB}: ${m.nom}`;
  const rows: Row[] = [
    ['Nom', m.nom],
    ...(m.societe ? ([['Société', m.societe]] as Row[]) : []),
    ['Email', link(m.email, `mailto:${m.email}`), { html: true }],
    ...(m.telephone
      ? ([['Téléphone', link(m.telephone, `tel:${m.telephone.replace(/[^\d+]/g, '')}`), { html: true }]] as Row[])
      : []),
  ];
  return {
    subject,
    html: layout({
      subject,
      preheader: `${m.nom}${m.societe ? `, ${m.societe}` : ''}${NB}: ${m.message.slice(0, 90)}`,
      category: 'Studio',
      ctx,
      mention: 'Copie interne du formulaire de contact. Répondre écrit directement à l’expéditeur.',
      body: [
        block(title('Nouveau message'), S.bloc),
        block(panel(rows)),
        block(quoteBlock(m.message)),
      ].join('\n'),
    }),
  };
}
