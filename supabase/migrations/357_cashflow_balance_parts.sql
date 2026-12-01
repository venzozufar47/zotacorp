-- Latest balance without shipping the whole ledger to the app (egress).
--
-- computeLatestBalance() only depends on the earliest (date, time) group that
-- holds a stored running_balance, plus the net movement after that group. This
-- returns exactly those two parts; the formula itself stays in TypeScript
-- (src/lib/cashflow/balance.ts). security invoker: RLS applies as before.
create or replace function public.cashflow_balance_parts(
  p_account_id uuid,
  p_exclude_category text default null
) returns jsonb
language sql
stable
security invoker
set search_path = public, pg_temp
as $$
  with tx as materialized (
    select t.id,
           t.transaction_date as d,
           coalesce(t.transaction_time, '') collate "C" as tm,
           t.transaction_time, t.debit, t.credit, t.running_balance, t.sort_order
    from cashflow_transactions t
    join cashflow_statements s on s.id = t.statement_id
    where s.bank_account_id = p_account_id
      and (p_exclude_category is null or t.category is distinct from p_exclude_category)
  ),
  anchor as (
    select d, tm from tx where running_balance is not null order by d, tm limit 1
  )
  select jsonb_build_object(
    'anchor_rows', coalesce((
      select jsonb_agg(jsonb_build_object(
               'transaction_date', tx.d,
               'transaction_time', tx.transaction_time,
               'debit', tx.debit,
               'credit', tx.credit,
               'running_balance', tx.running_balance,
               'sort_order', tx.sort_order
             ) order by tx.id)
      from tx join anchor a on tx.d = a.d and tx.tm = a.tm
    ), '[]'::jsonb),
    -- No stored balance anywhere: the whole ledger is the tail.
    'tail_net', coalesce((
      select sum(tx.credit - tx.debit)
      from tx
      where not exists (select 1 from anchor)
         or (tx.d, tx.tm) > (select a.d, a.tm from anchor a)
    ), 0),
    'min_date', (select min(d) from tx),
    'max_date', (select max(d) from tx)
  );
$$;

revoke all on function public.cashflow_balance_parts(uuid, text) from public, anon;
grant execute on function public.cashflow_balance_parts(uuid, text) to authenticated, service_role;
