import { Hono, type Context } from 'hono';
import type { AppEnv } from '../../app-types';
import { LIVE_CONFIRM_THRESHOLD } from '../../config';
import { all, MESSAGE_STATUSES, type CampaignRow, type MessageRow } from '../../db/queries';
import { formatGreekMobile } from '../../domain/phone';
import { SKIP_REASON_LABELS, type SkipReason } from '../../domain/rules';
import { athensLocalToUtc } from '../../domain/schedule';
import {
  approveCampaign,
  cancelCampaign,
  createCampaign,
  generateMessages,
  getCampaignPreview,
  pauseCampaign,
  resumeCampaign,
  retryMessages,
  type CampaignPreview,
} from '../../services/campaigns';
import { ServiceError } from '../../services/errors';
import { campaignStats, type CampaignStats } from '../../services/stats';
import { eur, fmtDateTime, pct, str, toInt } from '../../util';
import { Badge, Csrf, Layout, PostButton, type PageContext } from '../../views/layout';
import { errMsg } from './contacts';
import { back, form } from './middleware';

export const campaigns = new Hono<AppEnv>();

campaigns.get('/campaigns', async (c) => {
  const rows = await all<CampaignRow & { event_title: string; total: number; sent: number; clicked: number }>(
    c.env.DB.prepare(
      `SELECT c.*, e.title AS event_title,
         (SELECT COUNT(*) FROM messages m WHERE m.campaign_id = c.id AND m.kind = 'initial' AND m.status != 'skipped') AS total,
         (SELECT COUNT(*) FROM messages m WHERE m.campaign_id = c.id AND m.sent_at IS NOT NULL) AS sent,
         (SELECT COUNT(*) FROM messages m WHERE m.campaign_id = c.id AND m.first_clicked_at IS NOT NULL) AS clicked
       FROM campaigns c JOIN events e ON e.id = c.event_id ORDER BY c.id DESC LIMIT 200`,
    ),
  );
  return c.html(
    <Layout title="Campaigns" ctx={c.get('page')}>
      <h1>Campaigns</h1>
      <p class="small muted">
        Campaigns are created from an <a href="/admin/events">event</a>.
      </p>
      <div class="scroll">
        <table>
          <tr>
            <th>#</th>
            <th>Event</th>
            <th>Status</th>
            <th>Sent</th>
            <th>Clicked</th>
            <th>Created</th>
          </tr>
          {rows.map((r) => (
            <tr>
              <td>
                <a href={`/admin/campaigns/${r.id}`}>#{r.id}</a>
              </td>
              <td>{r.event_title}</td>
              <td>
                <Badge v={r.status} /> <span class="small muted">{r.send_mode}</span>
              </td>
              <td>
                {r.sent}/{r.total}
              </td>
              <td>{r.clicked}</td>
              <td class="small">{fmtDateTime(r.created_at)}</td>
            </tr>
          ))}
        </table>
      </div>
    </Layout>,
  );
});

/** "2026-12-07T14:30" (Athens wall clock from <input type=datetime-local>) → UTC ISO. */
function athensInputToIso(v: string): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(v);
  if (!m) return null;
  return athensLocalToUtc(+m[1]!, +m[2]!, +m[3]!, +m[4]!, +m[5]!).toISOString();
}

campaigns.post('/campaigns', async (c) => {
  const body = await form(c);
  const eventId = toInt(body.event_id);
  try {
    if (!eventId) throw new ServiceError('Missing event.');
    const templateId = toInt(body.template_id);
    if (!templateId) throw new ServiceError('Choose a template.');
    const sched = str(body.scheduled_at);
    const scheduledAt = sched ? athensInputToIso(sched) : null;
    if (sched && !scheduledAt) throw new ServiceError('Invalid send time.');
    const id = await createCampaign(
      c.env,
      {
        eventId,
        templateId,
        reminderTemplateId: toInt(body.reminder_template_id),
        reminderAfterHours: toInt(body.reminder_after_hours) ?? undefined,
        scheduledAt,
      },
      c.get('staffEmail'),
      new Date(),
    );
    return back(c, `/admin/campaigns/${id}`, { msg: 'Draft created. Check the preview, then approve.' });
  } catch (e) {
    return back(c, eventId ? `/admin/events/${eventId}` : '/admin/events', { err: errMsg(e) });
  }
});

