# Donna App API

One backend for every client's Donna App and for Donna HQ. It's served by the same Railway service as HQ, under `/api`.
It has no dependencies and needs Node 20 or newer. Run the tests with `npm test`.

## Access
| Who | How | Can reach |
|---|---|---|
| Donna HQ (admin) | `Authorization: Bearer $DONNA_ADMIN_TOKEN`, or the HQ login cookie | everything, every business |
| A business's app | `Authorization: Bearer dk_...` (from `POST /api/admin/businesses`, shown once) | only `/api/b/<its id>/...` |
| Website forms | none (rate limited, honeypot field `website_url`) | `/api/public/<biz>/lead`, `/api/public/<biz>/apply/<job>` |
| Webhooks | the provider's signature, checked against that business's keys | `/api/hooks/...` |

## Features: each is a switch per business, and an off feature shows as an upsell
receptionist, crm, followups, campaigns, reviews, orders, social, ads, recruiting, outbound.
HQ switches them with `PATCH /api/b/<biz> {features:{...}}`. Owners can ask for one with `POST /api/b/<biz>/upsell-requests`.

## Endpoints (all under /api)
- **HQ**
  - `GET /admin/hq`: every client with plan, MRR, minutes, cost, margin and alerts.
  - `GET|POST /admin/businesses`
  - `POST /admin/businesses/<biz>/tokens`, `POST /admin/tokens/revoke`
  - `GET /admin/health`, `POST /admin/tick`
- **Business**
  - `GET /me`
  - `GET|PATCH /b/<biz>`: settings, hours, booking mode (`internal`, `calcom`, `setmore` or `link`), pipeline.
  - `GET /b/<biz>/integrations`, `PUT /b/<biz>/integrations/<name> {config, secrets}`: keys are sealed with `DONNA_APP_KEY` and never returned.
- **CRM**
  - `GET|POST /b/<biz>/contacts` (`?q=`, `?stage=`, `?tag=`)
  - `GET|PATCH|DELETE /b/<biz>/contacts/<id>`: DELETE is a privacy erase.
  - `/contacts/<id>/memory`, `/contacts/import`, `/pipeline`, `/notes`, `/tasks`, `/activity`
- **Texts**
  - `GET /b/<biz>/conversations`
  - `GET|POST /b/<biz>/conversations/<contactId>`
  - `/templates`
- **Bookings**
  - `GET /b/<biz>/slots`
  - `GET|POST /b/<biz>/appointments`, `PATCH /b/<biz>/appointments/<id>`: status is completed, no_show or cancelled, or reschedule via `start`.
- **Receptionist**
  - `GET|PATCH /b/<biz>/receptionist`: on/off, transfer number, `transfer_when`, knowledge, greeting.
  - `GET /b/<biz>/calls[/<id>]`, `POST /b/<biz>/contacts/<id>/call`: AI call, warm leads only.
- **Orders**: `GET|POST /b/<biz>/menu`, `GET|POST /b/<biz>/orders`, `PATCH /b/<biz>/orders/<id>`. Status can be preparing, ready, picked_up or cancelled.
- **Automations**
  - `GET /b/<biz>/automations`, `PATCH /b/<biz>/automations/<recipe>`: recipes are speed_to_lead, missed_call, review_request and no_show.
  - `/sequences`, `/sequences/<id>/enroll`, `/campaigns`, `/campaigns/<id>/send`, `/jobs`
- **Social**: `GET|PATCH /b/<biz>/social`: auto-reply on/off. `POST /b/<biz>/social/<contactId>/reply`.
- **Ads**: `GET /b/<biz>/ads/report?from&to`, `POST /b/<biz>/ads/sync`, `POST /b/<biz>/ads/manual`.
- **Recruiting**: `/b/<biz>/jobs-posts`, `/b/<biz>/applicants`, `/b/<biz>/recruiting/stats`.
- **Billing**
  - `GET|PUT /admin/businesses/<biz>/plan`: a per-minute price at or below cost is refused.
  - `POST /admin/businesses/<biz>/invoices`, `POST /admin/businesses/<biz>/card-setup`
  - `GET|PATCH /admin/invoices`, `GET /b/<biz>/billing`
- **AI**
  - `POST /b/<biz>/ask`: Ask Donna, answered only from the business's data.
  - `POST /b/<biz>/contacts/<id>/draft-reply`
  - `GET|PATCH /b/<biz>/ai-settings`: SMS auto-reply, off by default.

## Webhooks to point the providers at
| Provider | URL |
|---|---|
| Twilio (incoming texts) | `https://<host>/api/hooks/twilio/<biz>/sms` |
| Retell (call events) | `https://<host>/api/hooks/retell/<biz>` |
| Retell (inbound call webhook) | `https://<host>/api/hooks/retell/<biz>/inbound` |
| Retell (custom functions) | `https://<host>/api/hooks/retell/<biz>/fn/<name>` |
| Meta (one app for every page) | `https://<host>/api/hooks/meta`, or per business `https://<host>/api/hooks/meta/<biz>` |
| Stripe | `https://<host>/api/hooks/stripe` |

Retell custom functions are: `check_availability`, `book_appointment`, `send_booking_link`, `take_order`, `take_message`, `transfer_check`, `lookup_caller`.

