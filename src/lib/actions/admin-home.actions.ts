"use server";

import { requireActiveUser } from "@/lib/actions/_gates";
import { createAdminClient as adminClient } from "./_supabase-admin";
import { createClient } from "@/lib/supabase/server";
import { listMyReportIds } from "./late-proof-queue.actions";
import {
  getCurrentRole,
  getCachedAttendanceSettings,
} from "@/lib/supabase/cached";
import { canViewRevenueDashboard } from "@/lib/revenue-dashboard/access";
import { zonedDateString } from "@/lib/utils/celebrations";
import { jakartaDateString, jakartaDateMinusDays } from "@/lib/utils/jakarta";
import { metricWindowDays } from "@/lib/scorecard/month-window";
import { getCleaningMonitor } from "./cleaning.actions";
import {
  getServiceLevelSummary,
  getExpiredWasteSummary,
} from "./pos-service-level.actions";
import {
  getStudioHeadRecentResolutionKpi,
  type StudioHeadRecentResolutionKpi,
} from "./tickets.actions";

/** Metrik operasional ringkas untuk Home admin (jendela `metricWindowDays`). */
export interface AdminOpsMetrics {
  outlets: Array<{
    id: string;
    label: string;
    /** Panel Service Level ADMIN (/admin/service-level), langsung ke
     *  anchor outlet ini — BUKAN panel POS: admin belum tentu punya akses
     *  layar kasir, dan panel admin sudah menampilkan angka yang sama. */
    href: string;
    /** Pecahan 0-1; null = belum ada data. */
    serviceLevel: number | null;
    serviceLevelTarget: number;
    /** Pecahan 0-1 dari produksi; null = belum ada produksi. */
    expiredRate: number | null;
  }>;
  ticketKpi: StudioHeadRecentResolutionKpi | null;
}

/**
 * Service Level + ditarik expired per outlet POS, dan KPI kecepatan tiket
 * Kepala Studio. Semuanya memakai action yang sudah ada (gate admin lolos),
 * jadi angkanya identik dengan halaman Service Level & dashboard Kepala Studio.
 * Gagal satu → sel itu "—", tidak menjatuhkan seluruh Home.
 */
export async function getAdminOpsMetrics(): Promise<AdminOpsMetrics> {
  const role = await getCurrentRole();
  if (role !== "admin") return { outlets: [], ticketKpi: null };

  const supabase = await createClient();
  const { data: accounts } = await supabase
    .from("bank_accounts")
    .select("id, account_name, default_branch, service_level_target")
    .eq("pos_enabled", true)
    .eq("is_active", true)
    .eq("service_level_enabled", true)
    .order("default_branch", { ascending: true });

  const [outlets, ticketKpi] = await Promise.all([
    Promise.all(
      (accounts ?? []).map(async (a) => {
        const [sl, waste] = await Promise.all([
          getServiceLevelSummary(a.id, metricWindowDays(jakartaDateString(new Date()))).catch(() => null),
          getExpiredWasteSummary(a.id, metricWindowDays(jakartaDateString(new Date()))).catch(() => null),
        ]);
        return {
          id: a.id,
          label: a.default_branch ?? a.account_name,
          href: `/admin/service-level#outlet-${a.id}`,
          serviceLevel: sl && sl.ok ? (sl.data?.percent ?? null) : null,
          serviceLevelTarget: a.service_level_target,
          expiredRate: waste && waste.ok ? (waste.data?.expiredRate ?? null) : null,
        };
      })
    ),
    getStudioHeadRecentResolutionKpi().catch(() => null),
  ]);
  return { outlets, ticketKpi };
}

/**
 * Live snapshot for the admin Home dashboard. All numbers are scoped
 * to "today" in the org timezone (defaults to Asia/Jakarta).
 *
 * Cheap aggregate — three small queries, all parallelized. Safe to call
 * on every page render; no expensive joins.
 */
export interface AdminHomeToday {
  totalEmployees: number;
  clockedInNow: ClockedInEmployee[];
  lateToday: number;
  posSalesToday: number;
  /** POS Haengbocake Pare — hari ini & akumulasi bulan ini (rupiah). */
  posHbcPareToday: number;
  posHbcPareMonth: number;
  /** POS Haengbocake Semarang — hari ini & akumulasi bulan ini (rupiah). */
  posHbcSmgToday: number;
  posHbcSmgMonth: number;
  /** Custom cake per cabang — hari ini & bulan ini, basis tanggal slip
   *  dibuat (created_at, zona Jakarta), bukan tanggal ambil. Rupiah. */
  cakeHbcPareToday: number;
  cakeHbcPareMonth: number;
  cakeHbcSmgToday: number;
  cakeHbcSmgMonth: number;
  /** Jumlah transaksi/order — dipakai buat AOV (Average Order Value),
   *  bukan ditampilkan langsung di kartu Omzet. */
  posHbcPareTodayCount: number;
  posHbcPareMonthCount: number;
  posHbcSmgTodayCount: number;
  posHbcSmgMonthCount: number;
  cakeHbcPareTodayCount: number;
  cakeHbcPareMonthCount: number;
  cakeHbcSmgTodayCount: number;
  cakeHbcSmgMonthCount: number;
  /**
   * Pembanding "vs bulan lalu", apple-to-apple: bulan lalu pada rentang
   * tanggal yang sama dengan bulan ini s.d. KEMARIN (hari ini belum
   * lengkap, jadi dikeluarkan dari kedua sisi). null = tidak bisa
   * dibandingkan (tgl 1, atau rentang lebih panjang dari bulan lalu, mis.
   * 30–31 Mar vs Feb).
   */
  monthCompare: {
    /** Jumlah hari yang dibandingkan: tgl 1 s.d. kemarin. */
    days: number;
    /** Label rentang bulan lalu, mis. "1–20 Agu". */
    prevLabel: string;
    posHbcPare: number;
    posHbcSmg: number;
    cakeHbcPare: number;
    cakeHbcSmg: number;
    /** Jumlah transaksi periode pembanding — dipakai buat delta AOV.
     *  Opsional: RevenueSummary (getRevenueSummaryForHome) reuse tipe
     *  monthCompare ini tapi tidak butuh AOV, jadi tidak mengisinya. */
    posHbcPareCount?: number;
    posHbcSmgCount?: number;
    cakeHbcPareCount?: number;
    cakeHbcSmgCount?: number;
  } | null;
  /**
   * Bulan lalu PENUH (selalu lengkap, tak ada hari parsial — beda dari
   * `monthCompare` yang rentang tanggalnya sama dengan bulan ini s.d.
   * kemarin). Basis pembanding buat mode proyeksi run-rate di kartu Omzet:
   * "kalau pace ini diterusin, ngalahin bulan lalu secara keseluruhan atau
   * tidak?" — membandingkan proyeksi (angka penuh) dengan angka partial
   * bakal salah kaprah.
   */
  prevMonthFull: {
    label: string;
    posHbcPare: number;
    posHbcSmg: number;
    cakeHbcPare: number;
    cakeHbcSmg: number;
  };
  hourlyCheckIns: number[]; // 13 buckets covering 07:00 → 19:00
  asOfIso: string; // ISO timestamp the snapshot was taken
  todayIso: string; // yyyy-mm-dd in org tz
}

