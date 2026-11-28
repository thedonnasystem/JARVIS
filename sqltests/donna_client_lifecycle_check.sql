-- Donna Client Lifecycle v1 (migrations/20261215_donna_client_lifecycle_v1.sql). ONE transaction, rolled back. Fresh apply, repo root.
-- Proves: pause keeps the exact detached Retell bindings and blocks the monthly report; pausing twice, a bad status or bad bindings are refused; resume hands
-- back exactly what was detached and allows reports again; cancel is final; a client can be stopped while Donna is dormant; every change is one history row and
-- one audit row; no API role reaches the history or the function; rollback archives the history, keeps the columns, restores the Client Agents v1 bodies, and
-- re-applies twice; the Client Agents v1 rollback still leaves nothing behind with the new table present.
begin;
create function pg_temp.bot(p_sql text) returns text language plpgsql as $$
declare r text;
begin
  begin execute p_sql into r; exception when others then return 'ERR:' || sqlerrm; end;
  return 'OK:' || coalesce(r, '');
end $$;
create function pg_temp.j(p text) returns jsonb language sql as $$ select case when p like 'OK:%' then substr(p, 4)::jsonb end $$;
create function pg_temp.expect(p_tag text, p_got text, p_like text) returns void language plpgsql as $$
begin
  if p_got is null or p_got not like p_like then raise exception '% expected [%] got [%]', p_tag, p_like, p_got; end if;
end $$;
insert into auth.users (id, email) values ('99999999-9999-9999-9999-99999999c101', 'lc-owner@example.invalid') on conflict do nothing;
insert into public.app_owners (email) values ('lc-owner@example.invalid') on conflict do nothing;
select set_config('app.uid', '99999999-9999-9999-9999-99999999c101', true);
create temp table lc_fix as select gen_random_uuid() i1, gen_random_uuid() i2, null::uuid a1, null::uuid a2;
insert into fz_donna.intakes (id, client_label, reception_config, site_json, status)
  select i1, 'Pine Plumbing', '{"business_name":"Pine Plumbing","timezone":"America/Toronto","hours":{},"services":[],"faqs":[],"escalation_number":"","booking":{},"voice":{}}'::jsonb, '{}'::jsonb, 'draft' from lc_fix
  union all
  select i2, 'Oak Dental', '{"business_name":"Oak Dental","timezone":"America/Toronto","hours":{},"services":[],"faqs":[],"escalation_number":"","booking":{},"voice":{}}'::jsonb, '{}'::jsonb, 'draft' from lc_fix;

do $$
declare v1 uuid; v2 uuid;
begin
  perform public.fz_owner_set_office_status('donna', 'active');
  update fz_office_os.fz_office_profiles set manager = coalesce(manager, 'lc manager'), status = 'active', activated_at = now() where slug = 'donna';
  v1 := (public.donna_record_client_agent((select i1 from lc_fix), 'agent_pine01', 'llm_pine01', repeat('a', 64)) ->> 'agent')::uuid;
  v2 := (public.donna_record_client_agent((select i2 from lc_fix), 'agent_oak001', 'llm_oak001', repeat('b', 64)) ->> 'agent')::uuid;
  update lc_fix set a1 = v1, a2 = v2;
  if (select status from fz_donna_ca.agents where id = v1) <> 'active' then raise exception 'L0 new agent is not active'; end if;
end $$;

-- L1 pause: the bindings are kept exactly, the list shows it, the report is refused
do $$
declare r jsonb; a uuid := (select a1 from lc_fix);
begin
  r := public.donna_set_client_status(a, 'paused', 'unpaid since Dec 1',
         '[{"number": "+16135550100", "inbound_agents": [{"agent_id": "agent_pine01", "weight": 1}]}]'::jsonb);
  if r ->> 'from' <> 'active' or r ->> 'to' <> 'paused' then raise exception 'L1 %', r; end if;
  r := (select e from jsonb_array_elements(public.donna_client_agents()) e where e ->> 'id' = a::text);
  if r ->> 'status' <> 'paused' or r ->> 'status_note' <> 'unpaid since Dec 1' or r -> 'detached' -> 0 ->> 'number' <> '+16135550100' then raise exception 'L1 list %', r; end if;
  perform pg_temp.expect('L1 report', pg_temp.bot(format($q$select public.donna_record_client_report(%L, '2026-11', null, '{}')::text$q$, a)), 'ERR:refused: the client agent is paused%');
end $$;

-- L2 refusals
do $$
declare a uuid := (select a1 from lc_fix);
begin
  perform pg_temp.expect('L2 twice', pg_temp.bot(format($q$select public.donna_set_client_status(%L, 'paused', null, '[]')::text$q$, a)), 'ERR:refused: Pine Plumbing is already paused%');
  perform pg_temp.expect('L2 status', pg_temp.bot(format($q$select public.donna_set_client_status(%L, 'deleted', null, '[]')::text$q$, a)), 'ERR:refused: unknown status%');
  perform pg_temp.expect('L2 number', pg_temp.bot(format($q$select public.donna_set_client_status(%L, 'cancelled', null, '[{"number": "6135550100", "inbound_agents": []}]')::text$q$, a)),
                         'ERR:refused: detached must be%');
  perform pg_temp.expect('L2 shape', pg_temp.bot(format($q$select public.donna_set_client_status(%L, 'cancelled', null, '{"number": "+16135550100"}')::text$q$, a)), 'ERR:refused: detached must be%');
  perform pg_temp.expect('L2 unknown', pg_temp.bot(format($q$select public.donna_set_client_status(%L, 'paused', null, '[]')::text$q$, gen_random_uuid())), 'ERR:refused: unknown client agent%');
