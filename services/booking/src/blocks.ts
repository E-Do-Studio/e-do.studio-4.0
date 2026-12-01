// Créneaux bloqués par le studio (fermeture, vacances, maintenance, plateaux
// gardés pour un client). etouch en est la source : il envoie chaque blocage
// sous son propre identifiant, et le renvoyer remplace ses lignes.
import type { Db, Queryable } from './db.ts';

export interface SlotBlockLine {
  /** `null` : tout le studio. */
  plateauKey: string | null;
  date: string;
  fromMinute: number;
  toMinute: number;
}

export interface SlotBlockInput {
  reason: string;
  note?: string | null;
  lines: SlotBlockLine[];
}

export interface SlotBlock {
  id: string;
  external_id: string;
  plateau_key: string | null;
  block_date: string;
  from_minute: number;
  to_minute: number;
  reason: string;
  note: string | null;
  created_by: string | null;
  created_at: string;
}

/** Une réservation active que le blocage recouvre : le studio est prévenu, pas arrêté. */
export interface BlockOverlap {
  reference: string;
  plateau: string;
  date: string;
  fromHour: number;
  toHour: number;
}

/**
 * Pose ou remplace le blocage `externalId`, d'un seul tenant. Renvoie les
 * réservations actives qu'il recouvre : elles restent, c'est au studio de les
 * déplacer ou de les garder.
 */
export async function putSlotBlock(
  db: Db,
  externalId: string,
  input: SlotBlockInput,
  createdBy: string | null,
): Promise<{ lines: number; overlaps: BlockOverlap[] }> {
  return db.tx(async (q) => {
    await q.query('DELETE FROM slot_blocks WHERE external_id = $1', [externalId]);
    for (const line of input.lines) {
      await q.query(
        `INSERT INTO slot_blocks
           (external_id, plateau_key, block_date, from_minute, to_minute, reason, note, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          externalId,
          line.plateauKey,
          line.date,
          line.fromMinute,
          line.toMinute,
          input.reason,
          input.note ?? null,
          createdBy,
        ],
      );
    }
    const overlaps = await q.query<BlockOverlap>(
      `SELECT DISTINCT b.reference, s.plateau_key AS plateau, s.session_date AS date,
              (s.arrival_hour * 60 + coalesce(s.arrival_minute, 0))::float8 / 60 AS "fromHour",
              (s.arrival_hour * 60 + coalesce(s.arrival_minute, 0) + s.hours * 60)::float8 / 60 AS "toHour"
       FROM slot_blocks k
       JOIN booking_sessions s
         ON s.session_date = k.block_date
        AND (k.plateau_key IS NULL OR k.plateau_key = s.plateau_key)
        AND s.arrival_hour IS NOT NULL AND s.hours IS NOT NULL
        AND (s.arrival_hour * 60 + coalesce(s.arrival_minute, 0)) < k.to_minute
        AND (s.arrival_hour * 60 + coalesce(s.arrival_minute, 0) + s.hours * 60) > k.from_minute
       JOIN bookings b ON b.id = s.booking_id AND b.status IN ('pending', 'confirmed')
       WHERE k.external_id = $1
       ORDER BY date, plateau, "fromHour"`,
      [externalId],
    );
    return { lines: input.lines.length, overlaps };
  });
}

export async function deleteSlotBlock(db: Db, externalId: string): Promise<number> {
  const rows = await db.query<{ id: string }>(
    'DELETE FROM slot_blocks WHERE external_id = $1 RETURNING id',
    [externalId],
  );
  return rows.length;
}

export async function listSlotBlocks(
  q: Queryable,
  from: string,
  to: string,
): Promise<SlotBlock[]> {
  return q.query<SlotBlock>(
    `SELECT * FROM slot_blocks WHERE block_date BETWEEN $1 AND $2
     ORDER BY block_date, plateau_key NULLS FIRST, from_minute`,
    [from, to],
  );
}

/**
 * Le blocage qui recouvre un créneau demandé sur un plateau, s'il y en a un.
 * Mêmes bornes que la garde des réservations : deux plages qui se touchent ne
 * se recouvrent pas.
 */
export async function blockOver(
  q: Queryable,
  slot: { plateauKey: string; date: string; fromMinute: number; toMinute: number },
): Promise<SlotBlock | null> {
  const [row] = await q.query<SlotBlock>(
    `SELECT * FROM slot_blocks
     WHERE block_date = $1 AND (plateau_key IS NULL OR plateau_key = $2)
       AND from_minute < $4 AND to_minute > $3
     ORDER BY from_minute LIMIT 1`,
    [slot.date, slot.plateauKey, slot.fromMinute, slot.toMinute],
  );
  return row ?? null;
}

/**
 * Les blocages d'un plateau sous la forme des lignes d'occupation publiques :
 * le site grise ces heures comme celles d'une réservation, sans rien savoir du
 * motif. Arrondi à l'heure vers l'extérieur — le calendrier du site raisonne en
 * heures entières, et un blocage 10:30–12:30 doit lui fermer 10 h, 11 h et 12 h.
 */
export async function blocksAsOccupancy(
  q: Queryable,
  plateauKey: string,
  from: string,
  to: string,
): Promise<
  { session_date: string; arrival_hour: number; arrival_minute: number | null; hours: number }[]
> {
  const rows = await q.query<{ block_date: string; from_minute: number; to_minute: number }>(
    `SELECT block_date, from_minute, to_minute FROM slot_blocks
     WHERE block_date BETWEEN $2 AND $3 AND (plateau_key IS NULL OR plateau_key = $1)
     ORDER BY block_date, from_minute`,
    [plateauKey, from, to],
  );
  return rows.map((r) => {
    const startHour = Math.floor(r.from_minute / 60);
    return {
      session_date: r.block_date,
      arrival_hour: startHour,
      arrival_minute: null,
      hours: Math.ceil(r.to_minute / 60) - startHour,
    };
  });
}
