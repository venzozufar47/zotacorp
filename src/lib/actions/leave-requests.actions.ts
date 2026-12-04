"use server";

import { requireActiveUser } from "@/lib/actions/_gates";
import { revalidatePath } from "next/cache";
import { createAdminClient } from "./_supabase-admin";
import { getCurrentUser, getCurrentRole } from "@/lib/supabase/cached";
import { sendPushToUser } from "@/lib/push/web-push";
import { LEAVE_KIND_LABEL } from "@/lib/leave/constants";
import { formatLeaveRange, leaveRangesOverlap, resolveLeaveDates } from "@/lib/leave/dates";
import { jakartaDateString } from "@/lib/utils/jakarta";
import { applyLateWaiver } from "@/lib/leave/late-waiver";
import { getPendingLateProofCountForMe } from "./late-proof-queue.actions";
import { notifyLeaders } from "@/lib/leave/notify-leaders";

/**
 * Izin Sakit & Izin Keluar Toko (PRD-4).
 *
 * Routing otomatis ke kepala (atasan langsung) lewat tabel `team_members` yang
 * SUDAH ADA (migrasi 175, dikelola admin di /admin/tasks) — bukan sistem
 * hierarki baru. Karyawan WAJIB punya kepala: tanpa kepala, izin tidak bisa
 * diajukan (admin mengatur kepalanya dulu).
 *
 * Yang memutuskan selalu kepala langsung pemohon, tanpa pengecualian peran.
 * Admin (Owner) hanya memutuskan bawahan langsungnya sendiri (ia atasan
 * mereka di `team_members`); tidak bisa menyetujui, menolak, menimpa, atau
 * mencatatkan izin karyawan lain. Untuk itu ia membaca ringkasannya lewat
 * `getLeaveRequestsSummary`.
 *
 * `leave_requests` / `team_members` belum di generated `Database` type —
 * sama pola dengan `pos-shift.actions.ts`: admin client di-cast `any`
 * khusus untuk tabel-tabel itu.
 */

export type ActionResult<T = undefined> =
  | { ok: true; data?: T }
  | { ok: false; error: string };

/* eslint-disable @typescript-eslint/no-explicit-any */
function db(): any {
  return createAdminClient();
}

export type LeaveKind = "sakit" | "izin_keluar_toko" | "lainnya" | "izin_telat";
export type LeaveStatus = "pending" | "approved" | "rejected";

export interface LeaveRequestView {
  id: string;
  userId: string;
  userName: string;
  kind: LeaveKind;
  reason: string;
  plannedReturn: string | null;
  /** Tanggal izin "YYYY-MM-DD"; null pada izin lama sebelum ada tanggal. */
  startDate: string | null;
  endDate: string | null;
  /** Perkiraan tiba "HH:MM", hanya izin datang terlambat. */
  etaTime: string | null;
  /** Diajukan setelah harinya lewat (pengajuan susulan). */
  filedLate: boolean;
  status: LeaveStatus;
  approverId: string | null;
  approverName: string | null;
  approverNote: string | null;
  backupUserId: string | null;
  backupName: string | null;
  /** Siapa yang mencatatkan izin ini atas nama karyawan; null = diajukan karyawan sendiri. */
  enteredById: string | null;
  enteredByName: string | null;
  decidedAt: string | null;
  createdAt: string;
}

export interface ColleagueOption {
  id: string;
  name: string;
}

async function namesFor(ids: string[]): Promise<Map<string, string>> {
  const unique = [...new Set(ids.filter((id): id is string => !!id))];
  if (unique.length === 0) return new Map();
  const { data } = await createAdminClient()
    .from("profiles")
    .select("id, full_name")
    .in("id", unique);
  return new Map((data ?? []).map((p) => [p.id, p.full_name]));
}

/** Kepala langsung — leader(s) dari `team_members`, bisa lebih dari satu. */
async function leadersOf(userId: string): Promise<string[]> {
  const { data } = await db().from("team_members").select("leader_id").eq("member_id", userId);
  const leaderIds: string[] = (data ?? []).map((r: { leader_id: string }) => r.leader_id);
  return [...new Set(leaderIds)];
}

