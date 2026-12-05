# Reviews Automation: System Architecture

> **Goal:** Increase Google reviews for the English learning center by sending a short, personal SMS to parents right after positive moments (exam results, certificate day, end of year), with a link that opens Google's "write a review" form directly.

Status: **Design v1**. Date: 2026-12-05.

---

## 1. Principles and constraints

| # | Principle | Consequence for the design |
|---|---|---|
| P1 | **No review gating.** Google forbids selectively asking only happy customers. | A campaign targets **every participant** of an event. There is no "rate us first" filter. Timing is the lever, not filtering. |
| P2 | **Parents, not children.** Students are minors. | All contacts are **guardians**. Consent is stored per guardian. |
| P3 | **GDPR and opt-out.** | Consent tracking, an opt-out link in every message, data stored in the EU, data minimisation, retention limits. |
| P4 | **Never spam and never double-send.** | One message per family per campaign, at most one reminder, a cooldown between asks, quiet hours, and idempotent sending. |
| P5 | **Human-in-the-loop.** Nothing is sent without a person pressing **Send** after a preview. | The campaign has a *preview → approve → send* lifecycle. |
| P6 | **€0 hosting, no server to maintain.** | Cloudflare Workers free plan + D1. No always-on server. |
| P7 | **Test safely before going live.** | Three send modes: `console`, `allowlist`, `live`. |
| P8 | **Provider independence.** | The SMS provider sits behind an adapter interface. |

---

## 2. High-level architecture

```mermaid
flowchart LR
    subgraph Staff
        A[Admin browser<br/>laptop / phone]
    end

    subgraph Cloudflare
        ACC[Cloudflare Access<br/>staff login]
        W[Worker: Hono app]
        D1[(D1 database<br/>EU jurisdiction)]
        CRON[Cron Triggers]
    end

    subgraph External
        SMS[SMS provider<br/>Routee / Apifon / Yuboto / Twilio]
        NET[Mobile networks<br/>Cosmote / Vodafone / Nova]
        P[Parent phone]
        G[Google review page]
    end

    A -->|HTTPS| ACC --> W
    W <--> D1
    CRON -->|every minute / daily| W
    W -->|HTTPS POST send| SMS
    SMS -->|SMPP| NET --> P
    SMS -->|delivery report webhook| W
    P -->|taps short link /r/:token| W
    W -->|302 redirect| G
```

### 2.1 Components

| Component | Technology | Responsibility |
|---|---|---|
| **Web app** | Cloudflare Worker, **TypeScript + Hono**, server-rendered HTML (Hono JSX) | Admin UI, admin API, public routes, webhooks |
| **Database** | **Cloudflare D1** (SQLite), EU jurisdiction | All persistent state |
| **Scheduler** | **Cron Triggers** | Sender tick (every minute), reminder planner (daily), maintenance (weekly) |
| **Auth** | **Cloudflare Access** (free ≤ 50 users) | Only staff emails reach `/admin/*` and `/api/*` |
| **SMS adapter** | TS interface + implementations | `ConsoleProvider` (test), one real provider, swappable |
| **Short links** | Worker route `/r/:token` | Log the click, then redirect to Google |
| **Opt-out page** | Worker route `/u/:token` | One-tap unsubscribe |

### 2.2 Route map

| Route | Access | Purpose |
|---|---|---|
| `GET /admin` | Access | Dashboard |
| `GET/POST /admin/guardians`, `/admin/students` | Access | Contacts CRUD |
| `POST /admin/import` | Access | CSV import |
| `GET/POST /admin/events` | Access | Create an event and select participants |
| `GET/POST /admin/templates` | Access | Message templates |
| `GET/POST /admin/campaigns/:id` | Access | Preview, approve, send, cancel |
| `GET /admin/campaigns/:id/messages` | Access | Per-message status, retry failed |
| `GET /admin/settings` | Access | Place ID, quiet hours, cooldown, price per segment |
| `GET /admin/export` | Access | CSV export (backup) |
| `GET /r/:token` | Public | Click tracking, then redirect to Google |
| `GET/POST /u/:token` | Public | Opt-out |
| `POST /webhooks/sms/:secret` | Public + secret | Delivery reports (DLR), inbound "STOP" |
| `GET /health` | Public | Liveness |

---

## 3. Domain model

### 3.1 Concepts

