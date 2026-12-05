/**
 * Provider selection and send modes (section 6.1).
 *
 *   console   → ConsoleProvider, nobody receives anything.
 *   allowlist → real provider; only TEST_ALLOWLIST numbers receive.
 *   live      → real provider; everyone allowed by the rules.
 *
 * No real provider is implemented yet (Phase 2), so allowlist/live fail clearly.
 */
import { parseSendMode, type Env, type SendMode } from '../env';
import { ConsoleProvider } from './console';
import { ProviderConfigError, type SmsProvider } from './provider';

export { ConsoleProvider } from './console';
export * from './provider';

/** Real providers, keyed by SMS_PROVIDER. Add the chosen one here in Phase 2. */
const REAL_PROVIDERS: Record<string, (env: Env) => SmsProvider> = {};

export function resolveSendMode(env: Env): SendMode {
  try {
    return parseSendMode(env.SEND_MODE);
  } catch (e) {
    throw new ProviderConfigError((e as Error).message);
  }
}

export function resolveProvider(env: Env): SmsProvider {
  const mode = resolveSendMode(env);
  if (mode === 'console') return new ConsoleProvider();
  const name = (env.SMS_PROVIDER ?? '').trim();
  if (!name || name === 'console') {
    throw new ProviderConfigError(
      `SEND_MODE=${mode} needs a real SMS provider, but SMS_PROVIDER="${name || '(empty)'}". ` +
        'Use SEND_MODE=console, or configure a real provider (Phase 2).',
    );
  }
  const factory = REAL_PROVIDERS[name];
  if (!factory) {
    throw new ProviderConfigError(
      `SMS_PROVIDER="${name}" is not implemented. Available: ${Object.keys(REAL_PROVIDERS).join(', ') || 'none yet'}.`,
    );
  }
  return factory(env);
}

/** Returns an error message if the current configuration cannot send, else null. */
export function providerConfigProblem(env: Env): string | null {
  try {
    resolveProvider(env);
    return null;
  } catch (e) {
    return (e as Error).message;
  }
}
