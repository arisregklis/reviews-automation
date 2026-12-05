export type SendMode = 'console' | 'allowlist' | 'live';

/** Worker bindings, vars and secrets. */
export interface Env {
  DB: D1Database;

  // vars (wrangler.toml)
  SEND_MODE: string;
  SMS_PROVIDER: string;
  TEST_ALLOWLIST?: string;
  PUBLIC_BASE_URL: string;
  ACCESS_TEAM_DOMAIN?: string;

  // secrets
  ACCESS_AUD?: string;
  WEBHOOK_SECRET?: string;
  SMS_API_KEY?: string;
  SMS_API_SECRET?: string;

  // local development only (.dev.vars)
  DEV_AUTH_EMAIL?: string;
}

export const SEND_MODES: readonly SendMode[] = ['console', 'allowlist', 'live'];

export function parseSendMode(value: string | undefined): SendMode {
  if (value && (SEND_MODES as readonly string[]).includes(value)) return value as SendMode;
  throw new Error(`Invalid SEND_MODE "${value ?? ''}". Expected one of: ${SEND_MODES.join(', ')}`);
}

export function parseAllowlist(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}
