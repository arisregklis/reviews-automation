import { Hono, type Context } from 'hono';
import { raw } from 'hono/html';
import type { AppEnv } from '../../app-types';
import { EVENT_TYPE_KEYS, isEventType } from '../../config';
import { all, audit, getSettings, type TemplateRow } from '../../db/queries';
import { checkTemplate, sampleVars, TEMPLATE_VARIABLES } from '../../domain/render';
import { ServiceError } from '../../services/errors';
import { eur, str, toInt } from '../../util';
import { Csrf, Layout, type PageContext } from '../../views/layout';
import { errMsg } from './contacts';
import { back, form } from './middleware';

export const templates = new Hono<AppEnv>();

templates.get('/templates', async (c) => {
  const rows = await all<TemplateRow>(c.env.DB.prepare('SELECT * FROM templates ORDER BY event_type, kind, name'));
  return c.html(
    <Layout title="Templates" ctx={c.get('page')}>
      <h1>Templates</h1>
      <p>
        <a class="btn" href="/admin/templates/new">
          New template
        </a>
      </p>
      <div class="scroll">
        <table>
          <tr>
            <th>Name</th>
            <th>Event type</th>
            <th>Kind</th>
            <th>Text</th>
            <th>Active</th>
          </tr>
          {rows.map((t) => (
            <tr>
              <td>
                <a href={`/admin/templates/${t.id}`}>{t.name}</a>
              </td>
              <td>{t.event_type}</td>
              <td>{t.kind}</td>
              <td class="small">{t.body.length > 90 ? `${t.body.slice(0, 90)}…` : t.body}</td>
              <td>{t.active ? 'yes' : 'no'}</td>
            </tr>
          ))}
        </table>
      </div>
    </Layout>,
  );
});

/** Live preview for the editor: render with sample values, count segments, validate. */
templates.get('/templates/preview', async (c) => {
  const body = c.req.query('body') ?? '';
  const settings = await getSettings(c.env.DB);
  const r = checkTemplate(body, sampleVars(c.env.PUBLIC_BASE_URL, settings.school_name));
  const cost = settings.price_per_segment_eur == null ? null : r.info.segments * settings.price_per_segment_eur;
  return c.json({ ...r, cost: eur(cost) });
});

const EDITOR_JS = `
(function(){var ta=document.getElementById('body'),out=document.getElementById('counter'),pv=document.getElementById('preview'),t;
function esc(s){return s.replace(/[&<>]/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;'}[c]})}
function upd(){clearTimeout(t);t=setTimeout(function(){fetch('/admin/templates/preview?body='+encodeURIComponent(ta.value),{credentials:'same-origin'}).then(function(r){return r.json()}).then(function(d){
var seg=d.info.segments,cls=d.errors.length?'bad':(d.warnings.length?'warn':'');
out.innerHTML='<span class="'+cls+'">'+d.info.units+' chars · '+d.info.encoding+' · '+seg+' segment'+(seg==1?'':'s')+'</span> · cost/message '+esc(d.cost)+
d.errors.map(function(e){return '<div class="bad">✖ '+esc(e)+'</div>'}).join('')+d.warnings.map(function(w){return '<div class="warn">⚠ '+esc(w)+'</div>'}).join('');
pv.textContent=d.rendered;});},200);}
ta.addEventListener('input',upd);upd();
document.querySelectorAll('[data-var]').forEach(function(b){b.addEventListener('click',function(){var v='{'+b.dataset.var+'}',s=ta.selectionStart,e=ta.selectionEnd;ta.value=ta.value.slice(0,s)+v+ta.value.slice(e);ta.focus();ta.selectionStart=ta.selectionEnd=s+v.length;upd();});});})();
`;