/** UTC range [start, end) untuk satu hari kalender di timezone `tz`. */
function tzDayRangeUtc(dateIso: string, tz: string): { startIso: string; endIso: string } {
  const assumed = new Date(`${dateIso}T00:00:00Z`);
  const utcWall = new Date(assumed.toLocaleString("en-US", { timeZone: "UTC" }));
  const tzWall = new Date(assumed.toLocaleString("en-US", { timeZone: tz }));
  const offsetMs = tzWall.getTime() - utcWall.getTime();
  const start = new Date(assumed.getTime() - offsetMs);
  const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
  return { startIso: start.toISOString(), endIso: end.toISOString() };
}

export interface ClockedInEmployee {
  userId: string;
  fullName: string;
  /** Nama panggilan (profiles.nickname); dipakai roster karyawan sebelum jatuh ke nama depan. */
  nickname?: string | null;
  avatarUrl: string | null;
  avatarSeed: string | null;
  /** Unit kerja (Haengbocake Pare, Yeobo, dll). Null kalau profile
   *  belum di-set unit kerjanya — di-fallback ke "Lainnya" oleh UI. */
  businessUnit: string | null;
  status: string;
  checkedInAt: string;
  /** True once the employee has clocked out for the day (drives "off duty" styling on the Floor card). */
  checkedOut: boolean;
}

