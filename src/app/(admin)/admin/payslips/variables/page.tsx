export const dynamic = "force-dynamic";

import Link from "next/link";
import { redirect } from "next/navigation";
import { getCurrentUser, getCurrentRole } from "@/lib/supabase/cached";
import { createClient } from "@/lib/supabase/server";
import { HubTabs } from "@/components/admin/karyawan/HubTabs";
import { PayrollFlow, type PayrollView } from "@/components/admin/PayrollFlow";
import { PayslipDisputesPanel } from "@/components/admin/PayslipDisputesPanel";
import {
  PayslipSanggahanPanel,
  type SanggahanItem,
} from "@/components/admin/PayslipSanggahanPanel";
import { PayslipPaymentsTable, type PaymentRow } from "@/components/admin/PayslipPaymentsTable";
import { PayslipViewPersist } from "@/components/admin/PayslipViewPersist";
import { CustomCakeBonusView } from "@/components/admin/CustomCakeBonusView";
import {
  DecoratorBonusCards,
  type DecoratorRecipient,
} from "@/components/admin/DecoratorBonusCards";
import { getCustomCakeBonusMonth } from "@/lib/actions/custom-cake-bonus.actions";
import { getDecoratorBonuses } from "@/lib/cake-bonus";
import { CAKE_BONUS_POSITIONS } from "@/lib/cake-bonus/positions";
import { listOpenPayslipDisputes } from "@/lib/actions/payslip-disputes.actions";
import { resignedSlipStays } from "@/lib/payslip/resigned";
import type { PayslipSettings } from "@/lib/supabase/types";

interface SearchParams {
  month?: string;
  year?: string;
  view?: string;
  /** "1" membuka panel bonus cake di bawah daftar slip. */
  bonus?: string;
  /** Saring ke satu karyawan (dibuka dari profil karyawan). */
  user?: string;
}

