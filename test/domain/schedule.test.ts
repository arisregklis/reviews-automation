import { describe, expect, it } from 'vitest';
import {
  athensLocalToUtc,
  athensParts,
  backoffMinutes,
  isWithinSendWindow,
  nextAttemptAt,
  nextSendWindowStart,
  parseHHMM,
} from '../../src/domain/schedule';

const W = { quiet_start: '10:00', quiet_end: '20:30', send_on_sunday: false };
const at = (iso: string) => new Date(iso);

describe('athensParts', () => {
  it('winter is UTC+2, summer is UTC+3', () => {
    expect(athensParts(at('2026-01-15T08:00:00Z'))).toMatchObject({ hour: 10, minute: 0, weekday: 4 });
    expect(athensParts(at('2026-07-15T08:00:00Z'))).toMatchObject({ hour: 11, minute: 0, weekday: 3 });
  });
  it('midnight is hour 0', () => {
    expect(athensParts(at('2026-01-14T22:00:00Z')).hour).toBe(0);
  });
});

describe('isWithinSendWindow', () => {
  it('winter (UTC+2): 10:00–20:30 local', () => {
    expect(isWithinSendWindow(at('2026-12-07T07:59:00Z'), W)).toBe(false); // Mon 09:59
    expect(isWithinSendWindow(at('2026-12-07T08:00:00Z'), W)).toBe(true); // Mon 10:00
    expect(isWithinSendWindow(at('2026-12-07T18:29:00Z'), W)).toBe(true); // Mon 20:29
    expect(isWithinSendWindow(at('2026-12-07T18:30:00Z'), W)).toBe(false); // Mon 20:30 (end exclusive)
  });

  it('summer (UTC+3): 10:00–20:30 local', () => {
    expect(isWithinSendWindow(at('2026-07-06T06:59:00Z'), W)).toBe(false); // Mon 09:59
    expect(isWithinSendWindow(at('2026-07-06T07:00:00Z'), W)).toBe(true); // Mon 10:00
    expect(isWithinSendWindow(at('2026-07-06T17:29:00Z'), W)).toBe(true); // Mon 20:29
    expect(isWithinSendWindow(at('2026-07-06T17:30:00Z'), W)).toBe(false); // Mon 20:30
  });

  it('DST start (last Sunday of March 2026 = 29th): the following Monday is UTC+3', () => {
    // Fri 27 March 07:00Z = 09:00 local (UTC+2) → closed
    expect(isWithinSendWindow(at('2026-03-27T07:00:00Z'), W)).toBe(false);
    // Mon 30 March 07:00Z = 10:00 local (UTC+3) → open
    expect(isWithinSendWindow(at('2026-03-30T07:00:00Z'), W)).toBe(true);
    expect(athensParts(at('2026-03-29T00:59:00Z')).hour).toBe(2);
    expect(athensParts(at('2026-03-29T01:00:00Z')).hour).toBe(4); // 03:00 → 04:00
  });

  it('DST end (last Sunday of October 2026 = 25th): the following Monday is UTC+2', () => {
    // Fri 23 Oct 07:00Z = 10:00 local (UTC+3) → open
    expect(isWithinSendWindow(at('2026-10-23T07:00:00Z'), W)).toBe(true);
    // Mon 26 Oct 07:00Z = 09:00 local (UTC+2) → closed
    expect(isWithinSendWindow(at('2026-10-26T07:00:00Z'), W)).toBe(false);
    expect(isWithinSendWindow(at('2026-10-26T08:00:00Z'), W)).toBe(true);
  });

  it('Sunday is closed by default, open with send_on_sunday', () => {
    const sundayNoon = at('2026-12-06T10:00:00Z'); // Sun 12:00 Athens
    expect(athensParts(sundayNoon).weekday).toBe(0);
    expect(isWithinSendWindow(sundayNoon, W)).toBe(false);
    expect(isWithinSendWindow(sundayNoon, { ...W, send_on_sunday: true })).toBe(true);
  });

  it('Sunday is decided in Athens time, not UTC', () => {
    // Sat 5 Dec 22:30Z is already Sun 00:30 in Athens.
    const s = { quiet_start: '00:00', quiet_end: '24:00', send_on_sunday: false };
    expect(isWithinSendWindow(at('2026-12-05T21:30:00Z'), s)).toBe(true); // Sat 23:30
    expect(isWithinSendWindow(at('2026-12-05T22:30:00Z'), s)).toBe(false); // Sun 00:30
  });
});

describe('parseHHMM', () => {
  it('parses and validates', () => {
    expect(parseHHMM('10:00')).toBe(600);
    expect(parseHHMM('9:05')).toBe(545);
    expect(parseHHMM('24:00')).toBe(1440);
    expect(() => parseHHMM('25:00')).toThrow();
    expect(() => parseHHMM('10h')).toThrow();
  });
});

describe('athensLocalToUtc', () => {
  it('converts in winter and summer', () => {
    expect(athensLocalToUtc(2026, 12, 7, 10, 0).toISOString()).toBe('2026-12-07T08:00:00.000Z');
    expect(athensLocalToUtc(2026, 7, 6, 10, 0).toISOString()).toBe('2026-07-06T07:00:00.000Z');
  });
});

describe('nextSendWindowStart', () => {
  it('returns now when inside the window', () => {
    const now = at('2026-12-07T09:00:00Z');
    expect(nextSendWindowStart(now, W)).toBe(now);
  });
  it('early morning → today 10:00', () => {
    expect(nextSendWindowStart(at('2026-12-07T05:00:00Z'), W).toISOString()).toBe('2026-12-07T08:00:00.000Z');
  });
  it('evening → tomorrow 10:00', () => {
    expect(nextSendWindowStart(at('2026-12-07T19:00:00Z'), W).toISOString()).toBe('2026-12-08T08:00:00.000Z');
  });
  it('Saturday evening → Monday 10:00 (skips Sunday)', () => {
    expect(nextSendWindowStart(at('2026-12-05T19:00:00Z'), W).toISOString()).toBe('2026-12-07T08:00:00.000Z');
  });
  it('across DST start: Saturday 28 March evening → Monday 30 March 10:00 (UTC+3)', () => {
    expect(nextSendWindowStart(at('2026-03-28T19:00:00Z'), W).toISOString()).toBe('2026-03-30T07:00:00.000Z');
  });
});

describe('backoff', () => {
  it('2, 10, then 30 minutes', () => {
    expect(backoffMinutes(1)).toBe(2);
    expect(backoffMinutes(2)).toBe(10);
    expect(backoffMinutes(3)).toBe(30);
    expect(backoffMinutes(9)).toBe(30);
    expect(nextAttemptAt(at('2026-12-07T10:00:00Z'), 2).toISOString()).toBe('2026-12-07T10:10:00.000Z');
  });
});
