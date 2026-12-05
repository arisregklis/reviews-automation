import type { Child, FC } from 'hono/jsx';
import { raw } from 'hono/html';

export interface PageContext {
  email: string;
  sendMode: string;
  csrf: string;
  configProblem: string | null;
  flash?: { msg?: string; err?: string };
}

const CSS = `
*{box-sizing:border-box}body{margin:0;font:15px/1.45 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#1d2433;background:#f6f7f9}
a{color:#1f5fbf}main{max-width:1100px;margin:0 auto;padding:12px 14px 60px}
.banner{padding:6px 14px;color:#fff;font-weight:600;font-size:14px;display:flex;gap:10px;flex-wrap:wrap;justify-content:space-between}
.banner.console{background:#6b7280}.banner.allowlist{background:#d97706}.banner.live{background:#dc2626}
.banner .cfg{background:#7f1d1d;padding:0 6px;border-radius:4px}
nav{background:#fff;border-bottom:1px solid #e3e6ea;padding:6px 10px;display:flex;gap:4px;flex-wrap:wrap}
nav a{padding:6px 9px;border-radius:6px;text-decoration:none;color:#1d2433}nav a:hover{background:#eef1f5}
h1{font-size:22px;margin:16px 0 10px}h2{font-size:18px;margin:20px 0 8px}
.card{background:#fff;border:1px solid #e3e6ea;border-radius:10px;padding:14px;margin:10px 0}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:10px}
.stat .n{font-size:26px;font-weight:700}.stat .l{color:#5b6472;font-size:13px}
table{width:100%;border-collapse:collapse;background:#fff}th,td{text-align:left;padding:7px 8px;border-bottom:1px solid #eceff3;vertical-align:top}
th{font-size:13px;color:#5b6472;font-weight:600}.scroll{overflow-x:auto}
label{display:block;margin:8px 0 3px;font-weight:600;font-size:14px}
input[type=text],input[type=tel],input[type=number],input[type=date],input[type=datetime-local],input[type=search],select,textarea{width:100%;max-width:520px;padding:8px;border:1px solid #c9ced6;border-radius:6px;font:inherit;background:#fff}
textarea{max-width:100%;min-height:130px}
button,.btn{display:inline-block;padding:8px 14px;border-radius:6px;border:1px solid #1f5fbf;background:#1f5fbf;color:#fff;font:inherit;cursor:pointer;text-decoration:none}
button.secondary,.btn.secondary{background:#fff;color:#1f5fbf}button.danger{background:#dc2626;border-color:#dc2626}
form.inline{display:inline}.row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
.flash{padding:10px 12px;border-radius:8px;margin:10px 0}.flash.ok{background:#e7f6ec;border:1px solid #9bd3ad}.flash.err{background:#fdecec;border:1px solid #f1a5a5}
.alert{padding:8px 12px;border-radius:8px;margin:6px 0}.alert.error{background:#fdecec}.alert.warning{background:#fff6e0}
.badge{display:inline-block;padding:1px 7px;border-radius:10px;font-size:12px;background:#eef1f5;white-space:nowrap}
.b-sent,.b-delivered,.b-granted,.b-done{background:#e2f5e8}.b-failed,.b-unknown,.b-revoked,.b-cancelled{background:#fde4e4}
.b-queued,.b-sending,.b-pending,.b-approved{background:#e5eefc}.b-skipped,.b-paused{background:#fff1d6}
.muted{color:#5b6472}.small{font-size:13px}pre.sms{white-space:pre-wrap;background:#f1f3f6;padding:10px;border-radius:8px;font:14px/1.4 system-ui,sans-serif;margin:6px 0}
.progress{height:12px;background:#e3e6ea;border-radius:6px;overflow:hidden}.progress>div{height:100%;background:#16a34a}
.counter{font-size:13px;margin-top:4px}.counter .bad{color:#b91c1c;font-weight:600}.counter .warn{color:#b45309;font-weight:600}
`;

const MODE_TEXT: Record<string, string> = {
  console: 'TEST MODE (console): no SMS is sent, messages only go to the log',
  allowlist: 'ALLOWLIST MODE: real SMS, only to TEST_ALLOWLIST numbers',
  live: 'LIVE MODE: real SMS to parents',
};

export const Layout: FC<{ title: string; ctx: PageContext; refresh?: number; children?: Child }> = ({ title, ctx, refresh, children }) => (
  <html lang="en">
    <head>
      <meta charset="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      {refresh ? <meta http-equiv="refresh" content={String(refresh)} /> : null}
      <title>{title} · Reviews</title>
      <style>{raw(CSS)}</style>
    </head>
    <body>
      <div class={`banner ${ctx.sendMode}`} id="mode-banner">
        <span>{MODE_TEXT[ctx.sendMode] ?? `UNKNOWN MODE: ${ctx.sendMode}`}</span>
        {ctx.configProblem ? <span class="cfg">Config problem: sending disabled</span> : null}
        <span class="small">{ctx.email}</span>
      </div>
      <nav>
        <a href="/admin">Dashboard</a>
        <a href="/admin/events">Events</a>
        <a href="/admin/campaigns">Campaigns</a>
        <a href="/admin/guardians">Contacts</a>
        <a href="/admin/import">Import</a>
        <a href="/admin/templates">Templates</a>
        <a href="/admin/reviews">Reviews</a>
        <a href="/admin/settings">Settings</a>
        <a href="/admin/export">Export</a>
      </nav>
      <main>
        {ctx.flash?.msg ? <div class="flash ok">{ctx.flash.msg}</div> : null}
        {ctx.flash?.err ? <div class="flash err">{ctx.flash.err}</div> : null}
        {children}
      </main>
    </body>
  </html>
);

export const Csrf: FC<{ ctx: PageContext }> = ({ ctx }) => <input type="hidden" name="_csrf" value={ctx.csrf} />;

export const Badge: FC<{ v: string | null | undefined }> = ({ v }) => (v ? <span class={`badge b-${v}`}>{v}</span> : null);

/** A one-button POST form (with CSRF token). */
export const PostButton: FC<{ ctx: PageContext; action: string; label: string; cls?: string; confirm?: string; fields?: Record<string, string> }> = (p) => (
  <form method="post" action={p.action} class="inline" onsubmit={p.confirm ? `return confirm(${JSON.stringify(p.confirm)})` : undefined}>
    <Csrf ctx={p.ctx} />
    {Object.entries(p.fields ?? {}).map(([k, v]) => (
      <input type="hidden" name={k} value={v} />
    ))}
    <button type="submit" class={p.cls}>
      {p.label}
    </button>
  </form>
);

/** Minimal public page (Greek), for parents: no admin chrome. */
export const PublicPage: FC<{ title: string; children?: Child }> = ({ title, children }) => (
  <html lang="el">
    <head>
      <meta charset="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <meta name="robots" content="noindex" />
      <title>{title}</title>
      <style>
        {raw(
          'body{font:17px/1.5 system-ui,sans-serif;margin:0;background:#f6f7f9;color:#1d2433}main{max-width:480px;margin:40px auto;padding:24px;background:#fff;border-radius:12px;border:1px solid #e3e6ea}button{padding:12px 20px;font:inherit;border-radius:8px;border:0;background:#dc2626;color:#fff;cursor:pointer}',
        )}
      </style>
    </head>
    <body>
      <main>{children}</main>
    </body>
  </html>
);
