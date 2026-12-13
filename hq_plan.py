"""
The $1M/month plan inside Jarvis (owner, Dec 13 2026: "incorporate the 1M a month plan to the build").

The plan itself is the doc "Donna.AI: the $1M/month plan" (Dec 9 2026). Jarvis carries its numbers and holds Donna and the owner to them:
  * every daily Donna round ends with where the plan stands: phase, gate progress, days left;
  * Mondays add the weekly scoreboard (Donna's last-7-days numbers against the Phase 1 weekly targets) and the owner's open checklist;
  * Jarvis's orders to Donna are written with the plan's targets in view;
  * /plan shows it any time, /plan done <n> ticks an owner checklist item.

Numbers here are the plan's own targets (planning assumptions), never presented as results.
"""
from __future__ import annotations

import json
import re
from datetime import date

PHASES = [
    {"n": 1, "name": "Prove it", "start": date(2026, 12, 1), "end": date(2027, 3, 31), "mrr": (0, 10_000),
     "gate": "20 paying clients and 3 case studies with numbers", "gate_clients": 20},
    {"n": 2, "name": "Repeat it", "start": date(2027, 4, 1), "end": date(2027, 12, 31), "mrr": (10_000, 100_000),
     "gate": "$100k a month and under 5% cancelling a month", "gate_clients": 120},
    {"n": 3, "name": "Scale it", "start": date(2028, 1, 1), "end": date(2029, 6, 30), "mrr": (100_000, 1_000_000),
     "gate": "$1M a month", "gate_clients": 1200},
]
# Phase 1 weekly scoreboard targets, from the plan: (label, key in Donna's 7-day line, target, higher is better)
WEEKLY = [
    ("Leak Reports made", "leaks", 100, True),
    ("Emails sent", "sent", 100, True),
    ("Replies", "replies", 3, True),
    ("Audits booked", "booked", 6, True),
    ("Clients won", "won", 1, True),
]
CHECKLIST = [
    "Mailing address (P.O. box) for outreach emails",
    "A domain for Donna",
    "Resend account + key (/setkey RESEND_API_KEY)",
    "Website hosting choice",
    "Approve the first 20 Donna emails in Donna HQ",
    "Top up fal, or switch videos to HeyGen only",
    "Connect Instagram/Facebook, TikTok and YouTube",
    "Stripe account for payments",
    "GitHub machine-account token for the builder pipeline",
    "Approve PR #72 on GitHub",
    "Activate Seedream on BytePlus",
    "Work the warm list: Mikey, Zo, Mos BBQ, Ibro, Abdel, Sunni, Alex",
]
_SEVEN = re.compile(r"(?:Last 7 days|WEEKLY SCOREBOARD):\s*(\d+) prospects found, (\d+) Leak Reports made, (\d+) emails sent, (\d+) reports opened, "
                    r"(\d+) replies, (\d+) audits booked, (\d+) won", re.I)
_CLIENTS = re.compile(r"Clients:\s*(\d+) active", re.I)


def phase_for(today: date) -> dict:
    for p in PHASES:
        if today <= p["end"]:
            return p
    return PHASES[-1]


def parse_report(text: str) -> dict:
    """Donna's own numbers from her daily report text (Donna's brief writes the 7-day line)."""
    out = {}
    m = _SEVEN.search(text or "")
    if m:
        out.update(dict(zip(("found", "leaks", "sent", "opened", "replies", "booked", "won"), map(int, m.groups()))))
    c = _CLIENTS.search(text or "")
    if c:
        out["clients"] = int(c.group(1))
    return out


def status_lines(report_text: str, today: date, done: set[int] | None = None, weekly: bool | None = None) -> list[str]:
    p = phase_for(today)
    nums = parse_report(report_text)
    days = (p["end"] - today).days
    lines = [f"Plan ($1M/month) · Phase {p['n']}: {p['name']} · ${p['mrr'][0]:,} to ${p['mrr'][1]:,} a month by {p['end']:%b %d, %Y} ({days} days left)."]
    if "clients" in nums:
        lines.append(f"Gate {p['n']}: {p['gate']}. Paying clients now: {nums['clients']} of {p['gate_clients']}.")
    else:
        lines.append(f"Gate {p['n']}: {p['gate']}.")
    if weekly if weekly is not None else today.weekday() == 0:
        if nums:
            lines.append("This week vs the plan:")
            for label, key, target, up in WEEKLY:
                v = nums.get(key)
                if v is None:
                    continue
                ok = v >= target if up else v <= target
                lines.append(f"  {'✓' if ok else '✗'} {label}: {v} (target {target})")
            if nums.get("sent"):
                lines.append(f"  Reply rate: {round(100 * nums.get('replies', 0) / nums['sent'])}% (target 3%)")
        open_items = [(i + 1, t) for i, t in enumerate(CHECKLIST) if (i + 1) not in (done or set())]
        if open_items:
            lines.append(f"Waiting on you ({len(open_items)}), tick with /plan done <n>:")
            lines += [f"  {i}. {t}" for i, t in open_items]
    return lines


def review_context(today: date) -> str:
    """Plan targets for Jarvis's daily orders to Donna."""
    p = phase_for(today)
    t = "; ".join(f"{label} {target}/week" for label, _, target, _ in WEEKLY)
    return (f"\nThe company plan: Phase {p['n']} ({p['name']}), goal ${p['mrr'][1]:,} a month by {p['end']:%b %d, %Y}; gate: {p['gate']}. "
            f"Weekly targets: {t}. Push Donna toward the target that is furthest behind; the fastest money is the warm list and audits booked.")


def load_done(secret) -> set[int]:
    try:
        return set(json.loads(secret("plan/checklist_done") or "[]"))
    except (ValueError, TypeError):
        return set()


def mark_done(n: int, secret, store) -> str:
    if not 1 <= n <= len(CHECKLIST):
        return f"Pick a number from 1 to {len(CHECKLIST)}."
    done = load_done(secret) | {n}
    store("plan/checklist_done", json.dumps(sorted(done)), "owner checklist items ticked off (not a secret)")
    return f"Ticked: {CHECKLIST[n - 1]}. {len(CHECKLIST) - len(done)} left."
