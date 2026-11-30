export const dynamic = "force-dynamic";

import { redirect, notFound } from "next/navigation";
import Link from "next/link";
import { ArrowLeft, Lock, Settings2 } from "lucide-react";
import { getCurrentUser, getCurrentRole } from "@/lib/supabase/cached";
import { createClient } from "@/lib/supabase/server";
import { RekeningDetailClient } from "@/components/admin/finance/RekeningDetailClient";
import { RekeningAuthorizersCard } from "@/components/admin/finance/RekeningAuthorizersCard";
import {
  getRekeningAuthorizers,
  listPosAuthorizerCandidates,
  getMayarLiveBalance,
} from "@/lib/actions/cashflow.actions";
import { CashflowTable } from "@/components/admin/finance/CashflowTable";
import { RealtimeRefresher } from "@/components/shared/RealtimeRefresher";
import { AuditLedger } from "@/components/admin/finance/AuditLedger";
import { jakartaDateString } from "@/lib/utils/jakarta";
import { walletName } from "@/lib/procurement/wallet-label";
import { getCategoryPresets, POS_QRIS_CATEGORY } from "@/lib/cashflow/categories";
import { formatIDR } from "@/lib/cashflow/format";
import { verifyBalance } from "@/lib/cashflow/parsers/shared";
import { sortChronologicalDesc, sortChronologicalAsc } from "@/lib/cashflow/chronological";
import { computeLatestBalance } from "@/lib/cashflow/balance";
import { getMayarWithdrawalAdjustment } from "@/lib/cashflow/mayar-balance";
import { createAdminClient } from "@/lib/actions/_supabase-admin";
import { cn } from "@/lib/utils";
import { AlertTriangle, CheckCircle2 } from "lucide-react";

const BANK_LABELS: Record<string, string> = {
  mandiri: "Bank Mandiri",
  jago: "Bank Jago",
  bca: "BCA",
  bri: "BRI",
  bni: "BNI",
  cash: "Cash",
  other: "Bank lainnya",
};

/**
 * Lifetime cashflow view per rekening. Renders a single continuous
 * summary of every transaction the admin has ever logged for this
 * account, regardless of which monthly PDF batch it came from. The
 * monthly batch concept (cashflow_statements) remains a useful
 * grouping for upload + review, but here it's folded into a side list
 * so the admin can drill into a specific batch to edit it.
 */
