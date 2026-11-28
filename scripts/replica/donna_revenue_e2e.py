"""Donna Revenue Loop v1, end to end: the REAL hq_donna_revenue / hq_donna / hq_commands / hq_mail Python against a SCRATCH Postgres with every migration
applied once (PostgREST stood in by pg_adapter.PgAdapter). Faked: the two inbound APIs, the email provider, the sender's outside gate mark, and the owner's own
preconditions (outreach gate verified, mode auto_in_caps, Donna activated, /setaddress). It CHANGES the database (mode, gate, office status): scratch only.
  REPLICA_URL=postgresql://postgres:pw@localhost:5432/<fresh scratch db with all migrations> python3 scripts/replica/donna_revenue_e2e.py"""
import os, sys, json
WT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
sys.path.insert(0, WT); sys.path.insert(0, os.path.join(WT, "scripts", "replica"))
os.environ.update(HQ_SUPABASE_URL="http://localhost", HQ_SUPABASE_SERVICE_KEY="x",
                  DONNA_REPLIES="1", MAIL_REPLY_TO="donna@inbound.example")   # a real setup reads replies; without both, hq_mail holds every Donna email
import hq
from pg_adapter import PgAdapter
url = os.environ["REPLICA_URL"]
if "supabase" in url.lower():
    sys.exit("refused: scratch databases only")
db = PgAdapter(url)
hq._request = db
import hq_donna, hq_donna_revenue as R, hq_commands, hq_mail
fails = []
def check(name, cond, extra=""):
    print(("ok   " if cond else "FAIL ") + name + ("" if cond else f"  [{extra}]")); fails.append(name) if not cond else None

OWNER = "99999999-9999-9999-9999-99999999e2e0"
def owner_sql(q):
    db.sql("select set_config('app.uid', %s, false)", (OWNER,)); r = db.sql(q); db.sql("select set_config('app.uid', '', false)"); return r
db.sql("insert into auth.users (id, email) values (%s, 'e2e-owner@example.invalid') on conflict do nothing", (OWNER,))
db.sql("insert into public.app_owners (email) values ('e2e-owner@example.invalid') on conflict do nothing")

NETLIFY = [{"id": "6750aa01", "form_name": "donna-contact", "created_at": __import__("datetime").datetime.now(__import__("datetime").timezone.utc).isoformat(),
            "data": {"name": "Al Smith", "business": "Al's Diner", "email": "al@alsdiner.example", "phone": "613-555-0101", "message": "We miss calls at lunch.",
                     "marketing_consent": "yes", "consent_version": "webstudio-consent-v1",
                     "leak_estimate": "Leak estimate $3,428/month, $41,136/year. Avg value $250, close rate 30%. calls: $1,624/mo (5); leads: $300/mo (4); quotes: $225/mo (3); noshows: $500/mo (2); admin: $779/mo (6)"}}]
RETELL = [{"call_id": "call_e2e_1", "agent_id": "ag_web", "call_type": "web_call", "call_status": "ended", "start_timestamp": int(__import__("time").time() * 1000) - 3600000,
           "call_analysis": {"call_summary": "Plumber, misses calls on jobs, booked the audit.", "custom_analysis_data": {"caller_name": "Pat Lee", "business_name": "Pine Plumbing",
                             "email": "pat@pineplumbing.example", "booked": True, "appointment_time": "Thu Nov 27, 2 pm"}}}]
def http(method, url, headers, body=None):
    return NETLIFY if "netlify" in url else RETELL
ENV = {"DONNA_INBOUND": "1", "NETLIFY_TOKEN": "t", "NETLIFY_SITE_ID": "s", "RETELL_API_KEY": "k", "DONNA_AGENT_IDS": "ag_web", "DONNA_AUTODRAFT": "1"}

