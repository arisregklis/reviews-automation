import { describe, expect, it } from 'vitest';
import { countSegments, isGsm7 } from '../../src/domain/segments';

describe('isGsm7', () => {
  it('accepts plain ASCII-ish text and GSM Greek capitals', () => {
    expect(isGsm7('Hello world! 123 @£$')).toBe(true);
    expect(isGsm7('ΔΦΓΛΩΠΨΣΘΞ')).toBe(true);
    expect(isGsm7('€[]{}^~\\|')).toBe(true);
  });
  it('rejects Greek lowercase, Greek capitals that only look Latin, and emoji', () => {
    expect(isGsm7('Γεια σας')).toBe(false);
    expect(isGsm7('ΑΒΓ')).toBe(false); // Α and Β are Greek, not Latin A/B
    expect(isGsm7('hi 😀')).toBe(false);
    expect(isGsm7('ç')).toBe(false); // only Ç (capital) is in GSM-7
  });
});

describe('countSegments GSM-7', () => {
  it('empty text is 0 segments', () => {
    expect(countSegments('')).toEqual({ encoding: 'GSM7', units: 0, segments: 0, perSegment: 160 });
  });
  it('160 chars fit in one segment, 161 need two', () => {
    expect(countSegments('a'.repeat(160))).toMatchObject({ encoding: 'GSM7', units: 160, segments: 1 });
    expect(countSegments('a'.repeat(161))).toMatchObject({ units: 161, segments: 2, perSegment: 153 });
  });
  it('multipart uses 153 per segment', () => {
    expect(countSegments('a'.repeat(306)).segments).toBe(2);
    expect(countSegments('a'.repeat(307)).segments).toBe(3);
    expect(countSegments('a'.repeat(459)).segments).toBe(3);
    expect(countSegments('a'.repeat(460)).segments).toBe(4);
  });
  it('extended characters count as 2', () => {
    expect(countSegments('€').units).toBe(2);
    expect(countSegments('[]{}^~\\|€').units).toBe(18);
    expect(countSegments('a'.repeat(158) + '€')).toMatchObject({ units: 160, segments: 1 });
    expect(countSegments('a'.repeat(159) + '€')).toMatchObject({ units: 161, segments: 2 });
  });
  it('an extended character is never split across segments', () => {
    // 152 + 2 would straddle the 153 boundary, so the escape pair moves to segment 2.
    const text = 'a'.repeat(152) + '€' + 'a'.repeat(152);
    expect(countSegments(text)).toMatchObject({ units: 306, segments: 3 });
  });
  it('newlines count as one', () => {
    expect(countSegments('a\nb').units).toBe(3);
  });
});

describe('countSegments UCS-2', () => {
  it('Greek lowercase forces UCS-2', () => {
    expect(countSegments('Γεια σας').encoding).toBe('UCS2');
  });
  it('70 chars fit in one segment, 71 need two (67 each)', () => {
    expect(countSegments('α'.repeat(70))).toMatchObject({ encoding: 'UCS2', units: 70, segments: 1, perSegment: 70 });
    expect(countSegments('α'.repeat(71))).toMatchObject({ units: 71, segments: 2, perSegment: 67 });
    expect(countSegments('α'.repeat(134)).segments).toBe(2);
    expect(countSegments('α'.repeat(135)).segments).toBe(3);
    expect(countSegments('α'.repeat(268)).segments).toBe(4);
    expect(countSegments('α'.repeat(269)).segments).toBe(5);
  });
  it('one Greek letter in English text switches everything to UCS-2', () => {
    const info = countSegments('a'.repeat(100) + 'ά');
    expect(info).toMatchObject({ encoding: 'UCS2', units: 101, segments: 2 });
  });
  it('extended GSM chars cost 1 in UCS-2', () => {
    expect(countSegments('γ€').units).toBe(2);
  });
  it('emoji force UCS-2 and count as 2 units', () => {
    expect(countSegments('Hi 😀')).toMatchObject({ encoding: 'UCS2', units: 5, segments: 1 });
    expect(countSegments('😀'.repeat(35))).toMatchObject({ units: 70, segments: 1 });
    expect(countSegments('😀'.repeat(36))).toMatchObject({ units: 72, segments: 2 });
  });
  it('a surrogate pair is never split across segments', () => {
    // 66 units + emoji (2) would straddle 67.
    const text = 'α'.repeat(66) + '😀' + 'α'.repeat(66);
    expect(countSegments(text)).toMatchObject({ units: 134, segments: 3 });
  });
  it('the doc example in 5.3 is 144 UCS-2 units → 3 segments', () => {
    const text =
      'Συγχαρητήρια στη Μαρία για το Proficiency! Μια κριτική σας θα μας βοηθούσε πολύ: yourschool.gr/r/aB3kP9xQ2m\nΔιαγραφή: yourschool.gr/u/aB3kP9xQ2m';
    const info = countSegments(text);
    expect(info.encoding).toBe('UCS2');
    expect(info.units).toBe(144);
    expect(info.segments).toBe(3);
  });
});
