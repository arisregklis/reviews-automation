import type { Context, MiddlewareHandler } from 'hono';
import { getCookie, setCookie } from 'hono/cookie';
import type { AppEnv } from '../../app-types';
import { AuthError, authenticateStaff } from '../../auth/access';
import { generateToken } from '../../domain/tokens';
import { providerConfigProblem } from '../../sms';
import { timingSafeEqual } from '../../util';

export const CSRF_COOKIE = 'csrf_token';
export const CSRF_FIELD = '_csrf';

/** Cloudflare Access (or local DEV_AUTH_EMAIL) for every admin request. */
export const requireStaff: MiddlewareHandler<AppEnv> = async (c, next) => {
  try {
    c.set('staffEmail', await authenticateStaff(c.req.raw, c.env));
  } catch (e) {
    const status = e instanceof AuthError ? e.status : 403;
    const message = e instanceof Error ? e.message : 'Forbidden';
    return c.text(`Access denied: ${message}`, status);
  }
  await next();
};

/**
 * CSRF protection for admin POSTs: same-origin check + per-session token (double submit:
 * HttpOnly SameSite=Strict cookie, echoed in a hidden form field or X-CSRF-Token header).
 */
export const csrf: MiddlewareHandler<AppEnv> = async (c, next) => {
  const url = new URL(c.req.url);
  let token = getCookie(c, CSRF_COOKIE);
  if (!token || !/^[0-9A-Za-z]{32}$/.test(token)) {
    token = generateToken(32);
    setCookie(c, CSRF_COOKIE, token, { httpOnly: true, sameSite: 'Strict', path: '/admin', secure: url.protocol === 'https:' });
  }
  c.set('csrfToken', token);

  if (!['GET', 'HEAD', 'OPTIONS'].includes(c.req.method)) {
    const origin = c.req.header('Origin');
    if (origin && origin !== url.origin) return c.text('CSRF check failed: cross-origin request', 403);
    if (!origin && c.req.header('Sec-Fetch-Site') === 'cross-site') return c.text('CSRF check failed: cross-site request', 403);
    let sent = c.req.header('X-CSRF-Token') ?? '';
    if (!sent) {
      const ct = c.req.header('Content-Type') ?? '';
      if (ct.includes('application/x-www-form-urlencoded') || ct.includes('multipart/form-data')) {
        const body = await c.req.parseBody();
        sent = typeof body[CSRF_FIELD] === 'string' ? (body[CSRF_FIELD] as string) : '';
      }
    }
    const cookie = getCookie(c, CSRF_COOKIE) ?? '';
    if (!cookie || !sent || !timingSafeEqual(cookie, sent)) {
      return c.text('CSRF check failed: missing or invalid token. Reload the page and try again.', 403);
    }
  }
  await next();
};

/** Build the per-request page context (banner, CSRF, flash). */
export const pageContext: MiddlewareHandler<AppEnv> = async (c, next) => {
  c.set('page', {
    email: c.get('staffEmail'),
    sendMode: c.env.SEND_MODE,
    csrf: c.get('csrfToken'),
    configProblem: providerConfigProblem(c.env),
    flash: { msg: c.req.query('msg'), err: c.req.query('err') },
  });
  await next();
};

/** Redirect with a flash message. */
export function back(c: Context<AppEnv>, path: string, flash: { msg?: string; err?: string }) {
  const u = new URL(path, 'http://x');
  if (flash.msg) u.searchParams.set('msg', flash.msg);
  if (flash.err) u.searchParams.set('err', flash.err);
  return c.redirect(u.pathname + u.search, 303);
}

export async function form(c: Context<AppEnv>): Promise<Record<string, string | File | (string | File)[]>> {
  return (await c.req.parseBody({ all: true })) as Record<string, string | File | (string | File)[]>;
}
