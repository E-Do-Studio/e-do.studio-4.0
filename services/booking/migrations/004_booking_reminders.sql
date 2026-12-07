-- Rappels de la veille : un par réservation et par jour de séance.
--
-- La ligne est écrite dans la même transaction que le travail d'envoi : un
-- rappel n'est programmé qu'une fois, même si le planificateur repasse toutes
-- les 10 minutes ou si deux conteneurs tournent pendant un déploiement. Un
-- report vers un autre jour donne une nouvelle paire, donc un nouveau rappel.
CREATE TABLE booking_reminders (
  booking_id uuid NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
  session_date date NOT NULL,
  scheduled_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (booking_id, session_date)
);