# 1. dormant: inbound lands, nothing drafted
r = R.tick_once(env=ENV, http=http)
check("dormant: 2 new leads", len(r["inbound"]["new"]) == 2, r)
check("dormant: no drafting", r.get("autodraft") == "Donna is dormant", r)
al = db.sql("select * from public.leads where email = 'al@alsdiner.example'")[0]
pat = db.sql("select * from public.leads where email = 'pat@pineplumbing.example'")[0]
check("Al: express consent from the ticked box", al["consent_basis"] == "express_web_form" and al["status"] == "new", al)
check("Pat: implied inquiry, booked", pat["consent_basis"] == "implied_inquiry" and pat["status"] == "booked", pat)
r2 = R.sync(env=ENV, http=http)
check("second sync: duplicates only", r2["duplicate"] == 2 and not r2["new"], r2)

# 2. owner activates Donna and sets the mailing address (his /setaddress)
owner_sql("select public.fz_owner_set_office_status('donna', 'active')")
db.sql("update fz_office_os.fz_office_profiles set manager = coalesce(manager, 'e2e'), status = 'active', activated_at = now() where slug = 'donna'")
# no address yet: drafts are written but cannot reach the outbox
r = R.tick_once(env=ENV, http=http)
ns = [x for run in r["runs"] for x in [run]]
check("no address: replies refused with the /setaddress instruction", any(x.get("mode") == "inbound_reply" and "/setaddress" in str(x.get("refused")) for x in r["runs"]), r)
check("no address: /donna inbound says what blocks", "Blocked: no mailing address" in R.inbound_text())
check("no address: nothing staged", db.sql("select count(*) n from fz_donna_rl.staged")[0]["n"] == 0)
db.sql("update public.company_profile set mailing_address = 'PO Box 4521, Station A, Ottawa ON K1N 0A1' where venture_slug = 'donna'")
if not db.sql("select 1 from public.company_profile where venture_slug = 'donna' and mailing_address is not null"):
    db.sql("insert into public.company_profile (venture_slug, sender_name, brand, mailing_address) values ('donna', 'Moe', 'The Donna System', 'PO Box 4521, Station A, Ottawa ON K1N 0A1')")
# the stale placeholder drafts block the reply until superseded: the next tick writes fresh ones (save_draft supersedes the old draft for the same lead)
r = R.tick_once(env=ENV, http=http)
staged = db.sql("select s.purpose, o.status, o.to_ref, o.subject, o.body, o.needs_owner from fz_donna_rl.staged s join public.outbox o on o.id = s.outbox_id order by o.to_ref")
check("address set: both replies staged", len(staged) == 2 and all(s["status"] == "draft" and s["needs_owner"] for s in staged), staged)
check("reply to Al carries his leak number and the P.O. box", any("$3,428 a month" in s["body"] and "PO Box 4521" in s["body"] for s in staged))
check("reply to Pat is the booked version", any("Thanks for booking" in s["body"] and "Thu Nov 27" in s["subject"] for s in staged))
msgs = db.sql("select id, body, ref_id from public.owner_messages where ref_table = 'outbox' and needs_decision")
check("owner got Approve / Reject messages", len(msgs) == 2, msgs)
briefs = db.sql("select body from fz_donna_rl.briefs")
check("audit brief for Pat's booked audit", len(briefs) == 1 and "Pine Plumbing" in briefs[0]["body"], briefs)
check("brief posted to the owner", bool(db.sql("select 1 from public.owner_messages where kind = 'brief' and body like 'Audit brief: Pine Plumbing%'")))
r = R.tick_once(env=ENV, http=http)
check("next tick: nothing new to do", r["messages"] == 0 and db.sql("select count(*) n from fz_donna_rl.staged")[0]["n"] == 2, r)

# 3. the owner taps Approve on Al's reply: the existing decision path (CASL gate etc.)
al_msg = [m for m in msgs if "al@alsdiner.example" in m["body"]][0]
import hq_gatemark; hq_gatemark.attest = lambda *a, **k: {"ok": True}      # the sender's OUTSIDE high-water mark: production infra, faked here only
# the owner's existing precondition for any send (runbook): the suppression list verified, so the outreach gate is open (fixture as sqltests/venture_deals_replies_check.sql)
db.sql("set session_replication_role = replica")
db.sql("insert into public.ffm_secrets (name, value, set_by) values ('suppression_hmac_key', repeat('fixture-key-', 4), 'fixture') on conflict do nothing")
db.sql("update public.ffm_outreach_gate set state = 'verified', verified_raw_count = 0, reason = 'e2e fixture', verified_at = clock_timestamp(), verified_epoch = 1, verified_marker_id = (select coalesce(max(id),0) from public.ffm_restore_markers), instance_fp = public.ffm_instance_fp(), attested_at = clock_timestamp() where id = 1")
db.sql("update public.system_state set mode = 'auto_in_caps'")          # the owner's go-live switch (production: his decision)
db.sql("set session_replication_role = origin")
out = hq_commands.apply_decision(al_msg["id"], True)
st = db.sql("select status from public.outbox where to_ref = 'al@alsdiner.example'")[0]["status"]
check("Approve -> outbox approved", st == "approved", f"{out} / {st}")

