"use server";

import { createHash } from "node:crypto";
import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { getCurrentUser, getCurrentRole } from "@/lib/supabase/cached";
import type {
  PayslipSettings,
  AttendanceLog,
  OvertimeRequest,
  PayslipDeliverable,
  PayslipBreakdown,
  Database,
} from "@/lib/supabase/types";
import { parseBreakWindows, effectiveStandardHours } from "@/lib/utils/break-windows";
import {
  findFinalizeBlockers,
  describeFinalizeBlockers,
  hasConfiguredExtraWorkRate,
  type FinalizeBlocker,
} from "@/lib/payslip/finalize-guard";
import { resignedSlipStays } from "@/lib/payslip/resigned";
import { explainNetTotal } from "@/lib/payslip/net-total";
import { attendanceAffectsPay, shortDayLabel } from "@/lib/payslip/attendance-gate";
import { jakartaDateString } from "@/lib/utils/jakarta";
import { getCakeBonusDetailByPosition } from "@/lib/cake-bonus";
import { isCakeBonusPosition } from "@/lib/cake-bonus/positions";
import { positionBonusFor } from "@/lib/payslip/position-bonus";
import { SICK_LEAVE_PAID, computeSickCredit, type SickCredit, type SickLeaveRange } from "@/lib/leave/sick-credit";
import { isWorkdayFor, WORKDAYS_DEFAULT } from "@/lib/utils/workdays";
import { sendPushToAdmins, sendPushToUser } from "@/lib/push/web-push";
import { renderWaTemplate } from "@/lib/whatsapp/templates";
import { formatRp } from "@/lib/cashflow/format";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function adminGuard(role: string | null) {
  if (role !== "admin") throw new Error("Forbidden");
}

const ID_MONTHS = [
  "Januari", "Februari", "Maret", "April", "Mei", "Juni",
  "Juli", "Agustus", "September", "Oktober", "November", "Desember",
];

/**
 * Push a "slip gaji terbit" notification to the employee. Best-effort:
 * any failure is swallowed so finalizing a payslip never fails just
 * because push delivery hiccuped (or VAPID isn't configured).
 */
async function notifyPayslipFinalized(
  userId: string,
  month: number,
  year: number
): Promise<void> {
  try {
    const monthName = ID_MONTHS[month - 1] ?? String(month);
    await sendPushToUser(userId, {
      title: "Slip gaji terbit 💰",
      body: `Slip gaji ${monthName} ${year} sudah tersedia. Ketuk untuk melihat.`,
      url: "/payslips",
    });
  } catch (err) {
    console.error("[payslip] push notify failed:", err);
  }
}

/**
 * Push "gaji sudah dibayar" + ucapan terima kasih ke karyawan. Best-effort:
 * kegagalan (belum aktifkan notifikasi, dsb) di-swallow supaya menandai
 * lunas tidak pernah gagal karena push. Return true bila percobaan kirim
 * dilakukan (untuk toast di UI) — sendPushToUser no-op diam-diam kalau
 * karyawan belum subscribe, jadi ini bukan konfirmasi benar-benar diterima.
 */
async function notifyPayslipPaid(payslipId: string): Promise<boolean> {
  try {
    const supabase = await createClient();
    const { data: ps } = await supabase
      .from("payslips")
      .select("user_id, month, year, net_total")
      .eq("id", payslipId)
      .maybeSingle();
    if (!ps) return false;
    const { data: prof } = await supabase
      .from("profiles")
      .select("nickname, full_name")
      .eq("id", ps.user_id)
      .maybeSingle();
    const name =
      prof?.nickname?.trim() ||
      prof?.full_name?.trim().split(/\s+/)[0] ||
      "Kak";
    const monthName = ID_MONTHS[ps.month - 1] ?? String(ps.month);
    const body = await renderWaTemplate("payslip_paid_notification", {
      name,
      month: `${monthName} ${ps.year}`,
      amount: formatRp(Number(ps.net_total ?? 0)),
    });
    await sendPushToUser(ps.user_id, {
      title: "Gaji sudah dibayar 🎉",
      body,
      url: "/payslips",
    });
    return true;
  } catch (err) {
    console.error("[payslip] push paid notify failed:", err);
    return false;
  }
}

/** Count calendar days in (month, year) whose weekday (0=Sun..6=Sat) is in `weekdays`. */
function countWeekdaysInMonth(month: number, year: number, weekdays: number[]): number {
  if (!weekdays || weekdays.length === 0) return 0;
  const set = new Set(weekdays);
  const daysInMonth = new Date(year, month, 0).getDate();
  let count = 0;
  for (let d = 1; d <= daysInMonth; d++) {
    const dow = new Date(year, month - 1, d).getDay();
    if (set.has(dow)) count++;
  }
  return count;
}

/**
 * Resolve the effective "expected work days" for a given month based on the
 * configured mode. Mirrors the same rule the UI shows.
 *
 * - manual: the static number stored on settings
 * - weekly_pattern: count of matching weekdays in that month
 */
/**
 * Auto-detect pinjaman karyawan di bulan target dengan scan
 * `cashflow_transactions`. Match: debit > 0 + description/notes
 * mengandung kata "pinjem"/"pinjaman" + token nama karyawan
 * (nickname atau nama depan).
 *
 * Dijalankan tiap kali payslip di-(re)calculate sehingga utang
 * di-pickup tanpa admin perlu input manual. Bulan baru dengan
 * pinjaman baru otomatis terhitung saat re-calculate.
 *
 * Token matching tujuannya broad — admin sering nulis "di pinjem
 * mb intan", "DIPINJEM TASYA", dll. yang inkonsisten kapital + spasi.
 */
type CashflowMonthRow = {
  debit: number | null;
  description: string | null;
  notes: string | null;
  transaction_date: string;
};

/** Build the loan-match tokens for a karyawan (nickname + first name, lower). */
function buildLoanTokens(profile: {
  nickname?: string | null;
  full_name?: string | null;
}): Set<string> {
  const tokens = new Set<string>();
  if (profile.nickname) tokens.add(profile.nickname.toLowerCase().trim());
  if (profile.full_name) {
    const first = profile.full_name.trim().split(/\s+/)[0];
    if (first) tokens.add(first.toLowerCase());
  }
  return tokens;
}

/**
 * Pure version: filter pre-fetched cashflow_transactions to those that
 * match a karyawan's loan tokens, then summarize. Used by both single
 * and bulk paths (bulk fetches the month once, then matches per user
 * in-memory).
 */
