-- Migrasi 353 mengunci rekening claude_only, termasuk pengisian "Needs Assignment" oleh petugasnya.
-- Aturan itu tidak berubah: petugas default unit bisnis (atau admin) tetap mengisi kategori/cabang
-- baris yang masih "Needs Assignment". Baris lain tetap hanya lewat Claude Code.

alter function public.resolve_assignment(uuid, text, text, integer, integer) rename to resolve_assignment_impl;
revoke all on function public.resolve_assignment_impl(uuid, text, text, integer, integer) from public, anon, authenticated;

create function public.resolve_assignment(
  p_row_id uuid, p_category text, p_branch text,
  p_effective_period_month integer default null, p_effective_period_year integer default null
) returns boolean
language plpgsql security definer set search_path to 'public'
as $$
declare r boolean;
begin
  if exists (
    select 1 from public.cashflow_transactions t
    join public.cashflow_statements s on s.id = t.statement_id
    join public.bank_accounts a on a.id = s.bank_account_id
    where t.id = p_row_id and a.claude_only
      and t.category is distinct from 'Needs Assignment'
      and t.branch is distinct from 'Needs Assignment'
  ) then
    return false;
  end if;
  perform set_config('app.cashflow_claude', 'on', true);
  r := public.resolve_assignment_impl(p_row_id, p_category, p_branch, p_effective_period_month, p_effective_period_year);
  perform set_config('app.cashflow_claude', '', true);
  return r;
end $$;

revoke all on function public.resolve_assignment(uuid, text, text, integer, integer) from public, anon;
grant execute on function public.resolve_assignment(uuid, text, text, integer, integer) to authenticated, service_role;

-- Impor/koreksi lewat Claude Code: baris "Needs Assignment" langsung ditugaskan ke petugas default unitnya
-- (jalur unggah di aplikasi sudah melakukannya sendiri).
create function public.cashflow_assign_default() returns trigger
language plpgsql security definer set search_path to 'public'
as $$
begin
  if public.cashflow_claude_active() and new.assigned_to_user_id is null
     and (new.category = 'Needs Assignment' or new.branch = 'Needs Assignment') then
    select u.default_needs_assignment_user_id into new.assigned_to_user_id
    from public.cashflow_statements s
    join public.bank_accounts a on a.id = s.bank_account_id
    join public.business_units u on u.name = a.business_unit
    where s.id = new.statement_id;
  end if;
  return new;
end $$;

create trigger cashflow_assign_default before insert on public.cashflow_transactions
  for each row execute function public.cashflow_assign_default();
