-- Rollback of migrations/20261218_donna_unsubscribe_hardening_v1.sql. Idempotent. Run BEFORE ops/rollback_donna_proposal_followups.sql:
--  psql -v ON_ERROR_STOP=1 -f ops/rollback_donna_unsubscribe_hardening.sql
-- Puts back the Donna Replies v1 (20261212) donna_record_email_reply. Suppressions it recorded are KEPT (contact_suppressions is append-only and an opt-out
-- is never undone). One audit_log row.
\if :{?fz_in_txn}
\else
begin;
\endif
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
insert into public.audit_log (actor, action, target, detail) values ('rollback', 'donna_unsubscribe_hardening_rollback', 'public.donna_record_email_reply', '{}'::jsonb);
\if :{?fz_in_txn}
\else
commit;
\endif
