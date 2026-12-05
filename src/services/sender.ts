/**
 * Minute sender (section 5.4): claim a small batch atomically, re-check, send, persist.
 */
import { STALE_CLAIM_MINUTES } from '../config';
import { parseAllowlist, type Env } from '../env';
import { all, auditStmt, getSettings, type GuardianRow, type MessageRow } from '../db/queries';
import { sendTimeSkipReason, type SkipReason } from '../domain/rules';
import { isWithinSendWindow, nextAttemptAt } from '../domain/schedule';
import { generateToken } from '../domain/tokens';
import { resolveProvider, resolveSendMode, type OutboundSms, type SendResult, type SmsProvider } from '../sms';

export interface TickResult {
  status: 'outside_window' | 'config_error' | 'ok';
  error?: string;
  started: number; // approved → sending
  staleToUnknown: number;
  modeMismatchPaused: number;
  claimed: number;
  sent: number;
  requeued: number;
  failed: number;
  cancelled: number;
  pausedFatal: number;
  done: number;
}

export interface TickOptions {
  /** Inject a provider (tests). Defaults to resolveProvider(env). */
  provider?: SmsProvider;
}

const SYSTEM = 'system';

export async function runSenderTick(env: Env, now: Date, opts: TickOptions = {}): Promise<TickResult> {
  const db = env.DB;
  const at = now.toISOString();
  const r: TickResult = {
    status: 'ok',
    started: 0,
    staleToUnknown: 0,
    modeMismatchPaused: 0,
    claimed: 0,
    sent: 0,
    requeued: 0,
    failed: 0,
    cancelled: 0,
    pausedFatal: 0,
    done: 0,
  };

  // Stale claims (crash mid-send) → unknown. Never retried automatically: a retry could double-send.
  // Runs even outside the window so the UI doesn't show "sending" all night.
  const staleBefore = new Date(now.getTime() - STALE_CLAIM_MINUTES * 60_000).toISOString();
  const stale = await db
    .prepare(
      `UPDATE messages SET status = 'unknown', error = 'claim expired: the worker stopped mid-send; check before retrying'
       WHERE status = 'sending' AND claimed_at < ?`,
    )
    .bind(staleBefore)
    .run();
  r.staleToUnknown = stale.meta.changes ?? 0;

  const settings = await getSettings(db);
  if (!isWithinSendWindow(now, settings)) {
    r.status = 'outside_window';
    return r;
  }

  let mode;
  let provider: SmsProvider;
  try {
    mode = resolveSendMode(env);
    provider = opts.provider ?? resolveProvider(env);
  } catch (e) {
    r.status = 'config_error';
    r.error = (e as Error).message;
    console.error(`[sender] configuration error: ${r.error}`);
    return r;
  }

  // approved campaigns whose time has come → sending
  const started = await db
    .prepare(`UPDATE campaigns SET status = 'sending' WHERE status = 'approved' AND (scheduled_at IS NULL OR scheduled_at <= ?)`)
    .bind(at)
    .run();
  r.started = started.meta.changes ?? 0;

  // Safety: a campaign approved in one send mode must never go out in another.
  const mismatched = await all<{ id: number; send_mode: string }>(
    db.prepare(`SELECT id, send_mode FROM campaigns WHERE status = 'sending' AND send_mode != ?`).bind(mode),
  );
  for (const c of mismatched) {
    await db.batch([
      db.prepare(`UPDATE campaigns SET status = 'paused' WHERE id = ? AND status = 'sending'`).bind(c.id),
      auditStmt(db, SYSTEM, 'campaign.auto_pause', 'campaign', c.id, { reason: 'send_mode_mismatch', approved: c.send_mode, current: mode }, now),
    ]);
    r.modeMismatchPaused++;
  }

  // Atomic batch claim.
  const claimId = generateToken(16);
  const claimed = await all<MessageRow>(
    db
      .prepare(
        `UPDATE messages SET status = 'sending', claimed_at = ?, claim_id = ?
         WHERE id IN (
           SELECT m.id FROM messages m JOIN campaigns c ON c.id = m.campaign_id
           WHERE m.status = 'queued' AND c.status = 'sending'
             AND (m.next_attempt_at IS NULL OR m.next_attempt_at <= ?)
           ORDER BY m.id LIMIT ?)
         RETURNING *`,
      )
      .bind(at, claimId, at, Math.max(1, settings.batch_size)),
  );
  r.claimed = claimed.length;

  if (claimed.length > 0) {
    await processClaimed(env, now, claimed, claimId, provider, mode, settings, r);
  }

  // Campaigns with nothing left to send → done.
  const done = await db
    .prepare(
      `UPDATE campaigns SET status = 'done' WHERE status = 'sending'
       AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.campaign_id = campaigns.id AND m.status IN ('pending','queued','sending'))`,
    )
    .run();
  r.done = done.meta.changes ?? 0;
  return r;
}

