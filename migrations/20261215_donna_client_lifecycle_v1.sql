-- FENDEZY GROUP: "Donna Client Lifecycle v1": a paying client's Donna phone agent can be PAUSED (unpaid, on hold), RESUMED or CANCELLED (churned), so a client
-- who stops paying stops costing call minutes and stops getting monthly reports. ADDITIVE, after Donna Bookings v1 (20261214). Design: docs/architecture/DONNA_CLIENT_LIFECYCLE_V1.md.
--   * fz_donna_ca.agents gains status ('active' | 'paused' | 'cancelled', default 'active' so every existing agent is unchanged), status_at, status_note and
--     detached: the exact Retell phone-number bindings (number + its inbound_agents entries) the bot removed, so a resume puts back exactly what was there.
--   * fz_donna_ca.status_events: one row per change (the churn history). Never updated or deleted here.
--   * donna_set_client_status: active -> paused | cancelled, paused -> active | cancelled. Cancelled is final (a returning client is onboarded again).
--     It records what the bot already did on Retell after the owner typed the confirm code in Telegram, so it refuses only bad transitions and does NOT
--     require Donna to be active: stopping a client's line must work even while Donna is dormant.
--   * donna_client_agents: the SAME list as Client Agents v1 (20261211) plus status, status_at, status_note, detached.
--   * donna_record_client_report: the SAME function as Client Agents v1, except it refuses an agent that is not active (no report for a paused or cancelled client).
-- Nothing here sends, pays, deploys or deletes. Payments stay in Stripe: the owner cancels a client's subscription there himself.
-- Service path only. Ordered BEFORE the lockdown. Safe to re-run. Rollback: ops/rollback_donna_client_lifecycle.sql.

set lock_timeout = '5s';

alter table fz_donna_ca.agents add column if not exists status text not null default 'active';
alter table fz_donna_ca.agents add column if not exists status_at timestamptz;
alter table fz_donna_ca.agents add column if not exists status_note text;
alter table fz_donna_ca.agents add column if not exists detached jsonb not null default '[]'::jsonb;
do $$
begin
  if not exists (select 1 from pg_constraint where conrelid = 'fz_donna_ca.agents'::regclass and conname = 'agents_status_check') then
    alter table fz_donna_ca.agents add constraint agents_status_check check (status in ('active', 'paused', 'cancelled'));
  end if;
  if not exists (select 1 from pg_constraint where conrelid = 'fz_donna_ca.agents'::regclass and conname = 'agents_status_note_check') then
    alter table fz_donna_ca.agents add constraint agents_status_note_check check (status_note is null or length(status_note) <= 300);
  end if;
  if not exists (select 1 from pg_constraint where conrelid = 'fz_donna_ca.agents'::regclass and conname = 'agents_detached_check') then
    alter table fz_donna_ca.agents add constraint agents_detached_check check (jsonb_typeof(detached) = 'array' and length(detached::text) <= 8000);
  end if;
end $$;

create table if not exists fz_donna_ca.status_events (
  id uuid primary key default gen_random_uuid(),
  agent_id uuid not null references fz_donna_ca.agents (id),
  from_status text not null,
  to_status text not null check (to_status in ('active', 'paused', 'cancelled')),
  note text check (note is null or length(note) <= 300),
  numbers jsonb not null default '[]'::jsonb check (jsonb_typeof(numbers) = 'array' and length(numbers::text) <= 8000),
  created_at timestamptz not null default now()
);
revoke all on fz_donna_ca.status_events from public;
create index if not exists status_events_agent on fz_donna_ca.status_events (agent_id, created_at);

