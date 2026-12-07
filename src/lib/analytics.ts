import type { PostHog } from 'posthog-js';
import type {
  AnalyticsEvent,
  AnalyticsEvents,
  CtaId,
} from './analytics-events';
import type { CookieConsent } from './use-cookie-consent';
import { afterLoad } from './after-load';

const PROJECT_TOKEN = import.meta.env.VITE_POSTHOG_PROJECT_TOKEN?.trim();
// Proxy géré par PostHog sur un sous-domaine du site : les bloqueurs de pub
// ne filtrent pas `d.e-do.studio`, et l'IP du visiteur arrive intacte (géoloc,
// hash du mode cookieless). Toujours lui en production, quelle que soit la
// variable d'environnement. En dev, hôte direct, surchargeable (faux serveur
// de test).
const API_HOST = import.meta.env.DEV
  ? import.meta.env.VITE_POSTHOG_HOST?.trim() || 'https://eu.i.posthog.com'
  : 'https://d.e-do.studio';

// Le SDK n'est plus dans le bundle d'entrée. Importé statiquement, il y
// pesait le quart du JavaScript (~310 Ko de source, mesuré au sourcemap), à
// télécharger, analyser et évaluer avant l'hydratation de CHAQUE page — sur un
// site dont l'accueil mobile avait un LCP p75 de 2,8 s et /en un INP de 858 ms
// (issue #401). Il arrive maintenant en morceau séparé, une fois la page
// hydratée et le fil principal au repos.
//
// Tout appel antérieur est mis en file et rejoué dans l'ordre à l'arrivée du
// SDK : un `capture` ou un `captureException` émis pendant le chargement n'est
// pas perdu, il est retardé.
let started = false;
let client: PostHog | null = null;
const pending: ((ph: PostHog) => void)[] = [];

function withClient(fn: (ph: PostHog) => void): void {
  if (client) fn(client);
  else pending.push(fn);
}

// Les erreurs non rattrapées levées AVANT l'arrivée du SDK — une erreur
// d'hydratation, typiquement, la plus utile de toutes — ne passeraient par
// aucun de ses gestionnaires : ils ne sont pas encore posés. On les retient
// ici et on les lui transmet à l'initialisation ; ses propres gestionnaires
// prennent le relais ensuite.
const earlyErrors: unknown[] = [];
const onEarlyError = (e: ErrorEvent) => earlyErrors.push(e.error ?? e.message);
const onEarlyRejection = (e: PromiseRejectionEvent) =>
  earlyErrors.push(e.reason);
if (typeof window !== 'undefined' && PROJECT_TOKEN) {
  window.addEventListener('error', onEarlyError);
  window.addEventListener('unhandledrejection', onEarlyRejection);
}

export function isPostHogEnabled(): boolean {
  return Boolean(PROJECT_TOKEN);
}

/**
 * Démarre PostHog quel que soit le consentement.
 *
 * `cookieless_mode: 'on_reject'` : tant que le visiteur n'a pas accepté (refus
 * ou bannière ignorée), le SDK n'écrit ni cookie ni stockage et l'identité est
 * un hash calculé côté serveur — pageviews et événements de tunnel restent
 * comptés, sans replay ni profil. Sans ce mode, tout visiteur n'ayant pas
 * accepté disparaissait des funnels, qui ne mesuraient plus que les
 * consentants. Exige l'option « cookieless server hash » dans le projet
 * PostHog, faute de quoi ces événements sont jetés à l'ingestion.
 */
export function startPostHog(): void {
  if (started || !PROJECT_TOKEN) return;
  if (typeof window === 'undefined') return;
  started = true;
  afterLoad(() => {
    import('posthog-js')
      .then(({ default: posthog }) => initPostHog(posthog, PROJECT_TOKEN))
      .catch((error) => {
        // Rien à rapporter ailleurs : c'est le rapporteur qui manque. Un
        // bloqueur qui filtre le morceau, ou un réseau coupé.
        console.error('[analytics] PostHog non chargé', error);
      });
  });
}

// Test A/B 4.0 / 5.0 (ab-split.mjs à la racine). Le serveur range le visiteur
// dans une cohorte, notée dans le cookie `edo_site`. L'exposition de
// l'expérience PostHog est un `$pageview` portant `$feature/site-v5` : seul un
// visiteur réellement réparti le reçoit, jamais un robot ni un visiteur
// arrivé avant le lancement.
const AB_PROPERTY = '$feature/site-v5';
const SITE_VERSION = '4.0';

function abCohort(): string | null {
  const match = /(?:^|;\s*)edo_site=(v4|v5)(?:;|$)/.exec(document.cookie);
  return match ? match[1] : null;
}

