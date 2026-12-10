// Serveur de production.
//
// TanStack Start ne fournit pas de runner Node dans cette version : le build
// émet `dist/server/server.js`, qui exporte un handler `fetch` (standard
// Request → Response). Ce fichier lui donne une façade HTTP et sert les assets
// client, comme le prescrit la doc de déploiement Start.
//
// Caddy reste devant (redirections 301 legacy, en-têtes de sécurité, 404,
// mode maintenance) et proxifie vers ce process.

import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { Readable } from 'node:stream';

import { createAbSplit } from './ab-split.mjs';
import { crawlerName, isTrackedPath } from './crawlers.mjs';
import handler from './dist/server/server.js';

// Selon l'entrée serveur, Start exporte soit le handler directement (entrée
// applicative, src/server.ts), soit un objet `{ fetch }` (entrée générée par
// défaut). On accepte les deux plutôt que de dépendre d'un détail interne.
const fetchHandler =
  typeof handler === 'function' ? handler : handler.fetch.bind(handler);

const PORT = Number(process.env.PORT) || 3000;

// Test A/B 4.0 / 5.0 (ab-split.mjs). Coupé tant que AB_V5_ORIGIN est vide.
// AB_CUTOVER=1 : bascule, tout le trafic va au 5.0, robots compris.
const abSplit = createAbSplit({
  origin: process.env.AB_V5_ORIGIN?.trim(),
  share: process.env.AB_V5_SHARE ?? 50,
  secret: process.env.AB_PROXY_SECRET?.trim(),
  cutover: process.env.AB_CUTOVER?.trim() === '1',
});

// Même jeton public que le bundle client (il y est déjà exposé) : le passer au
// runtime ne révèle rien. Sans lui, une page qui plante au rendu ne laissait
// qu'une ligne dans les logs du conteneur, que personne ne lit.
const POSTHOG_TOKEN =
  process.env.POSTHOG_PROJECT_TOKEN || process.env.VITE_POSTHOG_PROJECT_TOKEN;
const POSTHOG_HOST = process.env.POSTHOG_HOST || 'https://eu.i.posthog.com';

// Un passage de robot (crawlers.mjs), envoyé une fois la réponse partie pour
// ne rien retarder. Anonyme : pas d'IP, pas de profil de personne.
function reportCrawlerHit(bot, req, res) {
  if (!POSTHOG_TOKEN) return;
  const { pathname } = new URL(req.url, 'http://localhost');
  fetch(`${POSTHOG_HOST}/i/v0/e/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(2000),
    body: JSON.stringify({
      api_key: POSTHOG_TOKEN,
      event: 'crawler_hit',
      distinct_id: `crawler:${bot}`,
      properties: {
        bot,
        path: pathname,
        status: res.statusCode,
        site_version: abSplit?.cutover ? '5.0' : undefined,
        $current_url: `https://e-do.studio${req.url}`,
        $pathname: pathname,
        $process_person_profile: false,
        $lib: 'server.mjs',
      },
    }),
  }).catch(() => {});
}

