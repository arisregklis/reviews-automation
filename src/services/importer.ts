/**
 * CSV import with dry-run (section 5.9).
 * Upsert guardians by phone_e164, then students by (full_name, guardian_id).
 */
import { auditStmt, type ConsentStatus, type GuardianRow, type StudentRow } from '../db/queries';
import { normalizeGreekMobile } from '../domain/phone';
import { parseCsv } from './csv';
import { ServiceError } from './errors';

export const IMPORT_COLUMNS = [
  'student_full_name',
  'student_first_name',
  'level',
  'guardian_full_name',
  'guardian_first_name',
  'guardian_phone',
  'consent',
  'consent_source',
] as const;
type Column = (typeof IMPORT_COLUMNS)[number];
const REQUIRED: Column[] = ['student_full_name', 'student_first_name', 'guardian_full_name', 'guardian_phone'];

export type RowAction = 'create' | 'update' | 'unchanged' | 'reject';

export interface ImportRowPlan {
  line: number; // 1-based line in the file (header = 1)
  action: RowAction; // for the student row
  guardianAction: RowAction;
  reasons: string[];
  warnings: string[];
  data: Record<Column, string> & { phone_e164: string | null };
}

export interface ImportPlan {
  rows: ImportRowPlan[];
  summary: {
    rows: number;
    rejected: number;
    guardiansCreate: number;
    guardiansUpdate: number;
    studentsCreate: number;
    studentsUpdate: number;
    unchanged: number;
  };
}

const YES = new Set(['yes', 'y', 'ναι', 'ν', 'true', '1', 'x', '✓']);

function consentFrom(value: string): ConsentStatus {
  return YES.has(value.trim().toLowerCase()) ? 'granted' : 'unknown';
}

function norm(s: string | undefined): string {
  return (s ?? '').trim().replace(/\s+/g, ' ');
}

export function parseImportCsv(text: string): { header: string[]; rows: { line: number; values: Record<string, string> }[] } {
  const table = parseCsv(text);
  if (table.length === 0) throw new ServiceError('The file is empty.');
  const header = table[0]!.map((h) => h.trim().toLowerCase().replace(/^﻿/, ''));
  const missing = REQUIRED.filter((c) => !header.includes(c));
  if (missing.length) throw new ServiceError(`Missing column(s): ${missing.join(', ')}. Expected: ${IMPORT_COLUMNS.join(', ')}`);
  const rows = table.slice(1).map((cells, i) => {
    const values: Record<string, string> = {};
    header.forEach((h, j) => (values[h] = norm(cells[j])));
    return { line: i + 2, values };
  });
  return { header, rows };
}

/** Build the dry-run plan. Reads the DB, writes nothing. */
export async function planImport(db: D1Database, text: string): Promise<ImportPlan> {
  const { rows } = parseImportCsv(text);
  const guardians = new Map(
    (await db.prepare('SELECT * FROM guardians').all<GuardianRow>()).results.map((g) => [g.phone_e164, g]),
  );
  const students = (await db.prepare('SELECT * FROM students').all<StudentRow>()).results;
  const studentKey = (fullName: string, guardianId: number | string) => `${fullName.toLowerCase()}|${guardianId}`;
  const studentByKey = new Map(students.map((s) => [studentKey(s.full_name, s.guardian_id), s]));

  const seenGuardians = new Map<string, { name: string; line: number }>();
  const seenStudents = new Set<string>();
  const plan: ImportRowPlan[] = [];

  for (const { line, values } of rows) {
    const data = Object.fromEntries(IMPORT_COLUMNS.map((c) => [c, values[c] ?? ''])) as Record<Column, string>;
    const reasons: string[] = [];
    const warnings: string[] = [];
    for (const c of REQUIRED) if (!data[c]) reasons.push(`${c} is empty`);
    const phone = normalizeGreekMobile(data.guardian_phone);
    if (data.guardian_phone && !phone) reasons.push(`"${data.guardian_phone}" is not a Greek mobile number`);

    let guardianAction: RowAction = 'reject';
    let action: RowAction = 'reject';
    if (reasons.length === 0 && phone) {
      const existing = guardians.get(phone);
      const prior = seenGuardians.get(phone);
      const consent = consentFrom(data.consent);
      if (prior) {
        guardianAction = 'unchanged'; // already counted on an earlier line
        if (prior.name.toLowerCase() !== data.guardian_full_name.toLowerCase()) {
          warnings.push(`Phone also used for "${prior.name}" on line ${prior.line}; keeping that name.`);
        }
      } else if (!existing) {
        guardianAction = 'create';
      } else {
        const newConsent = existing.consent_status === 'revoked' ? 'revoked' : consent;
        const changed =
          existing.full_name !== data.guardian_full_name ||
          (existing.first_name ?? '') !== data.guardian_first_name ||
          existing.consent_status !== newConsent;
        guardianAction = changed ? 'update' : 'unchanged';
        if (existing.consent_status === 'revoked' && consent === 'granted') warnings.push('Consent was revoked earlier; keeping it revoked.');
        if (existing.consent_status === 'granted' && consent !== 'granted') warnings.push('Consent changes from granted to unknown.');
      }
      if (!prior) seenGuardians.set(phone, { name: data.guardian_full_name, line });
      if (consent !== 'granted') warnings.push('No consent: this family will not receive messages.');

      const sKeyNew = `${data.student_full_name.toLowerCase()}|${phone}`;
      if (seenStudents.has(sKeyNew)) {
        action = 'reject';
        reasons.push('Duplicate of an earlier line (same student and phone).');
      } else {
        seenStudents.add(sKeyNew);
        const existingStudent = existing ? studentByKey.get(studentKey(data.student_full_name, existing.id)) : undefined;
        if (!existingStudent) action = 'create';
        else {
          const changed =
            existingStudent.first_name !== data.student_first_name || (existingStudent.level ?? '') !== data.level || existingStudent.active !== 1;
          action = changed ? 'update' : 'unchanged';
        }
      }
    }
    plan.push({ line, action, guardianAction: reasons.length ? 'reject' : guardianAction, reasons, warnings, data: { ...data, phone_e164: phone } });
  }

  const count = (f: (r: ImportRowPlan) => boolean) => plan.filter(f).length;
  return {
    rows: plan,
    summary: {
      rows: plan.length,
      rejected: count((r) => r.action === 'reject'),
      guardiansCreate: count((r) => r.action !== 'reject' && r.guardianAction === 'create'),
      guardiansUpdate: count((r) => r.action !== 'reject' && r.guardianAction === 'update'),
      studentsCreate: count((r) => r.action === 'create'),
      studentsUpdate: count((r) => r.action === 'update'),
      unchanged: count((r) => r.action === 'unchanged'),
    },
  };
}

