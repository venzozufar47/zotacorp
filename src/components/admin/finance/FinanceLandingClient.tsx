"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Banknote, ArrowRight, TrendingUp, Smartphone, Inbox, Users } from "lucide-react";
import { cn } from "@/lib/utils";
import { formatIDR } from "@/lib/cashflow/format";
import {
  getAccountSummaries,
  type AccountSummary,
} from "@/lib/actions/cashflow.actions";
import type { BankCode } from "@/lib/cashflow/types";

interface StatementRow {
  id: string;
  period_month: number;
  period_year: number;
  opening_balance: number;
  closing_balance: number;
  status: string;
  pdf_path: string | null;
  created_at: string;
  confirmed_at: string | null;
}

interface AccountRow {
  id: string;
  businessUnit: string;
  bank: BankCode;
  accountNumber: string | null;
  accountName: string;
  isActive: boolean;
  posEnabled: boolean;
  /** Cabang default rekening — menentukan URL POS (/pospare vs /possemarang). */
  defaultBranch: string | null;
  statements: StatementRow[];
}

interface Props {
  businessUnits: string[];
  activeBusinessUnit: string;
  accounts: AccountRow[];
  /** Gates admin-only actions (BU tabs, "Profit &
   *  Loss" link). Non-admin assignees only see their assigned
   *  rekening in a read-only header. */
  isAdmin: boolean;
}

const BU_AVAILABILITY: Record<string, boolean> = {
  Haengbocake: true,
  "Yeobo Space": true,
  "Yeobo Booth": true,
  Gritamora: false,
};

function formatDate(s: string): string {
  return new Date(s + "T00:00:00").toLocaleDateString("id-ID", { day: "numeric", month: "short", year: "numeric" });
}

const BANK_LABELS: Record<BankCode, string> = {
  mandiri: "Bank Mandiri",
  jago: "Bank Jago",
  bca: "BCA",
  bri: "BRI",
  bni: "BNI",
  cash: "Cash",
  mayar: "Mayar",
  other: "Bank lainnya",
};