function reportServerError(event, url, error, extra = {}) {
  if (!POSTHOG_TOKEN) return;
  fetch(`${POSTHOG_HOST}/i/v0/e/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(2000),
    body: JSON.stringify({
      api_key: POSTHOG_TOKEN,
      event,
      distinct_id: 'ssr-server',
      properties: {
        url,
        message: error instanceof Error ? error.message : String(error ?? ''),
        stack: error instanceof Error ? error.stack : undefined,
        $process_person_profile: false,
        $lib: 'server.mjs',
        ...extra,
      },
    }),
  }).catch(() => {});
}
const CLIENT_DIR = new URL('./dist/client/', import.meta.url).pathname;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
};

// Résout un chemin d'URL vers un fichier de dist/client, ou null. `normalize`
// puis le préfixe vérifié écartent les remontées `../`.
async function resolveStatic(pathname) {
  if (pathname.endsWith('/')) return null;
  const filePath = normalize(join(CLIENT_DIR, decodeURIComponent(pathname)));
  if (!filePath.startsWith(CLIENT_DIR)) return null;
  try {
    const info = await stat(filePath);
    return info.isFile() ? filePath : null;
  } catch {
    return null;
  }
}

// Le tunnel de réservation porte l'état du visiteur (étape, brouillon,
// confirmation) : il ne doit être conservé par aucun intermédiaire ni par le
// navigateur. Le reste est du contenu éditorial identique pour tout le monde.
const PRIVATE_PATHS = /^\/(fr|en)\/(reserver|book)(\/|$)/;

// `max-age=0` garde le navigateur en revalidation — une publication CMS ne peut
// pas rester coincée chez un visiteur. `s-maxage` + `stale-while-revalidate`
// s'adressent à un cache partagé : aujourd'hui Caddy proxifie sans cacher, donc
// cette partie est inerte, mais elle rend l'ajout d'un CDN immédiat.
function htmlCacheControl(pathname) {
  if (PRIVATE_PATHS.test(pathname)) return 'no-store';
  return 'public, max-age=0, s-maxage=60, stale-while-revalidate=300';
}

function toWebRequest(req) {
  const url = `http://${req.headers.host ?? 'localhost'}${req.url}`;
  const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
  return new Request(url, {
    method: req.method,
    headers: req.headers,
    body: hasBody ? Readable.toWeb(req) : undefined,
    duplex: hasBody ? 'half' : undefined,
  });
}

const server = createServer(async (req, res) => {
  try {
    // #416 : Google indexait www.e-do.studio et e-do.studio comme deux
    // homepages concurrentes (3 116 impressions perdues côté www). Coolify
    // route les deux hôtes vers ce conteneur : on redirige www vers le
    // domaine nu en 301, chemin et query préservés. Derrière le proxy Coolify
    // l'hôte original arrive dans x-forwarded-host — une liste s'il y a des
    // proxies en chaîne : le premier est celui demandé par le client.
    const fwdHost = req.headers['x-forwarded-host'];
    const host =
      typeof fwdHost === 'string' && fwdHost
        ? fwdHost.split(',')[0].trim()
        : (req.headers.host ?? '');
    if (host.startsWith('www.')) {
      res.writeHead(301, { Location: `https://${host.slice(4)}${req.url}` });
      res.end();
      return;
    }

    const bot = crawlerName(req.headers['user-agent']);
    if (bot && isTrackedPath(req.url.split('?')[0])) {
      res.on('finish', () => reportCrawlerHit(bot, req, res));
    }

    // Avant tout le reste : les assets et les pages de la cohorte 5.0 viennent
    // du Worker, y compris ceux dont le chemin existe aussi ici (/assets/…).
    if (abSplit) {
      const ab = abSplit.cohort(req);
      if (ab.site === 'v5') {
        abSplit.proxy(req, res, ab, (error) => fail(res, req.url, error));
        return;
      }
      if (ab.setCookie) res.setHeader('Set-Cookie', ab.setCookie);
      res.setHeader('Vary', 'Cookie');
    }

    const { pathname } = new URL(req.url, 'http://localhost');

    const filePath = await resolveStatic(pathname);
    if (filePath) {
      // /assets porte un hash de contenu : immuable. Le reste (polices, favicons,
      // vidéos) est stable mais peut être remplacé — cache plus court.
      res.writeHead(200, {
        'Content-Type': MIME[extname(filePath)] ?? 'application/octet-stream',
        'Cache-Control':
          pathname.startsWith('/assets/') || pathname.startsWith('/fonts/')
            ? 'public, max-age=31536000, immutable'
            : 'public, max-age=3600',
      });
      pipeSafely(createReadStream(filePath), res, req.url);
      return;
    }

    const response = await fetchHandler(toWebRequest(req));
    const headers = Object.fromEntries(response.headers);
    if (!headers['cache-control'])
      headers['Cache-Control'] = htmlCacheControl(pathname);
    // Start rend lui-même une erreur de rendu en 500, sans lever : sans ce
    // test, fail() ne la voyait jamais.
    if (response.status >= 500) {
      reportServerError('ssr_render_failed', req.url, null, {
        status: response.status,
      });
    }
    res.writeHead(response.status, headers);
    if (response.body) {
      pipeSafely(Readable.fromWeb(response.body), res, req.url);
    } else {
      res.end();
    }
  } catch (error) {
    fail(res, req.url, error);
  }
});

// Une erreur survenue APRÈS l'envoi des en-têtes ne peut plus donner lieu à un
// 500 : la seule issue correcte est de couper la réponse. Sans ce garde,
// l'erreur remontait non gérée et tuait le process — une page en échec mettait
// donc tout le site à terre.
function pipeSafely(source, res, url) {
  const onError = (error) => {
    source.destroy();
    fail(res, url, error);
  };
  source.on('error', onError);
  res.on('error', onError);
  res.on('close', () => source.destroy());
  source.pipe(res);
}

function fail(res, url, error) {
  console.error('[server] échec du rendu', url, error);
  reportServerError('ssr_render_failed', url, error);
  if (res.writableEnded || res.destroyed) return;
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Internal Server Error');
}

// Filet de dernier recours : on journalise sans quitter. Le défaut d'une requête
// ne doit jamais emporter les requêtes en vol ni provoquer un redémarrage.
process.on('uncaughtException', (error) => {
  console.error('[server] exception non gérée', error);
  reportServerError('server_uncaught_exception', null, error);
});
process.on('unhandledRejection', (reason) => {
  console.error('[server] rejet non géré', reason);
  reportServerError('server_uncaught_exception', null, reason);
});

server.listen(PORT, () => {
  console.log(`[server] SSR à l'écoute sur :${PORT}`);
  if (abSplit) {
    console.log(
      abSplit.cutover
        ? `[server] bascule : tout le trafic vers ${abSplit.origin}`
        : `[server] test A/B actif : ${abSplit.share} % vers ${abSplit.origin}`,
    );
  }
});