export async function getAdminHomeToday(): Promise<AdminHomeToday> {
  const role = await getCurrentRole();
  const empty: AdminHomeToday = {
    totalEmployees: 0,
    clockedInNow: [],
    lateToday: 0,
    posSalesToday: 0,
    posHbcPareToday: 0,
    posHbcPareMonth: 0,
    posHbcSmgToday: 0,
    posHbcSmgMonth: 0,
    cakeHbcPareToday: 0,
    cakeHbcPareMonth: 0,
    cakeHbcSmgToday: 0,
    cakeHbcSmgMonth: 0,
    posHbcPareTodayCount: 0,
    posHbcPareMonthCount: 0,
    posHbcSmgTodayCount: 0,
    posHbcSmgMonthCount: 0,
    cakeHbcPareTodayCount: 0,
    cakeHbcPareMonthCount: 0,
    cakeHbcSmgTodayCount: 0,
    cakeHbcSmgMonthCount: 0,
    monthCompare: null,
    prevMonthFull: { label: "", posHbcPare: 0, posHbcSmg: 0, cakeHbcPare: 0, cakeHbcSmg: 0 },
    hourlyCheckIns: Array(13).fill(0),
    asOfIso: new Date().toISOString(),
    todayIso: zonedDateString(new Date(), "Asia/Jakarta"),
  };
  if (role !== "admin") return empty;

  const supabase = await createClient();
  const settings = await getCachedAttendanceSettings();
  const tz = settings?.timezone ?? "Asia/Jakarta";
  const now = new Date();
  const todayIso = zonedDateString(now, tz);

  // Batas bulan kalender (zona org). POS pakai date string; cake pakai
  // created_at (timestamptz) → konversi batas bulan Jakarta ke instant UTC.
  const [yStr, mStr] = todayIso.split("-");
  const y = Number(yStr);
  const m = Number(mStr);
  const ny = m === 12 ? y + 1 : y;
  const nm = m === 12 ? 1 : m + 1;
  const monthStartDate = `${yStr}-${mStr}-01`;
  const nextMonthStartDate = `${ny}-${String(nm).padStart(2, "0")}-01`;
  const monthStartIso = tzDayRangeUtc(monthStartDate, tz).startIso;
  const monthEndIso = tzDayRangeUtc(nextMonthStartDate, tz).startIso;
  const { startIso: dayStartIso, endIso: dayEndIso } = tzDayRangeUtc(todayIso, tz);

  // Rentang pembanding: bulan lalu, tgl 1 s.d. (hari ini − 1) → [prevStart, prevCutoff).
  const dayOfMonth = Number(todayIso.split("-")[2]);
  const cmpDays = dayOfMonth - 1;
  const py = m === 1 ? y - 1 : y;
  const pm = m === 1 ? 12 : m - 1;
  const prevStartDate = `${py}-${String(pm).padStart(2, "0")}-01`;
  const prevMonthDays = new Date(Date.UTC(py, pm, 0)).getUTCDate();
  const canCompare = cmpDays >= 1 && cmpDays <= prevMonthDays;
  const prevCutoffDate = canCompare
    ? new Date(Date.UTC(py, pm - 1, 1 + cmpDays)).toISOString().slice(0, 10)
    : prevStartDate;
  const prevStartIso = tzDayRangeUtc(prevStartDate, tz).startIso;
  const prevCutoffIso = tzDayRangeUtc(prevCutoffDate, tz).startIso;
  const MONTHS_ID = ["Jan", "Feb", "Mar", "Apr", "Mei", "Jun", "Jul", "Agu", "Sep", "Okt", "Nov", "Des"];
  const prevLabel =
    cmpDays === 1
      ? `1 ${MONTHS_ID[pm - 1]}`
      : `1–${cmpDays} ${MONTHS_ID[pm - 1]}`;

  // Custom cake masuk (slip dibuat = created_at) dalam rentang, per cabang.
  // `cake_orders` belum ada di generated types (free_claim dst.) → cast
  // `as never`. Exclude batal/buang + klaim gratis (tanpa pemasukan).
  const cakeRangeQuery = (branch: string, fromIso: string, toIso: string) =>
    supabase
      .from("cake_orders" as never)
      .select("total_idr")
      .eq("branch", branch)
      .eq("free_claim", false)
      .not("status", "in", "(cancelled,discarded)")
      .gte("created_at", fromIso)
      .lt("created_at", toIso);

  // POS Haengbocake Pare bisa >1000 baris/bulan → PostgREST cap default
  // 1000 row akan meng-undercount kalau di-sum langsung. Paginate.
  const sumPosTotal = async (
    branch: "Pare" | "Semarang",
    range: {
      eqDate?: string;
      gte?: string;
      lt?: string;
    }
  ): Promise<{ total: number; count: number }> => {
    let total = 0;
    let count = 0;
    const PAGE = 1000;
    for (let offset = 0; ; offset += PAGE) {
      let q = supabase
        .from("pos_sales")
        .select("total, bank_accounts!inner(business_unit, default_branch)")
        .is("voided_at", null)
        // Pesanan yang belum dibayar (payment_status='pending', mis. pre-order)
        // BUKAN omzet — baru dihitung saat di-settle. Tanpa filter ini omzet
        // Semarang ikut membengkak oleh pesanan yang belum lunas.
        .eq("payment_status", "paid")
        .eq("bank_accounts.business_unit", "Haengbocake")
        .eq("bank_accounts.default_branch", branch);
      if (range.eqDate) q = q.eq("sale_date", range.eqDate);
      if (range.gte) q = q.gte("sale_date", range.gte);
      if (range.lt) q = q.lt("sale_date", range.lt);
      // ORDER BY wajib sebelum .range(): tanpa kunci unik, Postgres tidak
      // menjamin urutan, sehingga paginasi bisa melewatkan sebagian baris
      // DAN menggandakan sebagian lain — hasilnya beda tiap pemanggilan.
      const { data } = await q
        .order("id", { ascending: true })
        .range(offset, offset + PAGE - 1);
      const rows = (data ?? []) as { total: number | null }[];
      total += rows.reduce((s, r) => s + Number(r.total ?? 0), 0);
      count += rows.length;
      if (rows.length < PAGE) break;
    }
    return { total, count };
  };

  const [
    employeesRes,
    todayLogsRes,
    posRes,
    cakePareTodayRes,
    cakePareMonthRes,
    cakeSmgTodayRes,
    cakeSmgMonthRes,
    posHbcPareTodayAgg,
    posHbcPareMonthAgg,
    cakeParePrevRes,
    cakeSmgPrevRes,
    posHbcParePrevAgg,
    posHbcSmgTodayAgg,
    posHbcSmgMonthAgg,
    posHbcSmgPrevAgg,
    cakeParePrevFullRes,
    cakeSmgPrevFullRes,
    posHbcParePrevFullAgg,
    posHbcSmgPrevFullAgg,
  ] = await Promise.all([
    supabase
      .from("profiles")
      .select("id", { count: "exact", head: true })
      .neq("role", "investor")
      .eq("payslip_excluded", false)
      .eq("is_active", true),
    supabase
      .from("attendance_logs")
      .select(
        "id, user_id, status, checked_in_at, checked_out_at, profiles!inner(full_name, avatar_url, avatar_seed, business_unit)"
      )
      .eq("date", todayIso),
    supabase
      .from("pos_sales")
      .select("total")
      .eq("sale_date", todayIso)
      .is("voided_at", null),
    cakeRangeQuery("pare", dayStartIso, dayEndIso),
    cakeRangeQuery("pare", monthStartIso, monthEndIso),
    cakeRangeQuery("semarang", dayStartIso, dayEndIso),
    cakeRangeQuery("semarang", monthStartIso, monthEndIso),
    sumPosTotal("Pare", { eqDate: todayIso }),
    sumPosTotal("Pare", { gte: monthStartDate, lt: nextMonthStartDate }),
    canCompare
      ? cakeRangeQuery("pare", prevStartIso, prevCutoffIso)
      : Promise.resolve({ data: [] }),
    canCompare
      ? cakeRangeQuery("semarang", prevStartIso, prevCutoffIso)
      : Promise.resolve({ data: [] }),
    canCompare
      ? sumPosTotal("Pare", { gte: prevStartDate, lt: prevCutoffDate })
      : Promise.resolve({ total: 0, count: 0 }),
    sumPosTotal("Semarang", { eqDate: todayIso }),
    sumPosTotal("Semarang", { gte: monthStartDate, lt: nextMonthStartDate }),
    canCompare
      ? sumPosTotal("Semarang", { gte: prevStartDate, lt: prevCutoffDate })
      : Promise.resolve({ total: 0, count: 0 }),
    // Bulan lalu PENUH — selalu dihitung (tak digerbang canCompare), basis
    // pembanding buat mode proyeksi run-rate (lihat AdminHomeToday.prevMonthFull).
    cakeRangeQuery("pare", prevStartIso, monthStartIso),
    cakeRangeQuery("semarang", prevStartIso, monthStartIso),
    sumPosTotal("Pare", { gte: prevStartDate, lt: monthStartDate }),
    sumPosTotal("Semarang", { gte: prevStartDate, lt: monthStartDate }),
  ]);

  const posHbcPareToday = posHbcPareTodayAgg.total;
  const posHbcPareMonth = posHbcPareMonthAgg.total;
  const posHbcParePrev = posHbcParePrevAgg.total;
  const posHbcSmgToday = posHbcSmgTodayAgg.total;
  const posHbcSmgMonth = posHbcSmgMonthAgg.total;
  const posHbcSmgPrev = posHbcSmgPrevAgg.total;

  const totalEmployees = employeesRes.count ?? 0;
  const logs = (todayLogsRes.data ?? []) as Array<{
    id: string;
    user_id: string;
    status: string;
    checked_in_at: string;
    checked_out_at: string | null;
    profiles: {
      full_name: string | null;
      avatar_url: string | null;
      avatar_seed: string | null;
      business_unit: string | null;
    };
  }>;

  // All employees with a log today — Floor card shows checked-out ones
  // greyed out so admin sees the full day's roster, not just who's still
  // on duty. Sort: still-on-duty first, then by check-in time.
  const clockedInNow: ClockedInEmployee[] = logs
    .map((l) => ({
      userId: l.user_id,
      fullName: l.profiles.full_name ?? "(tanpa nama)",
      avatarUrl: l.profiles.avatar_url,
      avatarSeed: l.profiles.avatar_seed,
      businessUnit: l.profiles.business_unit,
      status: l.status,
      checkedInAt: l.checked_in_at,
      checkedOut: !!l.checked_out_at,
    }))
    .sort((a, b) => {
      if (a.checkedOut !== b.checkedOut) return a.checkedOut ? 1 : -1;
      return a.checkedInAt.localeCompare(b.checkedInAt);
    });

  const lateToday = logs.filter((l) => l.status === "late").length;

  const hourlyCheckIns = Array(13).fill(0) as number[];
  for (const l of logs) {
    const d = new Date(l.checked_in_at);
    const hourLocal = Number(
      d.toLocaleString("en-US", { timeZone: tz, hour: "numeric", hour12: false })
    );
    const idx = hourLocal - 7;
    if (idx >= 0 && idx < hourlyCheckIns.length) hourlyCheckIns[idx]++;
  }

  const posSalesToday = (posRes.data ?? []).reduce(
    (s, r) => s + Number(r.total ?? 0),
    0
  );

  const sumIdr = (rows: unknown) =>
    ((rows ?? []) as { total_idr: number | null }[]).reduce(
      (s, r) => s + Number(r.total_idr ?? 0),
      0
    );
  const cakeHbcPareToday = sumIdr(cakePareTodayRes.data);
  const cakeHbcPareMonth = sumIdr(cakePareMonthRes.data);
  const cakeHbcSmgToday = sumIdr(cakeSmgTodayRes.data);
  const cakeHbcSmgMonth = sumIdr(cakeSmgMonthRes.data);
  const rowCount = (rows: unknown) => ((rows ?? []) as unknown[]).length;
  // posHbcPareToday / posHbcPareMonth sudah dihitung (paginated) di atas.

  return {
    totalEmployees,
    clockedInNow,
    lateToday,
    posSalesToday,
    posHbcPareToday,
    posHbcPareMonth,
    posHbcSmgToday,
    posHbcSmgMonth,
    cakeHbcPareToday,
    cakeHbcPareMonth,
    cakeHbcSmgToday,
    cakeHbcSmgMonth,
    posHbcPareTodayCount: posHbcPareTodayAgg.count,
    posHbcPareMonthCount: posHbcPareMonthAgg.count,
    posHbcSmgTodayCount: posHbcSmgTodayAgg.count,
    posHbcSmgMonthCount: posHbcSmgMonthAgg.count,
    cakeHbcPareTodayCount: rowCount(cakePareTodayRes.data),
    cakeHbcPareMonthCount: rowCount(cakePareMonthRes.data),
    cakeHbcSmgTodayCount: rowCount(cakeSmgTodayRes.data),
    cakeHbcSmgMonthCount: rowCount(cakeSmgMonthRes.data),
    monthCompare: canCompare
      ? {
          days: cmpDays,
          prevLabel,
          posHbcPare: posHbcParePrev,
          posHbcSmg: posHbcSmgPrev,
          cakeHbcPare: sumIdr(cakeParePrevRes.data),
          cakeHbcSmg: sumIdr(cakeSmgPrevRes.data),
          posHbcPareCount: posHbcParePrevAgg.count,
          posHbcSmgCount: posHbcSmgPrevAgg.count,
          cakeHbcPareCount: rowCount(cakeParePrevRes.data),
          cakeHbcSmgCount: rowCount(cakeSmgPrevRes.data),
        }
      : null,
    prevMonthFull: {
      label: `${MONTHS_ID[pm - 1]} ${py}`,
      posHbcPare: posHbcParePrevFullAgg.total,
      posHbcSmg: posHbcSmgPrevFullAgg.total,
      cakeHbcPare: sumIdr(cakeParePrevFullRes.data),
      cakeHbcSmg: sumIdr(cakeSmgPrevFullRes.data),
    },
    hourlyCheckIns,
    asOfIso: now.toISOString(),
    todayIso,
  };
}

