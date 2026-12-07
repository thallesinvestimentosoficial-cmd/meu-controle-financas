alter table public.mcf_support_messages
  add column if not exists closed_at timestamptz,
  add column if not exists closure_reason text;

create or replace function public.mcf_close_stale_support_tickets()
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  closed_count integer;
begin
  with closed as (
    update public.mcf_support_messages
       set status = 'encerrado_automaticamente',
           closed_at = now(),
           closure_reason = 'automatico_48h',
           updated_at = now()
     where status = 'respondido'
       and updated_at <= now() - interval '48 hours'
     returning id, user_id, subject
  )
  insert into public.mcf_notification_history (user_id, notification_key, title, body, payload)
  select user_id,
         'support-auto-closed:' || id::text,
         'Chamado encerrado automaticamente',
         'O chamado "' || coalesce(subject, 'Solicitação de suporte') || '" foi encerrado após 48 horas sem nova interação.',
         jsonb_build_object('type','support_ticket_closed','ticket_id',id,'reason','automatico_48h')
    from closed;

  get diagnostics closed_count = row_count;
  return closed_count;
end;
$$;

revoke all on function public.mcf_close_stale_support_tickets() from public, anon, authenticated;

create or replace function public.mcf_master_resolve_support_ticket(p_message_id uuid)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  ticket_user_id uuid;
  ticket_subject text;
begin
  if not public.is_support_master() then
    raise exception 'Apenas o MASTER pode finalizar chamados.';
  end if;

  update public.mcf_support_messages
     set status = 'resolvido',
         closed_at = now(),
         closure_reason = 'resolvido_master',
         updated_at = now()
   where id = p_message_id
     and status not in ('resolvido','encerrado_automaticamente','fechado','concluido','encerrado')
   returning user_id, subject into ticket_user_id, ticket_subject;

  if ticket_user_id is null then
    return false;
  end if;

  insert into public.mcf_notification_history (user_id, notification_key, title, body, payload)
  values (
    ticket_user_id,
    'support-resolved:' || p_message_id::text,
    'Chamado resolvido',
    'Seu chamado "' || coalesce(ticket_subject, 'Solicitação de suporte') || '" foi marcado como resolvido pela equipe de suporte.',
    jsonb_build_object('type','support_ticket_resolved','ticket_id',p_message_id,'reason','resolvido_master')
  );

  return true;
end;
$$;

revoke all on function public.mcf_master_resolve_support_ticket(uuid) from public, anon;
grant execute on function public.mcf_master_resolve_support_ticket(uuid) to authenticated;

create or replace function public.mcf_track_support_user_reply()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.is_master = false then
    update public.mcf_support_messages
       set status = 'aguardando_master',
           updated_at = new.created_at
     where id = new.message_id
       and status not in ('resolvido','encerrado_automaticamente','fechado','concluido','encerrado');
  end if;
  return new;
end;
$$;

drop trigger if exists mcf_support_user_reply_updates_ticket on public.mcf_support_replies;
create trigger mcf_support_user_reply_updates_ticket
after insert on public.mcf_support_replies
for each row execute function public.mcf_track_support_user_reply();

do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'mcf_notification_history'
  ) then
    alter publication supabase_realtime add table public.mcf_notification_history;
  end if;
end $$;

do $$
declare existing_job record;
begin
  for existing_job in
    select jobid from cron.job where jobname = 'mcf-close-support-tickets-48h'
  loop
    perform cron.unschedule(existing_job.jobid);
  end loop;
  perform cron.schedule(
    'mcf-close-support-tickets-48h',
    '*/15 * * * *',
    'select public.mcf_close_stale_support_tickets();'
  );
end $$;