-- p_detached: for pause/cancel, the bindings the bot removed on Retell: [{"number": "+16135550100", "inbound_agents": [{"agent_id": ..., "weight": 1}, ...]}, ...]
create or replace function public.donna_set_client_status(p_agent uuid, p_status text, p_note text, p_detached jsonb) returns jsonb
language plpgsql security definer set search_path to 'pg_catalog' as $$
declare a fz_donna_ca.agents; v_det jsonb := coalesce(p_detached, '[]'::jsonb); v_note text := nullif(left(btrim(coalesce(p_note, '')), 300), '');
begin
  perform fz_donna.guard();
  select * into a from fz_donna_ca.agents where id = p_agent for update;
  if a.id is null then raise exception 'refused: unknown client agent' using errcode = '42501'; end if;
  if p_status not in ('active', 'paused', 'cancelled') then raise exception 'refused: unknown status %', left(coalesce(p_status, ''), 20) using errcode = '42501'; end if;
  if a.status = 'cancelled' then raise exception 'refused: % is cancelled (a returning client is onboarded again)', a.client_label using errcode = '42501'; end if;
  if a.status = p_status then raise exception 'refused: % is already %', a.client_label, p_status using errcode = '42501'; end if;
  if jsonb_typeof(v_det) <> 'array' or length(v_det::text) > 8000
     or exists (select 1 from jsonb_array_elements(v_det) e where jsonb_typeof(e) <> 'object' or coalesce(e ->> 'number', '') !~ '^\+[1-9][0-9]{6,14}$'
                                                              or jsonb_typeof(e -> 'inbound_agents') <> 'array') then
    raise exception 'refused: detached must be a list of {number, inbound_agents}' using errcode = '42501';
  end if;
  insert into fz_donna_ca.status_events (agent_id, from_status, to_status, note, numbers)
    values (a.id, a.status, p_status, v_note, case when p_status = 'active' then a.detached else v_det end);
  update fz_donna_ca.agents
     set status = p_status, status_at = now(), status_note = v_note,
         detached = case when p_status = 'active' then '[]'::jsonb when a.status = 'paused' then a.detached || v_det else v_det end
   where id = a.id;
  insert into public.audit_log (actor, action, target, detail)
    values ('office:donna', 'donna_client_status', 'fz_donna_ca.agents/' || a.id,
            jsonb_build_object('client', a.client_label, 'from', a.status, 'to', p_status, 'numbers', jsonb_array_length(case when p_status = 'active' then a.detached else v_det end)));
  return jsonb_build_object('agent', a.id, 'client_label', a.client_label, 'from', a.status, 'to', p_status, 'restore', case when p_status = 'active' then a.detached else '[]'::jsonb end);
end $$;
revoke all on function public.donna_set_client_status(uuid, text, text, jsonb) from public, anon, authenticated;

create or replace function public.donna_client_agents() returns jsonb
language plpgsql stable security definer set search_path to 'pg_catalog' as $$
begin
  perform fz_donna.guard();
  return coalesce((select jsonb_agg(jsonb_build_object('id', a.id, 'intake', a.intake_id, 'client_label', a.client_label, 'lead', a.lead_id, 'retell_agent_id', a.retell_agent_id,
                                                       'created_at', a.created_at, 'reception_config', i.reception_config,
                                                       'last_report', (select max(r.period) from fz_donna_ca.reports r where r.agent_id = a.id),
                                                       'status', a.status, 'status_at', a.status_at, 'status_note', a.status_note, 'detached', a.detached) order by a.created_at)
                     from fz_donna_ca.agents a join fz_donna.intakes i on i.id = a.intake_id), '[]'::jsonb);
end $$;
revoke all on function public.donna_client_agents() from public, anon, authenticated;

create or replace function public.donna_record_client_report(p_agent uuid, p_period text, p_draft uuid, p_stats jsonb) returns jsonb
language plpgsql security definer set search_path to 'pg_catalog' as $$
declare v_id uuid; v_status text;
begin
  perform fz_donna.guard();
  perform fz_donna.require_active();
  select status into v_status from fz_donna_ca.agents where id = p_agent;
  if v_status is null then raise exception 'refused: unknown client agent' using errcode = '42501'; end if;
  if v_status <> 'active' then raise exception 'refused: the client agent is %', v_status using errcode = '42501'; end if;
  if p_draft is not null and not exists (select 1 from fz_donna.drafts where id = p_draft) then raise exception 'refused: unknown draft' using errcode = '42501'; end if;
  insert into fz_donna_ca.reports (agent_id, period, draft_id, stats) values (p_agent, p_period, p_draft, coalesce(p_stats, '{}'::jsonb))
    on conflict (agent_id, period) do nothing returning id into v_id;
  return jsonb_build_object('report', v_id, 'duplicate', v_id is null);
end $$;
revoke all on function public.donna_record_client_report(uuid, text, uuid, jsonb) from public, anon, authenticated;
