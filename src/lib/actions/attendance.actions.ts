"use server";

import { revalidatePath } from "next/cache";
import { after } from "next/server";
import { createClient } from "@/lib/supabase/server";
import {
  getCurrentUser,
  getCurrentRole,
  getCachedAttendanceSettings,
} from "@/lib/supabase/cached";
import { jakartaDateMinusDays, jakartaDateString } from "@/lib/utils/jakarta";
import { isSoftSelfieIssueSet } from "@/lib/attendance/selfie-gate";
import { isWorkdayFor, jakartaDayOfWeek } from "@/lib/utils/workdays";
import { notifyAdminAttendance } from "@/lib/whatsapp/attendance-notify";
import { evaluateCheckIn, evaluateCheckOut } from "@/lib/location/enforce";
import {
  isEarlyArrival,
  getEffectiveWorkEnd,
  hhmmToInstant,
  resolveCheckoutInstant,
  computeOvertimeMinutes,
} from "@/lib/utils/attendance-overtime";
import { computeStreak, type StreakLogInput } from "@/lib/utils/streak";
import {
  parseBreakWindows,
  activeBreakWindow,
  localHhmm,
} from "@/lib/utils/break-windows";
import { sendCelebrationPush } from "@/lib/celebrations/push-log";
import { renderWaTemplate } from "@/lib/whatsapp/templates";
import {
  getBlockingCleaning,
  hasPendingCleaningRedo,
} from "@/lib/actions/cleaning.actions";
import { guardCheckoutByStockOpname } from "@/lib/attendance/stock-opname-gate";
import { getBlockingTasks } from "@/lib/tasks/blocking";
import { taskGateMessage } from "@/lib/tasks/gate";
import { createAdminClient } from "@/lib/actions/_supabase-admin";
import { sendPushToAdmins, sendPushToUser } from "@/lib/push/web-push";
import { isLeaderOf, notifyLeaders } from "@/lib/leave/notify-leaders";
import { applyLateWaiver, bonusDayAllowed, findLateLeave, waivesLate } from "@/lib/leave/late-waiver";
import { checkoutPushGate } from "@/lib/push/checkout-gate";
import { workHoursOn } from "@/lib/attendance/work-hours";
import { looseDb, effectiveCheckInTime, SELFIE_SESSION_WINDOW_MS } from "@/lib/attendance/selfie-gate-db";
// Nonaktif sementara 2026-09-12 — lihat komentar di pemanggilnya di bawah.
// import { runSelfieAiCheck } from "@/lib/attendance/selfie-ai-check";

interface CheckInPayload {
  latitude: number | null;
  longitude: number | null;
  /** Storage path under the `attendance-selfies` bucket. Required: a check-in
   *  without a live selfie is rejected server-side. Client uploads to storage
   *  before calling this action and passes the resulting path. */
  selfie_path: string;
  /** Karyawan memilih "Tetap absen" setelah AI menolak fotonya (lihat verifyCheckInSelfie). */
  selfie_override?: boolean;
}

interface SelfieCheckRow {
  selfie_path: string;
  verdict: "ok" | "reject" | "error" | "skipped";
  message: string | null;
  issues: string[] | null;
  created_at: string;
}

/**
 * Putusan filter selfie untuk check-in ini dari hasil pemeriksaan yang SUDAH tersimpan (ditulis server,
 * tak bisa dipalsukan klien). Tidak ada baris = unit bisnisnya tak dikenai filter. AI error/dilewati =
 * "unchecked" (absen tetap lanjut). Ditolak AI hanya boleh lanjut bila karyawan memilih "Tetap absen".
 */
function resolveSelfieGate(
  checks: SelfieCheckRow[],
  selfiePath: string,
  override: boolean
):
  | { error: string }
  | {
      verdict: "ok" | "overridden" | "unchecked" | null;
      note: string | null;
      /** Penolakannya hanya soal warna kerudung (penilaian yang gampang meleset): lihat isSoftSelfieIssueSet. */
      soft?: boolean;
      attempts: number;
      firstAttemptAt: string | null;
    } {
  const row = checks.find((c) => c.selfie_path === selfiePath);
  const attempts = checks.filter((c) => c.verdict !== "skipped").length;
  const firstAttemptAt = checks[0]?.created_at ?? null;
  if (!row) return { verdict: null, note: null, attempts, firstAttemptAt };
  if (row.verdict === "ok") return { verdict: "ok", note: null, attempts, firstAttemptAt };
  if (row.verdict === "reject") {
    if (!override) return { error: "Foto selfie belum sesuai. Foto ulang, atau pilih Tetap absen." };
    return { verdict: "overridden", note: row.message, soft: isSoftSelfieIssueSet(row.issues), attempts, firstAttemptAt };
  }
  // Alasan tidak diperiksa disimpan di `selfie_ai_note` sebagai kode (untuk verdict unchecked kolom ini tak dipakai
  // lain): "cap" = batas harian tercapai, "error" = AI gagal/lambat. Lihat selfie-unchecked.ts.
  return { verdict: "unchecked", note: row.verdict === "skipped" ? "cap" : "error", attempts, firstAttemptAt };
}

/**
 * Compute the attendance status at check-in time using per-user settings.
 */
function computeCheckInStatus(
  checkedInAt: Date,
  userSettings: {
    work_start_time: string;
    grace_period_min: number;
    /** When true, non-workday check-ins land as `bonus`. Off = old
     *  behaviour (every day uses work_start_time). */
    workday_check_enabled?: boolean;
    /** Bitmask of standard work weekdays. Only consulted when
     *  `workday_check_enabled` is true. */
    workdays?: number;
  },
  timezone: string,
  isFlexible: boolean,
  /** Per-employee opt-in: holiday check-ins count as bonus. */
  holidayBonusEnabled: boolean = false,
  /** Whether the check-in date is a national holiday. */
  isHoliday: boolean = false
): {
  status: "on_time" | "late" | "flexible" | "bonus" | "unknown";
  late_minutes: number;
  bonus_day: boolean;
} {
  // National-holiday gate (highest priority): an opted-in employee who checks
  // in on a holiday is counted as bonus — no late penalty, treated as a
  // non-workday (same path as the workday gate). Reuses the bonus_day flow.
  if (holidayBonusEnabled && isHoliday) {
    return { status: "bonus", late_minutes: 0, bonus_day: true };
  }

  if (isFlexible) {
    return { status: "flexible", late_minutes: 0, bonus_day: false };
  }

  // Opt-in workday gate: when enabled, a check-in falling on a day
  // outside the employee's standard workdays bitmask lands as `bonus`
  // — counted but not penalised. Streak engine skips it too.
  if (userSettings.workday_check_enabled && userSettings.workdays != null) {
    const dow = jakartaDayOfWeek(checkedInAt, timezone);
    if (!isWorkdayFor(userSettings.workdays, dow)) {
      return { status: "bonus", late_minutes: 0, bonus_day: true };
    }
  }

  try {
    // Convert check-in time to configured timezone
    const checkinLocal = new Date(
      checkedInAt.toLocaleString("en-US", { timeZone: timezone })
    );

    // Parse work_start_time (e.g. "09:00" or "09:00:00")
    const [startH, startM] = userSettings.work_start_time.split(":").map(Number);

    // Cutoff = work_start_time + grace_period_min + 60s buffer.
    // The 60-second buffer absorbs phone clock drift and network round-trip
    // so an employee who taps "Check In" right at the boundary isn't
    // penalised by a few seconds of processing time.
    const cutoff = new Date(checkinLocal);
    cutoff.setHours(startH, startM + userSettings.grace_period_min, 59, 999);

    // Exact start time for late_minutes
    const startTime = new Date(checkinLocal);
    startTime.setHours(startH, startM, 0, 0);

    if (checkinLocal <= cutoff) {
      return { status: "on_time", late_minutes: 0, bonus_day: false };
    }

    const lateMs = checkinLocal.getTime() - startTime.getTime();
    const lateMinutes = Math.floor(lateMs / 60_000);

    return { status: "late", late_minutes: lateMinutes, bonus_day: false };
  } catch {
    return { status: "unknown", late_minutes: 0, bonus_day: false };
  }
}

