"""Jarvis's Railway hands: put the owner's keys onto Donna's server and talk to the Donna office.

What it does (owner only, through Telegram):
  /railway <token>       the owner pastes a Railway token once; the message is deleted, the token goes to the vault,
                         and Jarvis generates Donna's own internal keys (DONNA_APP_KEY, DONNA_ADMIN_TOKEN) and sets them.
  /setkey NAME value     the owner pastes a key (Anthropic, Resend, ElevenLabs...); the message is deleted, a copy goes to the
                         vault, and Jarvis sets it on the donna-hq service (Railway redeploys it).
  /donnaapp              Donna's launch checklist and office numbers, read from the Donna app.
  /donnasay <message>    talk to Donna (her office chat); she acts on orders ("find 10 dentists in Kanata", "pause emails").
  /donnareport           Donna's daily report right now.
  Every morning (after 08:20 Toronto) Jarvis reads Donna's daily report, gives her up to 3 orders through her chat, and
  sends the owner the report plus what he ordered. Her orders run from her fixed action list; anything that leaves the
  building (emails, posts) still waits for the owner's approval in Donna HQ.

Guard rails:
  - Only variable names on the KEYS list can be set, and only on the services listed in SERVICES.
  - Values are never echoed, logged or stored outside the vault and Railway.
  - Jarvis never creates accounts or keys at outside companies; the owner copies each key from its own account once.
"""
from __future__ import annotations

import json
import re
import logging
import secrets

import hq_hands

logger = logging.getLogger(__name__)

API = "https://backboard.railway.com/graphql/v2"
TOKEN_NAME = "railway/api-token"
SERVICES = {
    "jarvis": {"project": "abb63331-c83b-486c-aa27-0b0a46a3c531", "environment": "af8a72f7-23a0-4b9c-a77c-63a237f7df53",
               "service": "354cdea5-2dc7-4a7c-8c2b-e9d3d759f690", "url": ""},
    "donna-hq": {"project": "2074006f-69b0-4144-a838-8689385d1e97", "environment": "ecbca9d6-88af-497c-b3f8-c30b94acb769",
                 "service": "b2f35e0f-b652-43a9-bca0-cdf10b47a547", "url": "https://donna-hq-production.up.railway.app"},
}
KEYS = {name: "donna-hq" for name in (
    "ANTHROPIC_API_KEY", "RESEND_API_KEY", "MAIL_FROM",
    "COMFYUI_SELFHOST_URL", "COMFYUI_SELFHOST_TOKEN", "META_PAGE_TOKEN", "META_PAGE_ID", "META_IG_USER_ID", "META_APP_SECRET",
    "META_VERIFY_TOKEN", "META_APP_ID", "YOUTUBE_CLIENT_ID", "YOUTUBE_CLIENT_SECRET", "YOUTUBE_REFRESH_TOKEN", "TIKTOK_ACCESS_TOKEN",
    "TIKTOK_CLIENT_KEY", "TIKTOK_CLIENT_SECRET", "YOUTUBE_API_KEY",
    "NETLIFY_FORM_SECRET", "HEYGEN_API_KEY", "FAL_KEY", "HF_CREDENTIALS", "ARK_API_KEY", "ARK_IMAGE_MODEL", "DONNA_SUPABASE_URL", "DONNA_SUPABASE_KEY", "STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET",
    "TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN", "TWILIO_FROM_NUMBER", "RETELL_API_KEY", "CALCOM_API_KEY",
    "CALCOM_WEBHOOK_SECRET", "INBOUND_EMAIL_SECRET")}