function matchLoanDebtsFromCashflow(
  tokens: Set<string>,
  cashflowMonth: CashflowMonthRow[]
): { total: number; note: string | null; matches: CashflowMonthRow[] } {
  if (tokens.size === 0) return { total: 0, note: null, matches: [] };
  type Match = { date: string; debit: number; description: string; raw: CashflowMonthRow };
  const matches: Match[] = [];
  for (const tx of cashflowMonth) {
    if (!tx.debit || tx.debit <= 0) continue;
    const haystack = `${tx.description ?? ""} ${tx.notes ?? ""}`.toLowerCase();
    if (!haystack.includes("pinjem")) continue;
    if ([...tokens].some((t) => haystack.includes(t))) {
      matches.push({
        date: tx.transaction_date,
        debit: Number(tx.debit ?? 0),
        description: (tx.description ?? tx.notes ?? "").trim(),
        raw: tx,
      });
    }
  }
  matches.sort((a, b) => a.date.localeCompare(b.date));
  if (matches.length === 0) return { total: 0, note: null, matches: [] };
  const total = matches.reduce((s, m) => s + m.debit, 0);
  const lines = matches.map((m) => {
    const [, mm, dd] = m.date.split("-");
    const rupiah = m.debit.toLocaleString("id-ID");
    return `• ${dd}/${mm} Rp ${rupiah}${m.description ? ` — ${m.description}` : ""}`;
  });
  const note = `Auto-detect dari cashflow (${matches.length} transaksi):\n${lines.join("\n")}`;
  return { total, note, matches: matches.map((m) => m.raw) };
}

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * For a shared weekday `dow`, the first calendar date on/after `anchor` that
 * falls on that weekday — the occurrence the "primary" member takes (occurrence
 * #1). Every later occurrence is exactly N weeks after this reference.
 */
function firstOccurrenceOnOrAfter(anchor: Date, dow: number): Date {
  const offset = (dow - anchor.getDay() + 7) % 7;
  const ref = new Date(anchor.getFullYear(), anchor.getMonth(), anchor.getDate());
  ref.setDate(ref.getDate() + offset);
  return ref;
}

/**
 * Does `date` belong to the PRIMARY member for a shared weekday whose reference
 * (occurrence #1) is `ref`? Occurrences alternate every week: #1 (idx 0) →
 * primary, #2 → partner, … Measured from the fixed `ref`, so the rotation flows
 * continuously across month boundaries (giliran kontinu, tidak reset per bulan).
 */
function isPrimaryOccurrence(date: Date, ref: Date): boolean {
  const idx = Math.round((date.getTime() - ref.getTime()) / WEEK_MS);
  return (((idx % 2) + 2) % 2) === 0;
}

/** Pairing context for the "paired_alternating" mode (see resolveExpectedWorkDays). */
type PairInfo = {
  partnerWeekdays: number[];
  primary: boolean;
  anchor: string;
  /** Shared weekdays where BOTH members work ("bareng") → counted for each,
   *  never alternated. Shared weekdays NOT listed here alternate as usual. */
  together: number[];
} | null;

/**
 * Build PairInfo from a member's settings + its partner's settings. Returns
 * null when the row isn't a configured pair (so callers fall back to a plain
 * weekly pattern). Only the partner's weekdays are needed downstream.
 */
function buildPairInfo(
  settings: PayslipSettings,
  partner: Pick<PayslipSettings, "expected_weekdays"> | null | undefined,
  month: number,
  year: number
): PairInfo {
  if (settings.expected_days_mode !== "paired_alternating") return null;
  if (!settings.expected_pair_user_id || !partner) return null;
  return {
    partnerWeekdays: partner.expected_weekdays ?? [],
    primary: settings.expected_pair_primary ?? false,
    anchor:
      settings.expected_pair_anchor ??
      `${year}-${String(month).padStart(2, "0")}-01`,
    together: settings.expected_pair_together ?? [],
  };
}

/**
 * Expected work days for ONE member of a paired_alternating couple, in
 * (month, year). Per weekday the member is scheduled on:
 * - Exclusive (mine but not the partner's) → always counts.
 * - Shared + "bareng" (weekday in `together`) → both work it, always counts
 *   for each member (no alternation).
 * - Shared + "gantian" (shared, not in `together`) → alternates weekly:
 *   occurrence #1 (first on/after the anchor) goes to the PRIMARY member, #2 to
 *   the partner, … so each shared occurrence is covered exactly once.
 *
 * The alternate occurrence index is measured per weekday from a fixed reference
 * derived from `anchor`, so the rotation is continuous across months (the first
 * alternate day of a new month is NOT forced back to the primary).
 */
function countPairedDaysInMonth(
  myWeekdays: number[],
  partnerWeekdays: number[],
  primary: boolean,
  anchorIso: string,
  together: number[],
  month: number,
  year: number
): number {
  const mine = new Set(myWeekdays);
  if (mine.size === 0) return 0;
  const partner = new Set(partnerWeekdays);
  const togetherSet = new Set(together);
  const anchorDate = anchorIso
    ? new Date(`${anchorIso}T00:00:00`)
    : new Date(year, month - 1, 1);
  // Per-alternating-weekday reference for occurrence #1 (taken by the primary).
  // "Bareng" shared days are excluded — they don't alternate.
  const refByDow = new Map<number, Date>();
  for (const dow of mine) {
    if (partner.has(dow) && !togetherSet.has(dow))
      refByDow.set(dow, firstOccurrenceOnOrAfter(anchorDate, dow));
  }
  const daysInMonth = new Date(year, month, 0).getDate();
  let count = 0;
  for (let d = 1; d <= daysInMonth; d++) {
    const date = new Date(year, month - 1, d);
    const dow = date.getDay();
    if (!mine.has(dow)) continue;
    const ref = refByDow.get(dow);
    if (ref) {
      // Alternating shared day: I take it iff the occurrence's owner matches me.
      const ownerIsPrimary = isPrimaryOccurrence(date, ref);
      if (ownerIsPrimary === primary) count++;
    } else {
      // Exclusive day, or a "bareng" shared day — always mine.
      count++;
    }
  }
  return count;
}

function resolveExpectedWorkDays(
  settings: PayslipSettings,
  month: number,
  year: number,
  pair?: PairInfo
): number {
  const mode = settings.expected_days_mode ?? "manual";
  if (mode === "none") return 0;
  if (mode === "weekly_pattern") {
    return countWeekdaysInMonth(month, year, settings.expected_weekdays ?? []);
  }
  if (mode === "paired_alternating") {
    const myWeekdays = settings.expected_weekdays ?? [];
    // Partner unconfigured → degrade gracefully to a plain weekly pattern.
    if (!pair || pair.partnerWeekdays.length === 0) {
      return countWeekdaysInMonth(month, year, myWeekdays);
    }
    return countPairedDaysInMonth(
      myWeekdays,
      pair.partnerWeekdays,
      pair.primary,
      pair.anchor,
      pair.together,
      month,
      year
    );
  }
  return settings.expected_work_days;
}

/**
 * Pure calculation: compute payslip fields from attendance + settings.
 * Also returns `breakdown` — a per-day snapshot for employee transparency.
 *
 * For per-minutes late penalty, the actual penalty is computed on the
 * aggregate (`floor(total_penalized / interval) * amount`) so partial
 * intervals don't stack across days. The per-day penalty in the breakdown
 * is allocated proportionally from the aggregate — the per-day values
 * always sum to exactly the aggregate penalty.
 */
function calculateFromAttendance(
  settings: PayslipSettings,
  logs: Pick<AttendanceLog, "date" | "checked_in_at" | "checked_out_at" | "overtime_minutes" | "overtime_status" | "late_minutes" | "status" | "is_overtime" | "total_break_minutes" | "late_proof_admin_note" | "late_proof_reason">[],
  overtimeRequests: Pick<OvertimeRequest, "attendance_log_id" | "overtime_minutes" | "status">[],
  gracePeriodMin: number = 0,
  sickCredit: SickCredit | null = null
) {
  const completedLogs = logs.filter((l) => l.checked_out_at);
  const expected = settings.expected_work_days;
  const baseSalary = Number(settings.monthly_fixed_amount);
  // Basis "daily": `monthly_fixed_amount` di-interpretasi sebagai TARIF PER HARI.
  // Gaji = tarif × hari hadir (tanpa prorata target). Turunan "gaji harian"
  // untuk rumus overtime memakai tarif ini langsung (bukan base/expected).
  const isDaily = settings.calculation_basis === "daily";

  // Bonus-day hourly mode (opt-in per employee): "bonus" days are paid by
  // actual hours worked (computed below) and EXCLUDED from the full-day
  // proration. When off, every completed day counts as a full day as before.
  const bonusHourly = settings.bonus_day_hourly === true;
  const bonusLogs = bonusHourly
    ? completedLogs.filter((l) => l.status === "bonus")
    : [];
  // Days that feed proration + the normal overtime/late loops. Bonus days are
  // pulled out only when bonusHourly is on.
  const regularLogs = bonusHourly
    ? completedLogs.filter((l) => l.status !== "bonus")
    : completedLogs;
  const actualWorkDays = regularLogs.length;
  // Hari izin sakit berbayar dihitung hadir untuk prorata, tetapi tidak untuk
  // lembur hari ekstra: itu hanya untuk hari yang benar-benar dikerjakan.
  const sickDays = sickCredit?.dates.length ?? 0;
  const creditedWorkDays = actualWorkDays + sickDays;

  // Prorate — this already rewards extra days (actual/expected > 1 when over-worked),
  // so there is no separate extra-day bonus.
  // Mode "none": attendance tidak mempengaruhi prorate — full base salary
  // selama karyawan ada di sistem (dipakai untuk freelancer / role yang
  // tidak terikat presence).
  const proratedSalary = isDaily
    ? Math.round(baseSalary * creditedWorkDays)
    : settings.expected_days_mode === "none"
      ? baseSalary
      : expected > 0
        ? Math.round((creditedWorkDays / expected) * baseSalary)
        : 0;

  // Overtime — only count approved (overtime_requests currently informational;
  // calculation uses log.overtime_status = 'approved' directly)
  void overtimeRequests;
  let totalOvertimeMinutes = 0;
  let overtimePay = 0;
  const overtimeDays: PayslipBreakdown["overtime_days"] = [];
  // Nilai 1 hari OT PENUH sesuai mode — dipakai untuk lembur bulanan
  // "hari ekstra" (hari hadir di atas kuota) di bawah.
  let fullOtDayValue = 0;

  if (
    settings.overtime_mode === "hourly_tiered" ||
    settings.overtime_mode === "hourly_tiered_reduced"
  ) {
    // Derive hourly rate from base salary so admin doesn't have to
    // manually re-enter it. Standard formula:
    //   hourly = base_salary / (expected_work_days × standard_working_hours)
    //   hourly_tiered         → 1.5× jam pertama, 2× berikutnya
    //   hourly_tiered_reduced → 1.2× jam pertama, 1.5× berikutnya
    const [firstMult, nextMult] =
      settings.overtime_mode === "hourly_tiered_reduced"
        ? [1.2, 1.5]
        : [1.5, 2];
    const stdHours = Number(settings.standard_working_hours ?? 8);
    const hourlyRate = isDaily
      ? stdHours > 0
        ? baseSalary / stdHours
        : 0
      : expected > 0 && stdHours > 0
        ? baseSalary / (expected * stdHours)
        : 0;
    const firstHourRate = hourlyRate * firstMult;
    const nextHourRate = hourlyRate * nextMult;
    // Satu hari OT penuh = seluruh jam standar pada tarif tiered.
    fullOtDayValue = Math.round(
      firstHourRate + Math.max(0, stdHours - 1) * nextHourRate
    );
    for (const log of regularLogs) {
      if (!log.is_overtime || log.overtime_minutes <= 0) continue;
      if (log.overtime_status !== "approved") continue;
      const mins = log.overtime_minutes;
      totalOvertimeMinutes += mins;
      const hours = mins / 60;
      const firstHour = Math.min(hours, 1);
      const nextHours = Math.max(hours - 1, 0);
      const dayPay = Math.round(
        firstHour * firstHourRate + nextHours * nextHourRate
      );
      overtimePay += dayPay;
      overtimeDays.push({ date: log.date, minutes: mins, pay: dayPay });
    }
  } else if (settings.overtime_mode === "half_daily") {
    // 50% gaji harian per hari OT (terlepas dari berapa menit OT-nya).
    // Daily pay diturunkan dari base_salary / expected_work_days. Kalau
    // expected = 0 (mode "none"/"fixed" / belum di-set), fallback ke 0
    // — admin perlu set expected_work_days untuk basis kalkulasi ini.
    const expectedDays = expected > 0 ? expected : 0;
    // Basis daily: gaji harian = tarif harian (baseSalary) langsung.
    const dailyHalfPay = isDaily
      ? Math.round(baseSalary * 0.5)
      : expectedDays > 0
        ? Math.round((baseSalary / expectedDays) * 0.5)
        : 0;
    fullOtDayValue = dailyHalfPay;
    for (const log of regularLogs) {
      if (!log.is_overtime || log.overtime_minutes <= 0) continue;
      if (log.overtime_status !== "approved") continue;
      totalOvertimeMinutes += log.overtime_minutes;
      overtimePay += dailyHalfPay;
      overtimeDays.push({
        date: log.date,
        minutes: log.overtime_minutes,
        pay: dailyHalfPay,
      });
    }
  } else {
    // fixed_per_day
    const dailyRate = Number(settings.ot_fixed_daily_rate);
    fullOtDayValue = Math.round(dailyRate);
    for (const log of regularLogs) {
      if (!log.is_overtime || log.overtime_minutes <= 0) continue;
      if (log.overtime_status !== "approved") continue;
      totalOvertimeMinutes += log.overtime_minutes;
      const dayPay = Math.round(dailyRate);
      overtimePay += dayPay;
      overtimeDays.push({ date: log.date, minutes: log.overtime_minutes, pay: dayPay });
    }
  }

  // ─── Lembur bulanan "hari ekstra" ──────────────────────────────────────
  // Opt-in per karyawan (monthly_overtime_enabled). Setiap hari hadir yang
  // MELEBIHI kuota (expected_work_days) dibayar 1 hari OT PENUH sesuai mode
  // (fullOtDayValue). Ini DI ATAS lembur per-hari di atas — tidak menggantikan.
  // Butuh kuota valid (expected > 0), kalau tidak: dilewati.
  let extraDayOvertime: PayslipBreakdown["extra_day_overtime"] | undefined;
  if (
    settings.monthly_overtime_enabled &&
    expected > 0 &&
    actualWorkDays > expected &&
    fullOtDayValue > 0
  ) {
    const surplusDays = actualWorkDays - expected;
    const extraPay = Math.round(surplusDays * fullOtDayValue);
    if (extraPay > 0) {
      overtimePay += extraPay;
      extraDayOvertime = { days: surplusDays, pay: extraPay };
    }
  }

  // ─── Bonus-day hourly pay (mode bonus_day_hourly) ──────────────────────
  // Each bonus day (outside the employee's workdays) is paid by ACTUAL hours
  // worked, not as a full day, at the rest-day overtime rate: 2× on every hour.
  //   hourly_rate = base / (expected × standard_hours)
  // The whole bonus day sits in `bonus_day_pay`; there is no separate overtime
  // line for bonus days (the premium is already baked in).
  let bonusDayPay = 0;
  const bonusDays: NonNullable<PayslipBreakdown["bonus_days"]> = [];
  if (bonusHourly) {
    const stdHours = Number(settings.standard_working_hours ?? 8);
    const hourlyRate = isDaily
      ? stdHours > 0
        ? baseSalary / stdHours
        : 0
      : expected > 0 && stdHours > 0
        ? baseSalary / (expected * stdHours)
        : 0;
    for (const log of bonusLogs) {
      if (!log.checked_in_at || !log.checked_out_at) continue;
      const grossHours =
        (new Date(log.checked_out_at).getTime() -
          new Date(log.checked_in_at).getTime()) /
        3_600_000;
      // Istirahat is unpaid: subtract break minutes from the paid hours.
      const hoursWorked = Math.max(
        0,
        grossHours - (log.total_break_minutes ?? 0) / 60
      );
      if (hoursWorked <= 0) continue;
      const pay = Math.round(hoursWorked * hourlyRate * 2);
      bonusDayPay += pay;
      bonusDays.push({
        date: log.date,
        hours: Math.round(hoursWorked * 100) / 100,
        pay,
      });
    }
  }

  // Late penalty — exclude excused (status !== 'late')
  // Display: raw late_minutes (from standard sign-in time)
  // Penalty: late_minutes minus grace period (penalized portion only)
  let totalLateMinutes = 0;
  let penalizedLateMinutes = 0;
  let latePenalty = 0;
  let lateDays = 0;

  type LateRow = {
    date: string;
    raw_minutes: number;
    after_grace_minutes: number;
    excused: boolean;
    excuse_note: string | null;
  };
  const lateRows: LateRow[] = [];

  for (const log of regularLogs) {
    // Show excused late days too — zero penalty, flagged — so employees see
    // the full picture. Only 'late' (unexcused) counts toward penalty.
    if (log.status === "late_excused" && log.late_minutes > 0) {
      totalLateMinutes += log.late_minutes;
      lateRows.push({
        date: log.date,
        raw_minutes: log.late_minutes,
        after_grace_minutes: 0,
        excused: true,
        // Surface karyawan's own submitted reason — itu yang relevan untuk
        // transparansi. Admin biasanya hanya klik Accept tanpa nulis note,
        // jadi kalau admin note kosong, fallback ke karyawan reason.
        excuse_note:
          log.late_proof_reason ?? log.late_proof_admin_note ?? null,
      });
    } else if (log.status === "late" && log.late_minutes > 0) {
      totalLateMinutes += log.late_minutes;
      const penalized = Math.max(log.late_minutes - gracePeriodMin, 0);
      if (penalized > 0) {
        penalizedLateMinutes += penalized;
        lateDays++;
      }
      lateRows.push({
        date: log.date,
        raw_minutes: log.late_minutes,
        after_grace_minutes: penalized,
        excused: false,
        excuse_note: null,
      });
    }
  }

  // Aggregate penalty calculation (unchanged)
  if (settings.late_penalty_mode === "per_minutes" && settings.late_penalty_interval_min > 0) {
    const intervals = Math.floor(penalizedLateMinutes / settings.late_penalty_interval_min);
    latePenalty = Math.round(intervals * Number(settings.late_penalty_amount));
  } else if (settings.late_penalty_mode === "per_day") {
    latePenalty = Math.round(lateDays * Number(settings.late_penalty_amount));
  }

  // Allocate per-day penalty. For per_day: each unexcused late day gets the flat amount.
  // For per_minutes: proportional to after_grace_minutes, with rounding residual
  // assigned to the last row so the sum matches the aggregate exactly.
  const lateDaysBreakdown: PayslipBreakdown["late_days"] = lateRows.map((r) => ({
    ...r,
    penalty: 0,
  }));

  if (settings.late_penalty_mode === "per_day") {
    const flat = Math.round(Number(settings.late_penalty_amount));
    for (const row of lateDaysBreakdown) {
      if (!row.excused && row.after_grace_minutes > 0) row.penalty = flat;
    }
  } else if (settings.late_penalty_mode === "per_minutes" && penalizedLateMinutes > 0 && latePenalty > 0) {
    let allocated = 0;
    const penalizedRows = lateDaysBreakdown.filter(
      (r) => !r.excused && r.after_grace_minutes > 0
    );
    penalizedRows.forEach((row, idx) => {
      if (idx === penalizedRows.length - 1) {
        row.penalty = latePenalty - allocated;
      } else {
        const share = Math.round((row.after_grace_minutes / penalizedLateMinutes) * latePenalty);
        row.penalty = share;
        allocated += share;
      }
    });
  }

  // Cap per-day late penalty at the karyawan's daily pay — denda telat
  // tidak boleh melebihi nilai gaji 1 hari. Total penalty diturunkan
  // sesuai sum cap, supaya net_total konsisten dengan breakdown.
  const dailyPayCap =
    expected > 0 ? Math.round(baseSalary / expected) : Infinity;
  let dailyPayCapApplied: number | undefined;
  if (Number.isFinite(dailyPayCap) && dailyPayCap >= 0) {
    dailyPayCapApplied = dailyPayCap;
    let cappedTotal = 0;
    for (const row of lateDaysBreakdown) {
      // Preserve the pre-cap value so the breakdown UI can show "originally
      // would have been Rp X" when the cap actually triggered.
      if (row.penalty > dailyPayCap) {
        row.penalty_pre_cap = row.penalty;
        row.penalty = dailyPayCap;
      }
      cappedTotal += row.penalty;
    }
    latePenalty = cappedTotal;
  }

  const breakdown: PayslipBreakdown = {
    overtime_mode: settings.overtime_mode as PayslipBreakdown["overtime_mode"],
    late_penalty_mode: settings.late_penalty_mode as PayslipBreakdown["late_penalty_mode"],
    grace_period_min: gracePeriodMin,
    overtime_days: overtimeDays.sort((a, b) => a.date.localeCompare(b.date)),
    extra_day_overtime: extraDayOvertime,
    late_days: lateDaysBreakdown.sort((a, b) => a.date.localeCompare(b.date)),
    late_penalty_daily_cap: dailyPayCapApplied,
    attendance_days: regularLogs
      .map((l) => ({ date: l.date }))
      .sort((a, b) => a.date.localeCompare(b.date)),
    bonus_days: bonusDays.sort((a, b) => a.date.localeCompare(b.date)),
    ...(sickCredit && sickCredit.dates.length > 0 ? { sick_leave_days: sickCredit.dates } : {}),
    ...(sickCredit && sickCredit.overQuota.length > 0
      ? { sick_leave_over_quota: sickCredit.overQuota }
      : {}),
  };

  return {
    actual_work_days: creditedWorkDays,
    expected_work_days: expected,
    base_salary: baseSalary,
    prorated_salary: proratedSalary,
    bonus_day_pay: bonusDayPay,
    extra_day_bonus: 0,
    total_overtime_minutes: totalOvertimeMinutes,
    overtime_pay: overtimePay,
    total_late_minutes: totalLateMinutes,
    late_penalty: latePenalty,
    breakdown,
  };
}

/**
 * Compute weighted achievement % across deliverables.
 * Per-row achievement = realization / target (0 if target <= 0).
 * Weighted average = Σ(achievement_i × weight_i) / Σweight_i.
 * Returns 0 if there are no rows with weight.
 */
function computeDeliverablesAchievement(
  deliverables: Pick<PayslipDeliverable, "target" | "realization" | "weight_pct">[]
): number {
  const rows = deliverables.filter((d) => Number(d.weight_pct) > 0);
  if (rows.length === 0) return 0;
  let weightedSum = 0;
  let weightTotal = 0;
  for (const d of rows) {
    const target = Number(d.target);
    const realization = Number(d.realization);
    const weight = Number(d.weight_pct);
    const achievement = target > 0 ? realization / target : 0;
    weightedSum += achievement * weight;
    weightTotal += weight;
  }
  return weightTotal > 0 ? (weightedSum / weightTotal) * 100 : 0;
}

/**
 * Combine calculated attendance + deliverables components into a net total,
 * applying weights when calculation_basis === 'both'.
 */
function computeNetTotal(
  basis: "presence" | "deliverables" | "both" | "fixed" | "daily",
  attW: number,
  delW: number,
  fields: {
    prorated_salary: number;
    bonus_day_pay: number;
    overtime_pay: number;
    late_penalty: number;
    deliverables_pay: number;
    monthly_bonus: number;
    cake_bonus: number;
    debt_deduction: number;
    other_penalty: number;
    extra_work_pay: number;
    base_salary: number;
  }
): number {
  // Rumusnya tinggal di `@/lib/payslip/net-total` bersama penjelasannya,
  // supaya panel "Dasar perhitungan" di admin tidak pernah menjelaskan
  // aritmetika yang berbeda dari yang benar-benar dibayarkan. Aturan
  // bucket + pembulatan tidak berubah — cuma pindah rumah.
  return explainNetTotal(basis, attW, delW, fields).total;
}

// ---------------------------------------------------------------------------
// Pure compute pipeline (shared between single + bulk calc paths)
// ---------------------------------------------------------------------------

type ExtraWorkLogRow = {
  id?: string;
  date: string;
  kind: string;
  notes?: string | null;
  formula_override: string | null;
  custom_rate_idr: number | null;
  multiplier_override: number | null;
};

type ExtraWorkKindMeta = {
  formula_kind: string;
  fixed_rate_idr: number;
  daily_multiplier: number;
};

type ExistingPayslipManual = {
  monthly_bonus: number | null;
  monthly_bonus_note: string | null;
  debt_deduction_manual: number | null;
  other_penalty: number | null;
  other_penalty_note: string | null;
};

type CalcInputs = {
  userId: string;
  month: number;
  year: number;
  settings: PayslipSettings;
  profile: {
    grace_period_min: number | null;
    nickname: string | null;
    full_name: string | null;
    /** Per-employee work schedule + break config — used to derive the
     *  effective standard work hours (span − breaks) for hourly pay/OT rate. */
    work_start_time?: string | null;
    work_end_time?: string | null;
    break_enabled?: boolean | null;
    break_windows?: unknown;
    /** Bitmask hari kerja absensi; dipakai menentukan hari kerja untuk kredit izin sakit. */
    workdays?: number | null;
  };
  /** Izin sakit disetujui yang bertanggal, tahun ini (kuota dihitung sejak 1 Januari). */
  sickLeaves?: SickLeaveRange[];
  /** Tanggal yang sudah punya absen tahun ini, untuk karyawan yang punya izin sakit. */
  sickAttendedDates?: string[];
  attendanceLogs: Pick<
    AttendanceLog,
    | "id"
    | "date"
    | "checked_in_at"
    | "checked_out_at"
    | "overtime_minutes"
    | "overtime_status"
    | "late_minutes"
    | "status"
    | "is_overtime"
    | "total_break_minutes"
    | "late_proof_admin_note"
    | "late_proof_reason"
  >[];
  overtimeRequests: Pick<
    OvertimeRequest,
    "attendance_log_id" | "overtime_minutes" | "status"
  >[];
  extraWorkLogs: ExtraWorkLogRow[];
  kindsByName: Map<string, ExtraWorkKindMeta>;
  existing: { id: string; status: string } & ExistingPayslipManual & {
      updated_at?: string | null;
    } | null;
  deliverables: Pick<
    PayslipDeliverable,
    "target" | "realization" | "weight_pct"
  >[];
  cashflowMonth: CashflowMonthRow[];
  // Pairing context for expected_days_mode === "paired_alternating".
  pair?: PairInfo;
  /** Auto cake bonus for this user's position this month (0 if none).
   *  Computed once per run and injected — NOT read from the existing
   *  payslip, so it's always recomputed from cake_orders/cashflow. */
  cakeBonus?: number;
  /** Human-readable note describing how `cakeBonus` was derived (diameter
   *  buckets / omset×8% / rekening koran). Stored in `cake_bonus_note`. */
  cakeBonusNote?: string;
  /** Bonus tetap posisi (lib/payslip/position-bonus), bila ada. */
  positionBonus?: { amount: number; note: string };
};

type CalcOutput = {
  fields: Record<string, unknown>;
  signature: string;
};

/**
 * Stable JSON.stringify with sorted keys — needed so signature is stable
 * across refetches (Supabase may return columns in different order).
 */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value))
    return "[" + value.map(stableStringify).join(",") + "]";
  const keys = Object.keys(value as Record<string, unknown>).sort();
  return (
    "{" +
    keys
      .map(
        (k) =>
          JSON.stringify(k) +
          ":" +
          stableStringify((value as Record<string, unknown>)[k])
      )
      .join(",") +
    "}"
  );
}

