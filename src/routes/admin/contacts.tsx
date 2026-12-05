import { Hono } from 'hono';
import type { AppEnv } from '../../app-types';
import { all, audit, type GuardianRow, type StudentRow } from '../../db/queries';
import { formatGreekMobile, normalizeGreekMobile } from '../../domain/phone';
import { optInGuardian, optOutGuardian } from '../../services/guardians';
import { applyImport, IMPORT_COLUMNS, planImport, type ImportPlan } from '../../services/importer';
import { ServiceError } from '../../services/errors';
import { fmtDateTime, str, toInt } from '../../util';
import { Badge, Csrf, Layout, PostButton, type PageContext } from '../../views/layout';
import { back, form } from './middleware';

export const contacts = new Hono<AppEnv>();

const CONSENT = ['granted', 'unknown', 'revoked'] as const;

// ---------- Guardians ----------

contacts.get('/guardians', async (c) => {
  const q = (c.req.query('q') ?? '').trim();
  const like = `%${q}%`;
  const rows = await all<GuardianRow & { students: string | null }>(
    c.env.DB.prepare(
      `SELECT g.*, (SELECT group_concat(s.first_name || CASE WHEN s.active = 0 THEN ' (inactive)' ELSE '' END, ', ') FROM students s WHERE s.guardian_id = g.id) AS students
       FROM guardians g
       WHERE ?1 = '' OR g.full_name LIKE ?2 OR g.phone_e164 LIKE ?2
          OR EXISTS (SELECT 1 FROM students s WHERE s.guardian_id = g.id AND s.full_name LIKE ?2)
       ORDER BY g.full_name LIMIT 500`,
    ).bind(q, like),
  );
  const ctx = c.get('page');
  return c.html(
    <Layout title="Contacts" ctx={ctx}>
      <h1>Contacts</h1>
      <p class="row">
        <a class="btn secondary" href="/admin/students">
          All students
        </a>
        <a class="btn secondary" href="/admin/import">
          Import CSV
        </a>
      </p>
      <form method="get" class="row">
        <input type="search" name="q" value={q} placeholder="Search parent, student or phone" />
        <button type="submit">Search</button>
      </form>
      <div class="scroll">
        <table>
          <tr>
            <th>Parent</th>
            <th>Phone</th>
            <th>Consent</th>
            <th>Students</th>
            <th>Last asked</th>
          </tr>
          {rows.map((g) => (
            <tr>
              <td>
                <a href={`/admin/guardians/${g.id}`}>{g.full_name}</a>
              </td>
              <td>{formatGreekMobile(g.phone_e164)}</td>
              <td>
                <Badge v={g.consent_status} /> {g.opted_out_at ? <span class="badge b-revoked">opted out</span> : null}
              </td>
              <td>{g.students ?? ''}</td>
              <td class="small">{fmtDateTime(g.last_asked_at)}</td>
            </tr>
          ))}
        </table>
      </div>
      <p class="small muted">{rows.length} shown</p>
      <h2>Add parent</h2>
      <div class="card">
        <GuardianForm ctx={ctx} action="/admin/guardians" />
      </div>
    </Layout>,
  );
});

const GuardianForm = ({ ctx, action, g }: { ctx: PageContext; action: string; g?: GuardianRow }) => (
  <form method="post" action={action}>
    <Csrf ctx={ctx} />
    <label>Full name</label>
    <input type="text" name="full_name" value={g?.full_name ?? ''} required />
    <label>First name (used in greetings)</label>
    <input type="text" name="first_name" value={g?.first_name ?? ''} />
    <label>Mobile phone</label>
    <input type="tel" name="phone" value={g ? formatGreekMobile(g.phone_e164) : ''} required placeholder="69xxxxxxxx" />
    <label>Consent</label>
    <select name="consent_status">
      {CONSENT.map((v) => (
        <option value={v} selected={(g?.consent_status ?? 'unknown') === v}>
          {v}
        </option>
      ))}
    </select>
    <label>Consent source</label>
    <input type="text" name="consent_source" value={g?.consent_source ?? ''} placeholder="enrollment_form, verbal, …" />
    <p>
      <button type="submit">{g ? 'Save' : 'Add parent'}</button>
    </p>
  </form>
);