/** Subset dari AdminHomeToday yang aman ditunjukkan ke karyawan non-admin
 *  yang di-assign (revenue_dashboard_viewers) — SENGAJA tidak menyertakan
 *  clockedInNow/lateToday/hourlyCheckIns (data kehadiran seluruh
 *  perusahaan, bukan bagian dari "angka Omzet" yang diminta terlihat). */
export interface RevenueSummary {
  posHbcPareToday: number;
  posHbcPareMonth: number;
  posHbcSmgToday: number;
  posHbcSmgMonth: number;
  cakeHbcPareToday: number;
  cakeHbcPareMonth: number;
  cakeHbcSmgToday: number;
  cakeHbcSmgMonth: number;
  monthCompare: AdminHomeToday["monthCompare"];
  prevMonthFull: AdminHomeToday["prevMonthFull"];
}

/**
 * Sama seperti bagian Omzet di `getAdminHomeToday` (query POS/cake +
 * pembanding bulan lalu), tapi DIPISAH jadi fungsi sendiri (bukan
 * memanggil ulang getAdminHomeToday dgn gate dilonggarkan) supaya data
 * kehadiran full-company yang dihitung di fungsi itu tidak pernah ikut
 * ke-expose ke viewer non-admin. Duplikasi query kecil ini sengaja —
 * trade-off yang lebih aman drpd melonggarkan gate fungsi besar di atas.
 */
