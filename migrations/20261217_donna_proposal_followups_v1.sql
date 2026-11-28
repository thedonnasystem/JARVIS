-- FENDEZY GROUP: "Donna Proposal Follow-ups v1": a proposal that was SENT and got no answer gets at most two short follow-ups (3 days after it, then 4 days
-- after the first one was sent), each staged for the owner's tap. After that the deal shows in /donna stuck as "proposal sent, no answer" with the owner's
-- next step (call them, or close it). Before this, a sent proposal was never followed up: hq_mail._mark_sent leaves a booked or replied lead alone, so the
-- cold follow-up chain never ran for it, and /donna stuck dropped it as soon as the proposal was staged.
-- ADDITIVE, after Donna Booking Misses v1 (20261216). Design: docs/architecture/DONNA_PROPOSAL_FOLLOWUPS_V1.md.
--   * donna_proposal_followups_due: leads whose latest SENT proposal has had no email reply, no new inquiry and no win/loss since, with the step (1 or 2)
--     that is due. A follow-up the owner rejected is never replaced. Lead refs only, no contact data.
--   * donna_proposals_unanswered: the deals where both follow-ups went out 4+ days ago with no reply (for /donna stuck and the 6 pm digest).
-- Read-only (two stable functions). The drafts go through donna_save_draft (consent, suppression, CASL floor) and the owner-tap outbox like every Donna email.
-- Nothing here sends, pays or deploys. Service path only. Ordered BEFORE the lockdown. Safe to re-run. Rollback: ops/rollback_donna_proposal_followups.sql.

set lock_timeout = '5s';

create or replace function fz_donna.proposal_state() returns table (lead_id uuid, proposal_sent_at timestamptz, n_followups bigint, last_followup_sent timestamptz,
                                                                    followup_waiting boolean, answered boolean)
language sql stable set search_path to 'pg_catalog' as $$
  with p as (
    select distinct on (s.lead_id) s.lead_id, o.sent_at
      from fz_donna_rl.staged s join public.outbox o on o.id = s.outbox_id
     where s.purpose = 'proposal' and o.status = 'sent' and o.sent_at is not null
     order by s.lead_id, o.sent_at desc)
  select p.lead_id, p.sent_at, count(o.id), max(o.sent_at), coalesce(bool_or(o.status in ('draft', 'qa_passed', 'approved')), false),
         exists (select 1 from fz_donna_rp.seen r where r.lead_id = p.lead_id and r.kind = 'reply' and r.received_at > p.sent_at)
         or exists (select 1 from fz_donna_rl.inbound i where i.lead_id = p.lead_id and i.received_at > p.sent_at)
    from p
    left join fz_donna_rl.staged s on s.lead_id = p.lead_id and s.purpose = 'proposal_followup' and s.staged_at > p.sent_at
    left join public.outbox o on o.id = s.outbox_id
   group by p.lead_id, p.sent_at
$$;
revoke all on function fz_donna.proposal_state() from public, anon, authenticated;

create or replace function public.donna_proposal_followups_due(p_limit integer default 10) returns jsonb
language plpgsql stable security definer set search_path to 'pg_catalog' as $$
declare n integer := least(greatest(coalesce(p_limit, 10), 1), 25);
begin
  perform fz_donna.guard();
  return coalesce((select jsonb_agg(jsonb_build_object('lead', x.lead_id, 'step', x.step) order by x.proposal_sent_at) from (
    select ps.lead_id, ps.n_followups + 1 step, ps.proposal_sent_at
      from fz_donna.proposal_state() ps
      join public.leads l on l.id = ps.lead_id
     where l.venture_id = fz_donna.donna_venture() and not l.do_not_contact and l.email is not null
       and l.status not in ('won', 'lost', 'do_not_contact')
       and nullif(btrim(coalesce(l.consent_basis, '')), '') is not null
       and not ps.answered and not ps.followup_waiting
       and not exists (select 1 from fz_donna.drafts d where d.lead_id = l.id and d.status = 'draft')
       and ((ps.n_followups = 0 and ps.proposal_sent_at < now() - interval '3 days')
            or (ps.n_followups = 1 and ps.last_followup_sent is not null and ps.last_followup_sent < now() - interval '4 days'))
     order by ps.proposal_sent_at limit n) x), '[]'::jsonb);
end $$;
revoke all on function public.donna_proposal_followups_due(integer) from public, anon, authenticated;

create or replace function public.donna_proposals_unanswered(p_limit integer default 10) returns jsonb
language plpgsql stable security definer set search_path to 'pg_catalog' as $$
declare n integer := least(greatest(coalesce(p_limit, 10), 1), 50);
begin
  perform fz_donna.guard();
  return coalesce((select jsonb_agg(jsonb_build_object('kind', 'proposal_no_answer', 'short_id', x.short_id, 'name', x.name, 'since', x.last_followup_sent,
                                                       'client_label', null) order by x.last_followup_sent) from (
    select l.short_id, l.name, ps.last_followup_sent
      from fz_donna.proposal_state() ps
      join public.leads l on l.id = ps.lead_id
     where l.venture_id = fz_donna.donna_venture() and not l.do_not_contact and l.status not in ('won', 'lost', 'do_not_contact')
       and not ps.answered and ps.n_followups >= 2 and ps.last_followup_sent < now() - interval '4 days'
     order by ps.last_followup_sent limit n) x), '[]'::jsonb);
end $$;
revoke all on function public.donna_proposals_unanswered(integer) from public, anon, authenticated;
