/**
 * Campaign lifecycle (sections 4.1, 5.1): create → preview → approve → (sender) → done,
 * plus pause / resume / cancel / retry.
 */
import { DEFAULT_REMINDER_AFTER_HOURS, LIVE_CONFIRM_THRESHOLD } from '../config';
import { parseAllowlist, type Env } from '../env';
import {
  all,
  auditStmt,
  getSettings,
  placeholders,
  type CampaignRow,
  type EventRow,
  type GuardianRow,
  type MessageRow,
  type TemplateRow,
} from '../db/queries';
import { evaluateParticipants, type RuleGuardian, type RuleStudent, type SkipReason } from '../domain/rules';
import { nextSendWindowStart } from '../domain/schedule';
import { resolveProvider, resolveSendMode } from '../sms';
import { composeMessage } from './compose';
import { ServiceError } from './errors';

export interface CreateCampaignInput {
  eventId: number;
  templateId: number;
  reminderTemplateId: number | null;
  reminderAfterHours?: number;
  scheduledAt?: string | null; // ISO UTC, null = as soon as allowed
}

export async function getCampaign(db: D1Database, id: number): Promise<CampaignRow> {
  const c = await db.prepare('SELECT * FROM campaigns WHERE id = ?').bind(id).first<CampaignRow>();
  if (!c) throw new ServiceError(`Campaign ${id} not found`, 404);
  return c;
}

async function getTemplate(db: D1Database, id: number): Promise<TemplateRow> {
  const t = await db.prepare('SELECT * FROM templates WHERE id = ?').bind(id).first<TemplateRow>();
  if (!t) throw new ServiceError(`Template ${id} not found`, 404);
  return t;
}

async function getEvent(db: D1Database, id: number): Promise<EventRow> {
  const e = await db.prepare('SELECT * FROM events WHERE id = ?').bind(id).first<EventRow>();
  if (!e) throw new ServiceError(`Event ${id} not found`, 404);
  return e;
}

export async function createCampaign(env: Env, input: CreateCampaignInput, actor: string, now: Date): Promise<number> {
  const db = env.DB;
  const event = await getEvent(db, input.eventId);
  const template = await getTemplate(db, input.templateId);
  if (template.kind !== 'initial') throw new ServiceError('The main template must be an "initial" template.');
  if (input.reminderTemplateId != null) {
    const r = await getTemplate(db, input.reminderTemplateId);
    if (r.kind !== 'reminder') throw new ServiceError('The reminder template must be a "reminder" template.');
  }
  const hours = input.reminderAfterHours ?? DEFAULT_REMINDER_AFTER_HOURS;
  if (!Number.isInteger(hours) || hours < 1) throw new ServiceError('Reminder delay must be a whole number of hours ≥ 1.');
  const mode = resolveSendMode(env);
  const res = await db
    .prepare(
      `INSERT INTO campaigns (event_id, template_id, reminder_template_id, reminder_after_hours, status, send_mode, scheduled_at, created_at)
       VALUES (?, ?, ?, ?, 'draft', ?, ?, ?) RETURNING id`,
    )
    .bind(event.id, template.id, input.reminderTemplateId, hours, mode, input.scheduledAt ?? null, now.toISOString())
    .first<{ id: number }>();
  const id = res!.id;
  await auditStmt(db, actor, 'campaign.create', 'campaign', id, { event_id: event.id, template_id: template.id }, now).run();
  await generateMessages(env, id, now);
  return id;
}

/** Load the rule inputs for an event. `outcome` is deliberately not selected (P1). */
export async function loadParticipants(db: D1Database, eventId: number) {
  const students = await all<{ id: number; first_name: string; active: number; guardian_id: number }>(
    db
      .prepare(
        `SELECT s.id, s.first_name, s.active, s.guardian_id
         FROM event_participants ep JOIN students s ON s.id = ep.student_id
         WHERE ep.event_id = ? ORDER BY s.id`,
      )
      .bind(eventId),
  );
  const guardians = await all<GuardianRow>(
    db
      .prepare(
        `SELECT g.* FROM guardians g WHERE g.id IN (
           SELECT s.guardian_id FROM event_participants ep JOIN students s ON s.id = ep.student_id WHERE ep.event_id = ?)`,
      )
      .bind(eventId),
  );
  const ruleStudents: RuleStudent[] = students.map((s) => ({ id: s.id, first_name: s.first_name, active: s.active === 1, guardian_id: s.guardian_id }));
  const ruleGuardians = new Map<number, RuleGuardian & GuardianRow>(guardians.map((g) => [g.id, g]));
  return { students: ruleStudents, guardians: ruleGuardians };
}