campaigns.get('/campaigns/:id', async (c) => {
  const id = toInt(c.req.param('id'));
  if (!id) return c.notFound();
  let p: CampaignPreview;
  try {
    p = await getCampaignPreview(c.env, id, new Date());
  } catch (e) {
    if (e instanceof ServiceError && e.status === 404) return c.notFound();
    throw e;
  }
  const ctx = c.get('page');
  if (p.campaign.status === 'draft') return c.html(<PreviewPage ctx={ctx} p={p} />);
  const stats = await campaignStats(c.env, id);
  return c.html(<LivePage ctx={ctx} p={p} s={stats} />);
});

const Header = ({ p }: { p: CampaignPreview }) => (
  <>
    <p>
      <a href={`/admin/events/${p.event.id}`}>← {p.event.title}</a>
    </p>
    <h1>
      Campaign #{p.campaign.id} <Badge v={p.campaign.status} />
    </h1>
    <p class="muted small">
      Template: {p.template.name}
      {p.reminderTemplate ? ` · reminder: ${p.reminderTemplate.name} after ${p.campaign.reminder_after_hours}h` : ' · no reminder'}
      {' · '}scheduled: {p.campaign.scheduled_at ? fmtDateTime(p.campaign.scheduled_at) : 'as soon as allowed'} · mode: {p.campaign.send_mode}
      {p.campaign.approved_by ? ` · approved by ${p.campaign.approved_by} at ${fmtDateTime(p.campaign.approved_at)}` : ''}
    </p>
  </>
);

const SkipTable = ({ p }: { p: CampaignPreview }) =>
  p.skipped ? (
    <table>
      <tr>
        <th>Skipped because</th>
        <th>Families</th>
      </tr>
      {Object.entries(p.skipReasons).map(([k, n]) => (
        <tr>
          <td>{SKIP_REASON_LABELS[k as SkipReason] ?? k}</td>
          <td>{n}</td>
        </tr>
      ))}
    </table>
  ) : null;

const Samples = ({ p }: { p: CampaignPreview }) => (
  <>
    {p.samples.map((m) => (
      <div class="card">
        <div class="small muted">
          To {m.guardian_name} ({formatGreekMobile(m.phone_e164)}) · {m.encoding} · {m.segments} segment(s)
        </div>
        <pre class="sms">{m.body}</pre>
      </div>
    ))}
  </>
);

const PreviewPage = ({ ctx, p }: { ctx: PageContext; p: CampaignPreview }) => {
  const needsConfirm = ctx.sendMode === 'live' && p.toSend > LIVE_CONFIRM_THRESHOLD;
  return (
    <Layout title={`Preview #${p.campaign.id}`} ctx={ctx}>
      <Header p={p} />
      <div class="grid">
        <div class="card stat">
          <div class="n">{p.toSend}</div>
          <div class="l">messages to send (one per family)</div>
        </div>
        <div class="card stat">
          <div class="n">{p.skipped}</div>
          <div class="l">families skipped</div>
        </div>
        <div class="card stat">
          <div class="n">{p.totalSegments}</div>
          <div class="l">SMS segments in total</div>
        </div>
        <div class="card stat">
          <div class="n" style="font-size:18px">{eur(p.estimatedCost)}</div>
          <div class="l">estimated cost (initial messages)</div>
        </div>
      </div>
      <p class="small">
        Earliest send: <strong>{fmtDateTime(p.earliestSend)}</strong> (Athens, quiet hours applied).
      </p>
      <SkipTable p={p} />
      <h2>Sample messages</h2>
      {p.samples.length ? <Samples p={p} /> : <p class="muted">No message would be sent.</p>}
      <div class="card">
        <form method="post" action={`/admin/campaigns/${p.campaign.id}/approve`}>
          <Csrf ctx={ctx} />
          {needsConfirm ? (
            <>
              <label>
                This is LIVE and goes to {p.toSend} families. Type <code>SEND</code> to confirm:
              </label>
              <input type="text" name="confirm" autocomplete="off" required pattern="SEND" />
            </>
          ) : null}
          <p>
            <button type="submit">Approve{ctx.sendMode === 'console' ? ' (test mode: nothing is really sent)' : ''}</button>
          </p>
        </form>
        <div class="row">
          <PostButton ctx={ctx} action={`/admin/campaigns/${p.campaign.id}/regenerate`} label="Regenerate preview" cls="secondary" />
          <PostButton ctx={ctx} action={`/admin/campaigns/${p.campaign.id}/cancel`} label="Discard draft" cls="secondary" confirm="Discard this draft?" />
        </div>
      </div>
    </Layout>
  );
};