# Dec 13 2026: Jarvis's own free-model keys (his free brain; auto_sync then copies them to Donna)
KEYS.update({name: "jarvis" for name in ("GROQ_API_KEY", "CEREBRAS_API_KEY", "OPENROUTER_API_KEY")})
GENERATED = ("DONNA_APP_KEY", "DONNA_ADMIN_TOKEN", "INBOUND_EMAIL_SECRET", "CALCOM_WEBHOOK_SECRET")
# Copied from Jarvis's own settings on /railway (owner, Dec 8: "why make new keys if we already have one"): Telegram so Donna can
# ping the owner, and the Claude / email keys Jarvis already holds. Values go straight from Jarvis's environment to Railway.
COPIED = {"TELEGRAM_BOT_TOKEN": "TELEGRAM_BOT_TOKEN", "DONNA_OWNER_CHAT_ID": "JARVIS_OWNER_ID",
          "ANTHROPIC_API_KEY": "ANTHROPIC_API_KEY", "RESEND_API_KEY": "RESEND_API_KEY", "MAIL_FROM": "MAIL_FROM",
          # free open models for Donna's inside work (same no-training providers as Jarvis's open brain)
          "GROQ_API_KEY": "GROQ_API_KEY", "CEREBRAS_API_KEY": "CEREBRAS_API_KEY", "OPENROUTER_API_KEY": "OPENROUTER_API_KEY"}
# The database too (same Supabase project), but only once Donna's table exists: before the DB release the app keeps its temp store.
DB_COPY = {"DONNA_SUPABASE_URL": "HQ_SUPABASE_URL", "DONNA_SUPABASE_KEY": "HQ_SUPABASE_SERVICE_KEY"}
REPORT_AT = (8, 20)     # Toronto time

_lookup = None          # bot.get_vault_secret_id(name) -> secret id or None
_http = None            # injectable for tests: (url, headers, body_bytes, method) -> (status, dict|bytes)


class RailwayError(Exception):
    pass


def configure(lookup, http=None) -> None:
    global _lookup, _http
    _lookup, _http = lookup, http


def _request(url: str, headers: dict, body: bytes | None, method: str):
    """HTTPS only, never follows a redirect (the bearer token can't be carried to another origin): the hands' shared opener."""
    headers = {"User-Agent": "Jarvis/1.0 (thedonnasystem)", **headers}   # Railway's edge refuses Python's default user agent (403)
    if _http:
        return _http(url, headers, body, method)
    import hq_hands_adapters
    st, data, _ = hq_hands_adapters.http(method, url, headers=headers, data=body, timeout=30)
    return st, data


def _secret(name: str) -> str | None:
    sid = _lookup(name) if _lookup else None
    return hq_hands.VAULT.get(sid) if sid else None


def _gql(query: str, variables: dict, token: str | None = None) -> dict:
    token = token or _secret(TOKEN_NAME)
    if not token:
        raise RailwayError("no Railway token yet: send /railway <token> (Railway > Account settings > Tokens)")
    st, body = _request(API, {"Authorization": "Bearer " + token, "Content-Type": "application/json"}, json.dumps({"query": query, "variables": variables}).encode(), "POST")
    if st != 200 or not isinstance(body, dict):
        raise RailwayError(f"Railway answered {st}")
    if body.get("errors"):
        raise RailwayError("Railway refused: " + "; ".join(str(e.get("message", ""))[:120] for e in body["errors"])[:300])
    return body.get("data") or {}


def check_token(token: str) -> str:
    """Prove the token can see the donna-hq project before keeping it."""
    d = _gql("query($id: String!) { project(id: $id) { name } }", {"id": SERVICES["donna-hq"]["project"]}, token)
    name = (d.get("project") or {}).get("name")
    if not name:
        raise RailwayError("that token cannot see the Donna project")
    return name


# Read-only deploy status for /deploys (Dec 13 2026): the services Jarvis's builder can change.
DEPLOY_WATCH = {"Jarvis": "354cdea5-2dc7-4a7c-8c2b-e9d3d759f690", "Donna's office": SERVICES["donna-hq"]["service"]}


def deploy_status() -> str:
    lines = []
    for label, sid in DEPLOY_WATCH.items():
        try:
            d = _gql("query($sid: String!) { deployments(first: 1, input: {serviceId: $sid}) { edges { node { status createdAt meta } } } }", {"sid": sid})
            edges = ((d.get("deployments") or {}).get("edges") or [])
            if not edges:
                lines.append(f"{label}: no deploys found")
                continue
            n = edges[0]["node"]
            msg = str((n.get("meta") or {}).get("commitMessage") or "").split("\n")[0][:70]
            lines.append(f"{label}: {n.get('status', '?')} ({str(n.get('createdAt', ''))[:16].replace('T', ' ')} UTC){' - ' + msg if msg else ''}")
        except Exception as e:
            lines.append(f"{label}: couldn't check ({e if isinstance(e, RailwayError) else type(e).__name__})")
    return "\n".join(lines)


