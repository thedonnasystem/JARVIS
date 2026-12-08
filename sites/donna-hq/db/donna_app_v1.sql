-- Donna App records: one table for every business's app data (contacts, calls, appointments, messages, ...).
-- Every row belongs to one business (tenant_id). Only the Donna App server (service key) reads or writes it:
-- row level security is on with no policies, and the public roles have no grants.
create table if not exists public.donna_app_records (
  tenant_id   text        not null,
  collection  text        not null,
  id          text        not null,
  data        jsonb       not null default '{}'::jsonb,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  primary key (tenant_id, collection, id)
);
create index if not exists donna_app_records_recent on public.donna_app_records (tenant_id, collection, created_at desc);
create index if not exists donna_app_records_data on public.donna_app_records using gin (data jsonb_path_ops);
alter table public.donna_app_records enable row level security;
revoke all on public.donna_app_records from anon, authenticated;
comment on table public.donna_app_records is 'Donna App (client apps) data. Service role only. See sites/donna-hq/api/store.js.';