function hydrate(rows: any[], names: Map<string, string>): LeaveRequestView[] {
  return rows.map((r) => ({
    id: r.id,
    userId: r.user_id,
    userName: names.get(r.user_id) ?? "—",
    kind: r.kind,
    reason: r.reason,
    plannedReturn: r.planned_return,
    startDate: r.start_date ?? null,
    endDate: r.end_date ?? null,
    etaTime: r.eta_time ? String(r.eta_time).slice(0, 5) : null,
    filedLate: !!r.start_date && r.start_date < jakartaDateString(new Date(r.created_at)),
    status: r.status,
    approverId: r.approver_id,
    approverName: r.approver_id ? names.get(r.approver_id) ?? null : null,
    approverNote: r.approver_note,
    backupUserId: r.backup_user_id,
    backupName: r.backup_user_id ? names.get(r.backup_user_id) ?? null : null,
    enteredById: r.entered_by ?? null,
    enteredByName: r.entered_by ? names.get(r.entered_by) ?? null : null,
    decidedAt: r.decided_at,
    createdAt: r.created_at,
  }));
}

/** Rekan aktif BU Haengbocake (selain diri sendiri) — opsi dropdown tukar shift / pengganti. */
export async function listHaengbocakeColleagues(): Promise<ColleagueOption[]> {
  const user = await getCurrentUser();
  if (!user || !(await requireActiveUser()).ok) return [];
  const { data } = await createAdminClient()
    .from("profiles")
    .select("id, full_name")
    .eq("business_unit", "Haengbocake")
    .eq("is_active", true)
    .neq("id", user.id)
    .order("full_name", { ascending: true });
  return (data ?? []).map((p) => ({ id: p.id, name: p.full_name }));
}

export interface SubmitLeaveRequestInput {
  kind: LeaveKind;
  reason: string;
  plannedReturn?: string | null;
  /** Tanggal izin "YYYY-MM-DD"; kosong = hari ini. Boleh hari yang sudah lewat. */
  startDate?: string | null;
  endDate?: string | null;
  /** Perkiraan tiba "HH:MM" — wajib untuk izin datang terlambat. */
  etaTime?: string | null;
}

/**
 * Kolom tanggal untuk satu pengajuan: tanggal divalidasi, dan izin sejenis yang
 * tumpang tindih (menunggu atau disetujui) ditolak supaya satu hari tidak
 * tercatat dua kali.
 */
async function leaveDateFields(
  userId: string,
  input: SubmitLeaveRequestInput
): Promise<
  | { ok: true; fields: { start_date: string; end_date: string; eta_time: string | null }; label: string }
  | { ok: false; error: string }
> {
  const dates = resolveLeaveDates(input, jakartaDateString(new Date()));
  if (!dates.ok) return dates;
  const { startDate, endDate, etaTime } = dates.value;

  // Hanya jenis yang berlaku per hari (sakit, datang terlambat) tidak boleh
  // dobel. Keluar toko dan "lainnya" bisa terjadi beberapa kali sehari.
  if (input.kind === "izin_keluar_toko" || input.kind === "lainnya") {
    return {
      ok: true,
      fields: { start_date: startDate, end_date: endDate, eta_time: etaTime },
      label: formatLeaveRange(startDate, endDate),
    };
  }

  const { data: clashes } = await db()
    .from("leave_requests")
    .select("start_date, end_date")
    .eq("user_id", userId)
    .eq("kind", input.kind)
    .in("status", ["pending", "approved"])
    .not("start_date", "is", null)
    .lte("start_date", endDate)
    .gte("end_date", startDate);
  const overlaps = ((clashes ?? []) as { start_date: string; end_date: string }[]).some((c) =>
    leaveRangesOverlap({ start: startDate, end: endDate }, { start: c.start_date, end: c.end_date })
  );
  if (overlaps) {
    return { ok: false, error: "Sudah ada izin sejenis di tanggal itu (menunggu atau disetujui)" };
  }
  return {
    ok: true,
    fields: { start_date: startDate, end_date: endDate, eta_time: etaTime },
    label: formatLeaveRange(startDate, endDate),
  };
}