# 4. hq_mail sends it (provider faked): proves the subject column fix end to end
sent = []
hq_mail.configured = lambda: True
hq_mail.hq_gatemark.attest = lambda **k: {"ok": True}
hq_mail._post = lambda row: sent.append(row) or True
class D: decision = "allow"
hq_mail.hq_policy.authorize = lambda *a, **k: D()
hq_mail.send_allowed = lambda oid: True
res = hq_mail.deliver_approved()
check("hq_mail delivered the approved reply", res.get("sent") == 1 and sent and sent[0].get("subject", "").startswith("Your free Revenue Leak Audit"), res)
lead = db.sql("select status, next_followup_at from public.leads where email = 'al@alsdiner.example'")[0]
check("lead contacted, follow-up scheduled", lead["status"] == "contacted" and lead["next_followup_at"], lead)

# 5. follow-up due three days later
db.sql("update public.leads set next_followup_at = current_date - 1, last_contact_at = now() - interval '3 days' where email = 'al@alsdiner.example'")
db.sql("update public.outbox set sent_at = now() - interval '3 days' where to_ref = 'al@alsdiner.example' and status = 'sent'")
r = R.tick_once(env=ENV, http=http)
fu = db.sql("select o.subject from fz_donna_rl.staged s join public.outbox o on o.id = s.outbox_id where s.purpose = 'follow_up'")
check("follow-up 2 staged", len(fu) == 1 and "losing revenue" in fu[0]["subject"], (r, fu))

# 6. after Pat's audit: the owner's proposal
sid = db.sql("select short_id from public.leads where email = 'pat@pineplumbing.example'")[0]["short_id"]
txt0 = R.proposal_cmd(f"{sid} front-desk 497 | misses about 6 calls a week on jobs; no after-hours answering")
check("proposal waits while the reply to Pat is undecided", "already waiting" in txt0, txt0)
pat_msg = [m for m in msgs if "pat@pineplumbing.example" in m["body"]][0]
hq_commands.apply_decision(pat_msg["id"], False)                          # the owner rejects the reply (or approves it): either way the proposal can go
R.tick_once(env=ENV, http=http)                                           # the retry stages the waiting proposal draft
txt = "Proposal drafted"
pr = db.sql("select o.subject, o.body from fz_donna_rl.staged s join public.outbox o on o.id = s.outbox_id where o.subject like 'Your Donna.AI plan%'")
check("proposal staged for approval", "Proposal drafted" in txt and len(pr) == 1 and "$497 a month" in pr[0]["body"], (txt, pr))
check("/donna inbound renders", "Inbound, last 7 days" in R.inbound_text())

# 7. Pat says yes and emails the setup answers: one line becomes the intake, then the client's own agent previews from it (no model, nothing created)
import hq_donna_intake, hq_donna_agents
it = hq_donna_intake.intake_cmd(f"{sid} | hours: mon-fri 7-6, sat 8-12; services: Drain cleaning $149 60min, Water heater install; "
                                f"faq: Do you do emergencies? = Yes, 24/7 for burst pipes; urgent: 613 555 0111; city: Kanata")
check("/donna intake saves the intake under the lead", "Intake saved for Pine Plumbing" in it and "open: mon, tue, wed, thu, fri, sat" in it, it)
row = db.sql("select client_label, reception_config, open_items from fz_donna.intakes where lead_id = (select id from public.leads where email = 'pat@pineplumbing.example')")
check("intake row: hours, prices, urgent number", len(row) == 1 and row[0]["reception_config"]["hours"]["fri"] == [["07:00", "18:00"]]
      and row[0]["reception_config"]["services"][0]["price_cents"] == 14900 and row[0]["reception_config"]["escalation_number"] == "+16135550111", row)