function readGuardianForm(body: Record<string, unknown>) {
  const full_name = str(body.full_name);
  const phone = normalizeGreekMobile(str(body.phone));
  const consent = str(body.consent_status);
  if (!full_name) throw new ServiceError('Full name is required.');
  if (!phone) throw new ServiceError('The phone must be a Greek mobile number (69xxxxxxxx).');
  if (!(CONSENT as readonly string[]).includes(consent)) throw new ServiceError('Invalid consent value.');
  return { full_name, first_name: str(body.first_name) || null, phone, consent, consent_source: str(body.consent_source) || null };
}

contacts.post('/guardians', async (c) => {
  try {
    const f = readGuardianForm(await form(c));
    const now = new Date().toISOString();
    const row = await c.env.DB.prepare(
      `INSERT INTO guardians (full_name, first_name, phone_e164, consent_status, consent_at, consent_source, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    )
      .bind(f.full_name, f.first_name, f.phone, f.consent, f.consent === 'granted' ? now : null, f.consent_source, now, now)
      .first<{ id: number }>();
    await audit(c.env.DB, c.get('staffEmail'), 'guardian.create', 'guardian', row!.id);
    return back(c, `/admin/guardians/${row!.id}`, { msg: 'Parent added.' });
  } catch (e) {
    return back(c, '/admin/guardians', { err: errMsg(e) });
  }
});

contacts.get('/guardians/:id', async (c) => {
  const id = toInt(c.req.param('id'));
  const g = await c.env.DB.prepare('SELECT * FROM guardians WHERE id = ?').bind(id).first<GuardianRow>();
  if (!g) return c.notFound();
  const students = await all<StudentRow>(c.env.DB.prepare('SELECT * FROM students WHERE guardian_id = ? ORDER BY full_name').bind(g.id));
  const messages = await all<{ id: number; campaign_id: number; kind: string; status: string; sent_at: string | null; first_clicked_at: string | null }>(
    c.env.DB.prepare('SELECT id, campaign_id, kind, status, sent_at, first_clicked_at FROM messages WHERE guardian_id = ? ORDER BY id DESC LIMIT 20').bind(g.id),
  );
  const ctx = c.get('page');
  return c.html(
    <Layout title={g.full_name} ctx={ctx}>
      <p>
        <a href="/admin/guardians">← Contacts</a>
      </p>
      <h1>{g.full_name}</h1>
      <p>
        <Badge v={g.consent_status} /> {g.opted_out_at ? <span class="badge b-revoked">opted out {fmtDateTime(g.opted_out_at)}</span> : null}{' '}
        <span class="small muted">
          consent at {fmtDateTime(g.consent_at) || '–'} · last asked {fmtDateTime(g.last_asked_at) || 'never'}
        </span>
      </p>
      <p>
        {g.opted_out_at ? (
          <PostButton ctx={ctx} action={`/admin/guardians/${g.id}/opt-in`} label="Undo opt-out" cls="secondary" confirm="Only do this if the parent asked to receive messages again." />
        ) : (
          <PostButton ctx={ctx} action={`/admin/guardians/${g.id}/opt-out`} label="Opt out (stop all messages)" cls="danger" confirm="Stop all messages to this parent?" />
        )}
      </p>
      <div class="card">
        <GuardianForm ctx={ctx} action={`/admin/guardians/${g.id}`} g={g} />
      </div>
      <h2>Students</h2>
      <div class="scroll">
        <table>
          <tr>
            <th>Full name</th>
            <th>First name (in messages)</th>
            <th>Level</th>
            <th>Active</th>
            <th></th>
          </tr>
          {students.map((s) => (
            <tr>
              <td>
                <input form={`s${s.id}`} type="text" name="full_name" value={s.full_name} required />
              </td>
              <td>
                <input form={`s${s.id}`} type="text" name="first_name" value={s.first_name} required />
              </td>
              <td>
                <input form={`s${s.id}`} type="text" name="level" value={s.level ?? ''} style="max-width:90px" />
              </td>
              <td>
                <input form={`s${s.id}`} type="checkbox" name="active" value="1" checked={s.active === 1} />
              </td>
              <td>
                <form id={`s${s.id}`} method="post" action={`/admin/students/${s.id}`}>
                  <Csrf ctx={ctx} />
                  <button type="submit" class="secondary">
                    Save
                  </button>
                </form>
              </td>
            </tr>
          ))}
        </table>
      </div>
      <div class="card">
        <form method="post" action="/admin/students">
          <Csrf ctx={ctx} />
          <input type="hidden" name="guardian_id" value={String(g.id)} />
          <strong>Add student</strong>
          <label>Full name</label>
          <input type="text" name="full_name" required />
          <label>First name, as used in messages (e.g. "Νίκο")</label>
          <input type="text" name="first_name" required />
          <label>Level</label>
          <input type="text" name="level" placeholder="B2" />
          <p>
            <button type="submit">Add student</button>
          </p>
        </form>
      </div>
      <h2>Messages</h2>
      {messages.length === 0 ? (
        <p class="muted">None.</p>
      ) : (
        <table>
          <tr>
            <th>Campaign</th>
            <th>Kind</th>
            <th>Status</th>
            <th>Sent</th>
            <th>Clicked</th>
          </tr>
          {messages.map((m) => (
            <tr>
              <td>
                <a href={`/admin/campaigns/${m.campaign_id}`}>#{m.campaign_id}</a>
              </td>
              <td>{m.kind}</td>
              <td>
                <Badge v={m.status} />
              </td>
              <td class="small">{fmtDateTime(m.sent_at)}</td>
              <td class="small">{fmtDateTime(m.first_clicked_at)}</td>
            </tr>
          ))}
        </table>
      )}
    </Layout>,
  );
});

contacts.post('/guardians/:id', async (c) => {
  const id = toInt(c.req.param('id'));
  try {
    const f = readGuardianForm(await form(c));
    const old = await c.env.DB.prepare('SELECT * FROM guardians WHERE id = ?').bind(id).first<GuardianRow>();
    if (!old) return c.notFound();
    const now = new Date().toISOString();
    const consentChanged = old.consent_status !== f.consent;
    await c.env.DB.prepare(
      `UPDATE guardians SET full_name = ?, first_name = ?, phone_e164 = ?, consent_status = ?, consent_source = ?,
         consent_at = CASE WHEN ? THEN ? ELSE consent_at END, updated_at = ? WHERE id = ?`,
    )
      .bind(f.full_name, f.first_name, f.phone, f.consent, f.consent_source, consentChanged ? 1 : 0, now, now, id)
      .run();
    await audit(c.env.DB, c.get('staffEmail'), 'guardian.update', 'guardian', id, consentChanged ? { consent: [old.consent_status, f.consent] } : null);
    return back(c, `/admin/guardians/${id}`, { msg: 'Saved.' });
  } catch (e) {
    return back(c, `/admin/guardians/${id}`, { err: errMsg(e) });
  }
});

contacts.post('/guardians/:id/opt-out', async (c) => {
  const id = toInt(c.req.param('id'))!;
  const n = await optOutGuardian(c.env.DB, id, c.get('staffEmail'), 'admin', new Date());
  return back(c, `/admin/guardians/${id}`, { msg: `Opted out. ${n} queued message(s) cancelled.` });
});

contacts.post('/guardians/:id/opt-in', async (c) => {
  const id = toInt(c.req.param('id'))!;
  await optInGuardian(c.env.DB, id, c.get('staffEmail'), new Date());
  return back(c, `/admin/guardians/${id}`, { msg: 'Opt-out removed.' });
});

// ---------- Students ----------

contacts.get('/students', async (c) => {
  const level = (c.req.query('level') ?? '').trim();
  const showInactive = c.req.query('inactive') === '1';
  const rows = await all<StudentRow & { guardian_name: string }>(
    c.env.DB.prepare(
      `SELECT s.*, g.full_name AS guardian_name FROM students s JOIN guardians g ON g.id = s.guardian_id
       WHERE (?1 = '' OR s.level = ?1) AND (?2 = 1 OR s.active = 1) ORDER BY s.level, s.full_name`,
    ).bind(level, showInactive ? 1 : 0),
  );
  const levels = await all<{ level: string }>(c.env.DB.prepare(`SELECT DISTINCT level FROM students WHERE level IS NOT NULL ORDER BY level`));
  return c.html(
    <Layout title="Students" ctx={c.get('page')}>
      <h1>Students</h1>
      <form method="get" class="row">
        <select name="level" style="max-width:160px">
          <option value="">All levels</option>
          {levels.map((l) => (
            <option value={l.level} selected={l.level === level}>
              {l.level}
            </option>
          ))}
        </select>
        <label class="row" style="font-weight:normal">
          <input type="checkbox" name="inactive" value="1" checked={showInactive} /> include inactive
        </label>
        <button type="submit">Filter</button>
      </form>
      <div class="scroll">
        <table>
          <tr>
            <th>Student</th>
            <th>Level</th>
            <th>Parent</th>
            <th>Active</th>
          </tr>
          {rows.map((s) => (
            <tr>
              <td>
                {s.full_name} <span class="muted small">({s.first_name})</span>
              </td>
              <td>{s.level ?? ''}</td>
              <td>
                <a href={`/admin/guardians/${s.guardian_id}`}>{s.guardian_name}</a>
              </td>
              <td>{s.active ? 'yes' : 'no'}</td>
            </tr>
          ))}
        </table>
      </div>
      <p class="small muted">
        {rows.length} student(s). Add students from the parent's page.
      </p>
    </Layout>,
  );
});

contacts.post('/students', async (c) => {
  const body = await form(c);
  const gid = toInt(body.guardian_id);
  const full_name = str(body.full_name);
  const first_name = str(body.first_name);
  if (!gid || !full_name || !first_name) return back(c, gid ? `/admin/guardians/${gid}` : '/admin/guardians', { err: 'Full name and first name are required.' });
  const row = await c.env.DB.prepare(`INSERT INTO students (full_name, first_name, level, guardian_id, created_at) VALUES (?, ?, ?, ?, ?) RETURNING id`)
    .bind(full_name, first_name, str(body.level) || null, gid, new Date().toISOString())
    .first<{ id: number }>();
  await audit(c.env.DB, c.get('staffEmail'), 'student.create', 'student', row!.id);
  return back(c, `/admin/guardians/${gid}`, { msg: 'Student added.' });
});

contacts.post('/students/:id', async (c) => {
  const id = toInt(c.req.param('id'));
  const body = await form(c);
  const s = await c.env.DB.prepare('SELECT * FROM students WHERE id = ?').bind(id).first<StudentRow>();
  if (!s) return c.notFound();
  const full_name = str(body.full_name);
  const first_name = str(body.first_name);
  if (!full_name || !first_name) return back(c, `/admin/guardians/${s.guardian_id}`, { err: 'Full name and first name are required.' });
  await c.env.DB.prepare('UPDATE students SET full_name = ?, first_name = ?, level = ?, active = ? WHERE id = ?')
    .bind(full_name, first_name, str(body.level) || null, body.active === '1' ? 1 : 0, id)
    .run();
  await audit(c.env.DB, c.get('staffEmail'), 'student.update', 'student', id);
  return back(c, `/admin/guardians/${s.guardian_id}`, { msg: 'Student saved.' });
});

// ---------- CSV import ----------

contacts.get('/import', (c) => c.html(<ImportPage ctx={c.get('page')} />));

contacts.post('/import', async (c) => {
  const body = await form(c);
  let text = str(body.csv_text);
  const file = body.file;
  if (file instanceof File && file.size > 0) text = await file.text();
  if (!text) return back(c, '/admin/import', { err: 'Choose a CSV file or paste the CSV text.' });
  const ctx = c.get('page');
  try {
    if (body.action === 'apply') {
      const plan = await applyImport(c.env.DB, text, c.get('staffEmail'), new Date());
      const s = plan.summary;
      return back(c, '/admin/guardians', {
        msg: `Import done: ${s.guardiansCreate} parent(s) created, ${s.guardiansUpdate} updated, ${s.studentsCreate} student(s) created, ${s.studentsUpdate} updated, ${s.rejected} row(s) rejected.`,
      });
    }
    const plan = await planImport(c.env.DB, text);
    return c.html(<ImportPage ctx={ctx} plan={plan} text={text} />);
  } catch (e) {
    return c.html(<ImportPage ctx={{ ...ctx, flash: { err: errMsg(e) } }} text={text} />, 400);
  }
});

const ImportPage = ({ ctx, plan, text }: { ctx: PageContext; plan?: ImportPlan; text?: string }) => (
  <Layout title="Import" ctx={ctx}>
    <h1>Import contacts (CSV)</h1>
    {plan ? (
      <>
        <h2>Dry run: nothing has been saved yet</h2>
        <div class="grid">
          <div class="card stat">
            <div class="n">{plan.summary.guardiansCreate}</div>
            <div class="l">parents to create</div>
          </div>
          <div class="card stat">
            <div class="n">{plan.summary.guardiansUpdate}</div>
            <div class="l">parents to update</div>
          </div>
          <div class="card stat">
            <div class="n">{plan.summary.studentsCreate}</div>
            <div class="l">students to create</div>
          </div>
          <div class="card stat">
            <div class="n">{plan.summary.studentsUpdate}</div>
            <div class="l">students to update</div>
          </div>
          <div class="card stat">
            <div class="n">{plan.summary.rejected}</div>
            <div class="l">rows rejected</div>
          </div>
        </div>
        <div class="scroll">
          <table>
            <tr>
              <th>Line</th>
              <th>Student</th>
              <th>Parent</th>
              <th>Phone</th>
              <th>Consent</th>
              <th>Result</th>
            </tr>
            {plan.rows.map((r) => (
              <tr>
                <td>{r.line}</td>
                <td>
                  {r.data.student_full_name} <span class="muted small">{r.data.level}</span>
                </td>
                <td>{r.data.guardian_full_name}</td>
                <td>{r.data.phone_e164 ?? r.data.guardian_phone}</td>
                <td>{r.data.consent}</td>
                <td>
                  <span class={`badge ${r.action === 'reject' ? 'b-failed' : r.action === 'create' ? 'b-sent' : ''}`}>{r.action}</span>
                  {r.reasons.map((x) => (
                    <div class="small" style="color:#b91c1c">
                      {x}
                    </div>
                  ))}
                  {r.warnings.map((x) => (
                    <div class="small muted">{x}</div>
                  ))}
                </td>
              </tr>
            ))}
          </table>
        </div>
        <form method="post" action="/admin/import" class="card">
          <Csrf ctx={ctx} />
          <input type="hidden" name="action" value="apply" />
          <textarea name="csv_text" hidden>
            {text}
          </textarea>
          <button type="submit">Confirm import</button> <a href="/admin/import">Start over</a>
        </form>
      </>
    ) : (
      <form method="post" action="/admin/import" enctype="multipart/form-data" class="card">
        <Csrf ctx={ctx} />
        <input type="hidden" name="action" value="dryrun" />
        <p class="small">
          Columns: <code>{IMPORT_COLUMNS.join(', ')}</code>. Comma or semicolon separated, UTF-8. Phones like 6912345678, +30 691…,
          0030 691… are accepted. <code>consent</code> = yes/ναι means granted; anything else means the family will not receive messages.
        </p>
        <label>CSV file</label>
        <input type="file" name="file" accept=".csv,text/csv" />
        <label>…or paste CSV text</label>
        <textarea name="csv_text">{text ?? ''}</textarea>
        <p>
          <button type="submit">Check (dry run)</button>
        </p>
      </form>
    )}
  </Layout>
);

export function errMsg(e: unknown): string {
  if (e instanceof ServiceError) return e.message;
  const m = e instanceof Error ? e.message : String(e);
  if (/UNIQUE constraint failed: guardians.phone_e164/.test(m)) return 'Another parent already has this phone number.';
  console.error(e);
  return `Error: ${m}`;
}