/**
 * Hari izin sakit berbayar bulan ini, atau null bila tidak berlaku: tidak ada
 * izin bertanggal, dasar gaji tidak memakai kehadiran, atau jadwalnya tidak
 * bisa ditentukan (selang-seling berpasangan, gaji tetap tanpa prorata).
 */
function resolveSickCredit(inputs: CalcInputs): SickCredit | null {
  const leaves = inputs.sickLeaves ?? [];
  if (!SICK_LEAVE_PAID || leaves.length === 0) return null;
  const s = inputs.settings;
  const basis = s.calculation_basis;
  if (basis !== "presence" && basis !== "both" && basis !== "daily") return null;

  let weekdays: number[];
  if (s.expected_days_mode === "weekly_pattern") {
    weekdays = s.expected_weekdays ?? [];
  } else if (s.expected_days_mode === "manual") {
    const mask = inputs.profile.workdays ?? WORKDAYS_DEFAULT;
    weekdays = [0, 1, 2, 3, 4, 5, 6].filter((d) => isWorkdayFor(mask, d));
  } else {
    return null;
  }

  const credit = computeSickCredit({
    leaves,
    month: inputs.month,
    year: inputs.year,
    weekdays,
    attendedDates: inputs.sickAttendedDates ?? [],
  });
  return credit.dates.length === 0 && credit.overQuota.length === 0 ? null : credit;
}

/** SHA-256 of stable JSON of the inputs that materially affect the calc. */
function computeInputsSignature(inputs: CalcInputs): string {
  const s = inputs.settings;
  const basis = {
    s: {
      mfa: s.monthly_fixed_amount,
      cb: s.calculation_basis,
      aw: s.attendance_weight_pct,
      dw: s.deliverables_weight_pct,
      ed: s.expected_work_days,
      edm: s.expected_days_mode,
      ewd: s.expected_weekdays,
      pr: inputs.pair
        ? [inputs.pair.partnerWeekdays, inputs.pair.primary, inputs.pair.anchor, inputs.pair.together]
        : null,
      om: s.overtime_mode,
      ofh: s.ot_first_hour_rate,
      onh: s.ot_next_hour_rate,
      ofd: s.ot_fixed_daily_rate,
      swh: s.standard_working_hours,
      // 2 = versi tarif hari libur (2× semua jam), agar slip lama dihitung ulang.
      bdh: s.bonus_day_hourly ? 2 : s.bonus_day_hourly,
      lpm: s.late_penalty_mode,
      lpa: s.late_penalty_amount,
      lpi: s.late_penalty_interval_min,
      f: s.is_finalized,
    },
    p: {
      g: inputs.profile.grace_period_min,
      n: inputs.profile.nickname,
      f: inputs.profile.full_name,
      ws: inputs.profile.work_start_time ?? null,
      we: inputs.profile.work_end_time ?? null,
      be: inputs.profile.break_enabled ?? false,
      bw: inputs.profile.break_windows ?? null,
    },
    cb: inputs.cakeBonus ?? 0,
    // Hanya ditulis bila ada izin sakit yang berlaku, supaya signature lain tidak berubah.
    ...(() => {
      const c = resolveSickCredit(inputs);
      return c ? { sk: [c.dates, c.overQuota] } : {};
    })(),
    // Hanya ditulis bila ada, supaya signature karyawan lain tidak berubah.
    ...(inputs.positionBonus ? { pb: inputs.positionBonus.amount } : {}),
    al: inputs.attendanceLogs
      .map((l) => [
        l.id,
        l.date,
        l.checked_in_at,
        l.checked_out_at,
        l.late_minutes,
        l.overtime_minutes,
        l.is_overtime,
        l.status,
        l.overtime_status,
        l.total_break_minutes,
        l.late_proof_admin_note ?? "",
        l.late_proof_reason ?? "",
      ])
      .sort(),
    or: inputs.overtimeRequests
      .map((o) => [o.attendance_log_id, o.overtime_minutes, o.status])
      .sort(),
    el: inputs.extraWorkLogs
      .map((e) => [
        e.id,
        e.date,
        e.kind,
        e.formula_override,
        e.custom_rate_idr,
        e.multiplier_override,
      ])
      .sort(),
    k: [...inputs.kindsByName.entries()]
      .map(([n, m]) => [n, m.formula_kind, m.fixed_rate_idr, m.daily_multiplier])
      .sort(),
    d: inputs.deliverables
      .map((d) => [d.target, d.realization, d.weight_pct])
      .sort(),
    cf: inputs.cashflowMonth
      .map((c) => [c.transaction_date, c.debit, c.description, c.notes])
      .sort(),
    // Always emit the manual block normalized to defaults — signature
    // must NOT differ between "no payslip yet" (existing=null) and
    // "payslip just got inserted with 0 manual entries" (existing.manual
    // all zero). Otherwise first-run-after-insert always re-recomputes.
    m: {
      mb: Number(inputs.existing?.monthly_bonus ?? 0),
      mbn: inputs.existing?.monthly_bonus_note ?? null,
      ddm: Number(inputs.existing?.debt_deduction_manual ?? 0),
      op: Number(inputs.existing?.other_penalty ?? 0),
      opn: inputs.existing?.other_penalty_note ?? null,
    },
  };
  return createHash("sha256").update(stableStringify(basis)).digest("hex");
}

