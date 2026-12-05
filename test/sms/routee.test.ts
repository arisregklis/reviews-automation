import { beforeEach, describe, expect, it } from 'vitest';
import type { Env } from '../../src/env';
import { ProviderConfigError } from '../../src/sms/provider';
import {
  classifyError,
  clearRouteeTokenCache,
  parseRouteeCallback,
  ROUTEE_AUTH_URL,
  ROUTEE_SMS_URL,
  RouteeProvider,
} from '../../src/sms/routee';

type Call = { url: string; init: RequestInit };
type Responder = (call: Call, n: number) => Response | Promise<Response>;

function mockFetch(responders: { auth?: Responder; sms?: Responder }) {
  const calls: Call[] = [];
  let authN = 0;
  let smsN = 0;
  const fn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const call = { url: String(input), init: init ?? {} };
    calls.push(call);
    if (call.url === ROUTEE_AUTH_URL) return (responders.auth ?? okToken)(call, authN++);
    if (call.url === ROUTEE_SMS_URL) return (responders.sms ?? okSms)(call, smsN++);
    throw new Error('unexpected url ' + call.url);
  }) as typeof fetch;
  return { fn, calls };
}
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const okToken: Responder = (_c, n) => json(200, { access_token: `tok${n}`, token_type: 'bearer', expires_in: 3600 });
const okSms: Responder = (_c, n) => json(200, { trackingId: `trk-${n}`, status: 'Queued' });

const sms = (id: number) => ({ messageId: id, to: '+306912345678', from: 'MySchool', text: 'Γεια σας!' });

beforeEach(() => clearRouteeTokenCache());

describe('RouteeProvider.send', () => {
  it('authenticates with Basic auth, sends JSON with Bearer token, returns trackingId', async () => {
    const { fn, calls } = mockFetch({});
    const p = new RouteeProvider({ appId: 'app', appSecret: 'sec', callbackUrl: 'https://x.gr/webhooks/sms/s', fetch: fn });
    const res = await p.send([sms(1)]);
    expect(res).toEqual([{ messageId: 1, ok: true, providerMessageId: 'trk-0' }]);

    const auth = calls[0]!;
    expect(auth.url).toBe(ROUTEE_AUTH_URL);
    expect((auth.init.headers as Record<string, string>).Authorization).toBe(`Basic ${btoa('app:sec')}`);
    expect(auth.init.body).toBe('grant_type=client_credentials');

    const send = calls[1]!;
    expect((send.init.headers as Record<string, string>).Authorization).toBe('Bearer tok0');
    expect(JSON.parse(String(send.init.body))).toEqual({
      body: 'Γεια σας!',
      to: '+306912345678',
      from: 'MySchool',
      callback: { strategy: 'OnCompletion', url: 'https://x.gr/webhooks/sms/s' },
    });
  });

  it('caches the token across sends and providers', async () => {
    const { fn, calls } = mockFetch({});
    await new RouteeProvider({ appId: 'app', appSecret: 'sec', fetch: fn }).send([sms(1), sms(2)]);
    await new RouteeProvider({ appId: 'app', appSecret: 'sec', fetch: fn }).send([sms(3)]);
    expect(calls.filter((c) => c.url === ROUTEE_AUTH_URL)).toHaveLength(1);
  });

  it('refreshes the token after expiry', async () => {
    let t = 0;
    const { fn, calls } = mockFetch({});
    const p = new RouteeProvider({ appId: 'app', appSecret: 'sec', fetch: fn, now: () => t });
    await p.send([sms(1)]);
    t = 3600_000; // past expiry
    await p.send([sms(2)]);
    expect(calls.filter((c) => c.url === ROUTEE_AUTH_URL)).toHaveLength(2);
  });

  it('on 401 refreshes the token once and retries', async () => {
    const { fn, calls } = mockFetch({ sms: (_c, n) => (n === 0 ? json(401, {}) : json(200, { trackingId: 'ok' })) });
    const res = await new RouteeProvider({ appId: 'app', appSecret: 'sec', fetch: fn }).send([sms(1)]);
    expect(res[0]).toMatchObject({ ok: true, providerMessageId: 'ok' });
    expect(calls.filter((c) => c.url === ROUTEE_AUTH_URL)).toHaveLength(2);
  });

  it('bad credentials → fatal, remaining messages not attempted (transient)', async () => {
    const { fn, calls } = mockFetch({ auth: () => json(401, { error: 'invalid_client' }) });
    const res = await new RouteeProvider({ appId: 'app', appSecret: 'bad', fetch: fn }).send([sms(1), sms(2)]);
    expect(res.map((r) => (r.ok ? 'ok' : r.errorClass))).toEqual(['fatal', 'transient']);
    expect(calls.filter((c) => c.url === ROUTEE_SMS_URL)).toHaveLength(0);
  });

  it('network error during send → no result (sender marks unknown, never retries)', async () => {
    const { fn } = mockFetch({ sms: () => Promise.reject(new Error('timeout')) });
    const res = await new RouteeProvider({ appId: 'app', appSecret: 'sec', fetch: fn }).send([sms(1)]);
    expect(res).toEqual([]);
  });

  it('200 without trackingId → no result', async () => {
    const { fn } = mockFetch({ sms: () => json(200, { status: 'Queued' }) });
    expect(await new RouteeProvider({ appId: 'a', appSecret: 'b', fetch: fn }).send([sms(1)])).toEqual([]);
  });

  it('auth network error → transient (nothing sent)', async () => {
    const { fn } = mockFetch({ auth: () => Promise.reject(new Error('dns')) });
    const res = await new RouteeProvider({ appId: 'a', appSecret: 'b', fetch: fn }).send([sms(1)]);
    expect(res[0]).toMatchObject({ ok: false, errorClass: 'transient' });
  });
});