def set_vars(service: str, values: dict) -> None:
    s = SERVICES[service]
    for k in values:
        if k not in KEYS and k not in GENERATED and k not in COPIED and k not in DB_COPY and k != "PUBLIC_URL":
            raise RailwayError(f"{k} is not a key Jarvis may set")
    _gql("mutation($input: VariableCollectionUpsertInput!) { variableCollectionUpsert(input: $input) }",
         {"input": {"projectId": s["project"], "environmentId": s["environment"], "serviceId": s["service"], "variables": values, "replace": False, "skipDeploys": False}})


def store(name: str, value: str, note: str) -> None:
    hq_hands.VAULT.store(name, hq_hands.A.Secret(value), note)


def save_token(token: str) -> str:
    project = check_token(token)
    store(TOKEN_NAME, token, "Railway API token (Jarvis sets keys on Donna's server)")
    return project


def donna_table_ready() -> bool:
    """True when the ws_donna_app_records table answers (the DB release has run)."""
    import os
    url, key = os.environ.get("HQ_SUPABASE_URL"), os.environ.get("HQ_SUPABASE_SERVICE_KEY")
    if not url or not key:
        return False
    try:
        st, _ = _request(url.rstrip("/") + "/rest/v1/ws_donna_app_records?select=id&limit=1", {"apikey": key, "Authorization": "Bearer " + key}, None, "GET")
        return st == 200
    except Exception:
        return False


def _donna_values() -> tuple[dict, list[str]]:
    """Everything Jarvis sets on donna-hq: her generated internal keys plus what Jarvis already has."""
    values, made = {}, []
    for name in GENERATED:
        v = _secret("donna-hq/" + name)
        if not v:
            v = secrets.token_urlsafe(32 if name == "DONNA_APP_KEY" else 36)
            store("donna-hq/" + name, v, f"{name} for the Donna app (generated by Jarvis)")
            made.append(name)
        values[name] = v
    values["PUBLIC_URL"] = SERVICES["donna-hq"]["url"]
    import os
    for name, src in COPIED.items():
        if os.environ.get(src):
            values[name] = os.environ[src]
    if donna_table_ready():
        for name, src in DB_COPY.items():
            values[name] = os.environ[src]
    return values, made


def bootstrap() -> list[str]:
    """Donna's own internal keys: generated here, kept in the vault, set on donna-hq. Never shown to anyone.
    Also copies what Jarvis already has (Telegram, Claude, free models, email, and the database once Donna's table exists)."""
    values, made = _donna_values()
    set_vars("donna-hq", values)
    _store_fp(values)
    return made


def _fp(values: dict) -> str:
    import hashlib
    import json
    return hashlib.sha256(json.dumps(values, sort_keys=True).encode()).hexdigest()


def _store_fp(values: dict) -> None:
    try:
        store("donna-hq/_SYNC_FP", _fp(values), "fingerprint of the keys last synced to Donna (not a secret)")
    except Exception:
        pass


def auto_sync() -> str:
    """Owner (Dec 13 2026): Jarvis copies new or changed keys to Donna by himself, so /railway is never needed again.
    Only when something changed (fingerprint), so Donna's server is not restarted for nothing. Needs the Railway token in the vault."""
    if not _secret(TOKEN_NAME):
        return "no railway token"
    values, made = _donna_values()
    if not made and _secret("donna-hq/_SYNC_FP") == _fp(values):
        return "unchanged"
    set_vars("donna-hq", values)
    _store_fp(values)
    return "synced"


async def auto_sync_job(context) -> None:
    import asyncio
    try:
        r = await asyncio.to_thread(auto_sync)
        if r == "synced":
            logger.info("Donna keys auto-synced")
    except Exception as e:
        logger.warning("Donna key auto-sync failed: %s", e if isinstance(e, RailwayError) else type(e).__name__)
    try:   # Owner (Dec 13 2026): approve / reject everything inside this chat. Jarvis handles the taps, so Donna switches to in-chat buttons.
        await asyncio.to_thread(donna_api, "POST", "/admin/office/telegram-buttons", {"inline": True})
    except Exception as e:
        logger.warning("could not switch Donna to in-chat buttons: %s", e if isinstance(e, RailwayError) else type(e).__name__)


