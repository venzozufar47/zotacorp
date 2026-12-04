"use server";

import { headers } from "next/headers";
import { checkCronAuth } from "@/lib/utils/cron-auth";
import { createClient as createAdminClient } from "@/lib/supabase/factory";
import { createClient } from "@/lib/supabase/server";
import { getCurrentRole } from "@/lib/supabase/cached";
import { computeStreak } from "@/lib/utils/streak";
import { sendCelebrationPush } from "@/lib/celebrations/push-log";
import { renderWaTemplate } from "@/lib/whatsapp/templates";
import type { Database } from "@/lib/supabase/types";

/**
 * Aggregate per-employee monitoring data untuk admin tab baru:
 *  - Streak presensi (current + personal best + last milestone)
 *  - Tanggal ulang tahun + last greeted
 *  - Tanggal mulai kerja + last anniversary greeted + tahun berjalan
 *  - Riwayat push notification terkait perayaan (birthday/anniversary/streak)
 *
 * Sekuritas: admin-only (dipanggil dari halaman /admin yang sudah
 * gate-nya `role === "admin"`).
 */

export interface EmployeeMonitoringRow {
  id: string;
  fullName: string;
  nickname: string | null;
  // Streak
  streakCurrent: number;
  streakPersonalBest: number;
  streakLastMilestone: number;
  // Birthday
  dateOfBirth: string | null;
  birthdayThisYear: string | null;
  daysToBirthday: number | null;
  birthdayLastGreeted: string | null;
  // Anniversary
  firstDayOfWork: string | null;
  anniversaryThisYear: string | null;
  daysToAnniversary: number | null;
  anniversaryLastGreeted: string | null;
  yearsOfService: number;
  // Kesehatan push notification (lihat komentar di listEmployeeMonitoring)
  pushDeviceCount: number;
  pushLastClickedAt: string | null;
  pushExempt: boolean;
  // Riwayat push perayaan (celebration_push_logs)
  recentNotifications: CelebrationLogEntry[];
  /**
   * Notice yang seharusnya tampil ke admin: push perayaan yang
   * berdasarkan data DB seharusnya sudah dikirim tapi tidak terdeteksi
   * di `celebration_push_logs` (atau memang belum dikirim padahal
   * sudah lewat tanggalnya). Tujuan: highlight gap supaya admin bisa
   * resend manual atau cek dispatcher.
   */
  notices: MonitoringNotice[];
}

export interface MonitoringNotice {
  kind:
    | "birthday_marked_no_log"
    | "anniversary_marked_no_log"
    | "birthday_passed_not_greeted"
    | "anniversary_passed_not_greeted"
    | "streak_milestone_no_push"
    | "no_push_subscription";
  message: string;
  date: string | null;
}

/**
 * Web app live mulai 2026-04-16. Sebelum tanggal itu tidak ada
 * dispatcher notifikasi, jadi notice "belum di-greet" untuk event yang
 * tanggalnya < APP_LIVE_DATE di-suppress (false-positive).
 */
const APP_LIVE_DATE = "2026-04-16";

/**
 * Tanggal `celebration_push_logs` mulai ditulis (migration 151, pengganti
 * `whatsapp_send_logs` yang sudah mati). Event yang di-mark "sudah
 * di-greet" SEBELUM tanggal ini tidak akan pernah punya baris log — itu
 * bukan gap sungguhan, cuma histori dari sebelum tabel ini ada. Notice
 * "marked_no_log" HANYA dicek utk tanggal >= ini.
 */
const CELEBRATION_LOG_LIVE_DATE = "2026-09-22";

export interface CelebrationLogEntry {
  id: string;
  eventType: string;
  status: string;
  errorMessage: string | null;
  body: string;
  sentAt: string;
}

function todayIsoInTz(timezone: string): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

function daysUntil(targetIso: string, todayIso: string): number {
  const t = new Date(`${todayIso}T00:00:00Z`).getTime();
  const x = new Date(`${targetIso}T00:00:00Z`).getTime();
  return Math.round((x - t) / (1000 * 60 * 60 * 24));
}

/**
 * Hitung tanggal MM-DD `dob` di tahun ini (atau next-year kalau sudah
 * lewat). Feb-29 di tahun non-leap → fallback ke Feb-28.
 */
