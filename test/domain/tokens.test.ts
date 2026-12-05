import { describe, expect, it, vi } from 'vitest';
import { generateToken, isValidToken } from '../../src/domain/tokens';

describe('generateToken', () => {
  it('produces 10 base62 characters', () => {
    for (let i = 0; i < 200; i++) {
      const t = generateToken();
      expect(t).toMatch(/^[0-9A-Za-z]{10}$/);
      expect(isValidToken(t)).toBe(true);
    }
  });

  it('is unique across many draws', () => {
    const set = new Set(Array.from({ length: 5000 }, () => generateToken()));
    expect(set.size).toBe(5000);
  });

  it('uses crypto.getRandomValues', () => {
    const spy = vi.spyOn(crypto, 'getRandomValues');
    generateToken();
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });

  it('discards bytes ≥ 248 (rejection sampling)', () => {
    let call = 0;
    const spy = vi.spyOn(crypto, 'getRandomValues').mockImplementation(<T extends ArrayBufferView | null>(arr: T): T => {
      const a = arr as unknown as Uint8Array;
      // First call: all bytes rejected. Second call: deterministic bytes 0..19.
      for (let i = 0; i < a.length; i++) a[i] = call === 0 ? 255 : i;
      call++;
      return arr;
    });
    expect(generateToken()).toBe('0123456789');
    expect(call).toBe(2);
    spy.mockRestore();
  });

  it('isValidToken rejects other shapes', () => {
    expect(isValidToken('short')).toBe(false);
    expect(isValidToken('abcdefghij1')).toBe(false);
    expect(isValidToken('abcde-ghij')).toBe(false);
  });
});
