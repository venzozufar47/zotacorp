-- Rekening koran diinput lewat Claude Code (docs/REKENING_KORAN.md):
--  1. cashflow_bank_lines = mutasi bank apa adanya, tidak pernah diubah. Baris buku (cashflow_transactions) menempel
--     padanya; satu mutasi boleh dipecah jadi beberapa baris asalkan jumlahnya sama persis.
--  2. cashflow_decisions = alasan tiap pecahan / perubahan.
--  3. cashflow_period_locks = bulan yang sudah divalidasi tidak bisa berubah tanpa dibuka dulu.

create table public.cashflow_bank_lines (
  id uuid primary key default gen_random_uuid(),
  bank_account_id uuid not null references public.bank_accounts (id),
  transaction_date date not null,
  transaction_time text,
  debit numeric(16,2) not null default 0 check (debit >= 0),
  credit numeric(16,2) not null default 0 check (credit >= 0),
  running_balance numeric(16,2),
  source_destination text,
  transaction_details text,
  notes text,
  reference text,
  description text not null,
  source_file text not null,
  imported_at timestamptz not null default now()
);
create index cashflow_bank_lines_account_date_idx on public.cashflow_bank_lines (bank_account_id, transaction_date);

alter table public.cashflow_transactions add column bank_line_id uuid references public.cashflow_bank_lines (id);
create index cashflow_tx_bank_line_idx on public.cashflow_transactions (bank_line_id) where bank_line_id is not null;

create table public.cashflow_decisions (
  id uuid primary key default gen_random_uuid(),
  bank_account_id uuid not null references public.bank_accounts (id),
  bank_line_id uuid references public.cashflow_bank_lines (id),
  action text not null check (action in ('pecah', 'kategori', 'kunci', 'buka')),
  reason text not null check (length(btrim(reason)) > 0),
  before jsonb,
  after jsonb,
  created_at timestamptz not null default now()
);
create index cashflow_decisions_line_idx on public.cashflow_decisions (bank_line_id);

create table public.cashflow_period_locks (
  bank_account_id uuid not null references public.bank_accounts (id),
  year integer not null,
  month integer not null check (month between 1 and 12),
  locked_at timestamptz not null default now(),
  primary key (bank_account_id, year, month)
);

