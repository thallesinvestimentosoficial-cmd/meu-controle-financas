alter table public.mcf_account_deletion_requests
  drop constraint if exists mcf_account_deletion_requests_status_check;

alter table public.mcf_account_deletion_requests
  add constraint mcf_account_deletion_requests_status_check
  check (status in ('pending', 'cancelled', 'confirmed'));
