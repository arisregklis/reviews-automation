/** Guardian-level actions shared by the admin UI, the public opt-out page and the webhook. */
import { auditStmt } from '../db/queries';

/**
 * Opt a guardian out: set opted_out_at (once), cancel pending/queued messages, audit.
 * Returns the number of messages cancelled.
 */
export async function optOutGuardian(db: D1Database, guardianId: number, actor: string, via: string, now: Date): Promise<number> {
  const at = now.toISOString();
  const [, cancelled] = await db.batch([
    db.prepare(`UPDATE guardians SET opted_out_at = COALESCE(opted_out_at, ?), updated_at = ? WHERE id = ?`).bind(at, at, guardianId),
    db
      .prepare(`UPDATE messages SET status = 'cancelled', skip_reason = 'opted_out' WHERE guardian_id = ? AND status IN ('pending','queued')`)
      .bind(guardianId),
    auditStmt(db, actor, 'guardian.opt_out', 'guardian', guardianId, { via }, now),
  ]);
  return cancelled?.meta.changes ?? 0;
}

/** Undo an opt-out (staff only, e.g. the parent asked to be re-subscribed). */
export async function optInGuardian(db: D1Database, guardianId: number, actor: string, now: Date): Promise<void> {
  const at = now.toISOString();
  await db.batch([
    db.prepare(`UPDATE guardians SET opted_out_at = NULL, updated_at = ? WHERE id = ?`).bind(at, guardianId),
    auditStmt(db, actor, 'guardian.opt_in', 'guardian', guardianId, null, now),
  ]);
}
