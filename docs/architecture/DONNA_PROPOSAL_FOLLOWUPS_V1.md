# Donna Proposal Follow-ups v1

**Job:** a sent proposal that gets no answer is followed up twice, then handed back to the owner. It follows Booking Misses v1.

## Why

Before this, nothing followed a proposal:
- `hq_mail._mark_sent` leaves a booked or replied lead alone, so the cold follow-up chain never ran for it;
- `/donna stuck` dropped the deal as soon as the proposal was staged.

Most deals close on a follow-up.

## Flow

```
proposal SENT (owner tapped Approve)
  + 3 days, no answer   → follow-up 1 ("any questions, or anything you'd change? quick call: <booking link>"), staged for the owner's tap
  + 4 days after it was SENT, still no answer → follow-up 2 ("reply yes to start, or later and we'll leave it there")
  + 4 more quiet days   → /donna stuck and the 6 pm digest: "proposal sent, no answer after 2 follow-ups: call them, or close it: /donna lost <#> | reason"
```

## Rules

**"No answer" means none of these happened after the proposal was sent:**
- an email reply (`fz_donna_rp.seen`);
- a new inquiry (form, call or booking);
- the lead was won, lost or marked do-not-contact.

**Limits:**
- At most 2 follow-ups.
- Never while one is waiting for the owner's tap.
- A follow-up the owner **rejected** is never replaced.

**Wording:**
- no new figures, no pressure;
- the setup-free line only until the real Dec 31 deadline;
- the CASL footer.

**Consent and sending:** unchanged. Drafts go through `donna_save_draft` and the owner-tap outbox.

**`/donna lost <#> | reason`:**
- the owner closes a deal that won't happen;
- the lead becomes `lost`, so no follow-up, rebook or nudge goes to it again;
- the reason is added to the lead's notes;
- nothing is deleted or sent.

## Files

| File | Content |
|---|---|
| `migrations/20261217_donna_proposal_followups_v1.sql` | `fz_donna.proposal_state()` and two read-only functions, `donna_proposal_followups_due` and `donna_proposals_unanswered` |
| `ops/rollback_donna_proposal_followups.sql` | Drops the 3 functions (no tables). Run before `rollback_donna_booking_misses.sql` |
| `sqltests/donna_proposal_followups_check.sql` | P1–P4: timing, never a third follow-up, reply / inquiry / won / rejected stop it, unanswered until closed, ACLs, rollback + re-apply |
| `hq_donna_revenue.py`, `test_hq_donna_revenue.py` | `proposal_followup_email`, mode `proposal_followup`, the tick job, `stuck_rows` merges the unanswered list, `lost_cmd` |
| `hq_commands.py` | `/donna lost` |
| `scripts/replica/donna_revenue_e2e.py` | Leg 12: Lee's proposal is approved and sent, nothing before 3 days, then exactly one follow-up waits for the tap |
