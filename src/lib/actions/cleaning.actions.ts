"use server";

import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "./_supabase-admin";
import { getAiGate, runAiGate, type GateOutcome } from "@/lib/cleaning/ai-gate";
import {
  getCurrentUser,
  getCurrentRole,
  getCachedAttendanceSettings,
} from "@/lib/supabase/cached";
import { jakartaDateString } from "@/lib/utils/jakarta";
import { isWorkdayFor, jakartaDayOfWeek } from "@/lib/utils/workdays";
import { localHhmm } from "@/lib/utils/break-windows";
import {
  cleaningDeadlinePassed,
  cleaningWindowOpen,
  cleaningWindowLabel,
} from "@/lib/utils/cleaning-window";
import { isOnDutyToday, type RotationMode } from "@/lib/utils/cleaning-rotation";
import { logChecklistRevision, clip } from "@/lib/cleaning/revisions";
import { isSampledSession } from "@/lib/cleaning/governance";
import {
  branchDutySlotFor,
  resolveBranchDuty,
} from "@/lib/utils/cleaning-branch-duty";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** One requested photo ("slot") within an item, with its own reference. */
export interface ItemPhoto {
  id: string;
  label: string | null;
  reference_photo_path: string | null;
  sort_order: number;
}

export interface CleaningItem {
  id: string;
  title: string;
  note: string | null;
  requires_photo: boolean;
  sort_order: number;
  /** Requested photo slots. Empty + requires_photo → one generic photo. */
  photos: ItemPhoto[];
  /** Gate AI aktif: batas minimal sisa token (kWh) yang dibaca dari foto. null = tanpa gate. */
  ai_gate_min: number | null;
  /** Gate AI aktif: AC di foto harus sudah mati. */
  ai_gate_ac_off: boolean;
}

export interface CleaningChecklist {
  id: string;
  name: string;
  description: string | null;
  is_active: boolean;
  created_at: string;
  /** Pemilik SOP — yang bertanggung jawab menjaganya tetap mutakhir. */
  owner_id: string | null;
  owner_name: string | null;
  /** Interval tinjau ulang (hari); null = tanpa jadwal. */
  review_every_days: number | null;
  last_reviewed_at: string | null;
  /** Waktu perubahan terakhir (dari riwayat); null = belum pernah diubah sejak dicatat. */
  revised_at: string | null;
  items: CleaningItem[];
}

export interface CleaningAssignmentRow {
  id: string;
  checklist_id: string;
  checklist_name: string;
  user_id: string;
  user_name: string;
  business_unit: string | null;
  weekdays: number;
  block_checkout: boolean;
  is_active: boolean;
  window_mode: string;
  window_start: string | null;
  window_end: string | null;
  rotation_group_id: string | null;
  rotation_order: number;
  rotation_mode: string;
  rotation_member_count: number;
  rotation_anchor: string | null;
  skip_holidays: boolean;
  /** Riwayat/jadwal mulai dari tanggal ini; null = sejak dulu. */
  starts_on: string | null;
  /** Masa uji sampai tanggal ini (termasuk); null = tanpa masa uji. */
  trial_until: string | null;
}

/** One thing the employee must complete: a checkbox, a generic photo, or a
 *  named photo slot. photo_req_id null = checkbox/generic. */
export interface TodayUnit {
  photo_req_id: string | null;
  label: string | null;
  requires_photo: boolean;
  reference_photo_path: string | null;
  completion: {
    id: string;
    photo_path: string | null;
    completed_at: string;
  } | null;
}

export interface TodayTaskItem {
  id: string;
  title: string;
  note: string | null;
  sort_order: number;
  units: TodayUnit[];
  done: boolean;
  /** Mode batas waktu: ada foto/centang titik ini yang dikirim SETELAH batas → tercatat Telat. */
  completed_late: boolean;
}

export interface TodayTask {
  assignment_id: string;
  checklist_id: string;
  checklist_name: string;
  block_checkout: boolean;
  /** Whether the time-of-day window is currently open (true if no window). */
  window_open: boolean;
  /** Human label of the window, or null if unrestricted. */
  window_label: string | null;
  /** Mode batas waktu & jamnya sudah lewat: masih boleh dikerjakan, tapi tercatat terlambat. */
  deadline_passed: boolean;
  /** Jam batas ("HH:MM") bila mode batas waktu, selain itu null. */
  deadline_time: string | null;
  /** Masa uji: belum dihitung & tidak mengunci absen pulang. */
  trial: boolean;
  /** Tanggal terakhir masa uji (YYYY-MM-DD) bila trial. */
  trial_until: string | null;
  items: TodayTaskItem[];
}

export interface TodayCleaningTasks {
  date: string;
  /** True only when the user has an open check-in today (checked in, not out). */
  checked_in: boolean;
  tasks: TodayTask[];
}

export interface BlockingChecklist {
  checklist_name: string;
  remaining: string[];
}

export interface MonitorUnit {
  photo_req_id: string | null;
  label: string | null;
  requires_photo: boolean;
  completed: boolean;
  photo_path: string | null;
  completion_id: string | null;
}

export interface MonitorItem {
  id: string;
  title: string;
  completed: boolean;
  photo_missing: number;
  units: MonitorUnit[];
}

export interface MonitorRow {
  assignment_id: string;
  user_id: string;
  user_name: string;
  business_unit: string | null;
  checklist_name: string;
  block_checkout: boolean;
  total_items: number;
  completed_items: number;
  photo_missing: number;
  is_exception: boolean;
  items: MonitorItem[];
}

async function requireAdmin(): Promise<
  { ok: true } | { ok: false; error: string }
> {
  const role = await getCurrentRole();
  if (role !== "admin") return { ok: false, error: "Forbidden" };
  return { ok: true };
}

async function getTimezone(): Promise<string> {
  const settings = await getCachedAttendanceSettings();
  return settings?.timezone ?? "Asia/Jakarta";
}

/** Catat perubahan SOP atas nama admin yang sedang login. Tidak pernah melempar. */
async function logRev(
  supabase: Awaited<ReturnType<typeof createClient>>,
  checklistId: string | null | undefined,
  summary: string
): Promise<void> {
  const user = await getCurrentUser();
  await logChecklistRevision(supabase, checklistId, user?.id ?? null, summary);
}

/** Riwayat untuk perubahan di level titik: cari SOP & judul titiknya dulu. */
async function logItemRev(
  supabase: Awaited<ReturnType<typeof createClient>>,
  itemId: string,
  what: string
): Promise<void> {
  const { data: it } = await supabase
    .from("cleaning_checklist_items")
    .select("checklist_id, title")
    .eq("id", itemId)
    .maybeSingle();
  if (it) await logRev(supabase, it.checklist_id, `Titik "${clip(it.title)}": ${what}`);
}

const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Validasi + normalisasi tanggal mulai / masa uji dari form. */
function normalizeSchedule(
  startsOn: string | null | undefined,
  trialUntil: string | null | undefined
):
  | { ok: true; starts_on: string | null; trial_until: string | null }
  | { ok: false; error: string } {
  const s = startsOn?.trim() || null;
  const t = trialUntil?.trim() || null;
  if (s && !YMD_RE.test(s)) return { ok: false, error: "Tanggal mulai tidak valid." };
  if (t && !YMD_RE.test(t)) return { ok: false, error: "Tanggal masa uji tidak valid." };
  if (s && t && t < s) {
    return { ok: false, error: "Masa uji tidak boleh berakhir sebelum tanggal mulai." };
  }
  return { ok: true, starts_on: s, trial_until: t };
}

interface UnitSpec {
  photo_req_id: string | null;
  label: string | null;
  requires_photo: boolean;
  reference_photo_path: string | null;
}

/** The required completion units for an item:
 *   - requires_photo false → one checkbox (null id, no photo)
 *   - requires_photo true + slots → one photo per slot
 *   - requires_photo true + no slots → one generic photo (null id) */
function requiredUnits(item: {
  requires_photo: boolean;
  photos: ItemPhoto[];
}): UnitSpec[] {
  if (!item.requires_photo) {
    return [{ photo_req_id: null, label: null, requires_photo: false, reference_photo_path: null }];
  }
  const slots = (item.photos ?? []).slice().sort((a, b) => a.sort_order - b.sort_order);
  if (slots.length === 0) {
    return [
      {
        photo_req_id: null,
        label: null,
        requires_photo: true,
        reference_photo_path: null,
      },
    ];
  }
  return slots.map((s) => ({
    photo_req_id: s.id,
    label: s.label,
    requires_photo: true,
    reference_photo_path: s.reference_photo_path,
  }));
}

// ---------------------------------------------------------------------------
// Admin: checklist templates + items
// ---------------------------------------------------------------------------

export async function listChecklists(): Promise<CleaningChecklist[]> {
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("cleaning_checklists")
    .select(
      "id, name, description, is_active, created_at, owner_id, review_every_days, last_reviewed_at, owner:profiles!owner_id(full_name), items:cleaning_checklist_items(id, title, note, requires_photo, sort_order, photos:cleaning_item_photos(id, label, reference_photo_path, sort_order))"
    )
    .order("created_at", { ascending: true });
  if (error || !data) return [];
  // Gate AI per titik (tabel baru, hanya terbaca admin lewat RLS).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: gates } = await (supabase as any)
    .from("cleaning_item_ai_gates")
    .select("item_id, kind, min_value")
    .eq("is_active", true);
  const gateRows = (gates ?? []) as Array<{ item_id: string; kind: string; min_value: number | string | null }>;
  const gateMin = new Map<string, number>(
    gateRows.filter((g) => g.kind === "meter_kwh").map((g) => [g.item_id, Number(g.min_value)])
  );
  const acGates = new Set(gateRows.filter((g) => g.kind.startsWith("ac_off")).map((g) => g.item_id));
  // Perubahan terakhir tiap SOP (terbaru dulu → entri pertama per SOP menang).
  const { data: revs } = await supabase
    .from("cleaning_checklist_revisions")
    .select("checklist_id, created_at")
    .order("created_at", { ascending: false })
    .limit(2000);
  const revisedAt = new Map<string, string>();
  for (const r of revs ?? []) {
    if (!revisedAt.has(r.checklist_id)) revisedAt.set(r.checklist_id, r.created_at);
  }
  return data.map((c) => ({
    id: c.id,
    name: c.name,
    description: c.description,
    is_active: c.is_active,
    created_at: c.created_at,
    owner_id: c.owner_id,
    owner_name: (c.owner as { full_name?: string | null } | null)?.full_name ?? null,
    review_every_days: c.review_every_days,
    last_reviewed_at: c.last_reviewed_at,
    revised_at: revisedAt.get(c.id) ?? null,
    items: (c.items ?? [])
      .slice()
      .sort((a, b) => a.sort_order - b.sort_order)
      .map((it) => ({
        id: it.id,
        title: it.title,
        note: it.note,
        requires_photo: it.requires_photo,
        sort_order: it.sort_order,
        ai_gate_min: gateMin.get(it.id) ?? null,
        ai_gate_ac_off: acGates.has(it.id),
        photos: (it.photos ?? [])
          .slice()
          .sort((a, b) => a.sort_order - b.sort_order)
          .map((p) => ({
            id: p.id,
            label: p.label,
            reference_photo_path: p.reference_photo_path,
            sort_order: p.sort_order,
          })),
      })),
  }));
}

export async function createChecklist(input: {
  name: string;
  description?: string;
}): Promise<{ ok: true; id: string } | { error: string }> {
  const gate = await requireAdmin();
  if (!gate.ok) return { error: gate.error };
  const name = input.name?.trim();
  if (!name) return { error: "Nama checklist wajib diisi." };
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("cleaning_checklists")
    .insert({ name, description: input.description?.trim() || null })
    .select("id")
    .single();
  if (error || !data) return { error: error?.message ?? "Gagal membuat checklist." };
  await logRev(supabase, data.id, `SOP dibuat: "${clip(name)}"`);
  revalidatePath("/admin/cleaning");
  return { ok: true, id: data.id };
}

export async function updateChecklist(input: {
  id: string;
  name?: string;
  description?: string | null;
}): Promise<{ ok: true } | { error: string }> {
  const gate = await requireAdmin();
  if (!gate.ok) return { error: gate.error };
  const patch: {
    name?: string;
    description?: string | null;
    updated_at?: string;
  } = { updated_at: new Date().toISOString() };
  if (input.name !== undefined) {
    const name = input.name.trim();
    if (!name) return { error: "Nama checklist tidak boleh kosong." };
    patch.name = name;
  }
  if (input.description !== undefined) {
    patch.description = input.description?.trim() || null;
  }
  const supabase = await createClient();
  const { data: before } = await supabase
    .from("cleaning_checklists")
    .select("name, description")
    .eq("id", input.id)
    .maybeSingle();
  const { error } = await supabase
    .from("cleaning_checklists")
    .update(patch)
    .eq("id", input.id);
  if (error) return { error: error.message };
  if (before) {
    if (patch.name !== undefined && patch.name !== before.name) {
      await logRev(supabase, input.id, `Nama diubah: "${clip(before.name)}" → "${clip(patch.name)}"`);
    }
    if (patch.description !== undefined && (patch.description ?? null) !== (before.description ?? null)) {
      await logRev(supabase, input.id, "Deskripsi diubah");
    }
  }
  revalidatePath("/admin/cleaning");
  return { ok: true };
}