end $$;

-- L3 resume hands back exactly what was detached; reports work again
do $$
declare r jsonb; a uuid := (select a1 from lc_fix);
begin
  r := public.donna_set_client_status(a, 'active', 'paid', null);
  if r -> 'restore' <> '[{"number": "+16135550100", "inbound_agents": [{"agent_id": "agent_pine01", "weight": 1}]}]'::jsonb then raise exception 'L3 restore %', r; end if;
  if (select detached from fz_donna_ca.agents where id = a) <> '[]'::jsonb then raise exception 'L3 detached not cleared'; end if;
  if (public.donna_record_client_report(a, '2026-11', null, '{"calls": 2}') ->> 'duplicate')::boolean then raise exception 'L3 report'; end if;
end $$;

-- L4 cancel is final
do $$
declare a uuid := (select a1 from lc_fix);
begin
  perform public.donna_set_client_status(a, 'cancelled', 'moved to another provider', '[]');
  perform pg_temp.expect('L4 resume', pg_temp.bot(format($q$select public.donna_set_client_status(%L, 'active', null, null)::text$q$, a)), 'ERR:refused: Pine Plumbing is cancelled%');
  perform pg_temp.expect('L4 report', pg_temp.bot(format($q$select public.donna_record_client_report(%L, '2026-12', null, '{}')::text$q$, a)), 'ERR:refused: the client agent is cancelled%');
  if (select count(*) from fz_donna_ca.status_events where agent_id = a) <> 3 then raise exception 'L4 history'; end if;
  if (select count(*) from public.audit_log where action = 'donna_client_status' and target = 'fz_donna_ca.agents/' || a) <> 3 then raise exception 'L4 audit'; end if;
end $$;

-- L5 a client can be stopped while Donna is dormant (stopping costs must always work); a paused client cancelled keeps both sets of bindings
do $$
declare a uuid := (select a2 from lc_fix);
begin
  perform public.donna_set_client_status(a, 'paused', null, '[{"number": "+16135550200", "inbound_agents": [{"agent_id": "agent_oak001", "weight": 1}]}]');
  perform public.fz_owner_set_office_status('donna', 'dormant');
  update fz_office_os.fz_office_profiles set status = 'dormant' where slug = 'donna';
  perform public.donna_set_client_status(a, 'cancelled', null, '[{"number": "+16135550201", "inbound_agents": [{"agent_id": "agent_oak001", "weight": 1}]}]');
  if (select jsonb_array_length(detached) from fz_donna_ca.agents where id = a) <> 2 then raise exception 'L5 bindings not kept'; end if;
end $$;

-- L6 no API role reaches the history or the function
do $$
declare r text;
begin
  foreach r in array array['anon', 'authenticated', 'fz_jarvis', 'fz_office_agent', 'fz_auditor', 'backup_reader'] loop
    continue when not exists (select 1 from pg_roles where rolname = r);
    if has_function_privilege(r, 'public.donna_set_client_status(uuid, text, text, jsonb)', 'execute') then raise exception 'L6 % can execute', r; end if;
    if has_table_privilege(r, 'fz_donna_ca.status_events', 'select') then raise exception 'L6 % reads history', r; end if;
  end loop;
end $$;

-- L7 rollback twice: history archived, function gone, columns kept, old bodies back; re-apply twice
\set fz_in_txn 1
\ir ../ops/rollback_donna_client_lifecycle.sql
\ir ../ops/rollback_donna_client_lifecycle.sql
do $$
begin
  if to_regprocedure('public.donna_set_client_status(uuid, text, text, jsonb)') is not null then raise exception 'L7 function left'; end if;
  if to_regclass('fz_donna_ca.status_events') is not null then raise exception 'L7 history left'; end if;
  if (select count(*) from fz_archive.donna_ca_status_events) <> 5 then raise exception 'L7 not archived'; end if;
  if (select status from fz_donna_ca.agents where id = (select a1 from lc_fix)) <> 'cancelled' then raise exception 'L7 column lost'; end if;
  if public.donna_client_agents() -> 0 ? 'status' then raise exception 'L7 old list body not restored'; end if;
  if (select count(*) from public.audit_log where action = 'donna_client_lifecycle_rollback') <> 1 then raise exception 'L7 audit rows'; end if;
end $$;
\ir ../migrations/20261215_donna_client_lifecycle_v1.sql
\ir ../migrations/20261215_donna_client_lifecycle_v1.sql
do $$
begin
  if to_regprocedure('public.donna_set_client_status(uuid, text, text, jsonb)') is null then raise exception 'L7 re-apply'; end if;
  if (select e ->> 'status' from jsonb_array_elements(public.donna_client_agents()) e where e ->> 'client_label' = 'Pine Plumbing') <> 'cancelled' then raise exception 'L7 status after re-apply'; end if;
end $$;

-- L8 the Client Agents v1 rollback still leaves nothing behind with the history table present
\ir ../ops/rollback_donna_client_agents.sql
do $$
begin
  if to_regnamespace('fz_donna_ca') is not null then raise exception 'L8 schema left'; end if;
  if to_regprocedure('public.donna_set_client_status(uuid, text, text, jsonb)') is not null then raise exception 'L8 function left'; end if;
end $$;
select 'donna_client_lifecycle_check ok';
rollback;