export function FinanceLandingClient({
  businessUnits,
  activeBusinessUnit,
  accounts,
  isAdmin,
}: Props) {
  const router = useRouter();

  const visibleAccounts = useMemo(
    () => accounts.filter((a) => a.isActive),
    [accounts]
  );

  // Saldo + periode dihitung dari scan full-ledger → berat. Ambil setelah
  // shell render supaya halaman terasa instan; tampilkan skeleton sebagai
  // visual cue selama belum selesai.
  const [summaries, setSummaries] = useState<Record<string, AccountSummary>>({});
  const [summariesLoading, setSummariesLoading] = useState(true);
  const idsKey = visibleAccounts.map((a) => a.id).join(",");

  useEffect(() => {
    let active = true;
    setSummaries({});
    setSummariesLoading(true);
    const items = visibleAccounts.map((a) => ({ id: a.id, bank: a.bank }));
    if (items.length === 0) {
      setSummariesLoading(false);
      return;
    }
    getAccountSummaries(items)
      .then((res) => {
        if (!active) return;
        if (res.ok && res.data) setSummaries(res.data);
      })
      .finally(() => {
        if (active) setSummariesLoading(false);
      });
    return () => {
      active = false;
    };
    // idsKey berubah saat daftar rekening (atau BU aktif) berganti.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [idsKey]);

  function handleBUChange(bu: string) {
    if (!BU_AVAILABILITY[bu]) return;
    router.push(`/admin/finance?bu=${encodeURIComponent(bu)}`);
  }

  // Kas dan bank dipisah; rekening dompet (saldo selalu nol) dilipat supaya tidak ikut dibaca sebagai saldo.
  const groups = [
    { id: "bank", label: "Bank", items: visibleAccounts.filter((a) => a.bank !== "cash" && a.bank !== "other") },
    { id: "kas", label: "Kas", items: visibleAccounts.filter((a) => a.bank === "cash") },
  ].filter((g) => g.items.length > 0);
  const others = visibleAccounts.filter((a) => a.bank === "other");

  const navLink =
    "inline-flex h-9 items-center gap-1.5 rounded-md border border-border bg-card px-3 text-xs font-semibold text-foreground hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

  function row(acc: AccountRow) {
    const sum = summaries[acc.id];
    const pending = !sum && summariesLoading;
    const posHref = acc.defaultBranch === "Semarang" ? "/possemarang" : "/pospare";
    return (
      <li key={acc.id} className="flex items-center border-b border-border/60 last:border-0">
        <Link
          href={`/admin/finance/rekening/${acc.id}`}
          className="flex min-h-14 min-w-0 flex-1 items-center gap-3 px-3 py-2 hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <span className="min-w-0 flex-1">
            <span className="block truncate text-sm font-semibold text-foreground">{acc.accountName}</span>
            <span className="block truncate text-xs text-muted-foreground">
              {BANK_LABELS[acc.bank]}
              {acc.accountNumber ? ` ${acc.accountNumber}` : ""}
              {sum?.maxDate ? ` · data s/d ${formatDate(sum.maxDate)}` : ""}
              {sum?.withdrawn && sum.withdrawn.count > 0 ? ` · dikurangi ${sum.withdrawn.count} pencairan` : ""}
            </span>
          </span>
          {pending ? (
            <span className="h-5 w-24 animate-pulse rounded bg-muted" aria-label="Menghitung saldo…" />
          ) : (
            <span className="whitespace-nowrap text-sm font-semibold tabular-nums text-foreground">
              Rp {formatIDR(sum?.latestBalance ?? 0)}
            </span>
          )}
          <ArrowRight size={14} aria-hidden className="shrink-0 text-muted-foreground" />
        </Link>
        {acc.posEnabled && (
          <Link href={posHref} aria-label={`Buka POS ${acc.accountName}`} className="mr-2 inline-flex size-10 shrink-0 items-center justify-center rounded-md text-primary hover:bg-primary/10">
            <Smartphone size={15} aria-hidden />
          </Link>
        )}
      </li>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        {isAdmin ? (
          <div role="group" aria-label="Unit bisnis" className="flex gap-1 overflow-x-auto rounded-lg bg-muted p-1">
            {businessUnits
              .filter((bu) => BU_AVAILABILITY[bu] === true)
              .map((bu) => (
                <button
                  key={bu}
                  type="button"
                  aria-pressed={bu === activeBusinessUnit}
                  onClick={() => handleBUChange(bu)}
                  className={cn(
                    "h-9 whitespace-nowrap rounded-md px-3 text-sm font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    bu === activeBusinessUnit ? "bg-card text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground"
                  )}
                >
                  {bu}
                </button>
              ))}
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">Rekening yang kamu akses</p>
        )}
        {isAdmin && (
          <nav aria-label="Halaman keuangan lain" className="flex flex-wrap gap-1.5">
            <Link href={`/admin/finance/pnl?bu=${encodeURIComponent(activeBusinessUnit)}`} className={navLink}>
              <TrendingUp size={14} aria-hidden /> Laba rugi
            </Link>
            <Link href="/admin/finance/assignments" className={navLink}>
              <Inbox size={14} aria-hidden /> Perlu diisi
            </Link>
            <Link href="/admin/finance/employees" className={navLink}>
              <Users size={14} aria-hidden /> Cabang karyawan
            </Link>
          </nav>
        )}
      </div>

      {visibleAccounts.length === 0 ? (
        <div className="space-y-2 rounded-2xl border border-dashed border-border p-8 text-center">
          <Banknote size={24} className="mx-auto text-muted-foreground" aria-hidden />
          <p className="text-sm text-muted-foreground">Belum ada rekening untuk {activeBusinessUnit}.</p>
        </div>
      ) : (
        <>
          {groups.map((g) => (
            <section key={g.id} aria-label={g.label} className="space-y-1.5">
              <h2 className="text-xs font-semibold text-muted-foreground">{g.label}</h2>
              <ul className="overflow-hidden rounded-2xl border border-border bg-card">{g.items.map(row)}</ul>
            </section>
          ))}
          {others.length > 0 && (
            <details className="space-y-1.5">
              <summary className="cursor-pointer text-xs font-semibold text-muted-foreground">
                Lainnya ({others.length})
              </summary>
              <ul className="mt-1.5 overflow-hidden rounded-2xl border border-border bg-card">{others.map(row)}</ul>
            </details>
          )}
          <p className="text-xs text-muted-foreground">Rekening koran diinput lewat Claude Code.</p>
        </>
      )}
    </div>
  );
}