export async function setChecklistActive(input: {
  id: string;
  is_active: boolean;
}): Promise<{ ok: true } | { error: string }> {
  const gate = await requireAdmin();
  if (!gate.ok) return { error: gate.error };
  const supabase = await createClient();
  const { error } = await supabase
    .from("cleaning_checklists")
    .update({ is_active: input.is_active, updated_at: new Date().toISOString() })
    .eq("id", input.id);
  if (error) return { error: error.message };
  await logRev(supabase, input.id, input.is_active ? "SOP diaktifkan" : "SOP dinonaktifkan");
  revalidatePath("/admin/cleaning");
  return { ok: true };
}

export async function deleteChecklist(input: {
  id: string;
}): Promise<{ ok: true } | { error: string }> {
  const gate = await requireAdmin();
  if (!gate.ok) return { error: gate.error };
  const supabase = await createClient();
  const { error } = await supabase
    .from("cleaning_checklists")
    .delete()
    .eq("id", input.id);
  if (error) return { error: error.message };
  revalidatePath("/admin/cleaning");
  return { ok: true };
}

/** Duplicate a checklist with all its items + photo slots (labels + references).
 *  Assignments are NOT copied — a duplicate is a fresh template to assign. */
export async function duplicateChecklist(input: {
  id: string;
}): Promise<{ ok: true; id: string } | { error: string }> {
  const gate = await requireAdmin();
  if (!gate.ok) return { error: gate.error };
  const supabase = await createClient();

  const { data: src } = await supabase
    .from("cleaning_checklists")
    .select(
      "name, description, is_active, items:cleaning_checklist_items(title, note, requires_photo, sort_order, photos:cleaning_item_photos(label, reference_photo_path, sort_order))"
    )
    .eq("id", input.id)
    .maybeSingle();
  if (!src) return { error: "Checklist tidak ditemukan." };

  const { data: newCl, error: clErr } = await supabase
    .from("cleaning_checklists")
    .insert({
      name: `${src.name} (salinan)`,
      description: src.description,
      is_active: src.is_active,
    })
    .select("id")
    .single();
  if (clErr || !newCl) return { error: clErr?.message ?? "Gagal menduplikat checklist." };

  const items = (src.items ?? []).slice().sort((a, b) => a.sort_order - b.sort_order);
  for (const it of items) {
    const { data: newItem, error: itErr } = await supabase
      .from("cleaning_checklist_items")
      .insert({
        checklist_id: newCl.id,
        title: it.title,
        note: it.note,
        requires_photo: it.requires_photo,
        sort_order: it.sort_order,
      })
      .select("id")
      .single();
    if (itErr || !newItem) return { error: itErr?.message ?? "Gagal menyalin item." };

    const photos = it.photos ?? [];
    if (photos.length > 0) {
      const { error: phErr } = await supabase.from("cleaning_item_photos").insert(
        photos.map((p) => ({
          item_id: newItem.id,
          label: p.label,
          reference_photo_path: p.reference_photo_path,
          sort_order: p.sort_order,
        }))
      );
      if (phErr) return { error: phErr.message };
    }
  }

  await logRev(supabase, newCl.id, `SOP dibuat sebagai salinan dari "${clip(src.name)}"`);
  revalidatePath("/admin/cleaning");
  return { ok: true, id: newCl.id };
}

export async function addChecklistItem(input: {
  checklist_id: string;
  title: string;
  note?: string;
  requires_photo?: boolean;
}): Promise<{ ok: true; id: string } | { error: string }> {
  const gate = await requireAdmin();
  if (!gate.ok) return { error: gate.error };
  const title = input.title?.trim();
  if (!title) return { error: "Judul item wajib diisi." };
  const supabase = await createClient();
  // Append to the end: next sort_order = current max + 1.
  const { data: existing } = await supabase
    .from("cleaning_checklist_items")
    .select("sort_order")
    .eq("checklist_id", input.checklist_id)
    .order("sort_order", { ascending: false })
    .limit(1);
  const nextOrder = (existing?.[0]?.sort_order ?? -1) + 1;
  const { data, error } = await supabase
    .from("cleaning_checklist_items")
    .insert({
      checklist_id: input.checklist_id,
      title,
      note: input.note?.trim() || null,
      requires_photo: input.requires_photo ?? true,
      sort_order: nextOrder,
    })
    .select("id")
    .single();
  if (error || !data) return { error: error?.message ?? "Gagal menambah item." };
  await logRev(supabase, input.checklist_id, `Titik ditambah: "${clip(title)}"`);
  revalidatePath("/admin/cleaning");
  return { ok: true, id: data.id };
}

export async function updateChecklistItem(input: {
  id: string;
  title?: string;
  note?: string | null;
  requires_photo?: boolean;
}): Promise<{ ok: true } | { error: string }> {
  const gate = await requireAdmin();
  if (!gate.ok) return { error: gate.error };
  const patch: {
    title?: string;
    note?: string | null;
    requires_photo?: boolean;
  } = {};
  if (input.title !== undefined) {
    const title = input.title.trim();
    if (!title) return { error: "Judul item tidak boleh kosong." };
    patch.title = title;
  }
  if (input.note !== undefined) patch.note = input.note?.trim() || null;
  if (input.requires_photo !== undefined) patch.requires_photo = input.requires_photo;
  if (Object.keys(patch).length === 0) return { ok: true };
  const supabase = await createClient();
  const { data: before } = await supabase
    .from("cleaning_checklist_items")
    .select("checklist_id, title, note, requires_photo")
    .eq("id", input.id)
    .maybeSingle();
  const { error } = await supabase
    .from("cleaning_checklist_items")
    .update(patch)
    .eq("id", input.id);
  if (error) return { error: error.message };
  if (before) {
    const parts: string[] = [];
    if (patch.title !== undefined && patch.title !== before.title) {
      parts.push(`judul "${clip(before.title)}" → "${clip(patch.title)}"`);
    }
    if (patch.note !== undefined && (patch.note ?? null) !== (before.note ?? null)) {
      parts.push("standar diubah");
    }
    if (patch.requires_photo !== undefined && patch.requires_photo !== before.requires_photo) {
      parts.push(patch.requires_photo ? "foto jadi wajib" : "foto tidak lagi wajib");
    }
    if (parts.length > 0) {
      await logRev(supabase, before.checklist_id, `Titik "${clip(patch.title ?? before.title)}": ${parts.join(", ")}`);
    }
  }
  revalidatePath("/admin/cleaning");
  return { ok: true };
}

export async function deleteChecklistItem(input: {
  id: string;
}): Promise<{ ok: true } | { error: string }> {
  const gate = await requireAdmin();
  if (!gate.ok) return { error: gate.error };
  const supabase = await createClient();
  const [{ data: before }, { count: history }] = await Promise.all([
    supabase
      .from("cleaning_checklist_items")
      .select("checklist_id, title")
      .eq("id", input.id)
      .maybeSingle(),
    supabase
      .from("cleaning_task_completions")
      .select("id", { count: "exact", head: true })
      .eq("item_id", input.id),
  ]);
  // Titik yang sudah punya riwayat tidak boleh dihapus langsung — cascade-nya
  // menghapus seluruh foto/centang historisnya. (Trigger DB
  // `cleaning_guard_item_delete` menjaga hal yang sama bila pemeriksaan ini
  // terlewat balapan dengan kiriman baru.)
  const HISTORY_MSG = (n: number) =>
    `Titik ini punya ${n} catatan riwayat, jadi tidak bisa dihapus (riwayatnya ikut hilang). ` +
    "Untuk membuangnya: duplikat SOP ini, hapus titik itu di salinan, lalu ganti assignment ke salinan — atau cukup ubah judul/standar & matikan foto wajibnya.";
  if (history && history > 0) return { error: HISTORY_MSG(history) };
  const { error } = await supabase
    .from("cleaning_checklist_items")
    .delete()
    .eq("id", input.id);
  if (error) {
    if (error.message.includes("ITEM_HAS_HISTORY")) {
      const n = Number(/punya (\d+) catatan/.exec(error.message)?.[1] ?? 0);
      return { error: HISTORY_MSG(n) };
    }
    return { error: error.message };
  }
  if (before) {
    await logRev(supabase, before.checklist_id, `Titik dihapus: "${clip(before.title)}"`);
  }
  revalidatePath("/admin/cleaning");
  return { ok: true };
}

