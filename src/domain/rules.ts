/**
 * Rules engine (section 5.2). Pure function, no I/O.
 *
 * Input deliberately has NO `outcome` field: event_participants.outcome is never an input,
 * which enforces "no review gating" (P1) in code.
 */
import type { SendMode } from '../env';
import { isValidGreekMobile } from './phone';
import { addDays } from './schedule';

export type SkipReason =
  | 'inactive_student'
  | 'invalid_phone'
  | 'opted_out'
  | 'no_consent'
  | 'cooldown'
  | 'active_elsewhere'
  | 'not_in_allowlist';

/** In check order: the first failure wins. */
export const SKIP_REASONS: readonly SkipReason[] = [
  'inactive_student',
  'invalid_phone',
  'opted_out',
  'no_consent',
  'cooldown',
  'active_elsewhere',
  'not_in_allowlist',
];

export const SKIP_REASON_LABELS: Record<SkipReason, string> = {
  inactive_student: 'Student inactive',
  invalid_phone: 'Invalid phone',
  opted_out: 'Opted out',
  no_consent: 'No consent',
  cooldown: 'Asked recently (cooldown)',
  active_elsewhere: 'In another active campaign',
  not_in_allowlist: 'Not in test allowlist',
};

export interface RuleStudent {
  id: number;
  first_name: string;
  active: boolean;
  guardian_id: number;
}

export interface RuleGuardian {
  id: number;
  first_name: string | null;
  full_name: string;
  phone_e164: string;
  consent_status: 'granted' | 'unknown' | 'revoked';
  opted_out_at: string | null;
  last_asked_at: string | null;
}

export interface RuleContext {
  now: Date;
  cooldownDays: number;
  sendMode: SendMode;
  allowlist: readonly string[];
  /** Guardians that already have a live message in another active campaign. */
  activeElsewhere: ReadonlySet<number>;
}

export interface Candidate {
  guardian: RuleGuardian;
  /** Students merged into this one message (siblings). */
  students: RuleStudent[];
  decision: 'send' | 'skip';
  skipReason?: SkipReason;
}

export type GuardianCheck = Pick<RuleContext, 'now' | 'cooldownDays'> & { checkCooldown: boolean };

/**
 * Checks 4–6, which the sender re-runs at send time.
 * Returns the first failing reason or null.
 */
export function sendTimeSkipReason(g: RuleGuardian, ctx: GuardianCheck): SkipReason | null {
  if (g.opted_out_at) return 'opted_out';
  if (g.consent_status !== 'granted') return 'no_consent';
  if (ctx.checkCooldown && isInCooldown(g.last_asked_at, ctx.now, ctx.cooldownDays)) return 'cooldown';
  return null;
}

export function isInCooldown(lastAskedAt: string | null, now: Date, cooldownDays: number): boolean {
  if (!lastAskedAt || cooldownDays <= 0) return false;
  const last = new Date(lastAskedAt);
  if (Number.isNaN(last.getTime())) return false;
  return addDays(last, cooldownDays).getTime() > now.getTime();
}

export function evaluateParticipants(
  students: readonly RuleStudent[],
  guardians: ReadonlyMap<number, RuleGuardian>,
  ctx: RuleContext,
): Candidate[] {
  // 2. group by guardian (siblings → one message)
  const byGuardian = new Map<number, RuleStudent[]>();
  for (const s of students) {
    const list = byGuardian.get(s.guardian_id) ?? [];
    list.push(s);
    byGuardian.set(s.guardian_id, list);
  }

  const out: Candidate[] = [];
  for (const [guardianId, all] of [...byGuardian.entries()].sort((a, b) => a[0] - b[0])) {
    const guardian = guardians.get(guardianId);
    if (!guardian) throw new Error(`Guardian ${guardianId} not found for student(s) ${all.map((s) => s.id).join(',')}`);
    const sorted = [...all].sort((a, b) => a.id - b.id);
    const active = sorted.filter((s) => s.active);

    // 1. active students only
    if (active.length === 0) {
      out.push({ guardian, students: sorted, decision: 'skip', skipReason: 'inactive_student' });
      continue;
    }
    const reason = guardianSkipReason(guardian, ctx);
    out.push(reason ? { guardian, students: active, decision: 'skip', skipReason: reason } : { guardian, students: active, decision: 'send' });
  }
  return out;
}

/** Checks 3–8 for one guardian, in order. */
export function guardianSkipReason(g: RuleGuardian, ctx: RuleContext): SkipReason | null {
  if (!isValidGreekMobile(g.phone_e164)) return 'invalid_phone';
  const t = sendTimeSkipReason(g, { now: ctx.now, cooldownDays: ctx.cooldownDays, checkCooldown: true });
  if (t) return t;
  if (ctx.activeElsewhere.has(g.id)) return 'active_elsewhere';
  if (ctx.sendMode === 'allowlist' && !ctx.allowlist.includes(g.phone_e164)) return 'not_in_allowlist';
  return null;
}
