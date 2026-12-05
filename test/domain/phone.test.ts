import { describe, expect, it } from 'vitest';
import { formatGreekMobile, isValidGreekMobile, normalizeGreekMobile } from '../../src/domain/phone';

describe('normalizeGreekMobile', () => {
  it.each([
    ['6912345678', '+306912345678'],
    ['691 234 5678', '+306912345678'],
    ['691-234-5678', '+306912345678'],
    ['691.234.5678', '+306912345678'],
    ['+306912345678', '+306912345678'],
    ['+30 691 234 5678', '+306912345678'],
    ['+30 (691) 234-5678', '+306912345678'],
    ['(+30) 6912345678', '+306912345678'],
    ['00306912345678', '+306912345678'],
    ['0030 691 234 5678', '+306912345678'],
    ['306912345678', '+306912345678'],
    ['  6987654321  ', '+306987654321'],
  ])('%s → %s', (input, expected) => {
    expect(normalizeGreekMobile(input)).toBe(expected);
  });

  it.each([
    ['', 'empty'],
    ['   ', 'blank'],
    ['2101234567', 'Athens landline'],
    ['+302101234567', 'landline in E.164'],
    ['691234567', 'too short'],
    ['69123456789', 'too long'],
    ['+447911123456', 'UK mobile'],
    ['+3069123456789', 'too long with prefix'],
    ['6912abc678', 'letters'],
    ['++306912345678', 'double plus'],
    ['5912345678', 'not 69'],
    ['0306912345678', 'odd prefix'],
  ])('rejects %s (%s)', (input) => {
    expect(normalizeGreekMobile(input)).toBeNull();
  });

  it('rejects null/undefined', () => {
    expect(normalizeGreekMobile(null)).toBeNull();
    expect(normalizeGreekMobile(undefined)).toBeNull();
  });
});

describe('isValidGreekMobile', () => {
  it('accepts only +3069 + 8 digits', () => {
    expect(isValidGreekMobile('+306912345678')).toBe(true);
    expect(isValidGreekMobile('6912345678')).toBe(false);
    expect(isValidGreekMobile('+30691234567')).toBe(false);
    expect(isValidGreekMobile('+302101234567')).toBe(false);
    expect(isValidGreekMobile(null)).toBe(false);
  });
});

describe('formatGreekMobile', () => {
  it('groups digits for display', () => {
    expect(formatGreekMobile('+306912345678')).toBe('691 234 5678');
    expect(formatGreekMobile('garbage')).toBe('garbage');
  });
});
