// Test A/B entre ce site (4.0) et le site 5.0 (dépôt e-do.studio-5.0, Worker
// Cloudflare), sur le même domaine.
//
// Ce process reçoit déjà toutes les requêtes d'e-do.studio (le proxy Coolify
// les lui passe ; le Caddyfile n'est plus dans le chemin). Il décide donc de
// la cohorte de chaque visiteur et, pour la cohorte 5.0, relaie la requête
// telle quelle au Worker. Le visiteur reste sur e-do.studio dans les deux cas.
//
// Inerte tant que `AB_V5_ORIGIN` est vide : aucune cohorte, aucun cookie.
//
// - La cohorte vit dans le cookie `edo_site` (`v4` ou `v5`), 30 jours. Les
//   deux sites le lisent côté navigateur pour marquer leurs événements
//   PostHog (`$feature/site-v5`), d'où l'absence de HttpOnly.
// - Sans cookie, l'attribution est un hash de l'IP et du navigateur, pas un
//   tirage : un navigateur qui refuse les cookies tombe toujours du même côté,
//   et la page ne mélange pas les deux sites (les assets de l'un n'existent
//   pas chez l'autre).
// - Robots et outils d'audit restent sur le 4.0, sans cookie : les URLs du
//   5.0 ne doivent pas entrer dans l'index tant que la bascule n'est pas
//   décidée.
// - Les redirections permanentes du 5.0 (anciennes URLs `/fr/…`) sortent en
//   temporaires : un navigateur garde une 301 sans limite, et si le 4.0
//   l'emporte, un ancien visiteur de la cohorte 5.0 bouclerait entre `/` et
//   `/fr`.
//
// Bascule (`cutover`) : le test est fini, le 5.0 est le site. Tout le monde y
// va, robots compris, sans cookie de cohorte (un cookie déjà posé est
// effacé), et les 301 du Worker sortent telles quelles pour que Google
// transfère les anciennes URLs. `?site=` n'a plus d'effet.

import { createHash } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';

export const AB_COOKIE = 'edo_site';
const MAX_AGE = 60 * 60 * 24 * 30;
const UPSTREAM_TIMEOUT_MS = 15_000;

const BOT =
  /bot|crawl|spider|slurp|facebookexternalhit|embedly|preview|lighthouse|pagespeed|headless|curl|wget|python|httpclient|axios|node-fetch|go-http|java\//i;

// En-têtes propres à une connexion, à ne pas relayer (RFC 9110 §7.6.1).
const HOP_BY_HOP = [
  'connection',
  'keep-alive',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
];

function readCookie(header, name) {
  if (typeof header !== 'string') return null;
  const match = new RegExp(`(?:^|;\\s*)${name}=([^;]*)`).exec(header);
  return match ? match[1] : null;
}

export function clientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd) return fwd.split(',')[0].trim();
  return req.socket?.remoteAddress ?? '';
}

/** 0 à 99, stable pour une même IP et un même navigateur. */
export function bucket(ip, userAgent) {
  const digest = createHash('sha256').update(`${ip}|${userAgent}`).digest();
  return digest.readUInt32BE(0) % 100;
}

/**
 * `null` si le test est coupé (pas d'origine 5.0). Sinon un objet avec
 * `cohort(req)` et `proxy(req, res, cohort, onError)`.
 *
 * @param {{ origin?: string, share?: number, secret?: string, cutover?: boolean }} options
 *   `origin` : l'adresse du Worker 5.0. `share` : part de la cohorte 5.0, en
 *   pourcentage (50 par défaut). `secret` : partagé avec le Worker, qui ne
 *   croit l'IP transmise (`x-edo-client-ip`) qu'accompagnée de lui.
 *   `cutover` : bascule, tout le trafic au 5.0 et 301 conservées.
 */