export async function checkIn(payload: CheckInPayload) {
  const user = await getCurrentUser();
  if (!user) return { error: "Not authenticated" };

  const supabase = await createClient();

  // Push notification gate: check-in requires an active push subscription
  // (or an admin-granted exemption for devices that genuinely can't
  // support Web Push). Checked first — cheapest gate, no point spending
  // GPS/selfie effort on a check-in that will be rejected anyway.
  const [{ data: pushSub }, { data: gateProfile }] = await Promise.all([
    supabase
      .from("push_subscriptions")
      .select("id")
      .eq("user_id", user.id)
      .limit(1)
      .maybeSingle(),
    supabase
      .from("profiles")
      .select("push_notification_exempt")
      .eq("id", user.id)
      .maybeSingle(),
  ]);
  if (!pushSub && !gateProfile?.push_notification_exempt) {
    return {
      error: "Aktifkan notifikasi push dulu sebelum bisa absen masuk.",
      pushRequired: true as const,
    };
  }

  // SOP Kebersihan gate: foto yang ditandai "perlu ulang" dan belum
  // diperbaiki menahan check-in juga, bukan cuma checkout (lihat migrasi
  // 156 / block_signin). Beda dengan getBlockingCleaning di checkOut — di
  // sini TIDAK relevan cek "checklist hari ini belum dikerjakan", harinya
  // baru saja mulai.
  if (await hasPendingCleaningRedo(user.id, "signin")) {
    return {
      error:
        "Ada foto SOP yang perlu diperbaiki dulu — lihat kartu di beranda.",
      cleaningRedoBlocked: true as const,
    };
  }

  if (payload.latitude == null || payload.longitude == null) {
    return { error: "Location is required to check in. Please enable location access in your browser settings." };
  }

  if (!payload.selfie_path?.trim()) {
    return { error: "Foto selfie wajib diambil sebelum check in." };
  }

  // Defensive: ensure the submitted path actually lives under the
  // employee's own folder. Storage RLS also enforces this, but catching
  // it here avoids committing an attendance row that references a file
  // the caller had no business uploading.
  if (!payload.selfie_path.startsWith(`${user.id}/`)) {
    return { error: "Selfie path tidak valid." };
  }

  // Geofence enforcement: assigned employees must be inside one of their
  // allowed radii. Unassigned employees pass freely.
  const decision = await evaluateCheckIn(user.id, payload.latitude, payload.longitude);
  if (!decision.ok) {
    return { error: decision.error ?? "Tidak diizinkan check in dari lokasi ini." };
  }

  const today = jakartaDateString(new Date());

  const { data: existing } = await supabase
    .from("attendance_logs")
    .select("id, checked_in_at, checked_out_at, selfie_ai_verdict")
    .eq("user_id", user.id)
    .eq("date", today)
    .maybeSingle();

  if (existing && !existing.checked_out_at) {
    return { error: "You are already checked in. Please check out first." };
  }
  // existing && existing.checked_out_at → handled below as a re-check-in
  // (UPDATE the row instead of INSERT). Common when a kasir taps Check
  // Out by mistake; they can recover by taking the Check In flow again.

  // Filter selfie AI (migrasi 192): putusan + waktu percobaan pertama dari pemeriksaan tersimpan.
  const { data: sessionChecks } = await looseDb(createAdminClient())
    .from("attendance_selfie_checks")
    .select("selfie_path, verdict, message, issues, created_at")
    .eq("user_id", user.id)
    .gte("created_at", new Date(Date.now() - SELFIE_SESSION_WINDOW_MS).toISOString())
    .order("created_at", { ascending: true });
  const selfieGate = resolveSelfieGate(
    (sessionChecks ?? []) as SelfieCheckRow[],
    payload.selfie_path,
    payload.selfie_override === true
  );
  if ("error" in selfieGate) return { error: selfieGate.error };

  // Penolakan yang HANYA soal warna kerudung tidak langsung membuat Inbox/notifikasi admin: baru bila berulang (ada
  // override lain dalam 2 hari sebelumnya). Datanya tetap tersimpan (terlihat di rekap absensi); hanya ditandai ditinjau otomatis.
  let autoReviewSoft = false;
  if (selfieGate.verdict === "overridden" && selfieGate.soft) {
    const { count: recent } = await supabase
      .from("attendance_logs")
      .select("id", { count: "exact", head: true })
      .eq("user_id", user.id)
      .eq("selfie_ai_verdict", "overridden")
      .gte("date", jakartaDateMinusDays(today, 2))
      .lt("date", today);
    autoReviewSoft = (recent ?? 0) === 0;
  }

  // Get profile for per-user working time settings + name (used in WA notify)
  // + today's national-holiday lookup (for the holiday-bonus gate). Both are
  // independent reads → run them together.
  const [{ data: profile }, { data: holidayRow }] = await Promise.all([
    supabase
      .from("profiles")
      .select("full_name, is_flexible_schedule, work_start_time, work_end_time, work_hours_overrides, grace_period_min, workday_check_enabled, workdays, holiday_bonus_enabled")
      .eq("id", user.id)
      .single(),
    supabase
      .from("national_holidays")
      .select("id")
      .eq("holiday_date", today)
      .maybeSingle(),
  ]);
  const isHoliday = holidayRow != null;

  // Get global timezone
  const settings = await getCachedAttendanceSettings();
  const timezone = settings?.timezone ?? "Asia/Jakarta";

  // Waktu absen = saat selfie PERTAMA sesi ini; foto ulang tidak boleh membuat karyawan terlambat.
  const now = effectiveCheckInTime(new Date(), selfieGate.firstAttemptAt);
  const workHours = workHoursOn(profile, today);
  const computed = profile
    ? computeCheckInStatus(
        now,
        {
          work_start_time: workHours.start,
          grace_period_min: profile.grace_period_min,
          workday_check_enabled: profile.workday_check_enabled,
          workdays: profile.workdays,
        },
        timezone,
        profile.is_flexible_schedule,
        profile.holiday_bonus_enabled ?? false,
        isHoliday
      )
    : { status: "unknown" as const, late_minutes: 0, bonus_day: false };

  // Izin datang terlambat yang sudah disetujui atasan membebaskan denda: telat
  // dimaafkan bila tiba tidak lewat jam izin, dikurangi bila lewat.
  const lateLeave =
    computed.status === "late" ? await findLateLeave(createAdminClient(), user.id, today) : null;
  const waiver = lateLeave
    ? applyLateWaiver({
        arrival: now,
        eta: lateLeave.eta,
        lateMinutes: computed.late_minutes,
        timezone,
        approverName: lateLeave.approverName,
      })
    : null;
  const status = waiver ? waiver.status : computed.status;
  const late_minutes = waiver ? waiver.lateMinutes : computed.late_minutes;
  const bonus_day = computed.bonus_day;

  // Early-arrival flag: only meaningful on fixed schedules. Stamped at
  // check-in so later admin edits to work_start_time don't retroactively
  // reshape OT math for old logs.
  const is_early_arrival =
    !!profile &&
    !profile.is_flexible_schedule &&
    isEarlyArrival(now, workHours.start, timezone);

  // Re-check-in path: existing row was already checked out today. Reset
  // checkout + overtime fields so the new check-in is the canonical
  // record for the day. Audit trail of the prior accidental check-out
  // is intentionally lost — admin can edit if needed.
  const reopen = existing?.checked_out_at != null;
  // Tulisan absensi memakai service role: kolom hitungan (jam masuk, status,
  // menit telat, bonus_day) dihitung DI SINI, dan karyawan tidak lagi punya
  // hak tulis langsung ke attendance_logs (migrasi 324, SM-7). Filter
  // `user_id` + `checked_out_at IS NULL` meniru persis kebijakan RLS lama
  // (`attendance_update_own`) supaya perilakunya tidak berubah.
  const writer = createAdminClient();
  const fields = {
    user_id: user.id,
    date: today,
    checked_in_at: now.toISOString(),
    checked_out_at: null,
    latitude: payload.latitude,
    longitude: payload.longitude,
    checkout_latitude: null,
    checkout_longitude: null,
    checkout_outside_note: null,
    matched_location_id: decision.matchedLocationId,
    selfie_path: payload.selfie_path,
    selfie_ai_flag: null,
    selfie_ai_note: selfieGate.note,
    selfie_ai_verdict: selfieGate.verdict,
    selfie_ai_attempts: selfieGate.attempts,
    selfie_ai_reviewed_at: autoReviewSoft ? now.toISOString() : null,
    is_early_arrival,
    is_overtime: false,
    overtime_minutes: 0,
    overtime_status: null,
    late_checkout_reason: null,
    status,
    late_minutes,
    bonus_day,
    ...(waiver
      ? {
          late_proof_status: waiver.status === "late_excused" ? "approved" : null,
          late_proof_admin_note: waiver.note,
        }
      : {}),
  };
  const result = reopen
    ? await writer
        .from("attendance_logs")
        .update(fields)
        .eq("id", existing!.id)
        .eq("user_id", user.id)
        .is("checked_out_at", null)
        .select()
        .single()
    : await writer
        .from("attendance_logs")
        .insert(fields)
        .select()
        .single();
  const { data, error } = result;

  if (error) {
    if (error.code === "23505") {
      return { error: "You have already completed attendance for today." };
    }
    return { error: error.message };
  }

  // Notify admin WA(s) after the response is sent so attendance latency
  // isn't tied to Fonnte's round-trip. Failures are swallowed in fonnte.ts.
  after(() =>
    notifyAdminAttendance({
      employeeId: user.id,
      fullName: profile?.full_name ?? "Karyawan",
      event: "in",
      at: now.toISOString(),
      latitude: payload.latitude,
      longitude: payload.longitude,
      timezone,
    })
  );

  // Kepala langsung diberi tahu anggotanya terlambat, supaya bisa menanyakan lebih awal dan
  // mengingatkan anggota mengajukan izin bila ada. Dimaafkan penuh oleh izin = tidak perlu.
  if (status === "late" && late_minutes > 0) {
    const arrivedAt = now.toLocaleTimeString("id-ID", { timeZone: timezone, hour: "2-digit", minute: "2-digit" });
    after(() =>
      notifyLeaders(user.id, (name) => ({
        title: `${name} terlambat ${late_minutes} menit`,
        body: `Masuk ${arrivedAt.replace(".", ":")}. Kalau ada izinnya, minta ia mengajukannya.`,
      }))
    );
  }

  // Streak ratchet + milestone WA. Runs post-response so Fonnte round-trip
  // never blocks check-in. Guarded against double-firing via
  // `streak_last_milestone` on profiles.
  after(() => updateStreakAfterCheckIn(user.id));

  // Karyawan tetap absen padahal AI menolak fotonya → kabari admin SEKALI per karyawan per hari
  // (re-check-in di hari yang sama tidak mengirim push lagi). Inbox admin membaca kolom yang sama.
  if (selfieGate.verdict === "overridden" && !autoReviewSoft && existing?.selfie_ai_verdict !== "overridden") {
    const logId = data.id;
    const who = profile?.full_name ?? "Karyawan";
    const note = selfieGate.note;
    after(async () => {
      try {
        await sendPushToAdmins({
          title: `${who}: absen ditolak AI, tetap absen`,
          body: note ?? "Foto selfie absen belum sesuai aturan.",
          url: `/admin/attendance?focus=${logId}&selfie=1`,
        });
      } catch (err) {
        console.error("[selfie-gate] push admin gagal", err);
      }
    });
  }

  // Tanda anomali foto (migrasi 134) — murni penanda untuk admin, tidak
  // pernah menggagalkan check-in. Post-response sama seperti dua after()
  // di atas: Gemini lambat/down tidak boleh ikut memperlambat absen.
  //
  // DIMATIKAN SEMENTARA 2026-09-12 atas permintaan admin (bukan bug —
  // fungsi & kolom `selfie_ai_flag`/`selfie_ai_note` tetap utuh). Uncomment
  // baris di bawah untuk menyalakan lagi.
  // after(() => runSelfieAiCheck({ logId: data.id, selfiePath: payload.selfie_path }));

  revalidatePath("/dashboard");
  revalidatePath("/attendance");
  return { data };
}

// ---------------------------------------------------------------------------
// Istirahat (break) — check-out for break + check back in. Same gates as
// check-in (selfie + geofence + the client-side password modal). Only allowed
// while inside a configured break window; supports multiple breaks/day.
// ---------------------------------------------------------------------------

/**
 * Shared gate for break actions: auth + GPS + live-selfie path + geofence
 * (hard, same rule as check-in). Returns the resolved user + geofence decision,
 * or an `{ error }` with the action-specific message.
 */
async function authorizeBreakAction(
  payload: CheckInPayload,
  errs: { loc: string; selfie: string; geo: string }
): Promise<
  | { error: string }
  | {
      error?: undefined;
      user: { id: string };
      decision: Awaited<ReturnType<typeof evaluateCheckIn>>;
    }
> {
  const user = await getCurrentUser();
  if (!user) return { error: "Not authenticated" };
  if (payload.latitude == null || payload.longitude == null) {
    return { error: errs.loc };
  }
  if (!payload.selfie_path?.trim()) {
    return { error: errs.selfie };
  }
  if (!payload.selfie_path.startsWith(`${user.id}/`)) {
    return { error: "Selfie path tidak valid." };
  }
  const decision = await evaluateCheckIn(
    user.id,
    payload.latitude,
    payload.longitude
  );
  if (!decision.ok) {
    return { error: decision.error ?? errs.geo };
  }
  return { user: { id: user.id }, decision };
}

