"use server";

import { createAdminClient } from "./_supabase-admin";
import { getCurrentUser } from "@/lib/supabase/cached";

/**
 * Antrean bukti telat untuk ATASAN: bukti yang menunggu keputusan dari
 * bawahan langsung (`team_members`). Admin hanya melihat milik bawahan
 * langsungnya sendiri, sama seperti atasan lain; keputusan lewat
 * `reviewLateProof`, yang memeriksa hak yang sama.
 */

export interface LateProofItem {
  logId: string;
  userId: string;
  userName: string;
  date: string;
  lateMinutes: number;
  reason: string | null;
}

/** Id bawahan langsung pemanggil. */
export async function listMyReportIds(): Promise<string[]> {
  const user = await getCurrentUser();
  if (!user) return [];
  const { data } = await createAdminClient()
    .from("team_members")
    .select("member_id")
    .eq("leader_id", user.id);
  return [...new Set(((data ?? []) as { member_id: string }[]).map((r) => r.member_id))];
}

/** Apakah pemanggil kepala langsung `userId` (menentukan tombol keputusan tampil di layar admin). */
export async function amILeaderOf(userId: string): Promise<boolean> {
  return (await listMyReportIds()).includes(userId);
}

export async function getLateProofQueue(): Promise<LateProofItem[]> {
  const memberIds = await listMyReportIds();
  if (memberIds.length === 0) return [];

  const db = createAdminClient();
  const { data } = await db
    .from("attendance_logs")
    .select("id, user_id, date, late_minutes, late_proof_reason")
    .in("user_id", memberIds)
    .eq("late_proof_status", "pending")
    .not("late_proof_url", "is", null)
    .order("date", { ascending: false })
    .limit(100);
  const rows = (data ?? []) as {
    id: string;
    user_id: string;
    date: string;
    late_minutes: number | null;
    late_proof_reason: string | null;
  }[];
  if (rows.length === 0) return [];

  const { data: profs } = await db
    .from("profiles")
    .select("id, full_name")
    .in("id", [...new Set(rows.map((r) => r.user_id))]);
  const names = new Map((profs ?? []).map((p) => [p.id, p.full_name as string]));

  return rows.map((r) => ({
    logId: r.id,
    userId: r.user_id,
    userName: names.get(r.user_id) ?? "—",
    date: r.date,
    lateMinutes: Number(r.late_minutes ?? 0),
    reason: r.late_proof_reason,
  }));
}

export async function getPendingLateProofCountForMe(): Promise<number> {
  return (await getLateProofQueue()).length;
}
