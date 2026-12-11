"use server";

/**
 * Surat Peringatan (SP1–SP3) berbentuk surat: tanda tangan Owner + persetujuan koordinator.
 * Penerima baru melihat suratnya setelah koordinator menyetujui (RLS migrasi 377 + cek di sini).
 *
 * Penerbitan: Owner saja. Membaca/mengunduh: Owner, penerima, pembuat, koordinator
 * yang ditunjuk, serta koordinator toko / kepala produksi cabang penerima
 * (daftar `bonus_recipients`). RLS tabel hanya membuka baris ke penerima & admin,
 * jadi jalur lain dibaca lewat service-role SETELAH cek di `canView`.
 */

import { readFile } from "fs/promises";
import { join } from "path";
import { revalidatePath } from "next/cache";
import { getCurrentRole, getCurrentUser } from "@/lib/supabase/cached";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "./_supabase-admin";
import { requireAdmin, type ActionResult } from "./_gates";
import { resolveUserBranches } from "@/lib/branches/user-branches";
import { sendPushToUser } from "@/lib/push/web-push";
import {
  SP_VALID_MONTHS,
  atasanTitle,
  unitName,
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
  /** "Koordinator toko" | "Kepala produksi" | "Atasan langsung" */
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
  /** Waktu koordinator menekan "Setuju & tanda tangani"; null = belum, surat belum dirilis ke penerima. */
  coordinatorSignedAt: string | null;
  canSign: boolean;
  /** Gambar tanda tangan koordinator; null = belum menggambar. */
  coordinatorSignature: string | null;
  /** Sudah menyetujui tetapi belum menggambar, dan pemanggil adalah koordinatornya. */
  canAddSignature: boolean;
  /** Owner boleh mengunduh kapan saja; yang lain setelah surat lengkap. */
  canDownload: boolean;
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

export interface SpContext {
  /** Nama unit bisnis karyawan, dipakai di "Owner {unit}". */
  unit: string;
  signers: SpSigner[];
  defaultSignerId: string | null;
  /** Atasan karyawan ini hanya Owner (atau tidak ada penanda tangan lain): boleh terbit tanpa koordinator. */
  ownerOnlyAllowed: boolean;
}

/**
 * Penanda tangan yang cocok untuk satu karyawan: atasan langsungnya, ditambah koordinator toko /
 * kepala produksi (hanya Haengbocake). Pilihan awal: atasan yang kepala produksi, lalu atasan yang
 * koordinator toko, lalu atasan lain, lalu koordinator cabangnya.
 */
async function buildContext(userId: string): Promise<SpContext> {
  const [{ data: me }, { data: links }, recipients, branches] = await Promise.all([
    db().from("profiles").select("business_unit").eq("id", userId).maybeSingle(),
    db().from("team_members").select("leader_id").eq("member_id", userId),
    listSigners(),
    resolveUserBranches(userId),
  ]);
  const unit = unitName(me?.business_unit);
  const leaderIds: string[] = (links ?? []).map((l: any) => l.leader_id);
  const { data: leaders } = leaderIds.length
    ? await db().from("profiles").select("id, full_name, role").in("id", leaderIds).eq("is_active", true)
    : { data: [] as any[] };
  const staffLeaders: any[] = (leaders ?? []).filter((l: any) => l.role !== "admin");

  const signers = unit === "Haengbocake" ? recipients.filter((s) => s.userId !== userId) : [];
  for (const l of staffLeaders) {
    if (!signers.some((s) => s.userId === l.id))
      signers.push({ userId: l.id, name: l.full_name, branch: "", role: "Atasan langsung" });
  }

  const ownerOnlyAllowed = signers.length === 0 || ((leaders ?? []).length > 0 && staffLeaders.length === 0);
  const isLeader = (s: SpSigner) => staffLeaders.some((l: any) => l.id === s.userId);
  const pick =
    signers.find((s) => isLeader(s) && /produksi/i.test(s.role)) ??
    signers.find((s) => isLeader(s) && /koordinator/i.test(s.role)) ??
    signers.find(isLeader) ??
    (ownerOnlyAllowed ? undefined : signers.find((s) => s.branch === branches[0] && /koordinator/i.test(s.role)));
  return { unit, signers, defaultSignerId: pick?.userId ?? null, ownerOnlyAllowed };
}

export async function getSpContext(userId: string): Promise<SpContext | null> {
  if (!(await requireAdmin()).ok) return null;
  return buildContext(userId);
}

/**
 * Tanda tangan Owner terpasang otomatis saat Owner menekan Terbitkan. `sp-owner.png` adalah salinan
 * kecil dari tanda tangan yang dipakai kontrak kerja (disimpan di baris SP, jadi harus ringan).
 */
async function ownerSignatureDataUrl(): Promise<string> {
  const png = await readFile(join(process.cwd(), "public", "signatures", "sp-owner.png"));
  return `data:image/png;base64,${png.toString("base64")}`;
}

export async function createSpLetter(input: {
  userId: string;
  level: SanctionLevel;
  letter: SpLetter;
  sopReference?: string | null;
  /** null = tanpa koordinator, hanya diizinkan bila `ownerOnlyAllowed`. */
  coordinatorId: string | null;
}): Promise<ActionResult<{ id: string }>> {
  const gate = await requireAdmin();
  if (!gate.ok) return { ok: false, error: "Sanksi (SP1/SP2/SP3) hanya bisa diterbitkan Owner" };
  if (!input.userId) return { ok: false, error: "Pilih karyawan dulu" };
  if (!isSanctionLevel(input.level)) return { ok: false, error: "Tingkat SP tidak dikenal" };
  const parsed = parseLetter(input.letter);
  if (!parsed.ok) return parsed;

  const context = await buildContext(input.userId);
  const signer = context.signers.find((s) => s.userId === input.coordinatorId) ?? null;
  if (!signer && (input.coordinatorId || !context.ownerOnlyAllowed))
    return { ok: false, error: "Pilih koordinator yang menyetujui" };

  const branches = await resolveUserBranches(input.userId);
  const now = new Date().toISOString();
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
      letter: { ...parsed.letter, unit: context.unit, atasan: signer ? atasanTitle(signer.role) : null },
      letter_branch: branches[0] ?? (signer?.branch || null),
      coordinator_id: signer?.userId ?? null,
      owner_signature: await ownerSignatureDataUrl(),
      owner_signed_at: now,
      // Tanpa koordinator tidak ada yang ditunggu: surat langsung dirilis.
      coordinator_signed_at: signer ? null : now,
    })
    .select("id")
    .single();
  if (error) return { ok: false, error: error.message };

  void sendPushToUser(signer?.userId ?? input.userId, {
    title: signer ? "Surat SP menunggu persetujuanmu" : "Kamu menerima surat peringatan",
    body: signer ? "Buka untuk membaca, lalu setujui." : "Buka untuk membaca dan menanggapi.",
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
      "id, user_id, author_id, sp_level, letter, letter_branch, created_at, valid_until, sop_reference, coordinator_id, owner_signature, coordinator_signature, coordinator_signed_at"
    )
    .eq("id", id)
    .not("letter", "is", null)
    .maybeSingle();
  if (!row || !isSanctionLevel(row.sp_level)) return null;

  const isRecipient = row.user_id === user.id;
  const isOwner = (await getCurrentRole()) === "admin";
  const canView =
    isOwner ||
    [row.author_id, row.coordinator_id].includes(user.id) ||
    (isRecipient
      ? !!row.coordinator_signed_at
      : !!row.letter_branch && (await mySignerBranches(user.id)).includes(row.letter_branch));
  if (!canView) return null;

  const ids = [row.user_id, row.author_id, row.coordinator_id].filter(Boolean);
  const { data: people } = await db().from("profiles").select("id, full_name").in("id", ids);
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
    coordinatorRole: (row.letter as SpLetter).atasan ?? "Koordinator Toko",
    coordinatorSignedAt: row.coordinator_signed_at,
    canSign: row.coordinator_id === user.id && !row.coordinator_signed_at,
    coordinatorSignature: row.coordinator_signature,
    canAddSignature: row.coordinator_id === user.id && !!row.coordinator_signed_at && !row.coordinator_signature,
    canDownload: !!row.owner_signature && (isOwner || !!row.coordinator_signed_at),
  };
}

