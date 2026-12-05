import { beforeEach, describe, expect, it } from 'vitest';
import { _clearCertsCache, authenticateStaff, verifyAccessJwt, type Jwks } from '../../src/auth/access';
import type { Env } from '../../src/env';

const TEAM = 'school.cloudflareaccess.com';
const AUD = 'aud-tag-123';
const NOW = Date.UTC(2026, 11, 7, 10, 0, 0);

function b64url(data: Uint8Array | string): string {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function makeKey(kid: string) {
  const pair = (await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  )) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey('jwk', pair.publicKey)) as JsonWebKey;
  return { privateKey: pair.privateKey, jwk: { ...jwk, kid } };
}

async function sign(privateKey: CryptoKey, kid: string, claims: Record<string, unknown>, alg = 'RS256') {
  const h = b64url(JSON.stringify({ alg, kid, typ: 'JWT' }));
  const p = b64url(JSON.stringify(claims));
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, new TextEncoder().encode(`${h}.${p}`));
  return `${h}.${p}.${b64url(new Uint8Array(sig))}`;
}

const goodClaims = () => ({
  email: 'Staff@School.gr',
  aud: [AUD],
  iss: `https://${TEAM}`,
  exp: Math.floor(NOW / 1000) + 3600,
  nbf: Math.floor(NOW / 1000) - 10,
  iat: Math.floor(NOW / 1000) - 10,
});

describe('verifyAccessJwt', () => {
  let key: Awaited<ReturnType<typeof makeKey>>;
  let fetches = 0;
  const fetchCerts = async (url: string): Promise<Jwks> => {
    fetches++;
    expect(url).toBe(`https://${TEAM}/cdn-cgi/access/certs`);
    return { keys: [key.jwk] };
  };
  const cfg = () => ({ teamDomain: TEAM, aud: AUD, fetchCerts });

  beforeEach(async () => {
    _clearCertsCache();
    fetches = 0;
    key = await makeKey('k1');
  });

  it('accepts a valid token and caches the certs', async () => {
    const token = await sign(key.privateKey, 'k1', goodClaims());
    expect((await verifyAccessJwt(token, cfg(), NOW)).email).toBe('Staff@School.gr');
    await verifyAccessJwt(token, cfg(), NOW);
    expect(fetches).toBe(1);
  });

  it('rejects a bad signature', async () => {
    const other = await makeKey('k1');
    const token = await sign(other.privateKey, 'k1', goodClaims());
    await expect(verifyAccessJwt(token, cfg(), NOW)).rejects.toThrow(/signature/);
  });

  it('rejects wrong audience, issuer, expiry, nbf, missing email', async () => {
    const cases: Array<[Record<string, unknown>, RegExp]> = [
      [{ aud: ['other'] }, /audience/],
      [{ iss: 'https://evil.cloudflareaccess.com' }, /issuer/],
      [{ exp: Math.floor(NOW / 1000) - 120 }, /expired/],
      [{ nbf: Math.floor(NOW / 1000) + 600 }, /not yet valid/],
      [{ email: '' }, /no email/],
    ];
    for (const [over, err] of cases) {
      const token = await sign(key.privateKey, 'k1', { ...goodClaims(), ...over });
      await expect(verifyAccessJwt(token, cfg(), NOW)).rejects.toThrow(err);
    }
  });

  it('rejects unknown kid, wrong alg and malformed tokens', async () => {
    await expect(verifyAccessJwt(await sign(key.privateKey, 'nope', goodClaims()), cfg(), NOW)).rejects.toThrow(/Unknown signing key/);
    await expect(verifyAccessJwt(await sign(key.privateKey, 'k1', goodClaims(), 'HS256'), cfg(), NOW)).rejects.toThrow(/algorithm/);
    await expect(verifyAccessJwt('abc', cfg(), NOW)).rejects.toThrow(/Malformed/);
    await expect(verifyAccessJwt('a.b.c', cfg(), NOW)).rejects.toThrow(/Malformed/);
  });

  it('refetches certs when the kid is unknown (key rotation)', async () => {
    const token1 = await sign(key.privateKey, 'k1', goodClaims());
    await verifyAccessJwt(token1, cfg(), NOW);
    key = await makeKey('k2');
    const token2 = await sign(key.privateKey, 'k2', goodClaims());
    await verifyAccessJwt(token2, cfg(), NOW);
    expect(fetches).toBe(2);
  });
});

describe('authenticateStaff', () => {
  const baseEnv = { SEND_MODE: 'console', SMS_PROVIDER: 'console', PUBLIC_BASE_URL: 'http://localhost' } as Env;

  it('DEV_AUTH_EMAIL works on localhost only', async () => {
    const env = { ...baseEnv, DEV_AUTH_EMAIL: 'dev@localhost' };
    expect(await authenticateStaff(new Request('http://localhost:8787/admin'), env)).toBe('dev@localhost');
    expect(await authenticateStaff(new Request('http://127.0.0.1:8787/admin'), env)).toBe('dev@localhost');
    await expect(authenticateStaff(new Request('https://reviews.school.gr/admin'), env)).rejects.toThrow(/non-local/);
  });

  it('requires Access configuration when not in dev mode', async () => {
    await expect(authenticateStaff(new Request('https://reviews.school.gr/admin'), baseEnv)).rejects.toThrow(/not configured/);
  });

  it('requires a token, from header or CF_Authorization cookie', async () => {
    _clearCertsCache();
    const key = await makeKey('k1');
    const env = { ...baseEnv, ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD };
    const fetchCerts = async () => ({ keys: [key.jwk] });
    await expect(authenticateStaff(new Request('https://reviews.school.gr/admin'), env, fetchCerts)).rejects.toThrow(/Missing/);
    const claims = { ...goodClaims(), exp: Math.floor(Date.now() / 1000) + 3600, nbf: undefined };
    const token = await sign(key.privateKey, 'k1', claims);
    const viaHeader = new Request('https://reviews.school.gr/admin', { headers: { 'Cf-Access-Jwt-Assertion': token } });
    expect(await authenticateStaff(viaHeader, env, fetchCerts)).toBe('staff@school.gr');
    const viaCookie = new Request('https://reviews.school.gr/admin', { headers: { Cookie: `x=1; CF_Authorization=${token}` } });
    expect(await authenticateStaff(viaCookie, env, fetchCerts)).toBe('staff@school.gr');
  });
});
