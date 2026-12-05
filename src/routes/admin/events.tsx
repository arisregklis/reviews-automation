import { Hono } from 'hono';
import { raw } from 'hono/html';
import type { AppEnv } from '../../app-types';
import { EVENT_TYPE_KEYS, EVENT_TYPES, DEFAULT_REMINDER_AFTER_HOURS, isEventType } from '../../config';
import { all, auditStmt, type CampaignRow, type EventRow, type StudentRow, type TemplateRow } from '../../db/queries';
import { generateMessages } from '../../services/campaigns';
import { ServiceError } from '../../services/errors';
import { fmtDateTime, str, toInt } from '../../util';
import { Badge, Csrf, Layout, type PageContext } from '../../views/layout';
import { errMsg } from './contacts';
import { back, form } from './middleware';

export const events = new Hono<AppEnv>();

events.get('/events', async (c) => {
  const rows = await all<EventRow & { participants: number; campaigns: number }>(
    c.env.DB.prepare(
      `SELECT e.*, (SELECT COUNT(*) FROM event_participants p WHERE p.event_id = e.id) AS participants,
              (SELECT COUNT(*) FROM campaigns c WHERE c.event_id = e.id) AS campaigns
       FROM events e ORDER BY e.event_date DESC, e.id DESC LIMIT 200`,
    ),
  );
  return c.html(
    <Layout title="Events" ctx={c.get('page')}>
      <h1>Events</h1>
      <p>
        <a class="btn" href="/admin/events/new">
          New event
        </a>
      </p>
      <div class="scroll">
        <table>
          <tr>
            <th>Date</th>
            <th>Title</th>
            <th>Type</th>
            <th>Students</th>
            <th>Campaigns</th>
          </tr>
          {rows.map((e) => (
            <tr>
              <td>{e.event_date}</td>
              <td>
                <a href={`/admin/events/${e.id}`}>{e.title}</a>
              </td>
              <td>{e.type}</td>
              <td>{e.participants}</td>
              <td>{e.campaigns}</td>
            </tr>
          ))}
        </table>
      </div>
    </Layout>,
  );
});

type StudentPick = StudentRow & { guardian_name: string };

async function activeStudents(db: D1Database): Promise<StudentPick[]> {
  return all<StudentPick>(
    db.prepare(
      `SELECT s.*, g.full_name AS guardian_name FROM students s JOIN guardians g ON g.id = s.guardian_id
       WHERE s.active = 1 ORDER BY s.level, s.full_name`,
    ),
  );
}

const PICKER_JS = `
function rvFilter(){var lv=document.getElementById('lvl').value,q=document.getElementById('q').value.toLowerCase();
document.querySelectorAll('tr[data-level]').forEach(function(r){var ok=(!lv||r.dataset.level===lv)&&(!q||r.dataset.name.indexOf(q)>=0);r.style.display=ok?'':'none';});}
function rvAll(v){document.querySelectorAll('tr[data-level]').forEach(function(r){if(r.style.display!=='none')r.querySelector('input').checked=v;});rvCount();}
function rvCount(){document.getElementById('cnt').textContent=document.querySelectorAll('tr[data-level] input:checked').length;}
`;

const StudentPicker = ({ students, selected }: { students: StudentPick[]; selected: Set<number> }) => {
  const levels = [...new Set(students.map((s) => s.level).filter((l): l is string => !!l))].sort();
  return (
    <div>
      <div class="row">
        <select id="lvl" onchange="rvFilter()" style="max-width:150px">
          <option value="">All levels</option>
          {levels.map((l) => (
            <option value={l}>{l}</option>
          ))}
        </select>
        <input type="search" id="q" oninput="rvFilter()" placeholder="Filter by name" style="max-width:220px" />
        <button type="button" class="secondary" onclick="rvAll(true)">
          Select all shown
        </button>
        <button type="button" class="secondary" onclick="rvAll(false)">
          Clear shown
        </button>
        <span class="small">
          <span id="cnt">{selected.size}</span> selected
        </span>
      </div>
      <div class="scroll" style="max-height:420px;overflow-y:auto;margin-top:8px">
        <table>
          {students.map((s) => (
            <tr data-level={s.level ?? ''} data-name={`${s.full_name} ${s.guardian_name}`.toLowerCase()}>
              <td style="width:30px">
                <input type="checkbox" name="student_ids" value={String(s.id)} id={`st${s.id}`} checked={selected.has(s.id)} onchange="rvCount()" />
              </td>
              <td>
                <label for={`st${s.id}`} style="font-weight:normal;margin:0">
                  {s.full_name}
                </label>
              </td>
              <td>{s.level ?? ''}</td>
              <td class="small muted">{s.guardian_name}</td>
            </tr>
          ))}
        </table>
      </div>
      <script>{raw(PICKER_JS)}</script>
    </div>
  );
};