- **Guardian**: the parent who receives SMS. Holds the phone number, consent and opt-out state.
- **Student**: belongs to one *primary* guardian (v1 simplification; siblings share a guardian).
- **Event**: something that happened (e.g. "Proficiency results Dec 2026"), with **participants** (students).
- **Template**: message text with variables, per event type.
- **Campaign**: "send template T for event E". It owns the generated **messages**.
- **Message**: one SMS to one guardian (`initial` or `reminder`), with a unique **token** for its links.

### 3.2 Event types (config, not a table)

| Key | Label | Suggested timing |
|---|---|---|
| `exam_results` | Exam results (Cambridge / Michigan / etc.) | Same day or the next day, 10:00–19:00 |
| `certificate_day` | Certificate ceremony | Same evening |
| `end_of_year` | End of school year | Last week of classes |
| `level_up` | Promotion to the next level | Within 2 days |
| `parent_meeting` | After a parent–teacher meeting | Next day |
| `custom` | Anything else | Manual |

### 3.3 Database schema (D1 / SQLite)

```sql
-- Settings: key/value (place_id, school_name, quiet hours, cooldown, prices...)
CREATE TABLE settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE guardians (
  id              INTEGER PRIMARY KEY,
  full_name       TEXT NOT NULL,
  first_name      TEXT,                       -- used in greetings
  phone_e164      TEXT NOT NULL UNIQUE,       -- +3069XXXXXXXX
  consent_status  TEXT NOT NULL DEFAULT 'unknown'
                  CHECK (consent_status IN ('granted','unknown','revoked')),
  consent_at      TEXT,
  consent_source  TEXT,                       -- 'enrollment_form', 'verbal', 'import'
  opted_out_at    TEXT,
  last_asked_at   TEXT,                       -- updated when an initial message is SENT
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at      TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE students (
  id           INTEGER PRIMARY KEY,
  full_name    TEXT NOT NULL,
  first_name   TEXT NOT NULL,                 -- used in messages ("Μαρία")
  level        TEXT,                          -- 'B2', 'C2', ...
  guardian_id  INTEGER NOT NULL REFERENCES guardians(id),
  active       INTEGER NOT NULL DEFAULT 1,
  created_at   TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_students_guardian ON students(guardian_id);

CREATE TABLE events (
  id          INTEGER PRIMARY KEY,
  type        TEXT NOT NULL,                  -- see 3.2
  title       TEXT NOT NULL,                  -- 'Proficiency C2 results'
  exam_name   TEXT,                           -- template variable {exam}
  teacher     TEXT,                           -- template variable {teacher}
  event_date  TEXT NOT NULL,
  notes       TEXT,
  created_by  TEXT NOT NULL,                  -- staff email from Access
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE event_participants (
  event_id    INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  student_id  INTEGER NOT NULL REFERENCES students(id),
  outcome     TEXT,                           -- informational only, NEVER used to filter (P1)
  PRIMARY KEY (event_id, student_id)
);

CREATE TABLE templates (
  id          INTEGER PRIMARY KEY,
  event_type  TEXT NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN ('initial','reminder')),
  name        TEXT NOT NULL,
  body        TEXT NOT NULL,                  -- with {variables}
  active      INTEGER NOT NULL DEFAULT 1,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE campaigns (
  id                    INTEGER PRIMARY KEY,
  event_id              INTEGER NOT NULL REFERENCES events(id),
  template_id           INTEGER NOT NULL REFERENCES templates(id),
  reminder_template_id  INTEGER REFERENCES templates(id),   -- NULL = no reminder
  reminder_after_hours  INTEGER NOT NULL DEFAULT 72,
  status                TEXT NOT NULL DEFAULT 'draft'
                        CHECK (status IN ('draft','approved','sending','paused','done','cancelled')),
  send_mode             TEXT NOT NULL,        -- snapshot of mode at approval: console|allowlist|live
  scheduled_at          TEXT,                 -- NULL = as soon as allowed
  approved_by           TEXT,
  approved_at           TEXT,
  created_at            TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE messages (
  id                   INTEGER PRIMARY KEY,
  campaign_id          INTEGER NOT NULL REFERENCES campaigns(id),
  guardian_id          INTEGER NOT NULL REFERENCES guardians(id),
  kind                 TEXT NOT NULL CHECK (kind IN ('initial','reminder')),
  body                 TEXT NOT NULL,          -- final rendered text (frozen at approval)
  encoding             TEXT NOT NULL,          -- 'GSM7' | 'UCS2'
  segments             INTEGER NOT NULL,
  token                TEXT NOT NULL UNIQUE,   -- 10 chars base62, shared by /r and /u
  status               TEXT NOT NULL
                       CHECK (status IN ('skipped','pending','queued','sending','sent',
                                         'delivered','failed','unknown','cancelled')),
  skip_reason          TEXT,                   -- see 5.2
  attempts             INTEGER NOT NULL DEFAULT 0,
  next_attempt_at      TEXT,
  claimed_at           TEXT,
  claim_id             TEXT,
  provider_message_id  TEXT,
  error                TEXT,
  queued_at            TEXT,
  sent_at              TEXT,
  delivered_at         TEXT,
  failed_at            TEXT,
  first_clicked_at     TEXT,
  click_count          INTEGER NOT NULL DEFAULT 0,
  created_at           TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (campaign_id, guardian_id, kind)        -- idempotency (P4)
);
CREATE INDEX idx_messages_queue    ON messages(status, next_attempt_at);
CREATE INDEX idx_messages_provider ON messages(provider_message_id);

CREATE TABLE clicks (
  id          INTEGER PRIMARY KEY,
  message_id  INTEGER NOT NULL REFERENCES messages(id),
  clicked_at  TEXT NOT NULL DEFAULT (datetime('now')),
  is_bot      INTEGER NOT NULL DEFAULT 0         -- link-preview crawlers
);

CREATE TABLE review_snapshots (
  id            INTEGER PRIMARY KEY,
  taken_at      TEXT NOT NULL,
  review_count  INTEGER NOT NULL,
  rating        REAL,
  source        TEXT NOT NULL CHECK (source IN ('manual','places_api'))
);

CREATE TABLE audit_log (
  id          INTEGER PRIMARY KEY,
  at          TEXT NOT NULL DEFAULT (datetime('now')),
  actor       TEXT NOT NULL,                     -- staff email or 'system'
  action      TEXT NOT NULL,                     -- 'campaign.approve', 'guardian.opt_out', ...
  entity      TEXT,
  entity_id   INTEGER,
  details     TEXT                               -- JSON
);
```