def set_key(name: str, value: str) -> str:
    name = name.strip().upper()
    if name not in KEYS:
        raise RailwayError(f"I can only set these: {', '.join(sorted(KEYS))}")
    value = value.strip()
    if not value or len(value) > 4000:
        raise RailwayError("that value is empty or too long")
    store(f"{KEYS[name]}/{name}", value, f"{name} (owner pasted in Telegram)")
    set_vars(KEYS[name], {name: value})
    return KEYS[name]


def donna_api(method: str, path: str, body: dict | None = None):
    token = _secret("donna-hq/DONNA_ADMIN_TOKEN")
    if not token:
        raise RailwayError("Donna's admin key isn't set yet: send /railway <token> first")
    st, data = _request(SERVICES["donna-hq"]["url"] + "/api" + path, {"Authorization": "Bearer " + token, "Content-Type": "application/json"},
                        json.dumps(body).encode() if body is not None else None, method)
    if st >= 400 or not isinstance(data, (dict, list)):
        raise RailwayError(f"Donna app answered {st}" + (f": {data.get('error')}" if isinstance(data, dict) and data.get("error") else ""))
    return data


def launch_text() -> str:
    l = donna_api("GET", "/admin/launch")
    o = donna_api("GET", "/admin/office")
    lines = [f"Donna launch: {l['ready']} of {l['total']} done"]
    lines += [f"{'✅' if i['done'] else '⬜'} {i['label']}" + ("" if i["done"] else f" — {i['how']}") for i in l["items"]]
    p = o.get("prospects", {})
    lines += ["", f"Waiting for your OK: {o.get('approvals_waiting', 0)}", f"Prospects: {p.get('total', 0)} ({p.get('contacted', 0)} contacted, {p.get('replied', 0)} replied, {p.get('won', 0)} won)",
              f"AI today: ${o.get('spent_today_cents', 0) / 100:.2f} of ${o.get('budget_cents', 0) / 100:.2f}"]
    return "\n".join(lines)


# ---- Jarvis above Donna: the daily report, his orders, and the note to the owner ------------------------------------
_review = None          # injectable for tests: (report_text) -> {"orders": [...], "note": "..."}


def review(report_text: str) -> dict:
    """Jarvis reads Donna's report and decides up to 3 orders. No AI available -> no orders, the report still goes out."""
    if _review:
        return _review(report_text)
    try:
        import hq_engine
        text = hq_engine._complete(hq_engine.TIER_MODEL["cheap"],
            "You are Jarvis, chief of staff to Moe (owner of Donna.AI). Donna runs the Donna.AI office under you. Read her daily "
            "report and give her at most 3 short orders, only where the report shows a need. Orders must be things she can do "
            "herself: run one of her agents (scout, qualifier, writer, creator, renderer, analyst, health, backup, reflect), "
            "find prospects (niche + city + count), pause or resume emails/prospecting/content, set a prospect's stage, "
            "draft an offer, make a video, add a rule. Never order spending more, sending without Moe's approval, or anything "
            "that breaks the rules in her memory. Return ONLY JSON: {\"orders\":[\"...\"],\"note\":\"one line for Moe\"}",
            report_text[:6000] + _plan_context(), 800)[0]
        start, end = text.find("{"), text.rfind("}")
        try:
            out = json.loads(text[start:end + 1]) if start >= 0 and end > start else {}
        except ValueError:     # Dec 13 2026: a reply cut at the limit still gives its orders and note
            out = {"orders": re.findall(r'"((?:[^"\\]|\\.){8,300})"', text.split('"orders"', 1)[-1].split('"note"', 1)[0]),
                   "note": (re.search(r'"note"\s*:\s*"([^"]{0,300})', text) or [None, ""])[1]}
        return {"orders": [str(o)[:300] for o in (out.get("orders") or []) if str(o).strip()][:3], "note": str(out.get("note") or "")[:300]}
    except Exception as e:
        logger.warning("Jarvis review of Donna's report failed: %s", type(e).__name__)
        return {"orders": [], "note": ""}


