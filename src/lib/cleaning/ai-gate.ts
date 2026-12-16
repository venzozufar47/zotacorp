/**
 * Gate verifikasi foto dengan AI untuk titik SOP tertentu (tabel `cleaning_item_ai_gates`).
 * Dipanggil dari server action penyelesaian item (`completeCleaningItem`, `resubmitCleaningPhoto`).
 * Modul biasa (bukan "use server"); I/O lewat client service-role milik pemanggil.
 *
 * Jenis: `meter_kwh` (sisa token di bawah batas), serta `ac_off` / `ac_off_louver` (AC di foto masih
 * menyala; yang `_louver` untuk unit yang mulutnya menutup saat mati).
 * Aturan keputusan:
 *  - jelas melanggar        → BLOKIR (`block` terisi; foto tidak disimpan)
 *  - tak terbaca / AI gagal → LOLOS, tapi ditandai `needsReview` (masuk antrean tinjauan manusia)
 *  - jelas memenuhi         → lolos
 * Khusus meteran: angka yang naik secara mencurigakan (lihat `meter-check.ts`) lolos ke tinjauan.
 * Khusus AC: foto yang tidak MEMBUKTIKAN AC mati (jauh, tak jelas, bukan AC) juga diblokir dengan
 * alasannya; hanya gangguan AI yang diloloskan ke tinjauan.
 */

import { readAcState } from "@/lib/ai/ac-state";
import { readMeterKwh } from "@/lib/ai/meter-reading";
import { isMeterReadingSuspicious } from "@/lib/cleaning/meter-check";
import type { createAdminClient } from "@/lib/actions/_supabase-admin";

type Admin = ReturnType<typeof createAdminClient>;

export type AiGate = { kind: "meter_kwh"; minKwh: number; itemId: string } | { kind: "ac_off" | "ac_off_louver" };

export interface GateOutcome {
  /** Pesan untuk karyawan bila ditolak; null = lolos. */
  block: string | null;
  /** Kolom jejak audit pada baris completion (tidak diisi bila ditolak — barisnya tak dibuat). */
  patch: { ai_reading: number | null; ai_status: "ok" | "unreadable" | "error"; ai_checked_at: string };
  /** Foto harus menunggu keputusan manusia (tak terbaca / AI gagal). */
  needsReview: boolean;
}

/** Gate aktif untuk satu titik, atau null bila titik itu tidak ber-gate. */
export async function getAiGate(admin: Admin, itemId: string): Promise<AiGate | null> {
  // Tabel baru belum ada di types.ts hasil generate.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data } = await (admin as any)
    .from("cleaning_item_ai_gates")
    .select("kind, min_value")
    .eq("item_id", itemId)
    .eq("is_active", true)
    .maybeSingle();
  if (!data) return null;
  const row = data as { kind: string; min_value: number | string | null };
  if (row.kind === "ac_off" || row.kind === "ac_off_louver") return { kind: row.kind };
  const min = Number(row.min_value);
  return Number.isFinite(min) && min > 0 ? { kind: "meter_kwh", minKwh: min, itemId } : null;
}

const MIME_BY_EXT: Record<string, string> = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp" };

const fmtKwh = (n: number) => n.toLocaleString("id-ID", { maximumFractionDigits: 2 });

/** Dua bacaan terakhir titik ini, terbaru dulu. Gagal membaca = kosong (tak menahan karyawan). */
async function previousReadings(admin: Admin, itemId: string): Promise<number[]> {
  const { data } = await admin
    .from("cleaning_task_completions")
    .select("ai_reading")
    .eq("item_id", itemId)
    .not("ai_reading", "is", null)
    .order("completed_at", { ascending: false })
    .limit(2);
  return (data ?? []).map((r) => Number(r.ai_reading));
}

/** Unduh foto dari storage lalu minta AI membacanya. */
export async function runAiGate(admin: Admin, gate: AiGate, photoPath: string): Promise<GateOutcome> {
  const at = new Date().toISOString();
  const { data: blob, error } = await admin.storage.from("cleaning-photos").download(photoPath);
  if (error || !blob) {
    return { block: null, needsReview: true, patch: { ai_reading: null, ai_status: "error", ai_checked_at: at } };
  }
  const ext = photoPath.split(".").pop()?.toLowerCase() ?? "";
  const mime = blob.type?.startsWith("image/") ? blob.type : (MIME_BY_EXT[ext] ?? "image/jpeg");
  const bytes = await blob.arrayBuffer();
  if (gate.kind !== "meter_kwh") {
    const ac = await readAcState(bytes, mime, gate.kind === "ac_off_louver");
    if (ac.status === "error") console.error("[ai-gate] AI gagal:", ac.error);
    const status = ac.status === "error" ? "error" : "ok";
    return {
      block: ac.status === "reject" ? ac.message : null,
      needsReview: ac.status === "error",
      patch: { ai_reading: null, ai_status: status, ai_checked_at: at },
    };
  }
  const reading = await readMeterKwh(bytes, mime);
  if (reading.status === "ok") {
    if (reading.kwh < gate.minKwh) {
      return {
        block: `Sisa token terbaca ${fmtKwh(reading.kwh)} kWh — di bawah batas ${fmtKwh(gate.minKwh)} kWh. Isi token dulu, lalu foto ulang layarnya.`,
        needsReview: false,
        patch: { ai_reading: reading.kwh, ai_status: "ok", ai_checked_at: at },
      };
    }
    const needsReview = isMeterReadingSuspicious(reading.kwh, await previousReadings(admin, gate.itemId), gate.minKwh);
    return { block: null, needsReview, patch: { ai_reading: reading.kwh, ai_status: "ok", ai_checked_at: at } };
  }
  if (reading.status === "error") console.error("[ai-gate] AI gagal:", reading.error);
  return { block: null, needsReview: true, patch: { ai_reading: null, ai_status: reading.status, ai_checked_at: at } };
}
