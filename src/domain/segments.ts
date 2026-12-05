/**
 * SMS encoding and segment counting (section 5.3). Pure.
 *
 * GSM-7: 160 septets in one segment, 153 per segment when multipart.
 *   Characters from the extension table cost 2 septets (escape + char).
 * UCS-2: 70 UTF-16 units in one segment, 67 per segment when multipart.
 *   Characters outside the BMP (most emoji) cost 2 units.
 * A character is never split across two segments.
 */

export type Encoding = 'GSM7' | 'UCS2';

export interface SegmentInfo {
  encoding: Encoding;
  /** Billable length: septets for GSM-7, UTF-16 code units for UCS-2. */
  units: number;
  segments: number;
  /** Capacity of one segment for the current segment count (160/153 or 70/67). */
  perSegment: number;
}

// GSM 03.38 basic character set (without the escape character itself).
const GSM_BASIC =
  '@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?' +
  '¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà';
// GSM 03.38 extension table: each costs 2 septets.
const GSM_EXTENDED = '\f^{}\\[~]|€';

const BASIC = new Set(Array.from(GSM_BASIC));
const EXTENDED = new Set(Array.from(GSM_EXTENDED));

export function isGsm7(text: string): boolean {
  for (const ch of text) {
    if (!BASIC.has(ch) && !EXTENDED.has(ch)) return false;
  }
  return true;
}

function charCosts(text: string, encoding: Encoding): number[] {
  const costs: number[] = [];
  for (const ch of text) {
    // `for…of` iterates code points, so a surrogate pair is one `ch` of length 2.
    costs.push(encoding === 'GSM7' ? (EXTENDED.has(ch) ? 2 : 1) : ch.length);
  }
  return costs;
}

export function countSegments(text: string): SegmentInfo {
  const encoding: Encoding = isGsm7(text) ? 'GSM7' : 'UCS2';
  const single = encoding === 'GSM7' ? 160 : 70;
  const multi = encoding === 'GSM7' ? 153 : 67;
  const costs = charCosts(text, encoding);
  const units = costs.reduce((a, b) => a + b, 0);

  if (units === 0) return { encoding, units, segments: 0, perSegment: single };
  if (units <= single) return { encoding, units, segments: 1, perSegment: single };

  // Greedy packing: a multi-unit character that does not fit starts a new segment.
  let segments = 1;
  let used = 0;
  for (const c of costs) {
    if (used + c > multi) {
      segments++;
      used = 0;
    }
    used += c;
  }
  return { encoding, units, segments, perSegment: multi };
}