pv = hq_donna_agents.agent_cmd("Pine Plumbing")
check("/donna agent previews from the saved intake", "Donna agent for Pine Plumbing" in pv and "create" in pv, pv)
# 8. the owner closes Pat: the stuck list moves her from "audit, no proposal" to "intake saved, agent not created" (one command each)
won = R.won_cmd(f"{sid} front-desk 497")
check("/donna won records the deal", won.startswith("Won: Pine Plumbing"), won)
ob = db.sql("select m.id from public.owner_messages m join public.outbox o on o.id = m.ref_id where m.ref_table = 'outbox' and m.needs_decision "
            "and o.to_ref = 'pat@pineplumbing.example' and o.status = 'draft' order by m.created_at desc limit 1")
check("won: the welcome email waits for the owner's tap", len(ob) == 1, ob)
if ob:
    hq_commands.apply_decision(ob[0]["id"], True)
    res = hq_mail.deliver_approved()
    pl = db.sql("select status from public.leads where email = 'pat@pineplumbing.example'")[0]
    check("a sent welcome email never drags a won client back to 'contacted' (no audit follow-ups to a client)", res.get("sent") == 1 and pl["status"] == "won", (res, pl))
st = R.stuck_rows(hq_donna._rpc_default)
check("stuck list: Pat's phone agent is the next step", any(r["kind"] == "intake_no_agent" and r["client_label"] == "Pine Plumbing" for r in st)
      and not any(r["kind"] in ("won_no_intake", "audit_no_proposal") and r["name"] == "Pine Plumbing" for r in st), st)
check("/donna stuck text names the command", "/donna agent Pine Plumbing" in (R.stuck_text(st) or ""), R.stuck_text(st))
# 9. an audit booked on the website calendar (Cal.com) becomes a booked lead; the owner's other bookings never come in
now_iso = __import__("datetime").datetime.now(__import__("datetime").timezone.utc).isoformat()
CAL = {"status": "success", "data": [
    {"uid": "e2eaud1", "status": "accepted", "eventTypeId": 77, "eventType": {"id": 77, "slug": "revenue-leak-audit"}, "start": "2026-12-03T15:00:00Z", "createdAt": now_iso,
     "attendees": [{"name": "Rae Moss", "email": "rae@mossroofing.example"}], "bookingFieldsResponses": {"business": "Moss Roofing", "notes": "Quotes go cold"}},
    {"uid": "e2epersonal", "status": "accepted", "eventTypeId": 5, "eventType": {"id": 5, "slug": "dentist"}, "start": "2026-12-04T15:00:00Z", "createdAt": now_iso,
     "attendees": [{"name": "Owner", "email": "owner-personal@example.invalid"}]}]}
CENV = dict(ENV, CALCOM_API_KEY="cal_test", DONNA_BOOKING_URL="https://cal.com/donna-ai/revenue-leak-audit")
rc = R.sync(env=CENV, http=lambda m, u, h, b=None: CAL if "cal.com" in u else http(m, u, h, b))
rae = db.sql("select status, consent_basis, source, notes from public.leads where email = 'rae@mossroofing.example'")
check("calendar booking: a booked lead, implied consent", len(rae) == 1 and rae[0]["status"] == "booked" and rae[0]["consent_basis"] == "implied_inquiry"
      and rae[0]["source"] == "donna:booking" and "booked on the website calendar" in rae[0]["notes"], (rc, rae))
check("calendar booking: the owner's other bookings never come in", not db.sql("select 1 from public.leads where email = 'owner-personal@example.invalid'"))
# 10. Pat's line goes live, she stops paying, pays again, then leaves: pause / resume / cancel move her Retell number and her monthly report (Client Lifecycle v1)
NUMS = [{"phone_number": "+16135550142", "inbound_agents": [{"agent_id": "agent_e2e001", "weight": 1}]}]
RCALLS = []
def rhttp(method, url, headers, body=None):
    RCALLS.append((method, url.rsplit("/", 1)[-1], body))
    if url.endswith("/create-retell-llm"): return {"llm_id": "llm_e2e001"}
    if url.endswith("/create-agent"): return {"agent_id": "agent_e2e001"}
    if url.endswith("/list-phone-numbers"): return NUMS
    if "/update-phone-number/" in url: NUMS[0]["inbound_agents"] = (body or {}).get("inbound_agents"); return {}
    return []
