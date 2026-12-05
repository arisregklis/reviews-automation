/**
 * Routee SMS provider (https://docs.routee.net).
 *
 * Auth:   POST https://auth.routee.net/oauth/token
 *         Basic base64(applicationId:applicationSecret), grant_type=client_credentials
 *         → { access_token, expires_in } (default 3600 s). Cached per isolate.
 * Send:   POST https://connect.routee.net/sms  { body, to, from, callback? } → { trackingId, status }
 * DLR:    POST to our callback URL with { messageId, status: { name, reason: { detailedStatus } }, ... }
 *
 * Credentials: SMS_API_KEY = Routee application id, SMS_API_SECRET = application secret.
 *
 * Error classes:
 *   - 429, 502, 503                  → transient (Routee did not take the message; safe to retry)
 *   - 401/403 after a token refresh  → fatal (bad credentials) → campaign paused
 *   - body mentions balance/credit   → fatal (top up the account)
 *   - other 4xx                      → permanent (e.g. invalid number)
 *   - timeout / network error / other 5xx during a send
 *       → NO result: we can't know if Routee accepted it, so the sender marks it `unknown`
 *         instead of retrying (a retry could send the parent a second SMS).
 */
import type { Env } from '../env';
import type { DeliveryReport, InboundSms, OutboundSms, SendResult, SmsProvider } from './provider';
import { ProviderConfigError } from './provider';

export const ROUTEE_AUTH_URL = 'https://auth.routee.net/oauth/token';
export const ROUTEE_SMS_URL = 'https://connect.routee.net/sms';
const TIMEOUT_MS = 10_000;

type FetchFn = typeof fetch;

interface CachedToken {
  token: string;
  expiresAt: number; // ms epoch
}
const tokenCache = new Map<string, CachedToken>();

/** Tests only. */
export function clearRouteeTokenCache(): void {
  tokenCache.clear();
}

class AuthError extends Error {
  constructor(
    message: string,
    readonly errorClass: 'transient' | 'fatal',
  ) {
    super(message);
  }
}

export interface RouteeOptions {
  appId: string;
  appSecret: string;
  callbackUrl?: string;
  fetch?: FetchFn;
  now?: () => number;
}

export class RouteeProvider implements SmsProvider {
  readonly name = 'routee';
  readonly supportsBulk = false; // one request per message → one trackingId per message
  private readonly fetchFn: FetchFn;
  private readonly now: () => number;

  constructor(private readonly opts: RouteeOptions) {
    this.fetchFn = opts.fetch ?? ((input, init) => fetch(input, init));
    this.now = opts.now ?? Date.now;
  }

  static fromEnv(env: Env): RouteeProvider {
    const appId = env.SMS_API_KEY?.trim();
    const appSecret = env.SMS_API_SECRET?.trim();
    if (!appId || !appSecret) {
      throw new ProviderConfigError(
        'SMS_PROVIDER=routee needs SMS_API_KEY (Routee application id) and SMS_API_SECRET (application secret).',
      );
    }
    // Delivery reports can only reach us on a public https URL (not localhost).
    const base = (env.PUBLIC_BASE_URL ?? '').replace(/\/+$/, '');
    const callbackUrl =
      base.startsWith('https://') && env.WEBHOOK_SECRET ? `${base}/webhooks/sms/${encodeURIComponent(env.WEBHOOK_SECRET)}` : undefined;
    return new RouteeProvider({ appId, appSecret, callbackUrl });
  }

  async send(batch: OutboundSms[]): Promise<SendResult[]> {
    const results: SendResult[] = [];
    for (const sms of batch) {
      const res = await this.sendOne(sms);
      if (res) results.push(res);
      // After a fatal error don't keep calling Routee; leave the rest without a result only if
      // they were never attempted → report them as transient (nothing was sent, safe to retry).
      if (res && !res.ok && res.errorClass === 'fatal') {
        for (const rest of batch.slice(batch.indexOf(sms) + 1)) {
          results.push({ messageId: rest.messageId, ok: false, errorClass: 'transient', error: 'not attempted: previous fatal error' });
        }
        break;
      }
    }
    return results;
  }

