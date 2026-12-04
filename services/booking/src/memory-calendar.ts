// Agenda en mémoire, pour une instance de test (`CALENDAR_DRIVER=memory`).
//
// La synchro et la réconciliation tournent comme en production — registre,
// reprises, alertes — mais rien ne part chez Google : une réservation de test
// ne doit jamais apparaître dans l'agenda du studio. L'état est perdu au
// redémarrage ; la réconciliation suivante recrée alors les événements que le
// registre justifie, ce qui est le comportement attendu face à un agenda vidé.
import type { CalendarApi, GoogleEvent } from './google.ts';

export function createMemoryCalendar(): CalendarApi {
  const events = new Map<string, GoogleEvent>();
  return {
    ephemeral: true,
    async upsert(event) {
      events.set(event.id, structuredClone(event));
    },
    async remove(eventId) {
      return events.delete(eventId) ? 'deleted' : 'gone';
    },
    async list() {
      return [...events.values()].map((e) => structuredClone(e));
    },
  };
}