/** Sum of completed break-session durations (minutes) for one attendance log.
 *  Recomputing from the rows is idempotent + drift-proof vs incrementing. */
function sumBreakMinutes(
  rows: { break_out_at: string; break_in_at: string | null }[]
): number {
  return rows.reduce((sum, b) => {
    if (!b.break_in_at) return sum;
    const mins = Math.round(
      (new Date(b.break_in_at).getTime() - new Date(b.break_out_at).getTime()) /
        60_000
    );
    return sum + Math.max(0, mins);
  }, 0);
}

/**
 * Break check-OUT: start a break session. Requires break_enabled, an active
 * check-in (not yet checked out), the current time inside a break window that
 * hasn't been used yet, and passing the employee's geofence rule (hard).
 */
export async function breakOut(payload: CheckInPayload) {
  const auth = await authorizeBreakAction(payload, {
    loc: "Lokasi wajib untuk istirahat. Aktifkan akses lokasi di browser.",
    selfie: "Foto selfie wajib diambil sebelum istirahat.",
    geo: "Tidak diizinkan istirahat dari lokasi ini.",
  });
  if ("error" in auth) return { error: auth.error };
  const { user, decision } = auth;

  const supabase = await createClient();
  const today = jakartaDateString(new Date());

  // Independent reads in parallel.
  const [{ data: profile }, { data: log }] = await Promise.all([
    supabase
      .from("profiles")
      .select("break_enabled, break_windows")
      .eq("id", user.id)
      .single(),
    supabase
      .from("attendance_logs")
      .select("id, checked_in_at, checked_out_at")
      .eq("user_id", user.id)
      .eq("date", today)
      .maybeSingle(),
  ]);
  if (!profile?.break_enabled) {
    return { error: "Fitur istirahat tidak aktif untuk akun ini." };
  }
  if (!log || !log.checked_in_at) {
    return { error: "Anda harus check in masuk dulu sebelum istirahat." };
  }
  if (log.checked_out_at) {
    return { error: "Anda sudah check out pulang hari ini." };
  }

  const settings = await getCachedAttendanceSettings();
  const timezone = settings?.timezone ?? "Asia/Jakarta";
  const now = new Date();

  const windows = parseBreakWindows(profile.break_windows);
  const win = activeBreakWindow(now, windows, timezone);
  if (!win) {
    return {
      error:
        "Belum masuk jam istirahat. Anda hanya bisa istirahat di dalam rentang jam istirahat yang ditentukan.",
    };
  }

  const { data: breaks } = await supabase
    .from("attendance_break_logs")
    .select("id, window_start, window_end, break_in_at")
    .eq("attendance_log_id", log.id);
  const breakRows = breaks ?? [];
  if (breakRows.some((b) => b.break_in_at == null)) {
    return { error: "Anda sedang istirahat. Silakan check in kembali dulu." };
  }
  if (
    breakRows.some(
      (b) => b.window_start === win.start && b.window_end === win.end
    )
  ) {
    return { error: "Anda sudah istirahat untuk sesi jam ini." };
  }

  // Service role: jam istirahat dihitung server, karyawan tidak punya hak
  // tulis langsung ke attendance_break_logs (migrasi 324, SM-7).
  const { data, error } = await createAdminClient()
    .from("attendance_break_logs")
    .insert({
      attendance_log_id: log.id,
      user_id: user.id,
      date: today,
      window_start: win.start,
      window_end: win.end,
      break_out_at: now.toISOString(),
      break_out_latitude: payload.latitude,
      break_out_longitude: payload.longitude,
      break_out_selfie_path: payload.selfie_path,
      break_out_matched_location_id: decision.matchedLocationId,
    })
    .select()
    .single();
  if (error) return { error: error.message };

  revalidatePath("/dashboard");
  revalidatePath("/attendance");
  return { data };
}

/**
 * Break check-IN: close the open break session. Same selfie + geofence gates.
 * Flags `late_return` if the employee returns after the window ended. The
 * per-day total (attendance_logs.total_break_minutes) is RECOMPUTED from all
 * closed sessions — idempotent, so a double-tap / retry can't double-count.
 */
export async function breakIn(payload: CheckInPayload) {
  const auth = await authorizeBreakAction(payload, {
    loc: "Lokasi wajib untuk kembali dari istirahat.",
    selfie: "Foto selfie wajib diambil sebelum kembali kerja.",
    geo: "Tidak diizinkan kembali dari lokasi ini.",
  });
  if ("error" in auth) return { error: auth.error };
  const { user, decision } = auth;

  const supabase = await createClient();
  const today = jakartaDateString(new Date());

  const { data: log } = await supabase
    .from("attendance_logs")
    .select("id")
    .eq("user_id", user.id)
    .eq("date", today)
    .maybeSingle();
  if (!log) return { error: "Tidak ada data absensi hari ini." };

  const { data: open } = await supabase
    .from("attendance_break_logs")
    .select("id, break_out_at, window_end")
    .eq("attendance_log_id", log.id)
    .is("break_in_at", null)
    .order("break_out_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (!open) {
    return { error: "Tidak ada sesi istirahat yang sedang berjalan." };
  }

  const settings = await getCachedAttendanceSettings();
  const timezone = settings?.timezone ?? "Asia/Jakarta";
  const now = new Date();
  const late_return = localHhmm(now, timezone) > open.window_end;

  // Idempotent close: the conditional `.is("break_in_at", null)` means only the
  // call that actually transitions the session proceeds. A concurrent retry /
  // double-tap finds no row to update and returns without re-accruing.
  // Service role (SM-7); `user_id` meniru RLS lama `attendance_break_update_own`.
  const writer = createAdminClient();
  const { data: closed } = await writer
    .from("attendance_break_logs")
    .update({
      break_in_at: now.toISOString(),
      break_in_latitude: payload.latitude,
      break_in_longitude: payload.longitude,
      break_in_selfie_path: payload.selfie_path,
      break_in_matched_location_id: decision.matchedLocationId,
      late_return,
      updated_at: now.toISOString(),
    })
    .eq("id", open.id)
    .eq("user_id", user.id)
    .is("break_in_at", null)
    .select("id")
    .maybeSingle();
  if (!closed) {
    // Already closed by a concurrent call — succeed idempotently.
    return { data: { id: open.id, late_return } };
  }

  // Recompute the day's total from all closed sessions (idempotent + self-
  // healing) rather than incrementing a running value.
  const { data: allBreaks } = await supabase
    .from("attendance_break_logs")
    .select("break_out_at, break_in_at")
    .eq("attendance_log_id", log.id);
  const totalBreakMinutes = sumBreakMinutes(allBreaks ?? []);
  await writer
    .from("attendance_logs")
    .update({
      total_break_minutes: totalBreakMinutes,
      updated_at: now.toISOString(),
    })
    .eq("id", log.id)
    .eq("user_id", user.id)
    .is("checked_out_at", null);

  revalidatePath("/dashboard");
  revalidatePath("/attendance");
  const breakMinutes = Math.max(
    0,
    Math.round((now.getTime() - new Date(open.break_out_at).getTime()) / 60_000)
  );
  // `totalBreakMinutes` (total HARI ITU, bukan cuma sesi ini) ikut
  // dikembalikan supaya klien bisa menyegarkan `log.total_break_minutes`.
  // Tanpa itu, ambang munculnya centang lembur dihitung dari nilai saat
  // halaman dimuat — istirahat yang baru saja diambil tidak menggeser
  // ambangnya, dan UI menawarkan lembur lebih awal daripada yang akan
  // dikreditkan server.
  return {
    data: { id: open.id, late_return, breakMinutes, totalBreakMinutes },
  };
}

/**
 * Post-check-in streak bookkeeping. Recomputes the current streak from
 * attendance_logs, ratchets `streak_personal_best` when a new high is
 * observed, and fires a single congratulatory push notification the first
 * time a milestone (5/10/20/30/60/100) is crossed. All failures swallowed
 * — this is decoration, never a blocker.
 */
async function updateStreakAfterCheckIn(userId: string): Promise<void> {
  try {
    const supabase = await createClient();

    const { data: profile } = await supabase
      .from("profiles")
      .select(
        "full_name, whatsapp_number, streak_personal_best, streak_last_milestone"
      )
      .eq("id", userId)
      .single();
    if (!profile) return;

    // No LIMIT here on purpose: a fixed row cap undercounts once an
    // employee's real run outlives the window, because bonus_day rows
    // occupy a slot without ever contributing to the count (found live:
    // 120-row cap reported 106 for someone whose true unbroken run was
    // 126 — the oldest 20 rows, some of them on-time, fell off the
    // window). Per-user row volume is small (a few hundred rows even
    // after years), so scanning full history is cheap.
    const { data: logs } = await supabase
      .from("attendance_logs")
      .select("date, status, bonus_day")
      .eq("user_id", userId)
      .order("date", { ascending: false });

    const snapshot = computeStreak({
      logs: (logs ?? []) as StreakLogInput[],
      storedPersonalBest: profile.streak_personal_best ?? 0,
      storedLastMilestone: profile.streak_last_milestone ?? 0,
    });

    const updates: Partial<{
      streak_personal_best: number;
      streak_last_milestone: number;
    }> = {};
    if (snapshot.personalBest > (profile.streak_personal_best ?? 0)) {
      updates.streak_personal_best = snapshot.personalBest;
    }
    if (snapshot.milestoneHitNow > 0) {
      updates.streak_last_milestone = snapshot.milestoneHitNow;
    }

    if (Object.keys(updates).length > 0) {
      // Service role: kolom streak bukan data diri yang boleh diubah karyawan
      // langsung (migrasi 324, SM-6).
      await createAdminClient().from("profiles").update(updates).eq("id", userId);
    }

    if (snapshot.milestoneHitNow > 0) {
      try {
        const body = await renderWaTemplate("streak_milestone", {
          name: profile.full_name ?? "teman",
          days: snapshot.milestoneHitNow,
        });
        await sendCelebrationPush(userId, "streak_milestone", {
          title: "Streak baru! 🎉",
          body,
        });
      } catch (err) {
        console.error("[streak] push send failed", err);
      }
    }
  } catch (err) {
    console.error("[streak] updateStreakAfterCheckIn failed", err);
  }
}

/**
 * Read-side helper for employee dashboard + /streak detail page.
 * Returns null when the user is unauthenticated.
 */
