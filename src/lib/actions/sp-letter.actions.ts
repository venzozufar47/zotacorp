"use server";

/**
 * Surat Peringatan (SP1–SP3) berbentuk surat, bertanda tangan Owner + koordinator.
 *
 * Penerbitan: Owner saja. Membaca/mengunduh: Owner, penerima, pembuat, koordinator
 * yang ditunjuk, serta koordinator toko / kepala produksi cabang penerima
 * (daftar `bonus_recipients`). RLS tabel hanya membuka baris ke penerima & admin,
 * jadi jalur lain dibaca lewat service-role SETELAH cek di `canView`.
 */

import { revalidatePath } from "next/cache";
import { getCurrentRole, getCurrentUser } from "@/lib/supabase/cached";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "./_supabase-admin";
import { requireAdmin, type ActionResult } from "./_gates";
import { resolveUserBranches } from "@/lib/branches/user-branches";
import { sendPushToUser } from "@/lib/push/web-push";
import {
  SP_VALID_MONTHS,
  isSanctionLevel,
  isSignatureDataUrl,
  letterSummary,
  parseLetter,
  type SanctionLevel,
  type SpLetter,
} from "@/lib/coaching/letter";

/* eslint-disable @typescript-eslint/no-explicit-any */

export interface SpSigner {
  userId: string;
  name: string;
  branch: string;
  /** "Koordinator toko" | "Kepala produksi" */
  role: string;
}

export interface SpLetterListItem {
  id: string;
  userName: string;
  level: SanctionLevel;
  createdAt: string;
  validUntil: string | null;
  /** Pemanggil adalah koordinator yang ditunjuk dan belum tanda tangan. */
  needsMySignature: boolean;
  fullySigned: boolean;
}

export interface SpLetterView {
  id: string;
  level: SanctionLevel;
  letter: SpLetter;
  userName: string;
  branch: string | null;
  createdAt: string;
  validUntil: string | null;
  sopReference: string | null;
  ownerName: string;
  ownerSignature: string | null;
  coordinatorName: string | null;
  coordinatorRole: string;
  coordinatorSignature: string | null;
  canSign: boolean;
}

const db = () => createAdminClient() as any;

function revalidateSp(id?: string) {
  for (const p of ["/admin/sp", "/tim", "/dashboard"]) revalidatePath(p);
  if (id) revalidatePath(`/sp/${id}`);
}

async function listSigners(): Promise<SpSigner[]> {
  const { data: rows } = await db()
    .from("bonus_recipients")
    .select("branch, user_id, label, sort_order")
    .order("branch")
    .order("sort_order", { ascending: false });
  if (!rows?.length) return [];
  const { data: people } = await db()
    .from("profiles")
    .select("id, full_name")
    .in("id", rows.map((r: any) => r.user_id))
    .eq("is_active", true);
  const name = new Map<string, string>((people ?? []).map((p: any) => [p.id, p.full_name]));
  return rows
    .filter((r: any) => name.has(r.user_id))
    .map((r: any) => ({ userId: r.user_id, name: name.get(r.user_id)!, branch: r.branch, role: r.label }));
}

export async function listSpSigners(): Promise<SpSigner[]> {
  if (!(await requireAdmin()).ok) return [];
  return listSigners();
}

/** Koordinator toko cabang karyawan, sebagai pilihan awal di form. null = pilih manual. */
export async function defaultSpSigner(userId: string): Promise<string | null> {
  if (!(await requireAdmin()).ok) return null;
  const [signers, branches] = await Promise.all([listSigners(), resolveUserBranches(userId)]);
  const match = signers.find(
    (s) => s.userId !== userId && s.branch === branches[0] && /koordinator/i.test(s.role)
  );
  return match?.userId ?? null;
}

export async function createSpLetter(input: {
  userId: string;
  level: SanctionLevel;
  letter: SpLetter;
  sopReference?: string | null;
  coordinatorId: string;
  ownerSignature: string;
}): Promise<ActionResult<{ id: string }>> {
  const gate = await requireAdmin();
  if (!gate.ok) return { ok: false, error: "Sanksi (SP1/SP2/SP3) hanya bisa diterbitkan Owner" };
  if (!input.userId) return { ok: false, error: "Pilih karyawan dulu" };
  if (!isSanctionLevel(input.level)) return { ok: false, error: "Tingkat SP tidak dikenal" };
  const parsed = parseLetter(input.letter);
  if (!parsed.ok) return parsed;
  if (!isSignatureDataUrl(input.ownerSignature))
    return { ok: false, error: "Tanda tangan Owner belum ada (PNG/JPG, maks. 300 KB)" };

  const signer = (await listSigners()).find((s) => s.userId === input.coordinatorId);
  if (!signer) return { ok: false, error: "Pilih koordinator yang ikut tanda tangan" };
  if (signer.userId === input.userId)
    return { ok: false, error: "Penerima SP tidak bisa menjadi penanda tangan" };

  const branches = await resolveUserBranches(input.userId);
  const validUntil = new Date();
  validUntil.setMonth(validUntil.getMonth() + SP_VALID_MONTHS);

  const supabase = (await createClient()) as any;
  const { data, error } = await supabase
    .from("employee_coaching_notes")
    .insert({
      user_id: input.userId,
      author_id: gate.userId,
      context: "sp",
      body: letterSummary(input.level, parsed.letter),
      sp_level: input.level,
      sop_reference: input.sopReference?.trim() || null,
      valid_until: validUntil.toISOString().slice(0, 10),
      letter: parsed.letter,
      letter_branch: branches[0] ?? signer.branch,
      coordinator_id: signer.userId,
      owner_signature: input.ownerSignature,
      owner_signed_at: new Date().toISOString(),
    })
    .select("id")
    .single();
  if (error) return { ok: false, error: error.message };

  void sendPushToUser(signer.userId, {
    title: "Surat SP menunggu tanda tanganmu",
    body: "Buka untuk membaca dan menandatangani.",
    url: `/sp/${data.id}`,
  });
  revalidateSp(data.id);
  return { ok: true, data: { id: data.id } };
}

