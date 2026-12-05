"""Donna Client Agents v1: a paying client's own Donna phone agent on the owner's Retell account, and the monthly report that shows the client what it caught.
Design: docs/architecture/DONNA_CLIENT_AGENTS_V1.md. Database: migrations/20261211_donna_client_agents_v1.sql.

  /donna agent <client>                 preview the agent built from the client's onboarding intake (hours, services, FAQs, urgent-call number, booking) and a
                                        6-character confirm code (the start of the spec's SHA-256)
  /donna agent <client> create <code>   the owner's go: creates the Retell LLM + agent (free on Retell; NO phone number is bought here) and records the ids.
                                        A changed intake changes the code, so he always confirms exactly what gets created.
  /donna clientreport <client>          last month's numbers from Retell (calls, outside 9-to-5, booked, urgent, messages) as an email to the client,
                                        staged for the owner's tap like every Donna email. The tick sends each client's report draft once a month.
  /donna clients                        every client: active, paused or cancelled, its agent, last report (Donna Client Lifecycle v1)
  /donna client <client> pause|resume|cancel [| reason]
                                        preview + 6-character confirm code; then the same with the code: pause/cancel take the agent off the client's Retell
                                        number(s) (no more call minutes, no more reports) and keep the exact bindings; resume puts them back. Cancel is final.
                                        Payments stay in Stripe: the owner cancels the client's subscription there himself.

The spec is plain code from the intake (no model). Retell keys come from RETELL_API_KEY (Railway). Nothing here sends, pays or deploys.
"""
from __future__ import annotations

import datetime as dt
import hashlib
import json
import os
import re

import hq_donna
import hq_donna_revenue as R

API = "https://api.retellai.com"
DAYS = ("mon", "tue", "wed", "thu", "fri", "sat", "sun")


class AgentError(Exception):
    pass


def _hours_text(hours: dict) -> str:
    out = []
    for d in DAYS:
        spans = (hours or {}).get(d) or []
        out.append(f"{d.title()}: " + (", ".join(f"{a}-{b}" for a, b in spans) if spans else "closed"))
    return "; ".join(out)


