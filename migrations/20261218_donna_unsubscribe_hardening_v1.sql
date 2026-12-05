-- FENDEZY GROUP: "Donna Unsubscribe Hardening v1" (production-readiness audit, Nov 28 2026). ADDITIVE, after Donna Proposal Follow-ups v1 (20261217).
--   * donna_record_email_reply: the SAME function as Donna Replies v1 (20261212), with one change: an unsubscribe reply from an address that matches NO
--     Donna lead (a forwarded message, an alias, a reply to another venture's email through the shared receiving address) suppresses that address in
--     public.contact_suppressions (append-only; hq_mail and outreach_send_allowed check it before every send, across ventures) and is recorded as an
--     'unsubscribe', with an audit row. Before, it was only recorded as 'unmatched' and nothing was suppressed. A non-unsubscribe from an unknown address
--     is unchanged ('unmatched', nothing else).
-- The bot (hq_donna_replies.check) tells the owner about each such unsubscribe. Nothing here sends, pays or deploys. Service path only.
-- Ordered BEFORE the lockdown. Safe to re-run. Rollback: ops/rollback_donna_unsubscribe_hardening.sql (suppressions are never removed).

set lock_timeout = '5s';

create or replace function public.donna_record_email_reply(p_message_id text, p_from text, p_received_at timestamptz, p_unsubscribe boolean) returns jsonb
language plpgsql security definer set search_path to 'pg_catalog' as $$
declare v_addr text := nullif(lower(btrim(coalesce(p_from, ''))), ''); l public.leads; v_kind text; v_status text;
begin
  perform fz_donna.guard();
  if p_message_id is null or p_message_id !~ '^[A-Za-z0-9_-]{6,120}$' then raise exception 'refused: bad message id'; end if;
  if p_received_at is null or p_received_at > clock_timestamp() + interval '5 minutes' then raise exception 'refused: bad received_at'; end if;
  if exists (select 1 from fz_donna_rp.seen where message_id = p_message_id) then
    return jsonb_build_object('duplicate', true);
  end if;
  if v_addr is not null and v_addr ~ '^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$' then
    select * into l from public.leads where venture_id = fz_donna.donna_venture() and lower(email) = v_addr order by created_at limit 1;
  end if;
  if l.id is null then
    -- Unsubscribe Hardening v1: an unsubscribe from an address that matches no lead (a forward, an alias, another venture's email) is STILL honoured:
    -- the address is suppressed (contact_suppressions, append-only, per address across ventures) and the bot tells the owner.
    if coalesce(p_unsubscribe, false) and v_addr is not null and v_addr ~ '^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$' and public.normalize_addr(v_addr) is not null then
      insert into public.contact_suppressions (address, reason, recorded_by)
        values (public.normalize_addr(v_addr), 'unsubscribe reply by email (no matching lead)', 'donna:replies') on conflict do nothing;
      insert into fz_donna_rp.seen (message_id, kind, received_at) values (p_message_id, 'unsubscribe', p_received_at);
      insert into public.audit_log (actor, action, target, detail) values ('donna:replies', 'donna_email_unsubscribe_unmatched', 'contact_suppressions',
                                                                           jsonb_build_object('message', p_message_id));
      return jsonb_build_object('duplicate', false, 'matched', false, 'suppressed', true, 'address', public.normalize_addr(v_addr));
    end if;
    insert into fz_donna_rp.seen (message_id, kind, received_at) values (p_message_id, 'unmatched', p_received_at);
    return jsonb_build_object('duplicate', false, 'matched', false);
  end if;
  if coalesce(p_unsubscribe, false) then
    v_kind := 'unsubscribe';
    perform public.mark_do_not_contact(l.id, 'unsubscribe reply by email', 'donna:replies');
    v_status := 'do_not_contact';
  else
    v_kind := 'reply';
    v_status := case when l.status in ('drafted', 'approved_to_send', 'contacted', 'sent') and not l.do_not_contact then 'replied' else l.status end;
    if v_status is distinct from l.status then update public.leads set status = v_status where id = l.id; end if;
  end if;
  insert into fz_donna_rp.seen (message_id, lead_id, kind, received_at) values (p_message_id, l.id, v_kind, p_received_at);
  insert into public.audit_log (actor, action, target, detail) values ('donna:replies', 'donna_email_reply', 'leads/' || l.id,
                                                                       jsonb_build_object('kind', v_kind, 'status', v_status));
  return jsonb_build_object('duplicate', false, 'matched', true, 'lead', l.id, 'short_id', l.short_id, 'name', l.name, 'kind', v_kind, 'status', v_status);
end $$;
revoke all on function public.donna_record_email_reply(text, text, timestamptz, boolean) from public, anon, authenticated;
