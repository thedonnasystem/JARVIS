-- FENDEZY GROUP: "Donna Booking Misses v1": an audit that was CANCELLED on the website calendar, or that the lead MISSED (the owner ticks the attendee
-- no-show in Cal.com), gets ONE short "pick a new time" email for the owner's tap, instead of sitting as "booked" forever.
-- ADDITIVE, after Donna Client Lifecycle v1 (20261215). Design: docs/architecture/DONNA_BOOKING_MISSES_V1.md.
--   * fz_donna_rl.booking_misses: one row per calendar booking that was cancelled or missed (unique per booking; the first seen wins).
--   * donna_record_booking_miss: the sync reports a cancelled or missed Cal.com booking by its ref ('cal-<uid>'). Only a booking Donna already ingested is
--     recorded. A lead still 'booked' (and not booked again since) moves to 'replied': it is no longer an audit waiting for a proposal, so /donna stuck stops
--     asking for one, and the send rule (hq_mail._mark_sent) never starts the cold follow-up chain for it.
--   * donna_booking_misses_due: misses from the last 14 days still without a draft, for contactable leads not booked again. Lead refs only, no contact data.
--   * donna_mark_miss_drafted: the draft written for a miss, once (so it is never drafted twice).
-- Consent is unchanged: the email is drafted through donna_save_draft (consent, suppression and CASL floor) and staged through the owner-tap outbox.
-- Nothing here sends, pays or deploys. Service path only. Ordered BEFORE the lockdown. Safe to re-run. Rollback: ops/rollback_donna_booking_misses.sql.

set lock_timeout = '5s';

create table if not exists fz_donna_rl.booking_misses (
  id uuid primary key default gen_random_uuid(),
  inbound_id uuid not null unique references fz_donna_rl.inbound (id),
  lead_id uuid not null references public.leads (id),
  kind text not null check (kind in ('cancelled', 'no_show')),
  draft_id uuid references fz_donna.drafts (id),
  created_at timestamptz not null default now()
);
revoke all on fz_donna_rl.booking_misses from public;

create or replace function public.donna_record_booking_miss(p_ref text, p_kind text) returns jsonb
language plpgsql security definer set search_path to 'pg_catalog' as $$
declare i fz_donna_rl.inbound; v_id uuid; v_moved boolean := false;
begin
  perform fz_donna.guard();
  if p_kind not in ('cancelled', 'no_show') then raise exception 'refused: unknown miss kind %', left(coalesce(p_kind, ''), 20) using errcode = '42501'; end if;
  select * into i from fz_donna_rl.inbound where source = 'booking' and ref = left(coalesce(p_ref, ''), 100);
  if i.id is null or i.lead_id is null then return jsonb_build_object('matched', false); end if;
  insert into fz_donna_rl.booking_misses (inbound_id, lead_id, kind) values (i.id, i.lead_id, p_kind) on conflict (inbound_id) do nothing returning id into v_id;
  if v_id is null then return jsonb_build_object('matched', true, 'duplicate', true); end if;
  update public.leads l set status = 'replied'
   where l.id = i.lead_id and l.status = 'booked'
     and not exists (select 1 from fz_donna_rl.inbound b where b.lead_id = l.id and b.booked and b.id <> i.id and b.received_at > i.received_at)
  returning true into v_moved;
  insert into public.audit_log (actor, action, target, detail)
    values ('donna:inbound', 'donna_booking_miss', 'leads/' || i.lead_id, jsonb_build_object('kind', p_kind, 'inbound', i.id, 'moved_to_replied', coalesce(v_moved, false)));
  return jsonb_build_object('matched', true, 'duplicate', false, 'miss', v_id, 'lead', i.lead_id, 'moved_to_replied', coalesce(v_moved, false));
end $$;
revoke all on function public.donna_record_booking_miss(text, text) from public, anon, authenticated;

create or replace function public.donna_booking_misses_due(p_limit integer default 10) returns jsonb
language plpgsql stable security definer set search_path to 'pg_catalog' as $$
declare n integer := least(greatest(coalesce(p_limit, 10), 1), 25);
begin
  perform fz_donna.guard();
  return coalesce((select jsonb_agg(jsonb_build_object('miss', x.id, 'lead', x.lead_id, 'kind', x.kind, 'appointment', x.appointment) order by x.created_at) from (
    select m.id, m.lead_id, m.kind, i.appointment, m.created_at
      from fz_donna_rl.booking_misses m
      join fz_donna_rl.inbound i on i.id = m.inbound_id
      join public.leads l on l.id = m.lead_id
     where m.draft_id is null and m.created_at > now() - interval '14 days'
       and not l.do_not_contact and l.email is not null and l.status in ('replied', 'booked')
       and nullif(btrim(coalesce(l.consent_basis, '')), '') is not null
       and not exists (select 1 from fz_donna_rl.inbound b where b.lead_id = l.id and b.booked and b.id <> i.id and b.received_at > i.received_at)
       and not exists (select 1 from fz_donna.drafts d where d.lead_id = l.id and d.status = 'draft')
     order by m.created_at limit n) x), '[]'::jsonb);
end $$;
revoke all on function public.donna_booking_misses_due(integer) from public, anon, authenticated;

create or replace function public.donna_mark_miss_drafted(p_miss uuid, p_draft uuid) returns jsonb
language plpgsql security definer set search_path to 'pg_catalog' as $$
declare m fz_donna_rl.booking_misses;
begin
  perform fz_donna.guard();
  select * into m from fz_donna_rl.booking_misses where id = p_miss for update;
  if m.id is null then raise exception 'refused: unknown miss' using errcode = '42501'; end if;
  if m.draft_id is not null then return jsonb_build_object('duplicate', true); end if;
  if not exists (select 1 from fz_donna.drafts d where d.id = p_draft and d.lead_id = m.lead_id) then
    raise exception 'refused: the draft is not for this lead' using errcode = '42501';
  end if;
  update fz_donna_rl.booking_misses set draft_id = p_draft where id = m.id;
  return jsonb_build_object('duplicate', false);
end $$;
revoke all on function public.donna_mark_miss_drafted(uuid, uuid) from public, anon, authenticated;
