-- Haengbocake mulai 1 November 2026: satu uang satu kali jadi beban, di notanya.
--
--  1. Nota Saldo Shopee/Seabank masuk laporan dengan kategori per baris, lewat rekening "Dompet Pengadaan <cabang>".
--     Tiap baris nota menulis sepasang baris buku: debit berkategori + kredit Wealth Transfer (dana dari transfer owner).
--     Saldo rekening itu selalu nol; saldo dompet tetap dihitung seperti sebelumnya (procurement_shopee_*).
--  2. Karena itu transfer Jago ke dompet petugas dan setoran tunai menjadi Wealth Transfer.
--  3. Cabang Mamaya hanya untuk yang berkata "mamaya". Gaji Mas Yuan & Mas Arifin penuh ditanggung Semarang.
--  4. Sumber uang nota baru "rekening": dibayar owner langsung dari rekening (beban sudah ada di rekening koran).

alter table public.procurement_purchases drop constraint procurement_purchases_money_source_check;
alter table public.procurement_purchases add constraint procurement_purchases_money_source_check
  check (money_source in ('pengadaan', 'laci', 'shopee', 'rekening'));

alter table public.cashflow_transactions
  add column source_purchase_line_id uuid references public.procurement_purchase_lines (id) on delete cascade;
create index cashflow_tx_source_purchase_line_idx on public.cashflow_transactions (source_purchase_line_id)
  where source_purchase_line_id is not null;

insert into public.bank_accounts (business_unit, bank, account_name, default_branch)
select 'Haengbocake', 'other', 'Dompet Pengadaan ' || b, b
from unnest(array['Pare', 'Semarang']) b
where not exists (select 1 from public.bank_accounts where account_name = 'Dompet Pengadaan ' || b);

-- Tulis ulang baris buku turunan satu baris nota. Penghapusan nota ditangani cascade FK di atas.
create or replace function public.sync_procurement_line_ledger()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  h public.procurement_purchases;
  v_branch text;
  v_text text;
  v_mamaya boolean;
  v_account uuid;
  v_statement uuid;
  v_sort integer;
  v_desc text;
begin
  select * into h from public.procurement_purchases where id = new.purchase_id;
  if h.id is null or h.purchase_date < date '2026-11-01' or h.business_unit not like 'Haengbocake %' then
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
  values (v_account, extract(year from h.purchase_date)::int, extract(month from h.purchase_date)::int, 0, 0, 'confirmed')
  on conflict (bank_account_id, period_year, period_month) do nothing;
  select id into v_statement from public.cashflow_statements
   where bank_account_id = v_account
     and period_year = extract(year from h.purchase_date)::int
     and period_month = extract(month from h.purchase_date)::int;
  select coalesce(max(sort_order), -1) + 1 into v_sort from public.cashflow_transactions where statement_id = v_statement;

  v_desc := concat_ws(' · ', new.description, nullif(trim(h.vendor), ''));
  insert into public.cashflow_transactions
    (statement_id, transaction_date, transaction_time, description, notes, debit, credit, category, branch, sort_order, source_purchase_line_id)
  values
    (v_statement, h.purchase_date, h.purchase_time, v_desc, 'Nota dompet pengadaan', new.total, 0, new.category, v_branch, v_sort, new.id),
    (v_statement, h.purchase_date, h.purchase_time, 'Dana dompet untuk ' || v_desc, 'Nota dompet pengadaan', 0, new.total, 'Wealth Transfer', v_branch, v_sort + 1, new.id);
  return new;
end;
$$;

revoke all on function public.sync_procurement_line_ledger() from public, anon, authenticated;

create trigger procurement_line_ledger
  after insert or update of category, total, description, cashflow_transaction_id
  on public.procurement_purchase_lines
  for each row execute function public.sync_procurement_line_ledger();

