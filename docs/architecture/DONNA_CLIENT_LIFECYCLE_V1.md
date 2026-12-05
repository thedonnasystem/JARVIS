# Donna Client Lifecycle v1

**Job:** a client who stops paying stops costing money. Pause, resume or cancel a client's Donna phone line from Telegram. It follows Client Agents v1 (#64).

## Why

Before this, a client's agent answered their Retell number forever, and the monthly report kept being drafted:
- a client who stopped paying kept using call minutes on the owner's Retell account;
- a churned client still got report emails, waiting for the owner's tap;
- nothing showed who had left.

## Flow

```
/donna clients                                    every client: active / paused / cancelled, agent, last report, churn in the last 30 days
                                                  + "Signed: $X a month" = the latest /donna won amount of each ACTIVE client (Stripe shows what's paid)
/donna client Pine Plumbing pause | unpaid Dec 1  preview: which numbers it answers, what happens, a 6-character confirm code (changes daily)
/donna client Pine Plumbing pause <code> | ...    Donna comes off those numbers on Retell; reports pause; the exact bindings are kept
/donna client Pine Plumbing resume <code>         puts back exactly what was taken off; reports start again
/donna client Pine Plumbing cancel <code> | ...   like pause, but final; the reply lists the owner's money steps (Stripe, Retell number)
```

## Rules

- **Only this client's agent comes off.** If a number is shared with other agents, they stay, re-weighted to add up to 1 (Retell's rule). A number this agent doesn't answer is never touched.
- **Exact restore.** Pause keeps each number's full `inbound_agents` list. Resume writes that list back.
- **Cancel is final.** A returning client is onboarded again (`/donna intake`, then `/donna agent`).
- **Stopping always works.** The status change doesn't require Donna to be active, so stopping costs never depends on her state.
- **Partial failure is recorded.** If Retell refuses one number midway, the numbers already taken off are recorded, so a resume can still put them back. The reply says what's left.
- **Money stays with the owner.**
  - Jarvis never calls Stripe. The cancel reply tells the owner to cancel the subscription in Stripe himself.
  - Releasing the Retell number (it has a monthly fee) is also his step.
  - The Retell agent itself is free and stays.
- **No report for a paused or cancelled client.** The tick skips them, and the database refuses the report too.
- **History.** Every change writes one `fz_donna_ca.status_events` row and one audit row.

## Files

| File | Content |
|---|---|
| `migrations/20261215_donna_client_lifecycle_v1.sql` | Status columns on `fz_donna_ca.agents`, `status_events`, `donna_set_client_status`, the list with status, the report refusal |
| `ops/rollback_donna_client_lifecycle.sql` | Archives the history to `fz_archive.donna_ca_status_events`, restores the v1 bodies, keeps the columns. Run before `rollback_donna_client_agents.sql` (which now also handles the new table) |
| `sqltests/donna_client_lifecycle_check.sql` | L1–L8: pause, refusals, exact resume, final cancel, works while dormant, ACLs, rollback + re-apply, the v1 rollback still clean |
| `hq_donna_agents.py`, `test_hq_donna_agents.py` | `clients_text`, `client_cmd`, `numbers_for`, `without`; 8 tests (fake Retell) |
| `hq_commands.py` | `/donna clients`, `/donna client …` |
| `scripts/replica/donna_revenue_e2e.py` | Leg 10: create Pat's agent, then pause, no report, resume, cancel, roster |

## Retell API used

- `GET /list-phone-numbers`
- `PATCH /update-phone-number/{number}` with `inbound_agents`:
  - the weighted list that replaced `inbound_agent_id` on 2026-03-31;
  - `null` when no agent is left;
  - the old single-id shape is still read.

**Rollback:** run `ops/rollback_donna_client_lifecycle.sql`, then revert the code commit. A paused client's numbers stay detached: their bindings are kept in the `agents.detached` column and in the archive.
