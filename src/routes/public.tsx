/**
 * Public routes: /health, /r/:token (click → Google), /u/:token (opt-out). They reveal nothing but the school name.
 */
import { Hono } from 'hono';
import type { AppEnv } from '../app-types';
import { getSettings } from '../db/queries';
import { isValidToken } from '../domain/tokens';
import { optOutGuardian } from '../services/guardians';
import { PublicPage } from '../views/layout';

export const publicRoutes = new Hono<AppEnv>();

publicRoutes.get('/health', (c) => c.json({ ok: true }));

/** Link-preview crawlers (WhatsApp, Viber, Facebook/Messenger, iMessage, Telegram, Slack…) and generic bots. */
const BOT_UA =
  /(whatsapp|viber|facebookexternalhit|facebot|meta-externalagent|twitterbot|telegrambot|slackbot|skypeuripreview|discordbot|linkedinbot|googlebot|bingbot|applebot|pinterest|embedly|preview|crawler|spider|\bbot\b|headless)/i;

export function isBot(userAgent: string | undefined | null, method = 'GET'): boolean {
  if (method === 'HEAD') return true;
  if (!userAgent) return true;
  return BOT_UA.test(userAgent);
}

export function reviewUrl(placeId: string): string {
  return `https://search.google.com/local/writereview?placeid=${encodeURIComponent(placeId)}`;
}

async function notFoundPage(c: import('hono').Context<AppEnv>) {
  const s = await getSettings(c.env.DB);
  return c.html(
    <PublicPage title={s.school_name}>
      <h1>{s.school_name}</h1>
      <p>Ο σύνδεσμος δεν είναι έγκυρος ή έχει λήξει.</p>
    </PublicPage>,
    404,
  );
}

publicRoutes.on(['GET', 'HEAD'], '/r/:token', async (c) => {
  const token = c.req.param('token');
  if (!isValidToken(token)) return notFoundPage(c);
  const db = c.env.DB;
  const [msg, settings] = await Promise.all([
    db.prepare('SELECT id FROM messages WHERE token = ?').bind(token).first<{ id: number }>(),
    getSettings(db),
  ]);
  if (!msg) return notFoundPage(c);
  const bot = isBot(c.req.header('User-Agent'), c.req.method);
  const now = new Date().toISOString();
  const stmts = [db.prepare('INSERT INTO clicks (message_id, clicked_at, is_bot) VALUES (?, ?, ?)').bind(msg.id, now, bot ? 1 : 0)];
  if (!bot) {
    stmts.push(
      db
        .prepare('UPDATE messages SET click_count = click_count + 1, first_clicked_at = COALESCE(first_clicked_at, ?) WHERE id = ?')
        .bind(now, msg.id),
    );
  }
  // Record the click without delaying the redirect. No IP address is stored.
  c.executionCtx.waitUntil(db.batch(stmts).catch((e) => console.error('[click] failed to record', e)));
  if (!settings.place_id) {
    return c.html(
      <PublicPage title={settings.school_name}>
        <h1>{settings.school_name}</h1>
        <p>Ευχαριστούμε! Ο σύνδεσμος αξιολόγησης δεν έχει ρυθμιστεί ακόμη.</p>
      </PublicPage>,
    );
  }
  return c.redirect(reviewUrl(settings.place_id), 302);
});

async function findGuardianByToken(db: D1Database, token: string) {
  if (!isValidToken(token)) return null;
  return db
    .prepare('SELECT g.id, g.opted_out_at FROM messages m JOIN guardians g ON g.id = m.guardian_id WHERE m.token = ?')
    .bind(token)
    .first<{ id: number; opted_out_at: string | null }>();
}

publicRoutes.get('/u/:token', async (c) => {
  const g = await findGuardianByToken(c.env.DB, c.req.param('token'));
  if (!g) return notFoundPage(c);
  const s = await getSettings(c.env.DB);
  if (g.opted_out_at) {
    return c.html(
      <PublicPage title={s.school_name}>
        <h1>{s.school_name}</h1>
        <p>Έχετε ήδη διαγραφεί. Δεν θα λάβετε άλλα μηνύματα.</p>
      </PublicPage>,
    );
  }
  // GET only shows a confirmation: link-preview bots must not unsubscribe anyone.
  return c.html(
    <PublicPage title={s.school_name}>
      <h1>{s.school_name}</h1>
      <p>Θέλετε να σταματήσετε να λαμβάνετε μηνύματα από {s.school_name};</p>
      <form method="post">
        <button type="submit">Ναι, διαγραφή</button>
      </form>
    </PublicPage>,
  );
});

publicRoutes.post('/u/:token', async (c) => {
  const g = await findGuardianByToken(c.env.DB, c.req.param('token'));
  if (!g) return notFoundPage(c);
  const s = await getSettings(c.env.DB);
  if (!g.opted_out_at) await optOutGuardian(c.env.DB, g.id, 'guardian', 'optout_link', new Date());
  return c.html(
    <PublicPage title={s.school_name}>
      <h1>{s.school_name}</h1>
      <p>Έγινε. Δεν θα λάβετε άλλα μηνύματα από εμάς.</p>
    </PublicPage>,
  );
});