def _today():
    from datetime import datetime
    from zoneinfo import ZoneInfo
    return datetime.now(ZoneInfo("America/Toronto")).date()


def _plan_context() -> str:
    try:
        import hq_plan
        return hq_plan.review_context(_today())
    except Exception:
        return ""


def _plan_lines(report_text: str, weekly: bool | None = None) -> list[str]:
    try:
        import hq_plan
        return hq_plan.status_lines(report_text, _today(), hq_plan.load_done(_secret), weekly)
    except Exception as e:
        logger.warning("plan status failed: %s", type(e).__name__)
        return []


def daily_round(force: bool = False) -> str | None:
    """Claim today's report (Donna hands it out once a day), give orders, return the message for the owner."""
    rep = donna_api("POST", "/admin/office/report/claim", {"by": "jarvis"})
    if not rep.get("first") and not force:
        return None
    r = review(rep.get("text", ""))
    done = []
    for o in r["orders"]:
        try:
            ans = donna_api("POST", "/admin/office/chat", {"message": o, "from": "jarvis"})
            done.append(f"• {o}\n  Donna: {str(ans.get('reply', ''))[:300]}")
        except Exception as e:
            done.append(f"• {o}\n  (didn't reach her: {e if isinstance(e, RailwayError) else type(e).__name__})")
    parts = [f"Donna's daily report ({rep.get('day', '')})", "", rep.get("text", "")]
    plan = _plan_lines(rep.get("text", ""))
    if plan:
        parts += [""] + plan
    if r.get("note"):
        parts += ["", "Jarvis: " + r["note"]]
    if done:
        parts += ["", "My orders to Donna:"] + done
    return "\n".join(parts)


async def daily_report_job(context) -> None:
    import asyncio
    import os
    from datetime import datetime
    from zoneinfo import ZoneInfo
    owner = os.environ.get("JARVIS_OWNER_ID")
    now = datetime.now(ZoneInfo("America/Toronto"))
    if not owner or (now.hour, now.minute) < REPORT_AT or not _secret("donna-hq/DONNA_ADMIN_TOKEN"):
        return
    try:
        text = await asyncio.to_thread(daily_round)
    except Exception as e:
        logger.warning("Donna daily report failed: %s", type(e).__name__)
        return
    if text:
        await context.bot.send_message(chat_id=int(owner), text=text[:4000])


# ---- Telegram commands (owner only) --------------------------------------------------------------------------
def _owner(update) -> bool:
    import hq_commands
    return hq_commands._owner(update)


async def _reply(update, text: str) -> None:
    await update.message.reply_text(text[:4000])


async def _delete(update) -> None:
    try:
        await update.message.delete()      # keys must not stay in the chat
    except Exception:
        pass


async def railway_cmd(update, context) -> None:
    if not _owner(update):
        return
    import asyncio
    args = list(context.args or [])
    await _delete(update)
    if not args and _secret(TOKEN_NAME):
        try:   # token already in the vault: just re-copy Donna's keys
            made = await asyncio.to_thread(bootstrap)
            await _reply(update, "Donna's keys re-synced from me" + (f" (new: {', '.join(made)})" if made else "") + ". Her server restarts in about a minute.")
        except Exception as e:
            await _reply(update, f"Couldn't sync: {e if isinstance(e, RailwayError) else type(e).__name__}")
        return
    if not args:
        await _reply(update, "Send /railway <token>. Make it in Railway: Account settings > Tokens > Create (no team). I'll delete your message and lock it away.")
        return
    try:
        project = await asyncio.to_thread(save_token, args[0])
        made = await asyncio.to_thread(bootstrap)
        import os
        copied = [n for n, src in COPIED.items() if os.environ.get(src)] + (list(DB_COPY) if await asyncio.to_thread(donna_table_ready) else [])
        db = "database connected" if "DONNA_SUPABASE_URL" in copied else "database NOT connected yet (run the DB release, then /railway again)"
        await _reply(update, f"Railway connected ({project}). Donna's internal keys are set{' (new: ' + ', '.join(made) + ')' if made else ''}; copied from me: "
                             f"{', '.join(n for n in copied if not n.startswith('DONNA_SUPABASE')) or 'nothing'}; {db}. Her server is restarting. "
                             "Still needed via /setkey: HEYGEN_API_KEY, FAL_KEY, ARK_API_KEY, CALCOM_API_KEY (her voice key goes in Railway directly).")
    except Exception as e:
        logger.warning("railway connect failed: %s", type(e).__name__)
        await _reply(update, f"Couldn't connect Railway: {e if isinstance(e, RailwayError) else type(e).__name__}")