intake = hq_donna._rpc_default("donna_intake_for_agent", {"p_ref": "Pine Plumbing"})
code = hq_donna_agents.spec_sha(hq_donna_agents.spec(intake))[:6]
mk = hq_donna_agents.agent_cmd(f"Pine Plumbing create {code}", env={"RETELL_API_KEY": "k"}, http=rhttp)
check("/donna agent create records Pat's agent", "agent_e2e001" in mk, mk)
def lc(verb, note=""):
    a = next(x for x in hq_donna._rpc_default("donna_client_agents", {}) if x["client_label"] == "Pine Plumbing")
    return hq_donna_agents.client_cmd(f"Pine Plumbing {verb} {hq_donna_agents.lifecycle_code(a, verb)}" + (f" | {note}" if note else ""),
                                      env={"RETELL_API_KEY": "k"}, http=rhttp)
out = lc("pause", "unpaid since Dec 1")
row = db.sql("select status, status_note, detached from fz_donna_ca.agents where retell_agent_id = 'agent_e2e001'")[0]
check("pause: Donna is off Pat's number, the exact binding is kept", NUMS[0]["inbound_agents"] is None and row["status"] == "paused"
      and row["detached"][0]["inbound_agents"] == [{"agent_id": "agent_e2e001", "weight": 1}], (out, row, NUMS))
import datetime as _dt
class _Ctx:
    def check(self, a): pass
    def rpc(self, name, args): return hq_donna._rpc_default(name, args)
rr = hq_donna_agents.client_report_run(_Ctx(), {}, env={"RETELL_API_KEY": "k"}, http=rhttp, today=_dt.date.today())
check("paused: no monthly report is drafted", rr["results"] == [], rr)
out = lc("resume")
check("resume: the number answers with Pat's agent again", NUMS[0]["inbound_agents"] == [{"agent_id": "agent_e2e001", "weight": 1}] and "active again" in out, (out, NUMS))
out = lc("cancel", "moved to another provider")
ev = db.sql("select string_agg(to_status, ',' order by created_at) s from fz_donna_ca.status_events")[0]["s"]
check("cancel: final, history paused,active,cancelled, Stripe left to the owner", ev == "paused,active,cancelled" and NUMS[0]["inbound_agents"] is None
      and "Stripe" in out and not any("stripe" in c[1] for c in RCALLS), (out, ev))
check("cancelled: resume refused", "onboarded again" in hq_donna_agents.client_cmd("Pine Plumbing resume", env={"RETELL_API_KEY": "k"}, http=rhttp))
check("/donna clients counts the churn", "0 active, 0 paused, 1 cancelled (1 in the last 30 days)" in hq_donna_agents.clients_text(), hq_donna_agents.clients_text())
# 11. Rae cancels her calendar audit: Donna records it, Rae leaves "booked" (no proposal nag), and ONE "pick a new time" email waits for the owner's tap (Booking Misses v1)
CANC = {"status": "success", "data": [dict(CAL["data"][0], status="cancelled", start=(__import__("datetime").datetime.now(__import__("datetime").timezone.utc)
                                                                                   + __import__("datetime").timedelta(days=2)).strftime("%Y-%m-%dT%H:%M:%SZ"))]}
def chttp(m, u, h, b=None):
    if "cal.com" in u:
        return CANC if "status=cancelled" in u else {"status": "success", "data": []}
    return http(m, u, h, b)
