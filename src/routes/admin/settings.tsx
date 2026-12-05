import { Hono } from 'hono';
import type { AppEnv } from '../../app-types';
import type { Settings } from '../../config';
import { all, audit, getSettings, saveSettings, type ReviewSnapshotRow } from '../../db/queries';
import { parseHHMM } from '../../domain/schedule';
import { parseAllowlist } from '../../env';
import { toCsv } from '../../services/csv';
import { ServiceError } from '../../services/errors';
import { fmtDateTime, str } from '../../util';
import { Csrf, Layout } from '../../views/layout';
import { errMsg } from './contacts';
import { back, form } from './middleware';

export const settings = new Hono<AppEnv>();

const FIELDS: { key: keyof Settings; label: string; hint?: string; type?: string }[] = [
  { key: 'school_name', label: 'School name (short, used as {school})' },
  { key: 'sender_id', label: 'SMS sender ID', hint: 'Max 11 letters/digits, must be approved by the provider.' },
  { key: 'place_id', label: 'Google Place ID', hint: 'The review link goes to search.google.com/local/writereview?placeid=…' },
  { key: 'quiet_start', label: 'Send from (Athens, HH:MM)' },
  { key: 'quiet_end', label: 'Send until (Athens, HH:MM)' },
  { key: 'cooldown_days', label: 'Cooldown between asks (days)', type: 'number' },
  { key: 'batch_size', label: 'Messages per minute (batch size)', type: 'number' },
  { key: 'max_attempts', label: 'Max attempts per message', type: 'number' },
  { key: 'price_per_segment_eur', label: 'Price per SMS segment (€)', hint: 'For cost estimates. Leave empty if unknown.' },
];

settings.get('/settings', async (c) => {
  const s = await getSettings(c.env.DB);
  const ctx = c.get('page');
  const allow = parseAllowlist(c.env.TEST_ALLOWLIST);
  return c.html(
    <Layout title="Settings" ctx={ctx}>
      <h1>Settings</h1>
      <form method="post" action="/admin/settings" class="card">
        <Csrf ctx={ctx} />
        {FIELDS.map((f) => (
          <>
            <label>{f.label}</label>
            <input type={f.type ?? 'text'} name={f.key} value={s[f.key] == null ? '' : String(s[f.key])} />
            {f.hint ? <div class="small muted">{f.hint}</div> : null}
          </>
        ))}
        <label class="row" style="font-weight:normal">
          <input type="checkbox" name="send_on_sunday" value="true" checked={s.send_on_sunday} /> Allow sending on Sundays
        </label>
        <p>
          <button type="submit">Save settings</button>
        </p>
      </form>
      <h2>Environment (read-only)</h2>
      <table>
        <tr>
          <th>SEND_MODE</th>
          <td>{c.env.SEND_MODE}</td>
        </tr>
        <tr>
          <th>SMS_PROVIDER</th>
          <td>{c.env.SMS_PROVIDER}</td>
        </tr>
        <tr>
          <th>TEST_ALLOWLIST</th>
          <td>{allow.length ? allow.join(', ') : '(empty)'}</td>
        </tr>
        <tr>
          <th>PUBLIC_BASE_URL</th>
          <td>{c.env.PUBLIC_BASE_URL}</td>
        </tr>
        <tr>
          <th>Configuration problem</th>
          <td>{ctx.configProblem ?? 'none'}</td>
        </tr>
      </table>
      <p class="small muted">Change these in wrangler.toml (vars) or with wrangler secret put, then redeploy.</p>
    </Layout>,
  );
});

settings.post('/settings', async (c) => {
  const body = await form(c);
  try {
    const v: Partial<Record<keyof Settings, string>> = {};
    for (const f of FIELDS) v[f.key] = str(body[f.key]);
    v.send_on_sunday = body.send_on_sunday === 'true' ? 'true' : 'false';
    if (!v.school_name) throw new ServiceError('School name is required.');
    if (!/^[A-Za-z0-9 ]{1,11}$/.test(v.sender_id ?? '')) throw new ServiceError('Sender ID: 1–11 Latin letters, digits or spaces.');
    let start: number, end: number;
    try {
      start = parseHHMM(v.quiet_start!);
      end = parseHHMM(v.quiet_end!);
    } catch {
      throw new ServiceError('Times must be HH:MM.');
    }
    if (start >= end) throw new ServiceError('"Send from" must be before "Send until".');
    for (const k of ['cooldown_days', 'batch_size', 'max_attempts'] as const) {
      if (!/^\d+$/.test(v[k] ?? '')) throw new ServiceError(`${k} must be a whole number.`);
    }
    if (+v.batch_size! < 1 || +v.batch_size! > 100) throw new ServiceError('Batch size must be between 1 and 100.');
    if (+v.max_attempts! < 1 || +v.max_attempts! > 10) throw new ServiceError('Max attempts must be between 1 and 10.');
    if (v.price_per_segment_eur && !/^\d+(\.\d+)?$/.test(v.price_per_segment_eur.replace(',', '.'))) throw new ServiceError('Price must be a number like 0.045.');
    v.price_per_segment_eur = v.price_per_segment_eur?.replace(',', '.');
    await saveSettings(c.env.DB, v);
    await audit(c.env.DB, c.get('staffEmail'), 'settings.update', null, null, v);
    return back(c, '/admin/settings', { msg: 'Settings saved.' });
  } catch (e) {
    return back(c, '/admin/settings', { err: errMsg(e) });
  }
});

