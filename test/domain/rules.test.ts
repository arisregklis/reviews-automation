import { describe, expect, it } from 'vitest';
import {
  evaluateParticipants,
  isInCooldown,
  sendTimeSkipReason,
  SKIP_REASONS,
  type RuleContext,
  type RuleGuardian,
  type RuleStudent,
} from '../../src/domain/rules';

const NOW = new Date('2026-12-07T10:00:00.000Z');

function guardian(id: number, over: Partial<RuleGuardian> = {}): RuleGuardian {
  return {
    id,
    full_name: `Guardian ${id}`,
    first_name: `G${id}`,
    phone_e164: `+3069000000${String(id).padStart(2, '0')}`,
    consent_status: 'granted',
    opted_out_at: null,
    last_asked_at: null,
    ...over,
  };
}
function student(id: number, guardianId: number, over: Partial<RuleStudent> = {}): RuleStudent {
  return { id, first_name: `S${id}`, active: true, guardian_id: guardianId, ...over };
}
function ctx(over: Partial<RuleContext> = {}): RuleContext {
  return { now: NOW, cooldownDays: 180, sendMode: 'live', allowlist: [], activeElsewhere: new Set(), ...over };
}
function run(students: RuleStudent[], guardians: RuleGuardian[], c: RuleContext = ctx()) {
  return evaluateParticipants(students, new Map(guardians.map((g) => [g.id, g])), c);
}

describe('evaluateParticipants', () => {
  it('sends to an eligible guardian', () => {
    const [c] = run([student(1, 1)], [guardian(1)]);
    expect(c).toMatchObject({ decision: 'send', guardian: { id: 1 }, students: [{ id: 1 }] });
    expect(c!.skipReason).toBeUndefined();
  });

  it('merges siblings into one candidate', () => {
    const out = run([student(2, 1), student(1, 1), student(3, 2)], [guardian(1), guardian(2)]);
    expect(out).toHaveLength(2);
    expect(out[0]!.students.map((s) => s.id)).toEqual([1, 2]);
    expect(out[1]!.students.map((s) => s.id)).toEqual([3]);
  });

  it('1. inactive_student when every student of the guardian is inactive', () => {
    const [c] = run([student(1, 1, { active: false })], [guardian(1)]);
    expect(c).toMatchObject({ decision: 'skip', skipReason: 'inactive_student' });
  });

  it('1. inactive siblings are dropped, active ones still get the message', () => {
    const [c] = run([student(1, 1, { active: false }), student(2, 1)], [guardian(1)]);
    expect(c).toMatchObject({ decision: 'send' });
    expect(c!.students.map((s) => s.id)).toEqual([2]);
  });

  it('3. invalid_phone', () => {
    const [c] = run([student(1, 1)], [guardian(1, { phone_e164: '+302101234567' })]);
    expect(c!.skipReason).toBe('invalid_phone');
  });

  it('4. opted_out', () => {
    const [c] = run([student(1, 1)], [guardian(1, { opted_out_at: '2026-01-01T00:00:00.000Z' })]);
    expect(c!.skipReason).toBe('opted_out');
  });

  it('5. no_consent for unknown and revoked', () => {
    expect(run([student(1, 1)], [guardian(1, { consent_status: 'unknown' })])[0]!.skipReason).toBe('no_consent');
    expect(run([student(1, 1)], [guardian(1, { consent_status: 'revoked' })])[0]!.skipReason).toBe('no_consent');
  });

  it('6. cooldown', () => {
    const [c] = run([student(1, 1)], [guardian(1, { last_asked_at: '2026-10-01T00:00:00.000Z' })]);
    expect(c!.skipReason).toBe('cooldown');
    const [old] = run([student(1, 1)], [guardian(1, { last_asked_at: '2026-01-01T00:00:00.000Z' })]);
    expect(old!.decision).toBe('send');
  });

  it('7. active_elsewhere', () => {
    const [c] = run([student(1, 1)], [guardian(1)], ctx({ activeElsewhere: new Set([1]) }));
    expect(c!.skipReason).toBe('active_elsewhere');
  });

  it('8. not_in_allowlist only in allowlist mode', () => {
    const g = guardian(1);
    expect(run([student(1, 1)], [g], ctx({ sendMode: 'allowlist' }))[0]!.skipReason).toBe('not_in_allowlist');
    expect(run([student(1, 1)], [g], ctx({ sendMode: 'allowlist', allowlist: [g.phone_e164] }))[0]!.decision).toBe('send');
    expect(run([student(1, 1)], [g], ctx({ sendMode: 'live' }))[0]!.decision).toBe('send');
    expect(run([student(1, 1)], [g], ctx({ sendMode: 'console' }))[0]!.decision).toBe('send');
  });

  it('the first failing check wins, in the documented order', () => {
    // Every check fails at once; peel them off one by one and expect the next reason.
    const failing: Array<[string, (g: RuleGuardian, s: RuleStudent[], c: RuleContext) => void]> = [
      ['inactive_student', (_g, s) => (s[0]!.active = true)],
      ['invalid_phone', (g) => (g.phone_e164 = '+306900000001')],
      ['opted_out', (g) => (g.opted_out_at = null)],
      ['no_consent', (g) => (g.consent_status = 'granted')],
      ['cooldown', (g) => (g.last_asked_at = null)],
      ['active_elsewhere', (_g, _s, c) => (c.activeElsewhere = new Set())],
      ['not_in_allowlist', (_g, _s, c) => (c.allowlist = ['+306900000001'])],
    ];
    expect(failing.map((f) => f[0])).toEqual(SKIP_REASONS);

    const g = guardian(1, {
      phone_e164: 'bad',
      opted_out_at: '2026-01-01T00:00:00.000Z',
      consent_status: 'unknown',
      last_asked_at: '2026-12-01T00:00:00.000Z',
    });
    const s = [student(1, 1, { active: false })];
    const c = ctx({ sendMode: 'allowlist', activeElsewhere: new Set([1]) });
    for (const [reason, fix] of failing) {
      expect(run(s, [g], c)[0]!.skipReason).toBe(reason);
      fix(g, s, c);
    }
    expect(run(s, [g], c)[0]!.decision).toBe('send');
  });

  it('throws on a student whose guardian is missing', () => {
    expect(() => run([student(1, 99)], [guardian(1)])).toThrow(/Guardian 99/);
  });

  it('outcome is never an input (P1)', () => {
    // The type has no `outcome` field…
    // @ts-expect-error outcome is not part of RuleStudent
    const typed: RuleStudent = { id: 1, first_name: 'A', active: true, guardian_id: 1, outcome: 'fail' };
    void typed;
    // …and even if a caller passes extra data, the result does not depend on it.
    const pass = { ...student(1, 1), outcome: 'pass' };
    const fail = { ...student(1, 1), outcome: 'fail' };
    const none = student(1, 1);
    const g = [guardian(1)];
    const a = run([pass], g);
    const b = run([fail], g);
    const c = run([none], g);
    expect(a[0]!.decision).toBe('send');
    expect(b[0]!.decision).toBe(a[0]!.decision);
    expect(c[0]!.decision).toBe(a[0]!.decision);
  });
});

