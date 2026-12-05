-- Rollback of migrations/20261216_donna_booking_misses_v1.sql. Idempotent. Run BEFORE ops/rollback_donna_client_lifecycle.sql:
--   psql -v ON_ERROR_STOP=1 -f ops/rollback_donna_booking_misses.sql     (one transaction; sqltests set fz_in_txn and run it inside theirs)
-- One audit_log row; fz_donna_rl.booking_misses ARCHIVED with its rows into fz_archive as donna_rl_booking_misses; the three functions dropped.
-- Kept: leads moved from 'booked' to 'replied' (each move has its audit_log row 'donna_booking_miss'), drafts and outbox rows (the owner's decisions).
\if :{?fz_in_txn}
\else
begin;
\endif
do $$
declare v_suffix text := to_char(clock_timestamp(), 'YYYYMMDDHH24MISSUS'); n bigint := 0; f text;
begin
  if to_regclass('fz_donna_rl.booking_misses') is not null then
    select count(*) into n from fz_donna_rl.booking_misses;
    insert into public.audit_log (actor, action, target, detail) values ('rollback', 'donna_booking_misses_rollback', 'fz_donna_rl.booking_misses', jsonb_build_object('rows', n));
    create schema if not exists fz_archive;
    revoke all on schema fz_archive from public;
    if to_regclass('fz_archive.donna_rl_booking_misses') is not null then
      execute format('create schema if not exists %I', 'fz_archive_' || v_suffix);
      execute format('revoke all on schema %I from public', 'fz_archive_' || v_suffix);
      execute format('alter table fz_archive.donna_rl_booking_misses set schema %I', 'fz_archive_' || v_suffix);
    end if;
    alter table fz_donna_rl.booking_misses rename to donna_rl_booking_misses;
    alter table fz_donna_rl.donna_rl_booking_misses set schema fz_archive;
  end if;
  foreach f in array array['donna_record_booking_miss(text, text)', 'donna_booking_misses_due(integer)', 'donna_mark_miss_drafted(uuid, uuid)'] loop
    if to_regprocedure('public.' || f) is not null then execute 'drop function public.' || f; end if;
  end loop;
end $$;
\if :{?fz_in_txn}
\else
commit;
\endif