def spec(intake: dict) -> dict:
    """Intake row (donna_intake_for_agent) -> {"llm": ..., "agent": ...} Retell bodies (same fields as the live demo-line agent)."""
    c = intake.get("reception_config") or {}
    biz = str(c.get("business_name") or intake.get("client_label") or "").strip()[:80]
    if not biz:
        raise AgentError("the intake has no business name")
    esc = str(c.get("escalation_number") or "")
    has_esc = bool(re.fullmatch(r"\+1\d{10}", esc))
    services = [s for s in (c.get("services") or []) if s.get("name")][:30]
    faqs = [q for q in (c.get("faqs") or []) if q.get("q") and q.get("a")][:30]
    booking = c.get("booking") or {}
    book_url = str(booking.get("public_url") or "")
    lines = [
        f"You are Donna, the virtual receptionist for {biz}. You answer the phone for {biz}, warmly and briefly, like an experienced front-desk person.",
        "At the start you said you are an AI and the call is recorded; if asked again, say so plainly.",
        f"Business hours ({c.get('timezone') or 'America/Toronto'}): {_hours_text(c.get('hours') or {})}.",
        "Your job on every call: understand what the caller needs, answer from the facts below only, and make sure nothing is lost: take the caller's name, "
        "the best callback number (repeat it back), and what they need.",
    ]
    if services:
        lines.append("Services: " + "; ".join(
            s["name"] + (f" (from ${int(s['price_cents']) / 100:,.0f})" if int(s.get("price_cents") or 0) > 0 else "") for s in services) + ".")
        lines.append("Only quote a price listed here. For anything else say the team will confirm the price.")
    else:
        lines.append("You do not quote prices; the team confirms them.")
    if faqs:
        lines.append("Answers you can give:")
        lines += [f"- Q: {q['q']} A: {q['a']}" for q in faqs]
    lines.append("If you don't know, never guess: say you'll pass it to the team and take a message.")
    if book_url.startswith("https://"):
        lines.append(f"To book, offer to text or email the booking link ({book_url}), or take their preferred day and time for the team to confirm.")
    else:
        lines.append("To book, take their preferred day and time and tell them the team will confirm by text or call.")
    if has_esc:
        lines.append("If it is urgent (an emergency, a safety issue, or a very upset customer) or they insist on a person, transfer the call with transfer_to_team.")
    else:
        lines.append("If it is urgent, mark it urgent in your notes and tell the caller the team will call back as soon as possible.")
    lines += ["Never promise a time, a result, a refund or a discount. Never take card details. Keep answers short. End politely with end_call."]
    tools = [{"type": "end_call", "name": "end_call", "description": "End the call after the wrap-up, or when the caller says goodbye."}]
    if has_esc:
        tools.append({"type": "transfer_call", "name": "transfer_to_team", "description": "Transfer urgent calls, or when the caller insists on a person.",
                      "transfer_destination": {"type": "predefined", "number": esc}})
    llm = {"model_config": {"type": "cascading", "primary": {"model": "gpt-4.1-mini"}, "temperature": 0.3}, "start_speaker": "agent",
           "begin_message": f"Thanks for calling {biz}, this is Donna, the virtual assistant. Just so you know, I'm an AI and this call is recorded. How can I help?",
           "general_tools": tools, "general_prompt": "\n".join(lines)[:28000]}
    analysis = [{"type": "string", "name": "caller_name", "description": "The caller's name, if given.", "required": False},
                {"type": "string", "name": "callback_number", "description": "The callback number the caller confirmed, E.164. Empty if not confirmed.", "required": False},
                {"type": "string", "name": "reason", "description": "What the caller needed, in one short sentence.", "required": False},
                {"type": "boolean", "name": "urgent", "description": "True if the caller said it was urgent or an emergency.", "required": False},
                {"type": "boolean", "name": "booked", "description": "True if a booking request (day and time) was taken.", "required": False},
                {"type": "string", "name": "appointment_time", "description": "The day and time the caller asked for, if any.", "required": False}]
    agent = {"agent_name": f"Client - {biz}"[:90], "voice_id": "11labs-Kate", "voice_model": "eleven_flash_v2_5", "language": "en-US",
             "timezone": c.get("timezone") or "America/Toronto", "responsiveness": 0.9, "interruption_sensitivity": 0.8, "enable_backchannel": True,
             "end_call_after_silence_ms": 30000, "max_call_duration_ms": 900000, "data_storage_setting": "everything", "data_storage_retention_days": 30,
             "post_call_analysis_model": "gpt-4.1-mini", "post_call_analysis_data": analysis}
    hook = os.environ.get("DONNA_CLIENT_WEBHOOK_URL", "")
    if hook.startswith("https://"):
        agent |= {"webhook_url": hook, "webhook_events": ["call_analyzed"]}
    return {"llm": llm, "agent": agent}


