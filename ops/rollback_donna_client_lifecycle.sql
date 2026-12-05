-- Rollback of migrations/20261215_donna_client_lifecycle_v1.sql. Idempotent. Run BEFORE ops/rollback_donna_client_agents.sql:
--   psql -v ON_ERROR_STOP=1 -f ops/rollback_donna_client_lifecycle.sql   (one transaction; sqltests set fz_in_txn and run it inside theirs)
-- One audit_log row; fz_donna_ca.status_events ARCHIVED with its rows into fz_archive as donna_ca_status_events; donna_set_client_status dropped;
-- donna_client_agents and donna_record_client_report go back to the Client Agents v1 bodies. The status, status_at, status_note and detached columns are KEPT
-- (nothing is deleted). After this rollback a paused or cancelled client would get a monthly report draft again, and the owner still taps each one.
-- Retell phone numbers are not touched: a paused client's numbers stay detached (their bindings are in fz_donna_ca.agents.detached and the archive).
\if :{?fz_in_txn}
\else
begin;
\endif
do $$
declare v_suffix text := to_char(clock_timestamp(), 'YYYYMMDDHH24MISSUS'); n bigint := 0; m bigint := 0;
begin
  if to_regprocedure('public.donna_set_client_status(uuid, text, text, jsonb)') is null and to_regclass('fz_donna_ca.status_events') is null then
    return;                                                              -- already rolled back
  end if;
  if to_regclass('fz_donna_ca.status_events') is not null then select count(*) into n from fz_donna_ca.status_events; end if;
  select count(*) into m from fz_donna_ca.agents where status <> 'active';
  insert into public.audit_log (actor, action, target, detail)
    values ('rollback', 'donna_client_lifecycle_rollback', 'fz_donna_ca', jsonb_build_object('status_events', n, 'agents_not_active', m));
  if to_regclass('fz_donna_ca.status_events') is not null then
    create schema if not exists fz_archive;
    revoke all on schema fz_archive from public;
    if to_regclass('fz_archive.donna_ca_status_events') is not null then
      execute format('create schema if not exists %I', 'fz_archive_' || v_suffix);
      execute format('revoke all on schema %I from public', 'fz_archive_' || v_suffix);
      execute format('alter table fz_archive.donna_ca_status_events set schema %I', 'fz_archive_' || v_suffix);
    end if;
    alter table fz_donna_ca.status_events rename to donna_ca_status_events;
    alter table fz_donna_ca.donna_ca_status_events set schema fz_archive;
  end if;
end $$;
drop function if exists public.donna_set_client_status(uuid, text, text, jsonb);
create or replace function public.donna_client_agents() returns jsonb
language plpgsql stable security definer set search_path to 'pg_catalog' as $$
begin
  perform fz_donna.guard();
  return coalesce((select jsonb_agg(jsonb_build_object('id', a.id, 'intake', a.intake_id, 'client_label', a.client_label, 'lead', a.lead_id, 'retell_agent_id', a.retell_agent_id,
                                                       'created_at', a.created_at, 'reception_config', i.reception_config,
                                                       'last_report', (select max(r.period) from fz_donna_ca.reports r where r.agent_id = a.id)) order by a.created_at)
                     from fz_donna_ca.agents a join fz_donna.intakes i on i.id = a.intake_id), '[]'::jsonb);
end $$;
revoke all on function public.donna_client_agents() from public, anon, authenticated;
create or replace function public.donna_record_client_report(p_agent uuid, p_period text, p_draft uuid, p_stats jsonb) returns jsonb
language plpgsql security definer set search_path to 'pg_catalog' as $$
declare v_id uuid;
begin
  perform fz_donna.guard();
  perform fz_donna.require_active();
  if not exists (select 1 from fz_donna_ca.agents where id = p_agent) then raise exception 'refused: unknown client agent' using errcode = '42501'; end if;
  if p_draft is not null and not exists (select 1 from fz_donna.drafts where id = p_draft) then raise exception 'refused: unknown draft' using errcode = '42501'; end if;
  insert into fz_donna_ca.reports (agent_id, period, draft_id, stats) values (p_agent, p_period, p_draft, coalesce(p_stats, '{}'::jsonb))
    on conflict (agent_id, period) do nothing returning id into v_id;
  return jsonb_build_object('report', v_id, 'duplicate', v_id is null);
end $$;
revoke all on function public.donna_record_client_report(uuid, text, uuid, jsonb) from public, anon, authenticated;
\if :{?fz_in_txn}
\else
commit;
\endif
