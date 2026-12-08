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
