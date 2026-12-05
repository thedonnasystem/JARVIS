-- Donna Proposal Follow-ups v1 (migrations/20261217_donna_proposal_followups_v1.sql). ONE transaction, rolled back. Fresh apply, repo root.
-- Proves: a sent proposal is followed up 3 days later (step 1), then 4 days after that follow-up was sent (step 2), then never again; it is never due while a
-- follow-up waits for the owner, after an email reply, after a new inquiry, for a won/lost lead, or when the owner rejected step 1; after both follow-ups and
-- 4 quiet days it shows as unanswered (no contact data) until the lead is closed; no API role reaches the functions; rollback drops them and re-applies twice.
begin;
create function pg_temp.due(p_email text) returns jsonb language sql as $$
  select (select e from jsonb_array_elements(public.donna_proposal_followups_due(25)) e join public.leads l on l.id = (e ->> 'lead')::uuid where l.email = p_email) $$;
create function pg_temp.unanswered(p_name text) returns jsonb language sql as $$
  select (select e from jsonb_array_elements(public.donna_proposals_unanswered(50)) e where e ->> 'name' = p_name) $$;
-- a sent (or waiting / rejected) email of a given purpose for a lead, as hq_mail leaves it. Outbox triggers are off for these fixture rows only.
create function pg_temp.sent(p_email text, p_purpose text, p_at timestamptz, p_status text default 'sent') returns void language plpgsql as $$
declare l public.leads; d uuid; o uuid;
begin
  select * into l from public.leads where email = p_email;
  insert into fz_donna.drafts (kind, channel, lead_id, subject, body, status) values ('follow_up_email', 'email', l.id, p_purpose, 'fixture body for ' || p_purpose, 'superseded') returning id into d;
  insert into public.outbox (venture_id, channel, to_ref, body, status, lead_id, sent_at)
    values (l.venture_id, 'email', p_email, 'fixture', p_status, l.id, case when p_status = 'sent' then p_at end) returning id into o;
  insert into fz_donna_rl.staged (draft_id, outbox_id, lead_id, purpose, staged_at) values (d, o, l.id, p_purpose, p_at - interval '1 hour');
end $$;
do $$
begin
  perform public.donna_ingest_inbound('booking', 'cal-pf1', now() - interval '20 days', 'Pat Lee', 'Pine Plumbing', 'pat@pf.example', null, false, null, true, 'Mon', null, null);
  perform public.donna_ingest_inbound('booking', 'cal-pf2', now() - interval '20 days', 'Sam', 'Oak Dental', 'sam@pf.example', null, false, null, true, 'Tue', null, null);
  perform public.donna_ingest_inbound('booking', 'cal-pf3', now() - interval '20 days', 'Kim', 'Fir Salon', 'kim@pf.example', null, false, null, true, 'Wed', null, null);
  perform public.donna_ingest_inbound('booking', 'cal-pf4', now() - interval '20 days', 'Dee', 'Elm Auto', 'dee@pf.example', null, false, null, true, 'Thu', null, null);
end $$;
set session_replication_role = replica;

-- P1 not before 3 days; step 1 after; nothing while it waits; step 2 four days after step 1 was SENT; then never; then unanswered until closed
do $$
begin
  perform pg_temp.sent('pat@pf.example', 'proposal', now() - interval '2 days');
  if pg_temp.due('pat@pf.example') is not null then raise exception 'P1 due before 3 days'; end if;
  update public.outbox set sent_at = now() - interval '12 days' where lead_id = (select id from public.leads where email = 'pat@pf.example');
  if (pg_temp.due('pat@pf.example') ->> 'step') is distinct from '1' then raise exception 'P1 step 1 %', pg_temp.due('pat@pf.example'); end if;
  if pg_temp.due('pat@pf.example') ? 'email' then raise exception 'P1 contact data'; end if;
  perform pg_temp.sent('pat@pf.example', 'proposal_followup', now(), 'draft');
  if pg_temp.due('pat@pf.example') is not null then raise exception 'P1 due while a follow-up waits for the owner'; end if;
  update public.outbox o set status = 'sent', sent_at = now() - interval '3 days' from fz_donna_rl.staged s where s.outbox_id = o.id and s.purpose = 'proposal_followup';
  if pg_temp.due('pat@pf.example') is not null then raise exception 'P1 step 2 before 4 days'; end if;
  update public.outbox o set sent_at = now() - interval '5 days' from fz_donna_rl.staged s where s.outbox_id = o.id and s.purpose = 'proposal_followup';
  if (pg_temp.due('pat@pf.example') ->> 'step') is distinct from '2' then raise exception 'P1 step 2 %', pg_temp.due('pat@pf.example'); end if;
  if pg_temp.unanswered('Pine Plumbing') is not null then raise exception 'P1 unanswered after one follow-up'; end if;
  perform pg_temp.sent('pat@pf.example', 'proposal_followup', now() - interval '5 days');
  if pg_temp.due('pat@pf.example') is not null then raise exception 'P1 a third follow-up'; end if;
  if pg_temp.unanswered('Pine Plumbing') ->> 'kind' is distinct from 'proposal_no_answer' then raise exception 'P1 not unanswered %', public.donna_proposals_unanswered(50); end if;
  if pg_temp.unanswered('Pine Plumbing') ? 'email' then raise exception 'P1 contact data in the stuck row'; end if;
  update public.leads set status = 'lost' where email = 'pat@pf.example';
  if pg_temp.unanswered('Pine Plumbing') is not null then raise exception 'P1 lost lead still listed'; end if;
