import { Hono } from 'hono';
import type { AppEnv } from '../../app-types';
import { dashboardStats } from '../../services/stats';
import { fmtDateTime, pct } from '../../util';
import { Badge, Layout } from '../../views/layout';

export const dashboard = new Hono<AppEnv>();

dashboard.get('/', async (c) => {
  const s = await dashboardStats(c.env, new Date());
  const latest = s.snapshots[0];
  const prev = s.snapshots[1];
  return c.html(
    <Layout title="Dashboard" ctx={c.get('page')}>
      <h1>Dashboard</h1>
      {s.alerts.map((a) => (
        <div class={`alert ${a.level}`}>
          {a.text} {a.href ? <a href={a.href}>Open</a> : null}
        </div>
      ))}
      <div class="grid">
        <div class="card stat">
          <div class="n">{s.month.sent}</div>
          <div class="l">Messages sent this month</div>
        </div>
        <div class="card stat">
          <div class="n">{pct(s.month.deliveryRate)}</div>
          <div class="l">Delivery rate (this month)</div>
        </div>
        <div class="card stat">
          <div class="n">{pct(s.month.clickRate)}</div>
          <div class="l">Click rate (this month, bots excluded)</div>
        </div>
        <div class="card stat">
          <div class="n">
            {latest ? latest.review_count : '–'}
            {latest && prev ? <span class="small muted"> ({latest.review_count - prev.review_count >= 0 ? '+' : ''}{latest.review_count - prev.review_count})</span> : null}
          </div>
          <div class="l">
            Google reviews {latest ? `(${fmtDateTime(latest.taken_at)})` : ''} · <a href="/admin/reviews">update</a>
          </div>
        </div>
      </div>
      <p class="small muted">
        All time: {s.allTime.sent} sent · {pct(s.allTime.deliveryRate)} delivered · {pct(s.allTime.clickRate)} clicked
      </p>

      <h2>Recent campaigns</h2>
      {s.recentCampaigns.length === 0 ? (
        <p class="muted">
          No campaigns yet. Start by <a href="/admin/events/new">creating an event</a>.
        </p>
      ) : (
        <div class="scroll">
          <table>
            <tr>
              <th>#</th>
              <th>Event</th>
              <th>Status</th>
              <th>Sent</th>
              <th>Created</th>
            </tr>
            {s.recentCampaigns.map((r) => (
              <tr>
                <td>
                  <a href={`/admin/campaigns/${r.id}`}>#{r.id}</a>
                </td>
                <td>{r.event_title}</td>
                <td>
                  <Badge v={r.status} /> <span class="small muted">{r.send_mode}</span>
                </td>
                <td>
                  {r.sent} / {r.total}
                </td>
                <td class="small">{fmtDateTime(r.created_at)}</td>
              </tr>
            ))}
          </table>
        </div>
      )}

      <h2>Review count trend</h2>
      {s.snapshots.length === 0 ? (
        <p class="muted">No snapshots yet.</p>
      ) : (
        <table>
          <tr>
            <th>Date</th>
            <th>Reviews</th>
            <th>Rating</th>
          </tr>
          {s.snapshots.map((r) => (
            <tr>
              <td>{fmtDateTime(r.taken_at)}</td>
              <td>{r.review_count}</td>
              <td>{r.rating ?? ''}</td>
            </tr>
          ))}
        </table>
      )}
    </Layout>,
  );
});
