const ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
export const TOKEN_LENGTH = 10;
const TOKEN_RE = /^[0-9A-Za-z]{10}$/;

/**
 * 10-char base62 token from crypto.getRandomValues (~59.5 bits).
 * Rejection sampling (bytes >= 248 are discarded) keeps the distribution uniform.
 */
export function generateToken(length: number = TOKEN_LENGTH): string {
  let out = '';
  while (out.length < length) {
    const bytes = new Uint8Array(length * 2);
    crypto.getRandomValues(bytes);
    for (const b of bytes) {
      if (b >= 248) continue; // 248 = 62 * 4
      out += ALPHABET[b % 62];
      if (out.length === length) break;
    }
  }
  return out;
}

export function isValidToken(token: string): boolean {
  return TOKEN_RE.test(token);
}
