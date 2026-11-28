-- Donna Unsubscribe Hardening v1 (migrations/20261218_donna_unsubscribe_hardening_v1.sql). ONE transaction, rolled back. Fresh apply, repo root.
-- Proves: an unsubscribe from an address that matches no lead is suppressed (is_suppressed true, recorded as 'unsubscribe', one audit row), once; a
-- non-unsubscribe from an unknown address is only 'unmatched'; a matched lead's unsubscribe still marks it do-not-contact; rollback restores the v1
-- function and KEEPS the suppression, twice; re-apply twice.
begin;
do $$
declare r jsonb;
begin
  if public.is_suppressed('fwd.owner@other.example') then raise exception 'U0 setup: already suppressed'; end if;
  r := public.donna_record_email_reply('msg-uh-0001', 'FWD.Owner@Other.example', now() - interval '1 minute', true);
  if not coalesce((r ->> 'suppressed')::boolean, false) or (r ->> 'matched')::boolean or r ->> 'address' <> 'fwd.owner@other.example' then raise exception 'U1 %', r; end if;
  if not public.is_suppressed('fwd.owner@other.example') then raise exception 'U1 not suppressed'; end if;
  if (select kind from fz_donna_rp.seen where message_id = 'msg-uh-0001') <> 'unsubscribe' then raise exception 'U1 seen kind'; end if;
  if (select count(*) from public.audit_log where action = 'donna_email_unsubscribe_unmatched') <> 1 then raise exception 'U1 audit'; end if;
  if not (public.donna_record_email_reply('msg-uh-0001', 'fwd.owner@other.example', now(), true) ->> 'duplicate')::boolean then raise exception 'U1 duplicate'; end if;
  -- a second unsubscribe from the same address (a new message) is fine: the suppression already exists
  r := public.donna_record_email_reply('msg-uh-0002', 'fwd.owner@other.example', now(), true);
  if not coalesce((r ->> 'suppressed')::boolean, false) then raise exception 'U1 second %', r; end if;

  r := public.donna_record_email_reply('msg-uh-0003', 'stranger@other.example', now(), false);
  if (r ->> 'matched')::boolean or coalesce((r ->> 'suppressed')::boolean, false) then raise exception 'U2 %', r; end if;
  if public.is_suppressed('stranger@other.example') then raise exception 'U2 a plain reply suppressed'; end if;
  if (select kind from fz_donna_rp.seen where message_id = 'msg-uh-0003') <> 'unmatched' then raise exception 'U2 seen kind'; end if;
  r := public.donna_record_email_reply('msg-uh-0004', 'not an address', now(), true);
  if coalesce((r ->> 'suppressed')::boolean, false) then raise exception 'U2 garbage address suppressed %', r; end if;

  perform public.donna_ingest_inbound('website_form', 'nf-uh-1', now() - interval '1 day', 'Lee', 'Ash Electric', 'lee@ash.example', null, false, null, false, null, null, 'hi');
  r := public.donna_record_email_reply('msg-uh-0005', 'lee@ash.example', now(), true);
  if not (r ->> 'matched')::boolean or r ->> 'kind' <> 'unsubscribe' then raise exception 'U3 %', r; end if;
  if not (select do_not_contact from public.leads where email = 'lee@ash.example') or not public.is_suppressed('lee@ash.example') then raise exception 'U3 lead not stopped'; end if;
end $$;

\set fz_in_txn 1
\ir ../ops/rollback_donna_unsubscribe_hardening.sql
\ir ../ops/rollback_donna_unsubscribe_hardening.sql
do $$
declare r jsonb;
begin
  if not public.is_suppressed('fwd.owner@other.example') then raise exception 'U4 suppression lost on rollback'; end if;
  r := public.donna_record_email_reply('msg-uh-0006', 'other.one@other.example', now(), true);
  if coalesce((r ->> 'suppressed')::boolean, false) or public.is_suppressed('other.one@other.example') then raise exception 'U4 v1 body not restored %', r; end if;
end $$;
\ir ../migrations/20261218_donna_unsubscribe_hardening_v1.sql
\ir ../migrations/20261218_donna_unsubscribe_hardening_v1.sql
do $$ begin
  if not coalesce((public.donna_record_email_reply('msg-uh-0007', 'third@other.example', now(), true) ->> 'suppressed')::boolean, false) then raise exception 'U4 re-apply'; end if;
end $$;
select 'donna_unsubscribe_hardening_check ok';
rollback;
