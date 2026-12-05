import { describe, expect, it } from 'vitest';
import type { Env } from '../../src/env';
import { ConsoleProvider, ProviderConfigError, providerConfigProblem, resolveProvider } from '../../src/sms';

const env = (over: Partial<Env>) => ({ SEND_MODE: 'console', SMS_PROVIDER: 'console', PUBLIC_BASE_URL: 'x', ...over }) as Env;

describe('resolveProvider', () => {
  it('console mode → ConsoleProvider', () => {
    expect(resolveProvider(env({})).name).toBe('console');
    expect(providerConfigProblem(env({}))).toBeNull();
  });
  it('allowlist/live with SMS_PROVIDER=console fail clearly', () => {
    expect(() => resolveProvider(env({ SEND_MODE: 'allowlist' }))).toThrow(ProviderConfigError);
    expect(() => resolveProvider(env({ SEND_MODE: 'live' }))).toThrow(/needs a real SMS provider/);
  });
  it('unknown provider and unknown mode fail clearly', () => {
    expect(() => resolveProvider(env({ SEND_MODE: 'live', SMS_PROVIDER: 'nope' }))).toThrow(/not implemented/);
    expect(() => resolveProvider(env({ SEND_MODE: 'live', SMS_PROVIDER: 'routee' }))).toThrow(/SMS_API_KEY/);
    expect(resolveProvider(env({ SEND_MODE: 'allowlist', SMS_PROVIDER: 'routee', SMS_API_KEY: 'a', SMS_API_SECRET: 'b' })).name).toBe('routee');
    expect(() => resolveProvider(env({ SEND_MODE: 'yolo' }))).toThrow(/Invalid SEND_MODE/);
    expect(providerConfigProblem(env({ SEND_MODE: 'yolo' }))).toMatch(/Invalid SEND_MODE/);
  });
});

describe('ConsoleProvider', () => {
  it('logs and returns fake ids', async () => {
    const lines: string[] = [];
    const p = new ConsoleProvider({ log: (l) => lines.push(l) });
    const res = await p.send([{ messageId: 1, to: '+306900000001', from: 'School', text: 'Γεια' }]);
    expect(res[0]).toMatchObject({ messageId: 1, ok: true });
    expect(lines[0]).toContain('Γεια');
    expect(p.sent).toHaveLength(1);
  });
  it('simulates error classes by number suffix', async () => {
    const p = new ConsoleProvider({ log: () => {} });
    const res = await p.send([
      { messageId: 1, to: '+306900000099', from: 'S', text: 'x' },
      { messageId: 2, to: '+306900000098', from: 'S', text: 'x' },
      { messageId: 3, to: '+306900000097', from: 'S', text: 'x' },
    ]);
    expect(res.map((r) => (r.ok ? 'ok' : r.errorClass))).toEqual(['permanent', 'transient', 'fatal']);
  });
  it('parses simulated webhooks and ignores junk', async () => {
    const p = new ConsoleProvider();
    const req = new Request('http://x', {
      method: 'POST',
      body: JSON.stringify({
        reports: [{ providerMessageId: 'a', status: 'delivered' }, { providerMessageId: 'b', status: 'weird' }],
        inbound: [{ from: '+306900000001', text: 'STOP' }, { nope: 1 }],
      }),
    });
    expect(await p.parseWebhook(req)).toEqual({
      reports: [{ providerMessageId: 'a', status: 'delivered' }],
      inbound: [{ from: '+306900000001', text: 'STOP' }],
    });
    expect(await p.parseWebhook(new Request('http://x', { method: 'POST', body: 'not json' }))).toEqual({ reports: [], inbound: [] });
  });
});