events.get('/events/new', async (c) => {
  const ctx = c.get('page');
  const students = await activeStudents(c.env.DB);
  const today = new Date().toISOString().slice(0, 10);
  return c.html(
    <Layout title="New event" ctx={ctx}>
      <h1>New event</h1>
      <form method="post" action="/admin/events" class="card">
        <Csrf ctx={ctx} />
        <label>Type</label>
        <select name="type">
          {EVENT_TYPE_KEYS.map((k) => (
            <option value={k}>
              {EVENT_TYPES[k].label} ({EVENT_TYPES[k].timing})
            </option>
          ))}
        </select>
        <label>Title</label>
        <input type="text" name="title" required placeholder="Proficiency C2 results, Dec 2026" />
        <label>Exam (template variable {'{exam}'})</label>
        <input type="text" name="exam_name" placeholder="Proficiency" />
        <label>Teacher (template variable {'{teacher}'})</label>
        <input type="text" name="teacher" placeholder="κα Κατερίνα" />
        <label>Date</label>
        <input type="date" name="event_date" value={today} required />
        <label>Notes</label>
        <input type="text" name="notes" />
        <h2>Participants</h2>
        <p class="small muted">Tick every student who took part. There is no filtering by result: everyone who took part is asked (Google policy).</p>
        <StudentPicker students={students} selected={new Set()} />
        <p>
          <button type="submit">Create event</button>
        </p>
      </form>
    </Layout>,
  );
});

function studentIds(v: unknown): number[] {
  const arr = Array.isArray(v) ? v : v == null ? [] : [v];
  return [...new Set(arr.map((x) => toInt(x)).filter((x): x is number => x != null))];
}

events.post('/events', async (c) => {
  const body = await form(c);
  try {
    const type = str(body.type);
    const title = str(body.title);
    const date = str(body.event_date);
    if (!isEventType(type)) throw new ServiceError('Choose an event type.');
    if (!title) throw new ServiceError('Title is required.');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new ServiceError('Date is required.');
    const ids = studentIds(body.student_ids);
    const db = c.env.DB;
    const ev = await db
      .prepare(`INSERT INTO events (type, title, exam_name, teacher, event_date, notes, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`)
      .bind(type, title, str(body.exam_name) || null, str(body.teacher) || null, date, str(body.notes) || null, c.get('staffEmail'), new Date().toISOString())
      .first<{ id: number }>();
    const stmts = ids.map((sid) => db.prepare('INSERT OR IGNORE INTO event_participants (event_id, student_id) VALUES (?, ?)').bind(ev!.id, sid));
    stmts.push(auditStmt(db, c.get('staffEmail'), 'event.create', 'event', ev!.id, { participants: ids.length }));
    await db.batch(stmts);
    return back(c, `/admin/events/${ev!.id}`, { msg: `Event created with ${ids.length} participant(s).` });
  } catch (e) {
    return back(c, '/admin/events/new', { err: errMsg(e) });
  }
});

events.get('/events/:id', async (c) => {
  const id = toInt(c.req.param('id'));
  const db = c.env.DB;
  const ev = await db.prepare('SELECT * FROM events WHERE id = ?').bind(id).first<EventRow>();
  if (!ev) return c.notFound();
  const participants = await all<StudentPick>(
    db
      .prepare(
        `SELECT s.*, g.full_name AS guardian_name FROM event_participants p JOIN students s ON s.id = p.student_id
         JOIN guardians g ON g.id = s.guardian_id WHERE p.event_id = ? ORDER BY s.full_name`,
      )
      .bind(ev.id),
  );
  const campaigns = await all<CampaignRow>(db.prepare('SELECT * FROM campaigns WHERE event_id = ? ORDER BY id DESC').bind(ev.id));
  const templates = await all<TemplateRow>(db.prepare('SELECT * FROM templates WHERE active = 1 ORDER BY event_type = ? DESC, event_type, name').bind(ev.type));
  const ctx = c.get('page');
  return c.html(
    <Layout title={ev.title} ctx={ctx}>
      <p>
        <a href="/admin/events">← Events</a>
      </p>
      <h1>{ev.title}</h1>
      <p class="muted">
        {EVENT_TYPES[ev.type as keyof typeof EVENT_TYPES]?.label ?? ev.type} · {ev.event_date}
        {ev.exam_name ? ` · exam: ${ev.exam_name}` : ''}
        {ev.teacher ? ` · teacher: ${ev.teacher}` : ''} · created by {ev.created_by}
      </p>

      <h2>Campaigns</h2>
      {campaigns.length ? (
        <table>
          {campaigns.map((cp) => (
            <tr>
              <td>
                <a href={`/admin/campaigns/${cp.id}`}>Campaign #{cp.id}</a>
              </td>
              <td>
                <Badge v={cp.status} /> <span class="small muted">{cp.send_mode}</span>
              </td>
              <td class="small">{fmtDateTime(cp.created_at)}</td>
            </tr>
          ))}
        </table>
      ) : (
        <p class="muted">No campaign yet.</p>
      )}
      <NewCampaignForm ctx={ctx} ev={ev} templates={templates} disabled={participants.length === 0} />

      <h2>Participants ({participants.length})</h2>
      <p>
        <a href={`/admin/events/${ev.id}/participants`}>Edit participants</a>
      </p>
      <div class="scroll">
        <table>
          {participants.map((s) => (
            <tr>
              <td>{s.full_name}</td>
              <td>{s.level ?? ''}</td>
              <td class="small muted">
                <a href={`/admin/guardians/${s.guardian_id}`}>{s.guardian_name}</a>
              </td>
              <td>{s.active ? '' : <span class="badge b-skipped">inactive</span>}</td>
            </tr>
          ))}
        </table>
      </div>
    </Layout>,
  );
});

