"use server";

import { requireActiveUser } from "./_gates";
import { revalidatePath } from "next/cache";
import { createAdminClient } from "./_supabase-admin";
import { getCurrentUser, getCurrentRole } from "@/lib/supabase/cached";
import { isTeamLeader } from "@/lib/tasks/team-access";
import { jakartaDateString } from "@/lib/utils/jakarta";
import { resolveUserBranches } from "@/lib/branches/user-branches";

/**
 * Notulen Briefing Kilat Harian (dulu disebut "huddle" — nama tabel/fungsi tetap `huddle`) &
 * Rapat Mingguan (PRD-9).
 *
 * Siapa boleh menulis: admin atau siapa pun yang memegang `team_members`
 * sebagai leader (Koordinator Toko / Kepala Produksi) — cabang dipilih
 * manual di form karena belum ada roster cabang otoritatif di skema.
 * Siapa boleh membaca: semua karyawan BU Haengbocake (bukan data sensitif).
 *
 * `team_huddles` / `team_weekly_minutes` / `team_minutes_acks` belum di
 * generated `Database` type — pola `db(): any` sama dengan
 * `pos-shift.actions.ts` dan `leave-requests.actions.ts`.
 */

export type ActionResult<T = undefined> =
  | { ok: true; data?: T }
  | { ok: false; error: string };

/* eslint-disable @typescript-eslint/no-explicit-any */
function db(): any {
  return createAdminClient();
}

export type MinutesBranch = "Pare" | "Semarang";

