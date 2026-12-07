create table if not exists public.mcf_support_read_state (
  user_id uuid not null references auth.users(id) on delete cascade,
  message_id uuid not null references public.mcf_support_messages(id) on delete cascade,
  last_read_at timestamptz not null,
  updated_at timestamptz not null default now(),
  primary key (user_id, message_id)
);

alter table public.mcf_support_read_state enable row level security;

grant select, insert, update on public.mcf_support_read_state to authenticated;

drop policy if exists "Users read own support read state" on public.mcf_support_read_state;
create policy "Users read own support read state"
on public.mcf_support_read_state
for select to authenticated
using (
  user_id = (select auth.uid())
  and exists (
    select 1 from public.mcf_support_messages m
    where m.id = mcf_support_read_state.message_id
      and m.user_id = (select auth.uid())
  )
);

drop policy if exists "Users create own support read state" on public.mcf_support_read_state;
create policy "Users create own support read state"
on public.mcf_support_read_state
for insert to authenticated
with check (
  user_id = (select auth.uid())
  and exists (
    select 1 from public.mcf_support_messages m
    where m.id = mcf_support_read_state.message_id
      and m.user_id = (select auth.uid())
  )
);

drop policy if exists "Users update own support read state" on public.mcf_support_read_state;
create policy "Users update own support read state"
on public.mcf_support_read_state
for update to authenticated
using (
  user_id = (select auth.uid())
  and exists (
    select 1 from public.mcf_support_messages m
    where m.id = mcf_support_read_state.message_id
      and m.user_id = (select auth.uid())
  )
)
with check (
  user_id = (select auth.uid())
  and exists (
    select 1 from public.mcf_support_messages m
    where m.id = mcf_support_read_state.message_id
      and m.user_id = (select auth.uid())
  )
);

do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'mcf_support_replies'
  ) then
    alter publication supabase_realtime add table public.mcf_support_replies;
  end if;
end $$;

-- Preserve existing conversation history without showing old replies as newly unread.
insert into public.mcf_support_read_state (user_id, message_id, last_read_at)
select m.user_id, m.id, coalesce(max(r.created_at), m.created_at)
from public.mcf_support_messages m
left join public.mcf_support_replies r
  on r.message_id = m.id and r.is_master = true
group by m.user_id, m.id, m.created_at
on conflict (user_id, message_id) do nothing;