export default async function RekeningDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ mode?: string }>;
}) {
  const { id } = await params;
  const { mode } = await searchParams;

  const user = await getCurrentUser();
  if (!user) redirect("/");
  const role = await getCurrentRole();
  const isAdmin = role === "admin";

  const supabase = await createClient();

  // Non-admin must be an explicit assignee of THIS rekening. RLS
  // would filter the account row to null in that case too, so this
  // check is mostly a defensive fast-path + gives us a clean 404
  // instead of whatever the data layer returns.
  if (!isAdmin) {
    const { data: assignment } = await supabase
      .from("bank_account_assignees")
      .select("bank_account_id")
      .eq("bank_account_id", id)
      .eq("user_id", user.id)
      .maybeSingle();
    if (!assignment) notFound();
  }

  const { data: account } = await supabase
    .from("bank_accounts")
    .select(
      "id, business_unit, bank, account_name, account_number, is_active, pdf_password, source_url, source_sheet, last_synced_at, default_branch, custom_categories, pos_enabled, claude_only"
    )
    .eq("id", id)
    .maybeSingle();
  if (!account) notFound();
  if (isAdmin && account.bank === "other" && account.default_branch) {
    const { data: kas } = await supabase
      .from("bank_accounts")
      .select("id")
      .eq("business_unit", account.business_unit)
      .eq("bank", "cash")
      .eq("default_branch", account.default_branch)
      .is("ledger_account_id", null)
      .maybeSingle();
    if (kas)
      redirect(
        `/admin/finance/rekening/${kas.id}?sumber=${walletName(`Haengbocake ${account.default_branch}`)}`
      );
  }

  // Load statements + transactions in parallel. PostgREST default
  // (dan `db-max-rows`) nge-cap response ke 1000 row, jadi untuk
  // rekening dengan history panjang (Jago: ratusan+per-bulan) kita
  // paginate via `.range()` sampai dapat partial page. Tanpa loop
  // ini admin cuma bisa lihat 1000 tx paling baru — halaman 21+ hilang.
  type TxRow = {
    id: string;
    transaction_date: string;
    transaction_time: string | null;
    source_destination: string | null;
    transaction_details: string | null;
    description: string;
    debit: string | number;
    credit: string | number;
    running_balance: string | number | null;
    category: string | null;
    branch: string | null;
    notes: string | null;
    sort_order: number;
    effective_period_year: number | null;
    effective_period_month: number | null;
    attachment_path: string | null;
    assigned_to_user_id: string | null;
    bank_line_id: string | null;
  };
  async function fetchAllTransactions(): Promise<TxRow[]> {
    const PAGE = 1000;
    const out: TxRow[] = [];
    for (let offset = 0; ; offset += PAGE) {
      const { data, error } = await supabase
        .from("cashflow_transactions")
        .select(
          "id, transaction_date, transaction_time, source_destination, transaction_details, description, debit, credit, running_balance, category, branch, notes, sort_order, effective_period_year, effective_period_month, attachment_path, assigned_to_user_id, bank_line_id, cashflow_statements!inner(bank_account_id)"
        )
        .eq("cashflow_statements.bank_account_id", id)
        // Newest first at the top. Within a single date, sort by time
        // desc so 22:29 appears above 10:50. Rows without a time fall
        // back to sort_order ASC — the parser writes rows in the order
        // the PDF prints them (Jago prints newest-first), so sort_order
        // 0 is the newest row of its batch.
        .order("transaction_date", { ascending: false })
        .order("transaction_time", { ascending: false, nullsFirst: false })
        .order("sort_order", { ascending: true })
        .range(offset, offset + PAGE - 1);
      if (error) throw error;
      const rows = (data ?? []) as unknown as TxRow[];
      out.push(...rows);
      if (rows.length < PAGE) break;
    }
    return out;
  }

  const [{ data: statements }, transactions] = await Promise.all([
    supabase
      .from("cashflow_statements")
      .select(
        "id, period_month, period_year, opening_balance, closing_balance, status, created_at, confirmed_at"
      )
      .eq("bank_account_id", id)
      .order("period_year", { ascending: false })
      .order("period_month", { ascending: false }),
    fetchAllTransactions(),
  ]);

  const statementList = statements ?? [];

  // Batch-fetch nama profile untuk semua assignee unik di tx list,
  // supaya CashflowTable bisa render label "Assigned: <name>" tanpa
  // round-trip per row. Empty set kalau tidak ada tx ter-assign.
  const assigneeIds = Array.from(
    new Set(
      (transactions ?? [])
        .map((t) => t.assigned_to_user_id)
        .filter((v): v is string => !!v)
    )
  );
  const assigneeNameById = new Map<string, string>();
  if (assigneeIds.length > 0) {
    const { data: profileRows } = await supabase
      .from("profiles")
      .select("id, full_name")
      .in("id", assigneeIds);
    for (const p of profileRows ?? []) {
      assigneeNameById.set(p.id, p.full_name);
    }
  }

  const rawTxList = (transactions ?? []).map((t) => ({
    id: t.id,
    date: t.transaction_date,
    time: t.transaction_time,
    sourceDestination: t.source_destination,
    transactionDetails: t.transaction_details,
    description: t.description,
    debit: Number(t.debit),
    credit: Number(t.credit),
    runningBalance: t.running_balance !== null ? Number(t.running_balance) : null,
    sortOrder: t.sort_order,
    category: t.category,
    branch: t.branch,
    notes: t.notes,
    effectivePeriodYear: t.effective_period_year,
    effectivePeriodMonth: t.effective_period_month,
    attachmentPath: t.attachment_path,
    assignedToUserId: t.assigned_to_user_id,
    assigneeName: t.assigned_to_user_id
      ? assigneeNameById.get(t.assigned_to_user_id) ?? null
      : null,
    bankLineId: t.bank_line_id,
  }));
  // Re-sort in memory with the balance-chain tiebreaker for rows
  // that share the same (date, time). SQL ORDER BY can't model the
  // "B comes after A if A.balance === B.balance − B.credit + B.debit"
  // rule, so we apply it here to fix intra-minute ordering (e.g. a
  // pocket transfer + its counterpart debit at 18:50:00).
  const txList = sortChronologicalDesc(rawTxList);

  // Lifetime balance reconciliation. Opening = FIRST tx's pre-tx
  // balance, closing = LAST tx's runningBalance. Uses the same
  // balance-chain-aware chronological sort so the "first" and "last"
  // rows are correct even when multiple tx share a minute.
  const chronological = sortChronologicalAsc(
    txList
      .filter((t) => t.runningBalance !== null)
      .map((t) => ({ ...t, runningBalance: t.runningBalance as number }))
  );
  const canVerify = chronological.length > 0;
  const openingBalance = canVerify
    ? chronological[0].runningBalance -
      chronological[0].credit +
      chronological[0].debit
    : 0;
  // Shared helper — same anchor+cumulation rule as the landing card
  // and the per-row Saldo column in CashflowTable.
  //
  // Cash rekening twist: rekening Cash Pare nampung cash + QRIS sale
  // POS. QRIS nambahin balance rekening tapi tidak fisik di laci, jadi
  // "Saldo terakhir" yang dikonsumsi admin = saldo kas fisik, exclude
  // row kategori QRIS. Verification tetap pakai total (full rekening
  // balance) supaya invariant opening+Σ−Σ=closing tetap valid.
  const latestBalance = computeLatestBalance(txList);
  const tillRows =
    account.bank === "cash"
      ? txList.filter((t) => t.category !== POS_QRIS_CATEGORY)
      : txList;
  // Ledger balance verification (opening + Σcredit − Σdebit === closing)
  // stays anchored to the raw cashflow_transactions total — Mayar's
  // ledger only ever grows (disbursement never posts a debit there),
  // so this invariant is still meaningful for catching missed/duplicate
  // rows. It's just not "how much can actually be withdrawn right now".
  const verification = canVerify
    ? verifyBalance(openingBalance, Number(latestBalance), txList)
    : null;

  // Mayar: "Saldo terakhir" dari ledger cuma naik terus (lihat catatan
  // di getMayarLiveBalance) — tidak pernah mencerminkan dana yang
  // sudah dicairkan ke rekening bank tujuan. Tarik saldo TERSEDIA
  // langsung dari API Mayar untuk rekening ini; kalau API gagal,
  // turun ke saldo ledger apa adanya (dengan label lama) daripada
  // menampilkan halaman kosong.
  let mayarBalance: import("@/lib/cashflow/mayar").MayarBalance | null = null;
  let mayarBalanceError: string | null = null;
  if (account.bank === "mayar") {
    const res = await getMayarLiveBalance(account.id);
    if (res.ok && res.data) mayarBalance = res.data;
    else mayarBalanceError = !res.ok ? res.error : "Gagal memuat saldo Mayar.";
  }

  // Perkiraan saldo terkini dari ledger: pendapatan net − dana yang sudah
  // dicairkan ke rekening bank − biaya pencairan yang belum tercatat.
  // Selalu dihitung untuk Mayar: jadi cadangan saat API tak tersedia, dan
  // pembanding silang saat API tersedia.
  let mayarEstimate: {
    balance: number;
    principal: number;
    count: number;
    uncoveredFees: number;
  } | null = null;
  if (account.bank === "mayar") {
    try {
      const adj = await getMayarWithdrawalAdjustment(createAdminClient(), account.id);
      mayarEstimate = {
        ...adj,
        balance: Number(latestBalance) - adj.principal - adj.uncoveredFees,
      };
    } catch (e) {
      console.error("[rekening] mayar withdrawal adjustment failed", e);
    }
  }

  const displayLabel =
    account.bank === "cash"
      ? "Saldo kas fisik"
      : mayarBalance
        ? "Saldo tersedia"
        : mayarEstimate
          ? "Saldo terkini (perkiraan)"
          : "Saldo terakhir";
  const displayBalance =
    account.bank === "cash"
      ? computeLatestBalance(tillRows)
      : mayarBalance
        ? mayarBalance.balanceActive
        : mayarEstimate
          ? mayarEstimate.balance
          : latestBalance;

  const manage = !account.claude_only && account.bank !== "other" && (!isAdmin || mode === "kelola");
  let lockedMonths: string[] = [];
  let decisions: { bankLineId: string; reason: string; createdAt: string }[] = [];
  if (isAdmin) {
    const [{ data: locks }, { data: notes }] = await Promise.all([
      supabase.from("cashflow_period_locks" as never).select("year, month").eq("bank_account_id", id),
      supabase
        .from("cashflow_decisions" as never)
        .select("bank_line_id, reason, created_at")
        .eq("bank_account_id", id)
        .not("bank_line_id", "is", null)
        .order("created_at", { ascending: true }),
    ]);
    lockedMonths = ((locks ?? []) as unknown as { year: number; month: number }[])
      .map((k) => `${k.year}-${String(k.month).padStart(2, "0")}`)
      .sort();
    decisions = ((notes ?? []) as unknown as { bank_line_id: string; reason: string; created_at: string }[]).map((n) => ({
      bankLineId: n.bank_line_id,
      reason: n.reason,
      createdAt: n.created_at,
    }));
  }
  const lastLocked = lockedMonths.at(-1);
  const lastDate = txList[0]?.date;
  const longDate = (d: string) =>
    new Date(d + "T00:00:00").toLocaleDateString("id-ID", { day: "numeric", month: "short", year: "numeric" });

  // Kas cabang Haengbocake: belanja dompet petugas (Shopee/Seabank) ikut tampil di daftar yang sama. Baris itu tidak
  // menyentuh saldo kas; saldo dan verifikasi di atas tetap dari buku kas saja.
  let auditRows: (typeof txList[number] & { source?: string | null })[] = txList;
  const branch = account.default_branch;
  if (isAdmin && !manage && account.bank === "cash" && account.business_unit === "Haengbocake" && (branch === "Pare" || branch === "Semarang")) {
    const brand = `Haengbocake ${branch}`;
    const [{ data: lines }, { data: dompet }, { data: shiftExpenses }] = await Promise.all([
      supabase
        .from("procurement_purchase_lines" as never)
        .select("cashflow_transaction_id, procurement_purchases!inner(business_unit, money_source)")
        .eq("procurement_purchases.business_unit", brand)
        .not("cashflow_transaction_id", "is", null)
        .order("id"),
      supabase.from("bank_accounts").select("id").eq("bank", "other").eq("business_unit", "Haengbocake").eq("default_branch", branch).maybeSingle(),
      supabase.from("pos_shift_expenses" as never).select("cashflow_transaction_id").not("cashflow_transaction_id", "is", null).order("id"),
    ]);
    const sourceByTx = new Map<string, string>(
      ((lines ?? []) as unknown as { cashflow_transaction_id: string; procurement_purchases: { money_source: string } }[]).map(
        (l) => [l.cashflow_transaction_id, l.procurement_purchases.money_source === "laci" ? "Laci" : "Pengadaan"]
      )
    );
    for (const e of (shiftExpenses ?? []) as unknown as { cashflow_transaction_id: string }[])
      sourceByTx.set(e.cashflow_transaction_id, "Laci");
    let walletRows: TxRow[] = [];
    if (dompet) {
      const { data } = await supabase
        .from("cashflow_transactions")
        .select(
          "id, transaction_date, transaction_time, source_destination, transaction_details, description, debit, credit, running_balance, category, branch, notes, sort_order, effective_period_year, effective_period_month, attachment_path, assigned_to_user_id, bank_line_id, cashflow_statements!inner(bank_account_id)"
        )
        .eq("cashflow_statements.bank_account_id", dompet.id)
        // Hanya belanjanya; pasangan "Dana dompet untuk…" cuma penyeimbang pembukuan.
        .gt("debit", 0)
        .order("id");
      walletRows = (data ?? []) as unknown as TxRow[];
    }
    const wallet = walletName(brand);
    auditRows = [
      ...txList.map((t) => ({ ...t, source: sourceByTx.get(t.id) ?? "Kas" })),
      ...walletRows.map((t) => ({
        id: t.id,
        date: t.transaction_date,
        time: t.transaction_time,
        sourceDestination: null,
        transactionDetails: `Nota ${wallet}`,
        description: t.description,
        debit: Number(t.debit),
        credit: 0,
        runningBalance: null,
        sortOrder: t.sort_order,
        category: t.category,
        branch: t.branch,
        notes: null,
        effectivePeriodYear: t.effective_period_year,
        effectivePeriodMonth: t.effective_period_month,
        attachmentPath: null,
        assignedToUserId: null,
        assigneeName: null,
        bankLineId: null,
        source: wallet,
      })),
    ].sort((a, b) => b.date.localeCompare(a.date) || (b.time ?? "").localeCompare(a.time ?? ""));
  }

  return (
    <div className="space-y-4 animate-fade-up">
      {/* Live update saat ada tx baru di rekening ini */}
      <RealtimeRefresher
        channel={`admin-rekening-${account.id}-tx`}
        table="cashflow_transactions"
        debounceMs={400}
      />
      <RealtimeRefresher
        channel={`admin-rekening-${account.id}-stmt`}
        table="cashflow_statements"
        filter={`bank_account_id=eq.${account.id}`}
        debounceMs={400}
      />
      <header className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div className="min-w-0 space-y-1">
          <Link
            href={`/admin/finance?bu=${encodeURIComponent(account.business_unit)}`}
            className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
          >
            <ArrowLeft size={13} aria-hidden />
            Keuangan
          </Link>
          <h1 className="font-display text-xl font-semibold text-foreground">{account.account_name}</h1>
          <p className="flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
            <span>
              {BANK_LABELS[account.bank] ?? account.bank}
              {account.account_number ? ` ${account.account_number}` : ""} · {account.business_unit}
            </span>
            {lastDate && <span>· data s/d {longDate(lastDate)}</span>}
            {lastLocked && (
              <span className="inline-flex items-center gap-1">
                · <Lock size={11} aria-hidden /> terkunci s/d {longDate(lastLocked + "-01").slice(2)}
              </span>
            )}
            {account.claude_only && <span>· diubah lewat Claude Code</span>}
          </p>
        </div>
        <div className="flex items-center gap-3 sm:flex-col sm:items-end sm:gap-1">
          <p className="text-xs text-muted-foreground">{displayLabel}</p>
          <p className="text-xl font-semibold tabular-nums text-foreground">Rp {formatIDR(Number(displayBalance))}</p>
          {verification && (
            <p className={cn("inline-flex items-center gap-1 text-xs font-medium", verification.match ? "text-success" : "text-destructive")}>
              {verification.match ? <CheckCircle2 size={13} aria-hidden /> : <AlertTriangle size={13} aria-hidden />}
              {verification.match ? "Saldo cocok" : `Selisih Rp ${verification.diff.toLocaleString("id-ID")}`}
            </p>
          )}
        </div>
      </header>
      <div className="grid grid-cols-1 gap-1 empty:hidden">
      {mayarBalance && mayarBalance.balancePending > 0 && (
          <p className="text-xs text-muted-foreground">
            + Rp {formatIDR(mayarBalance.balancePending)} pending (belum bisa dicairkan)
          </p>
        )}
        {mayarEstimate && (
          <div className="space-y-0.5 text-xs text-muted-foreground tabular-nums">
            <p>
              {mayarBalance ? "Perkiraan dari ledger: " : "Rincian: "}
              Rp {formatIDR(Number(latestBalance))} (pendapatan net − biaya
              yang sudah tercatat) − Rp {formatIDR(mayarEstimate.principal)} sudah
              dicairkan ({mayarEstimate.count}×)
              {mayarEstimate.uncoveredFees > 0 && (
                <>
                  {" "}
                  − Rp {formatIDR(mayarEstimate.uncoveredFees)} biaya pencairan
                  belum tercatat
                </>
              )}
              {mayarBalance && <> = Rp {formatIDR(mayarEstimate.balance)}</>}
            </p>
          </div>
        )}
        {mayarBalanceError && (
          <p className="text-xs text-destructive">
            Saldo real-time Mayar tidak bisa diambil ({mayarBalanceError}) — angka di
            atas adalah perkiraan dari ledger dikurangi pencairan dan biayanya.
          </p>
        )}
      </div>

      {verification && !verification.match && (
        <LifetimeBalancePanel
          openingBalance={openingBalance}
          closingBalance={Number(latestBalance)}
          verification={verification}
        />
      )}

      {isAdmin && !account.claude_only && account.bank !== "other" && (
        <div className="flex flex-wrap items-center justify-end gap-2">
          <Link
            href={manage ? `/admin/finance/rekening/${account.id}` : `/admin/finance/rekening/${account.id}?mode=kelola`}
            className="inline-flex h-9 items-center gap-1.5 rounded-md border border-border px-3 text-xs font-semibold text-foreground hover:bg-muted"
          >
            <Settings2 size={14} aria-hidden />
            {manage ? "Kembali ke audit" : "Kelola transaksi"}
          </Link>
        </div>
      )}

      {manage ? (
        <>
          <RekeningDetailClient
            account={{
              id: account.id,
              accountName: account.account_name,
              bank: account.bank as "mandiri" | "jago" | "bca" | "bri" | "bni" | "cash" | "other",
              businessUnit: account.business_unit,
              pdfPassword: account.pdf_password,
              sourceUrl: account.source_url,
              sourceSheet: account.source_sheet,
              lastSyncedAt: account.last_synced_at,
              defaultBranch: account.default_branch,
              // Belum ada daftar sendiri → isi dialog "Atur kategori" dengan bawaan yang sedang berlaku.
              customCategories:
                Array.isArray(account.custom_categories) && (account.custom_categories as string[]).length > 0
                  ? (account.custom_categories as string[])
                  : [...resolvePresets(account).credit],
              posEnabled: account.pos_enabled,
              claudeOnly: account.claude_only,
            }}
            presets={resolvePresets(account)}
            isAdmin={isAdmin}
          />
          {isAdmin && account.pos_enabled && (
            <details className="rounded-2xl border border-border bg-card p-3">
              <summary className="cursor-pointer text-sm font-semibold">Otorisasi POS</summary>
              <div className="pt-3">
                <RekeningAuthorizersSection bankAccountId={account.id} />
              </div>
            </details>
          )}
          <CashflowTable
            transactions={txList}
            categoryPresets={resolvePresets(account)}
            bankAccountId={account.id}
            bank={account.bank}
          />
        </>
      ) : (
        <AuditLedger
          rows={auditRows}
          accountName={account.account_name}
          today={jakartaDateString(new Date())}
          lockedMonths={lockedMonths}
          decisions={decisions}
          showBalance={txList.some((t) => t.runningBalance !== null)}
        />
      )}
    </div>
  );
}

