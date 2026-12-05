/** Hono app and cron dispatch (kept out of src/index.ts: the entry module may only export handlers). */
import { Hono } from 'hono';
import type { AppEnv } from './app-types';
import type { Env } from './env';
import { admin } from './routes/admin';
import { publicRoutes } from './routes/public';
import { webhooks } from './routes/webhooks';
import { planReminders } from './services/reminders';
import { runSenderTick } from './services/sender';

export const app = new Hono<AppEnv>();

app.get('/admin/', (c) => c.redirect('/admin'));
app.route('/admin', admin);
app.route('/', publicRoutes);
app.route('/', webhooks);
app.get('/', (c) => c.redirect('/admin'));
app.onError((err, c) => {
  console.error(err);
  return c.text('Something went wrong. Check the logs.', 500);
});

export const CRON_SENDER = '* * * * *';
export const CRON_REMINDERS = '30 7 * * *';
export const CRON_MAINTENANCE = '0 3 * * 1';

export async function handleScheduled(cron: string, env: Env, now: Date): Promise<unknown> {
  switch (cron) {
    case CRON_SENDER: {
      const r = await runSenderTick(env, now);
      if (r.status !== 'outside_window' || r.staleToUnknown) console.log(`[cron:sender] ${JSON.stringify(r)}`);
      return r;
    }
    case CRON_REMINDERS: {
      const r = await planReminders(env, now);
      console.log(`[cron:reminders] ${JSON.stringify(r)}`);
      return r;
    }
    case CRON_MAINTENANCE:
      // Retention (delete old clicks, anonymise old message bodies) is Phase 3.
      console.log('[cron:maintenance] nothing to do yet (retention job is Phase 3)');
      return null;
    default:
      console.warn(`[cron] unknown schedule "${cron}"`);
      return null;
  }
}