export default async function PayslipVariablesPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}) {
  const user = await getCurrentUser();
  if (!user) redirect("/");
  const role = await getCurrentRole();
  if (role !== "admin") redirect("/dashboard");

  const sp = await searchParams;
  const today = new Date();
  const month = parseInt(sp.month ?? String(today.getMonth() + 1), 10);
  const year = parseInt(sp.year ?? String(today.getFullYear()), 10);
  const view: PayrollView = sp.view === "payments" ? "payments" : "slip";
  // view=bonus-cake dari tautan lama membuka panel bonus di langkah Periksa.
  const bonusOpen =
    view === "slip" && (sp.bonus === "1" || sp.view === "bonus-cake");

  const focusUser = sp.user && /^[0-9a-f-]{36}$/.test(sp.user) ? sp.user : null;
  const supabase = await createClient();
  // Extra-work logs date range: bulan target (1st → end of month).
  const monthStart = `${year}-${String(month).padStart(2, "0")}-01`;
  const monthEnd =
    month === 12
      ? `${year + 1}-01-01`
      : `${year}-${String(month + 1).padStart(2, "0")}-01`;

  // Lima query independen — jalankan paralel. (Deliverables menyusul
  // karena butuh payslip ids.) Investors never receive payslips —
  // exclude them from the payroll editor so an admin can't accidentally
  // create/finalize payslip settings for an investor account. (No NULL
  // roles exist in profiles.)
  const baseEmployees = supabase
    .from("profiles")
    .select("id, full_name, email, business_unit, is_active, resigned_at")
    .eq("payslip_excluded", false)
    .neq("role", "investor")
    .order("business_unit", { ascending: true, nullsFirst: false })
    .order("full_name");
  // Saringan satu karyawan hanya aktif bila ?user= diisi; tanpa itu query sama seperti semula.
  const employeesQuery = focusUser ? baseEmployees.eq("id", focusUser) : baseEmployees;
  const [
    { data: allEmployees },
    { data: settings },
    { data: payslips },
    { data: extraWorkLogs },
    { data: kinds },
  ] = await Promise.all([
    employeesQuery,
    supabase.from("payslip_settings").select("*"),
    supabase.from("payslips").select("*").eq("month", month).eq("year", year),
    supabase
      .from("extra_work_logs")
      .select(
        "id, user_id, date, kind, notes, formula_override, custom_rate_idr, multiplier_override"
      )
      .gte("date", monthStart)
      .lt("date", monthEnd)
      .order("date", { ascending: true }),
    supabase
      .from("extra_work_kinds")
      .select("name, formula_kind, fixed_rate_idr, daily_multiplier"),
  ]);

  // Karyawan resign hanya tampil bila slip bulan ini masih harus diurus (lihat resigned.ts).
  const slipOf = new Map((payslips ?? []).map((p) => [p.user_id, p]));
  const employees = (allEmployees ?? []).filter((e) => {
    const slip = slipOf.get(e.id);
    return e.is_active || (!!slip && resignedSlipStays(slip, e.resigned_at));
  });

  // Deliverables fetch: hanya untuk payslips yang ada di bulan ini.
  // Group ke Map<payslip_id, rows[]> di client untuk lookup O(1).
  const payslipIds = (payslips ?? []).map((p) => p.id);
  const { data: deliverables } =
    payslipIds.length > 0
      ? await supabase
          .from("payslip_deliverables")
          .select("*")
          .in("payslip_id", payslipIds)
          .order("sort_order", { ascending: true })
      : { data: [] };

  const kindsByName: Record<
    string,
    { formulaKind: string; fixedRateIdr: number; dailyMultiplier: number }
  > = {};
  for (const k of kinds ?? []) {
    kindsByName[k.name] = {
      formulaKind: k.formula_kind,
      fixedRateIdr: Number(k.fixed_rate_idr ?? 0),
      dailyMultiplier: Number(k.daily_multiplier ?? 0),
    };
  }

  const settingsByUser = new Map(
    ((settings ?? []) as PayslipSettings[]).map((s) => [s.user_id, s])
  );
  const deliverablesByPayslip = new Map<string, typeof deliverables>();
  for (const d of deliverables ?? []) {
    const arr = deliverablesByPayslip.get(d.payslip_id) ?? [];
    arr.push(d);
    deliverablesByPayslip.set(d.payslip_id, arr);
  }

  const extraWorkByUser = new Map<string, typeof extraWorkLogs>();
  for (const log of extraWorkLogs ?? []) {
    const arr = extraWorkByUser.get(log.user_id) ?? [];
    arr.push(log);
    extraWorkByUser.set(log.user_id, arr);
  }

  const rows = (employees ?? []).map((emp) => {
    const ps = slipOf.get(emp.id) ?? null;
    return {
      userId: emp.id,
      fullName: (emp.full_name ?? emp.email ?? "(tanpa nama)") + (emp.is_active ? "" : " (resign)"),
      businessUnit: emp.business_unit ?? null,
      settings: settingsByUser.get(emp.id) ?? null,
      payslip: ps,
      deliverables: ps ? (deliverablesByPayslip.get(ps.id) ?? []) : [],
      extraWorkLogs: extraWorkByUser.get(emp.id) ?? [],
    };
  });

  const monthLabel = new Date(year, month - 1).toLocaleDateString("id-ID", {
    month: "long",
    year: "numeric",
  });

  const openDisputes = await listOpenPayslipDisputes();
  const userMap = new Map(
    (employees ?? []).map((e) => [e.id, e.full_name ?? e.email ?? "(tanpa nama)"])
  );
  const disputesWithName = openDisputes.map((d) => ({
    ...d,
    userName: userMap.get(d.userId) ?? "(karyawan tidak diketahui)",
  }));

  // Sanggahan karyawan periode ini: yang aktif (slip apa pun statusnya,
  // termasuk yang sedang di-reopen) + riwayat yang sudah tergantikan.
  const { data: historyRows } =
    payslipIds.length > 0
      ? await supabase
          .from("payslip_response_history")
          .select("payslip_id, message, responded_at, archived_reason, archived_at, admin_reply")
          .in("payslip_id", payslipIds)
          .order("archived_at", { ascending: false })
      : { data: [] };
  const sanggahan: SanggahanItem[] = [];
  for (const r of rows) {
    const ps = r.payslip;
    if (!ps) continue;
    const current =
      ps.employee_response === "issue" && ps.employee_response_message
        ? {
            message: ps.employee_response_message,
            respondedAt: ps.employee_response_at ?? null,
          }
        : null;
    const history = (historyRows ?? [])
      .filter((h) => h.payslip_id === ps.id)
      .map((h) => ({
        message: h.message,
        respondedAt: h.responded_at,
        reason: h.archived_reason,
        adminReply: h.admin_reply,
      }));
    if (!current && history.length === 0) continue;
    sanggahan.push({
      payslipId: ps.id,
      userName: r.fullName,
      payslipStatus: ps.status,
      current,
      history,
    });
  }

  // Pembayaran rows: only finalized payslips, joined with profile name + BU.
  const paymentRows: PaymentRow[] = rows
    .filter((r) => r.payslip?.status === "finalized")
    .map((r) => ({
      payslipId: r.payslip!.id,
      userId: r.userId,
      fullName: r.fullName,
      businessUnit: r.businessUnit,
      netTotal: Number(r.payslip!.net_total),
      employeeResponse:
        (r.payslip!.employee_response ?? "pending") as PaymentRow["employeeResponse"],
      employeeResponseMessage: r.payslip!.employee_response_message ?? null,
      employeeResponseAt: r.payslip!.employee_response_at ?? null,
      paymentStatus:
        (r.payslip!.payment_status ?? "unpaid") as PaymentRow["paymentStatus"],
      paymentAt: r.payslip!.payment_at ?? null,
      paymentNote: r.payslip!.payment_note ?? null,
    }));

  const alertsCount = disputesWithName.length + sanggahan.length;
  // Yang masih menunggu: laporan terbuka + sanggahan aktif (riwayat tak dihitung).
  const alertsActive =
    disputesWithName.length + sanggahan.filter((x) => x.current).length;

  return (
    <div className="space-y-4 animate-fade-up">
      <PayslipViewPersist />
      <HubTabs active="gaji" />
      {focusUser && (
        <div className="flex items-center justify-between gap-3 rounded-lg border border-border bg-muted/40 px-3 py-2 text-sm">
          {employees?.[0] ? (
            <span>
              Hanya menampilkan <span className="font-medium">{employees[0].full_name}</span>.
            </span>
          ) : (
            <span className="text-destructive">Orang ini tidak ada di penggajian: akunnya nonaktif atau tidak ikut penggajian.</span>
          )}
          <span className="flex gap-3">
            <Link href={`/admin/karyawan/${focusUser}?tab=gaji`} className="text-primary hover:underline">
              Kembali ke profil
            </Link>
            <Link href="/admin/payslips/variables" className="text-muted-foreground hover:text-foreground">
              Semua karyawan
            </Link>
          </span>
        </div>
      )}

      <PayrollFlow
        rows={rows}
        month={month}
        year={year}
        view={view}
        bonusOpen={bonusOpen}
        kindsByName={kindsByName}
        alertsCount={alertsCount}
        alertsActive={alertsActive}
        unpaidCount={paymentRows.filter((r) => r.paymentStatus === "unpaid").length}
        alerts={
          <>
            <PayslipDisputesPanel disputes={disputesWithName} />
            <PayslipSanggahanPanel items={sanggahan} />
          </>
        }
        bonus={
          bonusOpen ? (
            <CustomCakeBonusViewWrapper
              month={month}
              year={year}
              monthLabel={monthLabel}
            />
          ) : null
        }
        payments={
          <PayslipPaymentsTable
            key="payments"
            rows={paymentRows}
            month={month}
            year={year}
            monthLabel={monthLabel}
            hideMonthNav
          />
        }
      />
    </div>
  );
}