All timestamps are stored as **UTC ISO-8601**. All scheduling decisions are computed in **Europe/Athens**.

> Implementation note: the migrations use `strftime('%Y-%m-%dT%H:%M:%fZ','now')` instead of `datetime('now')` as the column default, so database defaults have exactly the same format as JavaScript's `Date.toISOString()` and string comparisons stay correct.

---

## 4. Message lifecycle

### 4.1 Campaign state machine

```mermaid
stateDiagram-v2
    [*] --> draft: create campaign
    draft --> draft: edit template / participants (messages regenerated)
    draft --> approved: Approve (preview confirmed)
    approved --> sending: scheduled_at reached
    sending --> paused: Pause
    paused --> sending: Resume
    sending --> done: no queued/sending messages left
    done --> sending: reminders planned / staff retry
    draft --> cancelled
    approved --> cancelled
    paused --> cancelled: remaining queued → cancelled
    done --> [*]
    cancelled --> [*]
```

### 4.2 Message state machine

```mermaid
stateDiagram-v2
    [*] --> skipped: rules reject (reason stored)
    [*] --> pending: rules accept (draft campaign)
    pending --> queued: campaign approved
    queued --> sending: claimed by sender tick
    sending --> sent: provider accepted (has provider id)
    sending --> queued: transient error and attempts < 3 (backoff)
    sending --> failed: permanent error or attempts ≥ 3
    sending --> unknown: claim stale > 10 min (crash mid-send)
    sent --> delivered: DLR delivered
    sent --> failed: DLR failed / undeliverable
    queued --> cancelled: campaign cancelled / guardian opted out
    pending --> cancelled
```

`unknown` is deliberate. If the worker crashed after the provider accepted the message but before we saved that, retrying automatically would risk a **double SMS**. Staff see these in the UI and choose whether to retry.

Clicks are not a status. They are recorded in `first_clicked_at`, `click_count` and `clicks`, because a message can be clicked whether its DLR arrived or not.

---

## 5. Core flows

### 5.1 Flow A: Create event → preview → approve