  private async sendOne(sms: OutboundSms): Promise<SendResult | undefined> {
    const payload: Record<string, unknown> = { body: sms.text, to: sms.to, from: sms.from };
    if (this.opts.callbackUrl) payload.callback = { strategy: 'OnCompletion', url: this.opts.callbackUrl };

    for (let attempt = 0; attempt < 2; attempt++) {
      let token: string;
      try {
        token = await this.getToken(attempt > 0);
      } catch (e) {
        const err = e as AuthError;
        return { messageId: sms.messageId, ok: false, errorClass: err.errorClass ?? 'transient', error: err.message };
      }

      let resp: Response;
      try {
        resp = await this.fetchFn(ROUTEE_SMS_URL, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
      } catch (e) {
        console.error(`[sms:routee] #${sms.messageId} request error, outcome unknown: ${(e as Error).message}`);
        return undefined; // ambiguous → sender marks `unknown`
      }

      const text = await resp.text().catch(() => '');
      if (resp.ok) {
        let trackingId: unknown;
        try {
          trackingId = (JSON.parse(text) as { trackingId?: unknown }).trackingId;
        } catch {
          /* fallthrough */
        }
        if (typeof trackingId === 'string' && trackingId) {
          return { messageId: sms.messageId, ok: true, providerMessageId: trackingId };
        }
        console.error(`[sms:routee] #${sms.messageId} ${resp.status} without trackingId: ${text.slice(0, 300)}`);
        return undefined; // accepted but untrackable → unknown, never retried
      }

      if ((resp.status === 401 || resp.status === 403) && attempt === 0) {
        tokenCache.delete(this.opts.appId); // token expired/revoked → refresh once and retry
        continue;
      }
      return classifyError(sms.messageId, resp.status, text);
    }
    return { messageId: sms.messageId, ok: false, errorClass: 'fatal', error: 'unauthorized after token refresh' };
  }

  private async getToken(forceRefresh: boolean): Promise<string> {
    const cached = tokenCache.get(this.opts.appId);
    if (!forceRefresh && cached && cached.expiresAt - 60_000 > this.now()) return cached.token;

    let resp: Response;
    try {
      resp = await this.fetchFn(ROUTEE_AUTH_URL, {
        method: 'POST',
        headers: {
          Authorization: `Basic ${btoa(`${this.opts.appId}:${this.opts.appSecret}`)}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: 'grant_type=client_credentials',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (e) {
      throw new AuthError(`routee auth request failed: ${(e as Error).message}`, 'transient');
    }
    const text = await resp.text().catch(() => '');
    if (!resp.ok) {
      const cls = resp.status === 429 || resp.status >= 500 ? 'transient' : 'fatal';
      throw new AuthError(`routee auth ${resp.status}: ${text.slice(0, 200)}`, cls);
    }
    let data: { access_token?: string; expires_in?: number };
    try {
      data = JSON.parse(text);
    } catch {
      throw new AuthError('routee auth: invalid JSON', 'transient');
    }
    if (!data.access_token) throw new AuthError('routee auth: no access_token', 'fatal');
    const ttlMs = (typeof data.expires_in === 'number' && data.expires_in > 0 ? data.expires_in : 3600) * 1000;
    tokenCache.set(this.opts.appId, { token: data.access_token, expiresAt: this.now() + ttlMs });
    return data.access_token;
  }

  async parseWebhook(req: Request): Promise<{ reports: DeliveryReport[]; inbound: InboundSms[] }> {
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return { reports: [], inbound: [] };
    }
    const items = Array.isArray(body) ? body : [body];
    const reports: DeliveryReport[] = [];
    for (const item of items) {
      const r = parseRouteeCallback(item);
      if (r) reports.push(r);
    }
    // Inbound SMS (STOP replies) needs a Routee virtual number; v1 uses the /u/:token opt-out link.
    return { reports, inbound: [] };
  }
}

export function parseRouteeCallback(item: unknown): DeliveryReport | null {
  if (!item || typeof item !== 'object') return null;
  const o = item as { messageId?: unknown; trackingId?: unknown; status?: unknown };
  const id = typeof o.messageId === 'string' ? o.messageId : typeof o.trackingId === 'string' ? o.trackingId : null;
  if (!id) return null;
  const st = (o.status ?? {}) as { name?: unknown; reason?: { detailedStatus?: unknown; description?: unknown } };
  const name = typeof st.name === 'string' ? st.name : '';
  const detailed = typeof st.reason?.detailedStatus === 'string' ? st.reason.detailedStatus : '';
  const key = (name || detailed).toLowerCase();
  if (key === 'delivered') return { providerMessageId: id, status: 'delivered' };
  if (key === 'undelivered' || key === 'failed' || key === 'unsent' || key === 'expired') {
    const desc = typeof st.reason?.description === 'string' ? st.reason.description : '';
    return { providerMessageId: id, status: 'failed', error: [detailed || name, desc].filter(Boolean).join(': ') };
  }
  return null; // Queued / Sent / unknown → not final
}

export function classifyError(messageId: number, status: number, body: string): SendResult {
  const error = `routee ${status}: ${body.slice(0, 300)}`;
  if (/balance|credit|insufficient/i.test(body) || status === 402) return { messageId, ok: false, errorClass: 'fatal', error };
  if (status === 401 || status === 403) return { messageId, ok: false, errorClass: 'fatal', error };
  if (status === 429 || status === 502 || status === 503) return { messageId, ok: false, errorClass: 'transient', error };
  if (status >= 400 && status < 500) return { messageId, ok: false, errorClass: 'permanent', error };
  // Other 5xx: Routee may or may not have accepted it. Treat as permanent failure rather than retry,
  // so a parent never gets the same SMS twice; staff can retry from the UI.
  return { messageId, ok: false, errorClass: 'permanent', error: `${error} (outcome uncertain, not retried)` };
}