const ORG_TIMEZONE = "Asia/Jakarta";

/**
 * Izin datang terlambat yang disetujui membebaskan denda telat pada tanggalnya:
 * log telat hari itu menjadi dimaafkan bila karyawan tiba tidak lewat jam
 * izin, atau menit telatnya dikurangi bila lewat. Berlaku juga untuk hari yang
 * sudah lewat (pengajuan susulan). Mengembalikan catatan untuk atasan.
 */
async function waiveLateForLeave(leave: {
  userId: string;
  startDate: string;
  endDate: string;
  etaTime: string;
  approverName: string | null;
}): Promise<string | null> {
  const { data: logs } = await db()
    .from("attendance_logs")
    .select("id, date, checked_in_at, late_minutes")
    .eq("user_id", leave.userId)
    .eq("status", "late")
    .gte("date", leave.startDate)
    .lte("date", leave.endDate);
  let changed = 0;
  for (const log of (logs ?? []) as { id: string; date: string; checked_in_at: string; late_minutes: number }[]) {
    const w = applyLateWaiver({
      arrival: new Date(log.checked_in_at),
      eta: leave.etaTime,
      lateMinutes: log.late_minutes,
      timezone: ORG_TIMEZONE,
      approverName: leave.approverName,
    });
    const { data: done } = await db()
      .from("attendance_logs")
      .update({
        status: w.status,
        late_minutes: w.lateMinutes,
        late_proof_status: w.status === "late_excused" ? "approved" : null,
        late_proof_admin_note: w.note,
        updated_at: new Date().toISOString(),
      })
      .eq("id", log.id)
      .eq("status", "late")
      .select("id");
    if (done && done.length > 0) changed++;
  }
  if (changed === 0) return null;

  // Slip yang sudah final tidak ikut berubah sendiri.
  const [y, m] = leave.startDate.split("-").map(Number);
  const { data: slip } = await db()
    .from("payslips")
    .select("status")
    .eq("user_id", leave.userId)
    .eq("year", y)
    .eq("month", m)
    .maybeSingle();
  return slip?.status === "finalized"
    ? "Denda telat tanggal itu dibebaskan, tapi slip bulan itu sudah final. Minta admin membukanya kembali untuk dihitung ulang."
    : "Denda telat tanggal itu dibebaskan.";
}

export async function submitLeaveRequest(
  input: SubmitLeaveRequestInput
): Promise<ActionResult<{ id: string }>> {
  const user = await getCurrentUser();
  if (!user) return { ok: false, error: "Not signed in" };
  const role = await getCurrentRole();
  if (role === "investor") return { ok: false, error: "Forbidden" };
  if (!input.reason.trim()) return { ok: false, error: "Alasan wajib diisi" };
  const leaders = await leadersOf(user.id);
  if (leaders.length === 0) {
    return {
      ok: false,
      error: "Kamu belum punya kepala (atasan langsung), jadi izin belum bisa diajukan. Minta admin mengaturnya dulu.",
    };
  }
  const dateFields = await leaveDateFields(user.id, input);
  if (!dateFields.ok) return dateFields;

  const { data: inserted, error } = await db()
    .from("leave_requests")
    .insert({
      user_id: user.id,
      kind: input.kind,
      reason: input.reason.trim(),
      planned_return: input.plannedReturn?.trim() || null,
      ...dateFields.fields,
    })
    .select("id")
    .single();
  if (error) return { ok: false, error: error.message };

  // Kepala diberi tahu siapa yang mengajukan, jenis, tanggal, dan alasannya; tap langsung ke bagian izin.
  const reasonShort = input.reason.trim().replace(/\s+/g, " ").slice(0, 80);
  await notifyLeaders(user.id, (name) => ({
    title: `${name} mengajukan ${LEAVE_KIND_LABEL[input.kind].toLowerCase()}`,
    body: `${dateFields.label}${dateFields.fields.eta_time ? `, tiba ± ${dateFields.fields.eta_time.slice(0, 5)}` : ""}. ${reasonShort}`,
  }));

  revalidatePath("/tim");
  revalidatePath("/admin/attendance");
  revalidatePath("/dashboard");
  return { ok: true, data: { id: (inserted as { id: string }).id } };
}

