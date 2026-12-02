/**
 * Pengingat harian ke KEPALA untuk izin dan bukti telat yang sudah menunggu
 * lebih dari `STALE_DAYS` hari. Hanya mengingatkan kepala; tidak pernah
 * melempar keputusan ke admin. Satu push per kepala per hari berisi ringkasan.
 */
import { createAdminClient } from "@/lib/actions/_supabase-admin";
import { sendPushToUser } from "@/lib/push/web-push";
import { inboxUrlFor } from "@/lib/leave/notify-leaders";
import { groupPendingByLeader } from "@/lib/leave/reminder-groups";

/* eslint-disable @typescript-eslint/no-explicit-any -- tabel team_members/leave_requests di luar tipe */

export const STALE_DAYS = 2;

export interface LeaveReminderSummary {
  leaders: number;
  pushed: number;
}

export async function runLeaveReminders(now = new Date()): Promise<LeaveReminderSummary> {
  const db: any = createAdminClient();
  const cutoff = new Date(now.getTime() - STALE_DAYS * 86_400_000).toISOString();

  const [{ data: leaves }, { data: proofs }, { data: links }] = await Promise.all([
    db.from("leave_requests").select("user_id").eq("status", "pending").lt("created_at", cutoff),
    db
      .from("attendance_logs")
      .select("user_id")
      .eq("late_proof_status", "pending")
      .not("late_proof_url", "is", null)
      .lt("updated_at", cutoff),
    db.from("team_members").select("leader_id, member_id"),
  ]);

  const pending = [
    ...((leaves ?? []) as { user_id: string }[]),
    ...((proofs ?? []) as { user_id: string }[]),
  ].map((r) => ({ userId: r.user_id }));
  const counts = groupPendingByLeader(pending, (links ?? []) as { leader_id: string; member_id: string }[]);
  if (counts.size === 0) return { leaders: 0, pushed: 0 };

  const { data: profs } = await db.from("profiles").select("id, role, is_active").in("id", [...counts.keys()]);
  const info = new Map<string, { role: string | null; active: boolean }>(
    (profs ?? []).map((p: { id: string; role: string | null; is_active: boolean }) => [
      p.id,
      { role: p.role, active: p.is_active },
    ])
  );

  let pushed = 0;
  for (const [leaderId, n] of counts) {
    const p = info.get(leaderId);
    if (!p?.active) continue;
    const res = await sendPushToUser(leaderId, {
      title: `${n} izin atau bukti telat menunggu keputusanmu`,
      body: `Sudah lebih dari ${STALE_DAYS} hari. Ketuk untuk memutuskan.`,
      url: inboxUrlFor(p.role),
    });
    if (res.delivered > 0) pushed++;
  }
  return { leaders: counts.size, pushed };
}
