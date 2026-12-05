/** Measurements (section 8) for the dashboard and campaign pages. */
import type { Env } from '../env';
import { all, getSettings, type CampaignRow, type ReviewSnapshotRow } from '../db/queries';
import { athensLocalToUtc, athensParts } from '../domain/schedule';
import { providerConfigProblem } from '../sms';

export interface Rates {
  sent: number; // messages that left us (sent + delivered + failed-after-send)
  delivered: number;
  failed: number;
  clicked: number;
  deliveryRate: number | null;
  clickRate: number | null;
}

function rates(row: { sent: number; delivered: number; failed: number; clicked: number } | null): Rates {
  const sent = row?.sent ?? 0;
  const delivered = row?.delivered ?? 0;
  const failed = row?.failed ?? 0;
  const clicked = row?.clicked ?? 0;
  return {
    sent,
    delivered,
    failed,
    clicked,
    deliveryRate: sent ? delivered / sent : null,
    clickRate: sent ? clicked / sent : null,
  };
}

const RATES_SQL = `
  SELECT
    COUNT(*) AS sent,
    SUM(CASE WHEN status = 'delivered' THEN 1 ELSE 0 END) AS delivered,
    SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed,
    SUM(CASE WHEN first_clicked_at IS NOT NULL THEN 1 ELSE 0 END) AS clicked
  FROM messages WHERE sent_at IS NOT NULL`;

export interface Alert {
  level: 'error' | 'warning';
  text: string;
  href?: string;
}

export interface DashboardStats {
  month: Rates;
  allTime: Rates;
  alerts: Alert[];
  snapshots: ReviewSnapshotRow[];
  recentCampaigns: (CampaignRow & { event_title: string; total: number; sent: number })[];
}

export async function dashboardStats(env: Env, now: Date): Promise<DashboardStats> {
  const db = env.DB;
  const p = athensParts(now);
  const monthStart = athensLocalToUtc(p.year, p.month, 1, 0, 0).toISOString();
  const [month, allTime] = await Promise.all([
    db.prepare(`${RATES_SQL} AND sent_at >= ?`).bind(monthStart).first<{ sent: number; delivered: number; failed: number; clicked: number }>(),
    db.prepare(RATES_SQL).first<{ sent: number; delivered: number; failed: number; clicked: number }>(),
  ]);

  const alerts: Alert[] = [];
  const problem = providerConfigProblem(env);
  if (problem) alerts.push({ level: 'error', text: `SMS configuration: ${problem}` });

  const autoPaused = await all<{ id: number; details: string | null }>(
    db.prepare(
      `SELECT c.id, (SELECT a.details FROM audit_log a WHERE a.entity = 'campaign' AND a.entity_id = c.id AND a.action = 'campaign.auto_pause' ORDER BY a.id DESC LIMIT 1) AS details
       FROM campaigns c WHERE c.status = 'paused'
         AND (SELECT a.action FROM audit_log a WHERE a.entity = 'campaign' AND a.entity_id = c.id AND a.action LIKE 'campaign.%' ORDER BY a.id DESC LIMIT 1) = 'campaign.auto_pause'`,
    ),
  );
  for (const c of autoPaused) {
    let why = '';
    try {
      const d = JSON.parse(c.details ?? '{}') as { reason?: string; error?: string };
      why = d.error ? `${d.reason}: ${d.error}` : (d.reason ?? '');
    } catch {
      /* ignore */
    }
    alerts.push({ level: 'error', text: `Campaign #${c.id} was paused automatically (${why}).`, href: `/admin/campaigns/${c.id}` });
  }

  const unknown = await all<{ campaign_id: number; n: number }>(
    db.prepare(`SELECT campaign_id, COUNT(*) AS n FROM messages WHERE status = 'unknown' GROUP BY campaign_id`),
  );
  for (const u of unknown) {
    alerts.push({
      level: 'warning',
      text: `${u.n} message(s) in campaign #${u.campaign_id} have status "unknown" (the sender stopped mid-send). Check and retry if needed.`,
      href: `/admin/campaigns/${u.campaign_id}/messages?status=unknown`,
    });
  }
  const weekAgo = new Date(now.getTime() - 7 * 86400_000).toISOString();
  const failed = await db.prepare(`SELECT COUNT(*) AS n FROM messages WHERE status = 'failed' AND failed_at >= ?`).bind(weekAgo).first<{ n: number }>();
  if (failed?.n) alerts.push({ level: 'warning', text: `${failed.n} message(s) failed in the last 7 days.` });

  const snapshots = await all<ReviewSnapshotRow>(db.prepare(`SELECT * FROM review_snapshots ORDER BY taken_at DESC LIMIT 12`));
  const recentCampaigns = await all<CampaignRow & { event_title: string; total: number; sent: number }>(
    db.prepare(
      `SELECT c.*, e.title AS event_title,
         (SELECT COUNT(*) FROM messages m WHERE m.campaign_id = c.id AND m.status != 'skipped') AS total,
         (SELECT COUNT(*) FROM messages m WHERE m.campaign_id = c.id AND m.sent_at IS NOT NULL) AS sent
       FROM campaigns c JOIN events e ON e.id = c.event_id ORDER BY c.id DESC LIMIT 10`,
    ),
  );
  return { month: rates(month), allTime: rates(allTime), alerts, snapshots, recentCampaigns };
}

export interface CampaignStats {
  byStatus: Record<string, number>;
  byKind: Record<string, Rates>;
  segmentsSent: number;
  cost: number | null;
}

export async function campaignStats(env: Env, campaignId: number): Promise<CampaignStats> {
  const db = env.DB;
  const settings = await getSettings(db);
  const statusRows = await all<{ status: string; n: number }>(
    db.prepare(`SELECT status, COUNT(*) AS n FROM messages WHERE campaign_id = ? GROUP BY status`).bind(campaignId),
  );
  const byStatus = Object.fromEntries(statusRows.map((r) => [r.status, r.n]));
  const byKind: Record<string, Rates> = {};
  for (const kind of ['initial', 'reminder']) {
    byKind[kind] = rates(
      await db
        .prepare(`${RATES_SQL} AND campaign_id = ? AND kind = ?`)
        .bind(campaignId, kind)
        .first<{ sent: number; delivered: number; failed: number; clicked: number }>(),
    );
  }
  const seg = await db
    .prepare(`SELECT COALESCE(SUM(segments), 0) AS s FROM messages WHERE campaign_id = ? AND sent_at IS NOT NULL`)
    .bind(campaignId)
    .first<{ s: number }>();
  const segmentsSent = seg?.s ?? 0;
  return {
    byStatus,
    byKind,
    segmentsSent,
    cost: settings.price_per_segment_eur == null ? null : Math.round(segmentsSent * settings.price_per_segment_eur * 100) / 100,
  };
}
