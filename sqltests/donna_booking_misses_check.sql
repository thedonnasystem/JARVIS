-- Donna Booking Misses v1 (migrations/20261216_donna_booking_misses_v1.sql). ONE transaction, rolled back. Fresh apply, repo root.
-- Proves: a cancelled or missed calendar booking is recorded once, only for a booking Donna ingested; the lead leaves 'booked' (so /donna stuck stops asking
-- for a proposal) unless it booked again since; the due list shows it once, never for a lead booked again, a do-not-contact lead or one with a draft waiting;
-- a miss is marked drafted once and only with that lead's draft; no API role reaches the table or the functions; rollback archives the rows, drops the
-- functions, keeps the leads, and re-applies twice.
begin;
create function pg_temp.bot(p_sql text) returns text language plpgsql as $$
declare r text;
begin
  begin execute p_sql into r; exception when others then return 'ERR:' || sqlerrm; end;
  return 'OK:' || coalesce(r, '');
end $$;
create function pg_temp.expect(p_tag text, p_got text, p_like text) returns void language plpgsql as $$
begin
  if p_got is null or p_got not like p_like then raise exception '% expected [%] got [%]', p_tag, p_like, p_got; end if;
end $$;
create function pg_temp.due() returns jsonb language sql as $$ select public.donna_booking_misses_due(25) $$;
create function pg_temp.in_due(p_email text) returns boolean language sql as $$
  select exists (select 1 from jsonb_array_elements(public.donna_booking_misses_due(25)) e join public.leads l on l.id = (e ->> 'lead')::uuid where l.email = p_email) $$;

-- M1 a cancelled booking: recorded once, the lead leaves 'booked', stuck stops asking for a proposal; unknown refs and kinds
do $$
declare r jsonb; l public.leads;
begin
  perform public.donna_ingest_inbound('booking', 'cal-m1', now() - interval '3 days', 'Rae Moss', 'Moss Roofing', 'rae@moss.example', null, false, null, true,
                                      'Thu Dec 3, 10 AM', null, null, now() - interval '2 days');
  if not exists (select 1 from jsonb_array_elements(public.donna_stuck_deals(50)) e where e ->> 'name' = 'Moss Roofing') then raise exception 'M1 setup: not stuck'; end if;
  r := public.donna_record_booking_miss('cal-m1', 'cancelled');
  if not (r ->> 'matched')::boolean or (r ->> 'duplicate')::boolean or not (r ->> 'moved_to_replied')::boolean then raise exception 'M1 %', r; end if;
  select * into l from public.leads where email = 'rae@moss.example';
  if l.status <> 'replied' then raise exception 'M1 status %', l.status; end if;
  if exists (select 1 from jsonb_array_elements(public.donna_stuck_deals(50)) e where e ->> 'name' = 'Moss Roofing') then raise exception 'M1 still stuck'; end if;
  if not (public.donna_record_booking_miss('cal-m1', 'no_show') ->> 'duplicate')::boolean then raise exception 'M1 second record not a duplicate'; end if;
  if (public.donna_record_booking_miss('cal-nope', 'cancelled') ->> 'matched')::boolean then raise exception 'M1 unknown ref matched'; end if;
  perform pg_temp.expect('M1 kind', pg_temp.bot($q$select public.donna_record_booking_miss('cal-m1', 'late')::text$q$), 'ERR:refused: unknown miss kind%');
  if (select count(*) from public.audit_log where action = 'donna_booking_miss' and target = 'leads/' || l.id) <> 1 then raise exception 'M1 audit'; end if;
end $$;

-- M2 due once; booked again since -> stays booked and never due; do-not-contact never due
do $$
declare r jsonb;
begin
  if not pg_temp.in_due('rae@moss.example') then raise exception 'M2 not due %', pg_temp.due(); end if;
  r := (select e from jsonb_array_elements(pg_temp.due()) e join public.leads l on l.id = (e ->> 'lead')::uuid where l.email = 'rae@moss.example');
  if r ->> 'kind' <> 'cancelled' or r ->> 'appointment' <> 'Thu Dec 3, 10 AM' or r ? 'email' then raise exception 'M2 row %', r; end if;
  perform public.donna_ingest_inbound('booking', 'cal-k1', now() - interval '2 days', 'Kim', 'Fir Salon', 'kim@fir.example', null, false, null, true, 'Mon', null, null);
  perform public.donna_ingest_inbound('booking', 'cal-k2', now() - interval '1 day', 'Kim', 'Fir Salon', 'kim@fir.example', null, false, null, true, 'Fri', null, null);
  r := public.donna_record_booking_miss('cal-k1', 'cancelled');
  if (r ->> 'moved_to_replied')::boolean or (select status from public.leads where email = 'kim@fir.example') <> 'booked' then raise exception 'M2 rebooked lead moved %', r; end if;
  if pg_temp.in_due('kim@fir.example') then raise exception 'M2 rebooked lead due'; end if;
  perform public.donna_ingest_inbound('booking', 'cal-d1', now() - interval '2 days', 'Dee', 'Elm Auto', 'dee@elm.example', null, false, null, true, 'Tue', null, null);
  perform public.donna_record_booking_miss('cal-d1', 'no_show');
  update public.leads set do_not_contact = true where email = 'dee@elm.example';
  if pg_temp.in_due('dee@elm.example') then raise exception 'M2 do-not-contact due'; end if;
