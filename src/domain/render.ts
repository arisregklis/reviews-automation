/**
 * Template rendering (section 5.3). Pure.
 */
import { countSegments, type SegmentInfo } from './segments';
import { SEGMENT_MAX, SEGMENT_WARN } from '../config';

export const TEMPLATE_VARIABLES = [
  'parent_first_name',
  'student_names',
  'exam',
  'teacher',
  'school',
  'review_link',
  'optout_link',
] as const;

export type TemplateVariable = (typeof TEMPLATE_VARIABLES)[number];
export type TemplateVars = Record<TemplateVariable, string>;

const VAR_RE = /\{([a-z_]+)\}/g;

/**
 * Join names the Greek way:
 *   ["Μαρία"] → "Μαρία"
 *   ["Μαρία", "Νίκο"] → "Μαρία και Νίκο"
 *   ["Α", "Β", "Γ"] → "Α, Β και Γ"
 */
export function joinGreekNames(names: readonly string[]): string {
  const clean = names.map((n) => n.trim()).filter(Boolean);
  if (clean.length <= 1) return clean[0] ?? '';
  return `${clean.slice(0, -1).join(', ')} και ${clean[clean.length - 1]}`;
}

/** Variables used in a template body, in order of first appearance. */
export function extractVariables(body: string): string[] {
  const seen = new Set<string>();
  for (const m of body.matchAll(VAR_RE)) seen.add(m[1]!);
  return [...seen];
}

export function renderTemplate(body: string, vars: TemplateVars): string {
  return body.replace(VAR_RE, (whole, name: string) =>
    (TEMPLATE_VARIABLES as readonly string[]).includes(name) ? vars[name as TemplateVariable] : whole,
  );
}

export function buildLinks(publicBaseUrl: string, token: string): { review_link: string; optout_link: string } {
  const base = publicBaseUrl.replace(/\/+$/, '');
  return { review_link: `${base}/r/${token}`, optout_link: `${base}/u/${token}` };
}

export interface TemplateCheck {
  rendered: string;
  info: SegmentInfo;
  errors: string[];
  warnings: string[];
}

/**
 * Validate a template body by rendering it with (realistic, slightly pessimistic) sample values.
 * Fails if {review_link} is missing, an unknown variable is used, or the result exceeds SEGMENT_MAX.
 */
export function checkTemplate(body: string, sample: TemplateVars): TemplateCheck {
  const errors: string[] = [];
  const warnings: string[] = [];
  const used = extractVariables(body);
  const unknown = used.filter((v) => !(TEMPLATE_VARIABLES as readonly string[]).includes(v));
  if (!body.trim()) errors.push('The message is empty.');
  if (!used.includes('review_link')) errors.push('The template must contain {review_link}.');
  if (unknown.length) errors.push(`Unknown variable(s): ${unknown.map((v) => `{${v}}`).join(', ')}`);
  if (!used.includes('optout_link')) warnings.push('No {optout_link}: every message should include an opt-out.');
  const rendered = renderTemplate(body, sample);
  const info = countSegments(rendered);
  if (info.segments > SEGMENT_MAX) errors.push(`Too long: ${info.segments} segments (max ${SEGMENT_MAX}).`);
  else if (info.segments > SEGMENT_WARN) warnings.push(`${info.segments} segments: consider shortening (each segment is billed).`);
  return { rendered, info, errors, warnings };
}

/** Sample variable values used by the template editor and validation. */
export function sampleVars(publicBaseUrl: string, school: string): TemplateVars {
  return {
    parent_first_name: 'Ελένη',
    student_names: 'Μαρία και Νίκο',
    exam: 'Proficiency',
    teacher: 'κα Κατερίνα',
    school,
    ...buildLinks(publicBaseUrl, 'aB3kP9xQ2m'),
  };
}