/**
 * Anggota yang boleh dicatatkan izinnya oleh pemanggil (jalur "atasan input"):
 * anggotanya di `team_members`. Admin tidak mencatatkan izin.
 */
export async function listInputableMembers(): Promise<ColleagueOption[]> {
  const user = await getCurrentUser();
  if (!user) return [];
  const { data: links } = await db().from("team_members").select("member_id").eq("leader_id", user.id);
  const ids = [...new Set<string>((links ?? []).map((l: { member_id: string }) => l.member_id))];
  if (ids.length === 0) return [];
  const { data } = await createAdminClient()
    .from("profiles")
    .select("id, full_name")
    .in("id", ids)
    .eq("is_active", true)
    .eq("role", "employee")
    .order("full_name", { ascending: true });
  return (data ?? []).map((p) => ({ id: p.id, name: p.full_name }));
}

/**
 * Jalur kedua: atasan mencatatkan izin atas nama anggotanya. Langsung
 * `approved` (yang mencatat sudah pihak yang memutuskan — tanpa persetujuan
 * kedua) dan ditandai `entered_by` supaya riwayat menunjukkan bahwa ini bukan
 * pengajuan karyawan. Izin tidak terhubung ke absen: hari itu tetap dihitung
 * tidak masuk.
 */
export async function submitLeaveForMember(
  input: SubmitLeaveRequestInput & { memberId: string }
): Promise<ActionResult<{ id: string; note?: string }>> {
  const user = await getCurrentUser();
  if (!user) return { ok: false, error: "Not signed in" };
  if (!input.reason.trim()) return { ok: false, error: "Alasan wajib diisi" };
  // Hak: hanya atasan langsung anggota itu. Admin tidak mencatatkan izin.
  const leaders = await leadersOf(input.memberId);
  if (!leaders.includes(user.id)) {
    return { ok: false, error: "Forbidden — kamu bukan kepala langsung karyawan ini" };
  }
  const { data: member } = await db()
    .from("profiles")
    .select("id, role, is_active")
    .eq("id", input.memberId)
    .maybeSingle();
  if (!member || member.role !== "employee" || !member.is_active) {
    return { ok: false, error: "Karyawan tidak ditemukan atau tidak aktif" };
  }
  const dateFields = await leaveDateFields(input.memberId, input);
  if (!dateFields.ok) return dateFields;

  const { data: inserted, error } = await db()
    .from("leave_requests")
    .insert({
      user_id: input.memberId,
      kind: input.kind,
      reason: input.reason.trim(),
      planned_return: input.plannedReturn?.trim() || null,
      ...dateFields.fields,
      status: "approved",
      approver_id: user.id,
      decided_at: new Date().toISOString(),
      entered_by: user.id,
    })
    .select("id")
    .single();
  if (error) return { ok: false, error: error.message };

  const names = await namesFor([user.id]);
  const note =
    input.kind === "izin_telat" && dateFields.fields.eta_time
      ? await waiveLateForLeave({
          userId: input.memberId,
          startDate: dateFields.fields.start_date,
          endDate: dateFields.fields.end_date,
          etaTime: dateFields.fields.eta_time,
          approverName: names.get(user.id) ?? null,
        })
      : null;
  await sendPushToUser(input.memberId, {
    title: "Izin dicatat kepalamu",
    body: `${LEAVE_KIND_LABEL[input.kind]} (${dateFields.label}) dicatat oleh ${names.get(user.id) ?? "kepalamu"}.`,
    url: "/dashboard",
  });

  revalidatePath("/tim");
  revalidatePath("/dashboard");
  revalidatePath("/admin/attendance");
  revalidatePath("/attendance");
  return { ok: true, data: { id: (inserted as { id: string }).id, note: note ?? undefined } };
}