```mermaid
sequenceDiagram
    actor S as Staff
    participant W as Worker
    participant DB as D1

    S->>W: Create event (type, title, exam, date) + tick students
    W->>DB: INSERT events, event_participants
    S->>W: Create campaign (template, reminder template?, schedule)
    W->>DB: INSERT campaigns (draft)
    W->>W: Rules engine → one candidate per guardian
    W->>DB: INSERT messages (pending | skipped + reason)
    W-->>S: Preview page
    Note over S,W: N to send · M skipped (by reason) ·<br/>total segments · estimated cost ·<br/>3 rendered sample messages · send mode banner
    S->>W: Approve (type "SEND" to confirm if live & > 20 msgs)
    W->>DB: campaign → approved, messages pending → queued, audit_log
```

### 5.2 Rules engine (pure function, unit-tested)

Input: event participants, guardians, settings, now. Output: list of `{guardian, students[], decision, skip_reason?}`.

Order of checks, where the first failure wins:

| # | Check | Skip reason |
|---|---|---|
| 1 | Student is active | `inactive_student` (student removed from group) |
| 2 | Group students by guardian; siblings are merged into **one** message | (not a skip; names are joined: "Μαρία και Νίκο") |
| 3 | Phone is a valid E.164 mobile (Greek: `+3069` + 8 digits) | `invalid_phone` |
| 4 | `opted_out_at IS NULL` | `opted_out` |
| 5 | `consent_status = 'granted'` | `no_consent` |
| 6 | `last_asked_at` older than `cooldown_days` (default **180**) | `cooldown` |
| 7 | No message for this guardian in another non-cancelled campaign that is still active | `active_elsewhere` |
| 8 | Send mode `allowlist` → phone ∈ `TEST_ALLOWLIST` | `not_in_allowlist` |

`event_participants.outcome` is **never** an input, which enforces P1 in code.

The rules engine re-runs at **send time** for checks 4–6 as well, in case someone opted out between approval and sending.

### 5.3 Template rendering and segment counting

Variables:

| Variable | Example |
|---|---|
| `{parent_first_name}` | Ελένη |
| `{student_names}` | Μαρία · Μαρία και Νίκο |
| `{exam}` | Proficiency |
| `{teacher}` | κα Κατερίνα (from `events.teacher`) |
| `{school}` | (from settings, short name) |
| `{review_link}` | `https://yourschool.gr/r/aB3kP9xQ2m` |
| `{optout_link}` | `https://yourschool.gr/u/aB3kP9xQ2m` |

Encoding rules:
- If every character is in the **GSM-7** alphabet: 160 chars for 1 segment, **153** per segment when multi-part.
- Otherwise **UCS-2**: 70 chars for 1 segment, **67** per segment when multi-part. Greek lowercase forces UCS-2.
- Some characters (e.g. `€ [ ] { } ^ ~ \ |`) count as **2** in GSM-7.
- Emoji force UCS-2 and count as 2 UTF-16 units.

The template editor shows **live character count, encoding, segments and cost per message**. It warns at more than 2 segments, and validation **fails** if `{review_link}` is missing or the rendered text exceeds 4 segments.

Example (UCS-2, 144 chars → 3 segments):

```
Συγχαρητήρια στη Μαρία για το Proficiency! Μια κριτική σας θα μας βοηθούσε πολύ: yourschool.gr/r/aB3kP9xQ2m
Διαγραφή: yourschool.gr/u/aB3kP9xQ2m
```

> The provider may let a short opt-out instruction ("STOP στο 54xxx") replace the link and save characters. Choose once the provider is known.

### 5.4 Flow B: Sending (Cron, every minute)

This flow is the reason for the design: the Workers free plan caps the outgoing calls per invocation, so sending is done in **small batches per minute** rather than all at once.

```mermaid
sequenceDiagram
    participant C as Cron (* * * * *)
    participant W as Worker
    participant DB as D1
    participant P as SMS provider

    C->>W: scheduled()
    W->>W: Inside quiet window? (Athens 10:00–20:30, not Sunday by default)
    alt outside window
        W-->>C: exit
    end
    W->>DB: approved campaigns with scheduled_at ≤ now → sending
    W->>DB: stale 'sending' claims (> 10 min) → 'unknown'
    W->>DB: CLAIM batch (UPDATE … SET status='sending', claim_id=? … LIMIT BATCH_SIZE RETURNING *)
    W->>DB: re-check opt-out / consent for the claimed rows → cancel if needed
    alt provider supports bulk
        W->>P: 1 request with N messages
    else
        loop each message (≤ BATCH_SIZE)
            W->>P: POST send
        end
    end
    P-->>W: provider ids / errors
    W->>DB: sent (+provider_message_id, sent_at) | queued w/ backoff | failed
    W->>DB: guardians.last_asked_at = now (initial messages only)
    W->>DB: campaigns with nothing left → done
```

