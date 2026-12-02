/**
 * Pemberitahuan ke kepala (atasan langsung di `team_members`) untuk hal yang
 * menunggu keputusannya: pengajuan izin, bukti telat, dan keterlambatan
 * anggota. Satu tempat supaya isi dan tautannya seragam.
 *
 * Tautan mengikuti peran penerima: kepala biasa membuka halaman Tim; kepala
 * yang kebetulan admin membuka tab Izin di Kehadiran admin.
 */
import { createAdminClient } from "@/lib/actions/_supabase-admin";
import { sendPushToUser } from "@/lib/push/web-push";

/* eslint-disable @typescript-eslint/no-explicit-any -- tabel team_members di luar tipe hasil generate */

export const KEPALA_INBOX_URL = "/tim?bagian=izin";
export const KEPALA_INBOX_URL_ADMIN = "/admin/attendance?view=izin";

export function inboxUrlFor(role: string | null | undefined): string {
  return role === "admin" ? KEPALA_INBOX_URL_ADMIN : KEPALA_INBOX_URL;
}

/** Kepala langsung seorang karyawan beserta perannya. */
export async function leadersWithRole(
  userId: string
): Promise<{ id: string; role: string | null }[]> {
  const db: any = createAdminClient();
  const { data: links } = await db.from("team_members").select("leader_id").eq("member_id", userId);
  const ids = [...new Set<string>((links ?? []).map((l: { leader_id: string }) => l.leader_id))];
  if (ids.length === 0) return [];
  const { data: profs } = await db.from("profiles").select("id, role").in("id", ids);
  const roleById = new Map<string, string | null>(
    (profs ?? []).map((p: { id: string; role: string | null }) => [p.id, p.role])
  );
  return ids.map((id) => ({ id, role: roleById.get(id) ?? null }));
}

/** Apakah `leaderId` kepala langsung `memberId`. */
export async function isLeaderOf(leaderId: string, memberId: string): Promise<boolean> {
  const db: any = createAdminClient();
  const { data } = await db
    .from("team_members")
    .select("leader_id")
    .eq("member_id", memberId)
    .eq("leader_id", leaderId)
    .maybeSingle();
  return !!data;
}

export async function displayNameOf(userId: string): Promise<string> {
  const db: any = createAdminClient();
  const { data } = await db
    .from("profiles")
    .select("full_name, nickname")
    .eq("id", userId)
    .maybeSingle();
  return (data?.nickname || data?.full_name || "Karyawan") as string;
}

/**
 * Kirim push ke semua kepala langsung `userId`. `make` menerima nama karyawan
 * supaya judul selalu menyebut siapa orangnya. Tidak pernah melempar: gagal
 * kirim tidak boleh menggagalkan pengajuan atau absen.
 */
export async function notifyLeaders(
  userId: string,
  make: (name: string) => { title: string; body: string }
): Promise<number> {
  try {
    const [leaders, name] = await Promise.all([leadersWithRole(userId), displayNameOf(userId)]);
    const { title, body } = make(name);
    await Promise.all(
      leaders.map((l) => sendPushToUser(l.id, { title, body, url: inboxUrlFor(l.role) }))
    );
    return leaders.length;
  } catch (err) {
    console.error("[notify-leaders] gagal", err);
    return 0;
  }
}