end $$;

-- M3 a waiting draft hides it; marked drafted once, only with this lead's draft
do $$
declare m uuid; v_lead uuid := (select id from public.leads where email = 'rae@moss.example'); d uuid; other uuid;
begin
  m := (select (e ->> 'miss')::uuid from jsonb_array_elements(pg_temp.due()) e where (e ->> 'lead')::uuid = v_lead);
  insert into fz_donna.drafts (kind, channel, lead_id, subject, body, status) values ('follow_up_email', 'email', v_lead, 'x', 'a waiting draft for this lead', 'draft') returning id into d;
  if pg_temp.in_due('rae@moss.example') then raise exception 'M3 due while a draft waits'; end if;
  insert into fz_donna.drafts (kind, channel, lead_id, subject, body, status)
    values ('follow_up_email', 'email', (select id from public.leads where email = 'kim@fir.example'), 'x', 'a draft for another lead', 'superseded') returning id into other;
  perform pg_temp.expect('M3 other', pg_temp.bot(format($q$select public.donna_mark_miss_drafted(%L, %L)::text$q$, m, other)), 'ERR:refused: the draft is not for this lead%');
  if (public.donna_mark_miss_drafted(m, d) ->> 'duplicate')::boolean then raise exception 'M3 first mark'; end if;
  if not (public.donna_mark_miss_drafted(m, d) ->> 'duplicate')::boolean then raise exception 'M3 second mark'; end if;
  update fz_donna.drafts set status = 'superseded' where id = d;
  if pg_temp.in_due('rae@moss.example') then raise exception 'M3 drafted miss still due'; end if;
  perform pg_temp.expect('M3 unknown', pg_temp.bot(format($q$select public.donna_mark_miss_drafted(%L, %L)::text$q$, gen_random_uuid(), d)), 'ERR:refused: unknown miss%');
end $$;

-- M4 no API role reaches the table or the functions
do $$
declare r text; f regprocedure;
begin
  foreach r in array array['anon', 'authenticated', 'fz_jarvis', 'fz_office_agent', 'fz_auditor', 'backup_reader'] loop
    continue when not exists (select 1 from pg_roles where rolname = r);
    if has_table_privilege(r, 'fz_donna_rl.booking_misses', 'select') then raise exception 'M4 % reads misses', r; end if;
    for f in select p.oid::regprocedure from pg_proc p where p.pronamespace = 'public'::regnamespace
               and p.proname in ('donna_record_booking_miss', 'donna_booking_misses_due', 'donna_mark_miss_drafted') loop
      if has_function_privilege(r, f, 'execute') then raise exception 'M4 % can execute %', r, f; end if;
    end loop;
  end loop;
end $$;

-- M5 rollback twice: rows archived, functions gone, leads kept; re-apply twice
\set fz_in_txn 1
\ir ../ops/rollback_donna_booking_misses.sql
\ir ../ops/rollback_donna_booking_misses.sql
do $$
begin
  if to_regclass('fz_donna_rl.booking_misses') is not null then raise exception 'M5 table left'; end if;
  if exists (select 1 from pg_proc where proname in ('donna_record_booking_miss', 'donna_booking_misses_due', 'donna_mark_miss_drafted')) then raise exception 'M5 functions left'; end if;
  if (select count(*) from fz_archive.donna_rl_booking_misses) <> 3 then raise exception 'M5 not archived'; end if;
  if (select status from public.leads where email = 'rae@moss.example') <> 'replied' then raise exception 'M5 lead changed'; end if;
  if (select count(*) from public.audit_log where action = 'donna_booking_misses_rollback') <> 1 then raise exception 'M5 audit rows'; end if;
end $$;
\ir ../migrations/20261216_donna_booking_misses_v1.sql
\ir ../migrations/20261216_donna_booking_misses_v1.sql
do $$ begin
  if to_regprocedure('public.donna_booking_misses_due(integer)') is null then raise exception 'M5 re-apply'; end if;
end $$;
select 'donna_booking_misses_check ok';
rollback;
