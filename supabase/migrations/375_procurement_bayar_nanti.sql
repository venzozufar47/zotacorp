-- Nota "bayar nanti": barang sudah diterima (stok langsung masuk), uang belum keluar sampai dilunasi.
--
--  * Sumber uang baru 'utang' = belum dibayar. Nota ini tidak menulis baris buku kas dan tidak mengurangi kantong mana pun.
--  * Saat dilunasi, sumber uang diganti ke yang dipakai membayar (pengadaan/laci/shopee/rekening) dan uangnya ditulis
--    sekali lewat jalur yang sama seperti nota biasa, bertanggal bayar (paid_date). Beban masuk laporan saat dibayar.
--  * due_date tetap tersimpan setelah lunas sebagai penanda bahwa nota ini dulu bayar-nanti.
-- Tanpa tabel baru: backup dan GRANT tidak berubah.

alter table public.procurement_purchases drop constraint if exists procurement_purchases_money_source_check;
alter table public.procurement_purchases add constraint procurement_purchases_money_source_check
  check (money_source in ('pengadaan', 'laci', 'shopee', 'rekening', 'utang'));

alter table public.procurement_purchases
  add column if not exists due_date date,
  add column if not exists paid_date date,
  add column if not exists paid_by uuid references public.profiles (id) on delete set null,
  add column if not exists payment_proof_path text;

alter table public.procurement_purchases drop constraint if exists procurement_purchases_utang_due_check;
alter table public.procurement_purchases add constraint procurement_purchases_utang_due_check
  check (money_source <> 'utang' or due_date is not null);

create index if not exists pp_unpaid_idx on public.procurement_purchases (business_unit, due_date)
  where money_source = 'utang';

-- Trigger dompet (migrasi 348): beban nota dompet bertanggal bayar bila nota dulu bayar-nanti.
create or replace function public.sync_procurement_line_ledger()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  h public.procurement_purchases;
  v_date date;
  v_branch text;
  v_text text;
  v_mamaya boolean;
  v_account uuid;
  v_statement uuid;
  v_sort integer;
  v_desc text;
begin
  select * into h from public.procurement_purchases where id = new.purchase_id;
  v_date := coalesce(h.paid_date, h.purchase_date);
  if h.id is null or v_date < date '2026-11-01' or h.business_unit not like 'Haengbocake %' then
    return new;
  end if;

  v_text := concat_ws(' ', new.description, h.vendor, h.notes);
  v_mamaya := v_text ~* 'mamaya' and not (new.category = 'Salaries & Wages' and v_text ~* '\m(yuan|arifin)\M');
  v_branch := replace(h.business_unit, 'Haengbocake ', '');

  -- Nota uang pengadaan / laci: baris buku kas sudah ditulis aplikasi, cukup pindahkan cabangnya.
  if h.money_source in ('pengadaan', 'laci') then
    if v_mamaya and new.cashflow_transaction_id is not null then
      update public.cashflow_transactions set branch = 'Mamaya' where id = new.cashflow_transaction_id;
    end if;
    return new;
  end if;

  delete from public.cashflow_transactions where source_purchase_line_id = new.id;
  if h.money_source <> 'shopee' then
    return new;
  end if;

  select id into v_account from public.bank_accounts where account_name = 'Dompet Pengadaan ' || v_branch;
  if v_account is null then
    return new;
  end if;
  if v_mamaya then v_branch := 'Mamaya'; end if;

  insert into public.cashflow_statements (bank_account_id, period_year, period_month, opening_balance, closing_balance, status)
  values (v_account, extract(year from v_date)::int, extract(month from v_date)::int, 0, 0, 'confirmed')
  on conflict (bank_account_id, period_year, period_month) do nothing;
  select id into v_statement from public.cashflow_statements
   where bank_account_id = v_account
     and period_year = extract(year from v_date)::int
     and period_month = extract(month from v_date)::int;
  select coalesce(max(sort_order), -1) + 1 into v_sort from public.cashflow_transactions where statement_id = v_statement;

  v_desc := concat_ws(' · ', new.description, nullif(trim(h.vendor), ''));
  insert into public.cashflow_transactions
    (statement_id, transaction_date, transaction_time, description, notes, debit, credit, category, branch, sort_order, source_purchase_line_id)
  values
    (v_statement, v_date, h.purchase_time, v_desc, 'Nota dompet pengadaan', new.total, 0, new.category, v_branch, v_sort, new.id),
    (v_statement, v_date, h.purchase_time, 'Dana dompet untuk ' || v_desc, 'Nota dompet pengadaan', 0, new.total, 'Wealth Transfer', v_branch, v_sort + 1, new.id);
  return new;
end;
$$;

revoke all on function public.sync_procurement_line_ledger() from public, anon, authenticated;