export async function getMyStreak() {
  const user = await getCurrentUser();
  if (!user) return null;

  const supabase = await createClient();

  const { data: profile } = await supabase
    .from("profiles")
    .select("streak_personal_best, streak_last_milestone")
    .eq("id", user.id)
    .single();

  // bonus_day WAJIB ikut di-select — `computeStreak` mem-filter
  // bonus_day=true sebelum walk. Tanpa kolom ini, semua row punya
  // bonus_day=undefined (falsy), filter lolos, dan entry bonus
  // langsung men-break streak (status "bonus" ≠ "on_time").
  //
  // Sengaja tanpa .limit(): batas baris tetap membuat hitungan mentok
  // begitu rekam jejak nyata karyawan melebihi jendela itu, karena baris
  // bonus_day tetap makan slot tanpa pernah ikut dihitung (ditemukan
  // nyata: cap 120 baris melaporkan 106 padahal rentetan on-time asli
  // 126). Volume baris per-karyawan kecil, jadi scan semua riwayat murah.
  const { data: logs } = await supabase
    .from("attendance_logs")
    .select("date, status, bonus_day")
    .eq("user_id", user.id)
    .order("date", { ascending: false });

  return computeStreak({
    logs: (logs ?? []) as StreakLogInput[],
    storedPersonalBest: profile?.streak_personal_best ?? 0,
    storedLastMilestone: profile?.streak_last_milestone ?? 0,
  });
}

/**
 * Last N days of on-time/late/absent signal for the employee, newest
 * first. Used by the /streak page's dot grid. Gaps in attendance_logs are
 * returned as `null` (neither on-time nor late — the employee wasn't
 * scheduled, on leave, or it was a weekend).
 */
export async function getMyAttendanceDotGrid(days = 30): Promise<
  Array<{ date: string; status: "on_time" | "late" | "absent" | null }>
