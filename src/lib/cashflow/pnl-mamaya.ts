import type { BranchCategoryBreakdown, BranchPnL, PnLReport } from "./pnl";

function gabungCabang(a: BranchPnL, b: BranchPnL): BranchPnL {
  const kategori = new Map<string, BranchCategoryBreakdown>();
  for (const c of [...a.byCategory, ...b.byCategory]) {
    const key = `${c.kind}|${c.category}`;
    const x = kategori.get(key);
    if (!x) {
      kategori.set(key, { ...c });
      continue;
    }
    x.credit += c.credit;
    x.debit += c.debit;
    x.directCredit += c.directCredit;
    x.directDebit += c.directDebit;
    x.posQrisCredit += c.posQrisCredit;
    x.posQrisDebit += c.posQrisDebit;
    x.pusatCredit += c.pusatCredit;
    x.pusatDebit += c.pusatDebit;
    if (c.details) x.details = [...(x.details ?? []), ...c.details].sort((p, q) => p.date.localeCompare(q.date));
  }
  return {
    operatingRevenue: a.operatingRevenue + b.operatingRevenue,
    operatingExpense: a.operatingExpense + b.operatingExpense,
    operatingProfit: a.operatingProfit + b.operatingProfit,
    nonOpRevenue: a.nonOpRevenue + b.nonOpRevenue,
    nonOpExpense: a.nonOpExpense + b.nonOpExpense,
    byCategory: [...kategori.values()],
  };
}

/**
 * Tampilan admin: Mamaya dilebur ke Semarang karena berbagi dapur, tenaga, laci, dan belanja bahan.
 * `byBranch.Mamaya` sengaja dibiarkan sebagai rincian "porsi Mamaya" yang SUDAH termasuk di Semarang —
 * pemakai hasil ini tidak boleh menjumlahkannya lagi. Hanya tampilan; investor dan bonus tetap memakai
 * laporan asli.
 */
export function gabungMamaya(report: PnLReport): PnLReport {
  return {
    ...report,
    months: report.months.map((m) => ({
      ...m,
      byBranch: { ...m.byBranch, Semarang: gabungCabang(m.byBranch.Semarang, m.byBranch.Mamaya) },
    })),
  };
}
