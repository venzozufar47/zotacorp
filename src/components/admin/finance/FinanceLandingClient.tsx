"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Banknote, TrendingUp, Inbox, Users } from "lucide-react";
import { cn } from "@/lib/utils";
import { AccountCard } from "./AccountCard";
import { BranchCashCard } from "./BranchCashCard";
import { getAllCashPositions } from "@/lib/actions/procurement-wallet.actions";
import { getShopeeWallet } from "@/lib/actions/procurement-shopee.actions";
import { walletName } from "@/lib/procurement/wallet-label";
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
  /** Bulan terakhir yang dikunci per rekening, mis. "Sep 2026". */
  lockedThrough: Record<string, string>;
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
  lockedThrough,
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

  // Kas cabang Haengbocake tampil sebagai tiga kantong (laci, uang pengadaan, Shopee/Seabank). Wadah pembukuan
  // "Dompet Pengadaan" bukan uang sungguhan, jadi tidak jadi kartu sendiri.
  const branchCash = isAdmin && activeBusinessUnit === "Haengbocake"
    ? visibleAccounts.filter((a) => a.bank === "cash" && (a.defaultBranch === "Pare" || a.defaultBranch === "Semarang"))
    : [];
  // Urutan tampil: Jago, Mandiri, rekening lain, lalu kas Semarang dan Pare.
  branchCash.sort((a, b) => (b.defaultBranch ?? "").localeCompare(a.defaultBranch ?? ""));
  const urutan = (bank: string) => (bank === "jago" ? 0 : bank === "mandiri" ? 1 : bank === "cash" ? 3 : 2);
  const branchIds = new Set(branchCash.map((a) => a.id));
  const notaAccount = (branch: string) =>
    visibleAccounts.find((a) => a.bank === "other" && a.defaultBranch === branch) ?? null;
  const cards = visibleAccounts
    .filter((a) => !branchIds.has(a.id) && !(isAdmin && a.bank === "other"))
    .sort((a, b) => urutan(a.bank) - urutan(b.bank));

  const [pockets, setPockets] = useState<Record<string, { laci: number | null; pengadaan: number | null; dompet: number | null }> | null>(null);
  const hasBranchCash = branchCash.length > 0;
  useEffect(() => {
    if (!hasBranchCash) return;
    let active = true;
    Promise.all([
      getAllCashPositions(),
      getShopeeWallet("Haengbocake Pare"),
      getShopeeWallet("Haengbocake Semarang"),
    ]).then(([pos, pare, smg]) => {
      if (!active) return;
      const next: Record<string, { laci: number | null; pengadaan: number | null; dompet: number | null }> = {};
      for (const [branch, wallet] of [["Pare", pare], ["Semarang", smg]] as const) {
        const p = pos.ok ? pos.data?.find((x) => x.businessUnit === `Haengbocake ${branch}`) : undefined;
        next[branch] = {
          laci: p?.drawer.balance ?? null,
          pengadaan: p?.procurementBalance ?? null,
          dompet: wallet.ok && wallet.data ? wallet.data.balance : null,
        };
      }
      setPockets(next);
    });
    return () => {
      active = false;
    };
  }, [hasBranchCash]);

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
          <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,20rem),1fr))] gap-4 [&>*]:max-w-96">
            {cards.map((acc) => {
              const sum = summaries[acc.id];
              return (
                <AccountCard
                  key={acc.id}
                  href={`/admin/finance/rekening/${acc.id}`}
                  name={acc.accountName}
                  bank={acc.bank}
                  bankLabel={BANK_LABELS[acc.bank]}
                  kind={acc.bank === "cash" ? "kas" : acc.bank === "other" ? "dompet" : "bank"}
                  accountNumber={acc.accountNumber}
                  balance={sum ? sum.latestBalance : summariesLoading ? null : 0}
                  lastDate={sum?.maxDate ? formatDate(sum.maxDate) : null}
                  lockedThrough={lockedThrough[acc.id] ?? null}
                  note={
                    sum?.withdrawn && sum.withdrawn.count > 0
                      ? `Sudah dikurangi ${sum.withdrawn.count} pencairan`
                      : null
                  }
                  posHref={acc.posEnabled ? (acc.defaultBranch === "Semarang" ? "/possemarang" : "/pospare") : null}
                />
              );
            })}
            {branchCash.map((acc) => {
              const branch = acc.defaultBranch as string;
              const nota = notaAccount(branch);
              return (
                <BranchCashCard
                  key={acc.id}
                  branch={branch}
                  href={`/admin/finance/rekening/${acc.id}`}
                  notaHref={nota ? `/admin/finance/rekening/${nota.id}` : null}
                  posHref={branch === "Semarang" ? "/possemarang" : "/pospare"}
                  walletName={walletName(`Haengbocake ${branch}`)}
                  loading={pockets === null}
                  laci={pockets?.[branch]?.laci ?? null}
                  pengadaan={pockets?.[branch]?.pengadaan ?? null}
                  dompet={pockets?.[branch]?.dompet ?? null}
                />
              );
            })}
          </div>
          <p className="text-xs text-muted-foreground">Rekening koran diinput lewat Claude Code.</p>
        </>
      )}
    </div>
  );
}
