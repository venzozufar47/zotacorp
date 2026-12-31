export const dynamic = "force-dynamic";

import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import {
  getCurrentUser,
  getCurrentRole,
  getCachedAttendanceSettings,
} from "@/lib/supabase/cached";
import { AttendanceHistory } from "@/components/attendance/AttendanceHistory";
import { PageHeader } from "@/components/shared/PageHeader";
import { getDictionary } from "@/lib/i18n/server";
import { jakartaDateString } from "@/lib/utils/jakarta";
import { workHoursOn } from "@/lib/attendance/work-hours";
import { getMyLeaderNames } from "@/lib/actions/leave-requests.actions";

/** "YYYY-MM" digeser `delta` bulan. */
function shiftPeriod(period: string, delta: number): string {
  const [y, m] = period.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1 + delta, 1)).toISOString().slice(0, 7);
}

export default async function AttendancePage({
  searchParams,
}: {
  searchParams: Promise<{ p?: string }>;
}) {
  const user = await getCurrentUser();
  if (!user) redirect("/");

  const role = await getCurrentRole();
  if (role === "admin") redirect("/admin/attendance");

  const supabase = await createClient();
  const today = jakartaDateString(new Date());
  const current = today.slice(0, 7);

  // Absen pertama dan terakhir menentukan rentang bulan yang bisa dibuka.
  const edge = (ascending: boolean) =>
    supabase
      .from("attendance_logs")
      .select("date")
      .eq("user_id", user.id)
      .order("date", { ascending })
      .limit(1)
      .maybeSingle();
  const [{ p }, first, last] = await Promise.all([searchParams, edge(true), edge(false)]);

  const oldest = first.data?.date.slice(0, 7) ?? current;
  // Tanpa pilihan: bulan absen terakhir, supaya halaman tidak kosong di awal bulan.
  const period =
    p && /^\d{4}-(0[1-9]|1[0-2])$/.test(p) ? p : (last.data?.date.slice(0, 7) ?? current);

  const from = `${period}-01`;
  const before = `${shiftPeriod(period, 1)}-01`;
  const [logsRes, settings, profileRes, overtimeRes, extraRes, dict, leaderNames] = await Promise.all([
    supabase
      .from("attendance_logs")
      .select("*")
      .eq("user_id", user.id)
      .gte("date", from)
      .lt("date", before)
      .order("date", { ascending: false }),
    getCachedAttendanceSettings(),
    supabase
      .from("profiles")
      .select("work_start_time, work_end_time, work_hours_overrides, is_flexible_schedule")
      .eq("id", user.id)
      .single(),
    supabase
      .from("overtime_requests")
      .select("attendance_log_id, admin_note")
      .eq("user_id", user.id)
      .gte("date", from)
      .lt("date", before),
    supabase
      .from("extra_work_logs")
      .select("date, kind")
      .eq("user_id", user.id)
      .gte("date", from)
      .lt("date", before),
    getDictionary(),
    getMyLeaderNames(),
  ]);
  const { t } = dict;

  const otNotes = new Map(
    (overtimeRes.data ?? []).map((o) => [o.attendance_log_id, o.admin_note])
  );
  const extraByDate: Record<string, { kind: string }[]> = {};
  for (const e of extraRes.data ?? []) (extraByDate[e.date] ??= []).push({ kind: e.kind });

  const logs = (logsRes.data ?? []).map((log) => ({
    ...log,
    overtime_admin_note: otNotes.get(log.id) ?? null,
    extra_work: extraByDate[log.date] ?? [],
    work_end_time: workHoursOn(profileRes.data, log.date).end,
  }));

  return (
    <div className="mx-auto max-w-2xl space-y-3 animate-fade-up">
      <PageHeader title={t.attendancePage.title} subtitle={t.attendancePage.subtitle} />

      <AttendanceHistory
        key={period}
        logs={logs}
        period={period}
        prevPeriod={period > oldest ? shiftPeriod(period, -1) : null}
        nextPeriod={period < current ? shiftPeriod(period, 1) : null}
        today={today}
        timezone={settings?.timezone}
        isFlexibleSchedule={profileRes.data?.is_flexible_schedule}
        leaderNames={leaderNames}
      />
    </div>
  );
}