/**
 * Tanggal occurrence di tahun berjalan (tidak roll-forward ke next
 * year), untuk cek "sudah lewat di tahun ini?". Feb-29 → Feb-28 di
 * non-leap.
 */
function sameYearOccurrence(mmdd: string, todayIso: string): string | null {
  const [, m, d] = mmdd.split("-").map(Number);
  if (!m || !d) return null;
  const yearNow = Number(todayIso.slice(0, 4));
  const isLeap =
    (yearNow % 4 === 0 && yearNow % 100 !== 0) || yearNow % 400 === 0;
  const day = m === 2 && d === 29 && !isLeap ? 28 : d;
  const month = m === 2 && d === 29 && !isLeap ? 2 : m;
  return `${yearNow}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function nextOccurrence(mmdd: string, todayIso: string): {
  thisYear: string;
  daysAhead: number;
} {
  const [, m, d] = mmdd.split("-").map(Number);
  const todayDate = new Date(`${todayIso}T00:00:00Z`);
  const yearNow = todayDate.getUTCFullYear();
  const isLeap =
    (yearNow % 4 === 0 && yearNow % 100 !== 0) || yearNow % 400 === 0;
  const day = m === 2 && d === 29 && !isLeap ? 28 : d;
  const month = m === 2 && d === 29 && !isLeap ? 2 : m;
  let candidate = `${yearNow}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  let days = daysUntil(candidate, todayIso);
  if (days < 0) {
    // Sudah lewat tahun ini → tampilkan tahun depan
    candidate = `${yearNow + 1}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    days = daysUntil(candidate, todayIso);
  }
  return { thisYear: candidate, daysAhead: days };
}

/**
 * Hitung streak pakai utility resmi `computeStreak` — calendar gap
 * di-ignore (weekend / off-day diabaikan), hanya `on_time` consecutive
 * yang dihitung. Bukan compare ke today karena karyawan tidak absen
 * setiap kalender (weekend libur), implementasi naive sebelumnya
 * selalu return 0 untuk hampir semua orang.
 */
async function computeCurrentStreak(
  supabase: ReturnType<typeof createClient> extends Promise<infer C> ? C : never,
  userId: string,
  todayIso: string,
  storedPersonalBest: number,
  storedLastMilestone: number
): Promise<number> {
  // Tanpa .limit(): cap baris tetap membuat hitungan mentok begitu
  // rekam jejak nyata karyawan melebihi jendela itu, karena baris
  // bonus_day tetap makan slot tanpa pernah ikut dihitung (lihat
  // attendance.actions.ts::getMyStreak untuk kasus nyata yang ditemukan).
  const { data } = await supabase
    .from("attendance_logs")
    .select("date, status, bonus_day")
    .eq("user_id", userId)
    .lte("date", todayIso)
    .order("date", { ascending: false });
  if (!data || data.length === 0) return 0;
  const snap = computeStreak({
    logs: data.map((r) => ({
      date: r.date,
      status: (r.status as
        | "on_time"
        | "late"
        | "late_excused"
        | "flexible"
        | "bonus"
        | "unknown") ?? "unknown",
      bonus_day: r.bonus_day,
    })),
    storedPersonalBest,
    storedLastMilestone,
  });
  return snap.current;
}

export async function listEmployeeMonitoring(): Promise<{
  data: EmployeeMonitoringRow[];
  error?: string;
}> {
  const role = await getCurrentRole();
  if (role !== "admin") return { data: [], error: "Forbidden" };
  const supabase = await createClient();

  const { data: profiles, error: profErr } = await supabase
    .from("profiles")
    .select(
      "id, full_name, nickname, push_notification_exempt, role, date_of_birth, first_day_of_work, birthday_last_greeted, anniversary_last_greeted, streak_personal_best, streak_last_milestone"
    )
    .neq("role", "admin")
    .eq("is_active", true)
    .eq("is_test_account", false)
    .order("full_name");
  if (profErr) return { data: [], error: profErr.message };

  // Settings buat timezone
  const { data: settings } = await supabase
    .from("attendance_settings")
    .select("timezone")
    .limit(1)
    .maybeSingle();
  const tz = settings?.timezone ?? "Asia/Jakarta";
  const todayIso = todayIsoInTz(tz);
  const yearNow = Number(todayIso.slice(0, 4));

  // Push subscriptions per karyawan — dipakai utk notice
  // "no_push_subscription" DAN kartu "Kesehatan Push Notification".
  // `last_clicked_at` adalah satu-satunya bukti server-observable bahwa
  // push BENAR-BENAR nyampe & dibuka (server tidak bisa nanya browser
  // "izin notifikasi kamu masih aktif?" secara sinkron — subscription
  // row bisa saja jadi basi diam-diam kalau permission dicabut/browser
  // di-uninstall tanpa pernah gagal terkirim). Diisi service worker via
  // POST /api/push/click, lihat migration 152.
  const { data: subRows } = await supabase
    .from("push_subscriptions")
    .select("user_id, last_clicked_at");
  const subscribedIds = new Set((subRows ?? []).map((r) => r.user_id));
  const deviceCountByUser = new Map<string, number>();
  const lastClickByUser = new Map<string, string>();
  for (const r of subRows ?? []) {
    deviceCountByUser.set(r.user_id, (deviceCountByUser.get(r.user_id) ?? 0) + 1);
    if (r.last_clicked_at) {
      const prev = lastClickByUser.get(r.user_id);
      if (!prev || r.last_clicked_at > prev) {
        lastClickByUser.set(r.user_id, r.last_clicked_at);
      }
    }
  }

  // Batched celebration push logs: pull semua log 30 hari terakhir,
  // lalu group per-profile di JS (jumlah karyawan kecil, lebih murah
  // drpd window-function per-row via RPC).
  const { data: celebLogs } = await supabase
    .from("celebration_push_logs" as never)
    .select("id, recipient_profile_id, event_type, status, error_message, body, created_at")
    .order("created_at", { ascending: false })
    .limit(800);

  const logsByProfile = new Map<string, CelebrationLogEntry[]>();
  for (const log of (celebLogs ?? []) as unknown as Array<{
    id: string;
    recipient_profile_id: string;
    event_type: string;
    status: string;
    error_message: string | null;
    body: string;
    created_at: string;
  }>) {
    if (!log.recipient_profile_id) continue;
    const arr = logsByProfile.get(log.recipient_profile_id) ?? [];
    if (arr.length >= 10) continue;
    arr.push({
      id: log.id,
      eventType: log.event_type,
      status: log.status,
      errorMessage: log.error_message,
      body: log.body,
      sentAt: log.created_at,
    });
    logsByProfile.set(log.recipient_profile_id, arr);
  }

  // Untuk tiap profile, compute streak (paralel max 8 sekaligus
  // supaya tidak nge-flood DB).
  const rows: EmployeeMonitoringRow[] = [];
  const concurrency = 8;
  let idx = 0;
  type ProfileRow = NonNullable<typeof profiles>[number];
  async function processOne(p: ProfileRow) {
    const streak = await computeCurrentStreak(
      supabase,
      p.id,
      todayIso,
      p.streak_personal_best ?? 0,
      p.streak_last_milestone ?? 0
    );

    let birthdayThisYear: string | null = null;
    let daysToBirthday: number | null = null;
    if (p.date_of_birth) {
      const occ = nextOccurrence(p.date_of_birth, todayIso);
      birthdayThisYear = occ.thisYear;
      daysToBirthday = occ.daysAhead;
    }

    let anniversaryThisYear: string | null = null;
    let daysToAnniversary: number | null = null;
    let yearsOfService = 0;
    if (p.first_day_of_work) {
      const occ = nextOccurrence(p.first_day_of_work, todayIso);
      anniversaryThisYear = occ.thisYear;
      daysToAnniversary = occ.daysAhead;
      const startYear = Number(p.first_day_of_work.slice(0, 4));
      yearsOfService = Math.max(0, yearNow - startYear);
    }

    // Detect missing push log notices.
    const notices: MonitoringNotice[] = [];
    const profLogs = logsByProfile.get(p.id) ?? [];

    // Tidak ada device push-subscribed → semua dispatcher (birthday,
    // anniversary, streak) tidak punya target. Notice paling priority
    // krn jadi root cause notice lain di bawah. Karyawan yang memang
    // di-exempt (push_notification_exempt) sengaja tidak di-flag.
    if (!subscribedIds.has(p.id) && !p.push_notification_exempt) {
      notices.push({
        kind: "no_push_subscription",
        message:
          "Belum ada device dengan push notification aktif. Tidak ada notifikasi otomatis (ulang tahun / anniversary / streak) yang bisa terkirim ke karyawan ini.",
        date: null,
      });
    }
    const hasBirthdayLogIso = (iso: string) =>
      profLogs.some(
        (l) => l.eventType === "birthday_morning" && l.sentAt.slice(0, 10) === iso
      );
    const hasAnniversaryLogIso = (iso: string) =>
      profLogs.some(
        (l) => l.eventType === "anniversary_morning" && l.sentAt.slice(0, 10) === iso
      );

    // Birthday: kalau profile tag birthday_last_greeted (>= tanggal
    // celebration_push_logs mulai ditulis) tapi tidak ada log → dispatcher
    // fired tapi gagal ke-log (atau push-nya sendiri gagal terkirim).
    if (p.birthday_last_greeted) {
      if (
        p.birthday_last_greeted >= CELEBRATION_LOG_LIVE_DATE &&
        !hasBirthdayLogIso(p.birthday_last_greeted)
      ) {
        notices.push({
          kind: "birthday_marked_no_log",
          message: `Notifikasi ulang tahun dicatat terkirim ${p.birthday_last_greeted} tapi tidak ada di log.`,
          date: p.birthday_last_greeted,
        });
      }
    } else if (p.date_of_birth) {
      // Belum di-greet sama sekali, tapi cek apakah ulang tahun di
      // tahun berjalan sudah lewat. Kalau iya → harusnya sudah kirim.
      // Skip kalau ulang tahunnya sebelum APP_LIVE_DATE — dispatcher
      // belum hidup, wajar tidak ada log.
      const occThisYear = sameYearOccurrence(p.date_of_birth, todayIso);
      if (
        occThisYear &&
        occThisYear < todayIso &&
        occThisYear >= APP_LIVE_DATE
      ) {
        notices.push({
          kind: "birthday_passed_not_greeted",
          message: `Ulang tahun ${occThisYear} sudah lewat tapi notifikasi belum tercatat dikirim.`,
          date: occThisYear,
        });
      }
    }

    // Anniversary: same logic.
    if (p.anniversary_last_greeted) {
      if (
        p.anniversary_last_greeted >= CELEBRATION_LOG_LIVE_DATE &&
        !hasAnniversaryLogIso(p.anniversary_last_greeted)
      ) {
        notices.push({
          kind: "anniversary_marked_no_log",
          message: `Notifikasi anniversary dicatat terkirim ${p.anniversary_last_greeted} tapi tidak ada di log.`,
          date: p.anniversary_last_greeted,
        });
      }
    } else if (p.first_day_of_work) {
      const occThisYear = sameYearOccurrence(p.first_day_of_work, todayIso);
      if (
        occThisYear &&
        occThisYear < todayIso &&
        occThisYear >= APP_LIVE_DATE &&
        yearsOfService > 0
      ) {
        notices.push({
          kind: "anniversary_passed_not_greeted",
          message: `Anniversary ${occThisYear} sudah lewat tapi notifikasi belum tercatat dikirim.`,
          date: occThisYear,
        });
      }
    }

    // Streak milestone: HANYA case DB-murni (tidak bergantung pada log,
    // krn celebration_push_logs baru mulai ditulis CELEBRATION_LOG_LIVE_DATE
    // — milestone lama tidak akan pernah punya baris log, itu bukan gap
    // sungguhan). streak.current >= 5 tapi `streak_last_milestone` < 5
    // berarti dispatcher belum jalan sama sekali utk user ini SEJAK
    // SEKARANG (murni dari kolom profile, tidak butuh histori log).
    const lastMs = p.streak_last_milestone ?? 0;
    if (streak >= 5 && lastMs < 5) {
      notices.push({
        kind: "streak_milestone_no_push",
        message: `Streak ${streak} hari sudah lewat threshold milestone (5) tapi notifikasi milestone belum dikirim sama sekali.`,
        date: null,
      });
    }

    rows.push({
      id: p.id,
      fullName: p.full_name ?? "",
      nickname: p.nickname,
      streakCurrent: streak,
      streakPersonalBest: p.streak_personal_best ?? 0,
      streakLastMilestone: p.streak_last_milestone ?? 0,
      dateOfBirth: p.date_of_birth,
      birthdayThisYear,
      daysToBirthday,
      birthdayLastGreeted: p.birthday_last_greeted,
      firstDayOfWork: p.first_day_of_work,
      anniversaryThisYear,
      daysToAnniversary,
      anniversaryLastGreeted: p.anniversary_last_greeted,
      yearsOfService,
      pushDeviceCount: deviceCountByUser.get(p.id) ?? 0,
      pushLastClickedAt: lastClickByUser.get(p.id) ?? null,
      pushExempt: p.push_notification_exempt ?? false,
      recentNotifications: profLogs,
      notices,
    });
  }
  while (idx < (profiles?.length ?? 0)) {
    const batch = (profiles ?? []).slice(idx, idx + concurrency);
    await Promise.all(batch.map(processOne));
    idx += concurrency;
  }

  // Sort by upcoming celebration: birthday/anniversary terdekat
  // dulu supaya admin langsung lihat siapa yang butuh perhatian.
  rows.sort((a, b) => {
    const aSoon = Math.min(
      a.daysToBirthday ?? 365,
      a.daysToAnniversary ?? 365
    );
    const bSoon = Math.min(
      b.daysToBirthday ?? 365,
      b.daysToAnniversary ?? 365
    );
    if (aSoon !== bSoon) return aSoon - bSoon;
    return a.fullName.localeCompare(b.fullName);
  });

  return { data: rows };
}

/**
 * Service-role client — dipakai oleh finder + broadcast supaya jalan
 * TANPA sesi user (mis. dari cron). Return null kalau env belum di-set.
 */
function getServiceClient() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return null;
  return createAdminClient<Database>(url, key, {
    auth: { persistSession: false },
  });
}

/**
 * Cari karyawan yang ulang tahunnya jatuh hari ini di timezone admin.
 * MM-DD comparison; Feb-29 fallback ke Feb-28 di non-leap year.
 * Resigned/inactive DIKECUALIKAN (is_active + resigned_at null).
 */
async function findTodaysBirthdayCelebrants(): Promise<
  Array<{ id: string; full_name: string; nickname: string | null }>
> {
  const supabase = getServiceClient();
  if (!supabase) return [];
  const { data: settings } = await supabase
    .from("attendance_settings")
    .select("timezone")
    .limit(1)
    .maybeSingle();
  const tz = settings?.timezone ?? "Asia/Jakarta";
  const todayIso = todayIsoInTz(tz);
  const [, mStr, dStr] = todayIso.split("-");
  const mmdd = `${mStr}-${dStr}`;

  const { data: profs } = await supabase
    .from("profiles")
    .select("id, full_name, nickname, date_of_birth")
    .neq("role", "admin")
    .neq("role", "investor")
    .eq("is_active", true)
    .eq("is_test_account", false)
    .is("resigned_at", null)
    .eq("is_probation", false)
    .not("date_of_birth", "is", null);

  const celebrants: Array<{ id: string; full_name: string; nickname: string | null }> = [];
  for (const p of profs ?? []) {
    if (!p.date_of_birth) continue;
    const [, pm, pd] = p.date_of_birth.split("-").map(Number);
    let mm = pm;
    let dd = pd;
    if (mm === 2 && dd === 29) {
      const yearNow = Number(todayIso.slice(0, 4));
      const isLeap =
        (yearNow % 4 === 0 && yearNow % 100 !== 0) || yearNow % 400 === 0;
      if (!isLeap) {
        mm = 2;
        dd = 28;
      }
    }
    const profMmdd = `${String(mm).padStart(2, "0")}-${String(dd).padStart(2, "0")}`;
    if (profMmdd === mmdd) {
      celebrants.push({
        id: p.id,
        full_name: p.full_name ?? "",
        nickname: p.nickname,
      });
    }
  }
  return celebrants;
}

/**
 * Cari karyawan yang anniversary kerja-nya (first_day_of_work MM-DD)
 * jatuh hari ini + sudah ≥ 1 tahun. Resigned/inactive dikecualikan.
 */
async function findTodaysAnniversaryCelebrants(): Promise<
  Array<{ id: string; full_name: string; nickname: string | null }>
> {
  const supabase = getServiceClient();
  if (!supabase) return [];
  const { data: settings } = await supabase
    .from("attendance_settings")
    .select("timezone")
    .limit(1)
    .maybeSingle();
  const tz = settings?.timezone ?? "Asia/Jakarta";
  const todayIso = todayIsoInTz(tz);
  const [yStr, mStr, dStr] = todayIso.split("-");
  const mmdd = `${mStr}-${dStr}`;

  const { data: profs } = await supabase
    .from("profiles")
    .select("id, full_name, nickname, first_day_of_work")
    .neq("role", "admin")
    .neq("role", "investor")
    .eq("is_active", true)
    .eq("is_test_account", false)
    .is("resigned_at", null)
    .not("first_day_of_work", "is", null);

  const celebrants: Array<{ id: string; full_name: string; nickname: string | null }> = [];
  for (const p of profs ?? []) {
    if (!p.first_day_of_work) continue;
    const [fy, fm, fd] = p.first_day_of_work.split("-").map(Number);
    const profMmdd = `${String(fm).padStart(2, "0")}-${String(fd).padStart(2, "0")}`;
    if (profMmdd !== mmdd) continue;
    if (Number(yStr) - fy <= 0) continue; // baru masuk tahun ini → bukan anniversary
    celebrants.push({
      id: p.id,
      full_name: p.full_name ?? "",
      nickname: p.nickname,
    });
  }
  return celebrants;
}

/**
 * Preview message broadcast tanpa kirim — dipakai dialog konfirmasi
 * di `BirthdayBroadcastButton` supaya admin lihat persis copy yang
 * akan terkirim (sesuai template terbaru di /admin/settings).
 */
export async function previewBirthdayBroadcast(): Promise<{
  message: string;
  celebrantCount: number;
}> {
  const role = await getCurrentRole();
  if (role !== "admin") return { message: "", celebrantCount: 0 };
  const celebrants = await findTodaysBirthdayCelebrants();
  if (celebrants.length === 0) return { message: "", celebrantCount: 0 };
  const celebrantNames = celebrants
    .map((c) => c.nickname || c.full_name || "teman")
    .join(", ");
  // Preview pakai nama placeholder umum untuk recipient. Saat
  // benar-benar broadcast, recipientName diisi per-target dari nama
  // masing-masing penerima.
  const message = await renderWaTemplate("celebration_birthday_broadcast", {
    recipientName: "(nama penerima)",
    celebrantNames,
    count: celebrants.length,
  });
  return { message, celebrantCount: celebrants.length };
}

export interface BroadcastResult {
  ok: boolean;
  error?: string;
  /** List karyawan yang ulang tahunnya hari ini. */
  celebrants?: Array<{ id: string; name: string }>;
  /** Jumlah push yang berhasil terkirim. */
  sentCount?: number;
  /** Jumlah yang gagal (error_message di-log). */
  failedCount?: number;
  /** Total target karyawan. */
  targetCount?: number;
  /**
   * Jumlah karyawan yang di-skip karena sudah pernah post greeting
   * untuk salah satu celebrant hari ini di dashboard. Dipakai admin
   * sebagai indikator "broadcast nge-target {N} orang lain yang
   * belum ngucapin".
   */
  skippedAlreadyGreetedCount?: number;
}

/**
 * Admin broadcast: push notification ke SELURUH karyawan aktif
 * memberitahukan bahwa ada karyawan ulang tahun/anniversary hari ini,
 * ajak ucapin via Zota app. Dipakai admin sebagai nudge supaya feed
 * celebration di dashboard tidak sepi.
 *
 * Setiap pengiriman di-log ke `celebration_push_logs` (event_type
 * 'birthday_broadcast'/'anniversary_broadcast') — itu untuk recipient
 * yang BUKAN sang celebrant. Tujuannya: log buat audit, tapi tidak
 * duplikat dengan dispatcher pagi yang menargetkan celebrant sendiri
 * (event_type 'birthday_morning'/'anniversary_morning').
 */
/**
 * Inti broadcast reminder untuk satu `kind` (birthday / anniversary).
 * TANPA gate role — dipakai oleh admin action (yang gate sendiri) DAN
 * cron. Kirim push ke SEMUA karyawan aktif & belum resign yang BELUM
 * ngucapin celebrant hari ini (skip celebrant sendiri).
 */
async function runCelebrationBroadcast(
  kind: "birthday" | "anniversary"
): Promise<BroadcastResult> {
  const celebrants =
    kind === "birthday"
      ? await findTodaysBirthdayCelebrants()
      : await findTodaysAnniversaryCelebrants();
  if (celebrants.length === 0) {
    return {
      ok: false,
      error:
        kind === "birthday"
          ? "Tidak ada karyawan yang berulang tahun hari ini."
          : "Tidak ada karyawan yang anniversary hari ini.",
    };
  }

  const admin = getServiceClient();
  if (!admin) {
    return { ok: false, error: "Service role key belum di-konfigurasi." };
  }

  // Penerima: semua karyawan AKTIF & BELUM RESIGN (is_active + resigned_at
  // null — belt-and-suspenders karena resign sudah set is_active=false;
  // pernah ada error kirim ke yang resign).
  const { data: recipients } = await admin
    .from("profiles")
    .select("id, full_name, nickname")
    .neq("role", "admin")
    .neq("role", "investor")
    .eq("is_active", true)
    .eq("is_test_account", false)
    .is("resigned_at", null);

  // Karyawan yang sudah ngucapin di dashboard untuk SALAH SATU celebrant
  // hari ini → di-skip (default: reminder hanya ke yang BELUM ngucapin).
  const yearNow = Number(new Date().toISOString().slice(0, 4));
  const celebrantIds = celebrants.map((c) => c.id);
  const { data: greetedRows } = await admin
    .from("celebration_messages")
    .select("author_id")
    .in("celebrant_id", celebrantIds)
    .eq("event_type", kind)
    .eq("event_year", yearNow)
    .eq("kind", "greeting");
  const alreadyGreeted = new Set((greetedRows ?? []).map((r) => r.author_id));

  type Target = { id: string; name: string };
  const targets: Target[] = (recipients ?? [])
    .filter((p) => !alreadyGreeted.has(p.id) && !celebrantIds.includes(p.id))
    .map((p) => ({ id: p.id, name: p.nickname || p.full_name || "teman" }));

  if (targets.length === 0) {
    return {
      ok: false,
      error: "Tidak ada karyawan sebagai target (semua sudah ngucapin atau celebrant sendiri).",
    };
  }

  const celebrantNames = celebrants
    .map((c) => c.nickname || c.full_name || "teman")
    .join(", ");

  // Template editable di /admin/settings (tab WhatsApp) — dipakai sebagai
  // isi push, bukan lagi dikirim via WA.
  let sent = 0;
  let failed = 0;
  for (const t of targets) {
    try {
      const message = await renderWaTemplate(
        kind === "birthday"
          ? "celebration_birthday_broadcast"
          : "celebration_anniversary_broadcast",
        {
          recipientName: t.name,
          celebrantNames,
          count: celebrants.length,
        }
      );
      await sendCelebrationPush(
        t.id,
        kind === "birthday" ? "birthday_broadcast" : "anniversary_broadcast",
        {
          title: kind === "birthday" ? "Ada yang ulang tahun! 🎂" : "Ada yang anniversary! 🎉",
          body: message,
          url: "/dashboard",
        }
      );
      sent++;
    } catch (err) {
      failed++;
      console.error("[broadcast] push send failed", err);
    }
  }

  return {
    ok: true,
    celebrants: celebrants.map((c) => ({
      id: c.id,
      name: c.nickname || c.full_name || "",
    })),
    sentCount: sent,
    failedCount: failed,
    targetCount: targets.length,
    skippedAlreadyGreetedCount: alreadyGreeted.size,
  };
}

/** Admin manual broadcast (tombol) — ulang tahun. Gate admin. */
export async function broadcastBirthdayReminder(): Promise<BroadcastResult> {
  const role = await getCurrentRole();
  if (role !== "admin") return { ok: false, error: "Forbidden" };
  return runCelebrationBroadcast("birthday");
}

/**
 * Auto broadcast reminder untuk cron siang (12:00 WIB). Jalankan KEDUA
 * jenis — ulang tahun + anniversary. TANPA gate role (caller = cron yang
 * sudah diverifikasi CRON_SECRET). Best-effort per jenis.
 */
export async function runCelebrationBroadcastsForCron(): Promise<{
  birthday: BroadcastResult;
  anniversary: BroadcastResult;
}> {
  if (checkCronAuth(new Request("http://cron", { headers: await headers() })))
    throw new Error("Forbidden");
  const birthday = await runCelebrationBroadcast("birthday");
  const anniversary = await runCelebrationBroadcast("anniversary");
  return { birthday, anniversary };
}
