/** Shared message composition: load the data a template needs and render it for one guardian. */
import type { Settings } from '../config';
import type { EventRow, GuardianRow } from '../db/queries';
import { buildLinks, joinGreekNames, renderTemplate } from '../domain/render';
import { countSegments, type Encoding } from '../domain/segments';
import { generateToken } from '../domain/tokens';

export interface ComposedMessage {
  token: string;
  body: string;
  encoding: Encoding;
  segments: number;
}

export function composeMessage(
  templateBody: string,
  guardian: Pick<GuardianRow, 'first_name' | 'full_name'>,
  studentFirstNames: string[],
  event: Pick<EventRow, 'exam_name' | 'teacher' | 'title'>,
  settings: Settings,
  publicBaseUrl: string,
  token: string = generateToken(),
): ComposedMessage {
  const body = renderTemplate(templateBody, {
    parent_first_name: guardian.first_name?.trim() || guardian.full_name.split(/\s+/)[0] || '',
    student_names: joinGreekNames(studentFirstNames),
    exam: event.exam_name ?? '',
    teacher: event.teacher ?? '',
    school: settings.school_name,
    ...buildLinks(publicBaseUrl, token),
  });
  const info = countSegments(body);
  return { token, body, encoding: info.encoding, segments: info.segments };
}
