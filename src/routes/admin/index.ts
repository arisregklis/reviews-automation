import { Hono } from 'hono';
import type { AppEnv } from '../../app-types';
import { campaigns } from './campaigns';
import { contacts } from './contacts';
import { dashboard } from './dashboard';
import { events } from './events';
import { csrf, pageContext, requireStaff } from './middleware';
import { settings } from './settings';
import { templates } from './templates';

export const admin = new Hono<AppEnv>();

admin.use('*', requireStaff, csrf, pageContext);
admin.use('*', async (c, next) => {
  await next();
  c.header('Cache-Control', 'no-store');
  c.header('X-Frame-Options', 'DENY');
  c.header('Referrer-Policy', 'same-origin');
});

admin.route('/', dashboard);
admin.route('/', contacts);
admin.route('/', events);
admin.route('/', templates);
admin.route('/', campaigns);
admin.route('/', settings);
