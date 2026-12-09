-- Donna App records: one table for every business's app data (contacts, calls, appointments, messages, ...).
-- Every row belongs to one business (tenant_id). Only the Donna App server (service key) reads or writes it:
-- row level security is on with no policies, and the public roles have no grants.
create table if not exists public.ws_donna_app_records (
  tenant_id   text        not null,
  collection  text        not null,
  id          text        not null,
  data        jsonb       not null default '{}'::jsonb,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  primary key (tenant_id, collection, id)
);
create index if not exists ws_donna_app_records_recent on public.ws_donna_app_records (tenant_id, collection, created_at desc);
create index if not exists ws_donna_app_records_data on public.ws_donna_app_records using gin (data jsonb_path_ops);
alter table public.ws_donna_app_records enable row level security;
revoke all on public.ws_donna_app_records from anon, authenticated;
comment on table public.ws_donna_app_records is 'Donna App (client apps) data. Service role only. See sites/donna-hq/api/store.js.';
-- HQ table registry: client personal data, service role only, no office access. The ws_ prefix keeps it out of the off-site backup export.
insert into public.fz_table_registry (relname, scope, scope_column, data_class, fz_read, fz_write, fz_insert_columns, fz_update_columns, note) values
  ('ws_donna_app_records', 'group', null, 'client_restricted', false, '{}', null, null, 'Donna App client data (contacts, calls, bookings, messages); Donna App server only')
on conflict (relname) do update set scope = excluded.scope, scope_column = excluded.scope_column, data_class = excluded.data_class, fz_read = excluded.fz_read,
  fz_write = excluded.fz_write, fz_insert_columns = excluded.fz_insert_columns, fz_update_columns = excluded.fz_update_columns, note = excluded.note;