do $$
declare t text;
begin
  foreach t in array array['cashflow_bank_lines', 'cashflow_decisions', 'cashflow_period_locks'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('create policy %I on public.%I for select to authenticated using (public.is_admin())', t || '_admin_select', t);
    execute format('revoke all on public.%I from anon', t);
    execute format('grant select on public.%I to authenticated', t);
    execute format('grant select, insert, update, delete on public.%I to service_role', t);
  end loop;
end $$;

-- ── Penjaga ─────────────────────────────────────────────────────────────

create or replace function public.cashflow_bank_line_immutable() returns trigger language plpgsql as $$
begin
  raise exception 'Mutasi bank asli tidak boleh diubah atau dihapus';
end $$;
create trigger cashflow_bank_line_immutable before update or delete on public.cashflow_bank_lines
  for each row execute function public.cashflow_bank_line_immutable();

-- Jumlah baris buku harus sama persis dengan mutasi aslinya (diperiksa saat commit).
create or replace function public.cashflow_check_line_total() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  v_id uuid;
  v_ids uuid[] := '{}';
  l public.cashflow_bank_lines;
  d numeric; c numeric;
begin
  if tg_op <> 'INSERT' then v_ids := v_ids || old.bank_line_id; end if;
  if tg_op <> 'DELETE' then v_ids := v_ids || new.bank_line_id; end if;
  foreach v_id in array array_remove(v_ids, null) loop
    select * into l from public.cashflow_bank_lines where id = v_id;
    select coalesce(sum(debit), 0), coalesce(sum(credit), 0) into d, c
      from public.cashflow_transactions where bank_line_id = v_id;
    if d <> l.debit or c <> l.credit then
      raise exception 'Mutasi % % harus berjumlah debit % / kredit %, bukan % / %',
        l.transaction_date, l.description, l.debit, l.credit, d, c;
    end if;
  end loop;
  return null;
end $$;
create constraint trigger cashflow_check_line_total
  after insert or delete or update of debit, credit, bank_line_id on public.cashflow_transactions
  deferrable initially deferred
  for each row execute function public.cashflow_check_line_total();

create or replace function public.cashflow_assert_unlocked(p_statement uuid, p_date date, p_year integer, p_month integer)
returns void language plpgsql security definer set search_path = public as $$
declare acc uuid;
begin
  select bank_account_id into acc from public.cashflow_statements where id = p_statement;
  if exists (
    select 1 from public.cashflow_period_locks k
    where k.bank_account_id = acc
      and ((k.year = extract(year from p_date) and k.month = extract(month from p_date))
        or (k.year = p_year and k.month = p_month))
  ) then
    raise exception 'Bulan % sudah dikunci untuk rekening ini — buka dulu dengan alasan', to_char(p_date, 'YYYY-MM');
  end if;
end $$;

create or replace function public.cashflow_guard_locked() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_op <> 'INSERT' then
    perform public.cashflow_assert_unlocked(old.statement_id, old.transaction_date, old.effective_period_year, old.effective_period_month);
  end if;
  if tg_op <> 'DELETE' then
    perform public.cashflow_assert_unlocked(new.statement_id, new.transaction_date, new.effective_period_year, new.effective_period_month);
    return new;
  end if;
  return old;
end $$;
create trigger cashflow_guard_locked
  before insert or delete or update of statement_id, transaction_date, debit, credit, category, branch,
    effective_period_year, effective_period_month, description
  on public.cashflow_transactions
  for each row execute function public.cashflow_guard_locked();

-- ── Operasi (hanya service_role) ────────────────────────────────────────

create or replace function public.cashflow_statement_for(p_account uuid, p_date date)
returns uuid language plpgsql security definer set search_path = public as $$
declare v uuid;
begin
  insert into public.cashflow_statements (bank_account_id, period_year, period_month, opening_balance, closing_balance, status, confirmed_at)
  values (p_account, extract(year from p_date)::int, extract(month from p_date)::int, 0, 0, 'confirmed', now())
  on conflict (bank_account_id, period_year, period_month) do nothing;
  select id into v from public.cashflow_statements
   where bank_account_id = p_account and period_year = extract(year from p_date)::int
     and period_month = extract(month from p_date)::int;
  return v;
end $$;

-- p_lines: [{date,time,debit,credit,balance,source,details,notes,reference,description,reason,
--            tx_ids:[uuid]  (baris buku lama yang ditautkan)  ATAU  parts:[{debit,credit,category,branch,
--            effective_year,effective_month,description}]  (baris buku baru)}]  — urut dari yang paling lama.
create or replace function public.cashflow_import_lines(p_account uuid, p_source_file text, p_lines jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  l jsonb; part jsonb;
  v_line uuid; v_n integer; v_sort integer; v_stmt uuid; v_bal numeric;
  v_new integer := 0; v_linked integer := 0;
  v_ids uuid[];
begin
  for l in select value from jsonb_array_elements(p_lines) loop
    insert into public.cashflow_bank_lines (bank_account_id, transaction_date, transaction_time, debit, credit,
      running_balance, source_destination, transaction_details, notes, reference, description, source_file)
    values (p_account, (l->>'date')::date, l->>'time', (l->>'debit')::numeric, (l->>'credit')::numeric,
      (l->>'balance')::numeric, l->>'source', l->>'details', l->>'notes', l->>'reference', l->>'description', p_source_file)
    returning id into v_line;

    if l ? 'tx_ids' then
      v_ids := array(select jsonb_array_elements_text(l->'tx_ids'))::uuid[];
      update public.cashflow_transactions set bank_line_id = v_line
       where id = any (v_ids) and bank_line_id is null
         and statement_id in (select id from public.cashflow_statements where bank_account_id = p_account);
      get diagnostics v_n = row_count;
      if v_n <> cardinality(v_ids) then
        raise exception 'Baris lama untuk mutasi % % tidak bisa ditautkan', l->>'date', l->>'description';
      end if;
      v_linked := v_linked + 1;
    else
      v_n := jsonb_array_length(l->'parts');
      v_stmt := public.cashflow_statement_for(p_account, (l->>'date')::date);
      select coalesce(max(sort_order), -1) into v_sort from public.cashflow_transactions where statement_id = v_stmt;
      -- Saldo tiap pecahan berjalan dari saldo sebelum mutasi sampai saldo mutasi.
      v_bal := (l->>'balance')::numeric - (l->>'credit')::numeric + (l->>'debit')::numeric;
      for part in select value from jsonb_array_elements(l->'parts') loop
        v_sort := v_sort + 1;
        v_bal := v_bal + (part->>'credit')::numeric - (part->>'debit')::numeric;
        insert into public.cashflow_transactions (statement_id, bank_line_id, transaction_date, transaction_time,
          source_destination, transaction_details, notes, reference, description, debit, credit, running_balance,
          category, branch, effective_period_year, effective_period_month, sort_order)
        values (v_stmt, v_line, (l->>'date')::date, l->>'time', l->>'source', l->>'details', l->>'notes', l->>'reference',
          coalesce(part->>'description', l->>'description'), (part->>'debit')::numeric, (part->>'credit')::numeric, v_bal,
          part->>'category', part->>'branch', (part->>'effective_year')::int, (part->>'effective_month')::int, v_sort);
      end loop;
      v_new := v_new + 1;
    end if;

    if v_n > 1 and coalesce(btrim(l->>'reason'), '') = '' then
      raise exception 'Pecahan mutasi % % wajib diberi alasan', l->>'date', l->>'description';
    end if;
    if coalesce(btrim(l->>'reason'), '') <> '' then
      insert into public.cashflow_decisions (bank_account_id, bank_line_id, action, reason, after)
      values (p_account, v_line, case when v_n > 1 then 'pecah' else 'kategori' end, l->>'reason',
        (select jsonb_agg(jsonb_build_object('debit', debit, 'credit', credit, 'category', category, 'branch', branch,
           'effective_year', effective_period_year, 'effective_month', effective_period_month) order by sort_order)
         from public.cashflow_transactions where bank_line_id = v_line));
    end if;
  end loop;

  -- Saldo awal/akhir tiap bulan mengikuti mutasi asli terakhir yang tersimpan.
  update public.cashflow_statements s set closing_balance = x.bal, updated_at = now()
  from (
    select distinct on (date_trunc('month', transaction_date))
      date_trunc('month', transaction_date) as bulan, running_balance as bal
    from public.cashflow_bank_lines
    where bank_account_id = p_account and running_balance is not null
    order by date_trunc('month', transaction_date), transaction_date desc, transaction_time desc, imported_at desc
  ) x
  where s.bank_account_id = p_account
    and make_date(s.period_year, s.period_month, 1) = x.bulan::date
    and exists (select 1 from jsonb_array_elements(p_lines) as e(v)
                 where e.v ? 'parts' and date_trunc('month', (e.v->>'date')::date) = x.bulan);

  return jsonb_build_object('baru', v_new, 'ditautkan', v_linked);
end $$;

-- Ganti kategori / pecah ulang satu mutasi yang sudah tersimpan.
create or replace function public.cashflow_reclassify(p_line uuid, p_parts jsonb, p_reason text)
returns void language plpgsql security definer set search_path = public as $$
declare
  l public.cashflow_bank_lines;
  base public.cashflow_transactions;
  part jsonb;
  v_before jsonb; v_bal numeric; v_i integer := 0; v_ids uuid[]; v_sort integer;
begin
  if coalesce(btrim(p_reason), '') = '' then raise exception 'Alasan wajib diisi'; end if;
  select * into l from public.cashflow_bank_lines where id = p_line;
  if l.id is null then raise exception 'Mutasi tidak ditemukan'; end if;

  v_ids := array(select id from public.cashflow_transactions where bank_line_id = p_line order by sort_order, id);
  select * into base from public.cashflow_transactions where id = v_ids[1];
  select jsonb_agg(jsonb_build_object('debit', debit, 'credit', credit, 'category', category, 'branch', branch,
           'effective_year', effective_period_year, 'effective_month', effective_period_month) order by sort_order)
    into v_before from public.cashflow_transactions where bank_line_id = p_line;

  v_bal := l.running_balance - l.credit + l.debit;
  select coalesce(max(sort_order), 0) into v_sort from public.cashflow_transactions where statement_id = base.statement_id;
  for part in select value from jsonb_array_elements(p_parts) loop
    v_i := v_i + 1;
    v_bal := v_bal + (part->>'credit')::numeric - (part->>'debit')::numeric;
    if v_i <= cardinality(v_ids) then
      update public.cashflow_transactions set
        debit = (part->>'debit')::numeric, credit = (part->>'credit')::numeric, running_balance = v_bal,
        category = part->>'category', branch = part->>'branch',
        effective_period_year = (part->>'effective_year')::int, effective_period_month = (part->>'effective_month')::int,
        description = coalesce(part->>'description', description)
      where id = v_ids[v_i];
    else
      v_sort := v_sort + 1;
      insert into public.cashflow_transactions (statement_id, bank_line_id, transaction_date, transaction_time,
        source_destination, transaction_details, notes, reference, description, debit, credit, running_balance,
        category, branch, effective_period_year, effective_period_month, sort_order)
      values (base.statement_id, p_line, base.transaction_date, base.transaction_time, base.source_destination,
        base.transaction_details, base.notes, base.reference, coalesce(part->>'description', l.description),
        (part->>'debit')::numeric, (part->>'credit')::numeric, v_bal, part->>'category', part->>'branch',
        (part->>'effective_year')::int, (part->>'effective_month')::int, v_sort);
    end if;
  end loop;
  if v_i < cardinality(v_ids) then
    delete from public.cashflow_transactions where id = any (v_ids[v_i + 1 :]);
  end if;

  insert into public.cashflow_decisions (bank_account_id, bank_line_id, action, reason, before, after)
  values (l.bank_account_id, p_line, case when v_i > 1 then 'pecah' else 'kategori' end, p_reason, v_before, p_parts);
end $$;

create or replace function public.cashflow_lock_month(p_account uuid, p_year integer, p_month integer, p_reason text)
returns void language plpgsql security definer set search_path = public as $$
declare v_loose integer;
begin
  select count(*) into v_loose
    from public.cashflow_transactions t join public.cashflow_statements s on s.id = t.statement_id
   where s.bank_account_id = p_account and t.bank_line_id is null
     and t.transaction_date >= make_date(p_year, p_month, 1)
     and t.transaction_date < make_date(p_year, p_month, 1) + interval '1 month';
  if v_loose > 0 then
    raise exception 'Masih ada % baris yang belum dicocokkan dengan file bank', v_loose;
  end if;
  insert into public.cashflow_period_locks (bank_account_id, year, month) values (p_account, p_year, p_month);
  insert into public.cashflow_decisions (bank_account_id, action, reason, after)
  values (p_account, 'kunci', p_reason, jsonb_build_object('year', p_year, 'month', p_month));
end $$;

create or replace function public.cashflow_unlock_month(p_account uuid, p_year integer, p_month integer, p_reason text)
returns void language plpgsql security definer set search_path = public as $$
begin
  delete from public.cashflow_period_locks where bank_account_id = p_account and year = p_year and month = p_month;
  if not found then raise exception 'Bulan itu tidak sedang dikunci'; end if;
  insert into public.cashflow_decisions (bank_account_id, action, reason, after)
  values (p_account, 'buka', p_reason, jsonb_build_object('year', p_year, 'month', p_month));
end $$;

do $$
declare f text;
begin
  foreach f in array array[
    'cashflow_assert_unlocked(uuid, date, integer, integer)',
    'cashflow_statement_for(uuid, date)',
    'cashflow_import_lines(uuid, text, jsonb)',
    'cashflow_reclassify(uuid, jsonb, text)',
    'cashflow_lock_month(uuid, integer, integer, text)',
    'cashflow_unlock_month(uuid, integer, integer, text)'
  ] loop
    execute format('revoke all on function public.%s from public, anon, authenticated', f);
    execute format('grant execute on function public.%s to service_role', f);
  end loop;
end $$;
