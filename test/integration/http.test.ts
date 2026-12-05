import { describe, expect, it } from 'vitest';
import { isBot } from '../../src/routes/public';
import { adminSession, call, one, q } from './helpers';

describe('admin pages', () => {
  it('render every main page with the send-mode banner', async () => {
    const admin = await adminSession();
    for (const path of ['/admin', '/admin/events', '/admin/events/new', '/admin/campaigns', '/admin/guardians', '/admin/students', '/admin/import', '/admin/templates', '/admin/templates/new', '/admin/templates/1', '/admin/reviews', '/admin/settings', '/admin/export']) {
      const res = await admin.get(path);
      expect(res.status, path).toBe(200);
      expect(await res.text(), path).toContain('id="mode-banner"');
    }
  });

  it('rejects POSTs without a valid CSRF token or from another origin', async () => {
    const admin = await adminSession();
    expect((await admin.post('/admin/reviews', { review_count: '10' }, { csrf: null })).status).toBe(403);
    expect((await admin.post('/admin/reviews', { review_count: '10' }, { csrf: 'x'.repeat(32) })).status).toBe(403);
    expect((await admin.post('/admin/reviews', { review_count: '10' }, { origin: 'https://evil.example' })).status).toBe(403);
    expect((await q('SELECT * FROM review_snapshots')).length).toBe(0);
    expect((await admin.post('/admin/reviews', { review_count: '10', rating: '4,8' })).status).toBe(303);
    expect(await one('SELECT review_count, rating, source FROM review_snapshots')).toEqual({ review_count: 10, rating: 4.8, source: 'manual' });
  });

  it('refuses admin access on a non-local host when DEV_AUTH_EMAIL is set', async () => {
    const res = await call('/admin').then(() => fetchHost('https://reviews.school.gr/admin'));
    expect(res.status).toBe(500);
    expect(await res.text()).toContain('DEV_AUTH_EMAIL');
  });

  it('template validation blocks saving without {review_link}', async () => {
    const admin = await adminSession();
    const res = await admin.post('/admin/templates', { name: 'Bad', event_type: 'custom', kind: 'initial', body: 'Γεια σας', active: '1' });
    expect(res.status).toBe(303);
    expect(decodeURIComponent(res.headers.get('Location') ?? '')).toContain('{review_link}');
    const preview = await (await admin.get('/admin/templates/preview?body=' + encodeURIComponent('Hi {review_link}'))).json<{ info: { encoding: string } }>();
    expect(preview.info.encoding).toBe('GSM7');
  });

  it('every seeded template is valid (≤ 4 segments, has {review_link})', async () => {
    const admin = await adminSession();
    const rows = await q<{ body: string; name: string }>('SELECT name, body FROM templates');
    expect(rows.length).toBe(12);
    for (const t of rows) {
      const r = await (await admin.get('/admin/templates/preview?body=' + encodeURIComponent(t.body))).json<{ errors: string[]; info: { segments: number } }>();
      expect(r.errors, t.name).toEqual([]);
      expect(r.info.segments, t.name).toBeLessThanOrEqual(3);
    }
  });

  it('exports CSV with a header even for empty tables', async () => {
    const admin = await adminSession();
    const res = await admin.get('/admin/export/clicks.csv');
    expect(res.headers.get('Content-Type')).toContain('text/csv');
    expect((await res.text()).replace('﻿', '')).toBe('id,message_id,clicked_at,is_bot\r\n');
    expect((await admin.get('/admin/export/sqlite_master.csv')).status).toBe(404);
  });
});

describe('public routes', () => {
  it('/health', async () => {
    expect(await (await call('/health')).json()).toEqual({ ok: true });
  });
  it('detects link-preview bots', () => {
    expect(isBot('WhatsApp/2.23')).toBe(true);
    expect(isBot('facebookexternalhit/1.1 Facebot Twitterbot/1.0')).toBe(true); // iMessage preview
    expect(isBot('Viber/20.0')).toBe(true);
    expect(isBot('TelegramBot (like TwitterBot)')).toBe(true);
    expect(isBot(undefined)).toBe(true);
    expect(isBot('Mozilla/5.0 (Linux; Android 14) Chrome/130 Mobile Safari/537.36')).toBe(false);
    expect(isBot('Mozilla/5.0 (iPhone) Safari/604.1', 'HEAD')).toBe(true);
  });
  it('unknown tokens get a 404 page', async () => {
    expect((await call('/u/AAAAAAAAAA')).status).toBe(404);
    expect((await call('/r/bad')).status).toBe(404);
  });
});

async function fetchHost(url: string) {
  const { createExecutionContext, waitOnExecutionContext } = await import('cloudflare:test');
  const worker = (await import('../../src/index')).default;
  const { testEnv } = await import('./helpers');
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(url), testEnv, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}
