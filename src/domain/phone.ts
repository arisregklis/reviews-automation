/**
 * Greek mobile phone normalisation to E.164 (+3069XXXXXXXX).
 * Pure: no I/O.
 */

const GREEK_MOBILE_E164 = /^\+3069\d{8}$/;

/** True if `e164` is a valid Greek mobile in E.164 form: +3069 followed by 8 digits. */
export function isValidGreekMobile(e164: string | null | undefined): boolean {
  return typeof e164 === 'string' && GREEK_MOBILE_E164.test(e164);
}

/**
 * Normalise user input to E.164. Accepts e.g. "6912345678", "691 234 5678",
 * "+30 691-234-5678", "0030 6912345678", "30 6912345678", "(+30) 691.234.5678".
 * Returns null for anything that is not a Greek mobile (landlines, foreign numbers, garbage).
 */
export function normalizeGreekMobile(input: string | null | undefined): string | null {
  if (typeof input !== 'string') return null;
  const trimmed = input.trim();
  if (!trimmed) return null;
  // Only digits, spaces and common separators are allowed; anything else (letters) is rejected.
  if (!/^[+\d\s\-.()/]+$/.test(trimmed)) return null;
  const hasPlus = trimmed.startsWith('+') || trimmed.startsWith('(+');
  if ((trimmed.match(/\+/g) ?? []).length > 1) return null;
  let digits = trimmed.replace(/\D/g, '');

  if (hasPlus) {
    if (!digits.startsWith('30')) return null;
    digits = digits.slice(2);
  } else if (digits.startsWith('0030')) {
    digits = digits.slice(4);
  } else if (digits.length === 12 && digits.startsWith('30')) {
    digits = digits.slice(2);
  }

  const e164 = `+30${digits}`;
  return isValidGreekMobile(e164) ? e164 : null;
}

/** "+306912345678" → "691 234 5678" for display. */
export function formatGreekMobile(e164: string): string {
  if (!isValidGreekMobile(e164)) return e164;
  const n = e164.slice(3);
  return `${n.slice(0, 3)} ${n.slice(3, 6)} ${n.slice(6)}`;
}