Batch claim (atomic in SQLite):

```sql
UPDATE messages
SET status = 'sending', claimed_at = :now, claim_id = :claim
WHERE id IN (
  SELECT m.id FROM messages m
  JOIN campaigns c ON c.id = m.campaign_id
  WHERE m.status = 'queued'
    AND c.status = 'sending'
    AND (m.next_attempt_at IS NULL OR m.next_attempt_at <= :now)
  ORDER BY m.id
  LIMIT :batch
)
RETURNING *;
```

Parameters (in `settings`):

| Setting | Default | Note |
|---|---|---|
| `batch_size` | 25 | Stays well under the per-invocation outgoing-call limit. 25/min = 1,500/hour. |
| `quiet_start` / `quiet_end` | 10:00 / 20:30 | Europe/Athens |
| `send_on_sunday` | false | |
| `max_attempts` | 3 | Backoff of 2, 10, then 30 minutes |
| `cooldown_days` | 180 | |
| `price_per_segment_eur` | (set from provider) | For cost estimates |

Error classification (done by the adapter):

| Class | Examples | Action |
|---|---|---|
| `transient` | timeout, 429, 5xx | Re-queue with backoff |
| `permanent` | invalid number, blocked, 4xx validation | `failed` |
| `fatal` | 401 bad API key, insufficient credit | `failed` for this message, **pause campaign**, banner in admin |

### 5.5 Flow C: Delivery reports (webhook)

```
POST /webhooks/sms/:secret
  1. Verify :secret (constant-time compare). Also verify an HMAC signature if the provider offers one.
  2. Parse the provider payload → { providerMessageId, status, errorCode? } via the adapter.
  3. UPDATE messages SET status = delivered|failed, delivered_at/failed_at
     WHERE provider_message_id = ? AND status IN ('sent','unknown')   -- monotonic, ignores duplicates
  4. 200 OK always (after parsing), so the provider doesn't retry forever.
```

Inbound SMS ("STOP" / "ΔΙΑΓΡΑΦΗ") arrives on the same endpoint if the provider supports inbound. The guardian is matched by phone → `opted_out_at = now`, queued messages are cancelled, and the action is written to `audit_log`.

### 5.6 Flow D: Click → Google

```
GET /r/:token
  1. Look up message by token (404 page with the school's name if not found).
  2. Detect link-preview bots (WhatsApp/Viber/Facebook/iMessage preview user agents) → is_bot = 1.
  3. INSERT clicks; if !is_bot: click_count++, first_clicked_at = COALESCE(first_clicked_at, now).
  4. 302 → https://search.google.com/local/writereview?placeid={PLACE_ID}
```

The click is recorded with `ctx.waitUntil()` so the redirect is never slowed down. No IP address is stored, for data minimisation.

### 5.7 Flow E: Reminder planner (Cron, daily 09:30 Athens)

```
For each campaign in sending|done with reminder_template_id:
  For each initial message where
      status IN ('sent','delivered')
      AND first_clicked_at IS NULL
      AND sent_at <= now - reminder_after_hours
      AND no reminder exists for (campaign, guardian)
      AND guardian not opted out
  → INSERT reminder message (status = 'queued')
```

If the campaign is `done`, the planner moves it back to `sending` (and the minute sender marks it `done` again when the reminders are out), because the batch claim only picks messages of `sending` campaigns. A staff "retry failed/unknown" reopens a `done` campaign the same way.

The minute sender then sends it like any other message. The UNIQUE key `(campaign_id, guardian_id, kind)` makes it impossible to send **more than one reminder**.

### 5.8 Flow F: Opt-out

```
GET  /u/:token  → page: "Do you want to stop receiving messages from {school}?" [Yes]
POST /u/:token  → guardians.opted_out_at = now; cancel queued; audit_log; "Done" page
```

POST is required (not GET) so link-preview bots cannot unsubscribe people by accident.

### 5.9 Flow G: CSV import

Columns: `student_full_name, student_first_name, level, guardian_full_name, guardian_first_name, guardian_phone, consent (yes/no), consent_source`

