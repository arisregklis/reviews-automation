import { createExecutionContext, createScheduledController, env, waitOnExecutionContext } from 'cloudflare:test';
import worker from '../../src/index';
import { DEFAULT_SETTINGS } from '../../src/config';
import { athensLocalToUtc, athensParts, nextSendWindowStart } from '../../src/domain/schedule';
import type { Env } from '../../src/env';

export const BASE = 'http://localhost';
export const testEnv = env as unknown as Env;

export async function call(path: string, init: RequestInit = {}): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(BASE + path, { redirect: 'manual', ...init }), testEnv, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

/** An admin session: picks up the CSRF cookie and sends it back with each POST. */
export async function adminSession() {
  const first = await call('/admin');
  const setCookie = first.headers.get('Set-Cookie') ?? '';
  const token = /csrf_token=([^;]+)/.exec(setCookie)?.[1];
  if (!token) throw new Error(`no csrf cookie: ${setCookie}`);
  const cookie = `csrf_token=${token}`;
  return {
    token,
    get: (path: string) => call(path, { headers: { Cookie: cookie } }),
    post: (path: string, fields: Record<string, string | string[]>, opts: { csrf?: string | null; origin?: string } = {}) => {
      const body = new URLSearchParams();
      const csrf = opts.csrf === undefined ? token : opts.csrf;
      if (csrf) body.append('_csrf', csrf);
      for (const [k, v] of Object.entries(fields)) for (const x of Array.isArray(v) ? v : [v]) body.append(k, x);
      return call(path, {
        method: 'POST',
        body,
        headers: { Cookie: cookie, Origin: opts.origin ?? BASE, 'Content-Type': 'application/x-www-form-urlencoded' },
      });
    },
  };
}

export async function runCron(cron: string, at: Date): Promise<void> {
  const ctrl = createScheduledController({ cron, scheduledTime: at.getTime() });
  const ctx = createExecutionContext();
  await worker.scheduled!(ctrl, testEnv, ctx);
  await waitOnExecutionContext(ctx);
}

/** A weekday at 12:00 Athens, strictly after `from` (inside the default send window). */
export function weekdayNoonAfter(from: Date): Date {
  let t = nextSendWindowStart(new Date(from.getTime() + 60_000), DEFAULT_SETTINGS);
  const p = athensParts(t);
  t = athensLocalToUtc(p.year, p.month, p.day, 12, 0);
  return t.getTime() > from.getTime() ? t : weekdayNoonAfter(new Date(t.getTime() + 86400_000));
}

export async function q<T = Record<string, unknown>>(sql: string, ...binds: unknown[]): Promise<T[]> {
  return (await testEnv.DB.prepare(sql).bind(...binds).all<T>()).results;
}
export async function one<T = Record<string, unknown>>(sql: string, ...binds: unknown[]): Promise<T> {
  const r = await testEnv.DB.prepare(sql).bind(...binds).first<T>();
  if (!r) throw new Error(`no row: ${sql}`);
  return r;
}

let phoneSeq = 0;
/** Insert a guardian with students. Returns ids. */
export async function seedFamily(
  opts: { name?: string; first?: string; phone?: string; consent?: 'granted' | 'unknown' | 'revoked'; students: string[] },
): Promise<{ guardianId: number; studentIds: number[]; phone: string }> {
  phoneSeq++;
  const phone = opts.phone ?? `+3069${String(10000000 + phoneSeq * 10).slice(-8)}`; // ends in 0: never a simulated failure
  const g = await one<{ id: number }>(
    `INSERT INTO guardians (full_name, first_name, phone_e164, consent_status) VALUES (?, ?, ?, ?) RETURNING id`,
    opts.name ?? `Γονέας ${phoneSeq}`,
    opts.first ?? null,
    phone,
    opts.consent ?? 'granted',
  );
  const studentIds: number[] = [];
  for (const s of opts.students) {
    const r = await one<{ id: number }>(
      `INSERT INTO students (full_name, first_name, level, guardian_id) VALUES (?, ?, 'B2', ?) RETURNING id`,
      `${s} Test`,
      s,
      g.id,
    );
    studentIds.push(r.id);
  }
  return { guardianId: g.id, studentIds, phone };
}

export async function seedEvent(studentIds: number[], outcomes: Record<number, string> = {}): Promise<number> {
  const e = await one<{ id: number }>(
    `INSERT INTO events (type, title, exam_name, event_date, created_by) VALUES ('exam_results', 'Test exam', 'Proficiency', '2026-12-01', 'test') RETURNING id`,
  );
  for (const s of studentIds) {
    await testEnv.DB.prepare('INSERT INTO event_participants (event_id, student_id, outcome) VALUES (?, ?, ?)').bind(e.id, s, outcomes[s] ?? null).run();
  }
  return e.id;
}

export async function templateId(eventType: string, kind: 'initial' | 'reminder'): Promise<number> {
  return (await one<{ id: number }>('SELECT id FROM templates WHERE event_type = ? AND kind = ? ORDER BY id LIMIT 1', eventType, kind)).id;
}