export async function getMyLeaveRequests(): Promise<LeaveRequestView[]> {
  const user = await getCurrentUser();
  if (!user) return [];
  const { data } = await db()
    .from("leave_requests")
    .select("*")
    .eq("user_id", user.id)
    .order("created_at", { ascending: false })
    .limit(30);
  const rows = data ?? [];
  const ids = rows.flatMap((r: any) => [r.user_id, r.approver_id, r.backup_user_id, r.entered_by]);
  const names = await namesFor(ids);
  return hydrate(rows, names);
}

/**
 * Nama atasan langsung pemanggil, supaya form menyebut ke SIAPA pengajuan
 * dikirim. Kosong = tidak ada leader tercatat → jatuh ke Owner.
 */
export async function getMyLeaderNames(): Promise<string[]> {
  const user = await getCurrentUser();
  if (!user) return [];
  const leaderIds = await leadersOf(user.id);
  if (leaderIds.length === 0) return [];
  const names = await namesFor(leaderIds);
  return leaderIds.map((id) => names.get(id) ?? "—");
}

/** Keputusan 14 hari terakhir atas anggota tim — untuk atasan melihat jejaknya. */
export async function getRecentLeaveDecisions(): Promise<LeaveRequestView[]> {
  const user = await getCurrentUser();
  if (!user) return [];
  const { data: links } = await db()
    .from("team_members")
    .select("member_id")
    .eq("leader_id", user.id);
  const memberIds = [
    ...new Set<string>((links ?? []).map((l: { member_id: string }) => l.member_id)),
  ];
  if (memberIds.length === 0) return [];
  const since = new Date(Date.now() - 14 * 24 * 3600 * 1000).toISOString();
  const { data } = await db()
    .from("leave_requests")
    .select("*")
    .in("user_id", memberIds)
    .neq("status", "pending")
    .gte("decided_at", since)
    .order("decided_at", { ascending: false })
    .limit(30);
  const rows = data ?? [];
  const ids = rows.flatMap((r: any) => [r.user_id, r.approver_id, r.backup_user_id, r.entered_by]);
  return hydrate(rows, await namesFor(ids));
}

/** Antrean persetujuan: pengajuan yang menunggu dari anggota tim atasan yang membuka. */
export async function getLeaveApprovalQueue(): Promise<LeaveRequestView[]> {
  const user = await getCurrentUser();
  if (!user) return [];

  const { data: links } = await db()
    .from("team_members")
    .select("member_id")
    .eq("leader_id", user.id);
  const rawMemberIds: string[] = (links ?? []).map((l: { member_id: string }) => l.member_id);
  const memberIds = [...new Set(rawMemberIds)];
  if (memberIds.length === 0) return [];
  const { data } = await db()
    .from("leave_requests")
    .select("*")
    .in("user_id", memberIds)
    .eq("status", "pending")
    .order("created_at", { ascending: true });
  const rows = data ?? [];

  const ids = rows.flatMap((r: any) => [r.user_id, r.approver_id, r.backup_user_id, r.entered_by]);
  const names = await namesFor(ids);
  return hydrate(rows, names);
}

export async function getPendingLeaveApprovalCountForMe(): Promise<number> {
  const [queue, lateProofs] = await Promise.all([
    getLeaveApprovalQueue(),
    getPendingLateProofCountForMe(),
  ]);
  return queue.length + lateProofs;
}

export interface DecideLeaveRequestInput {
  requestId: string;
  decision: "approved" | "rejected";
  note?: string | null;
  backupUserId?: string | null;
}