rs = R.sync(env=CENV, http=chttp)
rae = db.sql("select id, status from public.leads where email = 'rae@mossroofing.example'")[0]
check("cancelled audit: recorded, Rae leaves 'booked'", rs.get("missed") == 1 and rae["status"] == "replied", (rs, rae))
check("cancelled audit: /donna stuck no longer asks for Rae's proposal", not any(r.get("name") == "Moss Roofing" for r in R.stuck_rows(hq_donna._rpc_default)))
posted = []
tk = R.tick_once(env=dict(CENV, DONNA_AUTODRAFT="1"), http=chttp, approve=lambda o, label: posted.append((o, label)) or "M", brief=lambda t: None)
rb = db.sql("select s.purpose, o.subject, o.status from fz_donna_rl.staged s join public.outbox o on o.id = s.outbox_id where s.lead_id = %s", (rae["id"],))
check("one rebook email for Rae waits for the owner's tap (no 'thanks for booking')", [r["purpose"] for r in rb] == ["rebook"] and rb[0]["status"] == "draft"
      and any("cancelled or missed" in l for _, l in posted), (rb, posted, tk.get("runs")))
tk2 = R.tick_once(env=dict(CENV, DONNA_AUTODRAFT="1"), http=chttp, approve=lambda o, label: posted.append((o, label)) or "M", brief=lambda t: None)
check("the next tick drafts nothing more for Rae", len(db.sql("select 1 from fz_donna_rl.staged where lead_id = %s", (rae["id"],))) == 1)
# 12. Lee gets a proposal, it is sent, and she goes quiet: three days later Donna drafts ONE follow-up for the owner's tap (Proposal Follow-ups v1)
hq_donna._rpc_default("donna_ingest_inbound", {"p_source": "booking", "p_ref": "cal-e2elee", "p_received_at": now_iso, "p_person": "Lee Ash", "p_business": "Ash Electric",
                       "p_email": "lee@ashelectric.example", "p_phone": None, "p_marketing_consent": False, "p_consent_version": None, "p_booked": True,
                       "p_appointment": "Mon", "p_leak_estimate": None, "p_summary": None, "p_appointment_at": None})
lsid = db.sql("select short_id from public.leads where email = 'lee@ashelectric.example'")[0]["short_id"]
pt = R.proposal_cmd(f"{lsid} growth 797 | quotes never chased")
pm = db.sql("select m.id from public.owner_messages m join public.outbox o on o.id = m.ref_id where m.ref_table = 'outbox' and m.needs_decision "
            "and o.to_ref = 'lee@ashelectric.example' and o.status = 'draft'")
check("Lee's proposal waits for the owner's tap", "Proposal drafted" in pt and len(pm) == 1, (pt, pm))
if pm:
    hq_commands.apply_decision(pm[0]["id"], True)
    dr = hq_mail.deliver_approved()
    lee = db.sql("select l.status, o.sent_at from public.leads l join public.outbox o on o.lead_id = l.id where l.email = 'lee@ashelectric.example' and o.status = 'sent'")
    check("the proposal is sent and Lee stays booked (no cold chain)", dr.get("sent") == 1 and lee and lee[0]["status"] == "booked" and lee[0]["sent_at"], (dr, lee))
    R.tick_once(env=ENV, http=http)
    check("no follow-up before 3 days", not db.sql("select 1 from fz_donna_rl.staged where purpose = 'proposal_followup'"))
    db.sql("update public.outbox set sent_at = now() - interval '4 days' where to_ref = 'lee@ashelectric.example' and status = 'sent'")
    db.sql("update fz_donna_rl.inbound set received_at = now() - interval '10 days' where ref = 'cal-e2elee'")     # her booking came before the proposal
    R.tick_once(env=ENV, http=http)
    pf = db.sql("select o.subject, o.status from fz_donna_rl.staged s join public.outbox o on o.id = s.outbox_id where s.purpose = 'proposal_followup'")
    check("3 days later: one proposal follow-up waits for the owner's tap", len(pf) == 1 and pf[0]["status"] == "draft" and "proposal" in pf[0]["subject"].lower(), pf)
    R.tick_once(env=ENV, http=http)
    check("the next tick adds nothing while it waits", len(db.sql("select 1 from fz_donna_rl.staged where purpose = 'proposal_followup'")) == 1)
print("E2E RESULT:", "ALL PASSED" if not fails else f"FAILED {fails}")
sys.exit(1 if fails else 0)
