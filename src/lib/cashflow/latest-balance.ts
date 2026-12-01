import type { SupabaseClient } from "@supabase/supabase-js";
import { computeLatestBalance } from "./balance";

interface BalanceParts {
  anchor_rows: Array<{
    transaction_date: string;
    transaction_time: string | null;
    debit: number;
    credit: number;
    running_balance: number | null;
    sort_order: number | null;
  }>;
  tail_net: number;
  min_date: string | null;
  max_date: string | null;
}

/**
 * Same result as `computeLatestBalance` over a rekening's whole ledger, but the
 * database sends only the anchor group and the net after it (egress).
 */
export async function loadLatestBalance(
  supabase: Pick<SupabaseClient, "rpc">,
  accountId: string,
  excludeCategory?: string
): Promise<{ balance: number; minDate: string | null; maxDate: string | null }> {
  const { data, error } = await supabase.rpc("cashflow_balance_parts", {
    p_account_id: accountId,
    ...(excludeCategory ? { p_exclude_category: excludeCategory } : {}),
  });
  if (error) throw new Error(`Gagal membaca buku kas: ${error.message}`);
  const parts = data as unknown as BalanceParts;
  const anchorBalance = computeLatestBalance(
    parts.anchor_rows.map((t) => ({
      date: t.transaction_date,
      time: t.transaction_time,
      debit: Number(t.debit),
      credit: Number(t.credit),
      runningBalance: t.running_balance !== null ? Number(t.running_balance) : null,
      sortOrder: t.sort_order,
    }))
  );
  return {
    balance: anchorBalance + Number(parts.tail_net),
    minDate: parts.min_date,
    maxDate: parts.max_date,
  };
}