/**
 * Pick the category preset for this rekening. Custom list (admin-
 * managed, stored on bank_accounts.custom_categories) always wins
 * when present; otherwise fall back to the (BU, bank) default.
 * For cash-profile overrides, credit and debit share the same list.
 */
function resolvePresets(account: {
  business_unit: string;
  bank: string;
  custom_categories: unknown;
}) {
  const fallback = getCategoryPresets(account.business_unit, account.bank);
  const custom = account.custom_categories;
  if (Array.isArray(custom) && custom.length > 0) {
    const list = (custom as unknown[]).filter(
      (v): v is string => typeof v === "string" && v.trim().length > 0
    );
    if (list.length > 0) {
      return {
        credit: list,
        debit: list,
        branches: fallback.branches,
      };
    }
  }
  return fallback;
}

function LifetimeBalancePanel({
  openingBalance,
  closingBalance,
  verification,
}: {
  openingBalance: number;
  closingBalance: number;
  verification: {
    match: boolean;
    computed: number;
    diff: number;
    sumCredit: number;
    sumDebit: number;
  };
}) {
  const { match, computed, diff, sumCredit, sumDebit } = verification;
  return (
    <div
      className={cn(
        "rounded-2xl border-2 p-4 space-y-2",
        match
          ? "border-success/40 bg-success/5"
          : "border-destructive/40 bg-destructive/5"
      )}
    >
      <div className="flex items-center gap-2">
        {match ? (
          <>
            <CheckCircle2 size={16} className="text-success" />
            <p className="text-sm font-semibold text-success">
              Saldo cocok — seluruh transaksi lifetime terverifikasi
            </p>
          </>
        ) : (
          <>
            <AlertTriangle size={16} className="text-destructive" />
            <p className="text-sm font-semibold text-destructive">
              Saldo tidak cocok — ada transaksi yang kurang, berlebih, atau
              nominalnya salah
            </p>
          </>
        )}
      </div>
      <div className="grid grid-cols-2 sm:grid-cols-5 gap-3 text-xs pt-1">
        <BalRow label="Saldo awal" value={openingBalance} tone="neutral" />
        <BalRow label="+ Total kredit" value={sumCredit} tone="success" sign="+" />
        <BalRow label="− Total debit" value={sumDebit} tone="destructive" sign="−" />
        <BalRow
          label="= Hitung saldo akhir"
          value={computed}
          tone={match ? "success" : "destructive"}
          strong
        />
        <BalRow
          label="Saldo akhir tercatat"
          value={closingBalance}
          tone={match ? "success" : "destructive"}
          strong
        />
      </div>
      {!match && (
        <p className="text-xs text-destructive pt-1 leading-snug">
          Selisih: <strong>Rp {diff.toLocaleString("id-ID")}</strong>. Cek
          daftar transaksi di bawah: kemungkinan ada baris yang nominalnya salah, dobel, atau hilang.
        </p>
      )}
    </div>
  );
}

