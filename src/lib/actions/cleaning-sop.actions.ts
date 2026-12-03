"use server";

import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { requireAdmin, type ActionResult } from "./_gates";
import { jakartaDateString } from "@/lib/utils/jakarta";
import { FIX_OPTIONS, type RevisionRow, type SopFixRow } from "@/lib/cleaning/sop-findings";
import { clip, logChecklistRevision } from "@/lib/cleaning/revisions";

/**
 * Perbaikan SOP & "sudah dicek" untuk halaman /admin/cleaning (migrasi 189).
 *
 * Menulis lewat client BER-SESI (bukan service role): RLS kedua tabel hanya meloloskan
 * `is_admin()`, jadi bila gate di sini suatu hari keliru, database tetap menolak.
 * `as any` karena tabelnya baru dan belum ada di types.ts hasil generate — pola yang sama
 * dipakai cleaning-review.actions.ts.
 */

const MAX_NOTE = 500;
const VALID_ACTIONS = new Set(FIX_OPTIONS.map(([a]) => a));

/** Semua perbaikan SOP, terbaru dulu. */
export async function listSopFixes(): Promise<SopFixRow[]> {
  const gate = await requireAdmin();
  if (!gate.ok) return [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const supabase = (await createClient()) as any;
  const { data } = await supabase
    .from("cleaning_sop_fixes")
    .select("id, item_id, branch_key, action, note, base_pct, started_on, created_at")
    .order("started_on", { ascending: false })
    .order("created_at", { ascending: false })
    .limit(100);
  return ((data ?? []) as Array<{
    id: string;
    item_id: string;
    branch_key: string;
    action: string;
    note: string | null;
    base_pct: number;
    started_on: string;
    created_at: string;
  }>).map((r) => ({
    id: r.id,
    itemId: r.item_id,
    branchKey: r.branch_key,
    action: r.action,
    note: r.note,
    basePct: r.base_pct,
    startedOn: r.started_on,
    createdAt: r.created_at,
  }));
}

/** Riwayat perubahan checklist (terbaru dulu) — dasar mendeteksi apakah SOP benar-benar diubah. */
export async function listAllChecklistRevisions(): Promise<RevisionRow[]> {
  const gate = await requireAdmin();
  if (!gate.ok) return [];
  const supabase = await createClient();
  const { data } = await supabase
    .from("cleaning_checklist_revisions")
    .select("checklist_id, created_at, summary")
    .order("created_at", { ascending: false })
    .limit(2000);
  return (data ?? []).map((r) => ({ checklistId: r.checklist_id, at: r.created_at, summary: r.summary }));
}

/**
 * Atur gate AI satu titik: `meter_kwh` menolak sisa token di bawah `minKwh`; `ac_off` dan
 * `ac_off_louver` (mulut menutup saat mati) menolak foto AC yang masih menyala. `gate` null mematikan gate. Perubahan tercatat di riwayat checklist.
 */
export async function setItemAiGate(input: {
  itemId: string;
  gate: { kind: "meter_kwh"; minKwh: number } | { kind: "ac_off" | "ac_off_louver" } | null;
}): Promise<ActionResult> {
  const gate = await requireAdmin();
  if (!gate.ok) return { ok: false, error: gate.error };
  if (!input.itemId) return { ok: false, error: "Titik tidak dikenal" };
  const kind = input.gate?.kind ?? null;
  const min = input.gate?.kind === "meter_kwh" ? Number(input.gate.minKwh) : null;
  if (min != null && (!Number.isFinite(min) || min <= 0 || min > 100_000)) {
    return { ok: false, error: "Batas harus angka lebih dari 0" };
  }
  const supabase = await createClient();
  const { data: item } = await supabase
    .from("cleaning_checklist_items")
    .select("checklist_id, title, requires_photo")
    .eq("id", input.itemId)
    .maybeSingle();
  if (!item) return { ok: false, error: "Titik tidak ditemukan" };
  if (kind != null && !item.requires_photo) return { ok: false, error: "Titik ini tidak mewajibkan foto" };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const db = supabase as any;
  const { error } =
    kind == null
      ? await db.from("cleaning_item_ai_gates").delete().eq("item_id", input.itemId)
      : await db
          .from("cleaning_item_ai_gates")
          .upsert(
            { item_id: input.itemId, kind, min_value: min, is_active: true, updated_by: gate.userId, updated_at: new Date().toISOString() },
            { onConflict: "item_id" }
          );
  if (error) return { ok: false, error: error.message };
  await logChecklistRevision(
    supabase,
    item.checklist_id,
    gate.userId,
    `Titik "${clip(item.title)}": ` +
      (kind == null ? "gate AI dimatikan" : kind !== "meter_kwh" ? "gate AI cek AC mati" : `gate AI sisa token ≥ ${min} kWh`)
  );
  revalidatePath("/admin/cleaning");
  return { ok: true };
}

/** Catat perbaikan SOP pada satu titik. Pemantauan efeknya baru mulai saat checklist-nya diubah. */
export async function createSopFix(input: {
  itemId: string;
  branchKey: string;
  action: string;
  note?: string | null;
  /** Kepatuhan titik (14 hari) saat keputusan dibuat — dibekukan sebagai angka dasar. */
  basePct: number;
}): Promise<ActionResult> {
  const gate = await requireAdmin();
  if (!gate.ok) return { ok: false, error: gate.error };
  if (!input.itemId) return { ok: false, error: "Titik tidak dikenal" };
  if (!input.branchKey) return { ok: false, error: "Cabang tidak dikenal" };
  if (!VALID_ACTIONS.has(input.action)) return { ok: false, error: "Jenis perbaikan tidak dikenal" };
  const note = input.note?.trim() || null;
  if (note && note.length > MAX_NOTE) return { ok: false, error: `Catatan maksimal ${MAX_NOTE} karakter` };
  const base = Math.round(Number(input.basePct));
  if (!Number.isFinite(base) || base < 0 || base > 100) return { ok: false, error: "Angka dasar tidak valid" };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const supabase = (await createClient()) as any;
  const { error } = await supabase.from("cleaning_sop_fixes").insert({
    item_id: input.itemId,
    branch_key: input.branchKey,
    action: input.action,
    note,
    base_pct: base,
    started_on: jakartaDateString(new Date()),
    created_by: gate.userId,
  });
  if (error) return { ok: false, error: error.message };
  revalidatePath("/admin/cleaning");
  return { ok: true };
}

/** Himpunan temuan yang sudah dicek, sebagai `${itemId}|${ackKey}` (90 hari terakhir saja). */
export async function listFindingAcks(): Promise<string[]> {
  const gate = await requireAdmin();
  if (!gate.ok) return [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const supabase = (await createClient()) as any;
  const since = new Date(Date.now() - 90 * 86_400_000).toISOString();
  const { data } = await supabase
    .from("cleaning_finding_acks")
    .select("item_id, ack_key")
    .gte("acked_at", since)
    .limit(2000);
  return ((data ?? []) as Array<{ item_id: string; ack_key: string }>).map((r) => `${r.item_id}|${r.ack_key}`);
}

/** Tandai temuan "sudah dicek". Idempoten. */
export async function ackFinding(input: { itemId: string; ackKey: string }): Promise<ActionResult> {
  const gate = await requireAdmin();
  if (!gate.ok) return { ok: false, error: gate.error };
  if (!input.itemId || !input.ackKey) return { ok: false, error: "Temuan tidak dikenal" };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const supabase = (await createClient()) as any;
  const { error } = await supabase
    .from("cleaning_finding_acks")
    .upsert(
      { item_id: input.itemId, ack_key: input.ackKey, acked_by: gate.userId, acked_at: new Date().toISOString() },
      { onConflict: "item_id,ack_key" }
    );
  if (error) return { ok: false, error: error.message };
  revalidatePath("/admin/cleaning");
  return { ok: true };
}

/** Batalkan "sudah dicek" (tombol Urungkan). */
export async function unackFinding(input: { itemId: string; ackKey: string }): Promise<ActionResult> {
  const gate = await requireAdmin();
  if (!gate.ok) return { ok: false, error: gate.error };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const supabase = (await createClient()) as any;
  const { error } = await supabase
    .from("cleaning_finding_acks")
    .delete()
    .eq("item_id", input.itemId)
    .eq("ack_key", input.ackKey);
  if (error) return { ok: false, error: error.message };
  revalidatePath("/admin/cleaning");
  return { ok: true };
}
