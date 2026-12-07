// Rappel la veille de la séance (gabarit « Rappel la veille » de l'identité
// de marque). Le planificateur appelle scheduleReminders toutes les 10 min ;
// à partir de REMINDER_HOUR, heure de Paris, chaque réservation confirmée qui
// a une séance le lendemain reçoit un rappel, une seule fois par jour de
// séance (table booking_reminders).
import type { Db } from './db.ts';
import { enqueue } from './queue.ts';

/** Heure de Paris à partir de laquelle part le rappel du lendemain. */
export const REMINDER_HOUR = 17;

function parisParts(now: Date) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Europe/Paris',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(now)
      .map((p) => [p.type, p.value]),
  );
  return { date: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour) };
}

const nextDay = (iso: string) => {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
};

export interface ReminderPayload {
  bookingId: string;
  /** Jour de la séance, AAAA-MM-JJ. */
  date: string;
}

/** Programme les rappels du lendemain ; renvoie le nombre de rappels mis en file. */
export async function scheduleReminders(db: Db, now = new Date()): Promise<number> {
  const paris = parisParts(now);
  if (paris.hour < REMINDER_HOUR) return 0;
  const tomorrow = nextDay(paris.date);
  return db.tx(async (q) => {
    const due = await q.query<{ booking_id: string }>(
      `SELECT DISTINCT s.booking_id
         FROM booking_sessions s
         JOIN bookings b ON b.id = s.booking_id
        WHERE b.status = 'confirmed'
          AND s.session_date = $1
          AND s.arrival_hour IS NOT NULL`,
      [tomorrow],
    );
    let scheduled = 0;
    for (const { booking_id } of due) {
      const inserted = await q.query(
        `INSERT INTO booking_reminders (booking_id, session_date) VALUES ($1, $2)
         ON CONFLICT DO NOTHING RETURNING booking_id`,
        [booking_id, tomorrow],
      );
      if (inserted.length === 0) continue;
      await enqueue(q, 'email.reminder', { bookingId: booking_id, date: tomorrow } satisfies ReminderPayload);
      scheduled += 1;
    }
    return scheduled;
  });
}