export async function reorderItems(input: {
  ordered_ids: string[];
}): Promise<{ ok: true } | { error: string }> {
  const gate = await requireAdmin();
  if (!gate.ok) return { error: gate.error };
  const supabase = await createClient();
  const results = await Promise.all(
    input.ordered_ids.map((id, i) =>
      supabase.from("cleaning_checklist_items").update({ sort_order: i }).eq("id", id)
    )
  );
  const failed = results.find((r) => r.error);
  if (failed?.error) return { error: failed.error.message };
  if (input.ordered_ids[0]) {
    const { data: first } = await supabase
      .from("cleaning_checklist_items")
      .select("checklist_id")
      .eq("id", input.ordered_ids[0])
      .maybeSingle();
    await logRev(supabase, first?.checklist_id, "Urutan titik diubah");
  }
  revalidatePath("/admin/cleaning");
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Admin: item photo slots (multiple requested photos per item)
// ---------------------------------------------------------------------------

export async function addItemPhoto(input: {
  item_id: string;
  label?: string | null;
  reference_photo_path?: string | null;
}): Promise<{ ok: true; id: string } | { error: string }> {
  const gate = await requireAdmin();
  if (!gate.ok) return { error: gate.error };
  const supabase = await createClient();
  const { data: existing } = await supabase
    .from("cleaning_item_photos")
    .select("sort_order")
    .eq("item_id", input.item_id)
    .order("sort_order", { ascending: false })
    .limit(1);
  const nextOrder = (existing?.[0]?.sort_order ?? -1) + 1;
  const { data, error } = await supabase
    .from("cleaning_item_photos")
    .insert({
      item_id: input.item_id,
      label: input.label?.trim() || null,
      reference_photo_path: input.reference_photo_path ?? null,
      sort_order: nextOrder,
    })
    .select("id")
    .single();
  if (error || !data) return { error: error?.message ?? "Gagal menambah foto." };
  await logItemRev(supabase, input.item_id, input.reference_photo_path ? "slot foto + contoh ditambah" : "slot foto ditambah");
  revalidatePath("/admin/cleaning");
  return { ok: true, id: data.id };
}

export async function updateItemPhoto(input: {
  id: string;
  label?: string | null;
  reference_photo_path?: string | null;
}): Promise<{ ok: true } | { error: string }> {
  const gate = await requireAdmin();
  if (!gate.ok) return { error: gate.error };
  const patch: { label?: string | null; reference_photo_path?: string | null } = {};
  if (input.label !== undefined) patch.label = input.label?.trim() || null;
  if (input.reference_photo_path !== undefined)
    patch.reference_photo_path = input.reference_photo_path;
  if (Object.keys(patch).length === 0) return { ok: true };
  const supabase = await createClient();
  const { data: slot } = await supabase
    .from("cleaning_item_photos")
    .select("item_id, label, reference_photo_path")
    .eq("id", input.id)
    .maybeSingle();
  const { error } = await supabase
    .from("cleaning_item_photos")
    .update(patch)
    .eq("id", input.id);
  if (error) return { error: error.message };
  if (slot) {
    const parts: string[] = [];
    if (patch.label !== undefined && (patch.label ?? null) !== (slot.label ?? null)) parts.push("label foto diubah");
    if (
      patch.reference_photo_path !== undefined &&
      (patch.reference_photo_path ?? null) !== (slot.reference_photo_path ?? null)
    ) {
      parts.push(patch.reference_photo_path ? "foto contoh diganti" : "foto contoh dihapus");
    }
    if (parts.length > 0) await logItemRev(supabase, slot.item_id, parts.join(", "));
  }
  revalidatePath("/admin/cleaning");
  return { ok: true };
}

export async function deleteItemPhoto(input: {
  id: string;
}): Promise<{ ok: true } | { error: string }> {
  const gate = await requireAdmin();
  if (!gate.ok) return { error: gate.error };
  const supabase = await createClient();
  const { data: slot } = await supabase
    .from("cleaning_item_photos")
    .select("item_id")
    .eq("id", input.id)
    .maybeSingle();
  const { error } = await supabase
    .from("cleaning_item_photos")
    .delete()
    .eq("id", input.id);
  if (error) return { error: error.message };
  if (slot) await logItemRev(supabase, slot.item_id, "slot foto dihapus");
  revalidatePath("/admin/cleaning");
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Admin: assignments
// ---------------------------------------------------------------------------

export async function listAssignments(): Promise<CleaningAssignmentRow[]> {
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("cleaning_assignments")
    .select(
      "id, checklist_id, user_id, weekdays, block_checkout, is_active, window_mode, window_start, window_end, rotation_group_id, rotation_order, rotation_mode, rotation_member_count, rotation_anchor, skip_holidays, starts_on, trial_until, checklist:cleaning_checklists(name), profile:profiles(full_name, business_unit)"
    )
    .is("location_id", null) // branch duties are listed by listBranchDuties()
    .order("rotation_order", { ascending: true })
    .order("created_at", { ascending: true });
  if (error || !data) return [];
  return data.flatMap((a) => {
    // Defensive: the filter above already excludes person-less branch duties.
    if (!a.user_id) return [];
    const checklist = a.checklist as { name?: string } | null;
    const profile = a.profile as { full_name?: string; business_unit?: string | null } | null;
    return {
      id: a.id,
      checklist_id: a.checklist_id,
      checklist_name: checklist?.name ?? "—",
      user_id: a.user_id,
      user_name: profile?.full_name ?? "—",
      business_unit: profile?.business_unit ?? null,
      weekdays: a.weekdays,
      block_checkout: a.block_checkout,
      is_active: a.is_active,
      window_mode: a.window_mode,
      window_start: a.window_start,
      window_end: a.window_end,
      rotation_group_id: a.rotation_group_id,
      rotation_order: a.rotation_order,
      rotation_mode: a.rotation_mode,
      rotation_member_count: a.rotation_member_count,
      rotation_anchor: a.rotation_anchor,
      skip_holidays: a.skip_holidays,
      starts_on: a.starts_on,
      trial_until: a.trial_until,
    };
  });
}

/** All national holidays as a Map (YYYY-MM-DD → name). The table is tiny
 *  (~17 dates/year); fetched whole so the rotation index can exclude holidays
 *  from the duty sequence (skip a holiday without advancing the turn). */
async function fetchHolidays(
  supabase: Awaited<ReturnType<typeof createClient>>
): Promise<Map<string, string>> {
  const { data } = await supabase
    .from("national_holidays")
    .select("holiday_date, name");
  return new Map((data ?? []).map((h) => [h.holiday_date, h.name]));
}

type MonitorCompletion = {
  id: string;
  photo_path: string | null;
};

/**
 * Per-item progress for one person against one checklist, for the admin
 * monitor. Shared by personal assignments and branch duties so both are
 * measured identically — "done" always means every required photo slot filled.
 */
function buildMonitorProgress(
  items: (CleaningItem & { title: string })[],
  userId: string,
  compMap: ReadonlyMap<string, MonitorCompletion>
): { items: MonitorItem[]; completedCount: number; photoMissing: number } {
  let completedCount = 0;
  let photoMissing = 0;
  const monitorItems: MonitorItem[] = items.map((it) => {
    const units: MonitorUnit[] = requiredUnits(it).map((u) => {
      const comp = compMap.get(`${userId}|${it.id}|${u.photo_req_id ?? ""}`);
      if (u.requires_photo && (!comp || !comp.photo_path)) photoMissing++;
      return {
        photo_req_id: u.photo_req_id,
        label: u.label,
        requires_photo: u.requires_photo,
        completed: !!comp,
        photo_path: comp?.photo_path ?? null,
        completion_id: comp?.id ?? null,
      };
    });
    const itemDone = units.every((u) => u.completed);
    if (itemDone) completedCount++;
    return {
      id: it.id,
      title: it.title,
      completed: itemDone,
      photo_missing: units.filter((u) => u.requires_photo && !u.photo_path).length,
      units,
    };
  });
  return { items: monitorItems, completedCount, photoMissing };
}

/**
 * Which branch-duty assignment (if any) the given user must perform today.
 *
 * Branch duties belong to a place, not a person (migration 109), so the owner
 * is derived instead of stored: find where the user checked in, take that
 * branch's ordered pool members who are also present today, rank them, and let
 * cleaning-branch-duty.ts hand out the slots (with the daily swap).
 *
 * Returns null whenever the user has no duty — not checked in, checked in
 * somewhere that runs no duty, not in the pool, ranked beyond the number of
 * slots, or the day is unscheduled/a skipped holiday.
 */
async function resolveMyBranchDuty(
  supabase: Awaited<ReturnType<typeof createClient>>,
  userId: string,
  today: string,
  dow: number,
  holidaySet: ReadonlySet<string>,
  matchedLocationId: string | null | undefined
): Promise<{ assignmentId: string; slot: number } | null> {
  if (!matchedLocationId) return null;

  // Both lookups depend only on the location, so they go out together.
  const [{ data: duties }, { data: present }] = await Promise.all([
    supabase
      .from("cleaning_assignments")
      .select("id, duty_slot, weekdays, skip_holidays, rotation_anchor")
      .eq("location_id", matchedLocationId)
      .eq("is_active", true)
      .order("duty_slot", { ascending: true }),
    // Ordered pool members present at this branch today (SECURITY DEFINER: an
    // employee cannot read a colleague's attendance row directly).
    supabase.rpc("cleaning_branch_present", {
      p_location_id: matchedLocationId,
      p_date: today,
    }),
  ]);
  if (!duties || duties.length === 0) return null;

  const presentUserIds = (present ?? []).map((p) => p.user_id);
  if (!presentUserIds.includes(userId)) return null;

  // Slot config is uniform per branch; slot 0 carries the schedule.
  const base = duties[0];
  const slot = branchDutySlotFor(userId, {
    dateYmd: today,
    anchorYmd: base.rotation_anchor ?? today,
    dow,
    weekdays: base.weekdays,
    slotCount: duties.length,
    presentUserIds,
    holidays: holidaySet,
    skipHolidays: base.skip_holidays,
  });
  if (slot < 0) return null;

  const row = duties.find((d) => d.duty_slot === slot);
  return row ? { assignmentId: row.id, slot } : null;
}

/** Checklist payload shape shared by the monitor queries. */
type MonitorChecklist = {
  name: string;
  is_active: boolean;
  items: (CleaningItem & { title: string })[];
};

/**
 * Monitor rows for every branch duty on `date`. Nobody owns these checklists,
 * so the performers are re-derived from attendance exactly the way the employee
 * view derives them — the admin sees the same truth the employee was shown.
 * Branches where nobody eligible turned up simply produce no rows.
 */
async function buildBranchDutyMonitorRows(
  supabase: Awaited<ReturnType<typeof createClient>>,
  date: string,
  dow: number,
  holidaySet: ReadonlySet<string>,
  isHoliday: boolean,
  compMap: ReadonlyMap<string, MonitorCompletion>
): Promise<MonitorRow[]> {
  const { data: duties } = await supabase
    .from("cleaning_assignments")
    .select(
      "id, location_id, duty_slot, weekdays, block_checkout, skip_holidays, rotation_anchor, checklist:cleaning_checklists!inner(name, is_active, items:cleaning_checklist_items(id, title, requires_photo, sort_order, photos:cleaning_item_photos(id, label, reference_photo_path, sort_order)))"
    )
    .eq("is_active", true)
    .not("location_id", "is", null)
    .order("duty_slot", { ascending: true });
  if (!duties || duties.length === 0) return [];

  const locationIds = [
    ...new Set(duties.map((d) => d.location_id).filter((id): id is string => !!id)),
  ];
  const [{ data: pool }, { data: present }] = await Promise.all([
    supabase
      .from("cleaning_duty_pool")
      .select(
        "location_id, user_id, sort_order, profile:profiles!inner(full_name, business_unit, is_active)"
      )
      .in("location_id", locationIds),
    // Admins may read all attendance, so no RPC needed on this path.
    supabase
      .from("attendance_logs")
      .select("user_id, matched_location_id")
      .eq("date", date)
      .in("matched_location_id", locationIds),
  ]);

  const rows: MonitorRow[] = [];
  for (const locationId of locationIds) {
    const slots = duties.filter((d) => d.location_id === locationId);
    const base = slots[0];
    if (!base) continue;
    if (base.skip_holidays && isHoliday) continue;

    const poolRows = (pool ?? [])
      .filter((p) => p.location_id === locationId)
      .sort(
        (a, b) => a.sort_order - b.sort_order || a.user_id.localeCompare(b.user_id)
      );
    const presentSet = new Set(
      (present ?? [])
        .filter((p) => p.matched_location_id === locationId)
        .map((p) => p.user_id)
    );
    const presentUserIds = poolRows
      .filter((p) => presentSet.has(p.user_id))
      .map((p) => p.user_id);

    const dutyByUser = resolveBranchDuty({
      dateYmd: date,
      anchorYmd: base.rotation_anchor ?? date,
      dow,
      weekdays: base.weekdays,
      slotCount: slots.length,
      presentUserIds,
      holidays: holidaySet,
      skipHolidays: base.skip_holidays,
    });

    for (const [userId, slot] of dutyByUser) {
      const duty = slots.find((d) => d.duty_slot === slot);
      if (!duty) continue;
      const checklist = duty.checklist as unknown as MonitorChecklist | null;
      if (!checklist?.is_active) continue;
      const items = (checklist.items ?? [])
        .slice()
        .sort((x, y) => x.sort_order - y.sort_order);
      if (items.length === 0) continue;

      const profile = poolRows.find((p) => p.user_id === userId)?.profile as unknown as
        | { full_name?: string; business_unit?: string | null; is_active?: boolean }
        | null;
      if (profile && profile.is_active === false) continue; // hide resigned

      const { items: monitorItems, completedCount, photoMissing } =
        buildMonitorProgress(items, userId, compMap);
      rows.push({
        assignment_id: duty.id,
        user_id: userId,
        user_name: profile?.full_name ?? "—",
        business_unit: profile?.business_unit ?? null,
        checklist_name: checklist.name,
        block_checkout: duty.block_checkout,
        total_items: items.length,
        completed_items: completedCount,
        photo_missing: photoMissing,
        is_exception: completedCount < items.length || photoMissing > 0,
        items: monitorItems,
      });
    }
  }
  return rows;
}

/** Normalize window fields: keep only the times the mode uses. */
function normalizeWindow(
  mode: string | undefined,
  start: string | null | undefined,
  end: string | null | undefined
): { window_mode: string; window_start: string | null; window_end: string | null } {
  const m = mode === "before" || mode === "after" || mode === "between" ? mode : "anytime";
  const s = start?.trim() || null;
  const e = end?.trim() || null;
  // Batas waktu tanpa jam tak bermakna → perlakukan sebagai tanpa batas.
  if (m === "before") {
    return e
      ? { window_mode: m, window_start: null, window_end: e }
      : { window_mode: "anytime", window_start: null, window_end: null };
  }
  if (m === "after") return { window_mode: m, window_start: s, window_end: null };
  if (m === "between") return { window_mode: m, window_start: s, window_end: e };
  return { window_mode: "anytime", window_start: null, window_end: null };
}

export async function assignChecklist(input: {
  checklist_id: string;
  user_id: string;
  weekdays: number;
  block_checkout: boolean;
  skip_holidays?: boolean;
  window_mode?: string;
  window_start?: string | null;
  window_end?: string | null;
  /** Riwayat mulai tanggal ini. Tidak dikirim → hari ini. null → sejak dulu. */
  starts_on?: string | null;
  /** Masa uji sampai tanggal ini (termasuk). */
  trial_until?: string | null;
}): Promise<{ ok: true } | { error: string }> {
  const gate = await requireAdmin();
  if (!gate.ok) return { error: gate.error };
  if (!input.checklist_id || !input.user_id) {
    return { error: "Checklist dan karyawan wajib dipilih." };
  }
  const win = normalizeWindow(input.window_mode, input.window_start, input.window_end);
  const sched = normalizeSchedule(
    input.starts_on === undefined ? jakartaDateString(new Date()) : input.starts_on,
    input.trial_until
  );
  if (!sched.ok) return { error: sched.error };
  const supabase = await createClient();
  const { error } = await supabase.from("cleaning_assignments").insert({
    checklist_id: input.checklist_id,
    user_id: input.user_id,
    weekdays: input.weekdays,
    block_checkout: input.block_checkout,
    skip_holidays: input.skip_holidays ?? false,
    starts_on: sched.starts_on,
    trial_until: sched.trial_until,
    ...win,
  });
  if (error) {
    if (error.code === "23505")
      return { error: "Checklist ini sudah di-assign ke karyawan tersebut." };
    return { error: error.message };
  }
  revalidatePath("/admin/cleaning");
  return { ok: true };
}

export async function updateAssignment(input: {
  id: string;
  weekdays?: number;
  block_checkout?: boolean;
  is_active?: boolean;
  skip_holidays?: boolean;
  window_mode?: string;
  window_start?: string | null;
  window_end?: string | null;
  starts_on?: string | null;
  trial_until?: string | null;
}): Promise<{ ok: true } | { error: string }> {
  const gate = await requireAdmin();
  if (!gate.ok) return { error: gate.error };
  const patch: {
    weekdays?: number;
    block_checkout?: boolean;
    is_active?: boolean;
    skip_holidays?: boolean;
    window_mode?: string;
    window_start?: string | null;
    window_end?: string | null;
    starts_on?: string | null;
    trial_until?: string | null;
    updated_at?: string;
  } = { updated_at: new Date().toISOString() };
  if (input.weekdays !== undefined) patch.weekdays = input.weekdays;
  if (input.block_checkout !== undefined) patch.block_checkout = input.block_checkout;
  if (input.is_active !== undefined) patch.is_active = input.is_active;
  if (input.skip_holidays !== undefined) patch.skip_holidays = input.skip_holidays;
  if (input.window_mode !== undefined) {
    const win = normalizeWindow(input.window_mode, input.window_start, input.window_end);
    patch.window_mode = win.window_mode;
    patch.window_start = win.window_start;
    patch.window_end = win.window_end;
  }
  const supabase = await createClient();
  if (input.starts_on !== undefined || input.trial_until !== undefined) {
    // Validasi pasangan tanggal terhadap nilai yang tersimpan bila hanya satu yang dikirim.
    const { data: cur } = await supabase
      .from("cleaning_assignments")
      .select("starts_on, trial_until")
      .eq("id", input.id)
      .maybeSingle();
    const sched = normalizeSchedule(
      input.starts_on !== undefined ? input.starts_on : cur?.starts_on,
      input.trial_until !== undefined ? input.trial_until : cur?.trial_until
    );
    if (!sched.ok) return { error: sched.error };
    if (input.starts_on !== undefined) patch.starts_on = sched.starts_on;
    if (input.trial_until !== undefined) patch.trial_until = sched.trial_until;
  }
  const { error } = await supabase
    .from("cleaning_assignments")
    .update(patch)
    .eq("id", input.id);
  if (error) return { error: error.message };
  revalidatePath("/admin/cleaning");
  return { ok: true };
}

export async function deleteAssignment(input: {
  id: string;
}): Promise<{ ok: true } | { error: string }> {
  const gate = await requireAdmin();
  if (!gate.ok) return { error: gate.error };
  const supabase = await createClient();
  const { error } = await supabase
    .from("cleaning_assignments")
    .delete()
    .eq("id", input.id);
  if (error) return { error: error.message };
  revalidatePath("/admin/cleaning");
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Admin: duty rotations (one checklist shared by 2+ employees, alternating)
// ---------------------------------------------------------------------------

/** Create a rotation: N assignment rows sharing one rotation_group_id, ordered
 *  by member_user_ids. Absorbs any pre-existing assignment of this checklist for
 *  the chosen members so the unique(checklist_id,user_id) constraint won't fire. */
export async function assignRotation(input: {
  checklist_id: string;
  member_user_ids: string[];
  weekdays: number;
  block_checkout: boolean;
  rotation_mode: RotationMode;
  skip_holidays?: boolean;
  window_mode?: string;
  window_start?: string | null;
  window_end?: string | null;
  /** Riwayat mulai tanggal ini. Tidak dikirim → hari ini. null → sejak dulu. */
  starts_on?: string | null;
  trial_until?: string | null;
}): Promise<{ ok: true } | { error: string }> {
  const gate = await requireAdmin();
  if (!gate.ok) return { error: gate.error };
  const members = Array.from(new Set((input.member_user_ids ?? []).filter(Boolean)));
  if (!input.checklist_id) return { error: "Checklist wajib dipilih." };
  if (members.length < 2) return { error: "Rotasi butuh minimal 2 karyawan." };
  const mode: RotationMode = input.rotation_mode === "weekly" ? "weekly" : "daily";
  const win = normalizeWindow(input.window_mode, input.window_start, input.window_end);
  const sched = normalizeSchedule(
    input.starts_on === undefined ? jakartaDateString(new Date()) : input.starts_on,
    input.trial_until
  );
  if (!sched.ok) return { error: sched.error };
  const supabase = await createClient();

  // Absorb existing assignments of this checklist for the chosen members.
  const { error: delErr } = await supabase
    .from("cleaning_assignments")
    .delete()
    .eq("checklist_id", input.checklist_id)
    .in("user_id", members);
  if (delErr) return { error: delErr.message };

  const groupId = crypto.randomUUID();
  const anchor = jakartaDateString(new Date());
  const rows = members.map((uid, i) => ({
    checklist_id: input.checklist_id,
    user_id: uid,
    weekdays: input.weekdays,
    block_checkout: input.block_checkout,
    skip_holidays: input.skip_holidays ?? false,
    starts_on: sched.starts_on,
    trial_until: sched.trial_until,
    ...win,
    rotation_group_id: groupId,
    rotation_order: i,
    rotation_mode: mode,
    rotation_anchor: anchor,
    rotation_member_count: members.length,
  }));
  const { error } = await supabase.from("cleaning_assignments").insert(rows);
  if (error) return { error: error.message };
  revalidatePath("/admin/cleaning");
  return { ok: true };
}

/** Patch shared schedule/window/active across ALL rows of a rotation group. */
export async function updateRotation(input: {
  rotation_group_id: string;
  weekdays?: number;
  block_checkout?: boolean;
  is_active?: boolean;
  skip_holidays?: boolean;
  window_mode?: string;
  window_start?: string | null;
  window_end?: string | null;
  starts_on?: string | null;
  trial_until?: string | null;
}): Promise<{ ok: true } | { error: string }> {
  const gate = await requireAdmin();
  if (!gate.ok) return { error: gate.error };
  const patch: {
    weekdays?: number;
    block_checkout?: boolean;
    is_active?: boolean;
    skip_holidays?: boolean;
    window_mode?: string;
    window_start?: string | null;
    window_end?: string | null;
    starts_on?: string | null;
    trial_until?: string | null;
    updated_at?: string;
  } = { updated_at: new Date().toISOString() };
  if (input.weekdays !== undefined) patch.weekdays = input.weekdays;
  if (input.block_checkout !== undefined) patch.block_checkout = input.block_checkout;
  if (input.is_active !== undefined) patch.is_active = input.is_active;
  if (input.skip_holidays !== undefined) patch.skip_holidays = input.skip_holidays;
  if (input.window_mode !== undefined) {
    const win = normalizeWindow(input.window_mode, input.window_start, input.window_end);
    patch.window_mode = win.window_mode;
    patch.window_start = win.window_start;
    patch.window_end = win.window_end;
  }
  const supabase = await createClient();
  if (input.starts_on !== undefined || input.trial_until !== undefined) {
    const { data: cur } = await supabase
      .from("cleaning_assignments")
      .select("starts_on, trial_until")
      .eq("rotation_group_id", input.rotation_group_id)
      .limit(1)
      .maybeSingle();
    const sched = normalizeSchedule(
      input.starts_on !== undefined ? input.starts_on : cur?.starts_on,
      input.trial_until !== undefined ? input.trial_until : cur?.trial_until
    );
    if (!sched.ok) return { error: sched.error };
    if (input.starts_on !== undefined) patch.starts_on = sched.starts_on;
    if (input.trial_until !== undefined) patch.trial_until = sched.trial_until;
  }
  const { error } = await supabase
    .from("cleaning_assignments")
    .update(patch)
    .eq("rotation_group_id", input.rotation_group_id);
  if (error) return { error: error.message };
  revalidatePath("/admin/cleaning");
  return { ok: true };
}

/** Replace a rotation's members (ordered): add/remove/reorder rows, keeping the
 *  shared schedule. Min 2 members (dissolve via deleteRotation instead). */
export async function setRotationMembers(input: {
  rotation_group_id: string;
  member_user_ids: string[];
}): Promise<{ ok: true } | { error: string }> {
  const gate = await requireAdmin();
  if (!gate.ok) return { error: gate.error };
  const members = Array.from(new Set((input.member_user_ids ?? []).filter(Boolean)));
  if (members.length < 2) {
    return { error: "Rotasi minimal 2 karyawan. Hapus rotasi untuk membubarkan." };
  }
  const supabase = await createClient();
  const { data: existing } = await supabase
    .from("cleaning_assignments")
    .select(
      "user_id, checklist_id, weekdays, block_checkout, window_mode, window_start, window_end, rotation_mode, rotation_anchor, starts_on, trial_until, skip_holidays"
    )
    .eq("rotation_group_id", input.rotation_group_id);
  if (!existing || existing.length === 0) return { error: "Rotasi tidak ditemukan." };
  // Rotations are always per-person; a branch duty never carries a group id.
  const existingRows = existing.filter(
    (e): e is typeof e & { user_id: string } => e.user_id !== null
  );
  if (existingRows.length === 0) return { error: "Rotasi tidak ditemukan." };
  const tmpl = existingRows[0];
  const existingUsers = new Set(existingRows.map((e) => e.user_id));
  const newSet = new Set(members);

  // Remove members no longer in the rotation (cascades their completions).
  const removed = existingRows.filter((e) => !newSet.has(e.user_id)).map((e) => e.user_id);
  if (removed.length) {
    const { error } = await supabase
      .from("cleaning_assignments")
      .delete()
      .eq("rotation_group_id", input.rotation_group_id)
      .in("user_id", removed);
    if (error) return { error: error.message };
  }

  // Add new members (absorb any standalone of this checklist they may hold first).
  const added = members.filter((u) => !existingUsers.has(u));
  if (added.length) {
    const { error: delErr } = await supabase
      .from("cleaning_assignments")
      .delete()
      .eq("checklist_id", tmpl.checklist_id)
      .in("user_id", added);
    if (delErr) return { error: delErr.message };
    const rows = added.map((uid) => ({
      checklist_id: tmpl.checklist_id,
      user_id: uid,
      weekdays: tmpl.weekdays,
      block_checkout: tmpl.block_checkout,
      window_mode: tmpl.window_mode,
      window_start: tmpl.window_start,
      window_end: tmpl.window_end,
      skip_holidays: tmpl.skip_holidays,
      starts_on: tmpl.starts_on,
      trial_until: tmpl.trial_until,
      rotation_group_id: input.rotation_group_id,
      rotation_order: 0,
      rotation_mode: tmpl.rotation_mode,
      rotation_anchor: tmpl.rotation_anchor,
      rotation_member_count: members.length,
    }));
    const { error } = await supabase.from("cleaning_assignments").insert(rows);
    if (error) return { error: error.message };
  }

  // Re-number rotation_order by the new order + sync member_count on every row.
  const results = await Promise.all(
    members.map((uid, i) =>
      supabase
        .from("cleaning_assignments")
        .update({ rotation_order: i, rotation_member_count: members.length })
        .eq("rotation_group_id", input.rotation_group_id)
        .eq("user_id", uid)
    )
  );
  const failed = results.find((r) => r.error);
  if (failed?.error) return { error: failed.error.message };
  revalidatePath("/admin/cleaning");
  return { ok: true };
}

/** Dissolve a rotation: delete all its assignment rows. */
export async function deleteRotation(input: {
  rotation_group_id: string;
}): Promise<{ ok: true } | { error: string }> {
  const gate = await requireAdmin();
  if (!gate.ok) return { error: gate.error };
  const supabase = await createClient();
  const { error } = await supabase
    .from("cleaning_assignments")
    .delete()
    .eq("rotation_group_id", input.rotation_group_id);
  if (error) return { error: error.message };
  revalidatePath("/admin/cleaning");
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Employee: today's tasks + completion
// ---------------------------------------------------------------------------

/** Assignment row + its full checklist payload, as the employee view needs it. */
const TODAY_ASSIGNMENT_SELECT =
  "id, checklist_id, weekdays, block_checkout, skip_holidays, window_mode, window_start, window_end, starts_on, trial_until, rotation_group_id, rotation_order, rotation_mode, rotation_anchor, rotation_member_count, checklist:cleaning_checklists!inner(id, name, is_active, items:cleaning_checklist_items(id, title, note, requires_photo, sort_order, photos:cleaning_item_photos(id, label, reference_photo_path, sort_order)))";

export async function getTodayCleaningTasks(): Promise<TodayCleaningTasks> {
  const user = await getCurrentUser();
  const tz = await getTimezone();
  const now = new Date();
  const today = jakartaDateString(now);
  const dow = jakartaDayOfWeek(now, tz);
  const empty: TodayCleaningTasks = { date: today, checked_in: false, tasks: [] };
  if (!user) return empty;

  const supabase = await createClient();
  const [{ data: assignments }, { data: log }, { data: completions }, holidays] =
    await Promise.all([
      supabase
        .from("cleaning_assignments")
        .select(TODAY_ASSIGNMENT_SELECT)
        .eq("user_id", user.id)
        .eq("is_active", true),
      supabase
        .from("attendance_logs")
        .select("id, checked_in_at, checked_out_at, matched_location_id")
        .eq("user_id", user.id)
        .eq("date", today)
        .maybeSingle(),
      supabase
        .from("cleaning_task_completions")
        .select("id, item_id, photo_req_id, photo_path, completed_at")
        .eq("user_id", user.id)
        .eq("date", today),
      fetchHolidays(supabase),
    ]);
  const holidaySet = new Set(holidays.keys());
  const isHoliday = holidays.has(today);

  // Today's branch duty, if the place they checked in at runs one. It is an
  // ordinary assignment row, so it joins the same pipeline below.
  const branchDuty = await resolveMyBranchDuty(
    supabase,
    user.id,
    today,
    dow,
    holidaySet,
    log?.matched_location_id
  );
  let branchAssignments: typeof assignments = null;
  if (branchDuty) {
    const { data } = await supabase
      .from("cleaning_assignments")
      .select(TODAY_ASSIGNMENT_SELECT)
      .eq("id", branchDuty.assignmentId);
    branchAssignments = data;
  }

  const checkedIn = !!log?.checked_in_at && !log?.checked_out_at;
  // Key completions by item + photo slot (null slot → "").
  const compByKey = new Map(
    (completions ?? []).map((c) => [`${c.item_id}|${c.photo_req_id ?? ""}`, c])
  );

  const nowHhmm = localHhmm(now, tz);
  type AssignmentChecklist = {
    id: string;
    name: string;
    is_active: boolean;
    items: CleaningItem[];
  };
  const tasks: TodayTask[] = [...(assignments ?? []), ...(branchAssignments ?? [])]
    .filter(
      (a) =>
        // Belum mulai berlaku → belum tampil di karyawan.
        !(a.starts_on && today < a.starts_on) &&
        isWorkdayFor(a.weekdays, dow) &&
        !(a.skip_holidays && isHoliday) &&
        (a.checklist as AssignmentChecklist)?.is_active &&
        isOnDutyToday({
          dateYmd: today,
          anchorYmd: a.rotation_anchor ?? today,
          dow,
          weekdays: a.weekdays,
          mode: (a.rotation_mode as RotationMode) ?? "daily",
          memberOrder: a.rotation_order,
          memberCount: a.rotation_member_count,
          holidays: holidaySet,
          skipHolidays: a.skip_holidays,
        })
    )
    .map((a) => {
      const checklist = a.checklist as AssignmentChecklist;
      // Masa uji: tetap tampil supaya bisa dicoba, tapi tidak mengunci absen
      // pulang & tidak ada penanda telat (belum dihitung).
      const trial = !!a.trial_until && today <= a.trial_until;
      return {
      assignment_id: a.id,
      checklist_id: checklist.id,
      checklist_name: checklist.name,
      block_checkout: a.block_checkout && !trial,
      trial,
      trial_until: trial ? a.trial_until : null,
      window_open: cleaningWindowOpen(
        a.window_mode,
        a.window_start,
        a.window_end,
        nowHhmm
      ),
      window_label: cleaningWindowLabel(a.window_mode, a.window_start, a.window_end),
      deadline_passed: !trial && cleaningDeadlinePassed(a.window_mode, a.window_end, nowHhmm),
      deadline_time: a.window_mode === "before" ? a.window_end : null,
      items: (checklist.items ?? [])
        .slice()
        .sort((x, y) => x.sort_order - y.sort_order)
        .map((it) => {
          const units: TodayUnit[] = requiredUnits(it).map((u) => {
            const comp = compByKey.get(`${it.id}|${u.photo_req_id ?? ""}`);
            return {
              photo_req_id: u.photo_req_id,
              label: u.label,
              requires_photo: u.requires_photo,
              reference_photo_path: u.reference_photo_path,
              completion: comp
                ? {
                    id: comp.id,
                    photo_path: comp.photo_path,
                    completed_at: comp.completed_at,
                  }
                : null,
            };
          });
          return {
            id: it.id,
            title: it.title,
            note: it.note,
            sort_order: it.sort_order,
            units,
            done: units.every((u) => u.completion),
            completed_late: !trial && units.some(
              (u) =>
                u.completion &&
                cleaningDeadlinePassed(
                  a.window_mode,
                  a.window_end,
                  localHhmm(new Date(u.completion.completed_at), tz)
                )
            ),
          };
        }),
      };
    });

  return { date: today, checked_in: checkedIn, tasks };
}

const AUTO_RESOLVE_NOTE =
  "Otomatis di-Acc — ada foto lebih baru untuk titik ini sebelum ditinjau.";

/**
 * Titik (item_id + photo_req_id) yang sama disubmit ulang setiap hari — kalau
 * owner belum sempat menilai foto KEMARIN sebelum foto HARI INI masuk, foto
 * kemarin sudah tidak relevan lagi untuk diputuskan (sudah ada penggantinya).
 * Anggapannya: diam-diam Acc, bukan menumpuk jadi antrean yang tidak pernah
 * habis. Inilah yang membuat "Perlu diputuskan" di Telusur Foto selalu berisi
 * PALING BANYAK satu foto per titik, bukan seluruh riwayat.
 *
 * Ditulis lewat service role: menyentuh review_status/reviewed_at/review_note
 * yang dikunci trigger `cleaning_guard_review` untuk sesi biasa (migrasi
 * 130/156) — sah di sini karena hanya menyapu baris LAMA milik titik yang
 * SAMA, dipicu oleh submission baru yang sah.
 */
async function autoResolveSupersededPhotos(
  itemId: string,
  photoReqId: string | null,
  newCompletionId: string,
  newCompletedAt: string
): Promise<void> {
  if (!photoReqId) return; // checkbox/generic — tidak ada "titik foto" yang relevan
  const admin = createAdminClient();
  await admin
    .from("cleaning_task_completions")
    .update({
      review_status: "ok",
      reviewed_at: new Date().toISOString(),
      review_note: AUTO_RESOLVE_NOTE,
    })
    .eq("item_id", itemId)
    .eq("photo_req_id", photoReqId)
    .eq("review_status", "unreviewed")
    // Foto yang terpilih sebagai sampel tinjauan tetap menunggu keputusan manusia.
    .eq("review_sampled", false)
    .neq("id", newCompletionId)
    // Jaga-jaga: hanya baris yang BENAR-BENAR lebih lama dari submission baru
    // ini yang disapu. Tidak seharusnya ada baris unreviewed yang lebih baru
    // (completed_at selalu "sekarang" saat insert), tapi filter ini
    // menghilangkan keraguan itu sama sekali alih-alih mengandalkan asumsi.
    .lt("completed_at", newCompletedAt);
}

export async function completeCleaningItem(input: {
  assignment_id: string;
  item_id: string;
  /** Which photo slot this completion is for; null = checkbox/generic photo. */
  photo_req_id?: string | null;
  photo_path?: string | null;
  latitude?: number | null;
  longitude?: number | null;
  note?: string | null;
}): Promise<{ ok: true } | { error: string }> {
  const user = await getCurrentUser();
  if (!user) return { error: "Tidak terautentikasi." };
  const tz = await getTimezone();
  const now = new Date();
  const today = jakartaDateString(now);
  const supabase = await createClient();

  // Independent reads in parallel: today's attendance log, the item, the
  // assignment, and the national-holiday calendar. Guards run after.
  const [{ data: log }, { data: item }, { data: assignment }, holidays] =
    await Promise.all([
      supabase
        .from("attendance_logs")
        .select("checked_in_at, checked_out_at, matched_location_id")
        .eq("user_id", user.id)
        .eq("date", today)
        .maybeSingle(),
      supabase
        .from("cleaning_checklist_items")
        .select("id, requires_photo, checklist_id")
        .eq("id", input.item_id)
        .maybeSingle(),
      supabase
        .from("cleaning_assignments")
        .select(
          "id, checklist_id, user_id, location_id, duty_slot, weekdays, skip_holidays, window_mode, window_start, window_end, rotation_anchor, rotation_mode, rotation_order, rotation_member_count"
        )
        .eq("id", input.assignment_id)
        .maybeSingle(),
      fetchHolidays(supabase),
    ]);
  const holidaySet = new Set(holidays.keys());
  const todayHoliday = holidays.get(today) ?? null;

  // Must have an open check-in today — evidence is only meaningful during the
  // shift (mirrors the breakOut guard).
  if (!log?.checked_in_at) {
    return { error: "Anda harus check in dulu sebelum mengisi checklist." };
  }
  if (log.checked_out_at) {
    return { error: "Anda sudah check out hari ini." };
  }

  // Verify the item is part of the assignment, and the assignment is the
  // employee's own.
  if (!item) return { error: "Item checklist tidak ditemukan." };
  if (!assignment) return { error: "Assignment tidak valid." };
  if (assignment.location_id) {
    // Branch duty: nobody owns the row, so ownership is re-derived from today's
    // attendance. This is the write-side twin of the read-side resolution —
    // being able to see a checklist and being allowed to submit it must agree.
    const duty = await resolveMyBranchDuty(
      supabase,
      user.id,
      today,
      jakartaDayOfWeek(now, tz),
      holidaySet,
      log.matched_location_id
    );
    if (!duty || duty.assignmentId !== assignment.id) {
      return { error: "Checklist ini bukan giliran Anda hari ini." };
    }
  } else if (assignment.user_id !== user.id) {
    return { error: "Assignment tidak valid." };
  }
  if (assignment.checklist_id !== item.checklist_id) {
    return { error: "Item tidak termasuk dalam checklist ini." };
  }

  // Holiday skip: nobody works this checklist on a national holiday.
  if (assignment.skip_holidays && todayHoliday) {
    return { error: `Hari ini libur nasional (${todayHoliday}) — checklist dilompati.` };
  }

  // Rotation: only the on-duty member may submit today (holiday-aware).
  if (
    !isOnDutyToday({
      dateYmd: today,
      anchorYmd: assignment.rotation_anchor ?? today,
      dow: jakartaDayOfWeek(now, tz),
      weekdays: assignment.weekdays,
      mode: (assignment.rotation_mode as RotationMode) ?? "daily",
      memberOrder: assignment.rotation_order,
      memberCount: assignment.rotation_member_count,
      holidays: holidaySet,
      skipHolidays: assignment.skip_holidays,
    })
  ) {
    return { error: "Bukan giliran Anda hari ini." };
  }

  // If a photo slot is given, it must belong to this item.
  const photoReqId = input.photo_req_id ?? null;
  if (photoReqId) {
    const { data: slot } = await supabase
      .from("cleaning_item_photos")
      .select("id, item_id")
      .eq("id", photoReqId)
      .maybeSingle();
    if (!slot || slot.item_id !== item.id) {
      return { error: "Slot foto tidak valid." };
    }
  }

  // Time-of-day window: reject submissions outside the configured window.
  if (
    !cleaningWindowOpen(
      assignment.window_mode,
      assignment.window_start,
      assignment.window_end,
      localHhmm(now, tz)
    )
  ) {
    const label = cleaningWindowLabel(
      assignment.window_mode,
      assignment.window_start,
      assignment.window_end
    );
    return {
      error: label
        ? `Di luar jam pengerjaan. ${label}.`
        : "Di luar jam pengerjaan checklist ini.",
    };
  }

  if (item.requires_photo && !input.photo_path) {
    return { error: "Item ini wajib menyertakan foto bukti." };
  }

  // Gate AI (mis. "Token listrik"): foto dibaca AI; jelas di bawah batas → ditolak sebelum disimpan.
  let ai: GateOutcome | null = null;
  if (input.photo_path) {
    const admin = createAdminClient();
    const gate = await getAiGate(admin, item.id);
    if (gate) {
      // Admin client mengunduh file — pastikan itu memang foto milik pengirim.
      if (!input.photo_path.startsWith(`${user.id}/`)) return { error: "Foto tidak valid." };
      ai = await runAiGate(admin, gate, input.photo_path);
      if (ai.block) return { error: ai.block };
    }
  }

  const completedAt = new Date().toISOString();
  // Sampel tinjauan: ~10% sesi (orang · hari · checklist) dipilih secara
  // deterministik, jadi semua foto sesi itu menunggu dilihat manusia dan tidak
  // disapu "Otomatis di-Acc". Hanya untuk foto — centang tak punya yang bisa ditinjau.
  const sampled =
    !!input.photo_path &&
    isSampledSession(`${user.id}|${today}|${item.checklist_id}`);
  // Titik ber-gate AI ditulis lewat service role: trigger cleaning_guard_ai_gate (migrasi 191)
  // menolak sesi pengguna biasa menyimpan foto untuk titik itu, supaya gate tak bisa dilewati
  // dengan menulis langsung ke tabel. Kepemilikan & giliran sudah diverifikasi di atas
  // (user_id diisi dari sesi, bukan dari input).
  const writer = ai ? createAdminClient() : supabase;
  const { data: upserted, error } = await writer
    .from("cleaning_task_completions")
    .upsert(
      {
        user_id: user.id,
        assignment_id: input.assignment_id,
        item_id: input.item_id,
        photo_req_id: photoReqId,
        date: today,
        photo_path: input.photo_path ?? null,
        latitude: input.latitude ?? null,
        longitude: input.longitude ?? null,
        note: input.note?.trim() || null,
        completed_at: completedAt,
        // Tak terbaca / AI gagal → wajib menunggu keputusan manusia (tak boleh disapu "Otomatis di-Acc").
        review_sampled: sampled || !!ai?.needsReview,
        ...(ai?.patch ?? {}),
      },
      { onConflict: "user_id,item_id,date,photo_req_id" }
    )
    .select("id")
    .single();
  if (error) return { error: error.message };
  if (upserted) {
    await autoResolveSupersededPhotos(input.item_id, photoReqId, upserted.id, completedAt);
  }
  revalidatePath("/dashboard");
  return { ok: true };
}

/**
 * Karyawan memperbaiki satu foto yang owner tandai `redo` — mengirim foto
 * baru untuk spot yang sama.
 *
 * SENGAJA tidak memanggil `completeCleaningItem` dan tidak mewarisi guard-nya
 * (check-in dulu, giliran rotasi, jendela waktu): kalau `block_signin` aktif,
 * karyawan belum bisa check-in sampai ini beres — mewajibkan check-in di sini
 * akan jadi kebuntuan ayam-telur. Cukup pastikan completion lama memang
 * miliknya dan memang masih redo aktif.
 *
 * Upsert-nya memakai conflict target PERSIS SAMA dengan `completeCleaningItem`
 * (`user_id,item_id,date,photo_req_id`) — sengaja, supaya tidak menambah
 * kemungkinan baris ganda pada constraint yang sudah dipakai setiap hari oleh
 * seluruh karyawan. Kalau baris barunya jatuh di tanggal lain (kasus umum,
 * karena review biasanya terjadi belakangan), ini insert baris baru; kalau
 * kebetulan hari yang sama (owner sempat review cepat), upsert menimpa baris
 * lama itu sendiri.
 *
 * Ditulis lewat SERVICE ROLE, bukan sesi karyawan — sengaja, dan BUKAN demi
 * kenyamanan. Baris kepemilikan & status redo-aktif sudah diverifikasi manual
 * di atas (setara dengan apa yang RLS `insert_own`/`update_own` akan cek),
 * tapi pada kasus tabrakan tanggal-sama, upsert ini adalah UPDATE yang
 * mengubah review_status dari 'redo' ke 'unreviewed' — persis kolom yang
 * dikunci trigger `cleaning_guard_review` (migrasi 130/156) untuk sesi biasa.
 * Menulis lewat sesi karyawan sendiri akan ditolak trigger itu di skenario
 * ini. Service role (`auth.uid() is null`) melewatinya — sah di sini karena
 * pemanggilnya sudah lolos verifikasi kepemilikan di atas.
 */
export async function resubmitCleaningPhoto(input: {
  completionId: string;
  photo_path: string;
  latitude?: number | null;
  longitude?: number | null;
}): Promise<{ ok: true } | { error: string }> {
  const user = await getCurrentUser();
  if (!user) return { error: "Tidak terautentikasi." };
  if (!input.photo_path) return { error: "Foto wajib disertakan." };
  const today = jakartaDateString(new Date());
  // Baca lewat sesi biasa: RLS select-own sudah cukup untuk verifikasi
  // kepemilikan, tidak perlu service role di sini.
  const supabase = await createClient();

  const { data: old } = await supabase
    .from("cleaning_task_completions")
    .select("id, user_id, assignment_id, item_id, photo_req_id, review_status, fixed_by_completion_id")
    .eq("id", input.completionId)
    .maybeSingle();
  type OldRow = {
    id: string;
    user_id: string;
    assignment_id: string;
    item_id: string;
    photo_req_id: string | null;
    review_status: string | null;
    fixed_by_completion_id: string | null;
  };
  const row = old as OldRow | null;
  if (!row || row.user_id !== user.id)
    return { error: "Foto tidak ditemukan." };
  if (row.review_status !== "redo" || row.fixed_by_completion_id)
    return { error: "Tidak ada perbaikan yang perlu dikirim untuk foto ini." };

  const admin = createAdminClient();
  let ai: GateOutcome | null = null;
  const gate = await getAiGate(admin, row.item_id);
  if (gate) {
    if (!input.photo_path.startsWith(`${user.id}/`)) return { error: "Foto tidak valid." };
    ai = await runAiGate(admin, gate, input.photo_path);
    if (ai.block) return { error: ai.block };
  }
  const completedAt = new Date().toISOString();
  const { data: upserted, error } = await admin
    .from("cleaning_task_completions")
    .upsert(
      {
        user_id: row.user_id,
        assignment_id: row.assignment_id,
        item_id: row.item_id,
        photo_req_id: row.photo_req_id,
        date: today,
        photo_path: input.photo_path,
        latitude: input.latitude ?? null,
        longitude: input.longitude ?? null,
        completed_at: completedAt,
        // Reset eksplisit: kalau ini menimpa baris redo lama itu sendiri
        // (tanggal sama), verdict lamanya tidak boleh nyangkut.
        review_status: "unreviewed",
        reviewed_by: null,
        reviewed_at: null,
        review_note: null,
        redo_reason: null,
        ...(ai ? { review_sampled: ai.needsReview, ...ai.patch } : {}),
      },
      { onConflict: "user_id,item_id,date,photo_req_id" }
    )
    .select("id")
    .single();
  if (error || !upserted) return { error: error?.message ?? "Gagal menyimpan." };

  // Baris baru sungguhan (tanggal beda dari completion lama) → tutup redo
  // lama secara eksplisit supaya tidak terus memblokir sign in/checkout.
  if (upserted.id !== row.id) {
    await admin
      .from("cleaning_task_completions")
      .update({ fixed_by_completion_id: upserted.id })
      .eq("id", row.id);
  }
  await autoResolveSupersededPhotos(row.item_id, row.photo_req_id, upserted.id, completedAt);

  revalidatePath("/dashboard");
  return { ok: true };
}

export async function uncompleteCleaningItem(input: {
  item_id: string;
  /** Slot to clear; null = the checkbox/generic completion. */
  photo_req_id?: string | null;
}): Promise<{ ok: true } | { error: string }> {
  const user = await getCurrentUser();
  if (!user) return { error: "Tidak terautentikasi." };
  const today = jakartaDateString(new Date());
  const supabase = await createClient();
  const { data: log } = await supabase
    .from("attendance_logs")
    .select("checked_out_at")
    .eq("user_id", user.id)
    .eq("date", today)
    .maybeSingle();
  if (log?.checked_out_at) {
    return { error: "Anda sudah check out hari ini." };
  }
  let q = supabase
    .from("cleaning_task_completions")
    .delete()
    .eq("user_id", user.id)
    .eq("item_id", input.item_id)
    .eq("date", today);
  q = input.photo_req_id
    ? q.eq("photo_req_id", input.photo_req_id)
    : q.is("photo_req_id", null);
  const { error } = await q;
  if (error) return { error: error.message };
  revalidatePath("/dashboard");
  return { ok: true };
}

/**
 * Checkout gate. Returns the list of block_checkout checklists that are
 * scheduled for today (the current user's session) and not yet fully done.
 * Empty array → checkout allowed. Resolves the current user from session
 * itself (no params) so it can't be used to probe another employee.
 */
export async function getBlockingCleaning(): Promise<BlockingChecklist[]> {
  const user = await getCurrentUser();
  if (!user) return [];
  const tz = await getTimezone();
  const now = new Date();
  const today = jakartaDateString(now);
  const dow = jakartaDayOfWeek(now, tz);
  const supabase = await createClient();

  const blockingSelect =
    "id, weekdays, skip_holidays, starts_on, trial_until, rotation_anchor, rotation_mode, rotation_order, rotation_member_count, checklist:cleaning_checklists!inner(name, is_active, items:cleaning_checklist_items(id, title, requires_photo, sort_order, photos:cleaning_item_photos(id, label, reference_photo_path, sort_order)))";

  const [{ data: assignments }, { data: completions }, { data: log }, holidays] =
    await Promise.all([
      supabase
        .from("cleaning_assignments")
        .select(blockingSelect)
        .eq("user_id", user.id)
        .eq("is_active", true)
        .eq("block_checkout", true),
      supabase
        .from("cleaning_task_completions")
        .select("item_id, photo_req_id")
        .eq("user_id", user.id)
        .eq("date", today),
      supabase
        .from("attendance_logs")
        .select("matched_location_id")
        .eq("user_id", user.id)
        .eq("date", today)
        .maybeSingle(),
      fetchHolidays(supabase),
    ]);
  const holidaySet = new Set(holidays.keys());
  const isHoliday = holidays.has(today);

  // A branch duty blocks check-out exactly like a personal assignment does —
  // but only for the person it landed on today.
  const branchDuty = await resolveMyBranchDuty(
    supabase,
    user.id,
    today,
    dow,
    holidaySet,
    log?.matched_location_id
  );
  let branchAssignments: typeof assignments = null;
  if (branchDuty) {
    const { data } = await supabase
      .from("cleaning_assignments")
      .select(blockingSelect)
      .eq("id", branchDuty.assignmentId)
      .eq("block_checkout", true);
    branchAssignments = data;
  }

  // Done units keyed by item + slot (null slot → "").
  const doneUnits = new Set(
    (completions ?? []).map((c) => `${c.item_id}|${c.photo_req_id ?? ""}`)
  );
  const blocking: BlockingChecklist[] = [];

  for (const a of [...(assignments ?? []), ...(branchAssignments ?? [])]) {
    if (a.starts_on && today < a.starts_on) continue; // belum mulai berlaku
    if (a.trial_until && today <= a.trial_until) continue; // masa uji → tidak mengunci
    if (!isWorkdayFor(a.weekdays, dow)) continue;
    if (a.skip_holidays && isHoliday) continue; // holiday → not blocking
    // Off-duty rotation members are NOT blocked by someone else's turn.
    if (
      !isOnDutyToday({
        dateYmd: today,
        anchorYmd: a.rotation_anchor ?? today,
        dow,
        weekdays: a.weekdays,
        mode: (a.rotation_mode as RotationMode) ?? "daily",
        memberOrder: a.rotation_order,
        memberCount: a.rotation_member_count,
        holidays: holidaySet,
        skipHolidays: a.skip_holidays,
      })
    )
      continue;
    const checklist = a.checklist as {
      name: string;
      is_active: boolean;
      items: (CleaningItem & { title: string })[];
    };
    if (!checklist?.is_active) continue;
    const items = (checklist.items ?? [])
      .slice()
      .sort((x, y) => x.sort_order - y.sort_order);
    if (items.length === 0) continue;
    // An item is incomplete if any of its required units is missing.
    const remaining = items
      .filter((it) =>
        requiredUnits(it).some(
          (u) => !doneUnits.has(`${it.id}|${u.photo_req_id ?? ""}`)
        )
      )
      .map((it) => it.title);
    if (remaining.length > 0) {
      blocking.push({ checklist_name: checklist.name, remaining });
    }
  }
  return blocking;
}

/**
 * Ada foto redo milik user ini yang belum diperbaiki (`fixed_by_completion_id`
 * masih null), pada assignment yang memang menandai blokirnya (`block_checkout`
 * ATAU `block_signin`)?
 *
 * Dipakai DUA sisi — checkIn() dan checkOut() — supaya satu sumber kebenaran:
 * kalau logikanya nanti berubah, cukup di sini. Sengaja terpisah dari
 * `getBlockingCleaning` (yang jawab "belum kerjakan hari ini") karena
 * pertanyaannya beda dan checkIn() butuh yang ini SAJA — mewajibkan cek
 * "hari ini" di titik check-in tidak masuk akal, harinya baru saja mulai.
 *
 * `context` menentukan flag MANA yang dicek — `block_signin` untuk check-in,
 * `block_checkout` untuk checkout. Keduanya dibuat sebagai kolom TERPISAH
 * justru supaya admin bisa mengatur independen per assignment (lihat
 * migrasi 156); menyatukannya jadi satu OR di sini akan membuat kedua flag
 * itu berperilaku identik dan pengaturannya jadi tidak berarti.
 */
export async function hasPendingCleaningRedo(
  userId: string,
  context: "signin" | "checkout"
): Promise<boolean> {
  const supabase = await createClient();
  const { data } = await supabase
    .from("cleaning_task_completions")
    .select("id, assignment:cleaning_assignments!inner(block_checkout, block_signin)")
    .eq("user_id", userId)
    .eq("review_status", "redo")
    .is("fixed_by_completion_id", null);
  type Row = { assignment: { block_checkout: boolean; block_signin: boolean } | null };
  return ((data ?? []) as unknown as Row[]).some((r) =>
    context === "signin" ? r.assignment?.block_signin : r.assignment?.block_checkout
  );
}

// ---------------------------------------------------------------------------
// Admin: monitoring (management by exception)
// ---------------------------------------------------------------------------

export async function getCleaningMonitor(input?: {
  date?: string;
}): Promise<{ date: string; holiday: string | null; rows: MonitorRow[] }> {
  const gate = await requireAdmin();
  const tz = await getTimezone();
  const now = new Date();
  const date = input?.date && /^\d{4}-\d{2}-\d{2}$/.test(input.date)
    ? input.date
    : jakartaDateString(now);
  if (!gate.ok) return { date, holiday: null, rows: [] };

  // Weekday of the selected date (midday avoids any DST/edge in tz mapping).
  const dow = jakartaDayOfWeek(new Date(`${date}T12:00:00`), tz);
  const supabase = await createClient();

  const [{ data: assignments }, { data: completions }, holidays] = await Promise.all([
    supabase
      .from("cleaning_assignments")
      .select(
        "id, user_id, weekdays, block_checkout, skip_holidays, starts_on, trial_until, rotation_group_id, rotation_anchor, rotation_mode, rotation_order, rotation_member_count, checklist:cleaning_checklists!inner(name, is_active, items:cleaning_checklist_items(id, title, requires_photo, sort_order, photos:cleaning_item_photos(id, label, reference_photo_path, sort_order))), profile:profiles!inner(full_name, business_unit, is_active)"
      )
      .eq("is_active", true),
    supabase
      .from("cleaning_task_completions")
      .select("item_id, user_id, photo_req_id, photo_path, id")
      .eq("date", date),
    fetchHolidays(supabase),
  ]);
  const holidaySet = new Set(holidays.keys());
  const holidayNm = holidays.get(date) ?? null;
  const isHoliday = !!holidayNm;

  // Index completions by `${user_id}|${item_id}|${photo_req_id ?? ""}`.
  const compMap = new Map(
    (completions ?? []).map((c) => [
      `${c.user_id}|${c.item_id}|${c.photo_req_id ?? ""}`,
      c,
    ])
  );

  const rows: MonitorRow[] = [];
  for (const a of assignments ?? []) {
    // Branch duties have nobody to inner-join a profile against, so they never
    // reach here; they are reported by getBranchDutyMonitor() instead.
    if (!a.user_id) continue;
    if (a.starts_on && date < a.starts_on) continue; // belum mulai berlaku
    if (!isWorkdayFor(a.weekdays, dow)) continue;
    if (a.skip_holidays && isHoliday) continue; // holiday → checklist skipped
    // For a rotation, attribute the day to ONLY the on-duty member; off-duty
    // members are skipped (not flagged as misses). Standalone rows pass through.
    if (
      a.rotation_group_id &&
      !isOnDutyToday({
        dateYmd: date,
        anchorYmd: a.rotation_anchor ?? date,
        dow,
        weekdays: a.weekdays,
        mode: (a.rotation_mode as RotationMode) ?? "daily",
        memberOrder: a.rotation_order,
        memberCount: a.rotation_member_count,
        holidays: holidaySet,
        skipHolidays: a.skip_holidays,
      })
    )
      continue;
    const checklist = a.checklist as {
      name: string;
      is_active: boolean;
      items: (CleaningItem & { title: string })[];
    };
    const profile = a.profile as {
      full_name?: string;
      business_unit?: string | null;
      is_active?: boolean;
    } | null;
    if (!checklist?.is_active) continue;
    if (profile && profile.is_active === false) continue; // hide resigned
    const items = (checklist.items ?? [])
      .slice()
      .sort((x, y) => x.sort_order - y.sort_order);
    if (items.length === 0) continue;

    const {
      items: monitorItems,
      completedCount,
      photoMissing,
    } = buildMonitorProgress(items, a.user_id, compMap);

    rows.push({
      assignment_id: a.id,
      user_id: a.user_id,
      user_name: profile?.full_name ?? "—",
      business_unit: profile?.business_unit ?? null,
      checklist_name: checklist.name,
      block_checkout: a.block_checkout,
      total_items: items.length,
      completed_items: completedCount,
      photo_missing: photoMissing,
      // Masa uji belum dihitung sebagai pengecualian.
      is_exception:
        !(a.trial_until && date <= a.trial_until) &&
        (completedCount < items.length || photoMissing > 0),
      items: monitorItems,
    });
  }

  // Branch duties are person-less rows, so they are resolved separately and
  // appended before sorting — the admin sees one flat list either way.
  rows.push(
    ...(await buildBranchDutyMonitorRows(
      supabase,
      date,
      dow,
      holidaySet,
      isHoliday,
      compMap
    ))
  );

  // Exceptions first, then by employee name.
  rows.sort((x, y) => {
    if (x.is_exception !== y.is_exception) return x.is_exception ? -1 : 1;
    return x.user_name.localeCompare(y.user_name);
  });

  return { date, holiday: holidayNm, rows };
}

// ---------------------------------------------------------------------------
// Admin: photo review (browse past evidence)
// ---------------------------------------------------------------------------

export interface PhotoHistoryRow {
  completion_id: string;
  date: string;
  completed_at: string;
  user_name: string;
  checklist_name: string;
  /** Cabang — dari lokasi assignment (duty cabang) atau business_unit
   *  karyawan (assignment personal). Dipakai mengelompokkan grid per cabang. */
  branch_name: string;
  item_id: string;
  item_title: string;
  /** Slot foto (cleaning_item_photos.id), null = checkbox/generic. Dipakai
   *  tombol "Jadikan referensi" untuk tahu baris mana yang diperbarui. */
  photo_req_id: string | null;
  /** Which photo slot this was, e.g. "Kloset — bersih…". */
  label: string | null;
  /** Public URL foto referensi/contoh titik ini, untuk dibandingkan saat
   *  review — null kalau titik ini tidak punya referensi (atau checkbox
   *  tanpa slot foto). */
  reference_url: string | null;
  /** Signed URL, or null when the image is gone (retention or missing file). */
  url: string | null;
  /** True when the image was deleted by the 90-day retention sweep. */
  purged: boolean;
  /** Verdict admin (migrasi 130). */
  review_status: "unreviewed" | "ok" | "redo";
  /** Alasan diminta ulang — dibaca karyawan, jadi ditampilkan apa adanya. */
  review_note: string | null;
  /** Hasil gate AI (hanya titik ber-gate): angka kWh yang dibaca, dan statusnya. */
  ai_reading?: number | null;
  ai_status?: string | null;
}

/**
 * Past cleaning evidence for admin review, newest first.
 *
 * The monitor answers "was today done?"; this answers "show me what the photos
 * actually looked like over the last N days" — the thing you need when a guest
 * complains about a room that was reported clean all week.
 *
 * URLs are minted in ONE batch call (createSignedUrls) rather than per
 * thumbnail: a 60-photo grid would otherwise be 60 round trips. Expiry is 30
 * minutes — long enough to browse, short enough that a copied URL dies quickly.
 */
export async function getCleaningPhotoHistory(input: {
  /** Kosongkan keduanya untuk mode antrean (lihat `review_status` di bawah) —
   *  tanpa batas tanggal, karena antrean memang menyisir SELURUH riwayat yang
   *  belum diputuskan, bukan satu rentang. */
  from?: string | null;
  to?: string | null;
  checklist_id?: string | null;
  user_id?: string | null;
  /** Satu titik saja (cleaning_checklist_items.id). Checklist bisa punya 10+
   *  titik, jadi "buka foto Toilet" sebelumnya berarti menyisir seluruh
   *  checklist dengan mata. */
  item_id?: string | null;
  /** Mode antrean "Perlu diputuskan": hanya `unreviewed`, urut PALING LAMA
   *  menunggu dulu (bukan terbaru — ini daftar kerja, bukan linimasa). */
  review_status?: "unreviewed" | "ok" | "redo" | null;
  limit?: number;
  offset?: number;
  /**
   * "Muat lebih banyak" mode antrean pakai INI, bukan `offset` — nilai
   * `completed_at` baris terakhir yang sudah diambil. Wajib: himpunan
   * `unreviewed` MENYUSUT sambil admin memutuskan (baris yang sudah Acc/redo
   * langsung tidak lagi cocok filter), jadi offset numerik akan melewati
   * baris yang belum pernah ditampilkan begitu ada yang sudah diputuskan di
   * halaman sebelumnya. Cursor tidak punya masalah itu — baris "setelah X
   * secara waktu" selalu berarti sama terlepas baris mana yang sudah hilang.
   */
  after_completed_at?: string | null;
}): Promise<{ rows: PhotoHistoryRow[]; hasMore: boolean } | { error: string }> {
  const gate = await requireAdmin();
  if (!gate.ok) return { error: gate.error };

  const limit = Math.min(Math.max(input.limit ?? 60, 1), 200);
  const offset = Math.max(input.offset ?? 0, 0);
  const queueMode = !input.from && !input.to;
  const supabase = await createClient();

  // FK profiles DISEBUT EKSPLISIT: migrasi 130 menambah reviewed_by (juga FK ke
  // profiles) di tabel ini, jadi tabel sekarang punya DUA jalur ke profiles.
  // `profile:profiles(...)` tanpa nama FK jadi ambigu dan PostgREST menolak
  // seluruh query — ini yang membuat panel Review Foto gagal total, bukan cuma
  // kolom reviewer yang kosong.
  let q = supabase
    .from("cleaning_task_completions")
    .select(
      "id, date, completed_at, photo_path, photo_purged_at, user_id, item_id, photo_req_id, assignment_id, review_status, review_note, ai_reading, ai_status, item:cleaning_checklist_items!inner(title, checklist_id, checklist:cleaning_checklists!inner(name)), profile:profiles!cleaning_task_completions_user_id_fkey(full_name)"
    )
    // A checkbox item (never had a photo) is not evidence to review.
    .or("photo_path.not.is.null,photo_purged_at.not.is.null")
    // Antrean: paling lama menunggu dulu (daftar kerja). Telusuri bebas:
    // terbaru dulu (linimasa), perilaku lama.
    .order("completed_at", { ascending: queueMode });

  // `.range()` dan `.limit()` sama-sama mengatur batas halaman di level
  // PostgREST — jangan panggil keduanya pada query yang sama (salah satu
  // akan menimpa yang lain secara tidak terduga). Cursor pakai `.limit()`
  // (+1 baris untuk deteksi "masih ada lagi"); offset numerik pakai
  // `.range()` yang sudah membatasi lewat rentangnya sendiri.
  q = input.after_completed_at
    ? q.gt("completed_at", input.after_completed_at).limit(limit + 1)
    : q.range(offset, offset + limit); // +1 row to detect "more"

  if (input.from) q = q.gte("date", input.from);
  if (input.to) q = q.lte("date", input.to);
  if (input.checklist_id) q = q.eq("item.checklist_id", input.checklist_id);
  if (input.item_id) q = q.eq("item_id", input.item_id);
  if (input.user_id) q = q.eq("user_id", input.user_id);
  if (input.review_status) q = q.eq("review_status", input.review_status);

  const { data, error } = await q;
  if (error) return { error: error.message };

  // Cast sekali di sini: `review_status`/`review_note` baru ada sejak migrasi
  // 130 dan belum masuk types.ts hasil generate, sehingga generic-nya
  // menganggap SELURUH baris tidak dikenal. Satu cast di sumbernya lebih jujur
  // daripada belasan tambalan di tiap pembacaan field.
  const all = (data ?? []) as unknown as Array<{
    id: string;
    date: string;
    completed_at: string;
    photo_path: string | null;
    photo_purged_at: string | null;
    user_id: string;
    item_id: string;
    photo_req_id: string | null;
    assignment_id: string;
    review_status: string | null;
    review_note: string | null;
    ai_reading: number | string | null;
    ai_status: string | null;
    item: unknown;
    profile: unknown;
  }>;
  const hasMore = all.length > limit;
  const page = hasMore ? all.slice(0, limit) : all;

  // Slot labels + foto referensi, cabang tiap assignment, dan signed URL foto
  // — ketiganya cuma bergantung pada `page`, bukan satu sama lain, jadi
  // dijalankan bersamaan alih-alih menunggu bergantian.
  const slotIds = [
    ...new Set(page.map((r) => r.photo_req_id).filter((v): v is string => !!v)),
  ];
  const assignmentIds = [...new Set(page.map((r) => r.assignment_id))];
  const paths = page.map((r) => r.photo_path).filter((p): p is string => !!p);

  const [slotsRes, assignmentRowsRes, signedRes] = await Promise.all([
    slotIds.length
      ? supabase
          .from("cleaning_item_photos")
          .select("id, label, reference_photo_path")
          .in("id", slotIds)
      : Promise.resolve({ data: [] }),
    assignmentIds.length
      ? supabase
          .from("cleaning_assignments")
          .select("id, location_id, user_id")
          .in("id", assignmentIds)
      : Promise.resolve({ data: [] }),
    paths.length
      ? supabase.storage.from("cleaning-photos").createSignedUrls(paths, 1800)
      : Promise.resolve({ data: [] }),
  ]);

  const labelById = new Map<string, string | null>();
  const refUrlById = new Map<string, string | null>();
  for (const s of slotsRes.data ?? []) {
    labelById.set(s.id, s.label);
    refUrlById.set(
      s.id,
      s.reference_photo_path
        ? supabase.storage.from("cleaning-refs").getPublicUrl(s.reference_photo_path)
            .data.publicUrl
        : null
    );
  }

  // Cabang: duty cabang (location_id → attendance_locations.name) atau
  // assignment personal (user_id → profiles.business_unit) — cermin
  // `branchKeyOf` di range-report.ts, tapi hasilnya nama tampil, bukan kunci.
  const branchByAssignment = new Map<string, string>();
  const assignmentRows = assignmentRowsRes.data ?? [];
  if (assignmentRows.length) {
    const locIds = [
      ...new Set(
        assignmentRows.map((a) => a.location_id).filter((v): v is string => !!v)
      ),
    ];
    const userIds = [
      ...new Set(
        assignmentRows
          .filter((a) => !a.location_id)
          .map((a) => a.user_id)
          .filter((v): v is string => !!v)
      ),
    ];
    const [{ data: locs }, { data: profs }] = await Promise.all([
      locIds.length
        ? supabase.from("attendance_locations").select("id, name").in("id", locIds)
        : Promise.resolve({ data: [] }),
      userIds.length
        ? supabase.from("profiles").select("id, business_unit").in("id", userIds)
        : Promise.resolve({ data: [] }),
    ]);
    const locNameById = new Map((locs ?? []).map((l) => [l.id, l.name]));
    const buById = new Map((profs ?? []).map((p) => [p.id, p.business_unit]));
    for (const a of assignmentRows) {
      const name = a.location_id
        ? locNameById.get(a.location_id) ?? "—"
        : buById.get(a.user_id ?? "") ?? "—";
      branchByAssignment.set(a.id, name);
    }
  }

  const urlByPath = new Map<string, string>();
  for (const s of signedRes.data ?? []) {
    if (s.signedUrl && s.path) urlByPath.set(s.path, s.signedUrl);
  }

  const rows: PhotoHistoryRow[] = page.map((r) => {
    const item = r.item as unknown as {
      title?: string;
      checklist?: { name?: string } | null;
    } | null;
    const profile = r.profile as unknown as { full_name?: string } | null;
    return {
      completion_id: r.id,
      date: r.date,
      completed_at: r.completed_at,
      user_name: profile?.full_name ?? "—",
      checklist_name: item?.checklist?.name ?? "—",
      branch_name: branchByAssignment.get(r.assignment_id) ?? "—",
      item_id: r.item_id,
      item_title: item?.title ?? "—",
      photo_req_id: r.photo_req_id,
      label: r.photo_req_id ? labelById.get(r.photo_req_id) ?? null : null,
      reference_url: r.photo_req_id ? refUrlById.get(r.photo_req_id) ?? null : null,
      url: r.photo_path ? urlByPath.get(r.photo_path) ?? null : null,
      purged: !r.photo_path && !!r.photo_purged_at,
      review_status:
        (r as unknown as { review_status?: string }).review_status === "redo"
          ? ("redo" as const)
          : (r as unknown as { review_status?: string }).review_status === "ok"
            ? ("ok" as const)
            : ("unreviewed" as const),
      review_note:
        (r as unknown as { review_note?: string | null }).review_note ?? null,
      ai_reading: r.ai_reading == null ? null : Number(r.ai_reading),
      ai_status: r.ai_status ?? null,
    };
  });

  return { rows, hasMore };
}

// ---------------------------------------------------------------------------
// Admin: branch duty — a checklist that belongs to a place, not a person
// ---------------------------------------------------------------------------

export interface BranchDutySlotRow {
  assignment_id: string;
  duty_slot: number;
  checklist_id: string;
  checklist_name: string;
}

export interface BranchDutyPoolMember {
  user_id: string;
  name: string;
  sort_order: number;
}

export interface BranchDutyRow {
  location_id: string;
  location_name: string;
  is_active: boolean;
  weekdays: number;
  block_checkout: boolean;
  skip_holidays: boolean;
  window_mode: string;
  window_start: string | null;
  window_end: string | null;
  rotation_anchor: string | null;
  slots: BranchDutySlotRow[];
  pool: BranchDutyPoolMember[];
}

export interface CleaningLocation {
  id: string;
  name: string;
}

/** Attendance locations, which double as the branches a duty can attach to. */
export async function listCleaningLocations(): Promise<CleaningLocation[]> {
  const supabase = await createClient();
  const { data } = await supabase
    .from("attendance_locations")
    .select("id, name")
    .order("name");
  return (data ?? []).map((l) => ({ id: l.id, name: l.name }));
}

export async function listBranchDuties(): Promise<BranchDutyRow[]> {
  const supabase = await createClient();
  const [{ data: duties }, { data: pool }] = await Promise.all([
    supabase
      .from("cleaning_assignments")
      .select(
        "id, location_id, checklist_id, duty_slot, weekdays, block_checkout, skip_holidays, is_active, window_mode, window_start, window_end, rotation_anchor, checklist:cleaning_checklists(name), location:attendance_locations(name)"
      )
      .not("location_id", "is", null)
      .order("duty_slot", { ascending: true }),
    supabase
      .from("cleaning_duty_pool")
      .select("location_id, user_id, sort_order, profile:profiles(full_name)")
      .order("sort_order", { ascending: true }),
  ]);

  const byLocation = new Map<string, BranchDutyRow>();
  for (const d of duties ?? []) {
    if (!d.location_id || d.duty_slot === null) continue;
    const location = d.location as { name?: string } | null;
    const checklist = d.checklist as { name?: string } | null;
    let row = byLocation.get(d.location_id);
    if (!row) {
      row = {
        location_id: d.location_id,
        location_name: location?.name ?? "—",
        is_active: d.is_active,
        weekdays: d.weekdays,
        block_checkout: d.block_checkout,
        skip_holidays: d.skip_holidays,
        window_mode: d.window_mode,
        window_start: d.window_start,
        window_end: d.window_end,
        rotation_anchor: d.rotation_anchor,
        slots: [],
        pool: [],
      };
      byLocation.set(d.location_id, row);
    }
    row.slots.push({
      assignment_id: d.id,
      duty_slot: d.duty_slot,
      checklist_id: d.checklist_id,
      checklist_name: checklist?.name ?? "—",
    });
  }

  for (const p of pool ?? []) {
    const row = byLocation.get(p.location_id);
    if (!row) continue;
    const profile = p.profile as { full_name?: string } | null;
    row.pool.push({
      user_id: p.user_id,
      name: profile?.full_name ?? "—",
      sort_order: p.sort_order,
    });
  }

  return [...byLocation.values()].sort((a, b) =>
    a.location_name.localeCompare(b.location_name)
  );
}

/**
 * Create or rewrite a branch's duty: `checklist_ids` in order become slots
 * 0..n-1, which is also the swap order.
 *
 * Slots whose checklist is dropped are deleted (their completions cascade);
 * surviving slots are updated in place so today's evidence and the rotation
 * anchor stay intact. Renumbering happens in two phases because
 * (location_id, duty_slot) is unique — parking survivors on negative slots
 * first means a reorder can never collide mid-flight.
 */
export async function saveBranchDuty(input: {
  location_id: string;
  checklist_ids: string[];
  weekdays?: number;
  block_checkout?: boolean;
  skip_holidays?: boolean;
  window_mode?: string;
  window_start?: string | null;
  window_end?: string | null;
  is_active?: boolean;
}): Promise<{ ok: true } | { error: string }> {
  const gate = await requireAdmin();
  if (!gate.ok) return { error: gate.error };
  if (!input.location_id) return { error: "Cabang wajib dipilih." };

  const ids = [...new Set(input.checklist_ids.filter(Boolean))];
  if (ids.length === 0) return { error: "Pilih minimal 1 checklist." };
  if (ids.length > 6) return { error: "Maksimal 6 checklist per cabang." };

  const supabase = await createClient();
  const { data: existing } = await supabase
    .from("cleaning_assignments")
    .select("id, checklist_id, duty_slot, rotation_anchor")
    .eq("location_id", input.location_id);

  const win = normalizeWindow(input.window_mode, input.window_start, input.window_end);
  const settings = {
    weekdays: input.weekdays ?? 126, // Mon–Sat
    block_checkout: input.block_checkout ?? true,
    skip_holidays: input.skip_holidays ?? true,
    is_active: input.is_active ?? true,
    ...win,
  };
  // Keep the branch's original anchor so an edit never shifts whose turn it is.
  const anchor =
    (existing ?? []).find((e) => e.rotation_anchor)?.rotation_anchor ??
    jakartaDateString(new Date());

  const keep = new Set(ids);
  const doomed = (existing ?? [])
    .filter((e) => !keep.has(e.checklist_id))
    .map((e) => e.id);
  if (doomed.length) {
    const { error } = await supabase
      .from("cleaning_assignments")
      .delete()
      .in("id", doomed);
    if (error) return { error: error.message };
  }

  const survivors = (existing ?? []).filter((e) => keep.has(e.checklist_id));
  for (let i = 0; i < survivors.length; i++) {
    const { error } = await supabase
      .from("cleaning_assignments")
      .update({ duty_slot: -(i + 1) })
      .eq("id", survivors[i].id);
    if (error) return { error: error.message };
  }

  for (let i = 0; i < ids.length; i++) {
    const survivor = survivors.find((e) => e.checklist_id === ids[i]);
    if (survivor) {
      const { error } = await supabase
        .from("cleaning_assignments")
        .update({ duty_slot: i, rotation_anchor: anchor, ...settings })
        .eq("id", survivor.id);
      if (error) return { error: error.message };
    } else {
      const { error } = await supabase.from("cleaning_assignments").insert({
        location_id: input.location_id,
        checklist_id: ids[i],
        duty_slot: i,
        user_id: null,
        rotation_anchor: anchor,
        ...settings,
      });
      if (error) return { error: error.message };
    }
  }

  revalidatePath("/admin/cleaning");
  revalidatePath("/dashboard");
  return { ok: true };
}

/** Replace a branch's eligible-employee pool. Order = the daily rank order. */
export async function setBranchDutyPool(input: {
  location_id: string;
  user_ids: string[];
}): Promise<{ ok: true } | { error: string }> {
  const gate = await requireAdmin();
  if (!gate.ok) return { error: gate.error };
  if (!input.location_id) return { error: "Cabang wajib dipilih." };

  const ids = [...new Set(input.user_ids.filter(Boolean))];
  const supabase = await createClient();
  const { error: delErr } = await supabase
    .from("cleaning_duty_pool")
    .delete()
    .eq("location_id", input.location_id);
  if (delErr) return { error: delErr.message };

  if (ids.length) {
    const { error } = await supabase.from("cleaning_duty_pool").insert(
      ids.map((user_id, i) => ({
        location_id: input.location_id,
        user_id,
        sort_order: i,
      }))
    );
    if (error) return { error: error.message };
  }

  revalidatePath("/admin/cleaning");
  revalidatePath("/dashboard");
  return { ok: true };
}

/** Remove a branch's duty entirely (slots + pool). Completions cascade. */
export async function deleteBranchDuty(input: {
  location_id: string;
}): Promise<{ ok: true } | { error: string }> {
  const gate = await requireAdmin();
  if (!gate.ok) return { error: gate.error };
  const supabase = await createClient();
  const { error } = await supabase
    .from("cleaning_assignments")
    .delete()
    .eq("location_id", input.location_id);
  if (error) return { error: error.message };
  await supabase
    .from("cleaning_duty_pool")
    .delete()
    .eq("location_id", input.location_id);
  revalidatePath("/admin/cleaning");
  revalidatePath("/dashboard");
  return { ok: true };
}