/**
 * Pure function: takes pre-fetched inputs, returns the payslip row to
 * upsert + signature. No DB I/O. Mirrors the original calculatePayslip
 * body exactly, so single + bulk paths produce identical outputs.
 */
function computePayslipFromInputs(inputs: CalcInputs): CalcOutput {
  const { settings, month, year } = inputs;
  const basis = settings.calculation_basis as
    | "presence"
    | "deliverables"
    | "both"
    | "fixed"
    | "daily";
  const includesAttendance =
    basis === "presence" || basis === "both" || basis === "daily";
  const includesDeliverables = basis === "deliverables" || basis === "both";
  const baseSalary = Number(settings.monthly_fixed_amount);

  const resolvedExpected = resolveExpectedWorkDays(settings, month, year, inputs.pair);
  // Break is unpaid: when enabled, the standard work hours per day exclude the
  // break windows → (work_end − work_start) − Σ breaks. This becomes the
  // denominator for the hourly pay rate + overtime rate.
  const effectiveStdHours = inputs.profile.break_enabled
    ? effectiveStandardHours(
        inputs.profile.work_start_time,
        inputs.profile.work_end_time,
        parseBreakWindows(inputs.profile.break_windows)
      )
    : null;
  const effectiveSettings: PayslipSettings = {
    ...settings,
    expected_work_days: resolvedExpected,
    ...(effectiveStdHours != null && effectiveStdHours > 0
      ? { standard_working_hours: effectiveStdHours }
      : {}),
  };

  const emptyBreakdown: PayslipBreakdown = {
    overtime_mode: settings.overtime_mode as PayslipBreakdown["overtime_mode"],
    late_penalty_mode: settings.late_penalty_mode as PayslipBreakdown["late_penalty_mode"],
    grace_period_min: 0,
    overtime_days: [],
    late_days: [],
  };
  let attCalc = {
    actual_work_days: 0,
    expected_work_days: resolvedExpected,
    base_salary: baseSalary,
    prorated_salary: 0,
    bonus_day_pay: 0,
    total_overtime_minutes: 0,
    overtime_pay: 0,
    total_late_minutes: 0,
    late_penalty: 0,
    breakdown: emptyBreakdown,
  };

  if (includesAttendance) {
    const gracePeriodMin = inputs.profile.grace_period_min ?? 0;
    attCalc = calculateFromAttendance(
      effectiveSettings,
      inputs.attendanceLogs,
      inputs.overtimeRequests,
      gracePeriodMin,
      resolveSickCredit(inputs)
    );
  }

  // Extra-work pay
  let extraWorkPay = 0;
  const extraWorkDays: NonNullable<PayslipBreakdown["extra_work_days"]> = [];
  const dailyPay = resolvedExpected > 0 ? baseSalary / resolvedExpected : 0;
  for (const row of inputs.extraWorkLogs) {
    const meta = inputs.kindsByName.get(row.kind);
    const formula = row.formula_override ?? meta?.formula_kind ?? "fixed";
    let pay = 0;
    if (formula === "fixed") {
      pay =
        row.custom_rate_idr != null
          ? Number(row.custom_rate_idr)
          : Number(meta?.fixed_rate_idr ?? 0);
    } else if (formula === "custom") {
      pay = row.custom_rate_idr != null ? Number(row.custom_rate_idr) : 0;
    } else if (formula === "daily_multiplier") {
      const explicit =
        row.multiplier_override != null
          ? Number(row.multiplier_override)
          : Number(meta?.daily_multiplier ?? 0);
      const mult = explicit > 0 ? explicit : 1;
      pay = Math.round(mult * dailyPay);
    }
    extraWorkDays.push({ date: row.date, kind: row.kind, pay });
    extraWorkPay += pay;
  }
  extraWorkDays.sort((a, b) => a.date.localeCompare(b.date));

  // Deliverables
  let deliverablesAchievementPct = 0;
  let deliverablesPay = 0;
  if (includesDeliverables && inputs.deliverables.length > 0) {
    deliverablesAchievementPct = computeDeliverablesAchievement(inputs.deliverables);
    deliverablesPay = Math.round((deliverablesAchievementPct / 100) * baseSalary);
  }

  // Loan auto-detect (in-memory match against pre-fetched cashflow)
  const tokens = buildLoanTokens(inputs.profile);
  const detectedDebt = matchLoanDebtsFromCashflow(tokens, inputs.cashflowMonth);

  const manualDebt = inputs.existing
    ? Number(inputs.existing.debt_deduction_manual ?? 0)
    : 0;
  const totalDebt = detectedDebt.total + manualDebt;

  const manualEntries = inputs.existing
    ? {
        monthly_bonus: Number(inputs.existing.monthly_bonus ?? 0),
        monthly_bonus_note: inputs.existing.monthly_bonus_note,
        debt_deduction: totalDebt,
        debt_deduction_auto: detectedDebt.total,
        debt_deduction_manual: manualDebt,
        debt_deduction_note: detectedDebt.note,
        other_penalty: Number(inputs.existing.other_penalty ?? 0),
        other_penalty_note: inputs.existing.other_penalty_note,
      }
    : {
        monthly_bonus: 0,
        monthly_bonus_note: null,
        debt_deduction: totalDebt,
        debt_deduction_auto: detectedDebt.total,
        debt_deduction_manual: manualDebt,
        debt_deduction_note: detectedDebt.note,
        other_penalty: 0,
        other_penalty_note: null,
      };

  // Bonus tetap posisi mengisi bonus bulanan yang masih kosong.
  if (inputs.positionBonus && manualEntries.monthly_bonus === 0) {
    manualEntries.monthly_bonus = inputs.positionBonus.amount;
    manualEntries.monthly_bonus_note = inputs.positionBonus.note;
  }

  // Auto cake bonus — recomputed from source every run (NOT read from
  // the existing payslip), so it stays in sync with cake_orders/cashflow.
  const cakeBonus = Math.round(Number(inputs.cakeBonus ?? 0));
  // Only keep the explanatory note when there's actually a bonus.
  const cakeBonusNote =
    cakeBonus > 0 ? (inputs.cakeBonusNote ?? null) : null;

  const netTotal = computeNetTotal(
    basis,
    Number(settings.attendance_weight_pct),
    Number(settings.deliverables_weight_pct),
    {
      prorated_salary: attCalc.prorated_salary,
      bonus_day_pay: attCalc.bonus_day_pay,
      overtime_pay: attCalc.overtime_pay,
      late_penalty: attCalc.late_penalty,
      deliverables_pay: deliverablesPay,
      monthly_bonus: manualEntries.monthly_bonus,
      cake_bonus: cakeBonus,
      debt_deduction: manualEntries.debt_deduction,
      other_penalty: manualEntries.other_penalty,
      extra_work_pay: extraWorkPay,
      base_salary: baseSalary,
    }
  );

  const { breakdown: attBreakdown, ...attFields } = attCalc;
  const breakdownToStore: PayslipBreakdown | null =
    includesAttendance || extraWorkDays.length > 0
      ? {
          ...attBreakdown,
          extra_work_days: extraWorkDays,
          extra_work_rate_idr: 0,
        }
      : null;

  const fields = {
    ...attFields,
    extra_day_bonus: 0,
    deliverables_achievement_pct:
      Math.round(deliverablesAchievementPct * 100) / 100,
    deliverables_pay: deliverablesPay,
    extra_work_pay: extraWorkPay,
    ...manualEntries,
    cake_bonus: cakeBonus,
    cake_bonus_note: cakeBonusNote,
    net_total: netTotal,
    status: "draft" as const,
    breakdown_json: breakdownToStore,
    updated_at: new Date().toISOString(),
  };

  const signature = computeInputsSignature(inputs);
  return { fields, signature };
}

// ---------------------------------------------------------------------------
// Settings CRUD
// ---------------------------------------------------------------------------

export async function getPayslipSettings(userId: string) {
  const supabase = await createClient();
  const { data } = await supabase
    .from("payslip_settings")
    .select("*")
    .eq("user_id", userId)
    .maybeSingle();
  return data;
}

export async function upsertPayslipSettings(
  userId: string,
  fields: Partial<Omit<PayslipSettings, "id" | "user_id" | "created_at" | "updated_at">>
) {
  const role = await getCurrentRole();
  adminGuard(role);

  const supabase = await createClient();

  // Check if exists
  const existing = await getPayslipSettings(userId);

  if (existing) {
    const { error } = await supabase
      .from("payslip_settings")
      .update({ ...fields, updated_at: new Date().toISOString() })
      .eq("user_id", userId);
    if (error) return { error: error.message };
  } else {
    const { error } = await supabase
      .from("payslip_settings")
      .insert({ user_id: userId, ...fields });
    if (error) return { error: error.message };
  }

  revalidatePath("/admin/payslips");
  return {};
}