export function createAbSplit({
  origin,
  share = 50,
  secret = '',
  cutover = false,
} = {}) {
  if (!origin) return null;
  const upstream = new URL(origin);
  const request = upstream.protocol === 'https:' ? httpsRequest : httpRequest;
  const v5Share = Math.min(100, Math.max(0, Number(share) || 0));

  const cookieFor = (site) =>
    `${AB_COOKIE}=${site}; Path=/; Max-Age=${MAX_AGE}; SameSite=Lax; Secure`;

  /**
   * `{ site: 'v4' | 'v5', setCookie: string | null }`. `setCookie` est nul
   * quand le cookie est déjà là, et pour un robot, qu'on ne marque pas.
   */
  function cohort(req) {
    if (cutover) {
      const current = readCookie(req.headers.cookie, AB_COOKIE);
      return {
        site: 'v5',
        setCookie:
          current === null
            ? null
            : `${AB_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax; Secure`,
      };
    }
    const { searchParams } = new URL(req.url, 'http://localhost');
    // Recette : `?site=v5` ou `?site=v4` force et mémorise une cohorte.
    const forced = searchParams.get('site');
    if (forced === 'v4' || forced === 'v5') {
      return { site: forced, setCookie: cookieFor(forced) };
    }
    const current = readCookie(req.headers.cookie, AB_COOKIE);
    if (current === 'v4' || current === 'v5') {
      return { site: current, setCookie: null };
    }
    const userAgent = req.headers['user-agent'] ?? '';
    if (!userAgent || BOT.test(userAgent))
      return { site: 'v4', setCookie: null };
    const site = bucket(clientIp(req), userAgent) < v5Share ? 'v5' : 'v4';
    return { site, setCookie: cookieFor(site) };
  }

  function proxy(req, res, { setCookie }, onError) {
    const target = new URL(req.url, upstream);
    const fwdHost = req.headers['x-forwarded-host'];
    const publicHost =
      typeof fwdHost === 'string' && fwdHost
        ? fwdHost.split(',')[0].trim()
        : (req.headers.host ?? '');
    const ip = clientIp(req);

    const headers = { ...req.headers };
    delete headers.host;
    for (const name of HOP_BY_HOP) delete headers[name];
    delete headers['x-edo-proxy'];
    delete headers['x-edo-client-ip'];
    headers['x-forwarded-host'] = publicHost;
    headers['x-forwarded-proto'] = 'https';
    headers['x-forwarded-for'] = ip;
    if (secret) {
      headers['x-edo-proxy'] = secret;
      headers['x-edo-client-ip'] = ip;
    }

    const outgoing = request(
      target,
      { method: req.method, headers, timeout: UPSTREAM_TIMEOUT_MS },
      (incoming) => {
        // Octets relayés tels quels, compression comprise : pas de
        // décompression ici, `content-encoding` reste valable.
        const out = { ...incoming.headers };
        for (const name of HOP_BY_HOP) delete out[name];
        let status = incoming.statusCode ?? 502;
        if (!cutover && (status === 301 || status === 308)) {
          status = status === 301 ? 302 : 307;
          out['cache-control'] = 'no-store';
        }
        if (typeof out.location === 'string') {
          const location = new URL(out.location, upstream);
          if (location.origin === upstream.origin) {
            out.location = `${location.pathname}${location.search}${location.hash}`;
          }
        }
        if (setCookie)
          out['set-cookie'] = [...(out['set-cookie'] ?? []), setCookie];
        if (!cutover) out.vary = out.vary ? `${out.vary}, Cookie` : 'Cookie';
        res.writeHead(status, out);
        incoming.on('error', onError);
        incoming.pipe(res);
      },
    );
    outgoing.on('timeout', () =>
      outgoing.destroy(new Error('5.0 : délai de réponse dépassé')),
    );
    outgoing.on('error', onError);
    req.pipe(outgoing);
  }

  return {
    cohort,
    proxy,
    share: cutover ? 100 : v5Share,
    cutover,
    origin: upstream.origin,
  };
}