export async function getRevenueSummaryForHome(): Promise<RevenueSummary> {
  const empty: RevenueSummary = {
    posHbcPareToday: 0,
    posHbcPareMonth: 0,
    posHbcSmgToday: 0,
    posHbcSmgMonth: 0,
    cakeHbcPareToday: 0,
    cakeHbcPareMonth: 0,
    cakeHbcSmgToday: 0,
    cakeHbcSmgMonth: 0,
    monthCompare: null,
    prevMonthFull: { label: "", posHbcPare: 0, posHbcSmg: 0, cakeHbcPare: 0, cakeHbcSmg: 0 },
  };
  if (!(await canViewRevenueDashboard("haengbocake"))) return empty;

  // Service-role, bukan client sesi: pos_sales RLS (is_admin_or_pos_assignee)
  // hanya meloloskan admin atau PIC POS rekening itu -- seorang
  // revenue_dashboard_viewer yang bukan keduanya akan dapat 0 baris kalau
  // pakai client sesi, padahal gate di atas sudah memutuskan dia berhak.
  const supabase = adminClient();
  const settings = await getCachedAttendanceSettings();
  const tz = settings?.timezone ?? "Asia/Jakarta";
  const now = new Date();
  const todayIso = zonedDateString(now, tz);

  const [yStr, mStr] = todayIso.split("-");
  const y = Number(yStr);
  const m = Number(mStr);
  const ny = m === 12 ? y + 1 : y;
  const nm = m === 12 ? 1 : m + 1;
  const monthStartDate = `${yStr}-${mStr}-01`;
  const nextMonthStartDate = `${ny}-${String(nm).padStart(2, "0")}-01`;
  const monthStartIso = tzDayRangeUtc(monthStartDate, tz).startIso;
  const monthEndIso = tzDayRangeUtc(nextMonthStartDate, tz).startIso;
  const { startIso: dayStartIso, endIso: dayEndIso } = tzDayRangeUtc(todayIso, tz);

  const dayOfMonth = Number(todayIso.split("-")[2]);
  const cmpDays = dayOfMonth - 1;
  const py = m === 1 ? y - 1 : y;
  const pm = m === 1 ? 12 : m - 1;
  const prevStartDate = `${py}-${String(pm).padStart(2, "0")}-01`;
  const prevMonthDays = new Date(Date.UTC(py, pm, 0)).getUTCDate();
  const canCompare = cmpDays >= 1 && cmpDays <= prevMonthDays;
  const prevCutoffDate = canCompare
    ? new Date(Date.UTC(py, pm - 1, 1 + cmpDays)).toISOString().slice(0, 10)
    : prevStartDate;
  const prevStartIso = tzDayRangeUtc(prevStartDate, tz).startIso;
  const prevCutoffIso = tzDayRangeUtc(prevCutoffDate, tz).startIso;
  const MONTHS_ID = ["Jan", "Feb", "Mar", "Apr", "Mei", "Jun", "Jul", "Agu", "Sep", "Okt", "Nov", "Des"];
  const prevLabel =
    cmpDays === 1
      ? `1 ${MONTHS_ID[pm - 1]}`
      : `1–${cmpDays} ${MONTHS_ID[pm - 1]}`;

  const cakeRangeQuery = (branch: string, fromIso: string, toIso: string) =>
    supabase
      .from("cake_orders" as never)
      .select("total_idr")
      .eq("branch", branch)
      .eq("free_claim", false)
      .not("status", "in", "(cancelled,discarded)")
      .gte("created_at", fromIso)
      .lt("created_at", toIso);

  const sumPosTotal = async (
    branch: "Pare" | "Semarang",
    range: { eqDate?: string; gte?: string; lt?: string }
  ): Promise<number> => {
    let total = 0;
    const PAGE = 1000;
    for (let offset = 0; ; offset += PAGE) {
      let q = supabase
        .from("pos_sales")
        .select("total, bank_accounts!inner(business_unit, default_branch)")
        .is("voided_at", null)
        .eq("payment_status", "paid")
        .eq("bank_accounts.business_unit", "Haengbocake")
        .eq("bank_accounts.default_branch", branch);
      if (range.eqDate) q = q.eq("sale_date", range.eqDate);
      if (range.gte) q = q.gte("sale_date", range.gte);
      if (range.lt) q = q.lt("sale_date", range.lt);
      const { data } = await q
        .order("id", { ascending: true })
        .range(offset, offset + PAGE - 1);
      const rows = (data ?? []) as { total: number | null }[];
      total += rows.reduce((s, r) => s + Number(r.total ?? 0), 0);
      if (rows.length < PAGE) break;
    }
    return total;
  };

  const [
    cakePareTodayRes,
    cakePareMonthRes,
    cakeSmgTodayRes,
    cakeSmgMonthRes,
    posHbcPareToday,
    posHbcPareMonth,
    cakeParePrevRes,
    cakeSmgPrevRes,
    posHbcParePrev,
    posHbcSmgToday,
    posHbcSmgMonth,
    posHbcSmgPrev,
    cakeParePrevFullRes,
    cakeSmgPrevFullRes,
    posHbcParePrevFull,
    posHbcSmgPrevFull,
  ] = await Promise.all([
    cakeRangeQuery("pare", dayStartIso, dayEndIso),
    cakeRangeQuery("pare", monthStartIso, monthEndIso),
    cakeRangeQuery("semarang", dayStartIso, dayEndIso),
    cakeRangeQuery("semarang", monthStartIso, monthEndIso),
    sumPosTotal("Pare", { eqDate: todayIso }),
    sumPosTotal("Pare", { gte: monthStartDate, lt: nextMonthStartDate }),
    canCompare
      ? cakeRangeQuery("pare", prevStartIso, prevCutoffIso)
      : Promise.resolve({ data: [] }),
    canCompare
      ? cakeRangeQuery("semarang", prevStartIso, prevCutoffIso)
      : Promise.resolve({ data: [] }),
    canCompare
      ? sumPosTotal("Pare", { gte: prevStartDate, lt: prevCutoffDate })
      : Promise.resolve(0),
    sumPosTotal("Semarang", { eqDate: todayIso }),
    sumPosTotal("Semarang", { gte: monthStartDate, lt: nextMonthStartDate }),
    canCompare
      ? sumPosTotal("Semarang", { gte: prevStartDate, lt: prevCutoffDate })
      : Promise.resolve(0),
    // Bulan lalu PENUH — selalu (tak digerbang canCompare), lihat catatan
    // sama di getAdminHomeToday.
    cakeRangeQuery("pare", prevStartIso, monthStartIso),
    cakeRangeQuery("semarang", prevStartIso, monthStartIso),
    sumPosTotal("Pare", { gte: prevStartDate, lt: monthStartDate }),
    sumPosTotal("Semarang", { gte: prevStartDate, lt: monthStartDate }),
  ]);

  const sumIdr = (rows: unknown) =>
    ((rows ?? []) as { total_idr: number | null }[]).reduce(
      (s, r) => s + Number(r.total_idr ?? 0),
      0
    );

  return {
    posHbcPareToday,
    posHbcPareMonth,
    posHbcSmgToday,
    posHbcSmgMonth,
    cakeHbcPareToday: sumIdr(cakePareTodayRes.data),
    cakeHbcPareMonth: sumIdr(cakePareMonthRes.data),
    cakeHbcSmgToday: sumIdr(cakeSmgTodayRes.data),
    cakeHbcSmgMonth: sumIdr(cakeSmgMonthRes.data),
    monthCompare: canCompare
      ? {
          days: cmpDays,
          prevLabel,
          posHbcPare: posHbcParePrev,
          posHbcSmg: posHbcSmgPrev,
          cakeHbcPare: sumIdr(cakeParePrevRes.data),
          cakeHbcSmg: sumIdr(cakeSmgPrevRes.data),
        }
      : null,
    prevMonthFull: {
      label: `${MONTHS_ID[pm - 1]} ${py}`,
      posHbcPare: posHbcParePrevFull,
      posHbcSmg: posHbcSmgPrevFull,
      cakeHbcPare: sumIdr(cakeParePrevFullRes.data),
      cakeHbcSmg: sumIdr(cakeSmgPrevFullRes.data),
    },
  };
}

