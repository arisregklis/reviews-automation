import { describe, expect, it, vi } from 'vitest';
import { addHours, nextSendWindowStart } from '../../src/domain/schedule';
import { DEFAULT_SETTINGS } from '../../src/config';
import { adminSession, call, one, q, runCron, templateId, weekdayNoonAfter } from './helpers';

const CSV = [
  'student_full_name,student_first_name,level,guardian_full_name,guardian_first_name,guardian_phone,consent,consent_source',
  'Μαρία Παπαδοπούλου,Μαρία,B2,Ελένη Παπαδοπούλου,Ελένη,691 111 1110,yes,enrollment_form',
  'Νίκος Παπαδόπουλος,Νίκο,C1,Ελένη Παπαδοπούλου,Ελένη,+30 6911111110,yes,enrollment_form',
  'Γιώργος Ιωάννου,Γιώργο,B2,Κώστας Ιωάννου,Κώστας,00306922222220,ναι,verbal',
  'Άννα Νικολάου,Άννα,B2,Σοφία Νικολάου,Σοφία,6933333330,no,',
  'Λάθος Τηλέφωνο,Λάθος,B2,Κάποιος,Κάποιος,2101234567,yes,',
].join('\n');

describe('main flow: import → event → preview → approve → tick → click → reminder', () => {
  it('works end to end in console mode', async () => {
    const logs: string[] = [];
    const logSpy = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => void logs.push(a.join(' ')));
    const admin = await adminSession();

    // --- CSV import: dry run writes nothing, apply writes ---
    const dry = await admin.post('/admin/import', { csv_text: CSV, action: 'dryrun' });
    expect(dry.status).toBe(200);
    const dryHtml = await dry.text();
    expect(dryHtml).toContain('Dry run');
    expect(dryHtml).toContain('is not a Greek mobile number');
    expect((await q('SELECT * FROM guardians')).length).toBe(0);

    const applied = await admin.post('/admin/import', { csv_text: CSV, action: 'apply' });
    expect(applied.status).toBe(303);
    const guardians = await q<{ phone_e164: string; consent_status: string }>('SELECT phone_e164, consent_status FROM guardians ORDER BY id');
    expect(guardians).toEqual([
      { phone_e164: '+306911111110', consent_status: 'granted' },
      { phone_e164: '+306922222220', consent_status: 'granted' },
      { phone_e164: '+306933333330', consent_status: 'unknown' },
    ]);
    const students = await q<{ id: number }>('SELECT id FROM students ORDER BY id');
    expect(students).toHaveLength(4);

    // Re-importing the same file changes nothing.
    await admin.post('/admin/import', { csv_text: CSV, action: 'apply' });
    expect(await q('SELECT * FROM students')).toHaveLength(4);

    await admin.post('/admin/settings', {
      school_name: 'Smart English',
      sender_id: 'SmartEng',
      place_id: 'ChIJtest123',
      quiet_start: '10:00',
      quiet_end: '20:30',
      cooldown_days: '180',
      batch_size: '25',
      max_attempts: '3',
      price_per_segment_eur: '0.05',
    });

    // --- Event with every student ticked ---
    const ev = await admin.post('/admin/events', {
      type: 'exam_results',
      title: 'Cambridge results Dec 2026',
      exam_name: 'B2 First',
      event_date: '2026-12-01',
      student_ids: students.map((s) => String(s.id)),
    });
    expect(ev.status).toBe(303);
    const eventId = (await one<{ id: number }>('SELECT id FROM events')).id;

    // --- Campaign draft + preview ---
    const created = await admin.post('/admin/campaigns', {
      event_id: String(eventId),
      template_id: String(await templateId('exam_results', 'initial')),
      reminder_template_id: String(await templateId('exam_results', 'reminder')),
      reminder_after_hours: '72',
    });
    expect(created.status).toBe(303);
    const campaignId = (await one<{ id: number }>('SELECT id FROM campaigns')).id;
    expect(created.headers.get('Location')).toContain(`/admin/campaigns/${campaignId}`);

    const msgs = await q<{ guardian_id: number; status: string; skip_reason: string | null; body: string }>(
      'SELECT guardian_id, status, skip_reason, body FROM messages WHERE campaign_id = ? ORDER BY guardian_id',
      campaignId,
    );
    expect(msgs.map((m) => [m.status, m.skip_reason])).toEqual([
      ['pending', null],
      ['pending', null],
      ['skipped', 'no_consent'],
    ]);
    expect(msgs[0]!.body).toContain('Μπράβο Μαρία και Νίκο για το B2 First!');
    expect(msgs[0]!.body).toContain('Smart English');
    expect(msgs[0]!.body).toMatch(/https:\/\/school\.example\/r\/[0-9A-Za-z]{10}/);
    expect(msgs[0]!.body).toMatch(/https:\/\/school\.example\/u\/[0-9A-Za-z]{10}/);

    const preview = await (await admin.get(`/admin/campaigns/${campaignId}`)).text();
    expect(preview).toContain('messages to send');
    expect(preview).toContain('No consent');
    expect(preview).toContain('Μαρία και Νίκο');
    expect(preview).toContain('TEST MODE');

    // --- Nothing is sent before approval ---
    const tick1 = weekdayNoonAfter(new Date());
    await runCron('* * * * *', tick1);
    expect((await q(`SELECT * FROM messages WHERE status = 'sent'`)).length).toBe(0);

    // --- Approve ---
    expect((await admin.post(`/admin/campaigns/${campaignId}/approve`, {})).status).toBe(303);
    expect((await one<{ status: string; send_mode: string }>('SELECT status, send_mode FROM campaigns')).status).toBe('approved');
    expect((await q(`SELECT * FROM messages WHERE status = 'queued'`)).length).toBe(2);
    const audit = await q<{ action: string }>(`SELECT action FROM audit_log WHERE action = 'campaign.approve'`);
    expect(audit).toHaveLength(1);

    // --- Outside quiet hours nothing happens ---
    const night = new Date(tick1.getTime() - 4 * 3600_000); // 08:00 Athens
    await runCron('* * * * *', night);
    expect((await one<{ status: string }>('SELECT status FROM campaigns')).status).toBe('approved');

    // --- Scheduled tick sends via ConsoleProvider ---
    await runCron('* * * * *', tick1);
    const sent = await q<{ guardian_id: number; status: string; provider_message_id: string; token: string; sent_at: string }>(
      `SELECT guardian_id, status, provider_message_id, token, sent_at FROM messages WHERE campaign_id = ? AND kind = 'initial' AND status != 'skipped' ORDER BY guardian_id`,
      campaignId,
    );
    expect(sent.map((m) => m.status)).toEqual(['sent', 'sent']);
    expect(sent.every((m) => m.provider_message_id.startsWith('console-'))).toBe(true);
    expect(sent[0]!.sent_at).toBe(tick1.toISOString());
    expect(logs.filter((l) => l.includes('[sms:console]'))).toHaveLength(2);
    expect((await one<{ status: string }>('SELECT status FROM campaigns')).status).toBe('done');
    const asked = await q<{ last_asked_at: string | null }>('SELECT last_asked_at FROM guardians ORDER BY id');
    expect(asked.map((g) => g.last_asked_at)).toEqual([tick1.toISOString(), tick1.toISOString(), null]);

    // --- DLR webhook (simulated) ---
    expect((await call('/webhooks/sms/wrong', { method: 'POST', body: '{}' })).status).toBe(404);
    const dlr = await call('/webhooks/sms/test-webhook-secret', {
      method: 'POST',
      body: JSON.stringify({ reports: [{ providerMessageId: sent[0]!.provider_message_id, status: 'delivered' }] }),
    });
    expect(await dlr.json()).toMatchObject({ ok: true, reports: 1 });
    const dup = await call('/webhooks/sms/test-webhook-secret', {
      method: 'POST',
      body: JSON.stringify({ reports: [{ providerMessageId: sent[0]!.provider_message_id, status: 'failed' }] }),
    });
    expect(await dup.json()).toMatchObject({ reports: 0 }); // monotonic: delivered stays delivered

    // --- Click: parent A clicks (real browser), parent B only gets a link-preview bot ---
    const click = await call(`/r/${sent[0]!.token}`, { headers: { 'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Safari/604.1' } });
    expect(click.status).toBe(302);
    expect(click.headers.get('Location')).toBe('https://search.google.com/local/writereview?placeid=ChIJtest123');
    const botClick = await call(`/r/${sent[1]!.token}`, { headers: { 'User-Agent': 'WhatsApp/2.23.20.0 A' } });
    expect(botClick.status).toBe(302);
    const clicks = await q<{ message_id: number; is_bot: number }>('SELECT message_id, is_bot FROM clicks ORDER BY id');
    expect(clicks.map((c) => c.is_bot)).toEqual([0, 1]);
    const clickState = await q<{ first_clicked_at: string | null; click_count: number }>(
      `SELECT first_clicked_at, click_count FROM messages WHERE kind = 'initial' AND status != 'skipped' ORDER BY guardian_id`,
    );
    expect(clickState[0]!.click_count).toBe(1);
    expect(clickState[0]!.first_clicked_at).not.toBeNull();
    expect(clickState[1]).toEqual({ first_clicked_at: null, click_count: 0 });
    expect((await call('/r/AAAAAAAAAA')).status).toBe(404);

    // --- Reminder planner: too early → nothing; after 72h → only the non-clicker ---
    await runCron('30 7 * * *', addHours(tick1, 24));
    expect((await q(`SELECT * FROM messages WHERE kind = 'reminder'`)).length).toBe(0);
    const reminderDay = addHours(tick1, 73);
    await runCron('30 7 * * *', reminderDay);
    const reminders = await q<{ guardian_id: number; status: string; body: string }>(`SELECT guardian_id, status, body FROM messages WHERE kind = 'reminder'`);
    expect(reminders).toHaveLength(1);
    expect(reminders[0]!.guardian_id).toBe(2);
    expect(reminders[0]!.status).toBe('queued');
    expect((await one<{ status: string }>('SELECT status FROM campaigns')).status).toBe('sending');
    // Running the planner again never creates a second reminder.
    await runCron('30 7 * * *', addHours(reminderDay, 24));
    expect((await q(`SELECT * FROM messages WHERE kind = 'reminder'`)).length).toBe(1);

    // --- The minute sender sends the reminder (cooldown does not block reminders) ---
    const tick2 = new Date(nextSendWindowStart(reminderDay, DEFAULT_SETTINGS).getTime() + 3600_000);
    await runCron('* * * * *', tick2);
    expect((await one<{ status: string }>(`SELECT status FROM messages WHERE kind = 'reminder'`)).status).toBe('sent');
    expect((await one<{ status: string }>('SELECT status FROM campaigns')).status).toBe('done');
    // last_asked_at is only updated by initial messages
    expect((await one<{ last_asked_at: string }>('SELECT last_asked_at FROM guardians WHERE id = 2')).last_asked_at).toBe(tick1.toISOString());

    // --- Opt-out: GET only confirms, POST opts out ---
    const optGet = await call(`/u/${sent[1]!.token}`);
    expect(optGet.status).toBe(200);
    expect(await optGet.text()).toContain('Ναι, διαγραφή');
    expect((await one<{ opted_out_at: string | null }>('SELECT opted_out_at FROM guardians WHERE id = 2')).opted_out_at).toBeNull();
    const optPost = await call(`/u/${sent[1]!.token}`, { method: 'POST' });
    expect(optPost.status).toBe(200);
    expect((await one<{ opted_out_at: string | null }>('SELECT opted_out_at FROM guardians WHERE id = 2')).opted_out_at).not.toBeNull();
    expect((await q(`SELECT * FROM audit_log WHERE action = 'guardian.opt_out'`)).length).toBe(1);

    // --- Live campaign page + dashboard render ---
    expect(await (await admin.get(`/admin/campaigns/${campaignId}`)).text()).toContain('Segments sent');
    const dash = await (await admin.get('/admin')).text();
    expect(dash).toContain('Messages sent this month');
    logSpy.mockRestore();
  });
});