export async function decideLeaveRequest(
  input: DecideLeaveRequestInput
): Promise<ActionResult<{ note?: string }>> {
  const user = await getCurrentUser();
  if (!user) return { ok: false, error: "Not signed in" };

  const { data: reqData } = await db()
    .from("leave_requests")
    .select("id, user_id, status, kind, start_date, end_date, eta_time")
    .eq("id", input.requestId)
    .maybeSingle();
  const req = reqData as {
    id: string;
    user_id: string;
    status: string;
    kind: LeaveKind;
    start_date: string | null;
    end_date: string | null;
    eta_time: string | null;
  } | null;
  if (!req) return { ok: false, error: "Pengajuan tidak ditemukan" };
  if (req.status !== "pending") return { ok: false, error: "Sudah diproses sebelumnya" };

  // Hanya atasan langsung pemohon; admin tidak memutuskan izin.
  const leaders = await leadersOf(req.user_id);
  if (!leaders.includes(user.id)) {
    return { ok: false, error: "Forbidden — kamu bukan kepala langsung pemohon" };
  }

  // Compare-and-set: pemohon bisa punya beberapa atasan; tanpa penjaga ini
  // keputusan yang datang belakangan menimpa yang pertama dan karyawan
  // menerima dua push yang saling bertentangan (docs/STATE_MACHINES.md SM-3).
  const { data: decided, error } = await db()
    .from("leave_requests")
    .update({
      status: input.decision,
      approver_id: user.id,
      approver_note: input.note?.trim() || null,
      backup_user_id: input.decision === "approved" ? input.backupUserId || null : null,
      decided_at: new Date().toISOString(),
    })
    .eq("id", input.requestId)
    .eq("status", "pending")
    .select("id");
  if (error) return { ok: false, error: error.message };
  if (!decided || decided.length === 0) return { ok: false, error: "Sudah diproses sebelumnya" };

  // Izin datang terlambat yang disetujui membebaskan denda telat tanggal itu.
  let note: string | null = null;
  if (input.decision === "approved" && req.kind === "izin_telat" && req.start_date && req.end_date && req.eta_time) {
    const names = await namesFor([user.id]);
    note = await waiveLateForLeave({
      userId: req.user_id,
      startDate: req.start_date,
      endDate: req.end_date,
      etaTime: req.eta_time,
      approverName: names.get(user.id) ?? null,
    });
  }

  await sendPushToUser(req.user_id, {
    title: input.decision === "approved" ? "Izin disetujui" : "Izin ditolak",
    body:
      input.note?.trim() ||
      (input.decision === "approved" ? "Pengajuanmu disetujui." : "Pengajuanmu ditolak."),
    url: "/dashboard",
  });

  revalidatePath("/tim");
  revalidatePath("/admin/attendance");
  revalidatePath("/attendance");
  revalidatePath("/dashboard");
  return { ok: true, data: { note: note ?? undefined } };
}

/**
 * Admin-only: ringkasan untuk Owner, dibaca kapan saja — TIDAK didorong
 * per-pengajuan (lihat catatan modul di atas).
 */
export async function getLeaveRequestsSummary(
  days = 7
): Promise<ActionResult<LeaveRequestView[]>> {
  const role = await getCurrentRole();
  if (role !== "admin") return { ok: false, error: "Forbidden" };
  const since = new Date(Date.now() - days * 24 * 3600 * 1000).toISOString();
  const { data } = await db()
    .from("leave_requests")
    .select("*")
    .gte("created_at", since)
    .order("created_at", { ascending: false });
  const rows = data ?? [];
  const ids = rows.flatMap((r: any) => [r.user_id, r.approver_id, r.backup_user_id, r.entered_by]);
  const names = await namesFor(ids);
  return { ok: true, data: hydrate(rows, names) };
}

/**
 * Data untuk pop-up izin di dashboard karyawan — diambil saat pop-up dibuka
 * (bukan di tiap muat dashboard, yang sudah berat). Karyawan hanya melihat
 * miliknya sendiri: nama atasan tujuan dan riwayatnya.
 */
export async function getLeaveDialogData(): Promise<{
  leaderNames: string[];
  myRequests: LeaveRequestView[];
  nowMs: number;
}> {
  const [leaderNames, myRequests] = await Promise.all([
    getMyLeaderNames(),
    getMyLeaveRequests(),
  ]);
  return { leaderNames, myRequests, nowMs: Date.now() };
}

