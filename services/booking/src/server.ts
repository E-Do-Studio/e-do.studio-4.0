import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import pg from 'pg';
import { loadConfig } from './config.ts';
import { createPgDb, migrate } from './db.ts';
import { createGoogleCalendar } from './google.ts';
import { createApp } from './http.ts';
import { createMemoryCalendar } from './memory-calendar.ts';
import { allowlistMailer, createResendMailer } from './mailer.ts';
import { flushLogs, log, startLogShipping } from './logs.ts';
import { configurePosthog } from './posthog.ts';
import { startWorker } from './worker.ts';

const config = loadConfig();
startLogShipping({
  host: config.posthogHost,
  token: config.posthogToken,
  version: process.env.SOURCE_COMMIT ?? 'dev',
});
process.on('uncaughtException', (err) => {
  log('crash', { error: String(err), stack: err.stack }, 'fatal');
  void flushLogs().finally(() => process.exit(1));
});
process.on('unhandledRejection', (err) => {
  log('promesse rejetée non traitée', { error: String(err) }, 'fatal');
  void flushLogs().finally(() => process.exit(1));
});
const db = createPgDb(config.databaseUrl);

const applied = await migrate(
  db,
  process.env.MIGRATIONS_DIR ??
    fileURLToPath(new URL('../migrations', import.meta.url)),
);
if (applied.length > 0) log('migrations appliquées', { applied });

// Un seul worker à la fois, même quand Coolify fait tourner l'ancien et le
// nouveau conteneur pendant un déploiement : il démarre quand il obtient le
// verrou consultatif, tenu par une connexion dédiée, et rend la main avec elle.
const WORKER_LOCK = 4_242_001;
let worker: ReturnType<typeof startWorker> | null = null;
let lockClient: pg.Client | null = null;

async function acquireWorker(): Promise<void> {
  const client = new pg.Client({ connectionString: config.databaseUrl });
  client.on('error', (err) => {
    // Connexion perdue = verrou perdu : on s'arrête, Coolify redémarre.
    log('connexion du verrou worker perdue', { error: String(err) });
    process.exit(1);
  });
  await client.connect();
  const [row] = (
    await client.query<{ ok: boolean }>('SELECT pg_try_advisory_lock($1) AS ok', [WORKER_LOCK])
  ).rows;
  if (!row.ok) {
    await client.end();
    log('worker en attente : un autre conteneur tient la file');
    setTimeout(() => void acquireWorker().catch(onLockError), 15_000);
    return;
  }
  lockClient = client;
  worker = startWorker({
    db,
    calendar:
      config.calendar.driver === 'memory'
        ? createMemoryCalendar()
        : createGoogleCalendar(config.calendar.calendarId, config.calendar.auth),
    mailer: allowlistMailer(
      createResendMailer(config.resendApiKey, config.fromEmail),
      config.emailAllowlist,
      log,
    ),
    studioEmail: config.studioEmail,
    alertEmail: config.alertEmail,
    publicUrl: config.publicUrl,
    hubspotToken: config.hubspotToken,
    supabase: config.supabase,
    log,
  });
  log('worker démarré', {
    supabaseWatch: Boolean(config.supabase),
    calendar: config.calendar.driver,
  });
}

function onLockError(err: unknown) {
  log('verrou worker', { error: String(err) });
  setTimeout(() => void acquireWorker().catch(onLockError), 15_000);
}

if (config.workerEnabled) await acquireWorker().catch(onLockError);

configurePosthog({ token: config.posthogToken, host: config.posthogHost });

const app = createApp({
  db,
  apiKeys: config.apiKeys,
  allowedOrigins: config.allowedOrigins,
  allowLocalOrigins: config.allowLocalOrigins,
  studioEmail: config.studioEmail,
  geminiKey: config.geminiKey,
  zaiKey: config.zaiKey,
  turnstileSecret: config.turnstileSecret,
  emailAssetsDir:
    process.env.EMAIL_ASSETS_DIR ??
    fileURLToPath(new URL('../assets/email', import.meta.url)),
  log,
});
const server = serve({ fetch: app.fetch, port: config.port }, (info) =>
  log('service de réservation à l’écoute', {
    port: info.port,
    worker: config.workerEnabled,
  }),
);

const shutdown = async () => {
  log('arrêt');
  server.close();
  await worker?.stop();
  await lockClient?.end();
  await db.close();
  await flushLogs();
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