describe('sendTimeSkipReason (checks 4–6 re-run at send time)', () => {
  it('re-checks opt-out, consent and cooldown', () => {
    const base = { now: NOW, cooldownDays: 180, checkCooldown: true };
    expect(sendTimeSkipReason(guardian(1), base)).toBeNull();
    expect(sendTimeSkipReason(guardian(1, { opted_out_at: NOW.toISOString() }), base)).toBe('opted_out');
    expect(sendTimeSkipReason(guardian(1, { consent_status: 'revoked' }), base)).toBe('no_consent');
    expect(sendTimeSkipReason(guardian(1, { last_asked_at: NOW.toISOString() }), base)).toBe('cooldown');
    expect(sendTimeSkipReason(guardian(1, { last_asked_at: NOW.toISOString() }), { ...base, checkCooldown: false })).toBeNull();
  });
});

describe('isInCooldown', () => {
  it('uses cooldown_days', () => {
    expect(isInCooldown(null, NOW, 180)).toBe(false);
    expect(isInCooldown('2026-06-11T10:00:00.001Z', NOW, 180)).toBe(true);
    expect(isInCooldown('2026-06-10T10:00:00.000Z', NOW, 180)).toBe(false);
    expect(isInCooldown('2026-12-06T00:00:00.000Z', NOW, 0)).toBe(false);
    expect(isInCooldown('not a date', NOW, 180)).toBe(false);
  });
});
