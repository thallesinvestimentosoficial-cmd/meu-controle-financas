create table if not exists public.mcf_user_data (
  user_id uuid not null references auth.users(id) on delete cascade,
  data_key text not null,
  data_value jsonb not null,
  updated_at timestamptz not null default now(),
  primary key (user_id, data_key)
);

alter table public.mcf_user_data enable row level security;

grant select, insert, update, delete on public.mcf_user_data to authenticated;

drop policy if exists "Users manage only their own app data" on public.mcf_user_data;
create policy "Users manage only their own app data"
on public.mcf_user_data
for all
to authenticated
using (user_id = (select auth.uid()))
with check (user_id = (select auth.uid()));

create index if not exists mcf_user_data_user_updated_idx
  on public.mcf_user_data (user_id, updated_at desc);
