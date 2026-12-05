/** Typed row shapes and small SQL helpers shared by services and routes. */
import { DEFAULT_SETTINGS, SETTING_KEYS, type Settings } from '../config';

export type ConsentStatus = 'granted' | 'unknown' | 'revoked';
export type CampaignStatus = 'draft' | 'approved' | 'sending' | 'paused' | 'done' | 'cancelled';
export type MessageStatus =
  | 'skipped'
  | 'pending'
  | 'queued'
  | 'sending'
  | 'sent'
  | 'delivered'
  | 'failed'
  | 'unknown'
  | 'cancelled';
export type MessageKind = 'initial' | 'reminder';

export const MESSAGE_STATUSES: readonly MessageStatus[] = [
  'pending',
  'queued',
  'sending',
  'sent',
  'delivered',
  'failed',
  'unknown',
  'cancelled',
  'skipped',
];

export interface GuardianRow {
  id: number;
  full_name: string;
  first_name: string | null;
  phone_e164: string;
  consent_status: ConsentStatus;
  consent_at: string | null;
  consent_source: string | null;
  opted_out_at: string | null;
  last_asked_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface StudentRow {
  id: number;
  full_name: string;
  first_name: string;
  level: string | null;
  guardian_id: number;
  active: number;
  created_at: string;
}

export interface EventRow {
  id: number;
  type: string;
  title: string;
  exam_name: string | null;
  teacher: string | null;
  event_date: string;
  notes: string | null;
  created_by: string;
  created_at: string;
}

export interface TemplateRow {
  id: number;
  event_type: string;
  kind: MessageKind;
  name: string;
  body: string;
  active: number;
  created_at: string;
}

export interface CampaignRow {
  id: number;
  event_id: number;
  template_id: number;
  reminder_template_id: number | null;
  reminder_after_hours: number;
  status: CampaignStatus;
  send_mode: string;
  scheduled_at: string | null;
  approved_by: string | null;
  approved_at: string | null;
  created_at: string;
}

export interface MessageRow {
  id: number;
  campaign_id: number;
  guardian_id: number;
  kind: MessageKind;
  body: string;
  encoding: string;
  segments: number;
  token: string;
  status: MessageStatus;
  skip_reason: string | null;
  attempts: number;
  next_attempt_at: string | null;
  claimed_at: string | null;
  claim_id: string | null;
  provider_message_id: string | null;
  error: string | null;
  queued_at: string | null;
  sent_at: string | null;
  delivered_at: string | null;
  failed_at: string | null;
  first_clicked_at: string | null;
  click_count: number;
  created_at: string;
}

export interface ReviewSnapshotRow {
  id: number;
  taken_at: string;
  review_count: number;
  rating: number | null;
  source: 'manual' | 'places_api';
}

export async function all<T>(stmt: D1PreparedStatement): Promise<T[]> {
  return (await stmt.all<T>()).results;
}

export async function getSettings(db: D1Database): Promise<Settings> {
  const rows = await all<{ key: string; value: string }>(db.prepare('SELECT key, value FROM settings'));
  const raw = new Map(rows.map((r) => [r.key, r.value]));
  return parseSettings(raw);
}

export function parseSettings(raw: Map<string, string>): Settings {
  const s: Settings = { ...DEFAULT_SETTINGS };
  const str = (k: keyof Settings) => raw.get(k);
  const int = (k: keyof Settings, d: number) => {
    const v = Number.parseInt(str(k) ?? '', 10);
    return Number.isFinite(v) ? v : d;
  };
  s.school_name = str('school_name') || s.school_name;
  s.sender_id = str('sender_id') || s.sender_id;
  s.place_id = str('place_id') ?? s.place_id;
  s.quiet_start = str('quiet_start') || s.quiet_start;
  s.quiet_end = str('quiet_end') || s.quiet_end;
  s.send_on_sunday = (str('send_on_sunday') ?? String(s.send_on_sunday)) === 'true';
  s.batch_size = int('batch_size', s.batch_size);
  s.max_attempts = int('max_attempts', s.max_attempts);
  s.cooldown_days = int('cooldown_days', s.cooldown_days);
  const price = Number.parseFloat(str('price_per_segment_eur') ?? '');
  s.price_per_segment_eur = Number.isFinite(price) ? price : null;
  return s;
}

export async function saveSettings(db: D1Database, values: Partial<Record<keyof Settings, string>>): Promise<void> {
  const stmts = SETTING_KEYS.filter((k) => values[k] !== undefined).map((k) =>
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').bind(k, values[k]!),
  );
  if (stmts.length) await db.batch(stmts);
}

export function auditStmt(
  db: D1Database,
  actor: string,
  action: string,
  entity: string | null = null,
  entityId: number | null = null,
  details: unknown = null,
  at: Date = new Date(),
): D1PreparedStatement {
  return db
    .prepare('INSERT INTO audit_log (at, actor, action, entity, entity_id, details) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(at.toISOString(), actor, action, entity, entityId, details == null ? null : JSON.stringify(details));
}

export async function audit(...args: Parameters<typeof auditStmt>): Promise<void> {
  await auditStmt(...args).run();
}

/** Expand `?` placeholders for an IN (...) list. */
export function placeholders(n: number): string {
  return Array.from({ length: n }, () => '?').join(', ');
}