1. Upload → parse → **dry-run report** (rows to create / update / reject with reasons).
2. Phones are normalised: `6912345678`, `0030 691…` and `+30 691…` all become `+306912345678`. Anything that isn't a Greek mobile is rejected.
3. Upsert guardians by `phone_e164`, then upsert students by `(full_name, guardian_id)`.
4. `consent = yes` → `granted`. Anything else → `unknown`, and that guardian **will not** receive messages.
5. Confirm → write → `audit_log`.

---

## 6. SMS provider adapter

```ts
export interface OutboundSms {
  messageId: number;          // our id
  to: string;                 // E.164
  from: string;               // sender id, ≤ 11 chars
  text: string;
}

export type SendResult =
  | { messageId: number; ok: true;  providerMessageId: string }
  | { messageId: number; ok: false; errorClass: 'transient' | 'permanent' | 'fatal'; error: string };

export interface DeliveryReport {
  providerMessageId: string;
  status: 'delivered' | 'failed';
  error?: string;
}

export interface SmsProvider {
  readonly name: string;
  readonly supportsBulk: boolean;
  send(batch: OutboundSms[]): Promise<SendResult[]>;
  parseWebhook(req: Request): Promise<{ reports: DeliveryReport[]; inbound: { from: string; text: string }[] }>;
}
```

Implementations:

| Provider | Use |
|---|---|
| `ConsoleProvider` | **Test mode.** Writes to the log, marks the message `sent` with a fake id, and can simulate DLRs/failures. Makes no network calls. |
| `RouteeProvider` / `ApifonProvider` / `YubotoProvider` / `TwilioProvider` | Real sending. **Only the chosen one is implemented** in v1. |

Selection comes from env `SMS_PROVIDER`. Secrets are `SMS_API_KEY` (and `SMS_API_SECRET` if needed) and `WEBHOOK_SECRET`.

### 6.1 Send modes (P7)

| Mode | Provider | Who receives | Use |
|---|---|---|---|
| `console` | ConsoleProvider | Nobody (log only) | Local development, demos |
| `allowlist` | Real | Only numbers in `TEST_ALLOWLIST` (others are `skipped: not_in_allowlist`) | First real tests with your phone and colleagues' phones |
| `live` | Real | Everyone allowed by the rules | Production |

The current mode is shown as a **coloured banner** on every admin page: grey for console, orange for allowlist, red for live. The mode is snapshotted on the campaign at approval time. If the environment's mode later differs from a campaign's snapshot, the sender pauses that campaign instead of sending (a campaign approved as a console test must never go out live).

---

## 7. Admin UI (server-rendered, mobile friendly)

| Screen | Contents |
|---|---|
| **Dashboard** | Messages this month, delivery rate, click rate, Google review count trend (snapshots), alerts (fatal provider errors, `unknown` messages, low credit) |
| **Events** | List of events. "New event" → type, title, exam, date → tick students (filter by level/class, select all) |
| **Campaign (preview)** | Counts by decision and skip reason, 3 sample rendered messages, segments, cost estimate, schedule, reminder toggle, **Approve** |
| **Campaign (live)** | Progress bar, table of messages (status, sent, delivered, clicked), Pause / Resume / Cancel, Retry failed/unknown |
| **Contacts** | Guardians and students, search, edit consent, manual opt-out, CSV import |
| **Templates** | Editor with live variable preview and segment counter |
| **Reviews** | Manual entry of the current Google review count and rating (one field, about 10 seconds a week) |
| **Settings** | School name, sender ID, Place ID, quiet hours, cooldown, batch size, price per segment, send mode (read-only, from env) |
| **Export** | CSV download of all tables (backup and portability) |

Interactivity uses plain HTML forms plus a few lines of JS (or htmx). There is no SPA framework and no build-heavy frontend.

---

## 8. Measuring results

| Metric | Source | Note |
|---|---|---|
| Sent / delivered / failed | `messages` | Per campaign and overall |
| Click-through rate | `first_clicked_at` (bots excluded) | The main leading indicator |
| Reviews gained | `review_snapshots` | Google does **not** say who left a review, so reviews are attributed by time window: review count before vs ~14 days after a campaign |
| Cost per click / per review | segments × price | Shown per campaign |

Optional later step: an automatic daily snapshot using the **Google Places API** (`userRatingCount`). It needs a Google Cloud key and may cost money beyond the free tier. Manual entry is fine for v1.

---

## 9. Security and privacy

