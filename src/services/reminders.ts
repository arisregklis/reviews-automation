/**
 * Reminder planner (section 5.7), daily cron.
 * At most one reminder per (campaign, guardian): enforced by UNIQUE (campaign_id, guardian_id, kind).
 */
import type { Env } from '../env';
import { all, auditStmt, getSettings, type CampaignRow, type EventRow, type GuardianRow, type TemplateRow } from '../db/queries';
import { addHours } from '../domain/schedule';
import { composeMessage } from './compose';

export interface ReminderResult {
  campaigns: number;
  created: number;
}

export async function planReminders(env: Env, now: Date): Promise<ReminderResult> {
  const db = env.DB;
  const settings = await getSettings(db);
  const campaigns = await all<CampaignRow>(
    db.prepare(`SELECT * FROM campaigns WHERE status IN ('sending','done') AND reminder_template_id IS NOT NULL ORDER BY id`),
  );
  const result: ReminderResult = { campaigns: 0, created: 0 };
  const at = now.toISOString();

  for (const c of campaigns) {
    const cutoff = addHours(now, -c.reminder_after_hours).toISOString();
    const due = await all<GuardianRow>(
      db
        .prepare(
          `SELECT g.* FROM messages m JOIN guardians g ON g.id = m.guardian_id
           WHERE m.campaign_id = ? AND m.kind = 'initial'
             AND m.status IN ('sent','delivered')
             AND m.first_clicked_at IS NULL
             AND m.sent_at <= ?
             AND g.opted_out_at IS NULL
             AND NOT EXISTS (SELECT 1 FROM messages r WHERE r.campaign_id = m.campaign_id AND r.guardian_id = m.guardian_id AND r.kind = 'reminder')
           ORDER BY m.id`,
        )
        .bind(c.id, cutoff),
    );
    if (due.length === 0) continue;

    const template = await db.prepare('SELECT * FROM templates WHERE id = ?').bind(c.reminder_template_id).first<TemplateRow>();
    const event = await db.prepare('SELECT * FROM events WHERE id = ?').bind(c.event_id).first<EventRow>();
    if (!template || !event) continue;

    const stmts: D1PreparedStatement[] = [];
    for (const g of due) {
      const names = await all<{ first_name: string }>(
        db
          .prepare(
            `SELECT s.first_name FROM event_participants ep JOIN students s ON s.id = ep.student_id
             WHERE ep.event_id = ? AND s.guardian_id = ? AND s.active = 1 ORDER BY s.id`,
          )
          .bind(c.event_id, g.id),
      );
      const msg = composeMessage(template.body, g, names.map((n) => n.first_name), event, settings, env.PUBLIC_BASE_URL);
      stmts.push(
        db
          .prepare(
            `INSERT OR IGNORE INTO messages (campaign_id, guardian_id, kind, body, encoding, segments, token, status, queued_at, created_at)
             VALUES (?, ?, 'reminder', ?, ?, ?, ?, 'queued', ?, ?)`,
          )
          .bind(c.id, g.id, msg.body, msg.encoding, msg.segments, msg.token, at, at),
      );
    }
    const results = await db.batch(stmts);
    const created = results.reduce((n, r) => n + (r.meta.changes ?? 0), 0);
    if (created > 0) {
      // A done campaign is reopened so the minute sender picks the reminders up.
      await db.batch([
        db.prepare(`UPDATE campaigns SET status = 'sending' WHERE id = ? AND status = 'done'`).bind(c.id),
        auditStmt(db, 'system', 'campaign.reminders_planned', 'campaign', c.id, { count: created }, now),
      ]);
      result.campaigns++;
      result.created += created;
    }
  }
  return result;
}
