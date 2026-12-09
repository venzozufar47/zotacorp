import Link from "next/link";
import { ChevronRight } from "lucide-react";
import { formatRp } from "@/lib/cashflow/format";
import { summarizeUnpaid, type UnpaidSummary } from "@/lib/procurement/credit";
import type { PurchaseView } from "@/lib/actions/procurement-purchases.actions";
import { PurchaseCard } from "./PurchaseHistory";

/** Bagian "Belum dibayar" di tab Belanja: total di atas, nota urut jatuh tempo terdekat, detail diketuk. */
export function UnpaidPanel({ purchases, today }: { purchases: PurchaseView[]; today: string }) {
  const list = purchases
    .filter((p) => p.dueDate)
    .sort((a, b) => (a.dueDate! < b.dueDate! ? -1 : a.dueDate! > b.dueDate! ? 1 : 0));
  if (list.length === 0) {
    return (
      <p className="rounded-xl border border-dashed border-border p-8 text-center text-sm text-muted-foreground">
        Tidak ada nota yang belum dibayar. Nota bayar nanti dicatat lewat tab &ldquo;Catat&rdquo; &rarr; &ldquo;Bayar nanti&rdquo;.
      </p>
    );
  }
  const sum = summarizeUnpaid(list.map((p) => ({ total: p.total, dueDate: p.dueDate! })), today);
  return (
    <div className="space-y-3">
      <div className="rounded-xl border border-border bg-card px-4 py-3">
        <p className="text-xs text-muted-foreground">Belum dibayar</p>
        <p className="font-display text-2xl font-extrabold tabular-nums">{formatRp(sum.total)}</p>
        <p className="text-xs text-muted-foreground">
          {sum.count} nota
          {sum.overdueCount > 0 && <span className="font-semibold text-destructive"> · {sum.overdueCount} lewat jatuh tempo</span>}
        </p>
      </div>
      <div className="space-y-1.5">
        {list.map((p) => (
          <PurchaseCard key={p.id} p={p} admin={false} today={today} />
        ))}
      </div>
    </div>
  );
}

/** Strip kecil di tab Catat: hanya tampil bila ada utang. */
export function UnpaidStrip({ summary, brand }: { summary: UnpaidSummary; brand: string }) {
  if (summary.count === 0) return null;
  return (
    <Link
      href={`/pengadaan?tab=belanja&bagian=utang&bu=${encodeURIComponent(brand)}`}
      prefetch={false}
      className="flex min-h-12 items-center gap-2 rounded-xl border border-border bg-card px-3.5 py-2 text-sm active:bg-muted"
    >
      <span className="min-w-0 flex-1">
        <span className="font-semibold">Belum dibayar {formatRp(summary.total)}</span>
        <span className="block text-xs text-muted-foreground">
          {summary.count} nota
          {summary.overdueCount > 0 && <span className="font-semibold text-destructive"> · {summary.overdueCount} lewat jatuh tempo</span>}
        </span>
      </span>
      <ChevronRight size={16} className="shrink-0 text-muted-foreground" />
    </Link>
  );
}