> {
  const user = await getCurrentUser();
  if (!user) return [];

  const supabase = await createClient();

  // Walk N days back from today in the attendance TZ so the grid aligns
  // with how the employee perceives their week.
  const settings = await getCachedAttendanceSettings();
  const tz = settings?.timezone ?? "Asia/Jakarta";
  const todayStr = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
  const start = new Date(`${todayStr}T00:00:00Z`);
  start.setUTCDate(start.getUTCDate() - (days - 1));
  const startStr = start.toISOString().slice(0, 10);

  const { data: logs } = await supabase
    .from("attendance_logs")
    .select("date, status, bonus_day")
    .eq("user_id", user.id)
    .gte("date", startStr)
    .lte("date", todayStr);

  const byDate = new Map<string, "on_time" | "late" | "absent">();
  for (const l of logs ?? []) {
    // Bonus-day check-ins jangan dianggap "absent" — itu hari libur
    // yang karyawan tetap datang. Skip dari grid (jadi null/gap).
    if (l.bonus_day) continue;
    const s =
      l.status === "on_time"
        ? "on_time"
        : l.status === "late" || l.status === "late_excused"
        ? "late"
        : "absent";
    byDate.set(l.date, s);
  }

  const out: Array<{ date: string; status: "on_time" | "late" | "absent" | null }> = [];
  for (let i = 0; i < days; i++) {
    const d = new Date(`${todayStr}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() - i);
    const key = d.toISOString().slice(0, 10);
    out.push({ date: key, status: byDate.get(key) ?? null });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Atasan: Review late proof (accept/reject)
// ---------------------------------------------------------------------------

/**
 * Bukti telat diputuskan atasan langsung pemilik absen (`team_members`), tanpa
 * pengecualian peran: admin hanya bisa memutuskan bawahan langsungnya sendiri.
 * Penulisan memakai service role karena atasan non-admin tidak punya hak tulis
 * ke absen orang lain; hak dicek di sini.
 */
export async function reviewLateProof(
  logId: string,
  decision: "approved" | "rejected",
  adminNote?: string
) {
  const user = await getCurrentUser();
  if (!user) return { error: "Not authenticated" };

  if (decision === "rejected" && !adminNote?.trim()) {
    return { error: "A rejection reason is required." };
  }

  const writer = createAdminClient();
  const { data: log } = await writer
    .from("attendance_logs")
    .select("id, user_id, late_proof_status")
    .eq("id", logId)
    .maybeSingle();
  if (!log) return { error: "Absen tidak ditemukan." };

  const { data: links } = await writer
    .from("team_members")
    .select("leader_id")
    .eq("member_id", log.user_id);
  const leaderIds = ((links ?? []) as { leader_id: string }[]).map((l) => l.leader_id);
  if (!leaderIds.includes(user.id)) {
    return { error: "Hanya atasan langsung karyawan ini yang bisa memutuskan bukti telatnya." };
  }

  // CAS: dua atasan tidak boleh saling menimpa.
  const { data: done, error } = await writer
    .from("attendance_logs")
    .update({
      late_proof_status: decision,
      late_proof_admin_note: adminNote?.trim() || null,
      ...(decision === "approved" ? { status: "late_excused" as const } : {}),
      updated_at: new Date().toISOString(),
    })
    .eq("id", logId)
    .eq("late_proof_status", "pending")
    .select("id");

  if (error) return { error: error.message };
  if (!done || done.length === 0) return { error: "Sudah diputuskan sebelumnya." };

  // Karyawan diberi tahu hasilnya, termasuk alasan bila ditolak.
  await sendPushToUser(log.user_id, {
    title: decision === "approved" ? "Bukti telat diterima" : "Bukti telat ditolak",
    body:
      decision === "approved"
        ? "Telatmu dimaafkan oleh kepalamu."
        : adminNote?.trim() || "Kepalamu menolak buktimu. Kamu bisa mengunggah ulang.",
    url: "/attendance",
  }).catch(() => undefined);

  // Tanpa revalidatePath, sama alasannya dengan reviewOvertimeRequest: pemanggil memuat ulang sendiri.
  return {};
}

interface CheckOutPayload {
  isOvertime?: boolean;
  overtimeReason?: string;
  /** Fresh GPS captured at the moment of checkout (not the check-in coords). */
  latitude?: number | null;
  longitude?: number | null;
  /**
   * Wajib kalau: (a) employee di luar geofence, ATAU (b) sekarang sudah
   * lewat > 30 menit dari jam kerja selesai. Isi catatan dari karyawan
   * menjelaskan kenapa.
   */
  outsideLocationNote?: string;
  /**
   * Jam checkout sebenarnya (HH:mm) — kalau karyawan baru ingat checkout
   * hari itu. Kalau diberikan, `checked_out_at` disimpan di tanggal yang
   * sama dengan check-in + jam ini (TZ-aware). Harus > jam check-in dan
   * <= jam sekarang, kalau tidak server reject.
   */
  overrideCheckoutTime?: string;
}

/**
 * Jeda toleransi (menit) antara jam kerja selesai dan "sekarang"
 * sebelum kita menganggap checkout sudah cukup telat untuk meminta
 * konfirmasi. Di bawah threshold ini, asumsi default = baru selesai.
 */
const LATE_CHECKOUT_CONFIRM_THRESHOLD_MIN = 30;

export async function checkOut(payload?: CheckOutPayload) {
  const user = await getCurrentUser();
  if (!user) return { error: "Not authenticated" };

  const supabase = await createClient();
  const today = jakartaDateString(new Date());

  const { data: existing } = await supabase
    .from("attendance_logs")
    .select(
      "id, checked_out_at, checked_in_at, latitude, longitude, total_break_minutes, matched_location_id"
    )
    .eq("user_id", user.id)
    .eq("date", today)
    .maybeSingle();

  if (!existing) {
    return { error: "No check-in found for today." };
  }

  if (existing.checked_out_at) {
    return { error: "You have already checked out today." };
  }

  // SOP Kebersihan gate: if the employee has any block_checkout cleaning
  // checklist scheduled today that isn't fully done, hard-block checkout
  // (mirrors the break_enabled guard). getBlockingCleaning resolves the
  // current session user itself.
  const cleaningBlocking = await getBlockingCleaning();
  if (cleaningBlocking.length > 0) {
    return {
      error: "Selesaikan checklist SOP dulu sebelum check out.",
      cleaningIncomplete: cleaningBlocking,
    };
  }

  // Pengecekan KEDUA, beda alasan: foto yang sudah ditinjau owner dan
  // ditandai "perlu ulang" tapi belum diperbaiki (migrasi 156). Terpisah
  // dari getBlockingCleaning di atas (yang soal checklist hari ini belum
  // dikerjakan sama sekali) supaya pesannya jelas bedanya bagi karyawan.
  if (await hasPendingCleaningRedo(user.id, "checkout")) {
    return {
      error:
        "Ada foto SOP yang perlu diperbaiki dulu — lihat kartu di beranda.",
      cleaningRedoBlocked: true as const,
    };
  }

  // Gate Tugas Karyawan (migrasi 173): tugas `open` yang belum dikirim dan
  // belum ditunda untuk hari ini memblokir sign out. Sengaja DI SINI —
  // sebelum round-trip konfirmasi geofence/lembur — supaya karyawan tidak
  // mengisi catatan lalu ditolak. `lateCheckout` (hari lampau) dan edit
  // admin tidak digate.
  const taskBlocking = await getBlockingTasks(user.id);
  if (taskBlocking.length > 0) {
    return {
      error: taskGateMessage(taskBlocking),
      tasksIncomplete: taskBlocking,
    };
  }

  let pushCheck;
  try {
    pushCheck = await checkoutPushGate(user.id, existing.id);
  } catch (error) {
    return { error: error instanceof Error ? error.message : "Verifikasi notifikasi gagal diperiksa." };
  }
  if (!pushCheck.ready) {
    return { pushVerificationRequired: true as const, pushAttendanceId: existing.id, pushAttemptedAt: pushCheck.attemptedAt };
  }

  const checkoutLat = payload?.latitude ?? null;
  const checkoutLng = payload?.longitude ?? null;
  const note = payload?.outsideLocationNote?.trim() || null;
  const overrideTime = payload?.overrideCheckoutTime?.trim() || null;

  // Geofence soft-check tetap dilakukan, tapi kita treat sebagai
  // "perlu konfirmasi" — bukan hard-fail. Kombinasi outside-location
  // ATAU keterlambatan > 30 menit sama-sama trigger dialog konfirmasi
  // di client yang menawarkan dua opsi: pakai jam sekarang atau input
  // jam lebih awal.
  const decision = await evaluateCheckOut(user.id, checkoutLat, checkoutLng, note);
  const outsideLocation = decision.requiresNote === true;

  // Profile + settings dulu — dipakai baik untuk tahu jam kerja
  // (threshold 30-menit) maupun untuk overtime calc di bawah.
  const { data: profile } = await supabase
    .from("profiles")
    .select(
      "full_name, is_flexible_schedule, work_start_time, work_end_time, work_hours_overrides, break_enabled, break_windows, business_unit, job_role"
    )
    .eq("id", user.id)
    .single();
  const settings = await getCachedAttendanceSettings();
  const timezone = settings?.timezone ?? "Asia/Jakarta";
  const workHours = workHoursOn(profile, today);

  // Waktu server saat gate pertama dibuka, bukan waktu selesai verifikasi.
  const now = pushCheck.attemptedAt ? new Date(pushCheck.attemptedAt) : new Date();

  // Threshold keterlambatan: karyawan flexible tidak punya jam akhir
  // tetap → skip threshold check. Untuk jadwal tetap, kita hitung
  // effectiveEnd dan compare ke `now`. Kalau > 30 menit, butuh
  // konfirmasi juga (supaya karyawan yang baru ingat pulang tapi
  // sebenarnya pulang jam 18 bisa koreksi).
  let exceededLateThreshold = false;
  let effectiveEndDate: Date | null = null;
  if (!profile?.is_flexible_schedule) {
    try {
      effectiveEndDate = getEffectiveWorkEnd(
        new Date(existing.checked_in_at),
        workHours.start,
        workHours.end,
        timezone,
        false
      );
      if (effectiveEndDate) {
        const nowLocal = new Date(
          now.toLocaleString("en-US", { timeZone: timezone })
        );
        const diffMin =
          (nowLocal.getTime() - effectiveEndDate.getTime()) / 60_000;
        exceededLateThreshold = diffMin > LATE_CHECKOUT_CONFIRM_THRESHOLD_MIN;
      }
    } catch {
      // Ignore — treat sebagai tidak melewati threshold
    }
  }

  const needsConfirmation = outsideLocation || exceededLateThreshold;

  // Kalau butuh konfirmasi tapi client belum kirim note / override,
  // return signal supaya client buka dialog. Note wajib di semua
  // skenario confirmation; override opsional.
  if (needsConfirmation && !note && !overrideTime) {
    const toHHMM = (d: Date) =>
      `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    const nowLocal = new Date(
      now.toLocaleString("en-US", { timeZone: timezone })
    );
    const checkinLocal = new Date(
      new Date(existing.checked_in_at).toLocaleString("en-US", {
        timeZone: timezone,
      })
    );
    return {
      requiresConfirmation: true as const,
      // Legacy flag dipertahankan untuk fallback client yang belum
      // update — tetap dipaksa isi note di dialog baru.
      requiresNote: true,
      reasonCode: outsideLocation ? "outside_location" : "late_over_threshold",
      currentTime: toHHMM(nowLocal),
      workEndTime:
        effectiveEndDate != null ? toHHMM(effectiveEndDate) : null,
      checkinTime: toHHMM(checkinLocal),
    };
  }

  // Sampai titik ini: user sudah kasih note (atau posisi dalam radius
  // + tidak telat). Kalau note kosong saat outside/late masih butuh
  // reject eksplisit.
  if (needsConfirmation && !note) {
    return {
      error: "Catatan wajib diisi saat checkout di luar lokasi atau lewat 30 menit.",
      requiresConfirmation: true as const,
      requiresNote: true,
    };
  }
  // decision.error muncul kalau evaluateCheckOut menolak karena reason
  // lain selain "butuh catatan" (shouldn't happen in current flow),
  // tetap propagate.
  if (!decision.ok && !needsConfirmation) {
    return {
      error: decision.error ?? "Check out ditolak.",
      requiresNote: decision.requiresNote,
    };
  }

  const isOvertime = payload?.isOvertime ?? false;
  const overtimeReason = payload?.overtimeReason ?? "";

  // Compute jam checkout final (TZ-aware). Kalau override diberikan,
  // pakai tanggal dari check-in + jam dari override. Kalau tidak,
  // pakai `now`. Override-path validasi strict: > checkin dan <= now.
  let checkoutInstant = now;
  if (overrideTime) {
    const m = /^(\d{1,2}):(\d{2})$/.exec(overrideTime);
    if (!m) {
      return { error: "Format jam checkout tidak valid (HH:mm)." };
    }
    const hh = Number(m[1]);
    const mm = Number(m[2]);
    if (hh < 0 || hh > 23 || mm < 0 || mm > 59) {
      return { error: "Jam checkout tidak valid." };
    }
    const checkinDate = new Date(existing.checked_in_at);
    const dateInTz = new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(checkinDate);
    const assumedUtc = new Date(`${dateInTz}T${overrideTime}:00Z`);
    const utcWall = new Date(assumedUtc.toLocaleString("en-US", { timeZone: "UTC" }));
    const tzWall = new Date(assumedUtc.toLocaleString("en-US", { timeZone: timezone }));
    const offsetMs = tzWall.getTime() - utcWall.getTime();
    checkoutInstant = new Date(assumedUtc.getTime() - offsetMs);
    if (checkoutInstant.getTime() <= checkinDate.getTime()) {
      return {
        error: "Jam checkout harus SETELAH jam check-in.",
      };
    }
    if (checkoutInstant.getTime() > now.getTime()) {
      return {
        error: "Jam checkout tidak boleh lebih dari jam sekarang.",
      };
    }
  }

  // Lembur = kerja BERSIH di atas standar bersih harian (lihat
  // computeOvertimeMinutes). Memperhitungkan istirahat aktual + standar
  // 12 jam (mis. jadwal 14 jam − 2 jam istirahat terjadwal), bukan sekadar
  // selisih jam pulang dengan work_end.
  let overtimeMinutes = 0;
  if (isOvertime && !profile?.is_flexible_schedule) {
    overtimeMinutes = computeOvertimeMinutes({
      checkedInAt: new Date(existing.checked_in_at),
      checkedOutAt: checkoutInstant,
      totalBreakMinutes: existing.total_break_minutes ?? 0,
      workStartTime: workHours.start,
      workEndTime: workHours.end,
      breakWindows: profile?.break_enabled
        ? parseBreakWindows(profile.break_windows)
        : [],
      breakEnabled: profile?.break_enabled ?? false,
      isFlexible: false,
      timezone,
    });
  }

  // Gate absen pulang: karyawan studio Yeobo Space (jabatan Admin/Editor/
  // Manager) yang hari itu SIGN-IN di geofence studio wajib menyelesaikan
  // stock opname cabangnya dulu. Cabang ditentukan dari LOKASI sign-in
  // (matched_location_id), bukan jadwal shift. Sumber kebenaran opname =
  // API eksternal yeobospace.id. Selain itu dilewati. Ditaruh tepat
  // sebelum UPDATE supaya tak ada baris tertulis kalau di-tolak.
  const opnameGate = await guardCheckoutByStockOpname({
    matchedLocationId: existing.matched_location_id,
    businessUnit: profile?.business_unit ?? null,
    jobRole: profile?.job_role ?? null,
  });
  if (!opnameGate.ok) return { error: opnameGate.error };

  // Service role (SM-7): jam pulang & lembur dihitung di atas. Filter meniru
  // RLS lama `attendance_update_own` (milik sendiri, belum check-out).
  const writer = createAdminClient();
  const { data, error } = await writer
    .from("attendance_logs")
    .update({
      checked_out_at: checkoutInstant.toISOString(),
      checkout_latitude: checkoutLat,
      checkout_longitude: checkoutLng,
      // Note disimpan juga ke `late_checkout_reason` supaya panel admin
      // yang baca field itu tetap dapat konteks — legacy `checkout_outside_note`
      // disimpan bersamaan buat audit GPS.
      checkout_outside_note: note,
      late_checkout_reason: note,
      is_overtime: isOvertime && overtimeMinutes > 0,
      overtime_minutes: isOvertime ? overtimeMinutes : 0,
      overtime_status: isOvertime && overtimeMinutes > 0 ? "pending" : null,
      updated_at: now.toISOString(),
    })
    .eq("id", existing.id)
    .eq("user_id", user.id)
    .is("checked_out_at", null)
    .select()
    .single();

  if (error) return { error: error.message };

  // If overtime was claimed, create an overtime request
  if (isOvertime && overtimeMinutes > 0 && data) {
    await writer.from("overtime_requests").insert({
      attendance_log_id: data.id,
      user_id: user.id,
      date: today,
      overtime_minutes: overtimeMinutes,
      reason: overtimeReason || "No reason provided",
    });
  }

  // Notify admin WA(s) using the FRESH checkout GPS — falls back to the
  // check-in coords if the client didn't send any (defensive; geo can
  // legitimately fail mid-day).
  after(() =>
    notifyAdminAttendance({
      employeeId: user.id,
      fullName: profile?.full_name ?? "Karyawan",
      event: "out",
      at: now.toISOString(),
      latitude: checkoutLat ?? existing.latitude,
      longitude: checkoutLng ?? existing.longitude,
      outsideNote: note,
    })
  );

  revalidatePath("/dashboard");
  revalidatePath("/attendance");
  return { data };
}

// ---------------------------------------------------------------------------
// Admin: Delete attendance record
// ---------------------------------------------------------------------------

/**
 * Kumpulkan path media storage milik log absensi (selfie check-in, bukti
 * telat, selfie break) lalu hapus dari bucket — dipanggil SETELAH baris DB
 * terhapus supaya tidak menyisakan file yatim. Best-effort via service
 * role (RLS bucket tidak memberi admin delete).
 */
async function collectAttendanceMediaPaths(
  supabase: Awaited<ReturnType<typeof createClient>>,
  logIds: string[]
): Promise<{ selfies: string[]; proofs: string[] }> {
  const selfies: string[] = [];
  const proofs: string[] = [];
  const { data: logs } = await supabase
    .from("attendance_logs")
    .select("selfie_path, late_proof_url")
    .in("id", logIds);
  for (const l of logs ?? []) {
    if (l.selfie_path) selfies.push(l.selfie_path);
    if (l.late_proof_url) proofs.push(l.late_proof_url);
  }
  const { data: breaks } = await supabase
    .from("attendance_break_logs" as never)
    .select("break_in_selfie_path, break_out_selfie_path")
    .in("attendance_log_id", logIds);
  for (const b of (breaks ?? []) as unknown as {
    break_in_selfie_path: string | null;
    break_out_selfie_path: string | null;
  }[]) {
    if (b.break_in_selfie_path) selfies.push(b.break_in_selfie_path);
    if (b.break_out_selfie_path) selfies.push(b.break_out_selfie_path);
  }
  return { selfies, proofs };
}

async function removeAttendanceMedia(paths: {
  selfies: string[];
  proofs: string[];
}): Promise<void> {
  try {
    const { createClient: createServiceClient } = await import(
      "@supabase/supabase-js"
    );
    const admin = createServiceClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!
    );
    for (let i = 0; i < paths.selfies.length; i += 100) {
      await admin.storage
        .from("attendance-selfies")
        .remove(paths.selfies.slice(i, i + 100));
    }
    if (paths.proofs.length > 0) {
      await admin.storage.from("late-proofs").remove(paths.proofs);
    }
  } catch (err) {
    console.error("[attendance] gagal hapus media storage", err);
  }
}