| Area | Measure |
|---|---|
| Admin access | Cloudflare Access (email OTP or Google login) on `/admin/*` and `/api/*`. The Worker also **validates the `Cf-Access-Jwt-Assertion` JWT** so a misconfigured route can't expose data. |
| Public routes | Only `/r`, `/u`, `/webhooks`, `/health`. They reveal nothing but the school name. |
| Tokens | 10 chars, base62, from `crypto.getRandomValues` (≈ 59 bits). Not guessable or enumerable. |
| Webhook | Secret in the path, compared in constant time, plus provider HMAC when available |
| Secrets | `wrangler secret put` only. Never in code or `wrangler.toml`. |
| CSRF | Same-origin check plus a per-form token on admin POSTs |
| Data location | D1 created with **EU jurisdiction** |
| Minimisation | Store only names, level, and the parent's phone. No IPs, no exam grades needed (`outcome` optional). |
| Retention | Weekly cron deletes `clicks` older than 24 months and anonymises old `messages.body` |
| Consent | `consent_status`, `consent_at`, `consent_source` per guardian. Messages only go to `granted`. |
| Right to erasure | "Delete guardian" removes the guardian and students and anonymises messages |
| Contracts | Accept Cloudflare's DPA and the SMS provider's DPA |
| Audit | Every approve, send, cancel, opt-out, import and delete is written to `audit_log` |

---

## 10. Cloudflare limits and how the design respects them

> Check current limits at developers.cloudflare.com, since they change.

| Limit (free plan) | Impact | Design response |
|---|---|---|
| Outgoing calls (subrequests) per invocation | Can't send hundreds of SMS in one request | Batch of 25 per cron minute, or the provider's bulk API |
| CPU time per invocation | Heavy work could be cut off | Work is tiny. Waiting on `fetch` doesn't count as CPU. |
| Requests per day | Clicks and admin use | Far below the limit at school scale |
| D1 rows read/written per day, storage | | Indexed queries. Tiny dataset (thousands of rows). |
| Number of Cron Triggers | | 3 used: every minute, daily, weekly |
| D1 point-in-time restore window | Limited history | Monthly CSV export + `wrangler d1 export` |

The paid Workers plan ($5/month) removes almost all of these limits if they're ever needed. No code change is required.

---

## 11. Project structure

```
reviews-automation/
├── docs/
│   └── ARCHITECTURE.md
├── migrations/                     # D1 migrations (wrangler d1 migrations)
│   ├── 0001_init.sql
│   └── 0002_seed_templates.sql
├── src/
│   ├── index.ts                    # Hono app + fetch/scheduled handlers
│   ├── env.ts                      # Env bindings & secrets types
│   ├── config.ts                   # event types, defaults
│   ├── routes/
│   │   ├── admin/                  # dashboard, events, campaigns, contacts, templates, settings
│   │   ├── public.ts               # /r/:token, /u/:token, /health
│   │   └── webhooks.ts             # /webhooks/sms/:secret
│   ├── domain/                     # PURE logic, no I/O → easy to unit-test
│   │   ├── rules.ts                # eligibility & skip reasons
│   │   ├── render.ts               # template variables
│   │   ├── segments.ts             # GSM-7 / UCS-2 counting
│   │   ├── phone.ts                # E.164 normalisation
│   │   ├── schedule.ts             # quiet hours (Europe/Athens), backoff
│   │   └── tokens.ts
│   ├── services/                   # orchestration with D1
│   │   ├── campaigns.ts            # create, preview, approve, cancel
│   │   ├── sender.ts               # claim batch + send + persist
│   │   ├── reminders.ts
│   │   ├── importer.ts
│   │   └── stats.ts
│   ├── sms/
│   │   ├── provider.ts             # interface
│   │   ├── console.ts
│   │   └── <chosen-provider>.ts
│   ├── auth/access.ts              # Cloudflare Access JWT verification
│   ├── db/queries.ts               # typed SQL helpers
│   └── views/                      # Hono JSX templates
├── test/
│   ├── domain/*.test.ts            # rules, segments, phone, schedule
│   └── integration/*.test.ts       # Workers runtime + local D1
├── wrangler.toml
├── package.json
└── tsconfig.json
```

The boundary that matters: `domain/` is pure and never touches D1 or `fetch`. That keeps the important rules (who gets a message, how many segments, when) fully testable. It also keeps them portable if the code ever moves away from Cloudflare.

---