const LivePage = ({ ctx, p, s }: { ctx: PageContext; p: CampaignPreview; s: CampaignStats }) => {
  const st = p.campaign.status;
  const finished = (s.byStatus.sent ?? 0) + (s.byStatus.delivered ?? 0) + (s.byStatus.failed ?? 0) + (s.byStatus.unknown ?? 0) + (s.byStatus.cancelled ?? 0);
  const total = Object.entries(s.byStatus)
    .filter(([k]) => k !== 'skipped')
    .reduce((a, [, n]) => a + n, 0);
  const progress = total ? Math.round((finished / total) * 100) : 0;
  const retryable = (s.byStatus.failed ?? 0) + (s.byStatus.unknown ?? 0);
  return (
    <Layout title={`Campaign #${p.campaign.id}`} ctx={ctx} refresh={st === 'sending' || st === 'approved' ? 30 : undefined}>
      <Header p={p} />
      <div class="progress" title={`${progress}%`}>
        <div style={`width:${progress}%`}></div>
      </div>
      <p class="small">
        {finished} of {total} processed ({progress}%)
        {st === 'approved' ? ` · starts ${fmtDateTime(p.earliestSend)}` : ''}
      </p>
      <div class="grid">
        {MESSAGE_STATUSES.filter((k) => s.byStatus[k]).map((k) => (
          <div class="card stat">
            <div class="n">{s.byStatus[k]}</div>
            <div class="l">
              <a href={`/admin/campaigns/${p.campaign.id}/messages?status=${k}`}>{k}</a>
            </div>
          </div>
        ))}
      </div>
      <table>
        <tr>
          <th></th>
          <th>Sent</th>
          <th>Delivered</th>
          <th>Clicked</th>
          <th>Click rate</th>
        </tr>
        {(['initial', 'reminder'] as const).map((k) => (
          <tr>
            <td>{k}</td>
            <td>{s.byKind[k]?.sent ?? 0}</td>
            <td>{s.byKind[k]?.delivered ?? 0}</td>
            <td>{s.byKind[k]?.clicked ?? 0}</td>
            <td>{pct(s.byKind[k]?.clickRate ?? null)}</td>
          </tr>
        ))}
      </table>
      <p class="small">
        Segments sent: {s.segmentsSent} · cost: {eur(s.cost)}
      </p>
      <div class="row card">
        {st === 'sending' ? <PostButton ctx={ctx} action={`/admin/campaigns/${p.campaign.id}/pause`} label="Pause" cls="secondary" /> : null}
        {st === 'paused' ? <PostButton ctx={ctx} action={`/admin/campaigns/${p.campaign.id}/resume`} label="Resume" /> : null}
        {['approved', 'paused'].includes(st) ? (
          <PostButton ctx={ctx} action={`/admin/campaigns/${p.campaign.id}/cancel`} label="Cancel campaign" cls="danger" confirm="Cancel all messages not sent yet?" />
        ) : null}
        {retryable && ['sending', 'paused', 'done'].includes(st) ? (
          <PostButton
            ctx={ctx}
            action={`/admin/campaigns/${p.campaign.id}/retry`}
            label={`Retry ${retryable} failed/unknown`}
            cls="secondary"
            confirm="Messages with status 'unknown' may already have been delivered. Retry anyway?"
            fields={{ all: '1' }}
          />
        ) : null}
        <a class="btn secondary" href={`/admin/campaigns/${p.campaign.id}/messages`}>
          All messages
        </a>
      </div>
      <SkipTable p={p} />
    </Layout>
  );
};