-- Setor/tarik tunai antar kantong yang telanjur dicatat sebagai beban pada November.
with moves as (
  select l.id, l.cashflow_transaction_id
  from public.procurement_purchase_lines l
  join public.procurement_purchases p on p.id = l.purchase_id
  where p.purchase_date >= date '2026-11-01' and p.business_unit like 'Haengbocake %'
    and l.kind = 'lain'
    and l.description in ('Transfer bulan oktober', 'Setor Tunai untuk Saldo Seabank', 'Tarik Tunai untuk Uang Pengadaan', 'Setor ke mba tarisa')
), upd_tx as (
  update public.cashflow_transactions t set category = 'Wealth Transfer'
  from moves m where t.id = m.cashflow_transaction_id
)
update public.procurement_purchase_lines l set category = 'Wealth Transfer' from moves m where l.id = m.id;

-- Isi mundur nota sejak 1 November lewat trigger yang sama (update kolom tanpa mengubah nilai).
update public.procurement_purchase_lines l set total = l.total
from public.procurement_purchases p
where p.id = l.purchase_id and p.purchase_date >= date '2026-11-01'
  and not exists (select 1 from public.cashflow_transactions t where t.source_purchase_line_id = l.id);

-- Aturan rekening Bank Jago Haengbocake.
do $$
declare
  acc constant uuid := '330e6b97-84b9-4c4a-8f00-615afa93d079';
  mulai constant date := date '2026-11-01';
begin
  if not exists (select 1 from bank_accounts where id = acc) then
    return;
  end if;

  -- Tanpa kata "mamaya" = beban Haengbocake: matikan aturan yang melempar ke Mamaya tanpa kata itu.
  update cashflow_rules set active = false, updated_at = now()
   where bank_account_id = acc and set_branch = 'Mamaya' and side_filter = 'debit'
     and match_value in ('lombok', 'bahan', 'wandi');
  update cashflow_rules set set_branch = null, updated_at = now()
   where bank_account_id = acc and set_branch = 'Mamaya' and match_value = E'pak joko\nongkir';

  insert into cashflow_rules
    (bank_account_id, priority, column_scope, match_type, match_value, set_category, set_branch, side_filter, is_fallback, extra_conditions, effective_from)
  values
    (acc, 1, 'sourceDestination', 'contains', E'EPAFRODITUS YUAN PICO\nMUHAMMAD ABDUL ARIFIN', 'Salaries & Wages', 'Semarang', 'debit', false, '[]', mulai),
    -- Gaji yang kebetulan lewat rekening dompet petugas tetap gaji.
    (acc, 2, 'sourceDestination', 'contains', 'NISA ALYA ALMAIDAH ShopeePay', 'Salaries & Wages', 'Pare', 'debit', false,
       '[{"columnScope":"notes","matchType":"contains","matchValue":"gaji","caseSensitive":false}]', mulai),
    (acc, 3, 'sourceDestination', 'contains', 'NUR FITRI PERMATA SARI Seabank', 'Salaries & Wages', 'Semarang', 'debit', false,
       '[{"columnScope":"notes","matchType":"contains","matchValue":"gaji","caseSensitive":false}]', mulai),
    -- Transfer ke dompet petugas = pindah uang; bebannya ada di nota.
    (acc, 4, 'sourceDestination', 'contains', 'NISA ALYA ALMAIDAH ShopeePay', 'Wealth Transfer', 'Pare', 'debit', false, '[]', mulai),
    (acc, 5, 'sourceDestination', 'contains', 'NUR FITRI PERMATA SARI Seabank', 'Wealth Transfer', 'Semarang', 'debit', false, '[]', mulai),
    -- Setoran tunai kas Pare lewat petugas, bukan penjualan.
    (acc, 6, 'sourceDestination', 'contains', 'NISA ALYA ALMAIDAH BRI', 'Wealth Transfer', 'Pare', 'credit', false, '[]', mulai),
    (acc, 7, 'notes', 'contains', 'mamaya', null, 'Mamaya', 'debit', false, '[]', mulai);

  insert into cashflow_rules
    (bank_account_id, priority, column_scope, match_type, match_value, set_category, set_branch, side_filter, is_fallback, extra_conditions)
  values
    (acc, 199, 'any', 'contains', '', null, 'Pusat', 'debit', true, '[]');
end $$;
