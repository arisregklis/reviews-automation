import { describe, expect, it } from 'vitest';
import {
  buildLinks,
  checkTemplate,
  extractVariables,
  joinGreekNames,
  renderTemplate,
  sampleVars,
  type TemplateVars,
} from '../../src/domain/render';

describe('joinGreekNames', () => {
  it('joins in Greek', () => {
    expect(joinGreekNames([])).toBe('');
    expect(joinGreekNames(['Μαρία'])).toBe('Μαρία');
    expect(joinGreekNames(['Μαρία', 'Νίκο'])).toBe('Μαρία και Νίκο');
    expect(joinGreekNames(['Α', 'Β', 'Γ'])).toBe('Α, Β και Γ');
    expect(joinGreekNames(['Α', 'Β', 'Γ', 'Δ'])).toBe('Α, Β, Γ και Δ');
  });
  it('trims and ignores blanks', () => {
    expect(joinGreekNames([' Μαρία ', '', 'Νίκο'])).toBe('Μαρία και Νίκο');
  });
});

const vars: TemplateVars = {
  parent_first_name: 'Ελένη',
  student_names: 'Μαρία και Νίκο',
  exam: 'Proficiency',
  teacher: 'κα Κατερίνα',
  school: 'Smart English',
  ...buildLinks('https://yourschool.gr/', 'aB3kP9xQ2m'),
};

describe('renderTemplate', () => {
  it('replaces every variable', () => {
    const out = renderTemplate(
      '{parent_first_name}: {student_names} / {exam} / {teacher} / {school} / {review_link} / {optout_link}',
      vars,
    );
    expect(out).toBe(
      'Ελένη: Μαρία και Νίκο / Proficiency / κα Κατερίνα / Smart English / https://yourschool.gr/r/aB3kP9xQ2m / https://yourschool.gr/u/aB3kP9xQ2m',
    );
  });
  it('replaces repeated variables and leaves unknown ones untouched', () => {
    expect(renderTemplate('{exam} {exam} {grade}', vars)).toBe('Proficiency Proficiency {grade}');
  });
  it('allows empty values', () => {
    expect(renderTemplate('[{teacher}]', { ...vars, teacher: '' })).toBe('[]');
  });
});

describe('buildLinks', () => {
  it('strips trailing slashes from the base URL', () => {
    expect(buildLinks('https://x.gr///', 'abc')).toEqual({ review_link: 'https://x.gr/r/abc', optout_link: 'https://x.gr/u/abc' });
  });
});

describe('extractVariables', () => {
  it('lists unique variables in order', () => {
    expect(extractVariables('{a} {b_c} {a}')).toEqual(['a', 'b_c']);
  });
});

describe('checkTemplate', () => {
  const sample = sampleVars('https://yourschool.gr', 'Smart English');

  it('fails without {review_link}', () => {
    const r = checkTemplate('Γεια σας {parent_first_name}', sample);
    expect(r.errors).toContain('The template must contain {review_link}.');
  });
  it('fails on unknown variables', () => {
    const r = checkTemplate('{review_link} {grade}', sample);
    expect(r.errors.join()).toMatch(/Unknown variable.*\{grade\}/);
  });
  it('warns without {optout_link}', () => {
    const r = checkTemplate('Review: {review_link}', sample);
    expect(r.errors).toEqual([]);
    expect(r.warnings.join()).toMatch(/optout_link/);
  });
  it('warns above 2 segments and fails above 4', () => {
    const three = checkTemplate('α'.repeat(120) + ' {review_link} {optout_link}', sample);
    expect(three.info.segments).toBe(3);
    expect(three.errors).toEqual([]);
    expect(three.warnings.join()).toMatch(/3 segments/);

    const five = checkTemplate('α'.repeat(250) + ' {review_link} {optout_link}', sample);
    expect(five.info.segments).toBe(5);
    expect(five.errors.join()).toMatch(/Too long: 5 segments/);
  });
  it('a short GSM template has no errors or warnings', () => {
    const r = checkTemplate('Thank you! Review us: {review_link} Stop: {optout_link}', sample);
    expect(r).toMatchObject({ errors: [], warnings: [] });
    expect(r.info.encoding).toBe('GSM7');
  });
});