/**
 * Floor snapshot untuk karyawan biasa — daftar siapa yang sudah
 * check-in hari ini (yang masih on-duty + yang sudah check-out).
 *
 * Sama shape dengan `clockedInNow` di `getAdminHomeToday`, tapi
 * tanpa gating role admin. Setiap karyawan yang sign-in boleh lihat
 * floor roster supaya tahu siapa yang sedang hadir di kantor.
 *
 * Pakai service-role client agar bisa baca attendance_logs +
 * profiles seluruh karyawan (RLS default: user hanya lihat log
 * sendiri, profiles only-own). Guard akses tetap di server action
 * (signed-in check), dan kolom yang dikembalikan ke client dibatasi
 * ke field aman: full_name, avatar_url, avatar_seed, status,
 * checkedInAt, checkedOut — tidak ada PII sensitif.
 */
export async function getFloorToday(): Promise<ClockedInEmployee[]> {
  if (!(await requireActiveUser()).ok) return [];

  const supabase = adminClient();
  const settings = await getCachedAttendanceSettings();
  const tz = settings?.timezone ?? "Asia/Jakarta";
  const todayIso = zonedDateString(new Date(), tz);

  const { data } = await supabase
    .from("attendance_logs")
    .select(
      "user_id, status, checked_in_at, checked_out_at, profiles!inner(full_name, nickname, avatar_url, avatar_seed, business_unit, is_active)"
    )
    .eq("date", todayIso)
    .eq("profiles.is_active", true);
  const logs = (data ?? []) as Array<{
    user_id: string;
    status: string;
    checked_in_at: string;
    checked_out_at: string | null;
    profiles: {
      full_name: string | null;
      nickname: string | null;
      avatar_url: string | null;
      avatar_seed: string | null;
      business_unit: string | null;
      is_active: boolean;
    };
  }>;

  return logs
    .map((l) => ({
      userId: l.user_id,
      fullName: l.profiles.full_name ?? "(tanpa nama)",
      nickname: l.profiles.nickname,
      avatarUrl: l.profiles.avatar_url,
      avatarSeed: l.profiles.avatar_seed,
      businessUnit: l.profiles.business_unit,
      status: l.status,
      checkedInAt: l.checked_in_at,
      checkedOut: !!l.checked_out_at,
    }))
    .sort((a, b) => {
      if (a.checkedOut !== b.checkedOut) return a.checkedOut ? 1 : -1;
      return a.checkedInAt.localeCompare(b.checkedInAt);
    });
}

