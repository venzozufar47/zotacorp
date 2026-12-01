"use server";

import { createClient } from "@/lib/supabase/server";
import { getCurrentRole } from "@/lib/supabase/cached";
import { loadLatestBalance } from "@/lib/cashflow/latest-balance";
import { POS_QRIS_CATEGORY } from "@/lib/cashflow/categories";

export interface CashBalanceRow {
  branch: string;
  balance: number;
}

/**
 * Saldo kas FISIK (bukan omzet) rekening kas Haengbocake per cabang, untuk
 * kartu Omzet di Home admin.
 *
 * ADMIN-ONLY — sengaja TIDAK ikut `canViewRevenueDashboard("haengbocake")`
 * seperti omzet di atasnya. Saldo kas lebih sensitif daripada angka omzet
 * (lihat larangan serupa di cashflow-assignments.actions.ts: assignee
 * ber-scope terbatas memang tidak boleh melihat `running_balance`).
 * Delegasi lihat-omzet ke karyawan lain tidak otomatis membuka saldo kas.
 *
 * Logikanya PERSIS `getAccountSummaries` (kartu Keuangan) — anchor ke
 * `running_balance` tersimpan terakhir + kumulasi kredit−debit, dan buang
 * QRIS non-operasional dari ledger kas — supaya angkanya tidak pernah
 * berbeda dari yang dilihat di Kas Cabang / rekening detail.
 */
export async function getHaengbocakeCashBalances(): Promise<CashBalanceRow[]> {
  const role = await getCurrentRole();
  if (role !== "admin") return [];

  const supabase = await createClient();
  const { data: accounts } = await supabase
    .from("bank_accounts")
    .select("id, default_branch")
    .eq("business_unit", "Haengbocake")
    .eq("bank", "cash")
    .eq("is_active", true)
    // Rekening POS "wadah" (Mamaya) tidak punya laci/saldo sendiri — ikut rekening induk.
    .is("ledger_account_id", null)
    .order("default_branch", { ascending: true });

  const rows: CashBalanceRow[] = [];
  for (const acct of (accounts ?? []) as Array<{
    id: string;
    default_branch: string | null;
  }>) {
    const branch = acct.default_branch ?? "-";
    // Cash rekening menampung cash + QRIS sale POS dalam satu ledger;
    // saldo FISIK = tanpa QRIS non-operasional (sama seperti
    // getAccountSummaries).
    const balance = await loadLatestBalance(supabase, acct.id, POS_QRIS_CATEGORY)
      .then((r) => r.balance)
      .catch(() => 0);
    rows.push({ branch, balance });
  }
  return rows;
}