/** Guardians with a live message in another active (approved/sending/paused) campaign. */
async function activeElsewhere(db: D1Database, campaignId: number): Promise<Set<number>> {
  const rows = await all<{ guardian_id: number }>(
    db
      .prepare(
        `SELECT DISTINCT m.guardian_id FROM messages m JOIN campaigns c ON c.id = m.campaign_id
         WHERE c.id != ? AND c.status IN ('approved','sending','paused')
           AND m.status IN ('pending','queued','sending','unknown')`,
      )
      .bind(campaignId),
  );
  return new Set(rows.map((r) => r.guardian_id));
}

/**
 * (Re)generate the messages of a draft campaign: run the rules engine, render one message per
 * guardian (pending) or record the skip reason (skipped).
 */
export async function generateMessages(env: Env, campaignId: number, now: Date): Promise<void> {
  const db = env.DB;
  const campaign = await getCampaign(db, campaignId);
  if (campaign.status !== 'draft') throw new ServiceError('Messages can only be regenerated while the campaign is a draft.', 409);
  const [event, template, settings, elsewhere, participants] = await Promise.all([
    getEvent(db, campaign.event_id),
    getTemplate(db, campaign.template_id),
    getSettings(db),
    activeElsewhere(db, campaignId),
    loadParticipants(db, campaign.event_id),
  ]);
  const mode = resolveSendMode(env);
  const candidates = evaluateParticipants(participants.students, participants.guardians, {
    now,
    cooldownDays: settings.cooldown_days,
    sendMode: mode,
    allowlist: parseAllowlist(env.TEST_ALLOWLIST),
    activeElsewhere: elsewhere,
  });

  const stmts: D1PreparedStatement[] = [
    db.prepare('DELETE FROM clicks WHERE message_id IN (SELECT id FROM messages WHERE campaign_id = ?)').bind(campaignId),
    db.prepare('DELETE FROM messages WHERE campaign_id = ?').bind(campaignId),
    db.prepare('UPDATE campaigns SET send_mode = ? WHERE id = ?').bind(mode, campaignId),
  ];
  for (const cand of candidates) {
    const msg = composeMessage(
      template.body,
      cand.guardian,
      cand.students.map((s) => s.first_name),
      event,
      settings,
      env.PUBLIC_BASE_URL,
    );
    stmts.push(
      db
        .prepare(
          `INSERT INTO messages (campaign_id, guardian_id, kind, body, encoding, segments, token, status, skip_reason, created_at)
           VALUES (?, ?, 'initial', ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          campaignId,
          cand.guardian.id,
          msg.body,
          msg.encoding,
          msg.segments,
          msg.token,
          cand.decision === 'send' ? 'pending' : 'skipped',
          cand.skipReason ?? null,
          now.toISOString(),
        ),
    );
  }
  await db.batch(stmts);
}

export interface CampaignPreview {
  campaign: CampaignRow;
  event: EventRow;
  template: TemplateRow;
  reminderTemplate: TemplateRow | null;
  toSend: number;
  skipped: number;
  skipReasons: Partial<Record<SkipReason, number>>;
  totalSegments: number;
  estimatedCost: number | null;
  samples: (MessageRow & { guardian_name: string; phone_e164: string })[];
  earliestSend: string;
}

export async function getCampaignPreview(env: Env, campaignId: number, now: Date): Promise<CampaignPreview> {
  const db = env.DB;
  const campaign = await getCampaign(db, campaignId);
  const [event, template, reminderTemplate, settings] = await Promise.all([
    getEvent(db, campaign.event_id),
    getTemplate(db, campaign.template_id),
    campaign.reminder_template_id ? getTemplate(db, campaign.reminder_template_id) : Promise.resolve(null),
    getSettings(db),
  ]);
  const counts = await all<{ status: string; skip_reason: string | null; n: number; segs: number }>(
    db
      .prepare(
        `SELECT status, skip_reason, COUNT(*) AS n, SUM(segments) AS segs FROM messages
         WHERE campaign_id = ? AND kind = 'initial' GROUP BY status, skip_reason`,
      )
      .bind(campaignId),
  );
  const toSendStatuses = campaign.status === 'draft' ? ['pending'] : ['pending', 'queued', 'sending', 'sent', 'delivered', 'failed', 'unknown'];
  let toSend = 0;
  let skipped = 0;
  let totalSegments = 0;
  const skipReasons: Partial<Record<SkipReason, number>> = {};
  for (const r of counts) {
    if (toSendStatuses.includes(r.status)) {
      toSend += r.n;
      totalSegments += r.segs ?? 0;
    } else if (r.status === 'skipped') {
      skipped += r.n;
      const k = (r.skip_reason ?? 'unknown') as SkipReason;
      skipReasons[k] = (skipReasons[k] ?? 0) + r.n;
    }
  }
  const samples = await all<MessageRow & { guardian_name: string; phone_e164: string }>(
    db
      .prepare(
        `SELECT m.*, g.full_name AS guardian_name, g.phone_e164 FROM messages m JOIN guardians g ON g.id = m.guardian_id
         WHERE m.campaign_id = ? AND m.kind = 'initial' AND m.status != 'skipped' ORDER BY m.id LIMIT 3`,
      )
      .bind(campaignId),
  );
  const scheduled = campaign.scheduled_at ? new Date(campaign.scheduled_at) : now;
  const from = scheduled.getTime() > now.getTime() ? scheduled : now;
  return {
    campaign,
    event,
    template,
    reminderTemplate,
    toSend,
    skipped,
    skipReasons,
    totalSegments,
    estimatedCost: settings.price_per_segment_eur == null ? null : round2(totalSegments * settings.price_per_segment_eur),
    samples,
    earliestSend: nextSendWindowStart(from, settings).toISOString(),
  };
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export async function approveCampaign(env: Env, id: number, actor: string, now: Date, confirmText = ''): Promise<void> {
  const db = env.DB;
  const campaign = await getCampaign(db, id);
  if (campaign.status !== 'draft') throw new ServiceError(`Only draft campaigns can be approved (this one is ${campaign.status}).`, 409);
  const mode = resolveSendMode(env);
  try {
    resolveProvider(env);
  } catch (e) {
    throw new ServiceError(`Cannot approve: ${(e as Error).message}`, 409);
  }
  if (campaign.send_mode !== mode) {
    throw new ServiceError(`The send mode changed since this preview was generated (${campaign.send_mode} → ${mode}). Regenerate the preview first.`, 409);
  }
  const pending = await db
    .prepare(`SELECT COUNT(*) AS n FROM messages WHERE campaign_id = ? AND status = 'pending'`)
    .bind(id)
    .first<{ n: number }>();
  const n = pending?.n ?? 0;
  if (mode === 'live' && n > LIVE_CONFIRM_THRESHOLD && confirmText.trim() !== 'SEND') {
    throw new ServiceError(`This is a live campaign with ${n} messages: type SEND to confirm.`);
  }
  const at = now.toISOString();
  const [upd] = await db.batch([
    db
      .prepare(`UPDATE campaigns SET status = 'approved', send_mode = ?, approved_by = ?, approved_at = ? WHERE id = ? AND status = 'draft'`)
      .bind(mode, actor, at, id),
    db
      .prepare(
        `UPDATE messages SET status = 'queued', queued_at = ?
         WHERE campaign_id = ? AND status = 'pending'
           AND EXISTS (SELECT 1 FROM campaigns WHERE id = ? AND status = 'approved' AND approved_at = ?)`,
      )
      .bind(at, id, id, at),
    auditStmt(db, actor, 'campaign.approve', 'campaign', id, { send_mode: mode, messages: n }, now),
  ]);
  if (!upd?.meta.changes) throw new ServiceError('The campaign was changed by someone else. Reload and try again.', 409);
}

export async function pauseCampaign(env: Env, id: number, actor: string, now: Date): Promise<void> {
  await transition(env.DB, id, ['sending'], 'paused', actor, 'campaign.pause', now);
}

export async function resumeCampaign(env: Env, id: number, actor: string, now: Date): Promise<void> {
  const c = await getCampaign(env.DB, id);
  const mode = resolveSendMode(env);
  if (c.send_mode !== mode) {
    throw new ServiceError(`This campaign was approved in ${c.send_mode} mode but the system is now in ${mode} mode. Cancel it and create a new one.`, 409);
  }
  try {
    resolveProvider(env);
  } catch (e) {
    throw new ServiceError(`Cannot resume: ${(e as Error).message}`, 409);
  }
  await transition(env.DB, id, ['paused'], 'sending', actor, 'campaign.resume', now);
}

export async function cancelCampaign(env: Env, id: number, actor: string, now: Date): Promise<void> {
  const db = env.DB;
  const c = await getCampaign(db, id);
  const allowed = ['draft', 'approved', 'paused'];
  if (!allowed.includes(c.status)) {
    throw new ServiceError(c.status === 'sending' ? 'Pause the campaign before cancelling it.' : `Cannot cancel a ${c.status} campaign.`, 409);
  }
  const [upd] = await db.batch([
    db.prepare(`UPDATE campaigns SET status = 'cancelled' WHERE id = ? AND status = ?`).bind(id, c.status),
    db
      .prepare(
        `UPDATE messages SET status = 'cancelled' WHERE campaign_id = ? AND status IN ('pending','queued')
           AND EXISTS (SELECT 1 FROM campaigns WHERE id = ? AND status = 'cancelled')`,
      )
      .bind(id, id),
    auditStmt(db, actor, 'campaign.cancel', 'campaign', id, { from: c.status }, now),
  ]);
  if (!upd?.meta.changes) throw new ServiceError('The campaign was changed by someone else. Reload and try again.', 409);
}

async function transition(
  db: D1Database,
  id: number,
  from: string[],
  to: string,
  actor: string,
  action: string,
  now: Date,
): Promise<void> {
  const c = await getCampaign(db, id);
  if (!from.includes(c.status)) throw new ServiceError(`Cannot ${action.split('.')[1]} a ${c.status} campaign.`, 409);
  const [upd] = await db.batch([
    db.prepare(`UPDATE campaigns SET status = ? WHERE id = ? AND status = ?`).bind(to, id, c.status),
    auditStmt(db, actor, action, 'campaign', id, { from: c.status, to }, now),
  ]);
  if (!upd?.meta.changes) throw new ServiceError('The campaign was changed by someone else. Reload and try again.', 409);
}

/**
 * Staff decision to retry failed/unknown messages (section 4.2: `unknown` is never retried automatically).
 * A done campaign is reopened (→ sending) so the minute sender picks the messages up.
 */
export async function retryMessages(env: Env, campaignId: number, messageIds: number[] | 'all', actor: string, now: Date): Promise<number> {
  const db = env.DB;
  const c = await getCampaign(db, campaignId);
  if (!['sending', 'paused', 'done'].includes(c.status)) throw new ServiceError(`Cannot retry messages of a ${c.status} campaign.`, 409);
  const idFilter = messageIds === 'all' ? '' : ` AND id IN (${placeholders(messageIds.length)})`;
  if (messageIds !== 'all' && messageIds.length === 0) return 0;
  const res = await db
    .prepare(
      `UPDATE messages SET status = 'queued', attempts = 0, next_attempt_at = NULL, claim_id = NULL, claimed_at = NULL,
         error = NULL, failed_at = NULL, queued_at = ?
       WHERE campaign_id = ? AND status IN ('failed','unknown')${idFilter}`,
    )
    .bind(now.toISOString(), campaignId, ...(messageIds === 'all' ? [] : messageIds))
    .run();
  const n = res.meta.changes ?? 0;
  const stmts = [auditStmt(db, actor, 'campaign.retry', 'campaign', campaignId, { messages: n }, now)];
  if (n > 0 && c.status === 'done') stmts.push(db.prepare(`UPDATE campaigns SET status = 'sending' WHERE id = ? AND status = 'done'`).bind(campaignId));
  await db.batch(stmts);
  return n;
}