def spec_sha(s: dict) -> str:
    return hashlib.sha256(json.dumps(s, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def preview(intake: dict) -> str:
    s = spec(intake)
    c = intake.get("reception_config") or {}
    code = spec_sha(s)[:6]
    warn = [str(x) for x in (intake.get("open_items") or [])][:6]
    tools = [t["name"] for t in s["llm"]["general_tools"]]
    lines = [f"Donna agent for {intake.get('client_label')}:",
             f"- hours: {_hours_text(c.get('hours') or {})}",
             f"- {len(c.get('services') or [])} services, {len(c.get('faqs') or [])} FAQs, urgent calls: {'transfer to ' + c['escalation_number'] if 'transfer_to_team' in tools else 'callback note (no valid number)'}",
             f"- voice: Kate (Retell voice library); calls kept 30 days",
             f"- prompt: {len(s['llm']['general_prompt'])} characters, from the intake only"]
    if warn:
        lines.append("Open items from the intake: " + "; ".join(warn))
    if intake.get("agent"):
        lines.append(f"Already created: {intake['agent']['retell_agent_id']} ({str(intake['agent']['created_at'])[:10]}).")
    else:
        lines.append(f"To create it on your Retell account (free; no phone number is bought): /donna agent {intake.get('client_label')} create {code}")
    return "\n".join(lines)


def _retell(method: str, path: str, key: str, body: dict | None = None, http=R.http_json):
    return http(method, API + path, {"Authorization": f"Bearer {key}", "User-Agent": "DonnaAgents/1.0"}, body)


def agent_cmd(text: str, rpc=None, env: dict | None = None, http=R.http_json) -> str:
    env = os.environ if env is None else env
    rpc = rpc or hq_donna._rpc_default
    m = re.match(r"^\s*(.+?)(?:\s+create\s+([0-9a-f]{6}))?\s*$", text or "", re.I)
    if not m or not m.group(1).strip():
        return "Use: /donna agent <client>  (preview), then /donna agent <client> create <code>"
    try:
        intake = rpc("donna_intake_for_agent", {"p_ref": m.group(1).strip()}) or {}
        s = spec(intake)
    except Exception as e:
        return f"Not ready: {str(e)[:200]}"
    if not m.group(2):
        return preview(intake)
    if intake.get("agent"):
        return f"{intake['client_label']} already has an agent: {intake['agent']['retell_agent_id']}."
    sha = spec_sha(s)
    if m.group(2).lower() != sha[:6]:
        return "That code doesn't match the current intake (it changed). Run /donna agent <client> again for the new code."
    key = env.get("RETELL_API_KEY")
    if not key:
        return "RETELL_API_KEY isn't set in Railway yet."
    try:
        llm_id = (_retell("POST", "/create-retell-llm", key, s["llm"], http) or {})["llm_id"]
        agent_id = (_retell("POST", "/create-agent", key, {**s["agent"], "response_engine": {"type": "retell-llm", "llm_id": llm_id}}, http) or {})["agent_id"]
    except Exception as e:
        return f"Retell refused: {str(e)[:200]}"
    try:
        rpc("donna_record_client_agent", {"p_intake": intake["intake"], "p_agent": agent_id, "p_llm": llm_id, "p_spec_sha": sha})
    except Exception as e:
        return f"Created on Retell ({agent_id}) but not recorded: {str(e)[:150]}. Tell Claude."
    return (f"Created {intake['client_label']}'s Donna: {agent_id}. Test it in Retell (Test call). When it sounds right, buy or port the client's number in Retell "
            "and attach this agent (that step costs money, so it's yours).")


# ------------------------------------------------------------------------------------------------------------------- the monthly client report
def _period(today: dt.date) -> tuple[str, int, int]:
    first = today.replace(day=1)
    prev_last = first - dt.timedelta(days=1)
    start = prev_last.replace(day=1)
    to_ms = lambda d: int(dt.datetime(d.year, d.month, d.day, tzinfo=R.TZ).timestamp() * 1000)
    return start.strftime("%Y-%m"), to_ms(start), to_ms(first)


def _outside(ts_ms: int, hours: dict) -> bool:
    t = dt.datetime.fromtimestamp(ts_ms / 1000, tz=R.TZ)
    spans = (hours or {}).get(DAYS[t.weekday()]) or []
    hm = t.strftime("%H:%M")
    return not any(a <= hm < b for a, b in spans)


def stats(calls: list, hours: dict) -> dict:
    ended = [c for c in calls if c.get("call_status") == "ended"]
    cd = lambda c: ((c.get("call_analysis") or {}).get("custom_analysis_data") or {})
    return {"calls": len(ended),
            "outside_hours": sum(1 for c in ended if c.get("start_timestamp") and _outside(c["start_timestamp"], hours)),
            "booked": sum(1 for c in ended if cd(c).get("booked")),
            "urgent": sum(1 for c in ended if cd(c).get("urgent")),
            "messages": sum(1 for c in ended if cd(c).get("callback_number") or cd(c).get("reason")),
            "minutes": round(sum(int(c.get("duration_ms") or 0) for c in ended) / 60000)}


def value_line(st: dict, services: list | None) -> str | None:
    """The client's own numbers only: booking requests x their LOWEST listed price, worded as a what-if (a request is not a paid job). None without both."""
    prices = [int(x.get("price_cents") or 0) for x in services or [] if int(x.get("price_cents") or 0) > 0]
    n = int(st.get("booked") or 0)
    if not prices or n <= 0:
        return None
    low = min(prices)
    req = "request" if n == 1 else "requests"
    fmt = lambda v: f"${v / 100:,.2f}" if v % 100 else f"${v // 100:,}"
    return f"If each booking {req} became a job at your lowest listed price ({fmt(low)}), that's {fmt(low * n)} of work."


def report_email(label: str, person: str | None, period: str, st: dict, address: str, c: dict | None = None,
                 services: list | None = None) -> tuple[str, str]:
    c = c or R.cfg()
    month = dt.date.fromisoformat(period + "-01").strftime("%B %Y")
    worth = value_line(st, services)
    lines = [f"Hi {R.first_name(person)},", "", f"Here's what Donna handled for {label} in {month}:", "",
             f"- Calls answered: {st['calls']}",
             f"- Calls outside your business hours: {st['outside_hours']}",
             f"- Booking requests taken: {st['booked']}",
             f"- Urgent calls flagged: {st['urgent']}",
             f"- Messages and callbacks captured: {st['messages']}", ""] + ([worth, ""] if worth else []) + [
             "Every number comes from your call log. Reply if you'd like anything changed in how Donna answers.", "",
             "Know another business owner who misses calls? Reply and we'll send you a short intro you can pass along.", "",
             "Thanks,", R.rev(c)["brand"], "",
             R.footer(address, c)]
    return f"Donna's {month} report for {label}"[:150], "\n".join(lines)


def client_report_run(ctx, inputs: dict, *, env: dict | None = None, http=R.http_json, address_get=None, today: dt.date | None = None) -> dict:
    """outreach-prep mode 'client_report': one email per client agent for last month, staged for the owner's tap; recorded once per month."""
    env = os.environ if env is None else env
    ctx.check("draft_outreach")
    key = env.get("RETELL_API_KEY")
    if not key:
        raise hq_donna.DonnaRefused("RETELL_API_KEY isn't set")
    address = R.mailing_address(address_get)
    if address == R.PLACEHOLDER_ADDRESS:
        raise hq_donna.DonnaRefused("no mailing address yet: /setaddress donna <P.O. box>")
    period, lo, hi = _period(today or dt.datetime.now(R.TZ).date())
    want = {str(x).lower() for x in inputs.get("clients") or []}
    out = []
    for a in ctx.rpc("donna_client_agents", {}) or []:
        if want and a["client_label"].lower() not in want:
            continue
        if a.get("last_report") == period or not a.get("lead") or (a.get("status") or "active") != "active":
            continue                                                   # a paused or cancelled client gets no report (the database refuses it too)
        calls = _retell("POST", "/v2/list-calls", key, {"filter_criteria": {"agent_id": [a["retell_agent_id"]],
                        "start_timestamp": {"lower_threshold": lo, "upper_threshold": hi}}, "limit": 1000}, http) or []
        st = stats(calls if isinstance(calls, list) else [], (a.get("reception_config") or {}).get("hours") or {})
        lc = ctx.rpc("donna_lead_context", {"p_lead": a["lead"]}) or {}
        subject, body = report_email(a["client_label"], lc.get("person"), period, st, address,
                                     services=(a.get("reception_config") or {}).get("services"))
        r = R._save_and_stage(ctx, a["lead"], subject, body, "client_report")
        ctx.rpc("donna_record_client_report", {"p_agent": a["id"], "p_period": period, "p_draft": r.get("draft"), "p_stats": st})
        out.append(r | {"client": a["client_label"], "stats": st})
    return {"mode": "client_report", "period": period, "results": out}


def clientreport_cmd(label: str, rpc=None, runner=None, approve=R.post_for_approval) -> str:
    if not (label or "").strip():
        return "Use: /donna clientreport <client>"
    runner = runner or (lambda mission, inputs: hq_donna.run(mission, inputs, rpc=rpc))
    r = runner("outreach-prep", {"mode": "client_report", "clients": [label.strip()]}) or {}
    if not r.get("ok"):
        return f"Report not drafted: {r.get('refused') or r.get('error') or 'refused'}"
    res = (r.get("result") or {}).get("results") or []
    if not res:
        return f"No report: no agent for {label}, or last month's report was already drafted."
    if res[0].get("outbox") and res[0].get("new"):
        approve(res[0]["outbox"], "Donna drafted the monthly report for your client. Approve to send it.")
    return f"{label}: {res[0]['stats']}. " + ("Approve it in the message above." if res[0].get("outbox") else f"Not ready to send: {res[0].get('not_staged') or res[0].get('refused')}")


# ------------------------------------------------------------------------------------------------------------------- client lifecycle (pause / resume / cancel)
VERBS = {"pause": "paused", "resume": "active", "cancel": "cancelled"}


def _bindings(n: dict) -> list:
    if isinstance(n.get("inbound_agents"), list):
        return [x for x in n["inbound_agents"] if isinstance(x, dict) and x.get("agent_id")]
    return [{"agent_id": n["inbound_agent_id"], "weight": 1}] if n.get("inbound_agent_id") else []   # pre-2026-03 shape


def numbers_for(agent_id: str, key: str, http=R.http_json) -> list:
    """The client's Retell numbers this agent answers, with each number's full inbound_agents list (kept so a resume restores exactly that)."""
    nums = _retell("GET", "/list-phone-numbers", key, None, http) or []
    return [{"number": n["phone_number"], "inbound_agents": _bindings(n)} for n in (nums if isinstance(nums, list) else [])
            if n.get("phone_number") and any(x["agent_id"] == agent_id for x in _bindings(n))]


def without(inbound: list, agent_id: str):
    """The number's inbound agents minus this one, re-weighted to add up to 1 (Retell's rule); None when no other agent is left."""
    rest = [dict(x) for x in inbound if x.get("agent_id") != agent_id and float(x.get("weight") or 0) > 0]
    total = sum(float(x["weight"]) for x in rest)
    if not rest or total <= 0:
        return None
    for x in rest:
        x["weight"] = round(float(x["weight"]) / total, 6)
    rest[-1]["weight"] = round(1 - sum(x["weight"] for x in rest[:-1]), 6)
    return rest


def lifecycle_code(agent: dict, verb: str, today: dt.date | None = None) -> str:
    today = today or dt.datetime.now(R.TZ).date()
    return hashlib.sha256(f"{agent['id']}|{verb}|{today.isoformat()}".encode()).hexdigest()[:6]


def _find(rows: list, label: str) -> dict | None:
    hits = [a for a in rows or [] if a.get("client_label", "").lower() == label.strip().lower()]
    return hits[-1] if hits else None


def contracted(rows: list, get=None) -> tuple[int, int]:
    """(monthly cents, clients counted) for ACTIVE clients: the latest won deal amount the owner recorded with /donna won (monthly). Stripe stays the record
    of what is actually paid; a client with no won deal on file is left out (never estimated)."""
    import urllib.parse
    import hq
    leads = [a["lead"] for a in rows if a.get("lead") and (a.get("status") or "active") == "active"]
    if not leads:
        return 0, 0
    get = get or (lambda path: hq._request("GET", path))
    ids = ",".join(urllib.parse.quote(str(x)) for x in leads)
    deals = get(f"/rest/v1/deals?lead_id=in.({ids})&stage=eq.won&select=lead_id,value_cents,updated_at&order=updated_at.desc") or []
    latest = {}
    for d in deals:
        if d.get("lead_id") not in latest and isinstance(d.get("value_cents"), int) and d["value_cents"] > 0:
            latest[d["lead_id"]] = d["value_cents"]
    return sum(latest.values()), len(latest)


def clients_text(rpc=None, now: dt.datetime | None = None, get=None) -> str:
    rpc = rpc or hq_donna._rpc_default
    rows = rpc("donna_client_agents", {}) or []
    if not rows:
        return "No client agents yet. After /donna intake, /donna agent <client> creates one."
    now = now or dt.datetime.now(R.TZ)
    lines, n = [], {"active": 0, "paused": 0, "cancelled": 0}
    churned = 0
    for a in rows:
        st = a.get("status") or "active"
        n[st] = n.get(st, 0) + 1
        since = R._iso(a.get("status_at"))
        if st == "cancelled" and since and dt.datetime.fromisoformat(since.replace("Z", "+00:00")) > now - dt.timedelta(days=30):
            churned += 1
        bits = [f"{a['client_label']}: {st}" + (f" since {since[:10]}" if since and st != "active" else ""),
                f"agent {a['retell_agent_id']}", f"last report {a.get('last_report') or 'none'}"]
        if a.get("status_note") and st != "active":
            bits.append(a["status_note"][:80])
        lines.append("- " + ", ".join(bits))
    head = f"Clients: {n['active']} active, {n['paused']} paused, {n['cancelled']} cancelled ({churned} in the last 30 days)."
    try:
        cents, counted = contracted(rows, get)
        if counted:
            amt = f"${cents / 100:,.2f}" if cents % 100 else f"${cents // 100:,}"
            head += (f"\nSigned: {amt} a month from {counted} active client{'s' if counted != 1 else ''} (your /donna won amounts; Stripe shows what's paid)"
                     + (f"; {n['active'] - counted} with no amount on file." if n["active"] > counted else "."))
    except Exception:
        pass                                                           # the roster still shows without the deals read
    return "\n".join([head] + lines + ["Change one: /donna client <client> pause | resume | cancel"])


def client_cmd(text: str, rpc=None, env: dict | None = None, http=R.http_json, today: dt.date | None = None) -> str:
    env = os.environ if env is None else env
    rpc = rpc or hq_donna._rpc_default
    m = re.match(r"^\s*(.+?)\s+(pause|resume|cancel)(?:\s+([0-9a-f]{6}))?\s*(?:\|\s*(.*?))?\s*$", text or "", re.I | re.S)
    if not m:
        return "Use: /donna client <client> pause | resume | cancel [| reason]  (preview), then the same with the code it gives you"
    label, verb, code, note = m.group(1).strip(), m.group(2).lower(), (m.group(3) or "").lower(), (m.group(4) or "").strip()[:300] or None
    a = _find(rpc("donna_client_agents", {}) or [], label)
    if not a:
        return f"No client agent called {label}. /donna clients lists them."
    cur, to = a.get("status") or "active", VERBS[verb]
    if cur == "cancelled":
        return f"{a['client_label']} is cancelled. A returning client is onboarded again (/donna intake, then /donna agent)."
    if cur == to:
        return f"{a['client_label']} is already {to}."
    key = env.get("RETELL_API_KEY")
    if not key:
        return "RETELL_API_KEY isn't set in Railway yet."
    want = lifecycle_code(a, verb, today)
    try:
        live = numbers_for(a["retell_agent_id"], key, http) if verb != "resume" else []
    except Exception as e:
        return f"Retell refused: {str(e)[:200]}"
    restore = a.get("detached") or []
    if not code:
        if verb == "resume":
            what = (f"puts Donna back on {', '.join(x['number'] for x in restore)} exactly as before" if restore
                    else "marks it active again (no number was attached when it was paused, so attach one in Retell)")
            return f"Resume {a['client_label']}: {what}. Monthly reports start again.\nConfirm: /donna client {a['client_label']} resume {want}"
        where = ", ".join(x["number"] for x in live) or "no number right now"
        effect = ("Calls to it stop reaching Donna (no more call minutes on your Retell account) and monthly reports pause. Resume any time."
                  if verb == "pause" else
                  "Calls to it stop reaching Donna, monthly reports stop, and this client can't be resumed (a returning client is onboarded again).")
        return (f"{verb.capitalize()} {a['client_label']} (agent {a['retell_agent_id']}, answering {where}). {effect}\n"
                f"Confirm: /donna client {a['client_label']} {verb} {want}" + (f" | {note}" if note else ""))
    if code != want:
        return f"That code doesn't match (codes change daily). Run /donna client {a['client_label']} {verb} again for the current one."
    done, err = [], None
    if verb == "resume":
        for x in restore:
            try:
                _retell("PATCH", f"/update-phone-number/{x['number']}", key, {"inbound_agents": x["inbound_agents"] or None}, http)
                done.append(x)
            except Exception as e:
                err = f"{x['number']}: {str(e)[:150]}"
                break
        if err:
            return (f"Retell refused re-attaching {err}. Re-attached so far: {', '.join(x['number'] for x in done) or 'none'}. "
                    f"{a['client_label']} stays {cur}; run the resume again or attach it in Retell.")
    else:
        for x in live:
            try:
                _retell("PATCH", f"/update-phone-number/{x['number']}", key, {"inbound_agents": without(x["inbound_agents"], a["retell_agent_id"])}, http)
                done.append(x)
            except Exception as e:
                err = f"{x['number']}: {str(e)[:150]}"
                break
    try:
        rpc("donna_set_client_status", {"p_agent": a["id"], "p_status": to, "p_note": note, "p_detached": done if verb != "resume" else None})
    except Exception as e:
        return (f"Retell changed ({', '.join(x['number'] for x in done) or 'no number'}) but the status wasn't recorded: {str(e)[:150]}. Tell Claude. "
                f"Bindings: {json.dumps(done)[:600]}")
    nums = ", ".join(x["number"] for x in done) or "no number"
    if err:
        return (f"{a['client_label']} marked {to}, but Retell refused {err}. Detached so far: {nums}. Detach the rest in Retell, "
                f"or run /donna client {a['client_label']} resume to put back what was detached.")
    if verb == "resume":
        return f"{a['client_label']} is active again: Donna answers {nums}. Monthly reports start again."
    if verb == "pause":
        return (f"{a['client_label']} paused: Donna no longer answers {nums}. Reports paused. "
                f"Resume: /donna client {a['client_label']} resume")
    return (f"{a['client_label']} cancelled: Donna no longer answers {nums}, and reports stopped.\nYour steps (money stays with you): "
            "cancel their monthly payment in Stripe (Customers, then their subscription, then Cancel). If you won't reuse the number, release it in Retell "
            "(it costs a monthly fee until you do). The Retell agent itself is free and stays.")