function BalRow({
  label,
  value,
  tone,
  sign,
  strong,
}: {
  label: string;
  value: number;
  tone: "neutral" | "success" | "destructive";
  sign?: "+" | "−";
  strong?: boolean;
}) {
  return (
    <div className="space-y-0.5">
      <p className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
        {label}
      </p>
      <p
        className={cn(
          // No font-mono: the utility resolves to a generic stack
          // on some platforms, and weight/size shifts swap font
          // family. tabular-nums alone gets us digit alignment on
          // the app's default sans, keeping balance + summary cards
          // visually consistent.
          "tabular-nums font-semibold",
          strong ? "text-sm" : "text-xs",
          tone === "success"
            ? "text-success"
            : tone === "destructive"
            ? "text-destructive"
            : "text-foreground"
        )}
      >
        {sign ?? ""} Rp {value.toLocaleString("id-ID")}
      </p>
    </div>
  );
}

async function RekeningAuthorizersSection({
  bankAccountId,
}: {
  bankAccountId: string;
}) {
  const [authorizers, candidates] = await Promise.all([
    getRekeningAuthorizers(bankAccountId),
    listPosAuthorizerCandidates(bankAccountId),
  ]);
  return (
    <RekeningAuthorizersCard
      bankAccountId={bankAccountId}
      initial={authorizers}
      candidates={candidates}
    />
  );
}
