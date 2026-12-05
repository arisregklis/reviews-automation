/**
 * Scheduling in Europe/Athens (sections 3.3, 5.4). Pure: `now` is always passed in.
 */

export const TIME_ZONE = 'Europe/Athens';

export interface WindowSettings {
  quiet_start: string; // "HH:MM", sending allowed from (inclusive)
  quiet_end: string; // "HH:MM", sending allowed until (exclusive)
  send_on_sunday: boolean;
}

export interface LocalParts {
  year: number;
  month: number; // 1-12
  day: number;
  hour: number;
  minute: number;
  weekday: number; // 0 = Sunday … 6 = Saturday
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

const formatter = new Intl.DateTimeFormat('en-US', {
  timeZone: TIME_ZONE,
  hourCycle: 'h23',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  weekday: 'short',
});

export function athensParts(date: Date): LocalParts {
  const parts: Record<string, string> = {};
  for (const p of formatter.formatToParts(date)) parts[p.type] = p.value;
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour) % 24,
    minute: Number(parts.minute),
    weekday: WEEKDAYS.indexOf(parts.weekday ?? ''),
  };
}

export function parseHHMM(value: string): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!m) throw new Error(`Invalid time "${value}", expected HH:MM`);
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 24 || min > 59 || (h === 24 && min > 0)) throw new Error(`Invalid time "${value}"`);
  return h * 60 + min;
}

/** Is `now` inside the allowed sending window (Athens local time)? */
export function isWithinSendWindow(now: Date, s: WindowSettings): boolean {
  const p = athensParts(now);
  if (p.weekday === 0 && !s.send_on_sunday) return false;
  const minutes = p.hour * 60 + p.minute;
  return minutes >= parseHHMM(s.quiet_start) && minutes < parseHHMM(s.quiet_end);
}

/** UTC instant for a wall-clock time in Athens (handles DST by iterating on the offset). */
export function athensLocalToUtc(year: number, month: number, day: number, hour: number, minute: number): Date {
  const target = Date.UTC(year, month - 1, day, hour, minute);
  let guess = target - 2 * 3600_000;
  for (let i = 0; i < 3; i++) {
    const p = athensParts(new Date(guess));
    const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
    const diff = target - asUtc;
    if (diff === 0) break;
    guess += diff;
  }
  return new Date(guess);
}

/** The earliest instant ≥ now at which sending is allowed. */
export function nextSendWindowStart(now: Date, s: WindowSettings): Date {
  if (isWithinSendWindow(now, s)) return now;
  const start = parseHHMM(s.quiet_start);
  const p = athensParts(now);
  for (let offset = 0; offset < 8; offset++) {
    // Walk calendar days in Athens using a noon anchor (never ambiguous under DST).
    const noon = athensLocalToUtc(p.year, p.month, p.day, 12, 0);
    const dayP = athensParts(new Date(noon.getTime() + offset * 86400_000));
    if (dayP.weekday === 0 && !s.send_on_sunday) continue;
    const candidate = athensLocalToUtc(dayP.year, dayP.month, dayP.day, Math.floor(start / 60), start % 60);
    if (candidate.getTime() > now.getTime()) return candidate;
  }
  throw new Error('No send window found in the next 7 days; check quiet hours settings.');
}

/** Backoff after a transient error: 2, 10, then 30 minutes. `attempts` = attempts made so far (≥ 1). */
export const BACKOFF_MINUTES = [2, 10, 30] as const;

export function backoffMinutes(attempts: number): number {
  const idx = Math.min(Math.max(attempts, 1), BACKOFF_MINUTES.length) - 1;
  return BACKOFF_MINUTES[idx]!;
}

export function nextAttemptAt(now: Date, attempts: number): Date {
  return new Date(now.getTime() + backoffMinutes(attempts) * 60_000);
}

export function addHours(date: Date, hours: number): Date {
  return new Date(date.getTime() + hours * 3600_000);
}

export function addDays(date: Date, days: number): Date {
  return new Date(date.getTime() + days * 86400_000);
}

export function iso(date: Date): string {
  return date.toISOString();
}
