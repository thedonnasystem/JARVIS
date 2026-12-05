# Donna Booking Misses v1

**Job:** a cancelled or missed audit gets one "pick a new time" email instead of going cold. It follows Bookings v1 and Client Lifecycle v1.

## Why

Before this, an audit cancelled on the website calendar, or one the lead didn't show up for, stayed "booked":
- `/donna stuck` asked the owner for a proposal for a meeting that never happened;
- nobody asked the lead to rebook.

## Flow

```
Cal.com: the lead cancels, or the owner ticks "no-show" on the attendee
   → sync (every 5 minutes, read-only): GET /v2/bookings?status=cancelled|past&afterStart=<14 days ago>
   → donna_record_booking_miss('cal-<uid>', cancelled|no_show): recorded once; the lead goes booked → replied (unless booked again since)
   → tick (DONNA_AUTODRAFT=1, Donna active): ONE rebook email, staged for the owner's tap
   → the owner taps Approve → hq_mail sends it (CASL footer, suppression, caps, outreach gate as always)
```

## Rules

**What counts as a miss:**
- Only the audit event type counts (the same filter as Bookings v1). The owner's other bookings never come in.
- Only a booking Donna already ingested is recorded. Anything else returns `matched: false`.

**What is skipped:**
- a cancellation that was really a reschedule (`rescheduled` / `rescheduledToUid`): the new booking comes in as upcoming;
- a booking the host missed (`absentHost`): only the owner can apologise;
- anything older than 14 days.

**The email:**
- One email per miss, marked once (`donna_mark_miss_drafted`), never drafted twice.
- It leaves the cold follow-up chain alone: a `replied` lead is not prospecting, so `hq_mail._mark_sent` never sets it to `contacted`.
- A missed audit gets the rebook email *instead of* a "thanks for booking" reply, so a quick book-then-cancel never sends two emails.
- If the lead booked again since, nothing is sent and the lead stays `booked`.
- Text: no guilt, the booking link (or "reply with two or three times"), "reply later and we'll leave it there", the real setup deadline only, and the CASL footer.

**Consent:** unchanged. A calendar booking is an inquiry (implied, 6 months), and the draft goes through `donna_save_draft` (consent, suppression, CASL floor).

## Files

| File | Content |
|---|---|
| `migrations/20261216_donna_booking_misses_v1.sql` | `fz_donna_rl.booking_misses`, `donna_record_booking_miss`, `donna_booking_misses_due`, `donna_mark_miss_drafted` |
| `ops/rollback_donna_booking_misses.sql` | Archives to `fz_archive.donna_rl_booking_misses` and drops the 3 functions. Leads keep their status (each move has its audit row). `rollback_donna_revenue_loop.sql` also handles the new table |
| `sqltests/donna_booking_misses_check.sql` | M1–M5: once only, the stuck list, rebooked / do-not-contact / waiting draft, mark once, ACLs, rollback + re-apply |
| `hq_donna_revenue.py`, `test_hq_donna_revenue.py` | `calcom_misses`, the sync step, `rebook_email`, mode `rebook`, the tick job (4 tests) |
| `scripts/replica/donna_revenue_e2e.py` | Leg 11: Rae cancels; recorded; not stuck; one rebook email waits; the next tick adds nothing |

**Owner:** nothing new. It runs once `CALCOM_API_KEY` and the audit event are set (Bookings v1). To mark a no-show, tick the attendee in Cal.com.
