-- Rekening bank yang diinput lewat Claude Code tidak bisa diubah dari aplikasi, dan rekening tidak bisa ditambah atau
-- dihapus dari aplikasi. Jalur yang diizinkan menyalakan penanda app.cashflow_claude (fungsi cashflow_import_lines &
-- cashflow_reclassify; perubahan manual lewat SQL: `set local app.cashflow_claude = 'on'`).
-- Tidak termasuk: kas cabang, dompet pengadaan, Mayar (sinkron otomatis), Bank Jago Yeobo Booth (diisi otomatis dari
-- pembayaran booking). Lampiran dan penugasan baris tetap boleh.

alter table public.bank_accounts add column claude_only boolean not null default false;

update public.bank_accounts set claude_only = true
 where account_name in ('Bank Jago Haengbocake', 'Bank Mandiri Haengbocake', 'Bank Mandiri Yeobo Space', 'Bank BCA Yeobo Space');

create or replace function public.cashflow_claude_active() returns boolean language sql stable as $$
  select coalesce(current_setting('app.cashflow_claude', true), '') = 'on'
$$;

create or replace function public.cashflow_guard_claude_only() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  v_account uuid;
begin
  if public.cashflow_claude_active() then
    return case when tg_op = 'DELETE' then old else new end;
  end if;
  if tg_table_name = 'cashflow_transactions' then
    select bank_account_id into v_account from public.cashflow_statements
     where id = case when tg_op = 'DELETE' then old.statement_id else new.statement_id end;
  elsif tg_table_name = 'cashflow_statements' then
    v_account := case when tg_op = 'DELETE' then old.bank_account_id else new.bank_account_id end;
  else
    v_account := case when tg_op = 'DELETE' then old.bank_account_id else new.bank_account_id end;
  end if;
  if exists (select 1 from public.bank_accounts where id = v_account and claude_only) then
    raise exception 'Rekening ini hanya bisa diubah lewat Claude Code';
  end if;
  return case when tg_op = 'DELETE' then old else new end;
end $$;

create trigger cashflow_guard_claude_only
  before insert or delete or update of statement_id, transaction_date, transaction_time, debit, credit, running_balance,
    category, branch, effective_period_year, effective_period_month, description, notes, bank_line_id
  on public.cashflow_transactions for each row execute function public.cashflow_guard_claude_only();
create trigger cashflow_guard_claude_only before insert or update or delete on public.cashflow_statements
  for each row execute function public.cashflow_guard_claude_only();
create trigger cashflow_guard_claude_only before insert or update or delete on public.cashflow_rules
  for each row execute function public.cashflow_guard_claude_only();

create or replace function public.bank_account_guard() returns trigger language plpgsql as $$
begin
  if not public.cashflow_claude_active() then
    if tg_op <> 'UPDATE' then
      raise exception 'Menambah atau menghapus rekening hanya lewat Claude Code';
    end if;
    if new.claude_only is distinct from old.claude_only or (old.claude_only and new.bank is distinct from old.bank) then
      raise exception 'Rekening ini hanya bisa diubah lewat Claude Code';
    end if;
  end if;
  return case when tg_op = 'DELETE' then old else new end;
end $$;
create trigger bank_account_guard before insert or update or delete on public.bank_accounts
  for each row execute function public.bank_account_guard();

-- Supabase menolak `ALTER FUNCTION ... SET` untuk parameter kustom: fungsi lama dibungkus.
alter function public.cashflow_import_lines(uuid, text, jsonb) rename to cashflow_import_lines_impl;
alter function public.cashflow_reclassify(uuid, jsonb, text) rename to cashflow_reclassify_impl;

create function public.cashflow_import_lines(p_account uuid, p_source_file text, p_lines jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare r jsonb;
begin
  perform set_config('app.cashflow_claude', 'on', true);
  r := public.cashflow_import_lines_impl(p_account, p_source_file, p_lines);
  perform set_config('app.cashflow_claude', '', true);
  return r;
end $$;

create function public.cashflow_reclassify(p_line uuid, p_parts jsonb, p_reason text)
returns void language plpgsql security definer set search_path = public as $$
begin
  perform set_config('app.cashflow_claude', 'on', true);
  perform public.cashflow_reclassify_impl(p_line, p_parts, p_reason);
  perform set_config('app.cashflow_claude', '', true);
end $$;

revoke all on function public.cashflow_import_lines(uuid, text, jsonb) from public, anon, authenticated;
revoke all on function public.cashflow_reclassify(uuid, jsonb, text) from public, anon, authenticated;
grant execute on function public.cashflow_import_lines(uuid, text, jsonb) to service_role;
grant execute on function public.cashflow_reclassify(uuid, jsonb, text) to service_role;