export async function deleteAttendanceLog(logId: string) {
  const role = await getCurrentRole();
  if (role !== "admin") return { error: "Forbidden" };

  const supabase = await createClient();

  // Kumpulkan path media SEBELUM delete (sesudahnya baris hilang).
  const media = await collectAttendanceMediaPaths(supabase, [logId]);

  // Delete related overtime requests first
  await supabase.from("overtime_requests").delete().eq("attendance_log_id", logId);

  const { error } = await supabase
    .from("attendance_logs")
    .delete()
    .eq("id", logId);

  if (error) return { error: error.message };

  await removeAttendanceMedia(media);

  revalidatePath("/admin/attendance");
  return {};
}

/**
 * Batch-delete attendance logs. Cascades overtime_requests cleanup by id.
 * Caps the batch at 500 ids to keep the in-query array size sane — the UI
 * has a page size of 25, so in practice the selection rarely approaches
 * the cap.
 */
export async function deleteAttendanceLogsBulk(logIds: string[]) {
  const role = await getCurrentRole();
  if (role !== "admin") return { error: "Forbidden", deleted: 0 };

  const ids = Array.from(new Set(logIds.filter(Boolean)));
  if (ids.length === 0) return { error: "No records selected", deleted: 0 };
  if (ids.length > 500) return { error: "Too many records selected (max 500)", deleted: 0 };

  const supabase = await createClient();

  // Kumpulkan path media SEBELUM delete (break logs ikut CASCADE).
  const media = await collectAttendanceMediaPaths(supabase, ids);

  // Clean dependents first — FK isn't set to ON DELETE CASCADE on
  // overtime_requests, so we drop them by id rather than rely on the DB.
  await supabase.from("overtime_requests").delete().in("attendance_log_id", ids);

  const { error, count } = await supabase
    .from("attendance_logs")
    .delete({ count: "exact" })
    .in("id", ids);

  if (error) return { error: error.message, deleted: 0 };

  await removeAttendanceMedia(media);

  revalidatePath("/admin/attendance");
  return { deleted: count ?? ids.length };
}

// ---------------------------------------------------------------------------
// Admin override — overwrite attendance_logs row. Admin boleh koreksi jam
// check-in/check-out, status, late_minutes, overtime, dan catatan-catatan
// setelah karyawan submit (mis. karyawan salah record, lupa checkout
// dan baru ingat setelah sehari, dll). Dibatasi admin-only via RLS +
// guard di sini.
// ---------------------------------------------------------------------------

interface AdminUpdateAttendancePayload {
  attendanceLogId: string;
  /** HH:mm di timezone admin. Null/undefined = tidak diubah. */
  checkInTime?: string | null;
  /** HH:mm di timezone admin. Null = unset (jadi belum checkout). */
  checkOutTime?: string | null;
  status?: "on_time" | "late" | "late_excused" | "flexible" | null;
  lateMinutes?: number | null;
  isOvertime?: boolean | null;
  overtimeMinutes?: number | null;
  overtimeStatus?: "approved" | "pending" | "rejected" | null;
  lateCheckoutReason?: string | null;
  lateProofAdminNote?: string | null;
}

export async function adminUpdateAttendanceLog(
  payload: AdminUpdateAttendancePayload
) {
  const user = await getCurrentUser();
  if (!user) return { error: "Not authenticated" };
  const role = await getCurrentRole();
  if (role !== "admin") return { error: "Forbidden" };

  const supabase = await createClient();
  const { data: log } = await supabase
    .from("attendance_logs")
    .select("id, user_id, date, checked_in_at, status, late_minutes")
    .eq("id", payload.attendanceLogId)
    .single();
  if (!log) return { error: "Attendance record not found." };

  // Memaafkan telat (status dimaafkan, atau menurunkan menit telat pada log yang masih telat)
  // diputuskan kepala langsung karyawan itu. Admin tetap bisa mengoreksi data lain,
  // dan memaafkan hanya untuk bawahan langsungnya sendiri.
  if (
    waivesLate({
      currentStatus: log.status,
      currentLateMinutes: Number(log.late_minutes ?? 0),
      nextStatus: payload.status,
      nextLateMinutes: payload.lateMinutes,
    }) &&
    !(await isLeaderOf(user.id, log.user_id))
  ) {
    return {
      error:
        "Telat hanya bisa dimaafkan atau dikurangi oleh kepala langsung karyawan ini lewat izin atau bukti telat.",
    };
  }

  const settings = await getCachedAttendanceSettings();
  const timezone = settings?.timezone ?? "Asia/Jakarta";

  // Build patch object — hanya sertakan field yang diubah.
  const patch: Record<string, unknown> = {};

  // Check-in efektif (instant) sebagai acuan resolusi checkout
  // cross-midnight: pakai jam check-in baru kalau diubah, selain itu
  // pakai yang sudah tersimpan.
  let effectiveCheckIn = new Date(log.checked_in_at);

  if (payload.checkInTime !== undefined && payload.checkInTime !== null) {
    const inst = hhmmToInstant(log.date, payload.checkInTime, timezone);
    if (!inst) return { error: "Format jam check-in tidak valid (HH:mm)." };
    patch.checked_in_at = inst.toISOString();
    effectiveCheckIn = inst;
  }

  if (payload.checkOutTime !== undefined) {
    if (payload.checkOutTime === null || payload.checkOutTime === "") {
      patch.checked_out_at = null;
    } else {
      // resolveCheckoutInstant otomatis me-roll ke hari berikutnya kalau
      // jam checkout lebih awal dari jam check-in (shift lewat tengah
      // malam), dan menjamin hasilnya setelah check-in — jadi tak perlu
      // lagi validasi "checkout harus SETELAH check-in" terpisah.
      const resolved = resolveCheckoutInstant(
        effectiveCheckIn,
        payload.checkOutTime,
        timezone
      );
      if (!resolved.ok) return { error: resolved.error };
      patch.checked_out_at = resolved.instant.toISOString();
    }
  } else if (patch.checked_in_at) {
    // Hanya check-in yang diubah (checkout tidak disentuh): pastikan
    // check-in baru tetap sebelum checkout existing. Perbandingan absolut
    // — checkout lewat tengah malam = waktu absolut lebih besar → lolos.
    const existingCheckout = (
      await supabase
        .from("attendance_logs")
        .select("checked_out_at")
        .eq("id", payload.attendanceLogId)
        .single()
    ).data?.checked_out_at;
    if (
      existingCheckout &&
      effectiveCheckIn.getTime() >=
        new Date(existingCheckout as string).getTime()
    ) {
      return { error: "Jam check-in harus SEBELUM jam checkout existing." };
    }
  }

  if (payload.status !== undefined && payload.status !== null) patch.status = payload.status;
  if (payload.lateMinutes !== undefined && payload.lateMinutes !== null) {
    if (!Number.isFinite(payload.lateMinutes) || payload.lateMinutes < 0) {
      return { error: "late_minutes tidak valid." };
    }
    patch.late_minutes = Math.round(payload.lateMinutes);
  }
  if (payload.isOvertime !== undefined && payload.isOvertime !== null) {
    patch.is_overtime = payload.isOvertime;
  }
  if (payload.overtimeMinutes !== undefined && payload.overtimeMinutes !== null) {
    if (!Number.isFinite(payload.overtimeMinutes) || payload.overtimeMinutes < 0) {
      return { error: "overtime_minutes tidak valid." };
    }
    patch.overtime_minutes = Math.round(payload.overtimeMinutes);
  }
  if (payload.overtimeStatus !== undefined) patch.overtime_status = payload.overtimeStatus;
  if (payload.lateCheckoutReason !== undefined) {
    patch.late_checkout_reason = payload.lateCheckoutReason?.trim() || null;
  }
  if (payload.lateProofAdminNote !== undefined) {
    patch.late_proof_admin_note = payload.lateProofAdminNote?.trim() || null;
  }

  if (Object.keys(patch).length === 0) {
    return { error: "Tidak ada perubahan." };
  }

  patch.updated_at = new Date().toISOString();

  // Cast ke `any` karena Supabase typegen strict kolom-demi-kolom;
  // kita sudah validasi masing-masing key di atas, jadi aman.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { error } = await supabase
    .from("attendance_logs")
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    .update(patch as any)
    .eq("id", payload.attendanceLogId);
  if (error) return { error: error.message };

  revalidatePath("/admin/attendance");
  return { ok: true as const };
}

// ---------------------------------------------------------------------------
// Late Checkout — fill in missed checkout for a previous day
// ---------------------------------------------------------------------------

interface LateCheckoutPayload {
  attendanceLogId: string;
  checkoutTime: string; // HH:mm format
  reason: string;
  isOvertime?: boolean;
  overtimeReason?: string;
}

export async function lateCheckout(payload: LateCheckoutPayload) {
  const user = await getCurrentUser();
  if (!user) return { error: "Not authenticated" };

  if (!payload.reason.trim()) {
    return { error: "A reason is required for late checkout." };
  }

  const supabase = await createClient();

  // Verify the log belongs to this user and has no checkout
  const { data: log } = await supabase
    .from("attendance_logs")
    .select(
      "id, user_id, date, checked_in_at, checked_out_at, total_break_minutes"
    )
    .eq("id", payload.attendanceLogId)
    .single();

  if (!log) return { error: "Attendance record not found." };
  if (log.user_id !== user.id) return { error: "You can only edit your own records." };
  if (log.checked_out_at) return { error: "This record already has a checkout time." };

  // Build checkout datetime from the log's date + provided time
  const [hours, minutes] = payload.checkoutTime.split(":").map(Number);
  if (isNaN(hours) || isNaN(minutes) || hours < 0 || hours > 23 || minutes < 0 || minutes > 59) {
    return { error: "Invalid checkout time." };
  }

  // Resolve timezone so the user's "HH:mm" is interpreted in their local TZ,
  // not the server's UTC. Without this, "07:12" Jakarta gets saved as 07:12 UTC
  // and displays as 14:12 after the +07:00 offset is re-applied.
  const settings = await getCachedAttendanceSettings();
  const timezone = settings?.timezone ?? "Asia/Jakarta";

  const checkinDate = new Date(log.checked_in_at);

  // Resolusi jam checkout terhadap check-in. Kalau jam checkout lebih
  // awal dari jam check-in (mis. check-in 22:00, checkout 01:00), helper
  // me-roll ke hari berikutnya (shift lewat tengah malam) — inilah jalur
  // utama "belum sign-out sampai lewat tengah malam, isi manual".
  const resolved = resolveCheckoutInstant(
    checkinDate,
    payload.checkoutTime,
    timezone
  );
  if (!resolved.ok) {
    return { error: resolved.error };
  }
  const checkoutDate = resolved.instant;

  // Compute overtime if requested (same logic as checkOut)
  const isOvertime = payload.isOvertime ?? false;
  const overtimeReason = payload.overtimeReason ?? "";

  const { data: profile } = await supabase
    .from("profiles")
    .select(
      "is_flexible_schedule, work_start_time, work_end_time, work_hours_overrides, break_enabled, break_windows"
    )
    .eq("id", user.id)
    .single();
  const workHours = workHoursOn(profile, log.date);

  // Sama dengan `checkOut`: lembur = kerja bersih di atas standar bersih
  // harian (pure duration, tahan timezone — tak perlu shift wall-clock).
  let overtimeMinutes = 0;
  if (isOvertime && !profile?.is_flexible_schedule) {
    overtimeMinutes = computeOvertimeMinutes({
      checkedInAt: checkinDate,
      checkedOutAt: checkoutDate,
      totalBreakMinutes: log.total_break_minutes ?? 0,
      workStartTime: workHours.start,
      workEndTime: workHours.end,
      breakWindows: profile?.break_enabled
        ? parseBreakWindows(profile.break_windows)
        : [],
      breakEnabled: profile?.break_enabled ?? false,
      isFlexible: false,
      timezone,
    });
  }

  // Service role (SM-7); filter meniru RLS lama `attendance_update_own`.
  const writer = createAdminClient();
  const { data, error } = await writer
    .from("attendance_logs")
    .update({
      checked_out_at: checkoutDate.toISOString(),
      late_checkout_reason: payload.reason.trim(),
      is_overtime: isOvertime && overtimeMinutes > 0,
      overtime_minutes: isOvertime ? overtimeMinutes : 0,
      overtime_status: isOvertime && overtimeMinutes > 0 ? "pending" : null,
      updated_at: new Date().toISOString(),
    })
    .eq("id", log.id)
    .eq("user_id", user.id)
    .is("checked_out_at", null)
    .select()
    .single();

  if (error) return { error: error.message };

  // If overtime was claimed, create an overtime request
  if (isOvertime && overtimeMinutes > 0 && data) {
    await writer.from("overtime_requests").insert({
      attendance_log_id: data.id,
      user_id: user.id,
      date: log.date,
      overtime_minutes: overtimeMinutes,
      reason: overtimeReason || "No reason provided",
    });
  }

  revalidatePath("/dashboard");
  revalidatePath("/attendance");
  return { data };
}