/** Apply the import. Rejected rows are skipped. Returns the plan that was applied. */
export async function applyImport(db: D1Database, text: string, actor: string, now: Date): Promise<ImportPlan> {
  const plan = await planImport(db, text);
  const at = now.toISOString();
  const ok = plan.rows.filter((r) => r.action !== 'reject');

  // 1. Upsert guardians (first occurrence of each phone wins). Revoked consent is never overwritten.
  const firstByPhone = new Map<string, ImportRowPlan>();
  for (const r of ok) if (!firstByPhone.has(r.data.phone_e164!)) firstByPhone.set(r.data.phone_e164!, r);
  const gStmts = [...firstByPhone.values()].map((r) => {
    const consent = consentFrom(r.data.consent);
    return db
      .prepare(
        `INSERT INTO guardians (full_name, first_name, phone_e164, consent_status, consent_at, consent_source, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)
         ON CONFLICT(phone_e164) DO UPDATE SET
           full_name = excluded.full_name,
           first_name = excluded.first_name,
           consent_status = CASE WHEN guardians.consent_status = 'revoked' THEN 'revoked' ELSE excluded.consent_status END,
           consent_at = CASE
             WHEN guardians.consent_status = 'revoked' THEN guardians.consent_at
             WHEN excluded.consent_status = 'granted' AND guardians.consent_status = 'granted' THEN guardians.consent_at
             ELSE excluded.consent_at END,
           consent_source = CASE
             WHEN guardians.consent_status = 'revoked' THEN guardians.consent_source
             WHEN excluded.consent_status = 'granted' AND guardians.consent_status = 'granted' THEN guardians.consent_source
             ELSE excluded.consent_source END,
           updated_at = excluded.updated_at`,
      )
      .bind(
        r.data.guardian_full_name,
        r.data.guardian_first_name || null,
        r.data.phone_e164,
        consent,
        consent === 'granted' ? at : null,
        consent === 'granted' ? r.data.consent_source || 'import' : null,
        at,
      );
  });
  if (gStmts.length) await db.batch(gStmts);

  // 2. Upsert students by (full_name, guardian_id).
  const sStmts: D1PreparedStatement[] = [];
  for (const r of ok) {
    if (r.action === 'unchanged') continue;
    const gid = `(SELECT id FROM guardians WHERE phone_e164 = ?)`;
    if (r.action === 'create') {
      sStmts.push(
        db
          .prepare(`INSERT INTO students (full_name, first_name, level, guardian_id, active, created_at) VALUES (?, ?, ?, ${gid}, 1, ?)`)
          .bind(r.data.student_full_name, r.data.student_first_name, r.data.level || null, r.data.phone_e164, at),
      );
    } else {
      sStmts.push(
        db
          .prepare(`UPDATE students SET first_name = ?, level = ?, active = 1 WHERE lower(full_name) = lower(?) AND guardian_id = ${gid}`)
          .bind(r.data.student_first_name, r.data.level || null, r.data.student_full_name, r.data.phone_e164),
      );
    }
  }
  sStmts.push(auditStmt(db, actor, 'contacts.import', null, null, plan.summary, now));
  await db.batch(sStmts);
  return plan;
}