async function processClaimed(
  env: Env,
  now: Date,
  claimed: MessageRow[],
  claimId: string,
  provider: SmsProvider,
  mode: string,
  settings: Awaited<ReturnType<typeof getSettings>>,
  r: TickResult,
): Promise<void> {
  const db = env.DB;
  const at = now.toISOString();
  const guardianIds = [...new Set(claimed.map((m) => m.guardian_id))];
  const guardians = new Map(
    (
      await all<GuardianRow>(db.prepare(`SELECT * FROM guardians WHERE id IN (${guardianIds.map(() => '?').join(',')})`).bind(...guardianIds))
    ).map((g) => [g.id, g]),
  );
  const allowlist = parseAllowlist(env.TEST_ALLOWLIST);
  const stmts: D1PreparedStatement[] = [];
  const guard = `WHERE id = ? AND status = 'sending' AND claim_id = ?`;

  // Re-check opt-out / consent / cooldown (and allowlist) at send time.
  const toSend: MessageRow[] = [];
  for (const m of claimed) {
    const g = guardians.get(m.guardian_id);
    let reason: SkipReason | null = g
      ? sendTimeSkipReason(g, { now, cooldownDays: settings.cooldown_days, checkCooldown: m.kind === 'initial' })
      : 'invalid_phone';
    if (!reason && mode === 'allowlist' && !allowlist.includes(g!.phone_e164)) reason = 'not_in_allowlist';
    if (reason) {
      stmts.push(db.prepare(`UPDATE messages SET status = 'cancelled', skip_reason = ? ${guard}`).bind(reason, m.id, claimId));
      r.cancelled++;
    } else {
      toSend.push(m);
    }
  }

  const outbound = (m: MessageRow): OutboundSms => ({
    messageId: m.id,
    to: guardians.get(m.guardian_id)!.phone_e164,
    from: settings.sender_id,
    text: m.body,
  });

  const byId = new Map(toSend.map((m) => [m.id, m]));
  const pausedCampaigns = new Set<number>();
  const released = new Set<number>();
  const results: SendResult[] = [];
  if (provider.supportsBulk) {
    if (toSend.length) results.push(...(await safeSend(provider, toSend.map(outbound))));
  } else {
    for (const m of toSend) {
      if (pausedCampaigns.has(m.campaign_id)) {
        // A fatal error paused this campaign: release the claim without counting an attempt.
        stmts.push(db.prepare(`UPDATE messages SET status = 'queued', claim_id = NULL, claimed_at = NULL ${guard}`).bind(m.id, claimId));
        released.add(m.id);
        r.requeued++;
        continue;
      }
      const [res] = await safeSend(provider, [outbound(m)]);
      if (res) results.push(res); // no result → marked `unknown` below (outcome ambiguous)
      if (res && !res.ok && res.errorClass === 'fatal') pausedCampaigns.add(m.campaign_id);
    }
  }

  const pauseQueued = new Set<number>();
  const reported = new Set<number>();
  for (const res of results) {
    const m = byId.get(res.messageId);
    if (!m || reported.has(m.id)) continue;
    reported.add(m.id);
    const attempts = m.attempts + 1;
    if (res.ok) {
      stmts.push(
        db
          .prepare(`UPDATE messages SET status = 'sent', provider_message_id = ?, sent_at = ?, attempts = ?, error = NULL ${guard}`)
          .bind(res.providerMessageId, at, attempts, m.id, claimId),
      );
      if (m.kind === 'initial') {
        stmts.push(db.prepare(`UPDATE guardians SET last_asked_at = ?, updated_at = ? WHERE id = ?`).bind(at, at, m.guardian_id));
      }
      r.sent++;
    } else if (res.errorClass === 'transient' && attempts < settings.max_attempts) {
      stmts.push(
        db
          .prepare(`UPDATE messages SET status = 'queued', attempts = ?, next_attempt_at = ?, error = ?, claim_id = NULL, claimed_at = NULL ${guard}`)
          .bind(attempts, nextAttemptAt(now, attempts).toISOString(), res.error, m.id, claimId),
      );
      r.requeued++;
    } else {
      stmts.push(
        db
          .prepare(`UPDATE messages SET status = 'failed', attempts = ?, failed_at = ?, error = ? ${guard}`)
          .bind(attempts, at, `${res.errorClass}: ${res.error}`, m.id, claimId),
      );
      r.failed++;
      if (res.errorClass === 'fatal' && !pauseQueued.has(m.campaign_id)) {
        pauseQueued.add(m.campaign_id);
        stmts.push(db.prepare(`UPDATE campaigns SET status = 'paused' WHERE id = ? AND status = 'sending'`).bind(m.campaign_id));
        stmts.push(auditStmt(db, SYSTEM, 'campaign.auto_pause', 'campaign', m.campaign_id, { reason: 'fatal_provider_error', error: res.error }, now));
        r.pausedFatal++;
      }
    }
  }
  // The adapter returned no result for a message it was given: we cannot know whether it went out.
  for (const m of toSend) {
    if (reported.has(m.id) || released.has(m.id)) continue;
    stmts.push(db.prepare(`UPDATE messages SET status = 'unknown', error = 'no result from provider' ${guard}`).bind(m.id, claimId));
  }
  if (stmts.length) await db.batch(stmts);
}

/**
 * Adapters classify errors themselves; an exception escaping the adapter is treated as transient
 * for every message in the call.
 */
async function safeSend(provider: SmsProvider, batch: OutboundSms[]): Promise<SendResult[]> {
  try {
    return await provider.send(batch);
  } catch (e) {
    return batch.map((sms) => ({ messageId: sms.messageId, ok: false, errorClass: 'transient', error: `provider threw: ${(e as Error).message}` }));
  }
}