// ---------- Reviews (manual snapshots) ----------

settings.get('/reviews', async (c) => {
  const rows = await all<ReviewSnapshotRow>(c.env.DB.prepare('SELECT * FROM review_snapshots ORDER BY taken_at DESC LIMIT 100'));
  const ctx = c.get('page');
  return c.html(
    <Layout title="Reviews" ctx={ctx}>
      <h1>Google reviews</h1>
      <p class="small muted">Once a week, open your Google Business profile and enter the current review count and rating. Reviews are attributed to campaigns by time window.</p>
      <form method="post" action="/admin/reviews" class="card">
        <Csrf ctx={ctx} />
        <label>Review count</label>
        <input type="number" name="review_count" min="0" required />
        <label>Rating (optional)</label>
        <input type="text" name="rating" placeholder="4.9" />
        <p>
          <button type="submit">Save snapshot</button>
        </p>
      </form>
      <table>
        <tr>
          <th>Date</th>
          <th>Reviews</th>
          <th>Rating</th>
          <th>Source</th>
        </tr>
        {rows.map((r) => (
          <tr>
            <td>{fmtDateTime(r.taken_at)}</td>
            <td>{r.review_count}</td>
            <td>{r.rating ?? ''}</td>
            <td>{r.source}</td>
          </tr>
        ))}
      </table>
    </Layout>,
  );
});

settings.post('/reviews', async (c) => {
  const body = await form(c);
  const count = str(body.review_count);
  const rating = str(body.rating).replace(',', '.');
  if (!/^\d+$/.test(count)) return back(c, '/admin/reviews', { err: 'Review count must be a whole number.' });
  if (rating && !(/^\d(\.\d+)?$/.test(rating) && +rating <= 5)) return back(c, '/admin/reviews', { err: 'Rating must be between 0 and 5.' });
  await c.env.DB.prepare(`INSERT INTO review_snapshots (taken_at, review_count, rating, source) VALUES (?, ?, ?, 'manual')`)
    .bind(new Date().toISOString(), +count, rating ? +rating : null)
    .run();
  await audit(c.env.DB, c.get('staffEmail'), 'reviews.snapshot', null, null, { count: +count, rating: rating || null });
  return back(c, '/admin/reviews', { msg: 'Snapshot saved.' });
});

// ---------- Export ----------

export const EXPORT_TABLES = [
  'guardians',
  'students',
  'events',
  'event_participants',
  'templates',
  'campaigns',
  'messages',
  'clicks',
  'review_snapshots',
  'audit_log',
  'settings',
] as const;

settings.get('/export', (c) =>
  c.html(
    <Layout title="Export" ctx={c.get('page')}>
      <h1>Export (CSV)</h1>
      <p class="small muted">Backup and portability. Contains personal data: store the files safely.</p>
      <ul>
        {EXPORT_TABLES.map((t) => (
          <li>
            <a href={`/admin/export/${t}.csv`}>{t}.csv</a>
          </li>
        ))}
      </ul>
    </Layout>,
  ),
);

settings.get('/export/:file', async (c) => {
  const table = c.req.param('file').replace(/\.csv$/, '');
  if (!(EXPORT_TABLES as readonly string[]).includes(table)) return c.notFound();
  // Table name comes from the fixed allowlist above, never from free user input.
  const res = await c.env.DB.prepare(`SELECT * FROM ${table}`).run<Record<string, unknown>>();
  const info = await c.env.DB.prepare(`PRAGMA table_info(${table})`).run<{ name: string }>();
  const cols = info.results.map((r) => r.name);
  const csv = '﻿' + toCsv(cols, res.results.map((r) => cols.map((k) => r[k])));
  await audit(c.env.DB, c.get('staffEmail'), 'export', table, null, { rows: res.results.length });
  return c.body(csv, 200, {
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': `attachment; filename="${table}-${new Date().toISOString().slice(0, 10)}.csv"`,
  });
});
