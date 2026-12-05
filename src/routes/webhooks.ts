/**
 * POST /webhooks/sms/:secret: delivery reports and inbound SMS (section 5.5).
 */
import { Hono } from 'hono';
import type { AppEnv } from '../app-types';
import { normalizeGreekMobile } from '../domain/phone';
import { optOutGuardian } from '../services/guardians';
import { resolveProvider } from '../sms';
import { timingSafeEqual } from '../util';

export const webhooks = new Hono<AppEnv>();

const STOP_WORDS = /^\s*(stop|stopp|unsubscribe|διαγραφη|διαγραφή|στοπ|stop\s+\S+)\s*$/i;

webhooks.post('/webhooks/sms/:secret', async (c) => {
  const expected = c.env.WEBHOOK_SECRET;
  if (!expected || !timingSafeEqual(c.req.param('secret'), expected)) return c.text('Not found', 404);

  let parsed;
  try {
    parsed = await resolveProvider(c.env).parseWebhook(c.req.raw);
  } catch (e) {
    console.error('[webhook] parse failed', e);
    return c.json({ ok: true, ignored: true }); // 200 so the provider doesn't retry forever
  }
  const db = c.env.DB;
  const now = new Date().toISOString();
  let updated = 0;
  for (const r of parsed.reports) {
    // Monotonic: only sent/unknown move to delivered/failed; duplicates are ignored.
    const res =
      r.status === 'delivered'
        ? await db
            .prepare(`UPDATE messages SET status = 'delivered', delivered_at = ? WHERE provider_message_id = ? AND status IN ('sent','unknown')`)
            .bind(now, r.providerMessageId)
            .run()
        : await db
            .prepare(`UPDATE messages SET status = 'failed', failed_at = ?, error = ? WHERE provider_message_id = ? AND status IN ('sent','unknown')`)
            .bind(now, `dlr: ${r.error ?? 'failed'}`, r.providerMessageId)
            .run();
    updated += res.meta.changes ?? 0;
  }
  let optedOut = 0;
  for (const m of parsed.inbound) {
    if (!STOP_WORDS.test(m.text.normalize('NFC'))) continue;
    const phone = normalizeGreekMobile(m.from);
    if (!phone) continue;
    const g = await db.prepare('SELECT id FROM guardians WHERE phone_e164 = ?').bind(phone).first<{ id: number }>();
    if (!g) continue;
    await optOutGuardian(db, g.id, 'guardian', 'inbound_sms', new Date());
    optedOut++;
  }
  return c.json({ ok: true, reports: updated, optedOut });
});