async function canPost(): Promise<boolean> {
  const role = await getCurrentRole();
  if (role === "admin") return true;
  return isTeamLeader();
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

async function ackNamesFor(kind: "huddle" | "weekly", id: string): Promise<string[]> {
  const { data } = await db()
    .from("team_minutes_acks")
    .select("user_id")
    .eq("minutes_kind", kind)
    .eq("minutes_id", id);
  const ids: string[] = (data ?? []).map((r: { user_id: string }) => r.user_id);
  const names = await namesFor(ids);
  return ids.map((id) => names.get(id) ?? "—");
}

export interface HuddleView {
  id: string;
  branch: MinutesBranch;
  huddleDate: string;
  targetToday: string;
  yesterdayBlocker: string | null;
  whoHoldsWhat: string | null;
  postedByName: string | null;
  /** Briefing ini ditulis pengguna yang sedang login (satu pencatat boleh punya satu briefing per cabang per hari). */
  mine: boolean;
  createdAt: string;
}

export async function getTodayHuddle(branch: MinutesBranch): Promise<HuddleView | null> {
  const user = await getCurrentUser();
  if (!user) return null;
  const date = jakartaDateString(new Date());
  const { data } = await db()
    .from("team_huddles")
    .select("*")
    .eq("branch", branch)
    .eq("huddle_date", date)
    .eq("posted_by", user.id)
    .maybeSingle();
  if (!data) return null;
  const names = await namesFor([data.posted_by]);
  return {
    id: data.id,
    branch: data.branch,
    huddleDate: data.huddle_date,
    targetToday: data.target_today,
    yesterdayBlocker: data.yesterday_blocker,
    whoHoldsWhat: data.who_holds_what,
    postedByName: names.get(data.posted_by) ?? null,
    mine: true,
    createdAt: data.created_at,
  };
}

/**
 * Briefing kilat terbaru semua cabang, terbaru dulu — untuk halaman Tim
 * (kepala tim), tab Briefing Kilat superadmin, dan tab Tim anggota. Kepala tim / admin
 * melihat semua cabang; anggota biasa melihat briefing atasan langsungnya, atau cabangnya
 * sendiri bila belum punya atasan (kosong bila cabang tak terdeteksi).
 */
export async function listRecentHuddles(
  limit = 40,
  branch?: MinutesBranch,
  posterId?: string
): Promise<HuddleView[]> {
  const user = await getCurrentUser();
  if (!user) return [];
  let scope: MinutesBranch[] | null = null;
  let leaderScope: string[] | null = null;
  if (!(await canPost())) {
    // Anggota melihat briefing atasan langsungnya (satu briefing per kepala tim). Tanpa atasan,
    // jatuh ke briefing cabangnya yang terdeteksi.
    const { data: links } = await db().from("team_members").select("leader_id").eq("member_id", user.id);
    const leaders: string[] = [...new Set<string>((links ?? []).map((r: { leader_id: string }) => r.leader_id))];
    if (leaders.length > 0) {
      leaderScope = leaders;
    } else {
      scope = await resolveUserBranches(user.id);
      if (scope.length === 0) return [];
    }
  }
  let query = db()
    .from("team_huddles")
    .select("*")
    .order("huddle_date", { ascending: false })
    .order("created_at", { ascending: false })
    .limit(limit);
  if (scope) query = query.in("branch", scope);
  if (leaderScope) query = query.in("posted_by", leaderScope);
  if (branch) query = query.eq("branch", branch);
  if (posterId) query = query.eq("posted_by", posterId);
  const { data } = await query;
  const rows = data ?? [];
  const names = await namesFor(rows.map((r: any) => r.posted_by));
  return rows.map((r: any) => ({
    id: r.id,
    branch: r.branch,
    huddleDate: r.huddle_date,
    targetToday: r.target_today,
    yesterdayBlocker: r.yesterday_blocker,
    whoHoldsWhat: r.who_holds_what,
    postedByName: names.get(r.posted_by) ?? null,
    mine: r.posted_by === user.id,
    createdAt: r.created_at,
  }));
}

export interface BriefingHead {
  userId: string;
  branch: MinutesBranch;
  name: string;
  label: string;
}

/**
 * Kepala tiap cabang untuk halaman superadmin Briefing Kilat. Sumbernya `bonus_recipients`
 * (kepala produksi & koordinator toko per cabang): satu-satunya penugasan per cabang di skema.
 */
export async function listBriefingHeads(): Promise<BriefingHead[]> {
  if ((await getCurrentRole()) !== "admin") return [];
  const { data, error } = await db()
    .from("bonus_recipients")
    .select("branch, user_id, label, profiles!inner(full_name, is_active)")
    .eq("profiles.is_active", true)
    .order("sort_order");
  if (error) throw new Error(error.message);
  return (data ?? []).map((r: any) => ({
    userId: r.user_id,
    branch: r.branch,
    name: r.profiles.full_name,
    label: r.label,
  }));
}

export interface PostHuddleInput {
  branch: MinutesBranch;
  targetToday: string;
  yesterdayBlocker?: string | null;
  whoHoldsWhat?: string | null;
}

export async function postHuddle(input: PostHuddleInput): Promise<ActionResult> {
  const user = await getCurrentUser();
  if (!user) return { ok: false, error: "Not signed in" };
  if (!(await canPost())) return { ok: false, error: "Hanya kepala tim atau admin" };
  if (!input.targetToday.trim()) return { ok: false, error: "Isi target hari ini" };

  // Kepala tim hanya boleh mencatat untuk cabangnya sendiri (admin bebas).
  if ((await getCurrentRole()) !== "admin") {
    const mine = await getMyBriefingBranches();
    if (mine.length > 0 && !mine.includes(input.branch)) {
      return { ok: false, error: `Briefing ${input.branch} bukan cabangmu` };
    }
  }

  const date = jakartaDateString(new Date());
  const fields = {
    target_today: input.targetToday.trim(),
    yesterday_blocker: input.yesterdayBlocker?.trim() || null,
    who_holds_what: input.whoHoldsWhat?.trim() || null,
  };
  // Satu briefing per cabang per hari PER PENCATAT: koordinator toko dan kepala produksi di cabang yang sama
  // masing-masing punya briefing untuk timnya. Memperbarui hanya mengubah milik sendiri, tidak pernah milik rekan.
  const mineQuery = () =>
    db().from("team_huddles").select("id").eq("branch", input.branch).eq("huddle_date", date).eq("posted_by", user.id).maybeSingle();
  const { data: existing } = await mineQuery();
  let { error } = existing
    ? await db().from("team_huddles").update(fields).eq("id", existing.id)
    : await db()
        .from("team_huddles")
        .insert({ branch: input.branch, huddle_date: date, posted_by: user.id, ...fields });
  // Dua kirim hampir bersamaan (klik ganda): yang kedua menabrak batasan unik, jadi ulangi sebagai pembaruan.
  if (error && (error as { code?: string }).code === "23505") {
    const { data: again } = await mineQuery();
    if (again) ({ error } = await db().from("team_huddles").update(fields).eq("id", again.id));
  }
  if (error) return { ok: false, error: error.message };

  revalidatePath("/tim");
  revalidatePath("/admin/briefing");
  return { ok: true };
}

export interface WeeklyMinutesView {
  id: string;
  branch: MinutesBranch;
  weekStart: string;
  scorecardNote: string | null;
  problemAnalyzed: string | null;
  fixDescription: string | null;
  fixOwnerName: string | null;
  fixDeadline: string | null;
  requestsToOwner: string | null;
  postedByName: string | null;
  createdAt: string;
  ackNames: string[];
}

export async function listWeeklyMinutes(
  branch: MinutesBranch,
  limit = 8
): Promise<WeeklyMinutesView[]> {
  const user = await getCurrentUser();
  if (!user) return [];
  const { data } = await db()
    .from("team_weekly_minutes")
    .select("*")
    .eq("branch", branch)
    .order("week_start", { ascending: false })
    .limit(limit);
  const rows = data ?? [];
  const ids = rows.flatMap((r: any) => [r.posted_by, r.fix_owner_id]);
  const names = await namesFor(ids);
  return Promise.all(
    rows.map(async (r: any) => ({
      id: r.id,
      branch: r.branch,
      weekStart: r.week_start,
      scorecardNote: r.scorecard_note,
      problemAnalyzed: r.problem_analyzed,
      fixDescription: r.fix_description,
      fixOwnerName: r.fix_owner_id ? names.get(r.fix_owner_id) ?? null : null,
      fixDeadline: r.fix_deadline,
      requestsToOwner: r.requests_to_owner,
      postedByName: names.get(r.posted_by) ?? null,
      createdAt: r.created_at,
      ackNames: await ackNamesFor("weekly", r.id),
    }))
  );
}

export interface PostWeeklyMinutesInput {
  branch: MinutesBranch;
  weekStart: string;
  scorecardNote?: string | null;
  problemAnalyzed?: string | null;
  fixDescription?: string | null;
  fixOwnerId?: string | null;
  fixDeadline?: string | null;
  requestsToOwner?: string | null;
}

export async function postWeeklyMinutes(input: PostWeeklyMinutesInput): Promise<ActionResult> {
  const user = await getCurrentUser();
  if (!user) return { ok: false, error: "Not signed in" };
  if (!(await canPost())) return { ok: false, error: "Hanya kepala tim atau admin" };
  if (!input.weekStart) return { ok: false, error: "Tanggal minggu wajib diisi" };

  const fields = {
    scorecard_note: input.scorecardNote?.trim() || null,
    problem_analyzed: input.problemAnalyzed?.trim() || null,
    fix_description: input.fixDescription?.trim() || null,
    fix_owner_id: input.fixOwnerId || null,
    fix_deadline: input.fixDeadline || null,
    requests_to_owner: input.requestsToOwner?.trim() || null,
  };
  // Satu notulen per cabang per minggu. Memperbarui tidak boleh mengganti pencatat aslinya
  // (upsert sebelumnya menimpa `posted_by`, kesalahan yang sama dengan briefing kilat).
  const weekQuery = () =>
    db().from("team_weekly_minutes").select("id").eq("branch", input.branch).eq("week_start", input.weekStart).maybeSingle();
  const { data: existing } = await weekQuery();
  let { error } = existing
    ? await db().from("team_weekly_minutes").update(fields).eq("id", existing.id)
    : await db()
        .from("team_weekly_minutes")
        .insert({ branch: input.branch, week_start: input.weekStart, posted_by: user.id, ...fields });
  if (error && (error as { code?: string }).code === "23505") {
    const { data: again } = await weekQuery();
    if (again) ({ error } = await db().from("team_weekly_minutes").update(fields).eq("id", again.id));
  }
  if (error) return { ok: false, error: error.message };

  revalidatePath("/notulen");
  return { ok: true };
}

export async function ackMinutes(kind: "huddle" | "weekly", id: string): Promise<ActionResult> {
  const user = await getCurrentUser();
  if (!user) return { ok: false, error: "Not signed in" };
  const { error } = await db()
    .from("team_minutes_acks")
    .upsert(
      { minutes_kind: kind, minutes_id: id, user_id: user.id },
      { onConflict: "minutes_kind,minutes_id,user_id", ignoreDuplicates: true }
    );
  if (error) return { ok: false, error: error.message };
  revalidatePath("/notulen");
  return { ok: true };
}

export async function canPostTeamMinutes(): Promise<boolean> {
  return canPost();
}

/** Rekan BU Haengbocake aktif — dropdown "pemilik perbaikan" di notulen mingguan. */
export async function listHaengbocakeEmployeesForMinutes(): Promise<
  { id: string; name: string }[]
> {
  if (!(await requireActiveUser()).ok) return [];
  const { data } = await createAdminClient()
    .from("profiles")
    .select("id, full_name")
    .eq("business_unit", "Haengbocake")
    .eq("is_active", true)
    .order("full_name", { ascending: true });
  return (data ?? []).map((p) => ({ id: p.id, name: p.full_name }));
}

/**
 * Cabang kepala tim, otomatis (lihat `resolveUserBranches`: lokasi sendiri → anggota tim →
 * penugasan POS). Kosong = tidak terdeteksi → UI menawarkan pilihan cabang.
 */
export async function getMyBriefingBranches(): Promise<MinutesBranch[]> {
  const user = await getCurrentUser();
  if (!user) return [];
  return resolveUserBranches(user.id);
}