// ─────────────────────────────────────────────────────────────────────
// Drawer: per-employee preview shown when admin clicks an employee chip
// on Home (Inbox row, Floor chip).
// ─────────────────────────────────────────────────────────────────────

export interface EmployeeDrawerActivity {
  id: string;
  date: string;
  status: string;
  checkedInAt: string;
  checkedOutAt: string | null;
}

export interface EmployeeDrawerData {
  /** Month-to-date stats — current calendar month in org tz. */
  onTimeRate: number; // 0..1
  presentDays: number;
  totalLogs: number;
  approvedOvertimeMinutes: number;
  /** Latest finalized payslip net total, IDR. Null if none yet. */
  latestPayslipNet: number | null;
  latestPayslipMonth: number | null;
  latestPayslipYear: number | null;
  /** Last 5 attendance logs, newest first. */
  recentActivity: EmployeeDrawerActivity[];
  /** Raw whatsapp_number from profile, null if none on file. */
  whatsappNumber: string | null;
}

export async function getEmployeeDrawerData(
  userId: string
): Promise<EmployeeDrawerData | null> {
  const role = await getCurrentRole();
  if (role !== "admin") return null;

  const supabase = await createClient();
  const settings = await getCachedAttendanceSettings();
  const tz = settings?.timezone ?? "Asia/Jakarta";
  const now = new Date();
  const todayIso = zonedDateString(now, tz);
  const [yyyy, mm] = todayIso.split("-");
  const monthStart = `${yyyy}-${mm}-01`;
  const lastDay = new Date(Number(yyyy), Number(mm), 0).getDate();
  const monthEnd = `${yyyy}-${mm}-${String(lastDay).padStart(2, "0")}`;

  const [logsRes, recentRes, payslipRes, profileRes] = await Promise.all([
    supabase
      .from("attendance_logs")
      .select("status, overtime_minutes, overtime_status")
      .eq("user_id", userId)
      .gte("date", monthStart)
      .lte("date", monthEnd),
    supabase
      .from("attendance_logs")
      .select("id, date, status, checked_in_at, checked_out_at")
      .eq("user_id", userId)
      .order("date", { ascending: false })
      .order("checked_in_at", { ascending: false })
      .limit(5),
    supabase
      .from("payslips")
      .select("net_total, month, year")
      .eq("user_id", userId)
      .eq("status", "finalized")
      .order("year", { ascending: false })
      .order("month", { ascending: false })
      .limit(1)
      .maybeSingle(),
    supabase
      .from("profiles")
      .select("whatsapp_number")
      .eq("id", userId)
      .maybeSingle(),
  ]);

  const logs = logsRes.data ?? [];
  const totalLogs = logs.length;
  const onTime = logs.filter(
    (l) => l.status === "on_time" || l.status === "flexible"
  ).length;
  const presentDays = logs.filter((l) => l.status !== "absent").length;
  const approvedOvertimeMinutes = logs.reduce(
    (s, l) =>
      s +
      (l.overtime_status === "approved" ? Number(l.overtime_minutes ?? 0) : 0),
    0
  );

  const recentActivity: EmployeeDrawerActivity[] = (recentRes.data ?? []).map(
    (l) => ({
      id: l.id,
      date: l.date,
      status: l.status,
      checkedInAt: l.checked_in_at,
      checkedOutAt: l.checked_out_at,
    })
  );

  const ps = payslipRes.data ?? null;

  return {
    onTimeRate: totalLogs === 0 ? 0 : onTime / totalLogs,
    presentDays,
    totalLogs,
    approvedOvertimeMinutes,
    latestPayslipNet: ps ? Number(ps.net_total) : null,
    latestPayslipMonth: ps?.month ?? null,
    latestPayslipYear: ps?.year ?? null,
    recentActivity,
    whatsappNumber: profileRes.data?.whatsapp_number ?? null,
  };
}

/**
 * Pending approvals for ONE employee — surfaced inside the admin Home
 * EmployeeDrawer so an admin can review + approve/reject every item for
 * that person in one place (not just the single inbox row they clicked).
 *
 * Two sources, same as the global inbox:
 *   - late_proof: attendance_logs with late_proof_status='pending' + a
 *     proof url. The approval target id is the attendance_logs.id
 *     (consumed by `reviewLateProof`).
 *   - overtime: overtime_requests with status='pending'. The approval
 *     target id is the overtime_requests.id (consumed by
 *     `reviewOvertimeRequest`) — NOT the attendance_logs.id.
 */
export type EmployeeApproval =
  | {
      kind: "late_proof";
      /** attendance_logs.id → reviewLateProof */
      id: string;
      date: string;
      lateMinutes: number;
      reason: string | null;
      hasProof: boolean;
    }
  | {
      kind: "overtime";
      /** overtime_requests.id → reviewOvertimeRequest */
      id: string;
      date: string;
      minutes: number;
      reason: string | null;
    };

export async function getEmployeeApprovals(
  userId: string
): Promise<EmployeeApproval[]> {
  const role = await getCurrentRole();
  if (role !== "admin" || !userId) return [];

  const supabase = await createClient();
  // Bukti telat diputuskan atasan langsung; admin hanya melihatnya bila karyawan itu bawahan langsungnya.
  const isMyReport = (await listMyReportIds()).includes(userId);
  const [lateRes, otRes] = await Promise.all([
    isMyReport
      ? supabase
          .from("attendance_logs")
          .select("id, date, late_minutes, late_proof_reason, late_proof_url")
          .eq("user_id", userId)
          .eq("late_proof_status", "pending")
          .not("late_proof_url", "is", null)
          .order("date", { ascending: false })
      : Promise.resolve({
          data: [] as {
            id: string;
            date: string;
            late_minutes: number | null;
            late_proof_reason: string | null;
            late_proof_url: string | null;
          }[],
        }),
    supabase
      .from("overtime_requests")
      .select("id, date, overtime_minutes, reason")
      .eq("user_id", userId)
      .eq("status", "pending")
      .order("date", { ascending: false }),
  ]);

  const out: EmployeeApproval[] = [];
  for (const r of lateRes.data ?? []) {
    out.push({
      kind: "late_proof",
      id: r.id,
      date: r.date,
      lateMinutes: Number(r.late_minutes ?? 0),
      reason: r.late_proof_reason ?? null,
      hasProof: Boolean(r.late_proof_url),
    });
  }
  for (const r of otRes.data ?? []) {
    out.push({
      kind: "overtime",
      id: r.id,
      date: r.date,
      minutes: Number(r.overtime_minutes ?? 0),
      reason: r.reason ?? null,
    });
  }
  // Newest first, late_proof before overtime on a date tie.
  out.sort((a, b) => {
    if (a.date !== b.date) return a.date < b.date ? 1 : -1;
    if (a.kind !== b.kind) return a.kind === "late_proof" ? -1 : 1;
    return 0;
  });
  return out;
}