export async function getTodayAttendance() {
  const user = await getCurrentUser();
  if (!user) return null;

  const supabase = await createClient();
  const { data } = await supabase
    .from("attendance_logs")
    .select("*")
    .eq("user_id", user.id)
    .eq("date", jakartaDateString(new Date()))
    .maybeSingle();

  return data;
}

export interface MissedCheckout {
  id: string;
  date: string;
  checkedInAt: string;
}

/**
 * Hari yang SUDAH lewat dengan check-in tapi tanpa check-out — untuk
 * peringatan di beranda karyawan. Tanpa check-out hari itu tidak dihitung
 * sebagai hari kerja dan mengurangi gaji prorata.
 *
 * Dua pengaman supaya tidak menuduh orang yang memang masih bekerja:
 *  - hari berjalan dikecualikan;
 *  - baris yang check-in-nya < 16 jam lalu dianggap masih shift
 *    (mis. check-in 22:00, jam 02:00 belum pulang) — shift sehari tidak
 *    sepanjang itu, jadi lewat 16 jam baru dianggap lupa.
 * Jendela 60 hari: yang lebih tua urusan koreksi admin, bukan peringatan
 * harian yang menempel selamanya.
 */
export async function getMyMissedCheckouts(): Promise<MissedCheckout[]> {
  const user = await getCurrentUser();
  if (!user) return [];

  const now = Date.now();
  const today = jakartaDateString(new Date(now));
  const since = jakartaDateString(new Date(now - 60 * 86_400_000));
  const shiftCutoff = new Date(now - 16 * 3_600_000).toISOString();

  const supabase = await createClient();
  const { data } = await supabase
    .from("attendance_logs")
    .select("id, date, checked_in_at")
    .eq("user_id", user.id)
    .not("checked_in_at", "is", null)
    .is("checked_out_at", null)
    .gte("date", since)
    .lt("date", today)
    .lt("checked_in_at", shiftCutoff)
    .order("date", { ascending: true });

  return (data ?? []).map((r) => ({
    id: r.id,
    date: r.date as string,
    checkedInAt: r.checked_in_at as string,
  }));
}

export async function getMyAttendanceLogs(limit = 30) {
  const user = await getCurrentUser();
  if (!user) return [];

  const supabase = await createClient();
  const { data } = await supabase
    .from("attendance_logs")
    .select("*")
    .eq("user_id", user.id)
    .order("date", { ascending: false })
    .limit(limit);

  return data ?? [];
}

/** Whitelisted sort keys for the admin attendance recap. Anything outside
 *  this set falls back to the default (date desc, checked_in_at desc).
 *  Using a foreign-table column for "employee" requires the special
 *  `foreignTable` syntax on `.order()`. */
export type AdminAttendanceSortKey =
  | "date"
  | "checked_in_at"
  | "checked_out_at"
  | "status"
  | "employee";

export async function getAllAttendanceLogs(params: {
  startDate?: string;
  endDate?: string;
  userId?: string;
  /** Optional set of user IDs (e.g. resolved from a BU filter). Combines
   *  with `userId` if both are provided — the row must satisfy both. */
  userIds?: string[];
  statusFilter?: string;
  page?: number;
  pageSize?: number;
  sortBy?: AdminAttendanceSortKey;
  sortDir?: "asc" | "desc";
}) {
  // Cached helpers dedupe against the page's own auth check.
  const role = await getCurrentRole();
  if (role !== "admin") return { data: [], count: 0 };

  const supabase = await createClient();

  const {
    startDate,
    endDate,
    userId,
    userIds,
    statusFilter,
    page = 1,
    pageSize = 25,
    sortBy,
    sortDir = "desc",
  } = params;

  // Empty userIds (BU filter that resolved to nobody) → short-circuit.
  if (userIds && userIds.length === 0) return { data: [], count: 0 };

  let query = supabase
    .from("attendance_logs")
    .select(
      `
      *,
      profiles!inner(full_name, email, avatar_url, avatar_seed, position),
      attendance_locations:matched_location_id(name)
    `,
      { count: "exact" }
    );

  // Apply sort. When an explicit sortBy lands, use it; otherwise keep the
  // default (newest first + tiebreak by checked_in_at).
  const ascending = sortDir === "asc";
  if (sortBy === "employee") {
    query = query.order("full_name", { referencedTable: "profiles", ascending });
  } else if (sortBy === "date") {
    query = query.order("date", { ascending });
  } else if (sortBy === "checked_in_at") {
    query = query.order("checked_in_at", { ascending });
  } else if (sortBy === "checked_out_at") {
    // nullsFirst false so still-checked-in rows sink to the bottom when
    // ascending — usually what the admin wants.
    query = query.order("checked_out_at", { ascending, nullsFirst: false });
  } else if (sortBy === "status") {
    query = query.order("status", { ascending });
  } else {
    query = query
      .order("date", { ascending: false })
      .order("checked_in_at", { ascending: false });
  }

  if (startDate) query = query.gte("date", startDate);
  if (endDate) query = query.lte("date", endDate);
  if (userId) query = query.eq("user_id", userId);
  if (userIds && userIds.length > 0) query = query.in("user_id", userIds);
  if (statusFilter && statusFilter !== "all")
    query = query.eq("status", statusFilter as "on_time" | "late" | "late_excused" | "flexible" | "unknown");

  const from = (page - 1) * pageSize;
  const to = from + pageSize - 1;
  query = query.range(from, to);

  const { data, count, error } = await query;

  if (error) return { data: [], count: 0 };
  return { data: data ?? [], count: count ?? 0 };
}

export async function getMyAttendanceSummary(month: number, year: number) {
  const user = await getCurrentUser();
  if (!user) return null;

  const supabase = await createClient();

  const startDate = `${year}-${String(month).padStart(2, "0")}-01`;
  const lastDay = new Date(year, month, 0).getDate();
  const endDate = `${year}-${String(month).padStart(2, "0")}-${String(lastDay).padStart(2, "0")}`;

  const { data: logs } = await supabase
    .from("attendance_logs")
    .select("checked_in_at, checked_out_at, status, late_minutes, is_overtime, overtime_minutes, overtime_status")
    .eq("user_id", user.id)
    .gte("date", startDate)
    .lte("date", endDate)
    .order("date", { ascending: false });

  if (!logs) return null;

  let totalWorkingMs = 0;
  let onTimeCount = 0;
  let lateCount = 0;
  let lateExcusedCount = 0;
  let flexibleCount = 0;
  let approvedOvertimeMinutes = 0;

  for (const log of logs) {
    if (log.checked_out_at) {
      totalWorkingMs +=
        new Date(log.checked_out_at).getTime() -
        new Date(log.checked_in_at).getTime();
    }

    switch (log.status) {
      case "on_time":
        onTimeCount++;
        break;
      case "late":
        lateCount++;
        break;
      case "late_excused":
        lateExcusedCount++;
        break;
      case "flexible":
        flexibleCount++;
        break;
    }

    if (log.overtime_status === "approved" && log.overtime_minutes > 0) {
      approvedOvertimeMinutes += log.overtime_minutes;
    }
  }

  const totalWorkingHours = Math.round((totalWorkingMs / 3_600_000) * 10) / 10;

  return {
    totalWorkingHours,
    onTimeCount,
    lateCount,
    lateExcusedCount,
    flexibleCount,
    approvedOvertimeMinutes,
    totalDays: logs.length,
  };
}

/** Get all employee profiles (id + name) for admin dropdown filters.
 *  Investors are managed only on /admin/investors and are never part of
 *  attendance/location assignment — keep them out of every employee picker. */
export async function getAllEmployees() {
  const supabase = await createClient();

  const { data } = await supabase
    .from("profiles")
    .select("id, full_name, email")
    .neq("role", "investor")
    .order("full_name", { ascending: true });

  return data ?? [];
}

// ─────────────────────────────────────────────────────────────────────
// Admin attendance Hi-Fi additions: Recap summary + Live timeline
// ─────────────────────────────────────────────────────────────────────

export interface AttendanceMonthSummary {
  loggedHours: number;
  onTimeRate: number; // 0..1
  totalLogs: number;
  /** All late incidents — `status IN ('late', 'late_excused')`.
   *  Includes both forgiven and not-yet-forgiven. */
  lateCount: number;
  /** Late incidents the admin has forgiven — `status = 'late_excused'`.
   *  `reviewLateProof(approved)` flips `late` → `late_excused`, so this
   *  count tracks the forgiven subset of `lateCount`. */
  approvedLateCount: number;
}

/**
 * Aggregate stats shown above the Recap table. One SELECT scoped by
 * date range and (optionally) a list of user IDs that the shared top
 * filter resolved (single employee or all employees in a BU).
 */