## 12. Environments and configuration

| | Local | Production |
|---|---|---|
| Run | `wrangler dev` | `wrangler deploy` |
| DB | Local D1 (SQLite file) | D1 (EU) |
| Auth | Bypassed by `DEV_AUTH_EMAIL` (local only, refuses to start if deployed) | Cloudflare Access |
| `SEND_MODE` | `console` | `allowlist`, then `live` |
| Cron | Triggered manually via `/__scheduled` | Real |

`wrangler.toml` (sketch):

```toml
name = "reviews-automation"
main = "src/index.ts"
compatibility_date = "2026-12-01"

[[d1_databases]]
binding = "DB"
database_name = "reviews"
database_id = "<id>"

[triggers]
crons = ["* * * * *", "30 7 * * *", "0 3 * * 1"]   # UTC: sender, reminders (~09:30 Athens), maintenance

[vars]
SEND_MODE = "allowlist"
SMS_PROVIDER = "console"
TEST_ALLOWLIST = "+3069XXXXXXXX"
PUBLIC_BASE_URL = "https://yourschool.gr"
# secrets: SMS_API_KEY, SMS_API_SECRET, WEBHOOK_SECRET, ACCESS_AUD
```

> Athens is UTC+2 in winter and UTC+3 in summer. Cron runs in UTC, so the **reminder job** may run at 09:30 or 10:30 local time. That doesn't matter, because the **quiet-hours check** is done in code with Europe/Athens.

---

## 13. Testing strategy

| Level | What | Tool |
|---|---|---|
| Unit | `rules`, `segments`, `phone`, `schedule`, `render`. Every skip reason, sibling merging, GSM-7 vs UCS-2 edge cases, DST boundaries. | Vitest |
| Integration | Full flows in the Workers runtime with local D1: import → event → preview → approve → cron tick → webhook → click → reminder. Idempotency: two concurrent ticks never double-send. | Vitest + `@cloudflare/vitest-plugin` (the renamed `@cloudflare/vitest-pool-workers`) |
| Manual (console) | Click through the admin UI with seed data | `wrangler dev` |
| Manual (allowlist) | Real SMS to 2–3 staff phones: Greek characters render, the link opens Google, DLR arrives, opt-out works | Production deploy in `allowlist` mode |

**Go-live checklist:** Place ID verified by opening the link · sender ID approved · provider credit topped up · webhook URL set in the provider · Access policy tested from an outside account · CSV export works · one allowlist campaign completed end-to-end.

---

## 14. Cost

| Item | Cost |
|---|---|
| Cloudflare Workers + D1 + Access | €0 (free plan) |
| Domain | ~€10/year (use your existing one if you have it) |
| SMS | segments × provider price, **the main cost** |
| Example | 150 families × 2 segments + ~60 reminders × 2 segments ≈ **420 segments per event** |

---

## 15. Delivery plan

| Phase | Scope | Exit criterion |
|---|---|---|
| **0. Skeleton** | Repo setup, Hono, D1 migrations, Access check, `/health`, deploy | "Hello" page behind Access |
| **1. Test mode** | Contacts + CSV import, events, templates, rules engine, preview/approve, minute sender with `ConsoleProvider`, `/r` and `/u` | Full flow works locally with zero SMS |
| **2. Real SMS (allowlist)** | Real provider adapter, webhook/DLR, error classes, pause on fatal | Real SMS received on staff phones, DLR recorded |
| **3. Live** | Reminders, cooldown, dashboard and stats, review snapshots, export, retention job | First real campaign after an exam |
| **4. Later** | Viber channel, A/B testing templates, Places API snapshots, multiple guardians per student | Based on results |

---

## 16. Open decisions

| # | Decision | Default if not decided |
|---|---|---|
| D1 | SMS provider (Routee / Apifon / Yuboto / Twilio) | Build with `ConsoleProvider`; choose before Phase 2 |
| D2 | Sender ID text (≤ 11 chars) | Short school name |
| D3 | Domain for links | `*.workers.dev` for testing only; own domain before live |
| D4 | Opt-out method: link vs "STOP" reply | Link (works with any provider) |
| D5 | Existing source of student data (Excel / software) | CSV import |
| D6 | Consent: is it collected today? | Must be confirmed before `live` |
| D7 | Greek vs Greeklish templates | Greek (more personal); A/B test later |
| D8 | Two guardians per student | One primary guardian in v1 |
