-- Rollback of migrations/20261217_donna_proposal_followups_v1.sql. Idempotent. Run BEFORE ops/rollback_donna_booking_misses.sql:
--   psql -v ON_ERROR_STOP=1 -f ops/rollback_donna_proposal_followups.sql   (one transaction; sqltests set fz_in_txn and run it inside theirs)
-- The migration only adds three read-only functions: they are dropped, with one audit_log row. Follow-up drafts and outbox rows already made stay (the owner's decisions).
\if :{?fz_in_txn}
\else
begin;
\endif
do $$
declare f text; n int := 0;
begin
  foreach f in array array['public.donna_proposal_followups_due(integer)', 'public.donna_proposals_unanswered(integer)', 'fz_donna.proposal_state()'] loop
    if to_regprocedure(f) is not null then execute 'drop function ' || f; n := n + 1; end if;
  end loop;
  if n > 0 then
    insert into public.audit_log (actor, action, target, detail) values ('rollback', 'donna_proposal_followups_rollback', 'public', jsonb_build_object('functions_dropped', n));
  end if;
end $$;
\if :{?fz_in_txn}
\else
commit;
\endif
