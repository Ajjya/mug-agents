/** Wall-clock time in an IANA zone <-> UTC instants, in code. The only place an event's local time is converted. */

function zoneParts(instant: Date, timeZone: string): Record<string, number> {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(instant);
  const out: Record<string, number> = {};
  for (const p of parts) if (p.type !== 'literal') out[p.type] = Number(p.value);
  return out;
}

/** The UTC ISO instant of `YYYY-MM-DD` at `HH:MM` local time in `timeZone`. */
export function localToUtcIso(day: string, time: string, timeZone: string): string {
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  const [hh, mm] = time.split(':').map(Number) as [number, number];
  const wanted = Date.UTC(y, m - 1, d, hh, mm);
  // Two passes settle a DST boundary: guess, see where the guess lands locally, correct by the difference.
  let guess = wanted;
  for (let i = 0; i < 2; i++) {
    const p = zoneParts(new Date(guess), timeZone);
    const local = Date.UTC(
      p['year'] ?? 0,
      (p['month'] ?? 1) - 1,
      p['day'] ?? 1,
      p['hour'] ?? 0,
      p['minute'] ?? 0,
    );
    guess += wanted - local;
  }
  return new Date(guess).toISOString();
}

/** `YYYY-MM-DD` and `HH:MM` of an instant, in `timeZone`. */
export function utcToLocal(iso: string, timeZone: string): { day: string; time: string } {
  const p = zoneParts(new Date(iso), timeZone);
  const two = (n: number | undefined): string => String(n ?? 0).padStart(2, '0');
  return {
    day: `${String(p['year'])}-${two(p['month'])}-${two(p['day'])}`,
    time: `${two(p['hour'])}:${two(p['minute'])}`,
  };
}

export function weekdayName(day: string): string {
  return new Date(`${day}T12:00:00Z`).toLocaleDateString('en-GB', {
    weekday: 'long',
    timeZone: 'UTC',
  });
}
