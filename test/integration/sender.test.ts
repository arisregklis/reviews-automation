import { describe, expect, it } from 'vitest';
import { approveCampaign, cancelCampaign, createCampaign, pauseCampaign, resumeCampaign, retryMessages } from '../../src/services/campaigns';
import { runSenderTick } from '../../src/services/sender';
import type { OutboundSms, SendResult, SmsProvider } from '../../src/sms';
import { ConsoleProvider } from '../../src/sms';
import { one, q, seedEvent, seedFamily, templateId, testEnv, weekdayNoonAfter } from './helpers';

/** Provider that records every send and can be slow, to interleave concurrent ticks. */
class CountingProvider implements SmsProvider {
  readonly name = 'counting';
  sends = new Map<number, number>();
  constructor(
    readonly supportsBulk: boolean,
    private readonly delayMs = 0,
    private readonly outcome: (sms: OutboundSms) => SendResult | null = () => null,
  ) {}
  async send(batch: OutboundSms[]): Promise<SendResult[]> {
    if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
    return batch.map((sms) => {
      this.sends.set(sms.messageId, (this.sends.get(sms.messageId) ?? 0) + 1);
      return this.outcome(sms) ?? { messageId: sms.messageId, ok: true, providerMessageId: `p-${sms.messageId}-${this.sends.get(sms.messageId)}` };
    });
  }
  async parseWebhook() {
    return { reports: [], inbound: [] };
  }
}

async function approvedCampaign(families: Awaited<ReturnType<typeof seedFamily>>[], opts: { reminder?: boolean } = {}) {
  const eventId = await seedEvent(families.flatMap((f) => f.studentIds));
  const now = new Date();
  const id = await createCampaign(
    testEnv,
    {
      eventId,
      templateId: await templateId('exam_results', 'initial'),
      reminderTemplateId: opts.reminder ? await templateId('exam_results', 'reminder') : null,
    },
    'test@example.com',
    now,
  );
  await approveCampaign(testEnv, id, 'test@example.com', now);
  return id;
}

describe('siblings', () => {
  it('two siblings produce exactly one message with both names', async () => {
    const fam = await seedFamily({ students: ['Μαρία', 'Νίκο'] });
    const id = await approvedCampaign([fam]);
    const msgs = await q<{ body: string }>('SELECT body FROM messages WHERE campaign_id = ?', id);
    expect(msgs).toHaveLength(1);
    expect(msgs[0]!.body).toContain('Μαρία και Νίκο');
  });

  it('three siblings are joined as "Α, Β και Γ" and sent once', async () => {
    const fam = await seedFamily({ students: ['Άννα', 'Βασίλη', 'Γιώργο'] });
    const id = await approvedCampaign([fam]);
    const msgs = await q<{ id: number; body: string }>('SELECT id, body FROM messages WHERE campaign_id = ?', id);
    expect(msgs).toHaveLength(1);
    expect(msgs[0]!.body).toContain('Άννα, Βασίλη και Γιώργο');
    const p = new CountingProvider(true);
    await runSenderTick(testEnv, weekdayNoonAfter(new Date()), { provider: p });
    expect(p.sends.get(msgs[0]!.id)).toBe(1);
  });
});

describe('idempotency', () => {
  it('two concurrent ticks never send the same message twice', async () => {
    const families = [];
    for (let i = 0; i < 8; i++) families.push(await seedFamily({ students: [`Παιδί${i}`] }));
    const id = await approvedCampaign(families);
    const provider = new CountingProvider(false, 5); // per-message sends, slow → ticks interleave
    const at = weekdayNoonAfter(new Date());
    const [a, b] = await Promise.all([runSenderTick(testEnv, at, { provider }), runSenderTick(testEnv, at, { provider })]);
    expect(a.claimed + b.claimed).toBe(8);
    expect([...provider.sends.values()].every((n) => n === 1)).toBe(true);
    expect(provider.sends.size).toBe(8);

    const again = await runSenderTick(testEnv, new Date(at.getTime() + 60_000), { provider });
    expect(again.claimed).toBe(0);
    expect(provider.sends.size).toBe(8);
    expect((await q(`SELECT * FROM messages WHERE campaign_id = ? AND status = 'sent'`, id)).length).toBe(8);
    expect((await one<{ status: string }>('SELECT status FROM campaigns WHERE id = ?', id)).status).toBe('done');
  });

  it('respects batch_size per tick', async () => {
    await testEnv.DB.prepare(`UPDATE settings SET value = '3' WHERE key = 'batch_size'`).run();
    const families = [];
    for (let i = 0; i < 5; i++) families.push(await seedFamily({ students: [`Β${i}`] }));
    const id = await approvedCampaign(families);
    const p = new CountingProvider(true);
    const at = weekdayNoonAfter(new Date());
    expect((await runSenderTick(testEnv, at, { provider: p })).sent).toBe(3);
    expect((await one<{ status: string }>('SELECT status FROM campaigns WHERE id = ?', id)).status).toBe('sending');
    expect((await runSenderTick(testEnv, new Date(at.getTime() + 60_000), { provider: p })).sent).toBe(2);
    expect((await one<{ status: string }>('SELECT status FROM campaigns WHERE id = ?', id)).status).toBe('done');
    await testEnv.DB.prepare(`UPDATE settings SET value = '25' WHERE key = 'batch_size'`).run();
  });
});