/**
 * Management by exception — kebersihan (miss terkonfirmasi).
 *
 * Karyawan yang pada suatu hari sudah sign-in (check-in) DAN dijadwalkan
 * membersihkan, tapi checklistnya tidak diselesaikan sampai hari itu
 * berakhir. Ini sinyal "hadir tapi tidak membersihkan".
 *
 * PENTING soal timing (permintaan admin): selama masih di HARI yang sama
 * (WIB), jangan diflag — checklist masih bisa dikerjakan kapan pun hari
 * itu. Exception baru muncul setelah harinya berganti. Karena itu home
 * meng-evaluasi HARI KEMARIN (WIB), bukan hari berjalan. Sekali hari
 * kemarin lewat tanpa selesai, itu miss permanen (tidak bisa dibersihkan
 * surut).
 *
 * Deteksi exception (jadwal weekday, rotasi on-duty, skip hari libur)
 * di-reuse penuh dari `getCleaningMonitor` supaya logikanya satu sumber;
 * kita hanya menyilangkannya dengan roster check-in di hari yang sama.
 *
 * Return kosong bila tidak ada miss → home menyembunyikan kartunya
 * (philosophy: no news = good news).
 */
export interface CleaningExceptionRow {
  userId: string;
  userName: string;
  businessUnit: string | null;
  avatarUrl: string | null;
  avatarSeed: string | null;
  checklistName: string;
  totalItems: number;
  completedItems: number;
  /** Tanggal WIB shift yang terlewat (YYYY-MM-DD). */
  date: string;
  /** Status tiap item checklist hari itu — supaya admin tahu APA yang terlewat. */
  items: Array<{
    title: string;
    /** Item dikerjakan (semua slot terisi). */
    completed: boolean;
    /** Jumlah slot foto wajib yang belum ada fotonya. */
    photoMissing: number;
  }>;
  /** Sudah ada catatan pembinaan (konteks SOP) untuk tanggal miss ini. */
  followedUp: boolean;
}

export async function getCleaningMisses(): Promise<CleaningExceptionRow[]> {
  const role = await getCurrentRole();
  if (role !== "admin") return [];

  // Evaluasi KEMARIN (WIB). Hari berjalan sengaja dilewati: checklist
  // masih bisa diselesaikan kapan pun sampai hari itu berakhir.
  const target = jakartaDateMinusDays(jakartaDateString(new Date()), 1);
  const monitor = await getCleaningMonitor({ date: target });
  const exceptions = monitor.rows.filter((r) => r.is_exception);
  if (exceptions.length === 0) return [];

  // Roster check-in di hari yang sama (monitor.date) — hanya yang benar-
  // benar hadir hari itu yang dihitung "hadir tapi tidak membersihkan".
  const supabase = await createClient();
  const { data } = await supabase
    .from("attendance_logs")
    .select("user_id, profiles!inner(avatar_url, avatar_seed)")
    .eq("date", monitor.date)
    .not("checked_in_at", "is", null);
  const attMap = new Map(
    ((data ?? []) as Array<{
      user_id: string;
      profiles: { avatar_url: string | null; avatar_seed: string | null };
    }>).map((l) => [l.user_id, l])
  );

  const present = exceptions.filter((r) => attMap.has(r.user_id));

  // Tindak lanjut tercatat: catatan pembinaan SOP yang dibuat dari banner ini
  // memakai `period_to` = tanggal miss. Select gagal / diblokir RLS → anggap
  // belum ditindaklanjuti (banner tetap tampil, tidak pernah menyembunyikan miss).
  const followedUpIds = new Set<string>();
  if (present.length > 0) {
    const { data: notes } = await supabase
      .from("employee_coaching_notes" as never)
      .select("user_id")
      .eq("context", "cleaning")
      .eq("period_to", monitor.date)
      .in(
        "user_id",
        present.map((r) => r.user_id)
      );
    for (const n of (notes ?? []) as Array<{ user_id: string }>) followedUpIds.add(n.user_id);
  }

  const rows: CleaningExceptionRow[] = present.map((r) => {
    const att = attMap.get(r.user_id)!;
    return {
      userId: r.user_id,
      userName: r.user_name,
      businessUnit: r.business_unit,
      avatarUrl: att.profiles?.avatar_url ?? null,
      avatarSeed: att.profiles?.avatar_seed ?? null,
      checklistName: r.checklist_name,
      totalItems: r.total_items,
      completedItems: r.completed_items,
      date: monitor.date,
      items: (r.items ?? []).map((it) => ({
        title: it.title,
        completed: it.completed,
        photoMissing: it.photo_missing,
      })),
      followedUp: followedUpIds.has(r.user_id),
    };
  });

  // Yang BELUM ditindaklanjuti di atas; di dalam kelompok urut nama.
  rows.sort(
    (a, b) =>
      Number(a.followedUp) - Number(b.followedUp) || a.userName.localeCompare(b.userName)
  );
  return rows;
}
