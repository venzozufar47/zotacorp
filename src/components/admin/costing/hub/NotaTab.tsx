import Link from "next/link";
import { ChevronLeft, ChevronRight } from "lucide-react";
import type {
  PendingMaterialRow,
  PurchaseSummary,
  PurchaseView,
} from "@/lib/actions/procurement-purchases.actions";
import type { MaterialChangeView } from "@/lib/actions/procurement-materials.actions";
import type { CashPosition } from "@/lib/actions/procurement-wallet.actions";
import { PendingMaterials } from "@/components/procurement/PendingMaterials";
import { MaterialChangesFeed } from "@/components/procurement/MaterialChangesFeed";
import type { ShopeeWallet } from "@/lib/actions/procurement-shopee.actions";
import { CashOverview } from "./CashOverview";
import { PurchaseHistory, PurchaseSummaryCard } from "@/components/procurement/PurchaseHistory";
import { Disclosure } from "./Disclosure";
import { UnpaidPanel } from "@/components/procurement/UnpaidPanel";
import { summarizeUnpaid } from "@/lib/procurement/credit";
import { formatRp } from "@/lib/cashflow/format";

const navBtn =
  "grid size-8 place-items-center rounded-lg border border-border bg-card text-muted-foreground transition-colors hover:text-foreground";

/**
 * Tab Nota belanja. Urutan menurut kepentingan: yang perlu keputusan owner (bahan baru, perubahan
 * daftar bahan) di atas dan terbuka, posisi kas terlipat, lalu ringkasan bulan dan riwayat nota.
 */
export function NotaTab({
  pending,
  changes,
  positions,
  wallets,
  summary,
  purchases,
  unpaid,
  today,
  monthLabel,
  prevHref,
  nextHref,
}: {
  pending: PendingMaterialRow[];
  changes: MaterialChangeView[];
  positions: CashPosition[];
  wallets: ShopeeWallet[];
  summary: PurchaseSummary | null;
  purchases: PurchaseView[];
  /** Semua nota belum dibayar (semua bulan) pada cabang terpilih. */
  unpaid: PurchaseView[];
  today: string;
  monthLabel: string;
  prevHref: string;
  nextHref: string | null;
}) {
  const unseen = changes.filter((c) => !c.ackedAt).length;
  const needsReview = pending.length + unseen;
  const negativeCash =
    positions.some((p) => p.procurementBalance !== null && p.procurementBalance < 0) ||
    wallets.some((w) => w.balance < 0);

  const unpaidRows = unpaid.filter((p) => p.dueDate).map((p) => ({ total: p.total, dueDate: p.dueDate!, brand: p.businessUnit }));
  const unpaidSum = summarizeUnpaid(unpaidRows, today);
  const unpaidBrands = [...new Set(unpaidRows.map((r) => r.brand))];

  return (
    <div className="space-y-4">
      {unpaid.length > 0 && (
        <Disclosure
          summary={`Utang dagang · ${formatRp(unpaidSum.total)}`}
          tone={unpaidSum.overdueCount > 0 ? "attention" : undefined}
          defaultOpen={unpaidSum.overdueCount > 0}
          hint={
            unpaidSum.overdueCount > 0 ? (
              <span className="font-semibold text-destructive">{unpaidSum.overdueCount} lewat jatuh tempo</span>
            ) : (
              `${unpaidSum.count} nota`
            )
          }
        >
          <div className="space-y-3">
            {unpaidBrands.length > 1 && (
              <ul className="space-y-1 text-xs">
                {unpaidBrands.map((b) => {
                  const s = summarizeUnpaid(unpaidRows.filter((r) => r.brand === b), today);
                  return (
                    <li key={b} className="flex justify-between gap-2">
                      <span>{b.replace("Haengbocake ", "")} · {s.count} nota</span>
                      <span className="tabular-nums">
                        {formatRp(s.total)}
                        {s.overdueCount > 0 && <span className="font-semibold text-destructive"> · {s.overdueCount} lewat</span>}
                      </span>
                    </li>
                  );
                })}
              </ul>
            )}
            <UnpaidPanel purchases={unpaid} today={today} />
          </div>
        </Disclosure>
      )}
      <div className="flex items-center gap-2">
        <Link href={prevHref} aria-label="Bulan sebelumnya" className={navBtn}>
          <ChevronLeft size={16} />
        </Link>
        <span className="min-w-32 text-center text-sm font-semibold capitalize">{monthLabel}</span>
        {nextHref ? (
          <Link href={nextHref} aria-label="Bulan berikutnya" className={navBtn}>
            <ChevronRight size={16} />
          </Link>
        ) : (
          <span aria-hidden className="size-8" />
        )}
      </div>

      {needsReview > 0 ? (
        <Disclosure summary={`Perlu ditinjau (${needsReview})`} tone="attention" defaultOpen>
          <div className="space-y-5">
            <PendingMaterials rows={pending} />
            <MaterialChangesFeed rows={changes} />
          </div>
        </Disclosure>
      ) : (
        changes.length > 0 && (
          <Disclosure summary={`Perubahan daftar bahan (${changes.length})`} hint="semua sudah dilihat">
            <MaterialChangesFeed rows={changes} />
          </Disclosure>
        )
      )}

      {(positions.length > 0 || wallets.length > 0) && (
        <Disclosure
          summary="Posisi kas pengadaan"
          defaultOpen={negativeCash}
          hint={negativeCash ? <span className="font-semibold text-destructive">ada saldo negatif</span> : undefined}
        >
          <CashOverview positions={positions} wallets={wallets} />
        </Disclosure>
      )}

      <div className="grid gap-4 lg:grid-cols-[minmax(0,22rem)_minmax(0,1fr)]">
        {summary && (
          <div className="lg:sticky lg:top-4 lg:self-start">
            <PurchaseSummaryCard summary={summary} title={`Pengeluaran ${monthLabel}`} />
          </div>
        )}
        <PurchaseHistory purchases={purchases} today={today} admin />
      </div>
    </div>
  );
}