end $$;

-- P2 an email reply, a new inquiry, a won lead or a rejected step 1 stop it
do $$
begin
  perform pg_temp.sent('sam@pf.example', 'proposal', now() - interval '5 days');
  insert into fz_donna_rp.seen (message_id, lead_id, kind, received_at) values ('msg-pf-sam', (select id from public.leads where email = 'sam@pf.example'), 'reply', now() - interval '1 day');
  if pg_temp.due('sam@pf.example') is not null then raise exception 'P2 due after a reply'; end if;
  perform pg_temp.sent('kim@pf.example', 'proposal', now() - interval '5 days');
  perform public.donna_ingest_inbound('website_form', 'nf-pf-kim', now() - interval '1 day', 'Kim', 'Fir Salon', 'kim@pf.example', null, false, null, false, null, null, 'question');
  if pg_temp.due('kim@pf.example') is not null then raise exception 'P2 due after a new inquiry'; end if;
  perform pg_temp.sent('dee@pf.example', 'proposal', now() - interval '10 days');
  perform pg_temp.sent('dee@pf.example', 'proposal_followup', now() - interval '9 days', 'rejected');
  if pg_temp.due('dee@pf.example') is not null then raise exception 'P2 a rejected step 1 was replaced'; end if;
  delete from fz_donna_rl.staged where purpose = 'proposal_followup' and lead_id = (select id from public.leads where email = 'dee@pf.example');
  if pg_temp.due('dee@pf.example') is null then raise exception 'P2 setup'; end if;
  update public.leads set status = 'won' where email = 'dee@pf.example';
  if pg_temp.due('dee@pf.example') is not null then raise exception 'P2 due for a won client'; end if;
end $$;
set session_replication_role = origin;

-- P3 no API role reaches the functions
do $$
declare r text; f regprocedure;
begin
  foreach r in array array['anon', 'authenticated', 'fz_jarvis', 'fz_office_agent', 'fz_auditor', 'backup_reader'] loop
    continue when not exists (select 1 from pg_roles where rolname = r);
    for f in select p.oid::regprocedure from pg_proc p where p.proname in ('donna_proposal_followups_due', 'donna_proposals_unanswered', 'proposal_state') loop
      if has_function_privilege(r, f, 'execute') then raise exception 'P3 % can execute %', r, f; end if;
    end loop;
  end loop;
end $$;

-- P4 rollback twice, re-apply twice
\set fz_in_txn 1
\ir ../ops/rollback_donna_proposal_followups.sql
\ir ../ops/rollback_donna_proposal_followups.sql
do $$ begin
  if exists (select 1 from pg_proc where proname in ('donna_proposal_followups_due', 'donna_proposals_unanswered', 'proposal_state')) then raise exception 'P4 functions left'; end if;
  if (select count(*) from public.audit_log where action = 'donna_proposal_followups_rollback') <> 1 then raise exception 'P4 audit rows'; end if;
end $$;
\ir ../migrations/20261217_donna_proposal_followups_v1.sql
\ir ../migrations/20261217_donna_proposal_followups_v1.sql
do $$ begin
  if to_regprocedure('public.donna_proposals_unanswered(integer)') is null then raise exception 'P4 re-apply'; end if;
end $$;
select 'donna_proposal_followups_check ok';
rollback;
