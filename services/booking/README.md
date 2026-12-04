# Service de réservation e-do

Remplace Supabase pour tout le site : les Edge Functions (`create-booking`,
`calendar-sync`, `send-email`, `chat`, `ical`) et la base (réservations,
historique, jours bloqués, base de connaissances du chat, messages du
formulaire de contact).
Node 22 + Postgres, une seule application Coolify : l'API et le worker
tournent dans le même processus.

## Ce qui change par rapport à Supabase

| Avant | Maintenant |
|---|---|
| Synchro agenda « au mieux » (`fetch` sans attente, cron toutes les 2 min) | Une file en base, écrite dans la même transaction que la réservation. Chaque travail est retenté (30 s, 1 min… jusqu'à 1 h), puis abandonné après 12 essais avec une alerte critique. |
| `calendar-sync` relisait les lignes pour supprimer, et répondait 200 quand il n'y en avait plus | Un **registre** des événements (`calendar_events`), une entrée par UID, qui survit à la ligne. Une synchro ne réussit que si Google a tout accepté. |
| Annuler supprimait les lignes (le créneau était libéré, mais les événements perdus) | Annuler garde les lignes et libère le créneau (`blocks_slot = false`). Retirer une machine supprime sa ligne, et le registre garde son événement jusqu'à ce qu'il soit retiré. |
| Aucun contrôle de l'agenda | **Réconciliation** toutes les 10 min : retire les événements e-do qu'aucune ligne active ne justifie (trouvés par id, ou par `Référence:` dans la description pour ceux d'avant), remet ceux supprimés à la main, alerte sur une référence inconnue (sans rien supprimer). |
| `.ics` client en `METHOD:PUBLISH`, `SEQUENCE:0`, rien à l'annulation | `METHOD:REQUEST` avec ORGANIZER et ATTENDEE ; report = même UID, SEQUENCE + 1 ; annulation = `METHOD:CANCEL` / `STATUS:CANCELLED`, même UID, SEQUENCE + 1. |
| Alertes : un e-mail si la création échouait 3 fois | Toute tâche en échec (agenda, e-mail) alerte au 3e essai, et l'abandon déclenche une alerte critique. Les alertes sont dédupliquées. Pas de récapitulatif quotidien : un e-mail ne part que quand il faut agir ; le reste se lit dans PostHog. `GET /v1/admin/status` donne l'état complet. |

Les UID (`<référence>-<id de ligne>@e-do.studio`) et les ids Google
(`sha256(uid)` en hexadécimal, ceux de la v31 de calendar-sync) ne changent
pas : les événements existants et les invitations déjà envoyées restent
pilotables. Si la v31 utilisait d'autres ids, la réconciliation reprend les
événements existants par date et plateau au lieu d'en créer des doublons.

## API

Publique (CORS limité à `ALLOWED_ORIGINS`, débit limité par IP — la dernière adresse de `X-Forwarded-For`, celle qu'ajoute Traefik —, réservations plafonnées à 5 par adresse e-mail et par jour et à 40 par heure pour tout le site, corps limité à 1 Mo) :

- `POST /v1/public/bookings` : tunnel du site. Le devis est recalculé avec `src/lib/booking-engine.ts`. Réponses : `{ reference, total }` (201), 409 `slot_taken`, 400.
- `POST /v1/public/booking-requests` : tunnel allégé du site 5.0. `{ contact: { name, email, phone, company, message? }, machines: [{ plateauKey, duration, arrivalHour }], date: "AAAA-MM-JJ" | null, technician: "none" | "hour" | "fullDay", postProduction, total? }`. Plusieurs machines (une fois chacune), une durée par machine (`hour` / `halfDay` / `day`, le cyclorama `h5` / `h10`) et **une heure d'arrivée par machine**, requise dès qu'il y a une date. Avec une date, c'est une réservation (`EDO-R-`, en attente) qui retient chaque créneau : 409 `slot_taken` avec `conflict` si l'un chevauche une réservation active, un blocage du studio ou un jour fermé, et rien n'est écrit ; 400 `outside_opening_hours` hors horaires. Sans date, une demande (`EDO-`, brouillon) qui ne retient rien. Même chemin que `/bookings` : devis recalculé — plus une ligne technicien pour toute la demande, 67,50 € × 1 h ou × 8 h —, agenda, e-mails, plafonds (celui par IP partagé avec `/bookings`). 400 `invalid_date` : date passée, inexistante, à plus de deux ans, ou heure déjà passée aujourd'hui.
- `GET /v1/public/availability?plateau=&from=&to=` : occupation et jours bloqués, sans aucune donnée client.
- Toute réservation ferme du site (`/bookings` comme `/booking-requests`) est refusée en 409 sur un jour de `blocked_dates` : le tunnel le grisait, rien ne le vérifiait à l'écriture.
- `POST /v1/public/booking-failures` : échec du tunnel côté navigateur, alerte critique immédiate.
- `POST /v1/public/contact` : formulaire de contact (anti-spam, Turnstile si `TURNSTILE_SECRET_KEY`, 5 messages / 10 min et 15 / jour par IP). Les deux e-mails et HubSpot partent par la file.
- `POST /v1/public/chat` : l'assistant du site (code repris de `supabase/functions/chat`). Base de connaissances en mémoire (cosinus), disponibilités sans aucune donnée client, brouillon de réservation jamais écrit.
- `GET /v1/public/ical/:reference` : flux d'abonnement d'une réservation (`METHOD:PUBLISH`).

Privée (`Authorization: Bearer <clé>`, une clé par appelant) :

- `GET /v1/bookings?updatedSince=&status=pending,confirmed&from=&to=&order=&limit=` : liste filtrée (synchro etouch). `order` : `updated_at.asc` (défaut), `created_at.desc`, `preferred_date.desc`.
- `GET /v1/bookings/:id` et `GET /v1/bookings/by-reference/:ref` : réservation, lignes, devis, registre agenda, historique.
- `POST /v1/bookings` : réservation saisie par le studio (`notifyClient`).
- `POST /v1/bookings/:id/confirm` (`notifyClient: true` envoie « C’est réservé » au client, avec l’invitation, et une copie au studio ; faux par défaut) · `/cancel` · `/reschedule` · `/sessions/remove` · `/events` · `/resync`
- `POST /v1/bookings/:id/notify` (`template`: `created` | `confirmed` | `rescheduled` | `cancelled` | `updated`) : écrit au client après coup, avec les .ics des UID concernés.
- Un 409 `slot_taken` renvoie `conflict: { plateau, date, fromHour, toHour }`.
- `PUT|DELETE /v1/blocked-dates/:date`
- `GET /v1/blocks?from=&to=` et `PUT|DELETE /v1/blocks/:externalId` : créneaux bloqués par le studio, sans client (fermeture, vacances, maintenance, plateaux gardés pour un client). `PUT` remplace le blocage entier : `{ reason, note?, lines: [{ plateauKey | null, date, fromMinute?, toMinute? }] }`, `plateauKey: null` = tout le studio, sans minutes = la journée. Il répond avec `overlaps`, les réservations actives recouvertes (elles restent). Le tunnel du site refuse un créneau bloqué en 409 `slot_taken`, `availability` et le chat le comptent comme occupé ; une réservation saisie par le studio passe.
- `GET /v1/ical?plateau=` : flux de toutes les réservations actives.
- `GET|POST /v1/admin/chat-knowledge` : base de connaissances du chat, écrite par `pnpm chat:reindex` quand `BOOKING_API_URL` et `BOOKING_API_KEY` sont posés.
- `GET /v1/admin/status` · `POST /v1/admin/reconcile` · `POST /v1/admin/jobs/:id/retry`

## Variables d'environnement

| Variable | |
|---|---|
| `DATABASE_URL` | Postgres du service |
| `PUBLIC_URL` | URL publique du service (défaut `https://booking.e-do.studio`) : images des e-mails servies sous `/email/`, lien « Ajouter au calendrier » vers le flux .ics |
| `BOOKING_API_KEYS` | `etouch:<secret>,admin:<secret>` (24 caractères min., `openssl rand -hex 24`) |
| `ALLOWED_ORIGINS` | défaut `https://e-do.studio,https://www.e-do.studio` |
| `ALLOW_LOCAL_ORIGINS` | `true` pour accepter localhost et le réseau privé (développement) ; `false` par défaut |
| `RESEND_API_KEY`, `RESEND_FROM_EMAIL` | envoi des e-mails |
| `STUDIO_EMAIL`, `ALERT_EMAIL` | copie studio et destinataire des alertes (défaut : `contact@e-do.studio`) |
| `EMAIL_ALLOWLIST` | instance de test : seuls ces destinataires reçoivent un e-mail (`theo@e-do.studio`), le reste est retenu et journalisé ; vide par défaut |
| `CALENDAR_DRIVER` | `google` (défaut) ou `memory` : agenda en mémoire, rien n'est écrit chez Google. **Instance de test uniquement** ; les variables `GOOGLE_*` ne sont alors plus lues |
| `GOOGLE_CALENDAR_ID` | agenda du studio |
| `GOOGLE_SERVICE_ACCOUNT_JSON` | compte de service avec qui l'agenda est partagé (« Modifier les événements »)… |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN` | …ou jeton OAuth du compte propriétaire |
| `HUBSPOT_PRIVATE_APP_TOKEN` | facultatif |
| `GEMINI_API_KEY` | chat (réponses et embeddings) |
| `ZAI_API_KEY` | chat, GLM essayé avant Gemini (facultatif) |
| `TURNSTILE_SECRET_KEY` | contact (facultatif, à poser seulement quand le site envoie le jeton) |
| `POSTHOG_PROJECT_TOKEN`, `POSTHOG_HOST` | événements serveur (facultatif) |
| `WORKER_ENABLED` | `false` pour une instance API seule |

## Développement

```bash
pnpm install
pnpm test        # Postgres réel en WASM (PGlite), Google et Resend simulés
pnpm typecheck
pnpm build       # dist/server.js, dist/import-supabase.js
```

## E-mails

Gabarits de l’identité de marque (fichier Figma « e-do.studio — Identité de marque », page 14 Emails), dans `src/email-templates.ts` : Demande reçue, C’est réservé (photo du plateau, bouton vers le flux .ics, « Préparer votre venue »), Créneau déplacé, Réservation annulée, Réservation mise à jour, Message reçu, et les copies au studio (catégorie « (Studio) », objets inchangés). Tableaux et styles en ligne, 600 px, mode sombre via `prefers-color-scheme`, empilement des lignes sous 480 px. Le symbole et les photos sont des PNG/JPEG de `assets/email/`, servis par le service (`GET /email/:file`, liste fermée) : Gmail et Outlook n’affichent pas le SVG. Aperçus : `node scripts/preview-emails.ts <dossier> <url publique>`.

**Rappel la veille** (« À demain, 9 h » : jour et heure d’arrivée, adresse, téléphone du jour, bouton Itinéraire) : le planificateur le programme à partir de 17 h, heure de Paris, pour chaque réservation **confirmée** qui a une séance le lendemain, une fois par réservation et par jour de séance (table `booking_reminders`). Relu au moment de l’envoi : annulée, repassée en attente ou déplacée entre-temps, elle ne reçoit rien. Pas de copie au studio.

Les alertes restent en texte brut : elles servent à agir, pas à représenter la marque.

## Instance de test

Même image, sa propre base, et rien qui touche le monde réel : `CALENDAR_DRIVER=memory`, pas de `HUBSPOT_PRIVATE_APP_TOKEN` ni de `POSTHOG_PROJECT_TOKEN`, `STUDIO_EMAIL` et `ALERT_EMAIL` vers une personne de l'équipe, `ALLOWED_ORIGINS` limité au site de test. `EMAIL_ALLOWLIST` limite les envois à l'équipe : un client saisi par erreur, ou une adresse « + » que la réception Hostinger renverrait vers `contact@`, ne reçoit rien.

## Déploiement Coolify

1. Base : une ressource PostgreSQL 16 (extension `btree_gist`, fournie avec l'image officielle).
2. Application : dépôt `E-Do-Studio/e-do.studio-4.0`, build pack Dockerfile, **Dockerfile `services/booking/Dockerfile`, contexte = racine du dépôt**, port 3000, domaine (ex. `booking.e-do.studio`). Healthcheck : `/healthz`.
3. Variables ci-dessus. Le schéma s'applique tout seul au démarrage.

## Bascule depuis Supabase

1. Déployer le service avec `WORKER_ENABLED=false`.
2. Import à blanc : `SUPABASE_URL=… SUPABASE_SERVICE_ROLE_KEY=… DATABASE_URL=… node dist/import-supabase.js --dry-run` (dans le conteneur).
3. Geler les écritures Supabase (désactiver les crons `reconcile-calendar-sync` / `alert-calendar-sync-failures` / `reconcile_calendar_deletions`), relancer l'import sans `--dry-run`.
4. `WORKER_ENABLED=true` et redéployer. La première réconciliation reprend les événements existants et retire les orphelins, dont les 6 de novembre (GÜÇ ×4, IMANUUR, marah), qui portent leur référence dans la description. Lire le rapport dans `GET /v1/admin/status` (`state` → `calendar.reconcile`).
5. Site : `VITE_BOOKING_API_URL=https://booking.e-do.studio` au build. Le tunnel et le calendrier de disponibilité passent sur le service.
6. etouch : remplacer les appels REST Supabase de l'intégration e-do par l'API privée (PR séparée dans etouch).
7. Ensuite seulement, couper les Edge Functions de réservation.

Avant l'étape 6, etouch écrit encore dans Supabase : ne pas basculer le site
tant que les deux ne pointent pas vers le même service.