describe('error classes', () => {
  it('transient → requeued with backoff, then failed after max attempts', async () => {
    const fam = await seedFamily({ students: ['Τ'] });
    const id = await approvedCampaign([fam]);
    const p = new CountingProvider(true, 0, (s) => ({ messageId: s.messageId, ok: false, errorClass: 'transient', error: 'timeout' }));
    const t0 = weekdayNoonAfter(new Date());
    await runSenderTick(testEnv, t0, { provider: p });
    let m = await one<{ status: string; attempts: number; next_attempt_at: string }>('SELECT * FROM messages WHERE campaign_id = ?', id);
    expect(m).toMatchObject({ status: 'queued', attempts: 1, next_attempt_at: new Date(t0.getTime() + 2 * 60_000).toISOString() });

    // Not before the backoff expires
    expect((await runSenderTick(testEnv, new Date(t0.getTime() + 60_000), { provider: p })).claimed).toBe(0);
    await runSenderTick(testEnv, new Date(t0.getTime() + 2 * 60_000), { provider: p });
    m = await one('SELECT * FROM messages WHERE campaign_id = ?', id);
    expect(m).toMatchObject({ status: 'queued', attempts: 2, next_attempt_at: new Date(t0.getTime() + 12 * 60_000).toISOString() });
    await runSenderTick(testEnv, new Date(t0.getTime() + 12 * 60_000), { provider: p });
    m = await one('SELECT * FROM messages WHERE campaign_id = ?', id);
    expect(m).toMatchObject({ status: 'failed', attempts: 3 });
    expect((await one<{ status: string }>('SELECT status FROM campaigns WHERE id = ?', id)).status).toBe('done');
    // last_asked_at is not set for a message that never went out
    expect((await one<{ last_asked_at: string | null }>('SELECT last_asked_at FROM guardians WHERE id = ?', fam.guardianId)).last_asked_at).toBeNull();
  });

  it('permanent → failed immediately', async () => {
    const fam = await seedFamily({ students: ['Π'], phone: '+306900000099' }); // ConsoleProvider simulates permanent
    const id = await approvedCampaign([fam]);
    await runSenderTick(testEnv, weekdayNoonAfter(new Date()), { provider: new ConsoleProvider({ log: () => {} }) });
    expect(await one('SELECT status, attempts, error FROM messages WHERE campaign_id = ?', id)).toMatchObject({
      status: 'failed',
      attempts: 1,
      error: 'permanent: simulated invalid number',
    });
  });

  it('fatal → failed and the campaign is paused (and shown on the dashboard)', async () => {
    const bad = await seedFamily({ students: ['Φ'], phone: '+306900000097' });
    const good = await seedFamily({ students: ['Γ'] });
    const id = await approvedCampaign([bad, good]);
    const p = new CountingProvider(false, 0, (s) =>
      s.to.endsWith('97') ? { messageId: s.messageId, ok: false, errorClass: 'fatal', error: 'bad API key' } : null,
    );
    const r = await runSenderTick(testEnv, weekdayNoonAfter(new Date()), { provider: p });
    expect(r.pausedFatal).toBe(1);
    expect((await one<{ status: string }>('SELECT status FROM campaigns WHERE id = ?', id)).status).toBe('paused');
    const statuses = await q<{ guardian_id: number; status: string }>('SELECT guardian_id, status FROM messages WHERE campaign_id = ? ORDER BY guardian_id', id);
    expect(statuses).toEqual([
      { guardian_id: bad.guardianId, status: 'failed' },
      { guardian_id: good.guardianId, status: 'queued' }, // released, not attempted
    ]);
    expect((await q(`SELECT * FROM audit_log WHERE action = 'campaign.auto_pause' AND entity_id = ?`, id)).length).toBe(1);

    await resumeCampaign(testEnv, id, 'staff', new Date());
    await runSenderTick(testEnv, weekdayNoonAfter(new Date()), { provider: p });
    expect((await one<{ status: string }>('SELECT status FROM messages WHERE guardian_id = ?', good.guardianId)).status).toBe('sent');
  });

  it('a stale claim becomes unknown and is only retried by staff', async () => {
    const fam = await seedFamily({ students: ['Σ'] });
    const id = await approvedCampaign([fam]);
    const t0 = weekdayNoonAfter(new Date());
    await testEnv.DB.prepare(`UPDATE campaigns SET status = 'sending' WHERE id = ?`).bind(id).run();
    // Simulate a crash mid-send: claimed 11 minutes ago, never finished.
    await testEnv.DB.prepare(`UPDATE messages SET status = 'sending', claim_id = 'dead', claimed_at = ? WHERE campaign_id = ?`)
      .bind(new Date(t0.getTime() - 11 * 60_000).toISOString(), id)
      .run();
    const p = new CountingProvider(true);
    const r = await runSenderTick(testEnv, t0, { provider: p });
    expect(r.staleToUnknown).toBe(1);
    expect(p.sends.size).toBe(0);
    expect((await one<{ status: string }>('SELECT status FROM messages WHERE campaign_id = ?', id)).status).toBe('unknown');
    expect((await one<{ status: string }>('SELECT status FROM campaigns WHERE id = ?', id)).status).toBe('done');

    expect(await retryMessages(testEnv, id, 'all', 'staff', new Date())).toBe(1);
    expect((await one<{ status: string }>('SELECT status FROM campaigns WHERE id = ?', id)).status).toBe('sending');
    await runSenderTick(testEnv, new Date(t0.getTime() + 60_000), { provider: p });
    expect((await one<{ status: string }>('SELECT status FROM messages WHERE campaign_id = ?', id)).status).toBe('sent');
  });

  it('a non-bulk provider returning no result (ambiguous timeout) → unknown, not retried', async () => {
    const fam = await seedFamily({ students: ['Τ'] });
    const id = await approvedCampaign([fam]);
    const silent: SmsProvider = {
      name: 'silent',
      supportsBulk: false,
      send: async () => [],
      parseWebhook: async () => ({ reports: [], inbound: [] }),
    };
    const t0 = weekdayNoonAfter(new Date());
    await runSenderTick(testEnv, t0, { provider: silent });
    expect((await one<{ status: string }>('SELECT status FROM messages WHERE campaign_id = ?', id)).status).toBe('unknown');
    const p = new CountingProvider(false);
    await runSenderTick(testEnv, new Date(t0.getTime() + 60_000), { provider: p });
    expect(p.sends.size).toBe(0);
  });
});