async function CustomCakeBonusViewWrapper({
  month,
  year,
  monthLabel,
}: {
  month: number;
  year: number;
  monthLabel: string;
}) {
  const supabase = await createClient();
  const [data, decorator, recipientsRes] = await Promise.all([
    getCustomCakeBonusMonth(month, year),
    getDecoratorBonuses(month, year),
    supabase
      .from("profiles")
      .select("full_name, position")
      .in("position", [
        CAKE_BONUS_POSITIONS.decoratorSemarang,
        CAKE_BONUS_POSITIONS.decoratorPare,
      ])
      .eq("is_active", true),
  ]);

  const holders = (recipientsRes.data ?? []) as Array<{
    full_name: string | null;
    position: string | null;
  }>;
  const recipientFor = (position: string): DecoratorRecipient => {
    const matches = holders.filter((h) => h.position === position);
    return {
      name: matches[0]?.full_name?.trim() ?? null,
      count: matches.length,
    };
  };

  return (
    <div className="divide-y divide-border">
      <DecoratorBonusCards
        semarang={{
          ...decorator.semarang,
          recipient: recipientFor(CAKE_BONUS_POSITIONS.decoratorSemarang),
        }}
        pare={{
          ...decorator.pare,
          recipient: recipientFor(CAKE_BONUS_POSITIONS.decoratorPare),
        }}
      />
      <CustomCakeBonusView
        month={month}
        year={year}
        monthLabel={monthLabel}
        days={data.days}
        totalBonus={data.totalBonus}
        outstanding={data.outstanding}
      />
      <Link
        href={`/admin/bonus?bulan=${year}-${String(month).padStart(2, "0")}`}
        className="flex items-center justify-between gap-3 px-4 min-h-12 text-sm hover:bg-muted/50"
      >
        <span>Koordinator toko & kepala produksi</span>
        <span className="text-primary">Buka kalkulator →</span>
      </Link>
    </div>
  );
}