export async function getAttendanceMonthSummary(
  startDate: string,
  endDate: string,
  opts?: { userIds?: string[] | null }
): Promise<AttendanceMonthSummary> {
  const role = await getCurrentRole();
  const empty: AttendanceMonthSummary = {
    loggedHours: 0,
    onTimeRate: 0,
    totalLogs: 0,
    lateCount: 0,
    approvedLateCount: 0,
  };
  if (role !== "admin") return empty;

  const supabase = await createClient();
  // userIds === [] means "filter resolved to no employees" — return
  // empty rather than running an unscoped query.
  if (opts?.userIds && opts.userIds.length === 0) return empty;

  let query = supabase
    .from("attendance_logs")
    .select("status, checked_in_at, checked_out_at")
    .gte("date", startDate)
    .lte("date", endDate);
  if (opts?.userIds && opts.userIds.length > 0) {
    query = query.in("user_id", opts.userIds);
  }
  const { data } = await query;

  const logs = data ?? [];
  let loggedMs = 0;
  let onTime = 0;
  let late = 0;
  let approvedLate = 0;
  for (const l of logs) {
    if (l.checked_out_at) {
      loggedMs +=
        new Date(l.checked_out_at).getTime() -
        new Date(l.checked_in_at).getTime();
    }
    if (l.status === "on_time" || l.status === "flexible" || l.status === "bonus") onTime++;
    else if (l.status === "late") late++;
    else if (l.status === "late_excused") {
      late++; // still a late incident, just one the admin forgave
      approvedLate++;
    }
  }
  return {
    loggedHours: Math.round(loggedMs / 3_600_000),
    onTimeRate: logs.length === 0 ? 0 : onTime / logs.length,
    totalLogs: logs.length,
    lateCount: late,
    approvedLateCount: approvedLate,
  };
}

export interface LiveAttendanceRow {
  userId: string;
  fullName: string;
  position: string | null;
  businessUnit: string | null;
  locationName: string | null;
  avatarUrl: string | null;
  avatarSeed: string | null;
  status: "in" | "late" | "done" | "absent" | "sched" | "off";
  checkedInAt: string | null;
  checkedOutAt: string | null;
  /** Hour float, e.g. 9.0 = 09:00, 8.5 = 08:30. Null when employee has
   *  no scheduled start (flexible schedule). */
  scheduledStart: number | null;
}

export interface LiveAttendanceSnapshot {
  rows: LiveAttendanceRow[];
  nowIso: string;
  todayIso: string;
  counts: {
    in: number;
    late: number;
    absent: number;
    sched: number;
    total: number;
  };
}

/** Convert "HH:MM:SS" → hour float. Returns null on bad input. */
function parseHourFloat(t: string | null | undefined): number | null {
  if (!t) return null;
  const [hStr, mStr] = t.split(":");
  const h = Number(hStr);
  const m = Number(mStr ?? "0");
  if (!Number.isFinite(h)) return null;
  return h + m / 60;
}

/**
 * Live attendance snapshot for today — drives the Gantt-style timeline
 * on the Live tab. One query for active employees + one for today's
 * logs; status derived in-memory.
 */
export async function getLiveAttendanceToday(): Promise<LiveAttendanceSnapshot> {
  const role = await getCurrentRole();
  const settings = await getCachedAttendanceSettings();
  const tz = settings?.timezone ?? "Asia/Jakarta";
  const now = new Date();
  const todayIso = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
  const empty: LiveAttendanceSnapshot = {
    rows: [],
    nowIso: now.toISOString(),
    todayIso,
    counts: { in: 0, late: 0, absent: 0, sched: 0, total: 0 },
  };
  if (role !== "admin") return empty;

  const supabase = await createClient();
  const [empRes, logsRes] = await Promise.all([
    supabase
      .from("profiles")
      .select(
        "id, full_name, avatar_url, avatar_seed, position, business_unit, work_start_time, work_hours_overrides, is_flexible_schedule, is_active, payslip_excluded"
      )
      .neq("role", "investor")
      .eq("is_active", true)
      .eq("payslip_excluded", false)
      .order("full_name"),
    supabase
      .from("attendance_logs")
      .select(
        "user_id, status, checked_in_at, checked_out_at, attendance_locations:matched_location_id(name)"
      )
      .eq("date", todayIso),
  ]);

  const employees = empRes.data ?? [];
  const logs = (logsRes.data ?? []) as Array<{
    user_id: string;
    status: string;
    checked_in_at: string;
    checked_out_at: string | null;
    attendance_locations: { name: string } | null;
  }>;
  const logByUser = new Map<string, (typeof logs)[number]>();
  for (const l of logs) logByUser.set(l.user_id, l);

  // Local hour float in org tz — for deciding "late" vs "scheduled"
  const nowHourLocal = (() => {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hour: "numeric",
      minute: "numeric",
      hour12: false,
    }).formatToParts(now);
    const h = Number(parts.find((p) => p.type === "hour")?.value ?? "0");
    const m = Number(parts.find((p) => p.type === "minute")?.value ?? "0");
    return h + m / 60;
  })();

  const rows: LiveAttendanceRow[] = employees.map((e) => {
    const log = logByUser.get(e.id);
    const scheduledStart = e.is_flexible_schedule
      ? null
      : parseHourFloat(workHoursOn(e, todayIso).start);
    let status: LiveAttendanceRow["status"];
    if (log) {
      if (log.checked_out_at) status = "done";
      else if (log.status === "late") status = "late";
      else status = "in";
    } else if (scheduledStart != null) {
      status = nowHourLocal >= scheduledStart ? "absent" : "sched";
    } else {
      // Flexible schedule employee with no log yet — treat as scheduled
      // until they check in (avoids over-flagging absent).
      status = "sched";
    }
    return {
      userId: e.id,
      fullName: e.full_name,
      position: e.position || null,
      businessUnit: e.business_unit ?? null,
      locationName: log?.attendance_locations?.name ?? null,
      avatarUrl: e.avatar_url,
      avatarSeed: e.avatar_seed,
      status,
      checkedInAt: log?.checked_in_at ?? null,
      checkedOutAt: log?.checked_out_at ?? null,
      scheduledStart,
    };
  });

  // Sort: in/late first, then sched, then done, then absent, then off.
  // Within each bucket: by scheduled start asc, then name.
  const ORDER: Record<LiveAttendanceRow["status"], number> = {
    in: 0,
    late: 1,
    sched: 2,
    done: 3,
    absent: 4,
    off: 5,
  };
  rows.sort((a, b) => {
    if (a.status !== b.status) return ORDER[a.status] - ORDER[b.status];
    const sa = a.scheduledStart ?? 99;
    const sb = b.scheduledStart ?? 99;
    if (sa !== sb) return sa - sb;
    return a.fullName.localeCompare(b.fullName);
  });

  const counts = {
    in: rows.filter((r) => r.status === "in").length,
    late: rows.filter((r) => r.status === "late").length,
    absent: rows.filter((r) => r.status === "absent").length,
    sched: rows.filter((r) => r.status === "sched").length,
    total: rows.length,
  };

  return { rows, nowIso: now.toISOString(), todayIso, counts };
}


/**
 * Admin per-log workday classification override. Flipping `bonusDay`
 * to true marks the row as a non-workday entry (status="bonus",
 * late_minutes=0, no late penalty). Flipping back to false recomputes
 * status + late_minutes against the row's `checked_in_at` and the
 * employee's `work_start_time` / grace at that moment.
 *
 * Independent of `workday_check_enabled` — admin can flip any single
 * log without changing the per-employee feature toggle.
 */
export async function setLogWorkdayClassification(
  logId: string,
  bonusDay: boolean
): Promise<{ ok: true } | { error: string }> {
  const role = await getCurrentRole();
  if (role !== "admin") return { error: "Forbidden" };

  const supabase = await createClient();
  const { data: log } = await supabase
    .from("attendance_logs")
    .select("id, user_id, date, checked_in_at, status, late_minutes")
    .eq("id", logId)
    .maybeSingle();
  if (!log) return { error: "Log tidak ditemukan." };

  if (bonusDay) {
    // "Tandai bonus" menghapus telat hari itu, jadi hanya sah untuk hari di luar jadwal kerja
    // karyawan atau hari libur nasional. Hari kerja biasa yang telat dimaafkan kepalanya.
    const { data: member } = await supabase
      .from("profiles")
      .select("workdays")
      .eq("id", log.user_id)
      .maybeSingle();
    const tz = (await getCachedAttendanceSettings())?.timezone ?? "Asia/Jakarta";
    const dow = jakartaDayOfWeek(new Date(log.checked_in_at), tz);
    const { data: holiday } = await supabase
      .from("national_holidays")
      .select("id")
      .eq("holiday_date", jakartaDateString(new Date(log.checked_in_at)))
      .maybeSingle();
    if (
      !bonusDayAllowed({
        workdaysMask: member?.workdays ?? null,
        dayOfWeek: dow,
        isNationalHoliday: !!holiday,
      })
    ) {
      return {
        error:
          "Hari ini hari kerja karyawan. Hari bonus hanya untuk hari di luar jadwal atau libur nasional. Telat di hari kerja dimaafkan kepalanya.",
      };
    }
    const { error } = await supabase
      .from("attendance_logs")
      .update({
        bonus_day: true,
        status: "bonus",
        late_minutes: 0,
        late_proof_status: null,
        late_proof_admin_note: null,
      })
      .eq("id", logId);
    if (error) return { error: error.message };
  } else {
    // Recompute status + late_minutes against the employee's schedule
    // at the time of the original check-in. Same helper the runtime uses.
    // `is_early_arrival` is intentionally not refreshed here — it was
    // stamped at the original check-in and feeds OT math; flipping the
    // workday classification shouldn't retroactively shift OT credit.
    const { data: profile } = await supabase
      .from("profiles")
      .select(
        "is_flexible_schedule, work_start_time, work_hours_overrides, grace_period_min, workday_check_enabled, workdays"
      )
      .eq("id", log.user_id)
      .maybeSingle();
    const settings = await getCachedAttendanceSettings();
    const tz = settings?.timezone ?? "Asia/Jakarta";
    const recomputed = profile
      ? computeCheckInStatus(
          new Date(log.checked_in_at),
          {
            work_start_time: workHoursOn(profile, log.date).start,
            grace_period_min: profile.grace_period_min,
            workday_check_enabled: profile.workday_check_enabled,
            workdays: profile.workdays,
          },
          tz,
          profile.is_flexible_schedule
        )
      : { status: "unknown" as const, late_minutes: 0, bonus_day: false };
    const { error } = await supabase
      .from("attendance_logs")
      .update({
        bonus_day: recomputed.bonus_day,
        status: recomputed.status,
        late_minutes: recomputed.late_minutes,
      })
      .eq("id", logId);
    if (error) return { error: error.message };
  }
  revalidatePath("/admin/attendance");
  revalidatePath("/attendance");
  return { ok: true };
}