const NewCampaignForm = ({ ctx, ev, templates, disabled }: { ctx: PageContext; ev: EventRow; templates: TemplateRow[]; disabled: boolean }) => {
  const initial = templates.filter((t) => t.kind === 'initial');
  const reminder = templates.filter((t) => t.kind === 'reminder');
  const defReminder = reminder.find((t) => t.event_type === ev.type);
  return (
    <form method="post" action="/admin/campaigns" class="card">
      <Csrf ctx={ctx} />
      <input type="hidden" name="event_id" value={String(ev.id)} />
      <strong>New campaign</strong>
      <label>Message template</label>
      <select name="template_id" required>
        {initial.map((t) => (
          <option value={String(t.id)}>
            {t.name} [{t.event_type}]
          </option>
        ))}
      </select>
      <label>Reminder (for parents who did not click)</label>
      <select name="reminder_template_id">
        <option value="">No reminder</option>
        {reminder.map((t) => (
          <option value={String(t.id)} selected={t.id === defReminder?.id}>
            {t.name} [{t.event_type}]
          </option>
        ))}
      </select>
      <label>Reminder after (hours)</label>
      <input type="number" name="reminder_after_hours" value={String(DEFAULT_REMINDER_AFTER_HOURS)} min="1" />
      <label>Send at (Athens time; empty = as soon as allowed)</label>
      <input type="datetime-local" name="scheduled_at" />
      <p>
        <button type="submit" disabled={disabled}>
          Create campaign &amp; preview
        </button>
        {disabled ? <span class="small muted"> Add participants first.</span> : null}
      </p>
    </form>
  );
};

events.get('/events/:id/participants', async (c) => {
  const id = toInt(c.req.param('id'));
  const ev = await c.env.DB.prepare('SELECT * FROM events WHERE id = ?').bind(id).first<EventRow>();
  if (!ev) return c.notFound();
  const students = await activeStudents(c.env.DB);
  const selected = new Set(
    (await all<{ student_id: number }>(c.env.DB.prepare('SELECT student_id FROM event_participants WHERE event_id = ?').bind(ev.id))).map((r) => r.student_id),
  );
  const ctx = c.get('page');
  return c.html(
    <Layout title="Participants" ctx={ctx}>
      <p>
        <a href={`/admin/events/${ev.id}`}>← {ev.title}</a>
      </p>
      <h1>Participants</h1>
      <p class="small muted">Draft campaigns of this event are regenerated. Approved campaigns are not changed.</p>
      <form method="post" action={`/admin/events/${ev.id}/participants`} class="card">
        <Csrf ctx={ctx} />
        <StudentPicker students={students} selected={selected} />
        <p>
          <button type="submit">Save participants</button>
        </p>
      </form>
    </Layout>,
  );
});

events.post('/events/:id/participants', async (c) => {
  const id = toInt(c.req.param('id'))!;
  const db = c.env.DB;
  const ev = await db.prepare('SELECT * FROM events WHERE id = ?').bind(id).first<EventRow>();
  if (!ev) return c.notFound();
  const ids = studentIds((await form(c)).student_ids);
  // Only active students are listed in the picker; keep existing inactive participants as they are.
  const stmts = [
    db.prepare(
      `DELETE FROM event_participants WHERE event_id = ? AND student_id IN (SELECT id FROM students WHERE active = 1)
       ${ids.length ? `AND student_id NOT IN (${ids.map(() => '?').join(',')})` : ''}`,
    ).bind(id, ...ids),
    ...ids.map((sid) => db.prepare('INSERT OR IGNORE INTO event_participants (event_id, student_id) VALUES (?, ?)').bind(id, sid)),
    auditStmt(db, c.get('staffEmail'), 'event.participants', 'event', id, { participants: ids.length }),
  ];
  await db.batch(stmts);
  const drafts = await all<{ id: number }>(db.prepare(`SELECT id FROM campaigns WHERE event_id = ? AND status = 'draft'`).bind(id));
  for (const d of drafts) await generateMessages(c.env, d.id, new Date());
  return back(c, `/admin/events/${id}`, { msg: `Participants saved${drafts.length ? `; ${drafts.length} draft campaign(s) regenerated` : ''}.` });
});