describe('classifyError', () => {
  const cls = (status: number, body = '') => {
    const r = classifyError(1, status, body);
    return r.ok ? 'ok' : r.errorClass;
  };
  it('maps statuses', () => {
    expect(cls(400, '{"developerMessage":"invalid number"}')).toBe('permanent');
    expect(cls(400, '{"developerMessage":"Insufficient balance"}')).toBe('fatal');
    expect(cls(402)).toBe('fatal');
    expect(cls(403)).toBe('fatal');
    expect(cls(429)).toBe('transient');
    expect(cls(503)).toBe('transient');
    expect(cls(500)).toBe('permanent');
  });
});

describe('parseRouteeCallback / parseWebhook', () => {
  it('maps final statuses and ignores intermediate ones', () => {
    expect(parseRouteeCallback({ messageId: 'm1', status: { name: 'Delivered' } })).toEqual({ providerMessageId: 'm1', status: 'delivered' });
    expect(
      parseRouteeCallback({ messageId: 'm2', status: { name: 'Undelivered', reason: { detailedStatus: 'Unknown Number', description: 'no such subscriber' } } }),
    ).toEqual({ providerMessageId: 'm2', status: 'failed', error: 'Unknown Number: no such subscriber' });
    expect(parseRouteeCallback({ messageId: 'm3', status: { name: 'Failed' } })).toMatchObject({ status: 'failed' });
    expect(parseRouteeCallback({ messageId: 'm4', status: { name: 'Sent' } })).toBeNull();
    expect(parseRouteeCallback({ messageId: 'm5', status: { name: 'Queued' } })).toBeNull();
    expect(parseRouteeCallback({ status: { name: 'Delivered' } })).toBeNull();
    expect(parseRouteeCallback('junk')).toBeNull();
  });

  it('parseWebhook handles a single object, an array and junk', async () => {
    const p = new RouteeProvider({ appId: 'a', appSecret: 'b' });
    const req = (body: string) => new Request('http://x', { method: 'POST', body });
    expect((await p.parseWebhook(req(JSON.stringify({ messageId: 'a', status: { name: 'Delivered' } })))).reports).toHaveLength(1);
    expect(
      (await p.parseWebhook(req(JSON.stringify([{ messageId: 'a', status: { name: 'Delivered' } }, { messageId: 'b', status: { name: 'Failed' } }])))).reports,
    ).toHaveLength(2);
    expect(await p.parseWebhook(req('nope'))).toEqual({ reports: [], inbound: [] });
  });
});

describe('RouteeProvider.fromEnv', () => {
  const env = (over: Partial<Env>) => ({ SEND_MODE: 'allowlist', SMS_PROVIDER: 'routee', PUBLIC_BASE_URL: 'http://localhost:8787', ...over }) as Env;
  it('requires credentials', () => {
    expect(() => RouteeProvider.fromEnv(env({}))).toThrow(ProviderConfigError);
  });
  it('sets a callback only for a public https base URL with a webhook secret', async () => {
    const { fn, calls } = mockFetch({});
    const local = RouteeProvider.fromEnv(env({ SMS_API_KEY: 'a', SMS_API_SECRET: 'b', WEBHOOK_SECRET: 's' }));
    // @ts-expect-error test access
    expect(local.opts.callbackUrl).toBeUndefined();
    const pub = RouteeProvider.fromEnv(env({ SMS_API_KEY: 'a', SMS_API_SECRET: 'b', WEBHOOK_SECRET: 's', PUBLIC_BASE_URL: 'https://x.gr/' }));
    // @ts-expect-error test access
    expect(pub.opts.callbackUrl).toBe('https://x.gr/webhooks/sms/s');
    void fn;
    void calls;
  });
});
