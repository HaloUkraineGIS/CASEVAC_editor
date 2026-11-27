import type { FacilityRecord } from '../types';

/**
 * Обирає медичного працівника для підпису карти області: той, хто відвідав
 * найбільше лікарень у регіоні. Якщо у двох працівників однакова кількість —
 * беремо того, чия дата візиту пізніша (ISO `yyyy-mm-dd`, лексикографічне
 * порівняння збігається з хронологічним). Повертає ім'я або null, якщо
 * жодного заповненого візиту немає.
 */
export function topMedic(facilities: FacilityRecord[]): string | null {
  const stats = new Map<string, { count: number; latest: string }>();

  for (const facility of facilities) {
    const name = (facility.visitedBy ?? '').trim();
    if (!name) continue;
    const date = facility.lastVisitDate ?? '';
    const entry = stats.get(name);
    if (!entry) {
      stats.set(name, { count: 1, latest: date });
    } else {
      entry.count += 1;
      if (date > entry.latest) entry.latest = date;
    }
  }

  let best: string | null = null;
  let bestCount = 0;
  let bestLatest = '';
  for (const [name, entry] of stats) {
    if (entry.count > bestCount || (entry.count === bestCount && entry.latest > bestLatest)) {
      best = name;
      bestCount = entry.count;
      bestLatest = entry.latest;
    }
  }
  return best;
}