function initPostHog(posthog: PostHog, token: string): void {
  // Lu une fois : la cohorte ne change pas pendant la vie d'une page.
  const cohort = abCohort();
  posthog.init(token, {
    // Dernier mot sur chaque événement, premier pageview compris. La
    // propriété A/B ne vient que du cookie : une fois le flag de l'expérience
    // créé, le SDK y joindrait sinon sa propre évaluation, sans rapport avec
    // la version réellement servie.
    before_send: (event) => {
      if (!event) return event;
      event.properties.site_version = SITE_VERSION;
      if (cohort === 'v4') event.properties[AB_PROPERTY] = 'control';
      else delete event.properties[AB_PROPERTY];
      return event;
    },
    api_host: API_HOST,
    ui_host: 'https://eu.posthog.com',
    defaults: '2026-05-30',
    cookieless_mode: 'on_reject',
    // Sans lui, « pas encore répondu » n'est ni refus ni accord et le SDK ne
    // capture RIEN : la bannière ignorée — le cas majoritaire — redevenait
    // invisible. Refus par défaut = cookieless jusqu'à l'acceptation.
    opt_out_capturing_by_default: true,
    // Le consentement vit déjà dans `edo-cookie-consent` ; le SDK n'en garde
    // qu'un miroir, en localStorage plutôt qu'en cookie.
    opt_out_capturing_persistence_type: 'localStorage',
    // Le SDK suit lui-même les navigations du routeur. Les étapes du mode
    // manuel (`?step=N`, en replaceState) n'en produisent pas : c'est
    // `booking_step_viewed` qui les compte.
    capture_pageview: 'history_change',
    capture_pageleave: true,
    enable_heatmaps: true,
    capture_dead_clicks: true,
    capture_exceptions: {
      capture_unhandled_errors: true,
      capture_unhandled_rejections: true,
      // Les échecs connus sont capturés explicitement ; les `console.error`
      // qui les accompagnent les faisaient compter deux fois.
      capture_console_errors: false,
    },
    capture_performance: { web_vitals: true, network_timing: true },
    person_profiles: 'identified_only',
    session_recording: {
      maskAllInputs: true,
    },
  });
  window.removeEventListener('error', onEarlyError);
  window.removeEventListener('unhandledrejection', onEarlyRejection);
  client = posthog;
  // Le consentement AVANT la file : il décide sous quelle identité partent les
  // événements rejoués. Mis en file comme eux, il passait après ceux émis au
  // montage de la page, qui partaient alors en cookieless chez un visiteur
  // ayant accepté (#434, observé au banc happy-dom avec le vrai SDK).
  if (pendingConsent !== undefined) applyConsent(posthog, pendingConsent);
  pendingConsent = undefined;
  for (const error of earlyErrors.splice(0)) posthog.captureException(error);
  for (const fn of pending.splice(0)) fn(posthog);
}

// Dernier consentement connu avant l'arrivée du SDK. Une valeur et non une file :
// seul le dernier état compte, et il doit passer avant les événements.
let pendingConsent: CookieConsent | undefined;

function applyConsent(posthog: PostHog, consent: CookieConsent): void {
  // Le miroir du SDK survit aux visites : ne rejouer l'opt-in que s'il a
  // changé, sinon chaque chargement émettrait un `$opt_in`.
  const status = posthog.get_explicit_consent_status();
  if (consent === 'accepted' && status !== 'granted') {
    posthog.opt_in_capturing();
  } else if (consent === 'rejected' && status !== 'denied') {
    // Avec `cookieless_mode: 'on_reject'`, l'opt-out ne coupe pas la capture :
    // il la bascule en cookieless (ni cookie ni stockage, identité hachée
    // côté serveur), comme pour une bannière ignorée.
    posthog.opt_out_capturing();
  }
}

export function syncConsent(consent: CookieConsent): void {
  if (!started) return;
  if (client) applyConsent(client, consent);
  else pendingConsent = consent;
}

export function registerSiteLang(lang: string): void {
  if (!started) return;
  withClient((posthog) => posthog.register({ site_lang: lang }));
}

// Pas de garde `started` ici, contrairement aux autres appels : au premier
// chargement d'une page, les effets de la page passent AVANT `startPostHog()`,
// que `usePostHog` n'appelle qu'une fois le consentement lu, au rendu suivant
// l'hydratation. Un événement émis au montage était donc jeté — c'est ainsi
// que `booking_confirmation_viewed` restait à zéro sur toute confirmation
// rechargée ou ouverte directement (#421). Il attend maintenant le SDK dans
// la file, comme ceux émis pendant son chargement.
export function capture<K extends AnalyticsEvent>(
  event: K,
  properties: AnalyticsEvents[K],
): void {
  if (!PROJECT_TOKEN) return;
  withClient((posthog) => posthog.capture(event, properties));
}

/**
 * `cta_clicked` depuis un pavé d'action. Le chemin est lu ici plutôt que passé
 * par l'appelant : le même CTA vit sur plusieurs pages, et c'est la page
 * d'origine du clic qu'on veut comparer.
 */
export function captureCta(cta: CtaId, plateau?: string): void {
  capture('cta_clicked', {
    cta,
    pathname: window.location.pathname,
    ...(plateau ? { plateau } : {}),
  });
}

export function captureException(
  error: unknown,
  properties?: Record<string, unknown>,
): void {
  if (!started) return;
  withClient((posthog) => posthog.captureException(error, properties));
}

/**
 * Rattache le parcours à une personne. Seulement après un consentement
 * explicite : en cookieless, il n'y a pas d'identité stable à relier, et
 * l'e-mail ne doit pas partir sans accord.
 */
export function identify(
  email: string,
  properties: Record<string, string | undefined>,
): void {
  if (!started) return;
  const address = email.trim().toLowerCase();
  if (!address) return;
  withClient((posthog) => {
    if (posthog.get_explicit_consent_status() !== 'granted') return;
    posthog.identify(address, { email: address, ...properties });
  });
}

/**
 * Transmis aux Edge Functions pour que leurs événements serveur rejoignent le
 * parcours (et le replay) du visiteur plutôt qu'une personne orpheline.
 *
 * Synchrone, donc `undefined` tant que le SDK n'est pas arrivé : le cas d'une
 * soumission dans les toutes premières secondes, comme avant un refus de
 * démarrage.
 */
export function getDistinctId(): string | undefined {
  return client?.get_distinct_id();
}