/**
 * Dipakai koordinator yang ditunjuk, dua keadaan:
 *  - belum menyetujui: menyetujui (sekaligus merilis surat); gambar tanda tangan opsional,
 *    tanpa gambar dipakai gambar terakhir miliknya bila ada.
 *  - sudah menyetujui tanpa gambar: menambahkan gambar tanda tangannya.
 * Gambar hanya bisa berasal dari akun koordinator itu sendiri.
 */
export async function signSpLetter(id: string, signature?: string | null): Promise<ActionResult> {
  const user = await getCurrentUser();
  if (!user) return { ok: false, error: "Belum masuk" };
  if (signature && !isSignatureDataUrl(signature))
    return { ok: false, error: "Tanda tangan harus PNG/JPG, maks. 300 KB" };
  const notMine = { ok: false as const, error: "Surat ini tidak menunggu tanda tanganmu" };

  const { data: row } = await db()
    .from("employee_coaching_notes")
    .select("user_id, coordinator_signature, coordinator_signed_at")
    .eq("id", id)
    .eq("coordinator_id", user.id)
    .maybeSingle();
  if (!row) return notMine;

  const approving = !row.coordinator_signed_at;
  let image: string | null = signature || row.coordinator_signature;
  if (approving && !image) {
    const { data: last } = await db()
      .from("employee_coaching_notes")
      .select("coordinator_signature")
      .eq("coordinator_id", user.id)
      .not("coordinator_signature", "is", null)
      .order("coordinator_signed_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    image = last?.coordinator_signature ?? null;
  }
  if (!approving && (row.coordinator_signature || !signature)) return notMine;

  // Filter di UPDATE menjaga dari dua ketukan bersamaan: persetujuan dan gambar hanya terisi sekali.
  const update = db()
    .from("employee_coaching_notes")
    .update({
      coordinator_signature: image,
      ...(approving ? { coordinator_signed_at: new Date().toISOString() } : {}),
    })
    .eq("id", id)
    .eq("coordinator_id", user.id);
  const { data, error } = await (approving
    ? update.is("coordinator_signed_at", null)
    : update.is("coordinator_signature", null)
  ).select("id");
  if (error) return { ok: false, error: error.message };
  if (!data?.length) return notMine;

  if (approving) {
    void sendPushToUser(row.user_id, {
      title: "Kamu menerima surat peringatan",
      body: "Buka untuk membaca dan menanggapi.",
      url: `/sp/${id}`,
    });
  }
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
