/** Constant-time string comparison (for secrets and CSRF tokens). */
export function timingSafeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const x = enc.encode(a);
  const y = enc.encode(b);
  let diff = x.length ^ y.length;
  const n = Math.max(x.length, y.length);
  for (let i = 0; i < n; i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

export function toInt(v: unknown): number | null {
  if (typeof v !== 'string' || !/^\s*-?\d+\s*$/.test(v)) return null;
  return Number.parseInt(v, 10);
}

export function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : '';
}

const fmt = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/Athens',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

/** Display a UTC ISO timestamp in Athens time: "07/12/2026, 12:00". */
export function fmtDateTime(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : fmt.format(d);
}

export function pct(v: number | null): string {
  return v == null ? '–' : `${Math.round(v * 1000) / 10}%`;
}

export function eur(v: number | null): string {
  return v == null ? '– (set price per segment in Settings)' : `€${v.toFixed(2)}`;
}