export async function finalizePayslipSettings(userId: string) {
  const role = await getCurrentRole();
  adminGuard(role);

  const supabase = await createClient();
  const { error } = await supabase
    .from("payslip_settings")
    .update({
      is_finalized: true,
      finalized_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
    .eq("user_id", userId);

  if (error) return { error: error.message };

  revalidatePath("/admin/payslips");
  return {};
}

/**
 * Finalize semua payslip_settings draft sekaligus — dipakai di
 * /admin/payslips/variables setelah admin selesai bulk-edit. Hanya
 * row yang `is_finalized = false` yang ke-flip; row yang sudah
 * finalized di-skip (tidak di-touch). Return jumlah yang berhasil.
 */
export async function bulkFinalizePayslipSettings(): Promise<{
  finalizedCount: number;
  error?: string;
}> {
  const role = await getCurrentRole();
  adminGuard(role);

  const supabase = await createClient();
  const now = new Date().toISOString();
  const { data, error } = await supabase
    .from("payslip_settings")
    .update({ is_finalized: true, finalized_at: now, updated_at: now })
    .eq("is_finalized", false)
    .select("user_id");
  if (error) return { finalizedCount: 0, error: error.message };

  revalidatePath("/admin/payslips");
  revalidatePath("/admin/payslips/variables");
  return { finalizedCount: (data ?? []).length };
}

/**
 * Bulk calc — fetches ALL inputs for the month in ~9 parallel queries,
 * runs pure compute per employee in-memory, then batch-upserts. Skip-
 * if-clean: if a user's `inputs_signature` matches the freshly-computed
 * one, skip both compute (post-hash) and upsert. Use `force=true` to
 * recompute everyone regardless of signature.
 *
 * Performance: prior version was O(N) sequential round-trips × ~10
 * queries each. New version is O(1) DB round-trips.
 */
export async function bulkCalculatePayslips(
  month: number,
  year: number,
  opts: { force?: boolean } = {}
): Promise<{
  calculatedCount: number;
  cachedCount: number;
  skippedCount: number;
  errorCount: number;
}> {
  const role = await getCurrentRole();
  adminGuard(role);
  const force = opts.force === true;

  const supabase = await createClient();
  const monthStart = `${year}-${String(month).padStart(2, "0")}-01`;
  const monthEnd =
    month === 12
      ? `${year + 1}-01-01`
      : `${year}-${String(month + 1).padStart(2, "0")}-01`;

  // 1. Driver list — finalized settings only.
  const { data: finalizedSettings, error: settingsErr } = await supabase
    .from("payslip_settings")
    .select("*")
    .eq("is_finalized", true);
  if (settingsErr)
    return {
      calculatedCount: 0,
      cachedCount: 0,
      skippedCount: 0,
      errorCount: 1,
    };
  const settingsList = (finalizedSettings ?? []) as PayslipSettings[];
  const settingsByUser = new Map(settingsList.map((s) => [s.user_id, s]));
  const allCandidateIds = settingsList.map((s) => s.user_id);
  if (allCandidateIds.length === 0) {
    return {
      calculatedCount: 0,
      cachedCount: 0,
      skippedCount: 0,
      errorCount: 0,
    };
  }

  // Filter out resigned/inactive users — payslip generator tidak boleh
  // bikin payslip baru untuk karyawan yang sudah di-tag resign. History
  // bulan-bulan lalu tetap accessible (DB row tidak dihapus). Kecuali yang draft
  // bulan ini masih bernominal: gaji terakhirnya tetap ikut dihitung ulang.
  // Investor juga di-skip: mereka tidak pernah masuk payroll walaupun
  // (secara legacy) punya payslip_settings ter-finalize.
  const [{ data: candidateProfiles }, { data: monthDrafts }] = await Promise.all([
    supabase.from("profiles").select("id, role, is_active, resigned_at").in("id", allCandidateIds),
    supabase
      .from("payslips")
      .select("user_id, net_total, payment_status, month, year")
      .eq("month", month)
      .eq("year", year)
      .eq("status", "draft"),
  ]);
  const draftOf = new Map((monthDrafts ?? []).map((d) => [d.user_id, d]));
  const activeIdSet = new Set(
    (candidateProfiles ?? [])
      .filter((p) => {
        if (p.role === "investor") return false;
        const draft = draftOf.get(p.id);
        return p.is_active || (!!draft && resignedSlipStays(draft, p.resigned_at));
      })
      .map((p) => p.id)
  );
  const userIds = allCandidateIds.filter((id) => activeIdSet.has(id));
  if (userIds.length === 0) {
    return {
      calculatedCount: 0,
      cachedCount: 0,
      skippedCount: 0,
      errorCount: 0,
    };
  }

  // 2. Parallel-fetch all month-scoped inputs.
  const [
    profilesRes,
    attendanceRes,
    extraWorkRes,
    kindsRes,
    payslipsRes,
    cashflowRes,
    leaveRes,
  ] = await Promise.all([
    supabase
      .from("profiles")
      .select("id, grace_period_min, nickname, full_name, position, work_start_time, work_end_time, break_enabled, break_windows, workdays")
      .in("id", userIds),
    supabase
      .from("attendance_logs")
      .select(
        "id, user_id, date, checked_in_at, checked_out_at, overtime_minutes, overtime_status, late_minutes, status, is_overtime, total_break_minutes, late_proof_admin_note, late_proof_reason"
      )
      .in("user_id", userIds)
      .gte("date", monthStart)
      .lt("date", monthEnd),
    supabase
      .from("extra_work_logs")
      .select(
        "id, user_id, date, kind, notes, formula_override, custom_rate_idr, multiplier_override"
      )
      .in("user_id", userIds)
      .gte("date", monthStart)
      .lt("date", monthEnd),
    supabase
      .from("extra_work_kinds")
      .select("name, formula_kind, fixed_rate_idr, daily_multiplier"),
    supabase
      .from("payslips")
      .select("*")
      .eq("month", month)
      .eq("year", year),
    supabase
      .from("cashflow_transactions")
      .select("debit, description, notes, transaction_date")
      .gte("transaction_date", monthStart)
      .lt("transaction_date", monthEnd)
      .gt("debit", 0)
      .or("description.ilike.%pinjem%,notes.ilike.%pinjem%"),
    // Izin sakit disetujui yang bertanggal, dari 1 Januari sampai akhir bulan
    // (kuota berbayar dihitung per tahun).
    supabase
      .from("leave_requests")
      .select("user_id, start_date, end_date")
      .eq("kind", "sakit")
      .eq("status", "approved")
      .not("start_date", "is", null)
      .in("user_id", userIds)
      .gte("end_date", `${year}-01-01`)
      .lt("start_date", monthEnd),
  ]);

  // 3. Index everything by user_id.
  const profileByUser = new Map(
    (profilesRes.data ?? []).map((p) => [p.id, p])
  );
  const attendanceByUser = new Map<string, typeof attendanceRes.data>();
  for (const log of attendanceRes.data ?? []) {
    const arr = attendanceByUser.get(log.user_id) ?? [];
    arr.push(log);
    attendanceByUser.set(log.user_id, arr);
  }
  const extraByUser = new Map<string, typeof extraWorkRes.data>();
  for (const ew of extraWorkRes.data ?? []) {
    const arr = extraByUser.get(ew.user_id) ?? [];
    arr.push(ew);
    extraByUser.set(ew.user_id, arr);
  }
  const kindsByName = new Map<string, ExtraWorkKindMeta>(
    (kindsRes.data ?? []).map((k) => [
      k.name,
      {
        formula_kind: k.formula_kind,
        fixed_rate_idr: Number(k.fixed_rate_idr),
        daily_multiplier: Number(k.daily_multiplier),
      },
    ])
  );
  const payslipByUser = new Map(
    (payslipsRes.data ?? []).map((p) => [p.user_id, p])
  );

  // 4. Wave 2 (parallel) — fetch overtime_requests + deliverables now
  //    that we have IDs from wave 1. Both run together so signature can
  //    be computed against COMPLETE inputs (no preliminary trick).
  const allLogIds = (attendanceRes.data ?? []).map((l) => l.id);
  const includesDelivIds = settingsList
    .filter((s) => {
      const b = s.calculation_basis;
      const includesDel = b === "deliverables" || b === "both";
      return includesDel && payslipByUser.has(s.user_id);
    })
    .map((s) => payslipByUser.get(s.user_id)!.id);

  // Izin sakit per karyawan, dan tanggal absen mereka sepanjang tahun (supaya hari
  // yang sudah punya absen tidak dikreditkan lagi dan kuota terhitung benar).
  const sickLeavesByUser = new Map<string, SickLeaveRange[]>();
  for (const l of (leaveRes.data ?? []) as { user_id: string; start_date: string; end_date: string }[]) {
    const arr = sickLeavesByUser.get(l.user_id) ?? [];
    arr.push({ start: l.start_date, end: l.end_date });
    sickLeavesByUser.set(l.user_id, arr);
  }
  const sickUserIds = [...sickLeavesByUser.keys()];

  const [otRes, delRes, sickAttRes] = await Promise.all([
    allLogIds.length > 0
      ? supabase
          .from("overtime_requests")
          .select("attendance_log_id, overtime_minutes, status")
          .in("attendance_log_id", allLogIds)
      : Promise.resolve({ data: [] as { attendance_log_id: string; overtime_minutes: number; status: string }[] }),
    includesDelivIds.length > 0
      ? supabase
          .from("payslip_deliverables")
          .select("*")
          .in("payslip_id", includesDelivIds)
      : Promise.resolve({ data: [] as PayslipDeliverable[] }),
    sickUserIds.length > 0
      ? supabase
          .from("attendance_logs")
          .select("user_id, date")
          .in("user_id", sickUserIds)
          .gte("date", `${year}-01-01`)
          .lt("date", monthEnd)
      : Promise.resolve({ data: [] as { user_id: string; date: string }[] }),
  ]);
  const sickAttendedByUser = new Map<string, string[]>();
  for (const a of sickAttRes.data ?? []) {
    const arr = sickAttendedByUser.get(a.user_id) ?? [];
    arr.push(a.date);
    sickAttendedByUser.set(a.user_id, arr);
  }
  const otReqsByLog = new Map<
    string,
    { attendance_log_id: string; overtime_minutes: number; status: string }[]
  >();
  for (const r of otRes.data ?? []) {
    const arr = otReqsByLog.get(r.attendance_log_id) ?? [];
    arr.push(r);
    otReqsByLog.set(r.attendance_log_id, arr);
  }
  const deliverablesByPayslip = new Map<string, PayslipDeliverable[]>();
  for (const d of (delRes.data ?? []) as PayslipDeliverable[]) {
    const arr = deliverablesByPayslip.get(d.payslip_id) ?? [];
    arr.push(d);
    deliverablesByPayslip.set(d.payslip_id, arr);
  }

  // 5. Per-employee compute with COMPLETE inputs.
  const cashflowMonth = (cashflowRes.data ?? []) as CashflowMonthRow[];

  // Cake bonus per position — computed ONCE for the month, only when a
  // cake-bonus role is actually in this batch (avoids the cashflow scan
  // otherwise). Looked up per user by profiles.position below.
  const anyCakeRole = settingsList.some((s) =>
    isCakeBonusPosition(profileByUser.get(s.user_id)?.position)
  );
  const cakeBonusByPosition = anyCakeRole
    ? await getCakeBonusDetailByPosition(month, year)
    : {};

  const finalUpserts: Record<string, unknown>[] = [];
  let cachedCount = 0;
  let skippedCount = 0;
  let errorCount = 0;

  for (const settings of settingsList) {
    const userId = settings.user_id;
    if (!activeIdSet.has(userId)) continue;
    const profile = profileByUser.get(userId) ?? {
      grace_period_min: null,
      nickname: null,
      full_name: null,
      position: null,
      work_start_time: null,
      work_end_time: null,
      break_enabled: false,
      break_windows: [],
      workdays: null,
    };
    const existing = payslipByUser.get(userId) ?? null;
    if (existing && existing.status === "finalized") {
      skippedCount++;
      continue;
    }
    const deliverables = existing
      ? (deliverablesByPayslip.get(existing.id) ?? [])
      : [];
    const userLogs = attendanceByUser.get(userId) ?? [];
    const userOT = userLogs.flatMap((l) => otReqsByLog.get(l.id) ?? []);

    const inputs: CalcInputs = {
      userId,
      month,
      year,
      settings,
      profile: {
        grace_period_min: profile.grace_period_min ?? null,
        nickname: profile.nickname ?? null,
        full_name: profile.full_name ?? null,
        work_start_time: profile.work_start_time ?? null,
        work_end_time: profile.work_end_time ?? null,
        break_enabled: profile.break_enabled ?? false,
        break_windows: profile.break_windows ?? [],
        workdays: profile.workdays ?? null,
      },
      sickLeaves: sickLeavesByUser.get(userId),
      sickAttendedDates: sickAttendedByUser.get(userId),
      attendanceLogs: userLogs,
      overtimeRequests: userOT,
      extraWorkLogs: extraByUser.get(userId) ?? [],
      kindsByName,
      existing,
      deliverables,
      cashflowMonth,
      pair: buildPairInfo(
        settings,
        settings.expected_pair_user_id
          ? settingsByUser.get(settings.expected_pair_user_id)
          : null,
        month,
        year
      ),
      cakeBonus: cakeBonusByPosition[profile.position ?? ""]?.amount ?? 0,
      cakeBonusNote: cakeBonusByPosition[profile.position ?? ""]?.note,
      positionBonus: positionBonusFor(profile.position),
    };
    const sig = computeInputsSignature(inputs);
    if (
      !force &&
      existing &&
      existing.inputs_signature &&
      existing.inputs_signature === sig
    ) {
      cachedCount++;
      continue;
    }

    try {
      const { fields } = computePayslipFromInputs(inputs);
      finalUpserts.push({
        user_id: userId,
        month,
        year,
        ...(existing ? { id: existing.id } : {}),
        ...fields,
        inputs_signature: sig,
      });
    } catch (e) {
      console.error("computePayslipFromInputs failed for", userId, e);
      errorCount++;
    }
  }

  // 8. Single batch upsert. Cast to satisfy the strict generated type —
  //    the Insert shape has `month/year` required which are present in
  //    every row we built.
  if (finalUpserts.length > 0) {
    const rows = finalUpserts as unknown as Database["public"]["Tables"]["payslips"]["Insert"][];
    // `defaultToNull: false` (Prefer: missing=default) WAJIB di sini.
    //
    // Baris payslip BARU sengaja tidak membawa `id` supaya default kolom
    // gen_random_uuid() yang mengisinya, sedangkan baris LAMA membawa
    // `id` hasil lookup. Key set-nya jadi berbeda dalam satu array — dan
    // pada bulk insert PostgREST menyatukan kolom lalu mengisi yang
    // hilang dengan NULL EKSPLISIT, yang menimpa default kolom. Hasilnya
    // 23502 "null value in column id violates not-null constraint",
    // padahal kolomnya jelas punya default.
    //
    // Jadi jalur cepat ini GAGAL setiap kali satu run mencampur payslip
    // baru dan lama — persis kasus paling lumrah. Fallback per-baris di
    // bawah menyelamatkan datanya, jadi tidak pernah ada yang hilang;
    // yang terjadi cuma N+1 round-trip diam-diam plus log yang terbaca
    // seperti kerusakan serius. Terpantau 2 Ags 2026.
    const { error: upsertErr } = await supabase
      .from("payslips")
      .upsert(rows, {
        onConflict: "user_id,month,year",
        defaultToNull: false,
      });
    if (upsertErr) {
      // Batch upsert is all-or-nothing: a single bad row (e.g. an
      // out-of-range/NaN numeric, or one row tripping a constraint) would
      // otherwise mark EVERY payslip in the run as failed ("N gagal") with
      // no way to tell which row is at fault. Fall back to per-row upserts
      // so the healthy rows still persist and only the genuinely-bad row(s)
      // are counted as errors — each logged with its user_id for triage.
      console.error(
        "bulkCalculatePayslips batch upsert failed, retrying per-row",
        upsertErr
      );
      for (const row of rows) {
        const { error: rowErr } = await supabase
          .from("payslips")
          .upsert([row], { onConflict: "user_id,month,year" });
        if (rowErr) {
          console.error(
            "payslip upsert failed for user",
            (row as { user_id?: string }).user_id,
            rowErr
          );
          errorCount++;
        }
      }
    }
  }
  revalidatePath("/admin/payslips");
  revalidatePath("/admin/payslips/variables");
  return {
    calculatedCount: Math.max(0, finalUpserts.length - errorCount),
    cachedCount,
    skippedCount,
    errorCount,
  };
}

/**
 * Bulk-finalize semua payslip draft di (month, year). Reopen tetap
 * per-row via existing `reopenPayslip(payslipId)` — tidak ada pair
 * bulk-reopen karena reopening 20+ payslip sekaligus jarang di-do
 * oleh sengaja (lebih sering admin reopen 1-2 untuk koreksi).
 */
/** Batas bawah/atas rentang tanggal yang mencakup SEMUA bulan slip yang
 *  sedang diperiksa — supaya log extra work cukup diambil sekali, lalu
 *  dipilah per slip di memori. */
function extraWorkRangeStart(
  slips: Array<{ month: number; year: number }>
): string {
  const min = slips.reduce(
    (acc, s) => (s.year * 12 + s.month < acc.year * 12 + acc.month ? s : acc),
    slips[0]
  );
  return `${min.year}-${String(min.month).padStart(2, "0")}-01`;
}

function extraWorkRangeEnd(
  slips: Array<{ month: number; year: number }>
): string {
  const max = slips.reduce(
    (acc, s) => (s.year * 12 + s.month > acc.year * 12 + acc.month ? s : acc),
    slips[0]
  );
  // Eksklusif: awal bulan BERIKUTNYA.
  const y = max.month === 12 ? max.year + 1 : max.year;
  const m = max.month === 12 ? 1 : max.month + 1;
  return `${y}-${String(m).padStart(2, "0")}-01`;
}

/**
 * Kumpulkan prasyarat finalisasi untuk sekumpulan slip.
 *
 * Dipakai KEDUA jalur finalisasi (satuan + massal) supaya definisi
 * "belum lengkap" tidak pernah bercabang. Query-nya dibatasi pada
 * `payslipIds` yang diminta, jadi jalur satuan tetap murah.
 */
async function collectFinalizeBlockers(
  supabase: Awaited<ReturnType<typeof createClient>>,
  payslipIds: string[]
): Promise<FinalizeBlocker[]> {
  if (payslipIds.length === 0) return [];

  const { data: slips } = await supabase
    .from("payslips")
    .select("id, user_id, month, year, breakdown_json")
    .in("id", payslipIds);
  if (!slips || slips.length === 0) return [];

  const userIds = [...new Set(slips.map((s) => s.user_id))];
  const [settingsRes, delivRes, profilesRes, logsRes, kindsRes] =
    await Promise.all([
    supabase
      .from("payslip_settings")
      .select("user_id, calculation_basis")
      .in("user_id", userIds),
    // Ambil payslip_id-nya saja lalu hitung di memori — `count` per grup
    // tidak tersedia lewat PostgREST tanpa RPC, dan jumlah barisnya kecil
    // (beberapa deliverable per slip).
    supabase
      .from("payslip_deliverables")
      .select("payslip_id")
      .in("payslip_id", payslipIds),
    supabase.from("profiles").select("id, full_name").in("id", userIds),
    // Sumber tarif extra work. Dibaca terpisah dari `breakdown_json`
    // supaya bisa dibedakan "tarif belum diisi" vs "sudah diisi tapi
    // slipnya belum di-Recalc" — dua hal yang di breakdown sama-sama
    // muncul sebagai pay = 0.
    supabase
      .from("extra_work_logs")
      .select(
        "user_id, date, kind, formula_override, custom_rate_idr, multiplier_override"
      )
      .in("user_id", userIds)
      .gte("date", extraWorkRangeStart(slips))
      .lt("date", extraWorkRangeEnd(slips)),
    supabase
      .from("extra_work_kinds")
      .select("name, formula_kind, fixed_rate_idr"),
  ]);

  const kindByName = new Map(
    (kindsRes.data ?? []).map((k) => [k.name, k])
  );
  // (user, "YYYY-MM") → tanggal yang tarifnya sudah terkonfigurasi.
  const pricedByUserMonth = new Map<string, string[]>();
  for (const log of logsRes.data ?? []) {
    if (!hasConfiguredExtraWorkRate(log, kindByName.get(log.kind))) continue;
    const key = `${log.user_id}|${(log.date as string).slice(0, 7)}`;
    const arr = pricedByUserMonth.get(key);
    if (arr) arr.push(log.date as string);
    else pricedByUserMonth.set(key, [log.date as string]);
  }

  const basisByUser = new Map(
    (settingsRes.data ?? []).map((s) => [s.user_id, s.calculation_basis])
  );
  const nameById = new Map(
    (profilesRes.data ?? []).map((p) => [p.id, p.full_name ?? "(tanpa nama)"])
  );
  const delivCount = new Map<string, number>();
  for (const d of delivRes.data ?? []) {
    delivCount.set(d.payslip_id, (delivCount.get(d.payslip_id) ?? 0) + 1);
  }

  return findFinalizeBlockers(
    slips.map((s) => {
      const bd = (s.breakdown_json ?? null) as PayslipBreakdown | null;
      return {
        payslipId: s.id,
        userId: s.user_id,
        name: nameById.get(s.user_id) ?? "(tanpa nama)",
        calculationBasis: basisByUser.get(s.user_id) ?? null,
        deliverableCount: delivCount.get(s.id) ?? 0,
        extraWorkDays: bd?.extra_work_days ?? [],
        extraWorkPricedDates:
          pricedByUserMonth.get(
            `${s.user_id}|${s.year}-${String(s.month).padStart(2, "0")}`
          ) ?? [],
      };
    })
  );
}

export async function bulkFinalizePayslipsForMonth(
  month: number,
  year: number
): Promise<{ finalizedCount: number; error?: string }> {
  const role = await getCurrentRole();
  adminGuard(role);

  const supabase = await createClient();

  // Periksa SEBELUM menulis. Kalau ada satu saja yang belum lengkap,
  // tidak ada yang difinalisasi — finalisasi massal harus all-or-nothing
  // supaya admin tidak perlu menebak siapa yang sudah terlanjur terbit.
  const { data: drafts, error: draftsErr } = await supabase
    .from("payslips")
    .select("id, user_id, net_total, payment_status, month, year")
    .eq("month", month)
    .eq("year", year)
    .eq("status", "draft");
  if (draftsErr) return { finalizedCount: 0, error: draftsErr.message };

  // Hanya karyawan yang tampil di daftar penggajian. Sisa draft Rp0 milik yang
  // sudah resign atau dikecualikan tidak boleh menahan, apalagi ikut terbit.
  const { data: payrollProfiles, error: profilesErr } = await supabase
    .from("profiles")
    .select("id, is_active, resigned_at")
    .eq("payslip_excluded", false)
    .neq("role", "investor")
    .in("id", (drafts ?? []).map((d) => d.user_id));
  if (profilesErr) return { finalizedCount: 0, error: profilesErr.message };
  const inPayroll = new Map((payrollProfiles ?? []).map((p) => [p.id, p]));
  const ids = (drafts ?? [])
    .filter((d) => {
      const p = inPayroll.get(d.user_id);
      return !!p && (p.is_active || resignedSlipStays(d, p.resigned_at));
    })
    .map((d) => d.id);
  if (ids.length === 0) return { finalizedCount: 0 };

  const blockers = await collectFinalizeBlockers(supabase, ids);
  if (blockers.length > 0) {
    return { finalizedCount: 0, error: describeFinalizeBlockers(blockers) };
  }

  const { data, error } = await supabase
    .from("payslips")
    .update({ status: "finalized", updated_at: new Date().toISOString() })
    .in("id", ids)
    .eq("status", "draft")
    .select("id, user_id");
  if (error) return { finalizedCount: 0, error: error.message };

  // Notify every employee whose payslip just went from draft → finalized.
  await Promise.all(
    (data ?? []).map((row) =>
      notifyPayslipFinalized(row.user_id, month, year)
    )
  );

  revalidatePath("/admin/payslips");
  revalidatePath("/admin/payslips/variables");
  return { finalizedCount: (data ?? []).length };
}

// ---------------------------------------------------------------------------
// Payslip Calculation
// ---------------------------------------------------------------------------

export async function calculatePayslip(
  userId: string,
  month: number,
  year: number,
  opts: { force?: boolean } = {}
) {
  const role = await getCurrentRole();
  adminGuard(role);
  const force = opts.force === true;

  const supabase = await createClient();
  const monthStart = `${year}-${String(month).padStart(2, "0")}-01`;
  const monthEnd =
    month === 12
      ? `${year + 1}-01-01`
      : `${year}-${String(month + 1).padStart(2, "0")}-01`;

  // Parallel-fetch all inputs in one wave (settings is the gate; if
  // missing/draft we bail before doing anything else).
  const [
    settingsRes,
    profileRes,
    attendanceRes,
    extraWorkRes,
    kindsRes,
    existingRes,
    cashflowRes,
    leaveRes,
    sickAttRes,
  ] = await Promise.all([
    supabase
      .from("payslip_settings")
      .select("*")
      .eq("user_id", userId)
      .single(),
    supabase
      .from("profiles")
      .select("grace_period_min, nickname, full_name, position, work_start_time, work_end_time, break_enabled, break_windows, workdays")
      .eq("id", userId)
      .single(),
    supabase
      .from("attendance_logs")
      .select(
        "id, date, checked_in_at, checked_out_at, overtime_minutes, overtime_status, late_minutes, status, is_overtime, total_break_minutes, late_proof_admin_note, late_proof_reason"
      )
      .eq("user_id", userId)
      .gte("date", monthStart)
      .lt("date", monthEnd),
    supabase
      .from("extra_work_logs")
      .select(
        "id, date, kind, notes, formula_override, custom_rate_idr, multiplier_override"
      )
      .eq("user_id", userId)
      .gte("date", monthStart)
      .lt("date", monthEnd),
    supabase
      .from("extra_work_kinds")
      .select("name, formula_kind, fixed_rate_idr, daily_multiplier"),
    supabase
      .from("payslips")
      .select("*")
      .eq("user_id", userId)
      .eq("month", month)
      .eq("year", year)
      .maybeSingle(),
    supabase
      .from("cashflow_transactions")
      .select("debit, description, notes, transaction_date")
      .gte("transaction_date", monthStart)
      .lt("transaction_date", monthEnd)
      .gt("debit", 0)
      .or("description.ilike.%pinjem%,notes.ilike.%pinjem%"),
    // Izin sakit disetujui yang bertanggal sejak 1 Januari (kuota berbayar per tahun)
    // dan tanggal absen tahun ini, supaya hari yang sudah punya absen tidak dobel.
    supabase
      .from("leave_requests")
      .select("start_date, end_date")
      .eq("user_id", userId)
      .eq("kind", "sakit")
      .eq("status", "approved")
      .not("start_date", "is", null)
      .gte("end_date", `${year}-01-01`)
      .lt("start_date", monthEnd),
    supabase
      .from("attendance_logs")
      .select("date")
      .eq("user_id", userId)
      .gte("date", `${year}-01-01`)
      .lt("date", monthEnd),
  ]);

  const settings = settingsRes.data as PayslipSettings | null;
  if (!settings) return { error: "Payslip settings not found for this employee." };
  if (!settings.is_finalized) return { error: "Payslip settings must be finalized before calculating." };

  // Paired-alternating mode needs the partner's weekday pattern to know which
  // days are shared. Fetched only when this employee is actually paired.
  let pair: PairInfo = null;
  if (
    settings.expected_days_mode === "paired_alternating" &&
    settings.expected_pair_user_id
  ) {
    const { data: partnerSettings } = await supabase
      .from("payslip_settings")
      .select("expected_weekdays")
      .eq("user_id", settings.expected_pair_user_id)
      .maybeSingle();
    pair = buildPairInfo(settings, partnerSettings, month, year);
  }
  const existing = existingRes.data;
  if (existing && existing.status === "finalized") {
    return { error: "This payslip is already finalized. Reopen it first to recalculate." };
  }

  // Deliverables only fetched when needed AND when an existing payslip
  // exists to attach them to.
  const basis = settings.calculation_basis as
    | "presence"
    | "deliverables"
    | "both"
    | "fixed";
  const includesDeliverables = basis === "deliverables" || basis === "both";
  let deliverables: Pick<
    PayslipDeliverable,
    "target" | "realization" | "weight_pct"
  >[] = [];
  if (includesDeliverables && existing) {
    const { data } = await supabase
      .from("payslip_deliverables")
      .select("target, realization, weight_pct")
      .eq("payslip_id", existing.id);
    deliverables = data ?? [];
  }

  // Overtime requests only when attendance is in play.
  const includesAttendance = basis === "presence" || basis === "both";
  const logs = attendanceRes.data ?? [];
  let overtimeRequests: Pick<
    OvertimeRequest,
    "attendance_log_id" | "overtime_minutes" | "status"
  >[] = [];
  if (includesAttendance && logs.length > 0) {
    const { data } = await supabase
      .from("overtime_requests")
      .select("attendance_log_id, overtime_minutes, status")
      .in(
        "attendance_log_id",
        logs.map((l) => l.id)
      );
    overtimeRequests = data ?? [];
  }

  const kindsByName = new Map<string, ExtraWorkKindMeta>(
    (kindsRes.data ?? []).map((k) => [
      k.name,
      {
        formula_kind: k.formula_kind,
        fixed_rate_idr: Number(k.fixed_rate_idr),
        daily_multiplier: Number(k.daily_multiplier),
      },
    ])
  );

  const inputs: CalcInputs = {
    userId,
    month,
    year,
    settings,
    profile: {
      grace_period_min: profileRes.data?.grace_period_min ?? null,
      nickname: profileRes.data?.nickname ?? null,
      full_name: profileRes.data?.full_name ?? null,
      work_start_time: profileRes.data?.work_start_time ?? null,
      work_end_time: profileRes.data?.work_end_time ?? null,
      break_enabled: profileRes.data?.break_enabled ?? false,
      break_windows: profileRes.data?.break_windows ?? [],
      workdays: profileRes.data?.workdays ?? null,
    },
    sickLeaves: ((leaveRes.data ?? []) as { start_date: string; end_date: string }[]).map((l) => ({
      start: l.start_date,
      end: l.end_date,
    })),
    sickAttendedDates: (sickAttRes.data ?? []).map((a) => a.date),
    attendanceLogs: logs,
    overtimeRequests,
    extraWorkLogs: extraWorkRes.data ?? [],
    kindsByName,
    existing,
    deliverables,
    cashflowMonth: (cashflowRes.data ?? []) as CashflowMonthRow[],
    pair,
    ...(isCakeBonusPosition(profileRes.data?.position)
      ? await (async () => {
          const detail = (await getCakeBonusDetailByPosition(month, year))[
            profileRes.data?.position ?? ""
          ];
          return { cakeBonus: detail?.amount ?? 0, cakeBonusNote: detail?.note };
        })()
      : { cakeBonus: 0 }),
    positionBonus: positionBonusFor(profileRes.data?.position),
  };

  // Skip-if-clean: if signature matches existing, no work needed.
  const sig = computeInputsSignature(inputs);
  if (
    !force &&
    existing &&
    existing.inputs_signature &&
    existing.inputs_signature === sig
  ) {
    return { cached: true as const };
  }

  const { fields } = computePayslipFromInputs(inputs);

  if (existing) {
    // `.eq("status", "draft")`: slip bisa difinalisasi admin lain di antara
    // baca `existing` di atas dan tulisan ini — jangan timpa angka slip
    // yang sudah terbit (docs/STATE_MACHINES.md SM-4).
    const { data: written, error } = await supabase
      .from("payslips")
      .update({ ...fields, inputs_signature: sig })
      .eq("id", existing.id)
      .eq("status", "draft")
      .select("id");
    if (error) return { error: error.message };
    if (!written || written.length === 0) {
      return { error: "This payslip is already finalized. Reopen it first to recalculate." };
    }
  } else {
    const { error } = await supabase
      .from("payslips")
      .insert({ user_id: userId, month, year, ...fields, inputs_signature: sig });
    if (error) return { error: error.message };
  }

  revalidatePath("/admin/payslips");
  return {};
}

// ---------------------------------------------------------------------------
// Deliverables CRUD (admin only)
// ---------------------------------------------------------------------------

export async function getPayslipDeliverables(payslipId: string) {
  const supabase = await createClient();
  const { data } = await supabase
    .from("payslip_deliverables")
    .select("*")
    .eq("payslip_id", payslipId)
    .order("sort_order", { ascending: true })
    .order("created_at", { ascending: true });
  return data ?? [];
}

/**
 * Replace the full deliverables list for a payslip. Recalculates the
 * payslip totals afterwards so UI stays in sync.
 */
export async function saveDeliverables(
  payslipId: string,
  rows: Array<{ id?: string; name: string; target: number; realization: number; weight_pct: number }>
): Promise<{ error?: string }> {
  const role = await getCurrentRole();
  adminGuard(role);

  const supabase = await createClient();

  const { data: payslip } = await supabase
    .from("payslips")
    .select("id, user_id, month, year, status")
    .eq("id", payslipId)
    .single();

  if (!payslip) return { error: "Payslip not found." };
  if (payslip.status === "finalized") return { error: "Reopen the payslip before editing deliverables." };

  // Validate
  for (const r of rows) {
    if (!r.name.trim()) return { error: "Each deliverable needs a name." };
    if (r.target < 0 || r.realization < 0 || r.weight_pct < 0) {
      return { error: "Target, realization, and weight cannot be negative." };
    }
  }

  // Wipe and re-insert (simpler than diffing). sort_order preserved by array index.
  const { error: delErr } = await supabase
    .from("payslip_deliverables")
    .delete()
    .eq("payslip_id", payslipId);
  if (delErr) return { error: delErr.message };

  if (rows.length > 0) {
    const { error: insErr } = await supabase.from("payslip_deliverables").insert(
      rows.map((r, i) => ({
        payslip_id: payslipId,
        name: r.name.trim(),
        target: r.target,
        realization: r.realization,
        weight_pct: r.weight_pct,
        sort_order: i,
      }))
    );
    if (insErr) return { error: insErr.message };
  }

  // Recalc the payslip so totals reflect new deliverables
  const recalc = await calculatePayslip(payslip.user_id, payslip.month, payslip.year);
  if (recalc.error) return recalc;

  revalidatePath("/admin/payslips");
  return {};
}

// ---------------------------------------------------------------------------
// Manual Entries + Finalize
// ---------------------------------------------------------------------------

export async function updatePayslipManualEntries(
  payslipId: string,
  fields: {
    monthly_bonus?: number;
    monthly_bonus_note?: string | null;
    debt_deduction?: number;
    other_penalty?: number;
    other_penalty_note?: string | null;
  }
) {
  const role = await getCurrentRole();
  adminGuard(role);

  const supabase = await createClient();

  // Get existing to recalculate net
  const { data: existing } = await supabase
    .from("payslips")
    .select("*")
    .eq("id", payslipId)
    .single();

  if (!existing) return { error: "Payslip not found." };
  if (existing.status === "finalized") return { error: "Cannot edit a finalized payslip." };

  // `fields.debt_deduction` from UI is the MANUAL portion only.
  // Total = auto (preserved) + manual (this update).
  const newManualDebt =
    fields.debt_deduction ?? Number(existing.debt_deduction_manual ?? 0);
  const autoDebt = Number(existing.debt_deduction_auto ?? 0);
  const totalDebt = autoDebt + newManualDebt;

  const merged = {
    monthly_bonus: fields.monthly_bonus ?? Number(existing.monthly_bonus),
    debt_deduction: totalDebt,
    other_penalty: fields.other_penalty ?? Number(existing.other_penalty),
  };

  // Need settings to know basis + weights
  const { data: settings } = await supabase
    .from("payslip_settings")
    .select("calculation_basis, attendance_weight_pct, deliverables_weight_pct")
    .eq("user_id", existing.user_id)
    .single();

  const netTotal = computeNetTotal(
    (settings?.calculation_basis ?? "presence") as
      | "presence"
      | "deliverables"
      | "both"
      | "fixed"
      | "daily",
    Number(settings?.attendance_weight_pct ?? 100),
    Number(settings?.deliverables_weight_pct ?? 0),
    {
      prorated_salary: Number(existing.prorated_salary),
      bonus_day_pay: Number(existing.bonus_day_pay ?? 0),
      overtime_pay: Number(existing.overtime_pay),
      late_penalty: Number(existing.late_penalty),
      deliverables_pay: Number(existing.deliverables_pay),
      // Preserve previously-calculated extra-work pay across manual
      // updates — only `calculatePayslip` recomputes it from the logs.
      extra_work_pay: Number(existing.extra_work_pay ?? 0),
      base_salary: Number(existing.base_salary ?? 0),
      // Cake bonus is auto-computed at generation; preserve it across
      // manual edits to other fields (don't zero it out here).
      cake_bonus: Number(existing.cake_bonus ?? 0),
      ...merged,
    }
  );

  const { data: written, error } = await supabase
    .from("payslips")
    .update({
      ...fields,
      debt_deduction: totalDebt,
      debt_deduction_manual: newManualDebt,
      net_total: netTotal,
      updated_at: new Date().toISOString(),
    })
    .eq("id", payslipId)
    .eq("status", "draft")
    .select("id");

  if (error) return { error: error.message };
  if (!written || written.length === 0) return { error: "Cannot edit a finalized payslip." };

  revalidatePath("/admin/payslips");
  return {};
}

export async function finalizePayslip(payslipId: string) {
  const role = await getCurrentRole();
  adminGuard(role);

  const supabase = await createClient();

  // Prasyarat kelengkapan data — lihat `finalize-guard.ts`. Ditaruh di
  // action, bukan cuma di UI, karena tombolnya bisa dilewati (bulk,
  // re-finalize, atau pemanggilan langsung).
  const blockers = await collectFinalizeBlockers(supabase, [payslipId]);
  if (blockers.length > 0) {
    return { error: blockers[0].reasons.join(" ") };
  }

  // Re-finalize: reset employee_response to 'pending' so admin gets a
  // fresh ack signal on every cycle. Payment status is intentionally
  // NOT reset — real money already moved.
  // `.eq("status", "draft")`: "siklus" = buka ulang lalu finalisasi lagi.
  // Memanggil finalisasi pada slip yang SUDAH final (klik ganda, dua admin)
  // dulu menghapus konfirmasi/sanggahan karyawan dan mengirim push dobel.
  const { data: updated, error } = await supabase
    .from("payslips")
    .update({
      status: "finalized",
      employee_response: "pending",
      employee_response_message: null,
      employee_response_at: null,
      admin_issue_reply: null,
      admin_issue_reply_at: null,
      updated_at: new Date().toISOString(),
    })
    .eq("id", payslipId)
    .eq("status", "draft")
    .select("user_id, month, year")
    .maybeSingle();

  if (error) return { error: error.message };
  if (!updated) return { error: "Slip ini sudah final atau tidak ditemukan." };

  await notifyPayslipFinalized(updated.user_id, updated.month, updated.year);

  revalidatePath("/admin/payslips");
  return {};
}

// ---------------------------------------------------------------------------
// Employee response + admin payment tracking
// ---------------------------------------------------------------------------

export type EmployeeResponseKind = "pending" | "acknowledged" | "issue";

/** Employee acks a finalized payslip or reports an issue. */
export async function submitPayslipResponse(
  payslipId: string,
  kind: EmployeeResponseKind,
  message?: string
): Promise<{ ok: true } | { error: string }> {
  const user = await getCurrentUser();
  if (!user) return { error: "Not authenticated" };
  const supabase = await createClient();

  // Verify ownership + finalized state. RLS also enforces this; this
  // gives a friendlier error than a generic Postgres reject.
  const { data: payslip } = await supabase
    .from("payslips")
    .select("user_id, status, month, year")
    .eq("id", payslipId)
    .maybeSingle();
  if (!payslip) return { error: "Payslip not found" };
  if (payslip.user_id !== user.id) return { error: "Not your payslip" };
  if (payslip.status !== "finalized")
    return { error: "Only finalized payslips can be responded to" };

  // Konfirmasi dikunci selama masih ada hari lupa check-out di periode slip
  // (hanya untuk basis gaji yang memakai kehadiran). Sanggah/reset tetap
  // boleh — itu jalan keluar karyawan. Aturan sama dengan UI.
  if (kind === "acknowledged") {
    const { data: s } = await supabase
      .from("payslip_settings")
      .select("calculation_basis")
      .eq("user_id", payslip.user_id)
      .maybeSingle();
    if (attendanceAffectsPay(s?.calculation_basis)) {
      const missing = (
        await getIncompleteAttendanceByPeriod(payslip.user_id)
      )[`${payslip.year}-${String(payslip.month).padStart(2, "0")}`];
      if (missing && missing.length > 0) {
        return {
          error:
            `Ada ${missing.length} hari lupa check-out (${missing
              .map(shortDayLabel)
              .join(", ")}) yang belum dihitung. Konfirmasi dikunci — ` +
            `pakai "Sanggah" untuk lapor ke admin.`,
        };
      }
    }
  }

  const trimmed = (message ?? "").trim();
  if (kind === "issue" && !trimmed)
    return { error: "Tulis detail masalahnya dulu" };

  // `.eq("status", "finalized")`: admin bisa membuka ulang slip di antara
  // pemeriksaan di atas dan tulisan ini; konfirmasi atas angka yang sedang
  // direvisi tidak boleh tercatat.
  const { data: written, error } = await supabase
    .from("payslips")
    .update({
      employee_response: kind,
      employee_response_message: kind === "issue" ? trimmed : null,
      employee_response_at: kind === "pending" ? null : new Date().toISOString(),
    })
    .eq("id", payslipId)
    .eq("status", "finalized")
    .select("id");
  if (error) return { error: error.message };
  if (!written || written.length === 0)
    return { error: "Only finalized payslips can be responded to" };

  // Sanggahan baru -> beri tahu admin lewat push (best-effort, tidak menggagalkan aksi).
  if (kind === "issue") {
    try {
      const { data: prof } = await supabase
        .from("profiles")
        .select("full_name, nickname")
        .eq("id", user.id)
        .maybeSingle();
      const who = prof?.nickname?.trim() || prof?.full_name?.trim() || "Karyawan";
      const monthName = ID_MONTHS[payslip.month - 1] ?? String(payslip.month);
      await sendPushToAdmins({
        title: `${who} menyanggah slip gaji`,
        body: `${monthName} ${payslip.year}: ${trimmed.slice(0, 120)}`,
        url: `/admin/payslips/variables?view=payments&month=${payslip.month}&year=${payslip.year}`,
      });
    } catch (err) {
      console.error("[payslip] push admin sanggahan failed:", err);
    }
  }

  revalidatePath("/payslips");
  revalidatePath("/admin/payslips/variables");
  revalidatePath("/admin");
  return { ok: true };
}

/**
 * Admin menutup sanggahan slip gaji tanpa harus membuka & finalisasi ulang (mis. slip sudah benar). Respon karyawan
 * kembali 'pending' supaya mereka bisa konfirmasi lagi; pesan sanggahan diarsipkan trigger ke riwayat (alasan
 * 'answered' + balasan admin), sedangkan balasan terakhir tetap di slip supaya karyawan bisa membacanya.
 */
export async function answerPayslipIssue(
  payslipId: string,
  reply?: string
): Promise<{ ok: true } | { error: string }> {
  const role = await getCurrentRole();
  if (role !== "admin") return { error: "Forbidden" };
  const supabase = await createClient();

  const trimmed = (reply ?? "").trim();
  const { data, error } = await supabase
    .from("payslips")
    .update({
      employee_response: "pending",
      employee_response_message: null,
      employee_response_at: null,
      admin_issue_reply: trimmed || null,
      admin_issue_reply_at: new Date().toISOString(),
    })
    .eq("id", payslipId)
    .eq("employee_response", "issue")
    .select("user_id, month, year")
    .maybeSingle();
  if (error) return { error: error.message };
  if (!data) return { error: "Sanggahan sudah ditutup atau slip tidak ditemukan." };

  try {
    const monthName = ID_MONTHS[data.month - 1] ?? String(data.month);
    await sendPushToUser(data.user_id, {
      title: "Sanggahan slip gaji ditanggapi",
      body: trimmed
        ? `Slip ${monthName} ${data.year}: ${trimmed.slice(0, 120)}`
        : `Slip gaji ${monthName} ${data.year} sudah ditinjau admin. Ketuk untuk melihat.`,
      url: "/payslips",
    });
  } catch (err) {
    console.error("[payslip] push tanggapan sanggahan failed:", err);
  }

  revalidatePath("/payslips");
  revalidatePath("/admin/payslips/variables");
  revalidatePath("/admin");
  return { ok: true };
}

export async function markPayslipPaid(
  payslipId: string,
  paid: boolean,
  note?: string,
  opts?: { notifyWa?: boolean }
): Promise<{ ok: true; waSent?: boolean } | { error: string }> {
  const role = await getCurrentRole();
  if (role !== "admin") return { error: "Forbidden" };
  const supabase = await createClient();
  const query = supabase
    .from("payslips")
    .update({
      payment_status: paid ? "paid" : "unpaid",
      payment_at: paid ? new Date().toISOString() : null,
      payment_note: note?.trim() ? note.trim() : null,
    })
    .eq("id", payslipId);
  // Hanya slip final yang boleh ditandai lunas: angka slip draft masih bisa
  // berubah, jadi "lunas" atasnya tidak berarti apa-apa. Membatalkan tanda
  // lunas tetap boleh di status apa pun (koreksi salah klik).
  const { data: written, error } = await (paid ? query.eq("status", "finalized") : query).select("id");
  if (error) return { error: error.message };
  if (!written || written.length === 0)
    return { error: "Slip belum final (atau dibuka ulang) — finalisasi dulu sebelum ditandai lunas." };
  // Kirim WA hanya saat menandai LUNAS (bukan saat membatalkan) & diminta.
  let waSent = false;
  if (paid && opts?.notifyWa) waSent = await notifyPayslipPaid(payslipId);
  revalidatePath("/admin/payslips/variables");
  revalidatePath("/payslips");
  return { ok: true, waSent };
}

export async function bulkMarkPayslipsPaid(
  payslipIds: string[],
  opts?: { notifyWa?: boolean }
): Promise<{ paidCount: number; waSent?: number; error?: string }> {
  const role = await getCurrentRole();
  if (role !== "admin") return { paidCount: 0, error: "Forbidden" };
  if (payslipIds.length === 0) return { paidCount: 0 };
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("payslips")
    .update({ payment_status: "paid", payment_at: new Date().toISOString() })
    .in("id", payslipIds)
    .eq("payment_status", "unpaid")
    .eq("status", "finalized")
    .select("id");
  if (error) return { paidCount: 0, error: error.message };
  const newlyPaid = (data ?? []).map((r) => r.id);
  let waSent = 0;
  if (opts?.notifyWa && newlyPaid.length > 0) {
    const results = await Promise.all(newlyPaid.map((id) => notifyPayslipPaid(id)));
    waSent = results.filter(Boolean).length;
  }
  revalidatePath("/admin/payslips/variables");
  revalidatePath("/payslips");
  return { paidCount: newlyPaid.length, waSent };
}

export async function setPayslipPaymentNote(
  payslipId: string,
  note: string
): Promise<{ ok: true } | { error: string }> {
  const role = await getCurrentRole();
  if (role !== "admin") return { error: "Forbidden" };
  const supabase = await createClient();
  const { error } = await supabase
    .from("payslips")
    .update({ payment_note: note.trim() || null })
    .eq("id", payslipId);
  if (error) return { error: error.message };
  revalidatePath("/admin/payslips/variables");
  return { ok: true };
}

/**
 * Reopen a finalized payslip so admin can recalculate and revise it.
 * Moves status back to 'draft'. Employee will no longer see it in their
 * finalized history until it's finalized again.
 *
 * Double-verification: when the employee has already acknowledged
 * (`employee_response = 'acknowledged'`), reopening would invalidate
 * their confirmation. The action returns `{ requiresConfirm: true }`
 * unless the caller passes `confirm: true`, prompting the UI to ask
 * the admin a second time.
 */
export async function reopenPayslip(
  payslipId: string,
  opts: { confirm?: boolean } = {}
): Promise<
  | { ok?: true; requiresConfirm?: boolean; employeeResponseAt?: string | null }
  | { error: string }
> {
  const role = await getCurrentRole();
  adminGuard(role);

  const supabase = await createClient();
  const { data: existing } = await supabase
    .from("payslips")
    .select("employee_response, employee_response_at")
    .eq("id", payslipId)
    .maybeSingle();
  if (!existing) return { error: "Payslip not found" };

  if (existing.employee_response === "acknowledged" && !opts.confirm) {
    return {
      requiresConfirm: true,
      employeeResponseAt: existing.employee_response_at,
    };
  }

  const { error } = await supabase
    .from("payslips")
    .update({ status: "draft", updated_at: new Date().toISOString() })
    .eq("id", payslipId);
  if (error) return { error: error.message };

  revalidatePath("/admin/payslips");
  revalidatePath("/payslips");
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

export async function getPayslip(userId: string, month: number, year: number) {
  const supabase = await createClient();
  const { data } = await supabase
    .from("payslips")
    .select("*")
    .eq("user_id", userId)
    .eq("month", month)
    .eq("year", year)
    .maybeSingle();
  return data;
}

export async function getEmployeePayslips(userId: string) {
  const user = await getCurrentUser();
  if (!user) return [];

  const supabase = await createClient();
  const { data } = await supabase
    .from("payslips")
    .select("*")
    .eq("user_id", userId)
    .eq("status", "finalized")
    .order("year", { ascending: false })
    .order("month", { ascending: false });

  return data ?? [];
}

/**
 * Tanggal absen yang check-in-nya ada tapi check-out-nya TIDAK, dikelompokkan
 * per periode "YYYY-MM".
 *
 * KENAPA INI PENTING BAGI KARYAWAN. `calculateFromAttendance` menyaring
 * `logs.filter((l) => l.checked_out_at)` — hari tanpa check-out tidak
 * dihitung sebagai hari kerja sama sekali. Dampaknya langsung ke gaji
 * lewat prorata (hari hadir ÷ kuota), tapi di slip hari itu cuma
 * "hilang": tidak ada baris, tidak ada tanda, tidak ada penjelasan.
 *
 * Kasus nyata yang memicu ini: seorang karyawan terbaca 17 hari padahal
 * absennya 18 — satu hari lupa tap pulang. Tanpa petunjuk apa pun,
 * satu-satunya cara menemukannya adalah membandingkan manual dengan
 * catatan absen.
 *
 * Hari BERJALAN sengaja dikecualikan: karyawan yang sedang bekerja hari
 * ini memang belum check-out, dan menandainya sebagai masalah cuma
 * kebisingan.
 */
export async function getIncompleteAttendanceByPeriod(
  userId: string
): Promise<Record<string, string[]>> {
  const user = await getCurrentUser();
  if (!user) return {};

  const supabase = await createClient();
  const { data } = await supabase
    .from("attendance_logs")
    .select("date")
    .eq("user_id", userId)
    .not("checked_in_at", "is", null)
    .is("checked_out_at", null)
    .order("date");

  const today = jakartaDateString(new Date());
  const out: Record<string, string[]> = {};
  for (const row of data ?? []) {
    const date = row.date as string;
    if (date >= today) continue; // hari berjalan / masa depan — bukan anomali
    const period = date.slice(0, 7); // "YYYY-MM"
    (out[period] ??= []).push(date);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Bulk per-variable editors (lintas karyawan dalam satu request)
// ---------------------------------------------------------------------------

type BulkSettingsRow = {
  userId: string;
  fields: Partial<
    Omit<PayslipSettings, "id" | "user_id" | "created_at" | "updated_at">
  >;
};

/**
 * Bulk-upsert payslip_settings untuk banyak karyawan sekaligus —
 * dipakai di /admin/payslips/variables saat admin edit satu variabel
 * lintas karyawan. Karyawan yang belum punya settings di-create
 * sebagai draft otomatis (is_finalized=false).
 */
export async function bulkUpsertPayslipSettings(
  rows: BulkSettingsRow[]
): Promise<{ updatedCount: number; error?: string }> {
  const role = await getCurrentRole();
  adminGuard(role);

  if (!Array.isArray(rows) || rows.length === 0) return { updatedCount: 0 };

  const supabase = await createClient();
  const userIds = rows.map((r) => r.userId);
  const { data: existingSettings } = await supabase
    .from("payslip_settings")
    .select("user_id")
    .in("user_id", userIds);
  const haveSettings = new Set(
    (existingSettings ?? []).map((s) => s.user_id)
  );

  const now = new Date().toISOString();
  let updatedCount = 0;
  for (const row of rows) {
    if (haveSettings.has(row.userId)) {
      const { error } = await supabase
        .from("payslip_settings")
        .update({ ...row.fields, updated_at: now })
        .eq("user_id", row.userId);
      if (error) return { updatedCount, error: error.message };
    } else {
      // Auto-finalize on insert — admin tidak butuh langkah finalize
      // terpisah; setting dianggap usable begitu di-save (gate finalize
      // di calculatePayslip masih ada sebagai defensive).
      const { error } = await supabase
        .from("payslip_settings")
        .insert({
          user_id: row.userId,
          is_finalized: true,
          finalized_at: now,
          ...row.fields,
        });
      if (error) return { updatedCount, error: error.message };
    }
    updatedCount += 1;
  }

  revalidatePath("/admin/payslips");
  revalidatePath("/admin/payslips/variables");
  return { updatedCount };
}

type BulkMonthlyRow = {
  userId: string;
  fields: {
    monthly_bonus?: number;
    monthly_bonus_note?: string | null;
    debt_deduction?: number;
    other_penalty?: number;
    other_penalty_note?: string | null;
  };
};

/**
 * Bulk-update manual entries (bonus / debt / penalty) di payslip
 * bulan tertentu untuk banyak karyawan. Karyawan yang belum punya
 * payslip untuk bulan itu di-skip (admin perlu Calculate dulu di
 * overview page) — disurface via `skipped` di response.
 */
export async function bulkUpdateMonthlyEntries(
  month: number,
  year: number,
  rows: BulkMonthlyRow[]
): Promise<{
  updatedCount: number;
  skippedUserIds: string[];
  error?: string;
}> {
  const role = await getCurrentRole();
  adminGuard(role);

  if (!Array.isArray(rows) || rows.length === 0) {
    return { updatedCount: 0, skippedUserIds: [] };
  }

  let updatedCount = 0;
  const skippedUserIds: string[] = [];
  for (const row of rows) {
    const supabase = await createClient();
    const { data: payslip } = await supabase
      .from("payslips")
      .select("id")
      .eq("user_id", row.userId)
      .eq("month", month)
      .eq("year", year)
      .maybeSingle();
    if (!payslip) {
      skippedUserIds.push(row.userId);
      continue;
    }
    const res = await updatePayslipManualEntries(payslip.id, row.fields);
    if (res.error) return { updatedCount, skippedUserIds, error: res.error };
    updatedCount += 1;
  }

  revalidatePath("/admin/payslips");
  revalidatePath("/admin/payslips/variables");
  return { updatedCount, skippedUserIds };
}