campaigns.get('/campaigns/:id/messages', async (c) => {
  const id = toInt(c.req.param('id'));
  const status = c.req.query('status') ?? '';
  const rows = await all<MessageRow & { guardian_name: string; phone_e164: string }>(
    c.env.DB.prepare(
      `SELECT m.*, g.full_name AS guardian_name, g.phone_e164 FROM messages m JOIN guardians g ON g.id = m.guardian_id
       WHERE m.campaign_id = ? AND (? = '' OR m.status = ?) ORDER BY m.kind, m.id`,
    ).bind(id, status, status),
  );
  const ctx = c.get('page');
  return c.html(
    <Layout title={`Messages #${id}`} ctx={ctx}>
      <p>
        <a href={`/admin/campaigns/${id}`}>← Campaign #{id}</a>
      </p>
      <h1>Messages {status ? `(${status})` : ''}</h1>
      <form method="post" action={`/admin/campaigns/${id}/retry`} id="retry">
        <Csrf ctx={ctx} />
      </form>
      <div class="scroll">
        <table>
          <tr>
            <th></th>
            <th>Parent</th>
            <th>Kind</th>
            <th>Status</th>
            <th>Sent</th>
            <th>Delivered</th>
            <th>Clicked</th>
            <th>Error / reason</th>
          </tr>
          {rows.map((m) => (
            <tr>
              <td>{m.status === 'failed' || m.status === 'unknown' ? <input type="checkbox" form="retry" name="message_ids" value={String(m.id)} /> : null}</td>
              <td>
                <a href={`/admin/guardians/${m.guardian_id}`}>{m.guardian_name}</a>
                <div class="small muted">{formatGreekMobile(m.phone_e164)}</div>
              </td>
              <td>{m.kind}</td>
              <td>
                <Badge v={m.status} />
              </td>
              <td class="small">{fmtDateTime(m.sent_at)}</td>
              <td class="small">{fmtDateTime(m.delivered_at)}</td>
              <td class="small">
                {fmtDateTime(m.first_clicked_at)}
                {m.click_count > 1 ? ` (${m.click_count}×)` : ''}
              </td>
              <td class="small">{m.skip_reason ? (SKIP_REASON_LABELS[m.skip_reason as SkipReason] ?? m.skip_reason) : (m.error ?? '')}</td>
            </tr>
          ))}
        </table>
      </div>
      {rows.some((m) => m.status === 'failed' || m.status === 'unknown') ? (
        <p>
          <button type="submit" form="retry" class="secondary" onclick="return confirm('Retry the selected messages?')">
            Retry selected
          </button>
        </p>
      ) : null}
    </Layout>,
  );
});

async function act(c: Context<AppEnv>, fn: (id: number, body: Record<string, unknown>) => Promise<string>) {
  const id = toInt(c.req.param('id'));
  if (!id) return c.notFound();
  try {
    const msg = await fn(id, await form(c));
    return back(c, `/admin/campaigns/${id}`, { msg });
  } catch (e) {
    return back(c, `/admin/campaigns/${id}`, { err: errMsg(e) });
  }
}

campaigns.post('/campaigns/:id/approve', (c) =>
  act(c, async (id, body) => {
    await approveCampaign(c.env, id, c.get('staffEmail'), new Date(), str(body.confirm));
    return 'Approved. The minute sender will start within the allowed hours.';
  }),
);
campaigns.post('/campaigns/:id/regenerate', (c) =>
  act(c, async (id) => {
    await generateMessages(c.env, id, new Date());
    return 'Preview regenerated.';
  }),
);
campaigns.post('/campaigns/:id/pause', (c) =>
  act(c, async (id) => {
    await pauseCampaign(c.env, id, c.get('staffEmail'), new Date());
    return 'Paused.';
  }),
);
campaigns.post('/campaigns/:id/resume', (c) =>
  act(c, async (id) => {
    await resumeCampaign(c.env, id, c.get('staffEmail'), new Date());
    return 'Resumed.';
  }),
);
campaigns.post('/campaigns/:id/cancel', (c) =>
  act(c, async (id) => {
    await cancelCampaign(c.env, id, c.get('staffEmail'), new Date());
    return 'Cancelled.';
  }),
);
campaigns.post('/campaigns/:id/retry', (c) =>
  act(c, async (id, body) => {
    const raw = body.message_ids;
    const ids = (Array.isArray(raw) ? raw : raw == null ? [] : [raw]).map((x) => toInt(x)).filter((x): x is number => x != null);
    const n = await retryMessages(c.env, id, body.all === '1' ? 'all' : ids, c.get('staffEmail'), new Date());
    return `${n} message(s) queued again.`;
  }),
);
