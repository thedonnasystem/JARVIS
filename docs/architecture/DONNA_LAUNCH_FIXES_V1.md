# Donna launch fixes v1 (production-readiness audit, Nov 28 2026)

These are the 4 blockers the independent audit found before commercial launch. Each one is fixed and tested.

| # | Risk | Fix | Evidence |
|---|---|---|---|
| 1 | **Double send.** With sending on (`hq_mail.live()`, mode not `dry_run`), the bot sends every approved email itself. But the Approve reply still said "Send this from your business email… /sent", with a second footer, so the prospect could get it twice. | `apply_decision`: when `hq_mail.configured()` and `live()` are both true, the reply says "sends automatically… Don't send it yourself", with no body and no `/sent`. The manual text stays only when the bot can't send. | `test_hq_commands.test_approved_draft_with_auto_sending_on_is_never_also_sent_by_hand` |
| 2 | **Lost unsubscribe** (CASL). A Donna email could go out while nobody read the replies. An unsubscribe from an address with no matching lead was dropped. "STOP" and "remove" weren't recognised. | (a) `hq_mail.deliver_approved` holds every Donna email until `DONNA_REPLIES=1` and `MAIL_REPLY_TO` are set (it stays approved, nothing is lost), and the Approve reply says it is held. (b) Migration `20261218`: an unsubscribe from an unknown address is suppressed in `contact_suppressions`, recorded and audited, and the owner gets an alert. (c) More unsubscribe wording is recognised, including a reply that is only "stop" or "remove". | `test_hq_mail.test_donna_email_is_held_until_unsubscribes_can_be_read`, `test_hq_donna_replies` (patterns, unmatched alert), `sqltests/donna_unsubscribe_hardening_check.sql` U1–U4 |
| 3 | **Client callers as Donna leads.** Without `DONNA_AGENT_IDS`, the call sync pulled every call on the owner's Retell account, including the paying clients' agents. | No call sync without `DONNA_AGENT_IDS`. Client agents (`donna_client_agents`) are always excluded, even if listed by mistake. `/donna setup` shows the row. | `test_hq_donna_revenue.test_retell_mapping_and_filters`, sync tests |
| 4 | **Lead data to free AI.** Engine tasks with attached lead rows or outbox drafts were labelled `owner_mission`, so with `JARVIS_OPEN_BRAIN=1` and the owner's free switch on, they could reach free providers. | `hq_open_brain.engine_task` adds a `lead_data` source when leads or drafts are attached. `hq_llm` then routes the task as client data: self-hosted model only, or refused. | `test_open_brain.test_engine_tasks_with_attached_leads_or_drafts_are_lead_data` |

**Production order:** all 19 pending migrations were applied in the order the release workflow uses, after the lockdown already in production. The ACL manifest matches, and the Donna sqltests pass.

**Rollback:** run `ops/rollback_donna_unsubscribe_hardening.sql` first; suppressions are kept, since an opt-out is never undone. Then revert the commit.

**Still open, as launch conditions in the audit report:**
- the live smoke tests (Retell, Cal.com, Netlify, Resend, Stripe);
- consent expiry (6-month implied consent; due before May 2027);
- the "no solicitation" scan for prospects (keep `DONNA_PROSPECTING` off until then);
- HST on payment links;
- a Retell spending limit.