const Editor = ({ ctx, t, action }: { ctx: PageContext; t?: Partial<TemplateRow>; action: string }) => (
  <form method="post" action={action} class="card">
    <Csrf ctx={ctx} />
    <label>Name</label>
    <input type="text" name="name" value={t?.name ?? ''} required />
    <label>Event type</label>
    <select name="event_type">
      {EVENT_TYPE_KEYS.map((k) => (
        <option value={k} selected={t?.event_type === k}>
          {k}
        </option>
      ))}
    </select>
    <label>Kind</label>
    <select name="kind">
      <option value="initial" selected={t?.kind !== 'reminder'}>
        initial
      </option>
      <option value="reminder" selected={t?.kind === 'reminder'}>
        reminder
      </option>
    </select>
    <label>Message</label>
    <div class="row small" style="margin-bottom:4px">
      Insert:
      {TEMPLATE_VARIABLES.map((v) => (
        <button type="button" class="secondary" data-var={v} style="padding:2px 6px;font-size:12px">
          {`{${v}}`}
        </button>
      ))}
    </div>
    <textarea name="body" id="body" required>
      {t?.body ?? ''}
    </textarea>
    <div id="counter" class="counter"></div>
    <label>Preview (sample values)</label>
    <pre class="sms" id="preview"></pre>
    <label class="row" style="font-weight:normal">
      <input type="checkbox" name="active" value="1" checked={t?.active !== 0} /> Active
    </label>
    <p>
      <button type="submit">Save</button>
    </p>
    <script>{raw(EDITOR_JS)}</script>
  </form>
);

templates.get('/templates/new', (c) =>
  c.html(
    <Layout title="New template" ctx={c.get('page')}>
      <p>
        <a href="/admin/templates">← Templates</a>
      </p>
      <h1>New template</h1>
      <Editor ctx={c.get('page')} action="/admin/templates" />
    </Layout>,
  ),
);

templates.get('/templates/:id', async (c) => {
  const t = await c.env.DB.prepare('SELECT * FROM templates WHERE id = ?').bind(toInt(c.req.param('id'))).first<TemplateRow>();
  if (!t) return c.notFound();
  return c.html(
    <Layout title={t.name} ctx={c.get('page')}>
      <p>
        <a href="/admin/templates">← Templates</a>
      </p>
      <h1>{t.name}</h1>
      <p class="small muted">Changing a template does not change messages already approved. Draft campaigns pick it up when regenerated.</p>
      <Editor ctx={c.get('page')} t={t} action={`/admin/templates/${t.id}`} />
    </Layout>,
  );
});

async function readTemplate(c: Context<AppEnv>) {
  const body = await form(c);
  const t = {
    name: str(body.name),
    event_type: str(body.event_type),
    kind: str(body.kind),
    body: typeof body.body === 'string' ? body.body.replace(/\r\n/g, '\n').trim() : '',
    active: body.active === '1' ? 1 : 0,
  };
  if (!t.name) throw new ServiceError('Name is required.');
  if (!isEventType(t.event_type)) throw new ServiceError('Invalid event type.');
  if (t.kind !== 'initial' && t.kind !== 'reminder') throw new ServiceError('Invalid kind.');
  const settings = await getSettings(c.env.DB);
  const check = checkTemplate(t.body, sampleVars(c.env.PUBLIC_BASE_URL, settings.school_name));
  if (check.errors.length) throw new ServiceError(check.errors.join(' '));
  return t;
}

templates.post('/templates', async (c) => {
  try {
    const t = await readTemplate(c);
    const row = await c.env.DB.prepare('INSERT INTO templates (event_type, kind, name, body, active, created_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING id')
      .bind(t.event_type, t.kind, t.name, t.body, t.active, new Date().toISOString())
      .first<{ id: number }>();
    await audit(c.env.DB, c.get('staffEmail'), 'template.create', 'template', row!.id);
    return back(c, `/admin/templates/${row!.id}`, { msg: 'Template saved.' });
  } catch (e) {
    return back(c, '/admin/templates/new', { err: errMsg(e) });
  }
});

templates.post('/templates/:id', async (c) => {
  const id = toInt(c.req.param('id'));
  try {
    const t = await readTemplate(c);
    await c.env.DB.prepare('UPDATE templates SET event_type = ?, kind = ?, name = ?, body = ?, active = ? WHERE id = ?')
      .bind(t.event_type, t.kind, t.name, t.body, t.active, id)
      .run();
    await audit(c.env.DB, c.get('staffEmail'), 'template.update', 'template', id);
    return back(c, `/admin/templates/${id}`, { msg: 'Template saved.' });
  } catch (e) {
    return back(c, `/admin/templates/${id}`, { err: errMsg(e) });
  }
});
