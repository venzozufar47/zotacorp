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

function formatDateRange(from: string, to: string): string {
  const fmt = (s: string) =>
    new Date(s + "T00:00:00").toLocaleDateString("id-ID", {
      day: "numeric",
      month: "short",
      year: "numeric",
    });
  return from === to ? fmt(from) : `${fmt(from)} — ${fmt(to)}`;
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

  const navLink =
    "inline-flex h-9 items-center gap-1.5 rounded-md border border-border bg-card px-3 text-xs font-semibold text-foreground hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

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
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          {visibleAccounts.map((acc) => (
            <Link
              key={acc.id}
              href={`/admin/finance/rekening/${acc.id}`}
              className="group block rounded-3xl border border-border bg-card p-5 space-y-4 hover:border-primary/50 hover:shadow-[0_4px_20px_-8px_rgba(0,90,101,0.25)] transition"
            >
              <div className="min-w-0">
                <p className="font-display text-base font-semibold text-foreground truncate">
                  {acc.accountName}
                </p>
                <p className="text-xs text-muted-foreground mt-0.5 font-mono">
                  {BANK_LABELS[acc.bank]}
                  {acc.accountNumber ? ` • ${acc.accountNumber}` : ""}
                </p>
              </div>

              {/* Summary block — no nested link, the outer card is the
                  navigation target. Actions (upload / manual / delete)
                  all live inside the detail page, not here. */}
              <div className="rounded-2xl border border-border/70 bg-background/50 p-3">
                {(() => {
                  const sum = summaries[acc.id];
                  const pending = !sum && summariesLoading;
                  return (
                    <>
                      <div className="space-y-0.5">
                        <p className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                          Saldo terakhir
                        </p>
                        {sum ? (
                          <p className="font-mono tabular-nums text-lg font-semibold text-foreground">
                            Rp {formatIDR(sum.latestBalance)}
                          </p>
                        ) : pending ? (
                          <span
                            className="mt-1 block h-6 w-32 animate-pulse rounded-md bg-muted"
                            aria-label="Menghitung saldo…"
                          />
                        ) : (
                          <p className="font-mono tabular-nums text-lg font-semibold text-foreground">
                            Rp {formatIDR(0)}
                          </p>
                        )}
                      </div>
                      {sum?.withdrawn && sum.withdrawn.count > 0 && (
                        <p className="mt-1 text-[11px] text-muted-foreground">
                          Sudah dikurangi {sum.withdrawn.count} pencairan (Rp{" "}
                          {formatIDR(sum.withdrawn.amount)}) + biaya pencairan
                        </p>
                      )}
                      {sum ? (
                        sum.minDate &&
                        sum.maxDate && (
                          <p className="mt-2 text-[11px] text-muted-foreground">
                            Periode:{" "}
                            <span className="text-foreground">
                              {formatDateRange(sum.minDate, sum.maxDate)}
                            </span>
                          </p>
                        )
                      ) : pending ? (
                        <span className="mt-2 block h-3 w-40 animate-pulse rounded bg-muted/70" />
                      ) : null}
                    </>
                  );
                })()}
                <p className="mt-3 text-xs font-semibold text-primary inline-flex items-center gap-1 group-hover:gap-2 transition-all">
                  Lihat cashflow
                  <ArrowRight size={12} />
                </p>
              </div>

              {/* POS shortcut — muncul hanya untuk rekening pos_enabled.
                  Pakai <span role="button"> bukan <Link> untuk menghindari
                  nested-anchor HTML yang invalid (card parent sudah Link). */}
              {acc.posEnabled && (() => {
                // Pare kanonik di /pospare; Semarang di /possemarang.
                const posHref =
                  acc.defaultBranch === "Semarang" ? "/possemarang" : "/pospare";
                return (
                <span
                  role="button"
                  tabIndex={0}
                  onClick={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    router.push(posHref);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      e.stopPropagation();
                      router.push(posHref);
                    }
                  }}
                  className="inline-flex items-center gap-1.5 px-3 h-8 rounded-full bg-primary/10 text-primary text-xs font-semibold hover:bg-primary/15 transition cursor-pointer"
                >
                  <Smartphone size={12} />
                  Buka POS
                </span>
                );
              })()}
            </Link>
          ))}
          </div>
          <p className="text-xs text-muted-foreground">Rekening koran diinput lewat Claude Code.</p>
        </>
      )}
    </div>
  );
}