/** Cabang tempat pemanggil menjabat koordinator toko / kepala produksi. */
async function mySignerBranches(userId: string): Promise<string[]> {
  const { data } = await db().from("bonus_recipients").select("branch").eq("user_id", userId);
  return (data ?? []).map((r: any) => r.branch);
}

export async function getSpLetter(id: string): Promise<SpLetterView | null> {
  const user = await getCurrentUser();
  if (!user || !/^[0-9a-f-]{36}$/i.test(id)) return null;
  const { data: row } = await db()
    .from("employee_coaching_notes")
    .select(
      "id, user_id, author_id, sp_level, letter, letter_branch, created_at, valid_until, sop_reference, coordinator_id, owner_signature, coordinator_signature"
    )
    .eq("id", id)
    .not("letter", "is", null)
    .maybeSingle();
  if (!row || !isSanctionLevel(row.sp_level)) return null;

  const canView =
    [row.user_id, row.author_id, row.coordinator_id].includes(user.id) ||
    (await getCurrentRole()) === "admin" ||
    (!!row.letter_branch && (await mySignerBranches(user.id)).includes(row.letter_branch));
  if (!canView) return null;

  const ids = [row.user_id, row.author_id, row.coordinator_id].filter(Boolean);
  const [{ data: people }, signers] = await Promise.all([
    db().from("profiles").select("id, full_name").in("id", ids),
    listSigners(),
  ]);
  const name = new Map<string, string>((people ?? []).map((p: any) => [p.id, p.full_name]));

  return {
    id: row.id,
    level: row.sp_level,
    letter: row.letter as SpLetter,
    userName: name.get(row.user_id) ?? "—",
    branch: row.letter_branch,
    createdAt: row.created_at,
    validUntil: row.valid_until,
    sopReference: row.sop_reference,
    ownerName: name.get(row.author_id) ?? "Owner",
    ownerSignature: row.owner_signature,
    coordinatorName: name.get(row.coordinator_id) ?? null,
    coordinatorRole: signers.find((s) => s.userId === row.coordinator_id)?.role ?? "Koordinator toko",
    coordinatorSignature: row.coordinator_signature,
    canSign: row.coordinator_id === user.id && !row.coordinator_signature,
  };
}

export async function signSpLetter(id: string, signature: string): Promise<ActionResult> {
  const user = await getCurrentUser();
  if (!user) return { ok: false, error: "Belum masuk" };
  if (!isSignatureDataUrl(signature))
    return { ok: false, error: "Tanda tangan harus PNG/JPG, maks. 300 KB" };
  // Filter di UPDATE = gate: hanya koordinator yang ditunjuk, dan hanya sekali.
  const { data, error } = await db()
    .from("employee_coaching_notes")
    .update({ coordinator_signature: signature, coordinator_signed_at: new Date().toISOString() })
    .eq("id", id)
    .eq("coordinator_id", user.id)
    .is("coordinator_signature", null)
    .select("id");
  if (error) return { ok: false, error: error.message };
  if (!data?.length) return { ok: false, error: "Surat ini tidak menunggu tanda tanganmu" };
  revalidateSp(id);
  return { ok: true };
}

/** Surat SP yang boleh dibaca pemanggil sebagai koordinator toko / kepala produksi (bukan miliknya sendiri). */
export async function listBranchSpLetters(): Promise<SpLetterListItem[]> {
  const user = await getCurrentUser();
  if (!user) return [];
  const branches = await mySignerBranches(user.id);
  const filters = [`coordinator_id.eq.${user.id}`];
  if (branches.length) filters.push(`letter_branch.in.(${branches.join(",")})`);

  // Kolom tanda tangan (gambar) sengaja tidak diambil di daftar; cukup waktu tandanya.
  const { data } = await db()
    .from("employee_coaching_notes")
    .select("id, user_id, sp_level, created_at, valid_until, coordinator_id, owner_signed_at, coordinator_signed_at")
    .not("letter", "is", null)
    .neq("user_id", user.id)
    .or(filters.join(","))
    .order("created_at", { ascending: false })
    .limit(30);
  if (!data?.length) return [];
  const { data: people } = await db()
    .from("profiles")
    .select("id, full_name")
    .in("id", data.map((r: any) => r.user_id));
  const name = new Map<string, string>((people ?? []).map((p: any) => [p.id, p.full_name]));
  return data.map((r: any) => ({
    id: r.id,
    userName: name.get(r.user_id) ?? "—",
    level: r.sp_level,
    createdAt: r.created_at,
    validUntil: r.valid_until,
    needsMySignature: r.coordinator_id === user.id && !r.coordinator_signed_at,
    fullySigned: !!r.owner_signed_at && !!r.coordinator_signed_at,
  }));
}
