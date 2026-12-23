"use server";

import { createAdminClient } from "./_supabase-admin";
import { requireAdminOrPosAssignee } from "./_gates";

/**
 * Ready cake cabang ini untuk pemilih di tombol "Ready Cake" POS. Dua kelompok:
 *  - siap dijual: produksi selesai (baker + cake artist), tercatat masuk stok, belum terjual / dibuang;
 *  - masih dikerjakan: tampil abu-abu supaya kasir tahu ada kue yang akan siap, tetapi belum bisa dipilih.
 * Jumlah resmi di stok tetap dari SKU "Ready Cake" (sudah ikut opname); daftar ini memberi nama, harga, dan tahap.
 */

export type ReadyCakeStage = "ready" | "queued" | "baking" | "decorating";

export interface ReadyCakeItem {
  id: string;
  name: string;
  priceIdr: number;
  isDiy: boolean;
  /** Label base kue dan selai isian dari pesanan; null bila tidak diisi. */
  baseLabel: string | null;
  fillingLabel: string | null;
  stage: ReadyCakeStage;
  /** ISO waktu produksi selesai; null selama masih dikerjakan. */
  readyAt: string | null;
}

export async function listReadyCakeItems(bankAccountId: string): Promise<ReadyCakeItem[]> {
  const gate = await requireAdminOrPosAssignee(bankAccountId);
  if (!gate.ok) return [];
  const db = createAdminClient();

  const { data: acc } = await db
    .from("bank_accounts")
    .select("default_branch")
    .eq("id", bankAccountId)
    .maybeSingle();
  const branch = (acc?.default_branch ?? "").trim().toLowerCase();
  if (branch !== "pare" && branch !== "semarang") return [];

  const { data: orders } = await db
    .from("cake_orders" as never)
    .select("id, customer_name, total_idr, is_diy, base_cake_option_id, filling_option_id, status, production_status, production_done_at, created_at")
    .eq("branch", branch)
    .eq("is_ready_stock", true)
    .not("status", "in", "(cancelled,discarded,done)")
    .is("picked_up_at", null)
    .is("sold_pos_sale_id", null)
    // Yang sudah ada pembayarannya (lunas lewat admin) diserahkan lewat tab Pesanan, bukan dijual ulang di POS.
    .lte("paid_idr", 0)
    .is("archived_at", null)
    .order("created_at", { ascending: true });
  const rows = (orders ?? []) as unknown as {
    id: string;
    customer_name: string;
    total_idr: number;
    is_diy: boolean;
    base_cake_option_id: string | null;
    filling_option_id: string | null;
    status: string;
    production_status: string;
    production_done_at: string | null;
    created_at: string;
  }[];
  if (rows.length === 0) return [];

  // Kue siap yang sudah keluar dari stok (diserahkan / dibuang) tidak ditawarkan. Kue lama tanpa catatan masuk
  // (dibuat sebelum SKU stok ada) tetap boleh dijual; stoknya diselaraskan saat transaksi.
  const finished = rows.filter((r) => r.status === "ready" && r.production_status === "done");
  // Opsi nonaktif tetap dibaca: kue lama boleh memakai base / selai yang sudah tidak ditawarkan.
  const optionIds = [...new Set(rows.flatMap((r) => [r.base_cake_option_id, r.filling_option_id]).filter((id) => id !== null))];
  const [{ data: exited }, { data: options }] = await Promise.all([
    finished.length > 0
      ? db
          .from("pos_stock_movements")
          .select("cake_order_id")
          .eq("bank_account_id", bankAccountId)
          .eq("type", "withdrawal")
          .in("cake_order_id", finished.map((r) => r.id))
      : Promise.resolve({ data: [] as { cake_order_id: string | null }[] }),
    db.from("cake_options" as never).select("id, label").in("id", optionIds),
  ]);
  const labelOf = new Map(((options ?? []) as unknown as { id: string; label: string }[]).map((o) => [o.id, o.label]));
  const withdrawn = new Set((exited ?? []).map((r) => r.cake_order_id));

  const items: ReadyCakeItem[] = [];
  for (const r of rows) {
    const base = {
      id: r.id,
      name: r.customer_name,
      priceIdr: r.total_idr,
      isDiy: r.is_diy,
      baseLabel: (r.base_cake_option_id && labelOf.get(r.base_cake_option_id)) || null,
      fillingLabel: (r.filling_option_id && labelOf.get(r.filling_option_id)) || null,
    };
    if (r.status === "ready" && r.production_status === "done") {
      if (withdrawn.has(r.id)) continue;
      items.push({ ...base, stage: "ready", readyAt: r.production_done_at ?? r.created_at });
    } else if (r.production_status === "decorating") {
      items.push({ ...base, stage: "decorating", readyAt: null });
    } else if (r.production_status === "in_progress") {
      items.push({ ...base, stage: "baking", readyAt: null });
    } else if (r.production_status === "pending") {
      items.push({ ...base, stage: "queued", readyAt: null });
    }
  }
  // Siap dijual didahulukan, tertua dulu (FIFO); sisanya menyusul.
  const rank: Record<ReadyCakeStage, number> = { ready: 0, decorating: 1, baking: 2, queued: 3 };
  return items.sort((a, b) => rank[a.stage] - rank[b.stage]);
}
