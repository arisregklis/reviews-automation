/**
 * Cloudflare Access JWT verification (section 9).
 *
 * Access sits in front of /admin/* and /api/*, but the Worker also verifies the
 * `Cf-Access-Jwt-Assertion` JWT so that a misconfigured route can never expose data.
 *
 * Local development: DEV_AUTH_EMAIL bypasses Access, but only for requests to localhost.
 * If DEV_AUTH_EMAIL is set and a request arrives on any other host (i.e. deployed), every
 * admin request is refused.
 */
import type { Env } from '../env';

export interface Jwk extends JsonWebKey {
  kid?: string;
}
export interface Jwks {
  keys: Jwk[];
}
export type CertsFetcher = (url: string) => Promise<Jwks>;

export interface AccessConfig {
  teamDomain: string; // "yourteam.cloudflareaccess.com"
  aud: string; // Application Audience (AUD) tag
  fetchCerts?: CertsFetcher;
  /** Seconds of clock skew tolerated for exp/nbf. */
  leewaySeconds?: number;
}

export interface AccessClaims {
  email: string;
  aud: string | string[];
  iss: string;
  exp: number;
  nbf?: number;
  iat?: number;
  sub?: string;
  [k: string]: unknown;
}

export class AuthError extends Error {
  constructor(
    message: string,
    readonly status: 401 | 403 | 500 = 403,
  ) {
    super(message);
  }
}

const CERTS_TTL_MS = 60 * 60 * 1000;
const certsCache = new Map<string, { jwks: Jwks; at: number }>();

const defaultFetchCerts: CertsFetcher = async (url) => {
  const res = await fetch(url);
  if (!res.ok) throw new AuthError(`Could not fetch Access certs (${res.status})`, 500);
  return (await res.json()) as Jwks;
};

function normaliseTeamDomain(d: string): string {
  return d.replace(/^https?:\/\//, '').replace(/\/+$/, '');
}

function b64urlToBytes(s: string): Uint8Array {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function b64urlJson<T>(s: string): T {
  return JSON.parse(new TextDecoder().decode(b64urlToBytes(s))) as T;
}

async function getKey(cfg: AccessConfig, kid: string, now: number): Promise<CryptoKey> {
  const url = `https://${normaliseTeamDomain(cfg.teamDomain)}/cdn-cgi/access/certs`;
  const fetcher = cfg.fetchCerts ?? defaultFetchCerts;
  let cached = certsCache.get(url);
  let jwk = cached && now - cached.at < CERTS_TTL_MS ? cached.jwks.keys.find((k) => k.kid === kid) : undefined;
  if (!jwk) {
    // Unknown kid or stale cache: refetch once (keys rotate).
    cached = { jwks: await fetcher(url), at: now };
    certsCache.set(url, cached);
    jwk = cached.jwks.keys.find((k) => k.kid === kid);
  }
  if (!jwk) throw new AuthError('Unknown signing key');
  return crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
}

/** Verify an Access JWT and return its claims. Throws AuthError. */
export async function verifyAccessJwt(token: string, cfg: AccessConfig, nowMs: number = Date.now()): Promise<AccessClaims> {
  const parts = token.split('.');
  if (parts.length !== 3) throw new AuthError('Malformed token', 401);
  const [h, p, sig] = parts as [string, string, string];
  let header: { alg?: string; kid?: string };
  let claims: AccessClaims;
  try {
    header = b64urlJson(h);
    claims = b64urlJson(p);
  } catch {
    throw new AuthError('Malformed token', 401);
  }
  if (header.alg !== 'RS256' || !header.kid) throw new AuthError('Unsupported token algorithm', 401);

  const key = await getKey(cfg, header.kid, nowMs);
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64urlToBytes(sig), new TextEncoder().encode(`${h}.${p}`));
  if (!ok) throw new AuthError('Invalid token signature', 401);

  const leeway = cfg.leewaySeconds ?? 60;
  const now = Math.floor(nowMs / 1000);
  const expectedIss = `https://${normaliseTeamDomain(cfg.teamDomain)}`;
  if (claims.iss !== expectedIss) throw new AuthError('Wrong token issuer', 401);
  const auds = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!auds.includes(cfg.aud)) throw new AuthError('Wrong token audience', 401);
  if (typeof claims.exp !== 'number' || claims.exp + leeway < now) throw new AuthError('Token expired', 401);
  if (typeof claims.nbf === 'number' && claims.nbf - leeway > now) throw new AuthError('Token not yet valid', 401);
  if (typeof claims.email !== 'string' || !claims.email) throw new AuthError('Token has no email', 403);
  return claims;
}

export function isLocalHostname(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]' || hostname === '::1';
}

function readCookie(header: string | null, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return v.join('=');
  }
  return undefined;
}

/**
 * Resolve the staff email for an admin request or throw AuthError.
 */
export async function authenticateStaff(req: Request, env: Env, fetchCerts?: CertsFetcher): Promise<string> {
  const url = new URL(req.url);
  if (env.DEV_AUTH_EMAIL) {
    if (isLocalHostname(url.hostname)) return env.DEV_AUTH_EMAIL;
    throw new AuthError('DEV_AUTH_EMAIL is set on a non-local deployment. Remove it; admin access is disabled until then.', 500);
  }
  if (!env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD) {
    throw new AuthError('Cloudflare Access is not configured (ACCESS_TEAM_DOMAIN / ACCESS_AUD).', 500);
  }
  const token = req.headers.get('Cf-Access-Jwt-Assertion') ?? readCookie(req.headers.get('Cookie'), 'CF_Authorization');
  if (!token) throw new AuthError('Missing Cloudflare Access token', 401);
  const claims = await verifyAccessJwt(token, { teamDomain: env.ACCESS_TEAM_DOMAIN, aud: env.ACCESS_AUD, fetchCerts });
  return claims.email.toLowerCase();
}

/** For tests: clear the JWKS cache. */
export function _clearCertsCache(): void {
  certsCache.clear();
}