describe('send-time re-checks and lifecycle', () => {
  it('opt-out between approval and sending cancels the message', async () => {
    const fam = await seedFamily({ students: ['Ο'] });
    const id = await approvedCampaign([fam]);
    await testEnv.DB.prepare('UPDATE guardians SET opted_out_at = ? WHERE id = ?').bind(new Date().toISOString(), fam.guardianId).run();
    const p = new CountingProvider(true);
    await runSenderTick(testEnv, weekdayNoonAfter(new Date()), { provider: p });
    expect(p.sends.size).toBe(0);
    expect(await one('SELECT status, skip_reason FROM messages WHERE campaign_id = ?', id)).toEqual({ status: 'cancelled', skip_reason: 'opted_out' });
  });

  it('consent revoked between approval and sending cancels the message', async () => {
    const fam = await seedFamily({ students: ['Κ'] });
    const id = await approvedCampaign([fam]);
    await testEnv.DB.prepare(`UPDATE guardians SET consent_status = 'revoked' WHERE id = ?`).bind(fam.guardianId).run();
    await runSenderTick(testEnv, weekdayNoonAfter(new Date()), { provider: new CountingProvider(true) });
    expect(await one('SELECT status, skip_reason FROM messages WHERE campaign_id = ?', id)).toEqual({ status: 'cancelled', skip_reason: 'no_consent' });
  });

  it('cooldown and active_elsewhere skip a family in a second campaign', async () => {
    const fam = await seedFamily({ students: ['Δ'] });
    const first = await approvedCampaign([fam]);
    // While the first campaign is still active, a second one skips the family.
    const second = await approvedCampaign([fam]);
    expect(await one('SELECT status, skip_reason FROM messages WHERE campaign_id = ?', second)).toEqual({ status: 'skipped', skip_reason: 'active_elsewhere' });
    await runSenderTick(testEnv, weekdayNoonAfter(new Date()), { provider: new CountingProvider(true) });
    expect((await one<{ status: string }>('SELECT status FROM messages WHERE campaign_id = ?', first)).status).toBe('sent');
    // After sending, the cooldown applies.
    await testEnv.DB.prepare('UPDATE guardians SET last_asked_at = ? WHERE id = ?').bind(new Date().toISOString(), fam.guardianId).run();
    const third = await approvedCampaign([fam]);
    expect(await one('SELECT status, skip_reason FROM messages WHERE campaign_id = ?', third)).toEqual({ status: 'skipped', skip_reason: 'cooldown' });
  });

  it('outcome is stored but never filters anyone (P1)', async () => {
    const pass = await seedFamily({ students: ['Π1'] });
    const fail = await seedFamily({ students: ['Π2'] });
    const eventId = await seedEvent([...pass.studentIds, ...fail.studentIds], { [pass.studentIds[0]!]: 'pass', [fail.studentIds[0]!]: 'fail' });
    const id = await createCampaign(testEnv, { eventId, templateId: await templateId('exam_results', 'initial'), reminderTemplateId: null }, 't', new Date());
    expect((await q<{ status: string }>('SELECT status FROM messages WHERE campaign_id = ?', id)).map((m) => m.status)).toEqual(['pending', 'pending']);
  });

  it('a scheduled campaign waits for scheduled_at', async () => {
    const fam = await seedFamily({ students: ['Χ'] });
    const eventId = await seedEvent(fam.studentIds);
    const at = weekdayNoonAfter(new Date());
    const id = await createCampaign(
      testEnv,
      { eventId, templateId: await templateId('exam_results', 'initial'), reminderTemplateId: null, scheduledAt: new Date(at.getTime() + 3600_000).toISOString() },
      't',
      new Date(),
    );
    await approveCampaign(testEnv, id, 't', new Date());
    await runSenderTick(testEnv, at, { provider: new CountingProvider(true) });
    expect((await one<{ status: string }>('SELECT status FROM campaigns WHERE id = ?', id)).status).toBe('approved');
    await runSenderTick(testEnv, new Date(at.getTime() + 3600_000), { provider: new CountingProvider(true) });
    expect((await one<{ status: string }>('SELECT status FROM campaigns WHERE id = ?', id)).status).toBe('done');
  });

  it('pause stops sending; cancel from paused cancels queued messages', async () => {
    const fam = await seedFamily({ students: ['Ψ'] });
    const id = await approvedCampaign([fam]);
    await testEnv.DB.prepare(`UPDATE campaigns SET status = 'sending' WHERE id = ?`).bind(id).run();
    await pauseCampaign(testEnv, id, 'staff', new Date());
    const p = new CountingProvider(true);
    await runSenderTick(testEnv, weekdayNoonAfter(new Date()), { provider: p });
    expect(p.sends.size).toBe(0);
    await cancelCampaign(testEnv, id, 'staff', new Date());
    expect((await one<{ status: string }>('SELECT status FROM messages WHERE campaign_id = ?', id)).status).toBe('cancelled');
    await expect(resumeCampaign(testEnv, id, 'staff', new Date())).rejects.toThrow(/Cannot resume a cancelled/);
  });

  it('allowlist mode without a real provider cannot approve, and the sender refuses to send', async () => {
    const fam = await seedFamily({ students: ['Ω'] });
    const eventId = await seedEvent(fam.studentIds);
    const allowEnv = { ...testEnv, SEND_MODE: 'allowlist', TEST_ALLOWLIST: fam.phone };
    const id = await createCampaign(allowEnv, { eventId, templateId: await templateId('exam_results', 'initial'), reminderTemplateId: null }, 't', new Date());
    await expect(approveCampaign(allowEnv, id, 't', new Date())).rejects.toThrow(/needs a real SMS provider/);
    const r = await runSenderTick(allowEnv, weekdayNoonAfter(new Date()));
    expect(r.status).toBe('config_error');
  });

  it('a campaign approved in console mode is paused if the system switches to another mode', async () => {
    const fam = await seedFamily({ students: ['Ε'] });
    const id = await approvedCampaign([fam]);
    const liveEnv = { ...testEnv, SEND_MODE: 'live' };
    const p = new CountingProvider(true);
    const r = await runSenderTick(liveEnv, weekdayNoonAfter(new Date()), { provider: p });
    expect(r.modeMismatchPaused).toBeGreaterThanOrEqual(1);
    expect(p.sends.size).toBe(0);
    expect((await one<{ status: string }>('SELECT status FROM campaigns WHERE id = ?', id)).status).toBe('paused');
  });

  it('allowlist mode skips numbers that are not on the allowlist', async () => {
    const inList = await seedFamily({ students: ['Λ1'] });
    const notInList = await seedFamily({ students: ['Λ2'] });
    const eventId = await seedEvent([...inList.studentIds, ...notInList.studentIds]);
    const allowEnv = { ...testEnv, SEND_MODE: 'allowlist', TEST_ALLOWLIST: inList.phone };
    const id = await createCampaign(allowEnv, { eventId, templateId: await templateId('exam_results', 'initial'), reminderTemplateId: null }, 't', new Date());
    expect((await q<{ skip_reason: string | null }>('SELECT skip_reason FROM messages WHERE campaign_id = ? ORDER BY guardian_id', id)).map((m) => m.skip_reason)).toEqual([
      null,
      'not_in_allowlist',
    ]);
  });
});
