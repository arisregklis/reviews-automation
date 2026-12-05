# Reviews automation

Sends a short, personal SMS to parents of an English learning center right after a positive moment (exam results, certificate day, end of year), with a link that opens Google's "write a review" form. Every participant of an event is asked (no review gating), at most once per campaign plus one reminder, only with consent, inside quiet hours, and only after a person approves a preview.

Runs on Cloudflare Workers (TypeScript + Hono, server-rendered HTML) with D1 and Cron Triggers. The full design is in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

**Status: Phase 0 + 1 (test mode).** Everything runs locally with `SEND_MODE=console`: messages are written to the log and no SMS is sent. A real SMS provider (Phase 2) is not implemented yet, so `allowlist` and `live` modes refuse to send.

## Prerequisites

- Node.js 20 or newer (tested with 22) and npm
- No Cloudflare account is needed for local development

## Install

```bash
npm install
cp .dev.vars.example .dev.vars   # local-only vars: DEV_AUTH_EMAIL, WEBHOOK_SECRET
```

`.npmrc` sets `legacy-peer-deps=true` because npm 10 crashes while resolving Vitest's optional peer dependencies.

## Local database

```bash
npm run db:migrate   # wrangler d1 migrations apply reviews --local  (schema + default settings + Greek templates)
npm run db:seed      # demo data: 10 parents, 15 students, one event, review snapshots (fake +3069 numbers)
npm run db:reset     # delete the local DB, then migrate + seed again
```

The local database lives in `.wrangler/state/` (git-ignored).

## Run

```bash
npm run dev          # wrangler dev --test-scheduled, on http://localhost:8787
```

- Admin: <http://localhost:8787/admin>. Locally you are logged in as `DEV_AUTH_EMAIL` (from `.dev.vars`). This bypass only works for `localhost` requests; on any other host admin access is refused while it is set.
- Health check: <http://localhost:8787/health>

### Trying the flow

1. **Import** contacts: Import → choose `samples/contacts.csv` → check the dry run → Confirm (or use the seeded demo data).
2. **Events** → New event → tick students → Create.
3. On the event page, create a **campaign** → check the preview (counts, skip reasons, segments, cost, sample messages) → **Approve**.
4. Trigger the minute sender (cron runs in UTC; locally you trigger it by hand):

   ```bash
   curl "http://localhost:8787/__scheduled?cron=*+*+*+*+*"     # sender tick
   curl "http://localhost:8787/__scheduled?cron=30+7+*+*+*"    # reminder planner
   curl "http://localhost:8787/__scheduled?cron=0+3+*+*+1"     # weekly maintenance (no-op for now)
   ```

   The messages appear in the `wrangler dev` output as `[sms:console] …`. The sender only sends inside the allowed hours (default 10:00–20:30 Europe/Athens, not on Sundays). To test at night, widen the hours in Settings.
5. Open a message's `/r/<token>` link (redirects to Google, records the click) or `/u/<token>` (opt-out page).
6. Simulate a delivery report or a "STOP" reply (console provider accepts JSON):

   ```bash
   curl -X POST http://localhost:8787/webhooks/sms/local-webhook-secret \
     -H 'Content-Type: application/json' \
     -d '{"reports":[{"providerMessageId":"console-1-xxxxxxxx","status":"delivered"}],"inbound":[{"from":"+306990000010","text":"STOP"}]}'
   ```

   The console provider also simulates failures for numbers ending in `99` (permanent), `98` (transient) and `97` (fatal: pauses the campaign).

## Tests

```bash
npm test             # Vitest: unit tests + integration tests in the Workers runtime with local D1
npm run typecheck    # tsc --noEmit
```

## Project layout

```
migrations/          D1 migrations (schema, default settings and templates)
scripts/seed-demo.sql  local demo data
samples/contacts.csv   example import file
src/domain/          pure logic: phone, segments, render, rules, schedule, tokens
src/services/        campaigns, sender, reminders, importer, stats (D1)
src/sms/             provider interface, ConsoleProvider, send modes
src/auth/access.ts   Cloudflare Access JWT verification
src/routes/          admin UI, public routes (/r, /u, /health), webhook
src/views/           Hono JSX layout
test/                domain, auth, sms and integration tests
```

## Configuration

`wrangler.toml` vars: `SEND_MODE` (`console` | `allowlist` | `live`), `SMS_PROVIDER`, `TEST_ALLOWLIST` (comma-separated E.164), `PUBLIC_BASE_URL`, `ACCESS_TEAM_DOMAIN`. Secrets (`wrangler secret put`): `ACCESS_AUD`, `WEBHOOK_SECRET`, `SMS_API_KEY`, `SMS_API_SECRET`. School name, sender ID, Google Place ID, quiet hours, cooldown, batch size and price per segment are edited in the admin Settings page.

Deployment (not done yet) needs: a D1 database created with `--jurisdiction eu` and its id in `wrangler.toml`, a Cloudflare Access application on `/admin/*`, the secrets above, and **no** `DEV_AUTH_EMAIL`. See the go-live checklist in the architecture doc.

## Real SMS with Routee (allowlist test from your laptop)

1. Create an account at routee.net, top up a small amount of credit, and create an **Application**. Copy its **Application ID** and **Application Secret**.
2. Ask Routee to approve your **sender ID** (≤ 11 characters, e.g. your school's short name) for Greece.
3. In `.dev.vars` (git-ignored), set:
   ```
   SEND_MODE=allowlist
   SMS_PROVIDER=routee
   TEST_ALLOWLIST=+3069XXXXXXXX        # your own mobile; comma-separate more
   SMS_API_KEY=<Application ID>
   SMS_API_SECRET=<Application Secret>
   ```
4. In admin **Settings**, set the sender ID (exactly as approved) and your real Google Place ID.
5. Add yourself under **Contacts** with consent = granted, create an event with yourself as participant, preview, approve, and trigger the sender (`/__scheduled?cron=*+*+*+*+*`).

Only allowlisted numbers can receive anything in `allowlist` mode; every other parent is skipped with `not_in_allowlist`.

Delivery reports are only requested when `PUBLIC_BASE_URL` is a public `https://` URL and `WEBHOOK_SECRET` is set, so from localhost a message stays `sent` (not `delivered`). That's expected until the app is deployed.

Inbound "STOP" replies need a Routee virtual number and are not wired for Routee in v1; parents opt out with the `/u/…` link in the message.
