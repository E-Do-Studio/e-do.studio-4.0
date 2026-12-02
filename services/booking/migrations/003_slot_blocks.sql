-- Créneaux bloqués par le studio, sans client : fermeture, vacances,
-- maintenance, plateaux gardés pour un client déjà réservé.
--
-- Une ligne par jour et par plateau ; `plateau_key` NULL = tout le studio.
-- `external_id` est l'identifiant du blocage chez l'appelant (etouch) : un
-- blocage posé en une fois sur plusieurs plateaux ou plusieurs jours le
-- partage, et le renvoyer remplace ses lignes (PUT idempotent).
--
-- Pas de contrainte d'exclusion ici, exprès : celle de booking_sessions ne lit
-- pas une autre table. Le tunnel du site vérifie ces lignes dans la
-- transaction de création (bookings.ts) ; le studio, lui, passe toujours —
-- c'est lui qui a posé le blocage.
CREATE TABLE slot_blocks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  external_id text NOT NULL,
  plateau_key text,
  block_date date NOT NULL,
  from_minute integer NOT NULL DEFAULT 0
    CHECK (from_minute >= 0 AND from_minute < 1440),
  to_minute integer NOT NULL DEFAULT 1440
    CHECK (to_minute > from_minute AND to_minute <= 1440),
  reason text NOT NULL,
  note text,
  created_by text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX slot_blocks_external_idx ON slot_blocks (external_id);
CREATE INDEX slot_blocks_date_idx ON slot_blocks (block_date, plateau_key);