## Environment
| Variable | Purpose |
|---|---|
| `DONNA_ADMIN_TOKEN` | HQ / Jarvis API access |
| `DONNA_APP_KEY` | 32 random bytes, base64. Seals integration keys. Without it, keys are refused. |
| `DONNA_SUPABASE_URL` + `DONNA_SUPABASE_KEY` | Real database (table from `db/donna_app_v1.sql`). Without them, data lives in a file in the container's temp folder (demo mode, wiped on redeploy). |
| `PUBLIC_URL` | Used for Twilio signature checks |
| `TWILIO_*`, `RETELL_*`, `CALCOM_API_KEY`, `STRIPE_*`, `ANTHROPIC_API_KEY`, `META_APP_SECRET`, `META_VERIFY_TOKEN`, `RESEND_API_KEY`, `MAIL_FROM` | Donna's platform accounts. A business's own keys override them. |
| `DONNA_COST_PER_MIN_CENTS` | Default 14 |

## Rules built in
- **Texts (CASL)**
  - Marketing texts need express consent, or implied consent that hasn't expired (6 months from an inquiry, 2 years from a purchase).
  - They also need the business's mailing address and "Reply STOP".
  - STOP opts the person out everywhere.
- **AI calls** only go to people who contacted the business. There are no cold lists.
- **Privacy:** deleting a contact erases their notes, messages and timeline.
- **Billing:** nothing charges a card by itself. Invoices get a Stripe payment link, and Stripe confirms payment. Overdue invoices are flagged, never auto-cancelled.

## Donna office (the part that runs itself), owner only, under /api/admin/office
- **Agents:**
  - scout: finds prospects with web search.
  - qualifier: opens their site, confirms a published email, scores fit.
  - writer: first email, plus follow-ups 3 and 8 days later, and offers.
  - onboarding: a prospect moved to Won gets a client app, plan, checklist and a welcome email with an access code.
  - manager: weekly client reports, health alerts, upsell ideas.
  - billing: overdue reminders.
  - briefing: the morning brief.
  - Each agent runs on its own schedule and can be run on demand: `POST /admin/office/run/<agent>`.
- **Approvals:** every outside email waits in `/admin/office/approvals`. Decide with `POST /admin/office/approvals/<id>/decide {approve, subject, body, feedback}`.
  - Edits and reasons become lessons in the brain.
  - The mailing address and unsubscribe link are added automatically. Sending is refused if no address is set.
- **Trust:** `/admin/office/trust`. After 20 approvals in a row with no edits, and at least 90% clean over the last 30, Donna asks to send that kind on her own.
  - Only the owner can switch automatic sending on (`PATCH /admin/office/settings {sending:{mode:'auto',auto_kinds:[...]}}`).
  - A daily limit applies.
- **Brain:** `/admin/office/brain` (rules, facts, preferences, lessons). Entries are archived, never deleted.
  - Chat at `/admin/office/chat`. "rule: ..." or "remember: ..." saves to the brain.
- **Budget:** a daily AI cap in settings. 0 means no cap. Agents stop at the cap.
- **Screens:**
  - `/hq` is Donna HQ, the owner app: Today, Approve, Prospects, Clients, Donna. The earlier screen is at `/hq/classic`.
  - `/app` is each client's own app, opened with their access code.

## Autopilot (api/modules/autopilot.js)
- Chat that acts: POST /admin/office/chat {message, from?: "jarvis"} -> Donna answers and runs actions from a fixed list
  (find_prospects, run_agent, pause/resume emails|prospecting|content|all, set_stage, draft_offer, make_video, remember,
  set_budget, add_target). Emails and posts still wait in Approve.
- Memory: BM25 recall with stemming (api/recall.js), pinned rules first; weekly "reflect" agent writes a summary into the brain.
- Pings: every alert goes to the HQ inbox; urgent ones (hot reply, booking, inquiry, breakage) go to Telegram
  (TELEGRAM_BOT_TOKEN + DONNA_OWNER_CHAT_ID), bundled, max 6/hour, only urgent 22:00-07:00. POST /admin/notify/test.
- Replies: POST /hooks/inbound-email/:INBOUND_EMAIL_SECRET with {from, subject, text} (also Resend inbound, Postmark,
  Mailgun shapes). Stops follow-ups, classifies, drafts an answer with the booking link (reply_email approval), unsubscribes.
- Bookings: POST /hooks/calcom (X-Cal-Signature-256 = HMAC-SHA256 of the body with CALCOM_WEBHOOK_SECRET) -> Demo booked.
- Health (hourly, retries stuck videos), backup (daily gzip JSON to media, 14 kept: GET /admin/office/backups[/:id]).
- Weekly proposals: inbox kind "proposal"; POST /admin/office/inbox/:id/apply applies a rule or an allowed setting.
- Report: GET /admin/office/report; POST /admin/office/report/claim (first=true once a day, for Jarvis).
- No-code config: office settings prompts.{job}, ai.model, booking.link; studio content.engine_overrides, content.fallbacks.
- Video engines fall back automatically (not connected, or failed twice): heygen -> omnihuman -> hero_veo -> hf_speak, etc.

## Backlog (owner decisions)
- Premium clients only: their app lets them change the colour palette. Same theme and design, different colours. Not now (owner, Dec 8).
- 24/7 client support line (Help chat in the client app + email/text; phone later): diagnose + safe self-fixes, code fixes via Jarvis with owner approval. Proposed Dec 8, waiting for green light.