async def setkey_cmd(update, context) -> None:
    if not _owner(update):
        return
    import asyncio
    args = list(context.args or [])
    await _delete(update)
    if len(args) < 2:
        await _reply(update, "Send /setkey NAME value, e.g. /setkey ANTHROPIC_API_KEY sk-ant-... (I delete your message). Names: " + ", ".join(sorted(KEYS)))
        return
    try:
        svc = await asyncio.to_thread(set_key, args[0], " ".join(args[1:]))
        await _reply(update, f"{args[0].upper()} is set on {svc} and locked in the vault. The server restarts in about a minute; send /donnaapp to see the checklist.")
    except Exception as e:
        logger.warning("setkey failed: %s", type(e).__name__)
        await _reply(update, f"Not set: {e if isinstance(e, RailwayError) else type(e).__name__}")


async def donnaapp_cmd(update, context) -> None:
    if not _owner(update):
        return
    import asyncio
    try:
        await _reply(update, await asyncio.to_thread(launch_text))
    except Exception as e:
        await _reply(update, f"Couldn't reach the Donna app: {e if isinstance(e, RailwayError) else type(e).__name__}")


async def donnasay_cmd(update, context) -> None:
    if not _owner(update):
        return
    import asyncio
    msg = " ".join(context.args or []).strip()
    if not msg:
        await _reply(update, "Send /donnasay <message>. Start with \"rule:\" to teach her something permanently.")
        return
    try:
        r = await asyncio.to_thread(donna_api, "POST", "/admin/office/chat", {"message": msg})
        await _reply(update, "Donna: " + str(r.get("reply", "")))
    except Exception as e:
        await _reply(update, f"Couldn't reach Donna: {e if isinstance(e, RailwayError) else type(e).__name__}")


async def plan_cmd(update, context) -> None:
    """/plan: where the $1M/month plan stands; /plan done <n> ticks an owner checklist item."""
    if not _owner(update):
        return
    import asyncio
    import hq_plan
    args = list(context.args or [])
    if len(args) >= 2 and args[0].lower() == "done" and args[1].isdigit():
        await _reply(update, await asyncio.to_thread(hq_plan.mark_done, int(args[1]), _secret, lambda n, v, note: store(n, v, note)))
        return
    try:
        rep = await asyncio.to_thread(donna_api, "GET", "/admin/office/report")
        text = rep.get("text", "")
    except Exception:
        text = ""
    await _reply(update, "\n".join(await asyncio.to_thread(_plan_lines, text, True)) or "Couldn't read the plan right now.")


async def donnareport_cmd(update, context) -> None:
    if not _owner(update):
        return
    import asyncio
    try:
        rep = await asyncio.to_thread(donna_api, "GET", "/admin/office/report")
        await _reply(update, f"Donna's report ({rep.get('day', '')})\n\n{rep.get('text', '')}")
    except Exception as e:
        await _reply(update, f"Couldn't reach Donna: {e if isinstance(e, RailwayError) else type(e).__name__}")


def register(app, CommandHandler) -> None:
    for name, fn in (("railway", railway_cmd), ("setkey", setkey_cmd), ("donnaapp", donnaapp_cmd), ("donnasay", donnasay_cmd),
                     ("donnareport", donnareport_cmd), ("plan", plan_cmd)):
        app.add_handler(CommandHandler(name, fn))
    if getattr(app, "job_queue", None):
        app.job_queue.run_repeating(daily_report_job, interval=1800, first=600, name="donna-daily-report")
        app.job_queue.run_repeating(auto_sync_job, interval=6 * 3600, first=180, name="donna-key-sync")
