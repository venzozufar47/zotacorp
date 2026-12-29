"use server";

import { revalidatePath } from "next/cache";
import { createClient as createAdminClient } from "@/lib/supabase/factory";
import { createClient } from "@/lib/supabase/server";
import { getCurrentUser, getCurrentRole } from "@/lib/supabase/cached";
import type { Database } from "@/lib/supabase/types";
import { requireActiveUser,
  requireAdmin,
  requireAdminOrPosAssignee,
  type ActionResult,
} from "./_gates";
import { POS_CASH_CATEGORY, POS_QRIS_CATEGORY } from "@/lib/cashflow/categories";
import { computeLatestBalance } from "@/lib/cashflow/balance";
import type { ChronoRow } from "@/lib/cashflow/chronological";
import { jakartaDateString, jakartaHHMM } from "@/lib/utils/jakarta";
import { checkVoucherMixed, checkVoucherOnly, resolveSaleDiscount } from "./pos-discount.actions";
import { describeDiscount } from "@/lib/pos/discount";
import { isIceLevel, isSugarLevel, type IceLevel, type SugarLevel } from "@/lib/pos/sugar-levels";
import { restoreStockIfAbsorbedByOpname } from "@/lib/pos/stock-restore";
import { verifyOperationPin } from "@/lib/pos/authorizers";
import { cashierDisplayName } from "@/lib/pos/cashier-schedule";
import { createAdminClient as createShiftAdminClient } from "./_supabase-admin";
import { workingDaysBetween } from "@/lib/scorecard/working-days";
import { scorecardStartFor } from "@/lib/scorecard/start-dates";
import { resolveDailyRevenueTarget } from "@/lib/pos/daily-revenue-target";
import { saleShiftContext } from "@/lib/pos/shift-data";
import { resolveLedgerAccountId } from "@/lib/pos/ledger";
import {
  claimReadyCakeForSale,
  recordReadyCakeLegacyIntake,
  releaseReadyCakesForSale,
  resolveReadyCakeForSale,
  type ReadyCakeForSale,
} from "@/lib/cake-orders/ready-stock";
import { readyCakePriceError } from "@/lib/cake-orders/ready-cake-discount";
import {
  recordReadyCakeSalePayments,
  reverseReadyCakeSalePayments,
} from "@/lib/cake-orders/ready-cake-sale-payment";

type PosProductUpdate = Database["public"]["Tables"]["pos_products"]["Update"];
type PosProductVariantUpdate =
  Database["public"]["Tables"]["pos_product_variants"]["Update"];
type PosProductRow = Pick<
  Database["public"]["Tables"]["pos_products"]["Row"],
  | "id"
  | "bank_account_id"
  | "name"
  | "price"
  | "active"
  | "sort_order"
  | "track_stock"
  | "stock_aggregate_variants"
  | "is_open_price"
  | "notes"
  | "requires_sugar_level"
  | "requires_ice_level"
  | "stock_only"
  | "stock_group"
  | "not_for_sale"
>;
type PosProductVariantRow = Pick<
  Database["public"]["Tables"]["pos_product_variants"]["Row"],
  | "id"
  | "product_id"
  | "name"
  | "price"
  | "active"
  | "sort_order"
  | "requires_sugar_level"
  | "requires_ice_level"
>;

export type PaymentMethod = "cash" | "qris";
/** Cara menyelesaikan pesanan. "admin" = sudah dibayar via WhatsApp
 *  ke admin (tidak ada cashflow event di POS). */
export type SettleVia = "cash" | "qris" | "admin" | "transfer";
/** Mode fulfillment per transaksi atau per item. */
export type FulfillmentType = "dine_in" | "take_away";

// Hard cap on product lists — keeps the POS grid responsive and
// guards against accidental runaway catalogs.
const PRODUCT_LIST_LIMIT = 500;

export interface PosProductVariant {
  id: string;
  productId: string;
  name: string;
  price: number;
  active: boolean;
  sortOrder: number;
  /** Minuman racikan → kasir wajib pilih tingkat gula sebelum item
   *  masuk cart. Minuman kemasan (mis. Air Mineral) tetap false. */
  requiresSugarLevel: boolean;
  /** Wajib pilih tingkat es (Less/Normal Ice), sama aturannya dengan gula. */
  requiresIceLevel: boolean;
}

export interface PosProduct {
  id: string;
  bankAccountId: string;
  name: string;
  price: number;
  active: boolean;
  sortOrder: number;
  /** Produk dihitung di sistem stok (on-hand, opname, produksi, penarikan). */
  trackStock: boolean;
  /** Produksi/penarikan/opname dicatat di level produk (variant_id=null);
   *  varian hanya relevan saat jual. Contoh: Croissant dipanggang plain,
   *  varian (Coklat/Keju) baru dipilih saat penyajian ke customer. */
  stockAggregateVariants: boolean;
  /** Kalau true, harga ditentukan kasir saat sale (tap → dialog input
   *  harga). Field `price` di sini dipakai sebagai default suggestion.
   *  Tidak kompatibel dengan `variants` — open-price = produk single-SKU
   *  dengan harga dinamis. */
  isOpenPrice: boolean;
  /** Catatan publik yang muncul di kartu produk POS — buat menandai
   *  hal yang tidak masuk sistem stok (mis. "varian Latte habis hari
   *  ini"). Null = tidak ada catatan. Empty string disimpan null oleh
   *  action layer supaya UI tidak render strip kosong. */
  notes: string | null;
  /** Produk khusus stok (Ready Cake): ikut stok/penarikan, tidak dijual dari grid. */
  stockOnly: boolean;
  /** Kelompok hitung di form opname (lihat lib/pos/stock-groups.ts); null = Lainnya. */
  stockGroup: string | null;
  /** Tidak dijual di kasir (mis. Freebies): tak tampil di grid, ditolak server saat dijual, tetap ikut stok dan dipantau. */
  notForSale: boolean;
  /** Wajib pilih tingkat gula — dipakai untuk produk TANPA varian.
   *  Kalau produk punya varian, yang menentukan adalah flag di varian. */
  requiresSugarLevel: boolean;
  /** Wajib pilih tingkat es — produk TANPA varian; produk ber-varian memakai flag varian. */
  requiresIceLevel: boolean;
  /** Kalau length > 0, UI POS wajib pilih varian sebelum +1 ke cart.
   *  Varian menggantikan `price` (harga base dipakai cuma kalau tak
   *  ada varian sama sekali). */
  variants: PosProductVariant[];
}

export interface PosSaleSummary {
  id: string;
  saleDate: string;
  saleTime: string;
  /** Bisa cash/qris (paid) atau "pending" (pesanan belum settle)
   *  atau "admin" (di-settle admin lewat WA). */
  paymentMethod: "cash" | "qris" | "pending" | "admin" | "shopee" | "transfer";
  customerName: string | null;
  fulfillmentType: FulfillmentType | null;
  paymentStatus: "paid" | "pending";
  settledVia: SettleVia | null;
  /** Kapan uangnya masuk (ISO). Beda dari saleDate untuk pesanan yang
   *  di-settle belakangan — inilah tanggal yang dipakai aturan "hanya
   *  hari ini" di voidPosSale, jadi UI harus memakai yang sama. */
  settledAt: string | null;
  /** Harga akhir setelah diskon + rounding — sama dengan
   *  cashflow_transactions.credit untuk sale ini. */
  total: number;
  /** Subtotal items sebelum diskon. Null kalau sale tidak kena
   *  campaign apa pun (legacy / cabang non-diskon). */
  grossTotal: number | null;
  /** Selisih grossTotal − total (≥ 0). 0 kalau no campaign. */
  discountAmount: number;
  /** Non-null kalau penjualan ini dibatalkan — lewat `voidPosSale()` dari
   *  Riwayat, atau lewat DB trigger `cashflow_tx_void_pos_sale` kalau
   *  cashflow tx-nya dihapus langsung. Row pos_sales + items tetap
   *  disimpan untuk audit; UI tinggal render strike + badge. */
  voidedAt: string | null;
  /** Alasan yang ditulis kasir saat membatalkan. Null untuk void lama
   *  (sebelum fitur ini) atau void via penghapusan cashflow tx. */
  voidReason: string | null;
  /** Nama kasir yang membatalkan — diisi manual, default dari jadwal
   *  shift. Bukan `voided_by` (itu akun tablet). */
  voidedByName: string | null;
  /** Nama panggilan kasir pembuat sale (dari profil `created_by`), untuk cetak ulang struk
   *  cabang yang tidak dijadwal (Semarang). Null bila tak terbaca. */
  cashierName: string | null;
  /** true = `cashierName` adalah kasir shift (pos_sales.cashier_id), bukan sekadar akun pembuat — struk
   *  memakainya apa adanya. false = sale lama: nama struk Pare tetap mengikuti jadwal. */
  cashierIsShift: boolean;
  /** Untuk QRIS: status upload bukti foto nota customer ke
   *  `cashflow_transactions.attachment_path`. Null kalau sale bukan
   *  QRIS atau tidak punya cashflow_transaction_id (edge case).
   *  Dipakai di /pos/riwayat supaya kasir tahu mana yang belum
   *  upload bukti. */
  receiptUploaded: boolean | null;
  /** Cara QRIS diverifikasi: "audio" = bunyi BukuPay (tanpa foto), "photo" = bukti foto; null = sale lama / bukan QRIS. */
  qrisVerification: "audio" | "photo" | null;
  items: Array<{
    productName: string;
    variantName: string | null;
    /** Tingkat gula minuman (null untuk non-minuman). */
    sugarLevel: SugarLevel | null;
    /** Tingkat es minuman (null untuk non-minuman / nota lama). */
    iceLevel: IceLevel | null;
    qty: number;
    unitPrice: number;
    subtotal: number;
  }>;
}

function mapPosProduct(
  r: PosProductRow,
  variants: PosProductVariant[] = []
): PosProduct {
  return {
    id: r.id,
    bankAccountId: r.bank_account_id,
    name: r.name,
    price: Number(r.price),
    active: r.active,
    sortOrder: r.sort_order,
    trackStock: r.track_stock,
    stockAggregateVariants: r.stock_aggregate_variants,
    isOpenPrice: r.is_open_price,
    notes: r.notes,
    requiresSugarLevel: r.requires_sugar_level,
    requiresIceLevel: r.requires_ice_level,
    stockOnly: r.stock_only,
    stockGroup: r.stock_group,
    notForSale: r.not_for_sale,
    variants,
  };
}

function mapPosVariant(r: PosProductVariantRow): PosProductVariant {
  return {
    id: r.id,
    productId: r.product_id,
    name: r.name,
    price: Number(r.price),
    active: r.active,
    sortOrder: r.sort_order,
    requiresSugarLevel: r.requires_sugar_level,
    requiresIceLevel: r.requires_ice_level,
  };
}

async function fetchVariantsForProducts(
  supabase: Awaited<ReturnType<typeof createClient>>,
  productIds: string[],
  opts: { activeOnly: boolean }
): Promise<Map<string, PosProductVariant[]>> {
  const byProduct = new Map<string, PosProductVariant[]>();
  if (productIds.length === 0) return byProduct;
  let q = supabase
    .from("pos_product_variants")
    .select("id, product_id, name, price, active, sort_order, requires_sugar_level, requires_ice_level")
    .in("product_id", productIds)
    .order("sort_order", { ascending: true })
    .order("name", { ascending: true });
  if (opts.activeOnly) q = q.eq("active", true);
  const { data } = await q;
  for (const row of data ?? []) {
    const v = mapPosVariant(row);
    const arr = byProduct.get(v.productId) ?? [];
    arr.push(v);
    byProduct.set(v.productId, arr);
  }
  return byProduct;
}

// ─────────────────────────────────────────────────────────────────────
//  Product listing
// ─────────────────────────────────────────────────────────────────────

/**
 * Aktif saja — untuk UI POS. RLS sudah gate ke admin + assignee,
 * jadi tidak perlu gate tambahan di sini.
 */
export async function listActivePosProducts(
  bankAccountId: string,
  opts: { includeStockOnly?: boolean } = {}
): Promise<PosProduct[]> {
  const supabase = await createClient();
  let query = supabase
    .from("pos_products")
    .select("id, bank_account_id, name, price, active, sort_order, track_stock, stock_aggregate_variants, is_open_price, notes, requires_sugar_level, requires_ice_level, stock_only, stock_group, not_for_sale")
    .eq("bank_account_id", bankAccountId)
    .eq("active", true);
  // Produk khusus stok (Ready Cake) tidak dijual dari grid keranjang (dijual lewat pemilih kue ready), tetapi HARUS ada
  // di halaman Stok supaya kasir bisa menarik (membuang) kue ready lewat dialog Penarikan.
  if (!opts.includeStockOnly) query = query.eq("stock_only", false).eq("not_for_sale", false);
  const { data, error } = await query
    .order("sort_order", { ascending: true })
    .order("name", { ascending: true })
    .limit(PRODUCT_LIST_LIMIT);
  if (error || !data) return [];
  const variants = await fetchVariantsForProducts(
    supabase,
    data.map((d) => d.id),
    { activeOnly: true }
  );
  return data.map((d) => mapPosProduct(d, variants.get(d.id) ?? []));
}

/** Produk yang tidak dijual di kasir tetapi stoknya dipantau di layar POS (mis. Freebies Tiramisu). */
export async function listMonitoredStockProducts(
  bankAccountId: string
): Promise<Array<{ productId: string; name: string }>> {
  const supabase = await createClient();
  const { data } = await supabase
    .from("pos_products")
    .select("id, name")
    .eq("bank_account_id", bankAccountId)
    .eq("active", true)
    .eq("track_stock", true)
    .eq("not_for_sale", true)
    .order("sort_order", { ascending: true });
  return (data ?? []).map((p) => ({ productId: p.id, name: p.name }));
}

/** Admin katalog: termasuk yang inactive. */
export async function listAllPosProducts(
  bankAccountId: string
): Promise<PosProduct[]> {
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("pos_products")
    .select("id, bank_account_id, name, price, active, sort_order, track_stock, stock_aggregate_variants, is_open_price, notes, requires_sugar_level, requires_ice_level, stock_only, stock_group, not_for_sale")
    .eq("bank_account_id", bankAccountId)
    .order("active", { ascending: false })
    .order("sort_order", { ascending: true })
    .order("name", { ascending: true })
    .limit(PRODUCT_LIST_LIMIT);
  if (error || !data) return [];
  const variants = await fetchVariantsForProducts(
    supabase,
    data.map((d) => d.id),
    { activeOnly: false }
  );
  return data.map((d) => mapPosProduct(d, variants.get(d.id) ?? []));
}

// ─────────────────────────────────────────────────────────────────────
//  Product CRUD (admin only)
// ─────────────────────────────────────────────────────────────────────

export async function createPosProduct(input: {
  bankAccountId: string;
  name: string;
  price: number;
  sortOrder?: number;
  isOpenPrice?: boolean;
}): Promise<ActionResult<{ id: string }>> {
  const gate = await requireAdmin();
  if (!gate.ok) return { ok: false, error: gate.error };
  const name = input.name.trim();
  if (!name) return { ok: false, error: "Nama produk wajib diisi" };
  if (!Number.isFinite(input.price) || input.price < 0)
    return { ok: false, error: "Harga harus ≥ 0" };

  const supabase = await createClient();
  const { data, error } = await supabase
    .from("pos_products")
    .insert({
      bank_account_id: input.bankAccountId,
      name,
      price: input.price,
      sort_order: input.sortOrder ?? 0,
      is_open_price: input.isOpenPrice ?? false,
    })
    .select("id")
    .single();
  if (error || !data) return { ok: false, error: error?.message ?? "Gagal" };
  revalidatePath("/pos", "layout");
  return { ok: true, data: { id: data.id } };
}

export async function updatePosProduct(input: {
  id: string;
  name?: string;
  price?: number;
  active?: boolean;
  sortOrder?: number;
  isOpenPrice?: boolean;
  /** `null` clear, `string` set, `undefined` skip. Whitespace-only → null. */
  notes?: string | null;
  requiresSugarLevel?: boolean;
  requiresIceLevel?: boolean;
}): Promise<ActionResult> {
  const gate = await requireAdmin();
  if (!gate.ok) return { ok: false, error: gate.error };
  const patch: PosProductUpdate = {};
  if (input.name !== undefined) {
    const n = input.name.trim();
    if (!n) return { ok: false, error: "Nama tidak boleh kosong" };
    patch.name = n;
  }
  if (input.price !== undefined) {
    if (!Number.isFinite(input.price) || input.price < 0)
      return { ok: false, error: "Harga harus ≥ 0" };
    patch.price = input.price;
  }
  if (input.active !== undefined) patch.active = input.active;
  if (input.sortOrder !== undefined) patch.sort_order = input.sortOrder;
  if (input.isOpenPrice !== undefined) patch.is_open_price = input.isOpenPrice;
  if (input.notes !== undefined) patch.notes = input.notes?.trim() || null;
  if (input.requiresSugarLevel !== undefined)
    patch.requires_sugar_level = input.requiresSugarLevel;
  if (input.requiresIceLevel !== undefined)
    patch.requires_ice_level = input.requiresIceLevel;
  if (Object.keys(patch).length === 0) return { ok: true };

  const supabase = await createClient();
  const { error } = await supabase
    .from("pos_products")
    .update(patch)
    .eq("id", input.id);
  if (error) return { ok: false, error: error.message };
  revalidatePath("/pos", "layout");
  return { ok: true };
}

/**
 * Update catatan publik produk dari sisi kasir (`/pos`). Berbeda dengan
 * `updatePosProduct` yang admin-only, action ini di-gate via POS assignee
 * scope supaya kasir bisa quick-tag "varian X habis hari ini" tanpa harus
 * minta admin. Hanya kolom `notes` yang bisa ditulis.
 */
export async function setPosProductNotes(input: {
  productId: string;
  notes: string | null;
}): Promise<ActionResult> {
  const adminDb = createAdminClient<Database>(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!
  );
  // Lookup bank_account_id dulu supaya gate dapat scope spesifik —
  // kasir cuma boleh edit notes produk di rekening yang ditugaskan
  // ke mereka. Pakai service-role karena RLS UPDATE = is_admin only.
  const { data: row, error: rowErr } = await adminDb
    .from("pos_products")
    .select("bank_account_id")
    .eq("id", input.productId)
    .maybeSingle();
  if (rowErr) return { ok: false, error: rowErr.message };
  if (!row) return { ok: false, error: "Produk tidak ditemukan" };
  const gate = await requireAdminOrPosAssignee(row.bank_account_id);
  if (!gate.ok) return { ok: false, error: gate.error };

  const trimmed = input.notes?.trim() || null;
  const { error } = await adminDb
    .from("pos_products")
    .update({ notes: trimmed })
    .eq("id", input.productId);
  if (error) return { ok: false, error: error.message };
  revalidatePath("/pos", "layout");
  return { ok: true };
}

/**
 * Soft-delete kalau produk sudah pernah terjual (supaya snapshot line
 * items historis tidak hilang); hard-delete kalau belum pernah terjual.
 */
export async function deletePosProduct(
  id: string
): Promise<ActionResult> {
  const gate = await requireAdmin();
  if (!gate.ok) return { ok: false, error: gate.error };
  const supabase = await createClient();
  const { count } = await supabase
    .from("pos_sale_items")
    .select("id", { count: "exact", head: true })
    .eq("product_id", id);
  if ((count ?? 0) > 0) {
    const { error } = await supabase
      .from("pos_products")
      .update({ active: false })
      .eq("id", id);
    if (error) return { ok: false, error: error.message };
  } else {
    const { error } = await supabase
      .from("pos_products")
      .delete()
      .eq("id", id);
    if (error) return { ok: false, error: error.message };
  }
  revalidatePath("/pos", "layout");
  return { ok: true };
}

// ─────────────────────────────────────────────────────────────────────
//  Variant CRUD (admin only)
// ─────────────────────────────────────────────────────────────────────

export async function createPosProductVariant(input: {
  productId: string;
  name: string;
  price: number;
  sortOrder?: number;
}): Promise<ActionResult<{ id: string }>> {
  const gate = await requireAdmin();
  if (!gate.ok) return { ok: false, error: gate.error };
  const name = input.name.trim();
  if (!name) return { ok: false, error: "Nama varian wajib diisi" };
  if (!Number.isFinite(input.price) || input.price < 0)
    return { ok: false, error: "Harga harus ≥ 0" };

  const supabase = await createClient();
  const { data, error } = await supabase
    .from("pos_product_variants")
    .insert({
      product_id: input.productId,
      name,
      price: input.price,
      sort_order: input.sortOrder ?? 0,
    })
    .select("id")
    .single();
  if (error || !data) return { ok: false, error: error?.message ?? "Gagal" };
  revalidatePath("/pos", "layout");
  return { ok: true, data: { id: data.id } };
}

export async function updatePosProductVariant(input: {
  id: string;
  name?: string;
  price?: number;
  active?: boolean;
  sortOrder?: number;
  requiresSugarLevel?: boolean;
  requiresIceLevel?: boolean;
}): Promise<ActionResult> {
  const gate = await requireAdmin();
  if (!gate.ok) return { ok: false, error: gate.error };
  const patch: PosProductVariantUpdate = {};
  if (input.name !== undefined) {
    const n = input.name.trim();
    if (!n) return { ok: false, error: "Nama tidak boleh kosong" };
    patch.name = n;
  }
  if (input.price !== undefined) {
    if (!Number.isFinite(input.price) || input.price < 0)
      return { ok: false, error: "Harga harus ≥ 0" };
    patch.price = input.price;
  }
  if (input.active !== undefined) patch.active = input.active;
  if (input.sortOrder !== undefined) patch.sort_order = input.sortOrder;
  if (input.requiresSugarLevel !== undefined)
    patch.requires_sugar_level = input.requiresSugarLevel;
  if (input.requiresIceLevel !== undefined)
    patch.requires_ice_level = input.requiresIceLevel;
  if (Object.keys(patch).length === 0) return { ok: true };

  const supabase = await createClient();
  const { error } = await supabase
    .from("pos_product_variants")
    .update(patch)
    .eq("id", input.id);
  if (error) return { ok: false, error: error.message };
  revalidatePath("/pos", "layout");
  return { ok: true };
}

/** Soft-delete kalau varian sudah pernah terjual (supaya snapshot
 *  historis di pos_sale_items tidak rusak), hard-delete kalau belum. */
export async function deletePosProductVariant(
  id: string
): Promise<ActionResult> {
  const gate = await requireAdmin();
  if (!gate.ok) return { ok: false, error: gate.error };
  const supabase = await createClient();
  const { count } = await supabase
    .from("pos_sale_items")
    .select("id", { count: "exact", head: true })
    .eq("variant_id", id);
  if ((count ?? 0) > 0) {
    const { error } = await supabase
      .from("pos_product_variants")
      .update({ active: false })
      .eq("id", id);
    if (error) return { ok: false, error: error.message };
  } else {
    const { error } = await supabase
      .from("pos_product_variants")
      .delete()
      .eq("id", id);
    if (error) return { ok: false, error: error.message };
  }
  revalidatePath("/pos", "layout");
  return { ok: true };
}

// ─────────────────────────────────────────────────────────────────────
//  Reorder (drag-sort from /pos/produk; cascades to all surfaces that
//  list products / variants because every query already orders by
//  sort_order ASC).
// ─────────────────────────────────────────────────────────────────────

export async function reorderPosProducts(
  bankAccountId: string,
  orderedIds: string[]
): Promise<ActionResult> {
  const gate = await requireAdmin();
  if (!gate.ok) return { ok: false, error: gate.error };
  if (!Array.isArray(orderedIds) || orderedIds.length === 0)
    return { ok: true };

  const supabase = await createClient();
  // Update each product's sort_order = its position in the array.
  // Run in parallel; bank_account_id pada filter ekstra untuk
  // defense-in-depth supaya admin tidak bisa kena cross-account misuse.
  const results = await Promise.all(
    orderedIds.map((id, idx) =>
      supabase
        .from("pos_products")
        .update({ sort_order: idx })
        .eq("id", id)
        .eq("bank_account_id", bankAccountId)
    )
  );
  const firstErr = results.find((r) => r.error);
  if (firstErr?.error) return { ok: false, error: firstErr.error.message };
  revalidatePath("/pos", "layout");
  return { ok: true };
}

export async function reorderPosProductVariants(
  productId: string,
  orderedIds: string[]
): Promise<ActionResult> {
  const gate = await requireAdmin();
  if (!gate.ok) return { ok: false, error: gate.error };
  if (!Array.isArray(orderedIds) || orderedIds.length === 0)
    return { ok: true };

  const supabase = await createClient();
  const results = await Promise.all(
    orderedIds.map((id, idx) =>
      supabase
        .from("pos_product_variants")
        .update({ sort_order: idx })
        .eq("id", id)
        .eq("product_id", productId)
    )
  );
  const firstErr = results.find((r) => r.error);
  if (firstErr?.error) return { ok: false, error: firstErr.error.message };
  revalidatePath("/pos", "layout");
  return { ok: true };
}

// ─────────────────────────────────────────────────────────────────────
//  Sale creation
// ─────────────────────────────────────────────────────────────────────

/**
 * Buat sale POS. Satu sale = satu row cashflow_transactions (credit,
 * category=Sales, branch dari default_branch rekening) + 1 row
 * pos_sales + N rows pos_sale_items.
 *
 * Write order: pos_sales → pos_sale_items → cashflow_transactions →
 * UPDATE pos_sales.cashflow_transaction_id. Kalau items gagal kita
 * belum punya tx untuk di-rollback, jadi tidak ada risiko tx yatim
 * di cashflow_transactions.
 *
 * Harga dihitung ulang server-side dari `pos_products` (client price
 * di-ignore untuk cegah tampering).
 */
/**
 * Item di cart bisa referensi produk katalog (pakai harga resmi) atau
 * item custom satu-kali (nama + harga diinput manual; tidak menyentuh
 * pos_products).
 */
export type PosSaleItemInput =
  | {
      productId: string;
      variantId?: string | null;
      qty: number;
      /** Wajib bila unit terpilih `requires_sugar_level` (minuman). */
      sugarLevel?: SugarLevel | null;
      /** Wajib bila unit terpilih `requires_ice_level` (minuman). */
      iceLevel?: IceLevel | null;
    }
  | {
      productId: string;
      /** Catalog product yang `is_open_price=true` — harga ditentukan
       *  per sale (kasir input). Bisa kombinasi dengan variantId kalau
       *  produknya punya varian (kasir pilih varian + input harga). */
      variantId?: string | null;
      customPrice: number;
      qty: number;
      sugarLevel?: SugarLevel | null;
      iceLevel?: IceLevel | null;
    }
  | { customName: string; customPrice: number; qty: number }
  /** Ready cake dari stok toko: server mengambil harga dan SKU, dan memastikan kue masih ada. qty selalu 1.
   *  `listPrice` = harga normal yang dilihat kasir (ditolak bila sudah berubah); `customPrice` = harga setelah diskon. */
  | ReadyCakeItemInput;

type ReadyCakeItemInput = { readyCakeOrderId: string; qty: number; listPrice?: number; customPrice?: number };

type CatalogItemInput =
  | {
      productId: string;
      variantId?: string | null;
      qty: number;
      customPrice?: undefined;
      sugarLevel?: SugarLevel | null;
      iceLevel?: IceLevel | null;
    }
  | {
      productId: string;
      variantId?: string | null;
      customPrice: number;
      qty: number;
      sugarLevel?: SugarLevel | null;
      iceLevel?: IceLevel | null;
    };
type CustomItemInput = { customName: string; customPrice: number; qty: number };

function isCatalogItem(it: PosSaleItemInput): it is CatalogItemInput {
  return "productId" in it;
}

function isReadyCakeItem(it: PosSaleItemInput): it is ReadyCakeItemInput {
  return "readyCakeOrderId" in it;
}

export async function createPosSale(input: {
  bankAccountId: string;
  /** "cash" / "qris" = paid langsung. "pending" = pesanan (stok
   *  dikurangkan tapi tidak ada cashflow event sampai settle).
   *  "shopee" = pesanan Shopee (Pare/Semarang): stok berkurang, tanpa promo dan tanpa buku kas —
   *  uangnya tercatat saat cair di rekening bank. */
  paymentMethod: PaymentMethod | "pending" | "shopee" | "transfer";
  items: PosSaleItemInput[];
  /** Nama pemesan — wajib untuk semua sale (juga sebagai
   *  konfirmasi anti-kepencet sebelum commit). */
  customerName: string;
  /** Mode fulfillment per transaksi. Default dipakai untuk item
   *  yang tidak override-nya tidak di-set. */
  fulfillmentType: FulfillmentType;
  /** Opsional: per-item override fulfillment. Key = cartKey
   *  client-side ("p:<productId>" atau "p:<id>|v:<variantId>" untuk
   *  catalog, "c:<localId>" untuk custom). Value yang sama dengan
   *  transaction-level boleh di-omit. */
  itemFulfillmentOverrides?: Record<string, FulfillmentType>;
  /** Khusus QRIS: "audio" = sudah ada verifikasi bunyi BukuPay (tanpa foto bukti), "photo" = tidak ada
   *  bunyi → kasir melampirkan foto. Dicatat di pos_sales.qris_verification. */
  qrisVerification?: "audio" | "photo";
  /** Kampanye bermode "kasir memilih" yang dipilih kasir; diabaikan bila tak berlaku. Server tetap yang menentukan. */
  campaignId?: string | null;
  /** Promo otomatis yang dimatikan kasir untuk transaksi ini (hanya yang boleh dimatikan; sisanya diabaikan). */
  disabledCampaignIds?: string[];
  /** Jumlah voucher promo soft opening yang berhak diklaim di nota ini (diisi kasir; server membatasi). */
  promoVouchers?: number;
  /** Jumlah orang di nota ini (batas Tebus Murah: 1 pcs per orang). Bawaan 1; server membatasi. */
  promoPeople?: number;
  /** Kasir melepas kunci "hanya voucher" untuk nota ini (tombol di tab POS). */
  voucherLockOff?: boolean;
}): Promise<
  ActionResult<{ saleId: string; total: number; branch: string | null }>
> {
  if (!input.bankAccountId) return { ok: false, error: "bankAccountId wajib" };
  if (
    input.paymentMethod !== "cash" &&
    input.paymentMethod !== "qris" &&
    input.paymentMethod !== "pending" &&
    input.paymentMethod !== "shopee" &&
    input.paymentMethod !== "transfer"
  )
    return { ok: false, error: "Payment method tidak valid" };
  const isShopee = input.paymentMethod === "shopee";
  // Transfer ke rekening: tanpa buku kas, omzetnya masuk dari mutasi bank.
  const isTransfer = input.paymentMethod === "transfer";
  if (isTransfer && input.items.some(isReadyCakeItem))
    return { ok: false, error: "Ready cake tidak bisa dibayar lewat transfer di POS" };
  if (isShopee && input.items.some(isReadyCakeItem))
    return { ok: false, error: "Ready cake tidak bisa dicatat sebagai penjualan Shopee" };
  if (!input.customerName?.trim())
    return { ok: false, error: "Nama pemesan wajib diisi" };
  if (
    input.fulfillmentType !== "dine_in" &&
    input.fulfillmentType !== "take_away"
  )
    return { ok: false, error: "Mode fulfillment tidak valid" };
  if (!Array.isArray(input.items) || input.items.length === 0)
    return { ok: false, error: "Keranjang kosong" };
  for (const it of input.items) {
    if (!Number.isInteger(it.qty) || it.qty <= 0)
      return { ok: false, error: "Qty harus bilangan bulat > 0" };
    if (isReadyCakeItem(it)) {
      if (!it.readyCakeOrderId) return { ok: false, error: "Ready cake tidak valid" };
      if (it.qty !== 1) return { ok: false, error: "Ready cake dijual satuan (qty 1)" };
      continue;
    }
    if (isCatalogItem(it)) {
      if (!it.productId) return { ok: false, error: "productId kosong" };
      if (
        it.customPrice !== undefined &&
        (!Number.isFinite(it.customPrice) || it.customPrice < 0)
      )
        return { ok: false, error: "Harga custom tidak valid" };
    } else {
      const c = it as CustomItemInput;
      const name = c.customName?.trim();
      if (!name) return { ok: false, error: "Nama item custom wajib diisi" };
      if (!Number.isFinite(c.customPrice) || c.customPrice < 0)
        return { ok: false, error: "Harga custom tidak valid" };
    }
  }

  const gate = await requireAdminOrPosAssignee(input.bankAccountId);
  if (!gate.ok) return { ok: false, error: gate.error };

  const supabase = await createClient();

  // Rekening POS "wadah" (Mamaya) membukukan uang & shift ke rekening induknya (Semarang); rekening biasa = dirinya.
  const ledgerAccountId = await resolveLedgerAccountId(supabase, input.bankAccountId);

  // Mode shift: tempelkan shift berjalan + kasirnya (atau akun login bila insidentil). Null/null bila mati.
  const shiftCtx = await saleShiftContext(createShiftAdminClient(), ledgerAccountId, gate.userId);

  // 1. Load produk katalog yang direferensikan (validasi milik rekening
  //    + active + ambil harga resmi). Custom items dilewati.
  const catalogItems = input.items.filter(isCatalogItem);
  const productIds = [...new Set(catalogItems.map((i) => i.productId))];
  const productMap = new Map<
    string,
    {
      id: string;
      name: string;
      price: number | string;
      active: boolean;
      bank_account_id: string;
      is_open_price: boolean;
      requires_sugar_level: boolean;
      requires_ice_level: boolean;
      not_for_sale: boolean;
    }
  >();
  const variantMap = new Map<
    string,
    {
      id: string;
      product_id: string;
      name: string;
      price: number | string;
      active: boolean;
      requires_sugar_level: boolean;
      requires_ice_level: boolean;
    }
  >();
  const productHasVariants = new Map<string, boolean>();
  if (productIds.length > 0) {
    const { data: products, error: prodErr } = await supabase
      .from("pos_products")
      .select(
        "id, name, price, active, bank_account_id, is_open_price, requires_sugar_level, requires_ice_level, not_for_sale"
      )
      .in("id", productIds);
    if (prodErr) return { ok: false, error: prodErr.message };
    for (const p of products ?? []) productMap.set(p.id, p);
    for (const it of catalogItems) {
      const p = productMap.get(it.productId);
      if (!p) return { ok: false, error: "Produk tidak ditemukan" };
      if (p.bank_account_id !== input.bankAccountId)
        return { ok: false, error: "Produk tidak cocok dengan rekening" };
      if (!p.active) return { ok: false, error: `Produk "${p.name}" tidak aktif` };
      if (p.not_for_sale) return { ok: false, error: `Produk "${p.name}" tidak dijual di kasir` };
    }
    // Ambil semua varian aktif untuk produk-produk ini. Digunakan
    // untuk (a) deteksi "produk ini punya varian → wajib pilih" dan
    // (b) validasi variantId yang dikirim client.
    const { data: variants } = await supabase
      .from("pos_product_variants")
      .select("id, product_id, name, price, active, requires_sugar_level, requires_ice_level")
      .in("product_id", productIds)
      .eq("active", true);
    for (const v of variants ?? []) {
      variantMap.set(v.id, v);
      productHasVariants.set(v.product_id, true);
    }
    for (const it of catalogItems) {
      const hasVariants = productHasVariants.get(it.productId) ?? false;
      const p = productMap.get(it.productId)!;
      if (it.customPrice !== undefined) {
        // Dua jalur harga-manual:
        //  a) open-price → harga bebas (produk flagged is_open_price);
        //  b) DISKON pada produk katalog biasa (mis. menjelang expired).
        //     Harga wajib DI BAWAH harga normal — jalur ini tidak boleh
        //     dipakai menaikkan harga diam-diam. Baris tetap menunjuk
        //     produk katalog sehingga stok berkurang & opname tetap pas.
        if (hasVariants && !it.variantId)
          return { ok: false, error: `Produk "${p.name}" wajib pilih varian` };
        if (!hasVariants && it.variantId)
          return { ok: false, error: `Produk "${p.name}" tidak punya varian` };
        if (!p.is_open_price) {
          const v = it.variantId ? variantMap.get(it.variantId) : null;
          if (it.variantId && !v)
            return { ok: false, error: "Varian tidak ditemukan / tidak aktif" };
          const listPrice = Number(v ? v.price : p.price);
          if (!(Number(it.customPrice) < listPrice))
            return {
              ok: false,
              error: `Harga diskon "${p.name}" harus di bawah harga normal (${listPrice.toLocaleString("id-ID")})`,
            };
        }
      } else {
        if (hasVariants && !it.variantId)
          return { ok: false, error: `Produk "${p.name}" wajib pilih varian` };
        if (!hasVariants && it.variantId)
          return { ok: false, error: `Produk "${p.name}" tidak punya varian` };
        if (p.is_open_price)
          return {
            ok: false,
            error: `Produk "${p.name}" wajib input harga (open price)`,
          };
      }
      if (it.variantId) {
        const v = variantMap.get(it.variantId);
        if (!v) return { ok: false, error: "Varian tidak ditemukan / tidak aktif" };
        if (v.product_id !== it.productId)
          return { ok: false, error: "Varian tidak cocok dengan produk" };
      }
      // Tingkat gula: unit yang dijual adalah varian (kalau produknya
      // punya varian), selain itu produknya sendiri. Server tetap
      // otoritatif — client tidak dipercaya, sama seperti harga.
      const sugarUnit = it.variantId ? variantMap.get(it.variantId)! : p;
      const unitLabel = it.variantId
        ? `${p.name} — ${variantMap.get(it.variantId)!.name}`
        : p.name;
      // Alur open-price punya dialog sendiri yang tidak menanyakan gula.
      // Kalau flag-nya kebetulan menyala di produk open-price, jangan
      // memblokir penjualan (kasir jadi buntu) — cukup tidak dicatat.
      // Baris DISKON bukan open-price: ia tetap baris katalog biasa
      // (gula ikut di cart key), jadi aturan gula tetap berlaku.
      const isOpenPriceLine = it.customPrice !== undefined && p.is_open_price;
      if (sugarUnit.requires_sugar_level && !isOpenPriceLine) {
        if (!isSugarLevel(it.sugarLevel))
          return {
            ok: false,
            error: `Minuman "${unitLabel}" wajib pilih tingkat gula`,
          };
      }
      if (sugarUnit.requires_ice_level && !isOpenPriceLine) {
        if (!isIceLevel(it.iceLevel))
          return {
            ok: false,
            error: `Minuman "${unitLabel}" wajib pilih tingkat es`,
          };
      }
      // Sengaja TIDAK menolak kalau tingkat gula dikirim untuk unit yang
      // flag-nya mati: admin bisa mematikan flag saat keranjang kasir
      // sudah terisi, dan menolak di situ membuat kasir buntu (prop
      // produk di client sudah basi, jadi retry akan gagal terus sampai
      // halaman di-refresh). Nilainya tetap dicatat — lebih informatif
      // daripada menggagalkan transaksi yang sah. Nilai ngawur sudah
      // disaring `isSugarLevel` saat resolve + check constraint DB.
    }
  }

  // 1b. Ready cake: harga + SKU stok dari server; kue harus masih ready dan milik cabang ini.
  const readyDb = createAdminClient<Database>(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!
  );
  const readyById = new Map<string, ReadyCakeForSale>();
  for (const it of input.items) {
    if (!isReadyCakeItem(it)) continue;
    if (readyById.has(it.readyCakeOrderId))
      return { ok: false, error: "Kue yang sama masuk keranjang dua kali" };
    const res = await resolveReadyCakeForSale(readyDb, it.readyCakeOrderId, input.bankAccountId);
    if (!res.ok) return { ok: false, error: res.error };
    if (it.listPrice !== undefined && it.listPrice !== res.cake.priceIdr)
      return {
        ok: false,
        error: `Harga "${res.cake.name}" sudah berubah jadi Rp ${res.cake.priceIdr.toLocaleString("id-ID")}. Hapus dari keranjang, muat ulang halaman, lalu pilih lagi`,
      };
    if (it.customPrice !== undefined) {
      const priceErr = readyCakePriceError(res.cake.name, res.cake.priceIdr, it.customPrice);
      if (priceErr) return { ok: false, error: priceErr };
    }
    readyById.set(it.readyCakeOrderId, res.cake);
  }

  // 2. Hitung total server-side. Catalog items pakai harga DB (varian
  //    kalau ada), custom items pakai harga dari input.
  //    Ready cake TIDAK masuk `total`: nilainya omset Custom Cake (dibukukan sebagai pembayaran pesanan kuenya, lihat
  //    ready-cake-sale-payment.ts), bukan omset POS, dan tidak kena diskon kampanye.
  let total = 0;
  let readyCakeTotal = 0;
  const itemsResolved = input.items.map((it) => {
    if (isReadyCakeItem(it)) {
      const cake = readyById.get(it.readyCakeOrderId)!;
      const price = it.customPrice ?? cake.priceIdr;
      readyCakeTotal += price;
      return {
        productId: cake.productId as string | null,
        productName: cake.productName + " — " + cake.name,
        variantId: cake.variantId,
        variantName: cake.variantName,
        sugarLevel: null,
        iceLevel: null,
        unitPrice: price,
        originalUnitPrice: it.customPrice !== undefined ? cake.priceIdr : null,
        qty: 1,
        subtotal: price,
        readyCakeOrderId: cake.orderId as string | null,
        readyCakeName: cake.name as string | null,
        readyCakeLegacy: cake.legacy,
      };
    }
    if (isCatalogItem(it)) {
      const p = productMap.get(it.productId)!;
      const v = it.variantId ? variantMap.get(it.variantId)! : null;
      const listPrice = Number(v ? v.price : p.price);
      const unitPrice =
        it.customPrice !== undefined ? Number(it.customPrice) : listPrice;
      // Baris diskon (bukan open-price) menyimpan harga normalnya supaya
      // nilai diskon tetap terlacak di laporan.
      const isDiscounted = it.customPrice !== undefined && !p.is_open_price;
      const subtotal = unitPrice * it.qty;
      total += subtotal;
      return {
        productId: it.productId as string | null,
        productName: p.name,
        variantId: v?.id ?? null,
        variantName: v?.name ?? null,
        sugarLevel: isSugarLevel(it.sugarLevel) ? it.sugarLevel : null,
        iceLevel: isIceLevel(it.iceLevel) ? it.iceLevel : null,
        unitPrice,
        originalUnitPrice: isDiscounted ? listPrice : null,
        qty: it.qty,
        subtotal,
        readyCakeOrderId: null as string | null,
        readyCakeName: null as string | null,
        readyCakeLegacy: false,
      };
    }
    const c = it as CustomItemInput;
    const unitPrice = c.customPrice;
    const subtotal = unitPrice * c.qty;
    total += subtotal;
    return {
      productId: null,
      productName: c.customName.trim(),
      variantId: null,
      variantName: null,
      sugarLevel: null,
      iceLevel: null,
      unitPrice,
      originalUnitPrice: null,
      qty: c.qty,
      subtotal,
      readyCakeOrderId: null as string | null,
      readyCakeName: null as string | null,
      readyCakeLegacy: false,
    };
  });
  // `< 0` bukan `<= 0`: tiap unitPrice sudah divalidasi >= 0 di atas,
  // jadi total (jumlah subtotal non-negatif) SECARA MATEMATIS tidak
  // pernah bisa negatif — baris ini murni jaring pengaman kalkulasi,
  // bukan aturan bisnis. Menolak total===0 dulu menutup jalan cart yang
  // isinya 100% diskon (mis. preset "Gratis" di DiscountDialog) sama
  // sekali tidak bisa checkout — padahal stoknya tetap harus berkurang
  // dan transaksinya tetap perlu tercatat di Riwayat.
  if (total < 0) return { ok: false, error: "Total tidak valid" };
  const grossTotal = total;

  // 3. Ambil default_branch rekening (untuk tag branch di cashflow tx).
  const { data: account, error: accErr } = await supabase
    .from("bank_accounts")
    .select("default_branch")
    .eq("id", input.bankAccountId)
    .single();
  if (accErr || !account) return { ok: false, error: "Rekening tidak ditemukan" };
  if (isShopee && account.default_branch !== "Pare" && account.default_branch !== "Semarang")
    return { ok: false, error: "Penjualan Shopee hanya untuk POS Pare dan Semarang" };
  if (isTransfer && account.default_branch !== "Mamaya")
    return { ok: false, error: "Pembayaran transfer hanya untuk POS Mamaya" };

  // 4. Tanggal / jam di Asia/Jakarta — toISOString akan salah-hari
  //    untuk jam 00:00–07:00 WIB (mundur ke UTC hari sebelumnya).
  const now = new Date();
  const saleDate = jakartaDateString(now);
  const hhmm = jakartaHHMM(now);

  // 4b. Resolve diskon yang berlaku untuk rekening + tanggal sale.
  //     Kalau ada, hitung final post-diskon — `total` di-overwrite ke
  //     final supaya semua downstream (pos_sales.total, cashflow.credit,
  //     description) konsisten.
  //     Promo harga-per-item hanya melihat baris katalog tanpa diskon manual (bukan custom/ready cake).
  // Kebijakan hanya-voucher: Matcha Strawberry / Black Forest hanya lewat voucher soft opening, bukan harga normal.
  const voucherOnlyErr = input.voucherLockOff || isShopee
    ? null
    : await checkVoucherOnly(
        input.bankAccountId,
        itemsResolved.filter((it) => !it.readyCakeOrderId).map((it) => ({ productId: it.productId, productName: it.productName, qty: it.qty })),
        input.promoVouchers ?? 0,
        input.disabledCampaignIds,
        now
      );
  if (voucherOnlyErr) return { ok: false, error: voucherOnlyErr };
  // Nota voucher tak boleh dicampur produk lain (antrean voucher dipisah dari antrean reguler).
  const voucherMixedErr = input.voucherLockOff || isShopee
    ? null
    : await checkVoucherMixed(
        input.bankAccountId,
        itemsResolved.map((it) => ({ productId: it.productId, qty: it.qty })),
        input.promoVouchers ?? 0,
        now
      );
  if (voucherMixedErr) return { ok: false, error: voucherMixedErr };
  const promoLines = itemsResolved
    .filter((it) => it.productId && !it.readyCakeOrderId && it.originalUnitPrice == null)
    .map((it) => ({ productId: it.productId, unitPrice: it.unitPrice, qty: it.qty }));
  // Promo toko tidak berlaku untuk pesanan Shopee.
  const resolved = isShopee ? null : await resolveSaleDiscount(
    input.bankAccountId,
    grossTotal,
    input.campaignId ?? null,
    now,
    promoLines,
    input.disabledCampaignIds,
    input.promoVouchers ?? 0,
    input.promoPeople ?? 1
  );
  const campaign = resolved?.campaign ?? null;
  let discountAmount = 0;
  if (resolved) {
    total = resolved.finalTotal;
    discountAmount = resolved.discountAmount;
  }
  // period_year/period_month mengikuti zona Jakarta juga.
  const [periodYearStr, periodMonthStr] = saleDate.split("-");
  const periodYear = Number(periodYearStr);
  const periodMonth = Number(periodMonthStr);

  // 5. Insert pos_sales dulu (cashflow_transaction_id null sementara).
  //    Urutan ini menghindari row cashflow_transactions yatim kalau
  //    penulisan items/sale gagal di tengah jalan.
  //
  //    Untuk paymentMethod='pending' (pesanan), tidak ada cashflow
  //    event sampai admin/kasir settle pesanan tsb. Sale tetap
  //    di-insert dengan payment_status='pending' + pending_at=now
  //    supaya stok tetap berkurang (item rows aggregate).
  const isPesanan = input.paymentMethod === "pending";
  const nowIso = now.toISOString();
  const { data: sale, error: saleErr } = await supabase
    .from("pos_sales")
    .insert({
      bank_account_id: input.bankAccountId,
      cashflow_transaction_id: null,
      sale_date: saleDate,
      payment_method: input.paymentMethod,
      qris_verification:
        input.paymentMethod === "qris" ? input.qrisVerification ?? null : null,
      total,
      gross_total: grossTotal,
      ready_cake_total: readyCakeTotal,
      discount_amount: discountAmount,
      discount_campaign_id: campaign?.id ?? null,
      promo_voucher_count: resolved?.vouchersUsed ?? 0,
      created_by: gate.userId,
      shift_id: shiftCtx.shiftId,
      cashier_id: shiftCtx.cashierId,
      customer_name: input.customerName.trim(),
      fulfillment_type: input.fulfillmentType,
      payment_status: isPesanan ? "pending" : "paid",
      pending_at: isPesanan ? nowIso : null,
      settled_at: isPesanan ? null : nowIso,
      settled_via: isPesanan ? null : input.paymentMethod,
      settled_by: isPesanan ? null : gate.userId,
    } as never)
    .select("id")
    .single();
  if (saleErr || !sale)
    return { ok: false, error: saleErr?.message ?? "Gagal menyimpan sale" };

  // 6. Insert pos_sale_items (snapshot).
  //    Per-item fulfillment override: kalau key cart match di
  //    `itemFulfillmentOverrides` DAN beda dengan transaction-level
  //    `fulfillmentType`, simpan override-nya. Selain itu null —
  //    UI render fallback ke transaction-level.
  const overrides = input.itemFulfillmentOverrides ?? {};
  // Rebuild per-row cartKey mengikuti pola di POSClient
  // (catalog: "p:<id>[|v:<variantId>][|s:<sugarLevel>]"; custom item
  // tidak punya key stabil di server karena localId hanya hidup di
  // client — kasir yang override custom item harus konsisten via
  // index pemetaan, tapi untuk MVP custom items tidak men-support
  // per-item override → di-skip).
  // PENTING: segmen `|s:` dan `|i:` harus ikut, karena satu minuman dengan gula
  // berbeda adalah dua baris cart terpisah — kalau dilewatkan, override
  // dine-in/take-away akan nyangkut ke baris yang salah.
  const { error: itemsErr } = await supabase.from("pos_sale_items").insert(
    itemsResolved.map((it) => {
      let cartKey: string | null = null;
      if (it.productId) {
        cartKey = `p:${it.productId}`;
        if (it.variantId) cartKey += `|v:${it.variantId}`;
        if (it.sugarLevel) cartKey += `|s:${it.sugarLevel}`;
        if (it.iceLevel) cartKey += `|i:${it.iceLevel}`;
      }
      const overrideValue = cartKey ? overrides[cartKey] : undefined;
      const fulfillment =
        overrideValue && overrideValue !== input.fulfillmentType
          ? overrideValue
          : null;
      return {
        sale_id: sale.id,
        product_id: it.productId,
        product_name: it.productName,
        variant_id: it.variantId,
        variant_name: it.variantName,
        sugar_level: it.sugarLevel,
        ice_level: it.iceLevel,
        unit_price: it.unitPrice,
        original_unit_price: it.originalUnitPrice,
        qty: it.qty,
        subtotal: it.subtotal,
        fulfillment_type: fulfillment,
        ready_cake_order_id: it.readyCakeOrderId,
      };
    }) as never
  );
  if (itemsErr) {
    await supabase.from("pos_sales").delete().eq("id", sale.id);
    return { ok: false, error: itemsErr.message };
  }

  // 6b. Klaim tiap ready cake untuk sale ini (atomik; yang kalah balapan gagal dan semuanya dibatalkan).
  for (const it of itemsResolved) {
    if (!it.readyCakeOrderId) continue;
    if (!(await claimReadyCakeForSale(readyDb, it.readyCakeOrderId, sale.id, it.originalUnitPrice != null ? it.unitPrice : null))) {
      await releaseReadyCakesForSale(readyDb, sale.id);
      await supabase.from("pos_sale_items").delete().eq("sale_id", sale.id);
      await supabase.from("pos_sales").delete().eq("id", sale.id);
      return { ok: false, error: '"' + (it.readyCakeName ?? "Ready cake") + '" baru saja terjual atau tidak tersedia lagi' };
    }
    if (it.readyCakeLegacy) await recordReadyCakeLegacyIntake(readyDb, it.readyCakeOrderId);
  }

  // Untuk pesanan, lewati cashflow insert. Sale baru di-link ke
  // cashflow_transactions saat settle (via settlePesanan).
  // Uang yang harus diterima kasir = bagian POS + ready cake (yang dibukukan terpisah sebagai omset kue).
  const payable = total + readyCakeTotal;
  // Shopee juga berhenti di sini: lunas di aplikasi Shopee, tidak ada uang di kasir.
  if (isPesanan || isShopee || isTransfer) {
    revalidatePath("/pos", "layout");
    revalidatePath("/pos/pesanan", "layout");
    return {
      ok: true,
      data: { saleId: sale.id, total: payable, branch: account.default_branch ?? null },
    };
  }

  // 7. Find-or-create monthly statement.
  const { data: existingStmt } = await supabase
    .from("cashflow_statements")
    .select("id")
    .eq("bank_account_id", ledgerAccountId)
    .eq("period_year", periodYear)
    .eq("period_month", periodMonth)
    .maybeSingle();

  let statementId: string;
  if (existingStmt) {
    statementId = existingStmt.id;
  } else {
    const { data: newStmt, error: newErr } = await supabase
      .from("cashflow_statements")
      .insert({
        bank_account_id: ledgerAccountId,
        period_month: periodMonth,
        period_year: periodYear,
        opening_balance: 0,
        closing_balance: 0,
        status: "draft",
        created_by: gate.userId,
      })
      .select("id")
      .single();
    if (newErr || !newStmt) {
      await releaseReadyCakesForSale(readyDb, sale.id);
      await supabase.from("pos_sale_items").delete().eq("sale_id", sale.id);
      await supabase.from("pos_sales").delete().eq("id", sale.id);
      return { ok: false, error: newErr?.message ?? "Gagal membuat statement" };
    }
    statementId = newStmt.id;
  }

  // 8. sort_order = max + 1 dalam statement.
  const { data: maxRow } = await supabase
    .from("cashflow_transactions")
    .select("sort_order")
    .eq("statement_id", statementId)
    .order("sort_order", { ascending: false })
    .limit(1)
    .maybeSingle();
  const nextSortOrder = (maxRow?.sort_order ?? -1) + 1;

  // 9. Bangun description "POS Cash [Nama]: 2x Cake A, 1x Custom Item (custom)".
  const methodLabel = input.paymentMethod === "cash" ? "Cash" : "QRIS";
  const readyCakeLines = itemsResolved.filter((it) => it.readyCakeOrderId);
  const itemsLabel = [
    ...itemsResolved
    .filter((it) => !it.readyCakeOrderId)
    .map((it) => {
      if (it.productId === null) return `${it.qty}x ${it.productName} (custom)`;
      const name = it.variantName
        ? `${it.productName} ${it.variantName}`
        : it.productName;
      // Tandai baris berdiskon supaya mutasi kas tetap bisa dibaca tanpa
      // membuka detail sale.
      const tag = it.originalUnitPrice != null ? " (diskon)" : "";
      return `${it.qty}x ${name}${tag}`;
    }),
    ...(readyCakeLines.length > 0 ? [`${readyCakeLines.length} ready cake (omset kue)`] : []),
  ].join(", ");
  const discountTag = campaign && discountAmount > 0
    ? ` (diskon ${describeDiscount(campaign)} ${campaign.name} −Rp ${discountAmount.toLocaleString("id-ID")})`
    : "";
  const customerTag = input.customerName.trim()
    ? ` [${input.customerName.trim()}]`
    : "";
  const description = `POS ${methodLabel}${customerTag}${discountTag}: ${itemsLabel}`;

  // 10. Insert cashflow_transactions (credit).
  const { data: tx, error: txErr } = await supabase
    .from("cashflow_transactions")
    .insert({
      statement_id: statementId,
      transaction_date: saleDate,
      transaction_time: hhmm,
      description,
      debit: 0,
      credit: total,
      running_balance: null,
      category:
        input.paymentMethod === "qris"
          ? POS_QRIS_CATEGORY
          : POS_CASH_CATEGORY,
      // Ambil cabang dari rekening apa adanya (Pare/Semarang/…); jangan
      // hardcode "Pare" — itu akan salah-tag transaksi cabang lain.
      branch: account.default_branch ?? null,
      sort_order: nextSortOrder,
    })
    .select("id")
    .single();
  if (txErr || !tx) {
    await releaseReadyCakesForSale(readyDb, sale.id);
    await supabase.from("pos_sale_items").delete().eq("sale_id", sale.id);
    await supabase.from("pos_sales").delete().eq("id", sale.id);
    return { ok: false, error: txErr?.message ?? "Gagal membuat transaksi" };
  }

  // 11. Link sale ke tx. WAJIB pakai admin client — RLS pos_sales
  //     update di migration 034 hanya lolos untuk admin, sedangkan
  //     createPosSale dipanggil kasir pos_only. Tanpa service role,
  //     update diam-diam ter-block (0 rows affected, no error), sale
  //     ditinggalkan tanpa FK → bukti QRIS tidak bisa di-attach nanti.
  const adminDb = createAdminClient<Database>(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!
  );
  const { error: linkErr } = await adminDb
    .from("pos_sales")
    .update({ cashflow_transaction_id: tx.id })
    .eq("id", sale.id);
  if (linkErr) {
    // Best-effort rollback semua; kalau ini pun gagal, sale tetap ada
    // tapi tanpa FK ke tx (kolom nullable).
    await supabase.from("cashflow_transactions").delete().eq("id", tx.id);
    await releaseReadyCakesForSale(readyDb, sale.id);
    await supabase.from("pos_sale_items").delete().eq("sale_id", sale.id);
    await supabase.from("pos_sales").delete().eq("id", sale.id);
    return { ok: false, error: linkErr.message };
  }

  // 12. Ready cake: bukukan sebagai pembayaran pesanan kuenya (omset kue + status lunas kanban); tunai juga ke kas cabang.
  //     Semua-atau-tidak: bila gagal, seluruh penjualan dibatalkan supaya uang tidak tercatat setengah.
  if (readyCakeLines.length > 0) {
    const paid = await recordReadyCakeSalePayments(readyDb, supabase, {
      saleId: sale.id,
      method: input.paymentMethod === "cash" ? "cash" : "qris",
      bankAccountId: ledgerAccountId,
      branchLabel: account.default_branch ?? "",
      userId: gate.userId,
      lines: readyCakeLines.map((it) => ({
        orderId: it.readyCakeOrderId as string,
        customerName: it.readyCakeName ?? "Ready cake",
        amountIdr: it.subtotal,
      })),
    });
    if (!paid.ok) {
      await supabase.from("cashflow_transactions").delete().eq("id", tx.id);
      await releaseReadyCakesForSale(readyDb, sale.id);
      await supabase.from("pos_sale_items").delete().eq("sale_id", sale.id);
      await supabase.from("pos_sales").delete().eq("id", sale.id);
      return { ok: false, error: paid.error };
    }
  }

  revalidatePath("/pos", "layout");
  revalidatePath("/admin/finance", "layout");
  revalidatePath("/admin/cake-orders");
  return {
    ok: true,
    data: { saleId: sale.id, total: payable, branch: account.default_branch ?? null },
  };
}

// ─────────────────────────────────────────────────────────────────────
//  Riwayat
// ─────────────────────────────────────────────────────────────────────

/**
 * Hitung total sale (semua, termasuk voided) untuk rekening POS —
 * dipakai untuk pagination footer di /pos/riwayat.
 */
export async function countPosSales(bankAccountId: string): Promise<number> {
  const supabase = await createClient();
  const { count } = await supabase
    .from("pos_sales")
    .select("id", { count: "exact", head: true })
    .eq("bank_account_id", bankAccountId);
  return count ?? 0;
}

/**
 * Daftar tanggal unik yang punya minimal 1 sale, urutan terbaru →
 * terlama. Dipakai untuk navigasi per-hari di /pos/riwayat (tiap
 * halaman = 1 hari). Paginasi 1000-row PostgREST cap.
 */
export async function listPosSaleDates(
  bankAccountId: string
): Promise<string[]> {
  const supabase = await createClient();
  const dates = new Set<string>();
  const PAGE = 1000;
  let from = 0;
  while (true) {
    const { data, error } = await supabase
      .from("pos_sales")
      .select("sale_date")
      .eq("bank_account_id", bankAccountId)
      .order("sale_date", { ascending: false })
      .range(from, from + PAGE - 1);
    if (error) return [];
    const batch = data ?? [];
    for (const r of batch) dates.add(r.sale_date);
    if (batch.length < PAGE) break;
    from += PAGE;
  }
  return [...dates].sort().reverse();
}

/**
 * Riwayat sale untuk rekening POS, default 50 terakhir. Dipakai di
 * /pos/riwayat — RLS sudah membatasi ke admin + assignee.
 *
 * Paging: kalau `offset` di-set + limit number, ambil window
 * `[offset, offset+limit)`. Limit=null tetap supported untuk export
 * full history (insights, dll).
 */
const POS_SALE_LIST_COLUMNS =
  "id, sale_date, sale_time, payment_method, total, gross_total, ready_cake_total, discount_amount, voided_at, void_reason, voided_by_name, cashflow_transaction_id, customer_name, fulfillment_type, payment_status, settled_via, settled_at, created_by, cashier_id, qris_verification" as const;

export async function listRecentPosSales(
  bankAccountId: string,
  limit: number | null = 50,
  offset: number = 0,
  /** Kalau di-set, filter ke sale_date tepat (YYYY-MM-DD WIB). Limit
   *  diabaikan — semua sale di hari itu dikembalikan. */
  saleDate: string | null = null
): Promise<PosSaleSummary[]> {
  // Defense-in-depth (audit 2026-07): RLS sudah membatasi baris pos_sales,
  // tapi gate eksplisit menolak caller non-assignee sebelum query — juga
  // melindungi lookup attachment_path via service-role di bawah.
  const listGate = await requireAdminOrPosAssignee(bankAccountId);
  if (!listGate.ok) return [];
  const supabase = await createClient();
  // Dua query terpisah — embed `pos_sale_items(...)` tidak visible di
  // generated types (Relationships kosong di hand-written types.ts).
  // Dua round-trip tapi jauh lebih sederhana dari menambah typed
  // relationship entries.
  // limit=null → ambil seluruh transaksi (paginasi 1000-row PostgREST cap).
  type SaleRow = {
    id: string;
    sale_date: string;
    sale_time: string | null;
    payment_method: string;
    total: number;
    gross_total: number | null;
    ready_cake_total: number | null;
    discount_amount: number | null;
    voided_at: string | null;
    void_reason: string | null;
    voided_by_name: string | null;
    cashflow_transaction_id: string | null;
    customer_name: string | null;
    fulfillment_type: FulfillmentType | null;
    payment_status: "paid" | "pending";
    settled_via: SettleVia | null;
    settled_at: string | null;
    created_by: string | null;
    cashier_id: string | null;
    qris_verification: "audio" | "photo" | null;
  };
  let sales: SaleRow[] = [];
  if (saleDate) {
    const PAGE = 1000;
    let from = 0;
    while (true) {
      const { data, error } = await supabase
        .from("pos_sales")
        .select(
          POS_SALE_LIST_COLUMNS
        )
        .eq("bank_account_id", bankAccountId)
        .eq("sale_date", saleDate)
        .order("sale_time", { ascending: false })
        .range(from, from + PAGE - 1);
      if (error) return [];
      const batch = (data ?? []) as unknown as SaleRow[];
      sales.push(...batch);
      if (batch.length < PAGE) break;
      from += PAGE;
    }
  } else if (limit === null) {
    const PAGE = 1000;
    let from = 0;
    while (true) {
      const { data, error } = await supabase
        .from("pos_sales")
        .select(
          POS_SALE_LIST_COLUMNS
        )
        .eq("bank_account_id", bankAccountId)
        .order("sale_date", { ascending: false })
        .order("sale_time", { ascending: false })
        .range(from, from + PAGE - 1);
      if (error) return [];
      const batch = (data ?? []) as unknown as SaleRow[];
      sales.push(...batch);
      if (batch.length < PAGE) break;
      from += PAGE;
    }
  } else {
    const { data, error } = await supabase
      .from("pos_sales")
      .select(
        POS_SALE_LIST_COLUMNS
      )
      .eq("bank_account_id", bankAccountId)
      .order("sale_date", { ascending: false })
      .order("sale_time", { ascending: false })
      .range(offset, offset + limit - 1);
    if (error) return [];
    sales = (data ?? []) as unknown as SaleRow[];
  }
  if (sales.length === 0) return [];

  const saleIds = sales.map((s) => s.id);
  // Nama kasir pembuat sale (service role: kasir pos_only tak bisa membaca profil orang lain;
  // hanya nama & nickname yang diambil, dan sale-nya sudah lolos gate rekening di atas).
  const cashierByUser = new Map<string, string | null>();
  const creatorIds = Array.from(
    new Set(
      sales
        .map((s) => s.cashier_id ?? s.created_by)
        .filter((v): v is string => !!v)
    )
  );
  if (creatorIds.length > 0) {
    try {
      const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
      const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
      if (url && key) {
        const admin = createAdminClient<Database>(url, key);
        const { data: profs } = await admin
          .from("profiles")
          .select("id, full_name, nickname")
          .in("id", creatorIds);
        for (const p of profs ?? [])
          cashierByUser.set(p.id, cashierDisplayName(p.nickname, p.full_name));
      }
    } catch {
      // Nama kasir hanya pelengkap cetak ulang — riwayat tetap tampil tanpanya.
    }
  }
  // Ambil attachment_path ledger hanya untuk QRIS — cash tidak wajib
  // bukti. Query terpisah (bukan embed) karena types.ts hand-written
  // tidak expose relationship; tetap satu round-trip dengan `.in(...)`.
  const qrisTxIds = sales
    .filter((s) => s.payment_method === "qris" && s.cashflow_transaction_id)
    .map((s) => s.cashflow_transaction_id as string);
  const uploadedTxIds = new Set<string>();
  // Untuk sale orphan (QRIS tapi cashflow_transaction_id null), kita
  // fuzzy-match by (date + HH:mm WIB) → key "YYYY-MM-DD|HH:mm".
  // Set berisi key yang kita tahu ada tx dengan attachment_path.
  const uploadedOrphanKeys = new Set<string>();
  const orphanQrisSales = sales.filter(
    (s) => s.payment_method === "qris" && !s.cashflow_transaction_id
  );
  // Admin client: RLS `cashflow_transactions_admin_or_assignee_select`
  // hanya lolos untuk scope='full', sedangkan kasir pos_only tidak
  // lulus. Karena kita sudah scope ke sale milik bankAccountId yang
  // valid (gate dipanggil di page level), aman baca attachment_path
  // via service role — hanya satu kolom, tidak bocor data lain.
  // Dibungkus try/catch supaya kegagalan lookup bukti (env missing,
  // network) tidak membuat riwayat page crash — daftar sale tetap
  // tampil, badge bukti fallback ke false.
  try {
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (url && key && (qrisTxIds.length > 0 || orphanQrisSales.length > 0)) {
      const admin = createAdminClient<Database>(url, key);
      if (qrisTxIds.length > 0) {
        const { data: txs } = await admin
          .from("cashflow_transactions")
          .select("id, attachment_path")
          .in("id", qrisTxIds);
        for (const t of txs ?? []) {
          if (t.attachment_path) uploadedTxIds.add(t.id);
        }
      }
      if (orphanQrisSales.length > 0) {
        // Ambil statement_ids rekening ini sekali, lalu query tx di
        // rentang tanggal sale orphan untuk cari match by HH:mm.
        const { data: stmts } = await admin
          .from("cashflow_statements")
          .select("id")
          .eq("bank_account_id", bankAccountId);
        const stmtIds = (stmts ?? []).map((s) => s.id);
        const orphanDates = Array.from(
          new Set(orphanQrisSales.map((s) => s.sale_date))
        );
        if (stmtIds.length > 0 && orphanDates.length > 0) {
          const { data: txs } = await admin
            .from("cashflow_transactions")
            .select("transaction_date, transaction_time, attachment_path")
            .in("statement_id", stmtIds)
            .in("transaction_date", orphanDates);
          for (const t of txs ?? []) {
            if (!t.attachment_path || !t.transaction_time) continue;
            uploadedOrphanKeys.add(
              `${t.transaction_date}|${t.transaction_time}`
            );
          }
        }
      }
    }
  } catch (e) {
    console.error("[listRecentPosSales] attachment lookup failed", e);
  }
  // Chunk `.in("sale_id", ...)` per 200 (PostgREST URL cap) lalu
  // fetch paralel — lebih cepat dari serial saat history besar.
  const ITEM_CHUNK = 200;
  type ItemRow = {
    sale_id: string;
    product_name: string;
    variant_name: string | null;
    sugar_level: string | null;
    ice_level: string | null;
    qty: number;
    unit_price: number;
    subtotal: number;
  };
  const slices: string[][] = [];
  for (let i = 0; i < saleIds.length; i += ITEM_CHUNK) {
    slices.push(saleIds.slice(i, i + ITEM_CHUNK));
  }
  const itemBatches = await Promise.all(
    slices.map((slice) =>
      supabase
        .from("pos_sale_items")
        .select(
          "sale_id, product_name, variant_name, sugar_level, ice_level, qty, unit_price, subtotal"
        )
        .in("sale_id", slice)
    )
  );
  const items: ItemRow[] = itemBatches.flatMap(
    (b) => (b.data ?? []) as ItemRow[]
  );

  const itemsBySale = new Map<string, PosSaleSummary["items"]>();
  for (const it of items) {
    const arr = itemsBySale.get(it.sale_id) ?? [];
    arr.push({
      productName: it.product_name,
      variantName: it.variant_name,
      sugarLevel: isSugarLevel(it.sugar_level) ? it.sugar_level : null,
      iceLevel: isIceLevel(it.ice_level) ? it.ice_level : null,
      qty: it.qty,
      unitPrice: Number(it.unit_price),
      subtotal: Number(it.subtotal),
    });
    itemsBySale.set(it.sale_id, arr);
  }

  return sales.map((s) => ({
    id: s.id,
    saleDate: s.sale_date,
    saleTime: s.sale_time ?? "",
    paymentMethod: s.payment_method as PosSaleSummary["paymentMethod"],
    customerName: s.customer_name,
    fulfillmentType: s.fulfillment_type,
    paymentStatus: s.payment_status,
    settledVia: s.settled_via,
    settledAt: s.settled_at,
    // Yang diterima kasir: bagian POS + ready cake (omset kue dibukukan terpisah, tapi uangnya satu transaksi).
    total: Number(s.total) + Number(s.ready_cake_total ?? 0),
    grossTotal: s.gross_total != null ? Number(s.gross_total) + Number(s.ready_cake_total ?? 0) : null,
    discountAmount: s.discount_amount != null ? Number(s.discount_amount) : 0,
    voidedAt: s.voided_at,
    voidReason: s.void_reason,
    voidedByName: s.voided_by_name,
    cashierName:
      s.cashier_id ?? s.created_by
        ? cashierByUser.get((s.cashier_id ?? s.created_by) as string) ?? null
        : null,
    cashierIsShift: !!s.cashier_id,
    // Untuk QRIS selalu return boolean (true/false) supaya badge muncul
    // di UI — termasuk sale lama yang mungkin tidak punya
    // cashflow_transaction_id (data pre-link). Null khusus untuk cash
    // karena bukti tidak wajib. Kasir tetap bisa upload lewat dialog;
    // attach action akan resolve cashflow tx dari sale.
    receiptUploaded:
      s.payment_method === "qris"
        ? s.cashflow_transaction_id
          ? uploadedTxIds.has(s.cashflow_transaction_id)
          : // Orphan sale — match by (date + HH:mm WIB). Fallback ke
            // false kalau sale_time kosong atau lookup env tidak set.
            s.sale_time
            ? uploadedOrphanKeys.has(
                `${s.sale_date}|${jakartaHHMM(new Date(s.sale_time))}`
              )
            : false
        : null,
    qrisVerification: s.payment_method === "qris" ? s.qris_verification ?? null : null,
    items: itemsBySale.get(s.id) ?? [],
  }));
}

/**
 * Cari rekening POS-enabled yang user aktif (admin ATAU assignee).
 * Dipakai entry page /pos untuk auto-route ke rekening yang tepat.
 * Return null kalau user tidak punya akses ke rekening POS manapun.
 */
export async function findPosAccountForCurrentUser(): Promise<
  { id: string; accountName: string; branch: string | null } | null
> {
  const user = await getCurrentUser();
  if (!user) return null;
  const supabase = await createClient();
  // RLS sudah scope ke admin + assignee — jadi aman SELECT apa adanya.
  const { data, error } = await supabase
    .from("bank_accounts")
    .select("id, account_name, default_branch")
    .eq("pos_enabled", true)
    .eq("is_active", true)
    .order("created_at", { ascending: true })
    .limit(1);
  if (error || !data || data.length === 0) return null;
  return {
    id: data[0].id,
    accountName: data[0].account_name,
    branch: data[0].default_branch ?? null,
  };
}

/** Rekening POS yang di-resolve dari cabang. `ledgerAccountId` ≠ null = rekening "wadah" (Mamaya): uang & shift
 *  dibukukan ke rekening itu (Semarang), bukan ke rekening ini. Pakai `ledgerAccountId ?? id` untuk gerbang shift. */
async function ledgerName(id: string | null): Promise<string | null> {
  if (!id) return null;
  const { data } = await createAdminClient<Database>(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!
  )
    .from("bank_accounts")
    .select("account_name")
    .eq("id", id)
    .maybeSingle();
  return data?.account_name ?? null;
}

export type PosAccountRef = {
  id: string;
  accountName: string;
  branch: string | null;
  ledgerAccountId: string | null;
  /** Nama rekening induk (label UI shift: shift Mamaya = shift Semarang). */
  ledgerAccountName: string | null;
};

/**
 * Cari rekening POS Haengbocake untuk cabang tertentu (Pare / Semarang / Mamaya).
 * Dipakai route per-cabang `/pospare` & `/possemarang`. RLS tetap scope ke
 * rekening yang boleh dilihat user, jadi kasir cabang lain → null → page
 * redirect. Dipilih by (business_unit + default_branch) supaya deterministik
 * walau user punya akses beberapa rekening POS.
 */
export async function findPosAccount(
  branch: string
): Promise<PosAccountRef | null> {
  const user = await getCurrentUser();
  if (!user) return null;
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("bank_accounts")
    .select("id, account_name, default_branch, ledger_account_id")
    .eq("business_unit", "Haengbocake")
    .eq("default_branch", branch)
    .eq("pos_enabled", true)
    .eq("is_active", true)
    .order("created_at", { ascending: true })
    .limit(1);
  if (error || !data || data.length === 0) return null;
  return {
    id: data[0].id,
    accountName: data[0].account_name,
    branch: data[0].default_branch ?? null,
    ledgerAccountId: data[0].ledger_account_id ?? null,
    ledgerAccountName: await ledgerName(data[0].ledger_account_id),
  };
}

/**
 * Sama seperti `findPosAccount`, tapi service-role — dipakai HANYA oleh
 * halaman Insights. `bank_accounts` SELECT via RLS sesi cuma lolos utk
 * scope 'full'/'pos_only' (is_admin_or_pos_assignee, migrasi 035), jadi
 * assignee 'insights_only' akan selalu dapat null lewat `findPosAccount`
 * biasa. Aman: cuma me-resolve cabang → account_id (bukan data sensitif),
 * akses sungguhan tetap digate `requireInsightsViewer` sesudah ini oleh
 * pemanggil.
 */
export async function findPosAccountForInsights(
  branch: string
): Promise<PosAccountRef | null> {
  if (!(await requireActiveUser()).ok) return null;
  const adminDb = createAdminClient<Database>(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!
  );
  const { data, error } = await adminDb
    .from("bank_accounts")
    .select("id, account_name, default_branch, ledger_account_id")
    .eq("business_unit", "Haengbocake")
    .eq("default_branch", branch)
    .eq("pos_enabled", true)
    .eq("is_active", true)
    .order("created_at", { ascending: true })
    .limit(1);
  if (error || !data || data.length === 0) return null;
  return {
    id: data[0].id,
    accountName: data[0].account_name,
    branch: data[0].default_branch ?? null,
    ledgerAccountId: data[0].ledger_account_id ?? null,
    ledgerAccountName: await ledgerName(data[0].ledger_account_id),
  };
}

// ─────────────────────────────────────────────────────────────────────
//  Shift balance check
// ─────────────────────────────────────────────────────────────────────

export interface PosShiftSummary {
  /** Jakarta date saat query (YYYY-MM-DD) */
  today: string;
  /** ID statement bulan ini — dipakai client untuk subscribe Realtime
   *  filter. Null kalau belum ada statement. */
  currentStatementId: string | null;
  /** ISO timestamp saat server menghitung — dirender sebagai jam WIB di UI. */
  asOf: string;
  /** Kas fisik di 00:00 WIB hari ini. null kalau statement bulan ini
   *  belum ada — UI warn "admin perlu set saldo awal bulan". */
  openingTill: number | null;
  cashCreditsToday: number;
  cashSalesCount: number;
  qrisCreditsToday: number;
  qrisSalesCount: number;
  debitsToday: number;
  debitsCount: number;
  /** openingTill + cashCreditsToday − debitsToday. null kalau openingTill null. */
  expectedTill: number | null;
}

/**
 * Ringkasan saldo kas untuk cek shift kasir. Cash Pare menampung cash
 * + QRIS dalam rekening yang sama, jadi "balance rekening" ≠ "uang di
 * laci". Fungsi ini memisahkan keduanya: `expectedTill` hanya
 * memasukkan credit cash, sementara QRIS dipisah sebagai info.
 *
 * Saldo awal hari = lifetime balance pre-today (semua tx sebelum
 * hari ini di semua statement, exclude QRIS) — bukan opening_balance
 * statement bulan ini (yang untuk cash selalu 0).
 */
export async function getPosShiftSummary(
  bankAccountId: string
): Promise<ActionResult<PosShiftSummary>> {
  const gate = await requireAdminOrPosAssignee(bankAccountId);
  if (!gate.ok) return { ok: false, error: gate.error };

  const supabase = await createClient();
  const now = new Date();
  const today = jakartaDateString(now);
  const [yearStr, monthStr] = today.split("-");
  const periodYear = Number(yearStr);
  const periodMonth = Number(monthStr);

  // Ambil semua statement_id untuk account ini — kita butuh lintas
  // bulan untuk lifetime carry-forward saldo awal hari.
  const { data: stmts } = await supabase
    .from("cashflow_statements")
    .select("id, period_year, period_month")
    .eq("bank_account_id", bankAccountId);
  const stmtIds = (stmts ?? []).map((s) => s.id);
  const currentStatementId =
    (stmts ?? []).find(
      (s) => s.period_year === periodYear && s.period_month === periodMonth
    )?.id ?? null;

  if (stmtIds.length === 0) {
    return {
      ok: true,
      data: {
        today,
        currentStatementId: null,
        asOf: now.toISOString(),
        openingTill: null,
        cashCreditsToday: 0,
        cashSalesCount: 0,
        qrisCreditsToday: 0,
        qrisSalesCount: 0,
        debitsToday: 0,
        debitsCount: 0,
        expectedTill: null,
      },
    };
  }

  // Paginate — statement Cash bulan sibuk bisa >1000 tx (default
  // PostgREST cap). Kalau ke-cap, tx hari ini (yang biasanya di
  // page paling akhir) ke-drop → counter undercounted.
  type Row = {
    transaction_date: string;
    transaction_time: string | null;
    debit: number | string;
    credit: number | string;
    category: string | null;
    running_balance: number | string | null;
  };
  const allRows: Row[] = [];
  const PAGE = 1000;
  for (let offset = 0; ; offset += PAGE) {
    const { data, error } = await supabase
      .from("cashflow_transactions")
      .select(
        "transaction_date, transaction_time, debit, credit, category, running_balance"
      )
      .in("statement_id", stmtIds)
      .lte("transaction_date", today)
      // ORDER BY wajib sebelum .range(): tanpa kunci unik, Postgres tidak
      // menjamin urutan, sehingga paginasi bisa melewatkan sebagian baris
      // DAN menggandakan sebagian lain — hasilnya beda tiap pemanggilan.
      .order("id", { ascending: true })
      .range(offset, offset + PAGE - 1);
    if (error || !data || data.length === 0) break;
    allRows.push(...(data as Row[]));
    if (data.length < PAGE) break;
  }

  // Bagi rows: today vs pre-today.
  const preToday: ChronoRow[] = [];
  let cashCreditsToday = 0;
  let cashSalesCount = 0;
  let qrisCreditsToday = 0;
  let qrisSalesCount = 0;
  let debitsToday = 0;
  let debitsCount = 0;

  for (const r of allRows) {
    const debit = Number(r.debit) || 0;
    const credit = Number(r.credit) || 0;
    const isQris = r.category === POS_QRIS_CATEGORY;
    if (r.transaction_date === today) {
      if (debit > 0) {
        debitsToday += debit;
        debitsCount += 1;
      }
      if (credit > 0) {
        if (isQris) {
          qrisCreditsToday += credit;
          qrisSalesCount += 1;
        } else {
          cashCreditsToday += credit;
          cashSalesCount += 1;
        }
      }
    } else {
      // Pre-today: exclude QRIS (QRIS langsung masuk rekening
      // bank, tidak ada di laci). Kemudian computeLatestBalance
      // dengan anchor running_balance — match metode lifetime
      // saldo kas fisik di rekening detail.
      if (!isQris) {
        preToday.push({
          date: r.transaction_date,
          time: r.transaction_time,
          debit,
          credit,
          runningBalance:
            r.running_balance !== null ? Number(r.running_balance) : null,
        });
      }
    }
  }

  const openingTill = computeLatestBalance(preToday);
  const expectedTill = openingTill + cashCreditsToday - debitsToday;

  return {
    ok: true,
    data: {
      today,
      currentStatementId,
      asOf: now.toISOString(),
      openingTill,
      cashCreditsToday,
      cashSalesCount,
      qrisCreditsToday,
      qrisSalesCount,
      debitsToday,
      debitsCount,
      expectedTill,
    },
  };
}

// ─────────────────────────────────────────────────────────────────────
//  Daily revenue target
// ─────────────────────────────────────────────────────────────────────

export interface PosDailyRevenueSummary {
  /** Jakarta date saat query (YYYY-MM-DD) */
  today: string;
  /** ISO timestamp saat server menghitung. */
  asOf: string;
  /** Target omset hari ini, Rupiah. Null = admin belum set (migrasi 146) — kartu disembunyikan di UI. */
  target: number | null;
  salesToday: number;
  qrisToday: number;
  /** salesToday + qrisToday. */
  totalToday: number;
  /** totalToday / target. Null kalau target null. */
  percent: number | null;
  /** Penjualan POS lunas sejak tanggal 1 (atau tanggal mulai cabang) s.d. hari ini. Null kalau gagal dibaca. */
  monthTotal: number | null;
  /** Target s.d. HARI INI: target harian × hari kerja yang sudah berjalan. Null kalau target null. */
  monthTarget: number | null;
}

/**
 * Omset hari ini (Sales + QRIS, kategori POS asli — BUKAN semua credit
 * seperti `cashCreditsToday` di getPosShiftSummary, yang juga menghitung
 * Wealth Transfer/Pinjaman non-jualan) dibanding target harian outlet.
 *
 * Live query, bukan snapshot — bedanya dengan Service Level: rentangnya
 * cuma "hari ini" di satu statement bulan berjalan, bukan 30 hari lintas
 * histori stok, jadi biayanya kecil untuk dihitung tiap load halaman POS.
 */
export async function getPosDailyRevenueSummary(
  bankAccountId: string
): Promise<ActionResult<PosDailyRevenueSummary>> {
  const gate = await requireAdminOrPosAssignee(bankAccountId);
  if (!gate.ok) return { ok: false, error: gate.error };

  const supabase = await createClient();
  const now = new Date();
  const today = jakartaDateString(now);
  const [yearStr, monthStr] = today.split("-");
  const periodYear = Number(yearStr);
  const periodMonth = Number(monthStr);

  const { data: account } = await supabase
    .from("bank_accounts")
    .select("default_branch, ledger_account_id")
    .eq("id", bankAccountId)
    .maybeSingle();
  // Rekening POS Mamaya membukukan ke buku Semarang: omset hari ini = baris buku itu yang bertag cabang Mamaya,
  // dan POS Semarang tidak ikut menghitung baris Mamaya.
  const isLedgerLinked = !!account?.ledger_account_id;
  const { data: stmt } = await supabase
    .from("cashflow_statements")
    .select("id")
    .eq("bank_account_id", account?.ledger_account_id ?? bankAccountId)
    .eq("period_year", periodYear)
    .eq("period_month", periodMonth)
    .maybeSingle();

  const target = await resolveDailyRevenueTarget(bankAccountId, today);

  // Capaian bulan ini dibaca dari transaksi POS (sama dengan scorecard cabang), bukan dari buku kas.
  const monthStart = `${today.slice(0, 7)}-01`;
  const floor = scorecardStartFor(account?.default_branch);
  const monthFrom = floor && floor > monthStart ? floor : monthStart;
  const monthTarget = target ? target * workingDaysBetween(monthFrom, today) : null;
  let monthTotal: number | null = 0;
  for (let offset = 0; ; offset += 1000) {
    const { data, error } = await supabase
      .from("pos_sales")
      .select("total")
      .eq("bank_account_id", bankAccountId)
      .is("voided_at", null)
      .eq("payment_status", "paid")
      .gte("sale_date", monthFrom)
      .lte("sale_date", today)
      .order("id", { ascending: true })
      .range(offset, offset + 999);
    if (error) {
      monthTotal = null;
      break;
    }
    for (const r of data ?? []) monthTotal += r.total;
    if ((data ?? []).length < 1000) break;
  }

  // Paginate — konsisten dengan getPosShiftSummary/pnl.ts: PostgREST
  // meng-cap 1000 baris per default. Satu hari di satu outlet nyaris
  // tidak pernah sebanyak itu, tapi ORDER BY + .range() murah dan
  // menghindari kejutan diam-diam kalau suatu hari ramai sekali.
  type Row = { category: string | null; credit: number | string; debit: number | string };
  const rows: Row[] = [];
  const PAGE = 1000;
  for (let offset = 0; ; offset += PAGE) {
    let q = supabase
      .from("cashflow_transactions")
      .select("category, credit, debit")
      // Belum ada statement bulan ini (mis. hari pertama hanya Shopee) = tidak ada baris kas.
      .eq("statement_id", stmt?.id ?? "00000000-0000-0000-0000-000000000000")
      .eq("transaction_date", today);
    q = isLedgerLinked
      ? q.eq("branch", account?.default_branch ?? "")
      : q.or("branch.is.null,branch.neq.Mamaya");
    const { data, error } = await q
      .order("id", { ascending: true })
      .range(offset, offset + PAGE - 1);
    if (error) return { ok: false, error: error.message };
    const page = data ?? [];
    rows.push(...(page as Row[]));
    if (page.length < PAGE) break;
  }

  // Net kredit-debit PER KATEGORI, bukan cuma jumlah kredit — baris
  // koreksi/refund yang ditulis di kategori Sales/QRIS yang sama (bukan
  // "Sales Refund" terpisah) harus mengurangi, sama seperti netting
  // revenue di pnl.ts. Tanpa ini, koreksi turun tidak pernah terlihat di
  // kartu dan omset yang ditampilkan ke kasir bisa lebih tinggi dari
  // kenyataan.
  let salesToday = 0;
  let qrisToday = 0;
  for (const r of rows) {
    const credit = Number(r.credit) || 0;
    const debit = Number(r.debit) || 0;
    const net = credit - debit;
    if (r.category === POS_QRIS_CATEGORY) qrisToday += net;
    else if (r.category === POS_CASH_CATEGORY) salesToday += net;
  }
  // Penjualan Shopee dan transfer tidak ada di buku kas, jadi dibaca dari transaksi POS.
  const { data: shopeeRows, error: shopeeErr } = await supabase
    .from("pos_sales")
    .select("total")
    .eq("bank_account_id", bankAccountId)
    .eq("sale_date", today)
    .in("payment_method", ["shopee", "transfer"])
    .is("voided_at", null);
  if (shopeeErr) return { ok: false, error: shopeeErr.message };
  const totalToday = salesToday + qrisToday + (shopeeRows ?? []).reduce((s, r) => s + Number(r.total), 0);

  return {
    ok: true,
    data: {
      today,
      asOf: now.toISOString(),
      target,
      salesToday,
      qrisToday,
      totalToday,
      percent: target ? totalToday / target : null,
      monthTotal,
      monthTarget,
    },
  };
}

// ─────────────────────────────────────────────────────────────────────
// Void transaksi (dari /pos/riwayat)
// ─────────────────────────────────────────────────────────────────────

/**
 * Batalkan transaksi POS yang sudah lunas, dari halaman Riwayat.
 *
 * Alasan WAJIB. Nama pelaku TIDAK diketik lagi (migrasi 133): ia diambil
 * dari authorizer yang PIN-nya lolos. Sebelumnya nama diisi manual karena
 * `voided_by` cuma menunjuk akun perangkat — tapi teks bebas yang diisi
 * sendiri oleh orang yang membatalkan bukan pertanggungjawaban, cuma
 * penampilannya. PIN memberi nama yang benar-benar dibuktikan.
 *
 * Konsekuensi yang disengaja: outlet tanpa authorizer `sale_void` tidak
 * diminta PIN, jadi `voided_by_name` null. Kosong lebih jujur daripada
 * nama yang tidak dibuktikan apa pun.
 *
 * Efeknya dibuat supaya transaksi benar-benar "seolah tidak pernah ada":
 *
 *  1. UANG — cashflow tx-nya DIHAPUS. Ini yang menentukan, karena semua
 *     hitungan uang (getPosShiftSummary, saldo kas, P&L) membaca
 *     `cashflow_transactions`, bukan `pos_sales`. Sekadar men-set
 *     `voided_at` tidak akan mengubah angka kas sama sekali.
 *  2. STOK — `computeExpectedCounts` hanya menghitung penjualan
 *     non-void, jadi `voided_at` saja sudah cukup UNTUK penjualan yang
 *     dibuat setelah opname terakhir. Kalau sudah terserap opname,
 *     `restoreStockIfAbsorbedByOpname` memasukkan gerakan kompensasi.
 *  3. JEJAK — baris pos_sales + items sengaja TIDAK dihapus, supaya masih
 *     bisa ditelusuri siapa membatalkan apa dan kenapa.
 *
 * Kasir hanya boleh membatalkan transaksi hari ini; hari sebelumnya
 * terkunci supaya rekap yang sudah dilaporkan tidak berubah diam-diam.
 * Admin tidak kena batas ini.
 *
 * OTORISASI PIN (migrasi 132). Kalau rekening punya authorizer untuk
 * operasi `sale_void`, salah satu dari mereka harus memasukkan PIN.
 * Rekening tanpa authorizer berjalan seperti sebelumnya — tanpa PIN.
 */
export async function voidPosSale(input: {
  saleId: string;
  reason: string;
  /** PIN salah satu authorizer `sale_void`. */
  pin?: string;
  /**
   * Penjualan QRIS yang dibatalkan, lalu uangnya dikembalikan ke pembeli TUNAI dari laci. Void QRIS sendiri tidak
   * menyentuh laci (uangnya masuk rekening); opsi ini mencatat uang tunai yang keluar dari laci sebagai
   * "Sales Refund" supaya kas seharusnya ikut berkurang. Penjualan tunai tidak perlu: kas-nya sudah dikoreksi.
   */
  cashRefund?: boolean;
}): Promise<ActionResult<{ saleId: string }>> {
  const reason = input.reason?.trim() ?? "";
  if (!input.saleId) return { ok: false, error: "saleId wajib" };
  if (reason.length < 3)
    return { ok: false, error: "Alasan pembatalan wajib diisi (minimal 3 karakter)." };

  const supabase = await createClient();
  const { data: sale } = await supabase
    .from("pos_sales")
    .select(
      "id, bank_account_id, sale_date, created_at, voided_at, customer_name, cashflow_transaction_id, payment_status, payment_method, settled_at, total, ready_cake_total"
    )
    .eq("id", input.saleId)
    .maybeSingle();
  if (!sale) return { ok: false, error: "Transaksi tidak ditemukan." };
  if (sale.voided_at) return { ok: false, error: "Transaksi ini sudah dibatalkan." };

  // Pesanan yang belum dibayar punya alur sendiri (cancelPesanan) tanpa
  // batas hari. Tolak di sini supaya tidak ada dua pintu ke lifecycle yang
  // sama dengan aturan berbeda.
  if (sale.payment_status === "pending") {
    return {
      ok: false,
      error: "Ini pesanan yang belum dibayar — batalkan dari halaman Pesanan.",
    };
  }

  // Dua sebab berbeda kenapa sale lunas bisa tidak punya cashflow tx:
  //  - settle lewat admin (payment_method 'admin'): memang tidak pernah
  //    dibuatkan tx, uangnya masuk di luar POS → aman di-void.
  //  - data lama pra-link (cash/qris awal April): uangnya ADA di ledger
  //    tapi barisnya tidak diketahui. Menebak lewat tanggal+jam+nominal
  //    berisiko menghapus transaksi lain, jadi tolak — lebih baik gagal
  //    daripada menandai "dibatalkan" sambil uangnya diam-diam terhitung.
  // Penjualan Shopee dan transfer juga tanpa baris kas (uangnya masuk lewat bank).
  const settledOutsidePos = sale.payment_method === "admin" || sale.payment_method === "shopee" || sale.payment_method === "transfer";
  if (!sale.cashflow_transaction_id && !settledOutsidePos) {
    return {
      ok: false,
      error:
        "Transaksi lama ini tidak tertaut ke catatan kas, jadi uangnya tidak bisa dikembalikan otomatis. Perlu dikoreksi manual oleh admin.",
    };
  }

  const gate = await requireAdminOrPosAssignee(sale.bank_account_id);
  if (!gate.ok) return { ok: false, error: gate.error };

  // Batas "hari ini" diukur dari kapan UANGNYA masuk, bukan kapan pesanan
  // dibuat. Pesanan yang dipesan Senin lalu di-settle Rabu mencatat kas di
  // Rabu — memakai sale_date akan mengunci kasir dari membatalkan salah
  // settle yang baru saja dia lakukan.
  const moneyDate = sale.settled_at
    ? jakartaDateString(new Date(sale.settled_at))
    : sale.sale_date;
  const role = await getCurrentRole();
  if (role !== "admin" && moneyDate !== jakartaDateString(new Date())) {
    return {
      ok: false,
      error:
        "Hanya transaksi hari ini yang bisa dibatalkan kasir. Untuk transaksi lama, minta bantuan admin.",
    };
  }

  // PIN diverifikasi PALING AKHIR di antara pemeriksaan, tapi tetap
  // sebelum tulisan pertama: percuma menyuruh authorizer datang ke
  // tablet untuk transaksi yang ternyata sudah dibatalkan orang lain.
  const auth = await verifyOperationPin(
    sale.bank_account_id,
    "sale_void",
    input.pin
  );
  if (!auth.ok) return { ok: false, error: auth.error };

  const adminDb = createAdminClient<Database>(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!
  );

  // URUTAN DI SINI PENTING. Keadaan paling berbahaya adalah penjualan
  // bertanda "Dibatalkan" sementara uangnya masih terhitung di kas — kasir
  // mengira beres, laporan diam-diam salah, dan tombolnya sudah hilang
  // sehingga tak bisa diulang. Karena trigger `cashflow_tx_void_pos_sale`
  // men-set `voided_at` SECARA ATOMIK saat cashflow tx dihapus, keadaan itu
  // jadi mustahil kalau kas dihapus LEBIH DULU. Menulis catatan (alasan,
  // nama) duluan aman: kalau proses mati setelahnya, yang tersisa hanya
  // penjualan normal dengan kolom catatan terisi — tak terlihat di UI dan
  // tertimpa sendiri saat dicoba ulang.
  // `voided_by` tetap akun yang menekan tombol (jejak teknis perangkat);
  // `voided_by_name` adalah orang yang MENYETUJUI, dan hanya terisi kalau
  // PIN-nya benar-benar lolos. Lihat migrasi 133 untuk invariannya.
  const annotation = {
    void_reason: reason,
    voided_by: gate.userId,
    voided_by_name: auth.authorizerName,
  };

  if (sale.cashflow_transaction_id) {
    await adminDb
      .from("pos_sales")
      .update(annotation)
      .eq("id", sale.id)
      .is("voided_at", null);

    const { data: deleted, error: cashErr } = await adminDb
      .from("cashflow_transactions")
      .delete()
      .eq("id", sale.cashflow_transaction_id)
      .select("id");
    if (cashErr)
      return { ok: false, error: `Kas gagal dikoreksi, transaksi TIDAK jadi dibatalkan: ${cashErr.message}` };
    if (!deleted || deleted.length === 0)
      return { ok: false, error: "Transaksi ini baru saja dibatalkan orang lain." };
    // Trigger sudah men-set voided_at sebagai bagian dari DELETE di atas.
  } else {
    // Settle lewat admin — tidak ada baris kas yang perlu dihapus, jadi
    // `voided_at` harus kita set sendiri. `.is("voided_at", null)` =
    // penjaga balapan supaya klik bersamaan tidak menimpa alasan yang
    // pertama.
    const { data: updated, error: voidErr } = await adminDb
      .from("pos_sales")
      .update({ ...annotation, voided_at: new Date().toISOString() })
      .eq("id", sale.id)
      .is("voided_at", null)
      .select("id");
    if (voidErr) return { ok: false, error: voidErr.message };
    if (!updated || updated.length === 0)
      return { ok: false, error: "Transaksi ini baru saja dibatalkan orang lain." };
  }

  const cust = sale.customer_name?.trim();
  // Ready cake yang terjual di transaksi ini kembali ke daftar ready, dan pembayarannya sebagai omset kue (beserta
  // baris kas tunainya) dibatalkan. Dilakukan SETELAH kas POS dikoreksi: kegagalan di sini tidak boleh membatalkan void,
  // tetapi harus terlihat, karena omset kue yang tersisa memalsukan bonus admin.
  await releaseReadyCakesForSale(adminDb, sale.id);
  const cakeReverse = await reverseReadyCakeSalePayments(adminDb, sale.id);
  await restoreStockIfAbsorbedByOpname(
    adminDb,
    sale,
    gate.userId,
    `Auto: stok kembali — void transaksi${cust ? ` ${cust}` : ""}`
  );

  // Refund TUNAI atas penjualan QRIS: uang keluar dari laci → catat sebagai pengeluaran laci (kas seharusnya turun).
  if (input.cashRefund && sale.payment_method === "qris") {
    const now = new Date();
    const today = jakartaDateString(now);
    const [yy, mm] = today.split("-").map(Number);
    const { data: acct } = await adminDb
      .from("bank_accounts")
      .select("default_branch, ledger_account_id")
      .eq("id", sale.bank_account_id)
      .maybeSingle();
    // Refund keluar dari laci rekening induk (rekening POS Mamaya → buku Semarang).
    const ledgerAccountId = acct?.ledger_account_id ?? sale.bank_account_id;
    const { data: stmt } = await adminDb
      .from("cashflow_statements")
      .select("id")
      .eq("bank_account_id", ledgerAccountId)
      .eq("period_year", yy)
      .eq("period_month", mm)
      .maybeSingle();
    let statementId = stmt?.id ?? null;
    if (!statementId) {
      const { data: ns } = await adminDb
        .from("cashflow_statements")
        .insert({
          bank_account_id: ledgerAccountId,
          period_month: mm,
          period_year: yy,
          opening_balance: 0,
          closing_balance: 0,
          status: "draft",
          created_by: gate.userId,
        })
        .select("id")
        .single();
      statementId = ns?.id ?? null;
    }
    if (statementId) {
      const { data: maxRow } = await adminDb
        .from("cashflow_transactions")
        .select("sort_order")
        .eq("statement_id", statementId)
        .order("sort_order", { ascending: false })
        .limit(1)
        .maybeSingle();
      await adminDb.from("cashflow_transactions").insert({
        statement_id: statementId,
        transaction_date: today,
        transaction_time: jakartaHHMM(now),
        description: `Refund tunai (void QRIS${cust ? ` ${cust}` : ""}): ${reason}`,
        notes: "Dari Void QRIS — uang dikembalikan tunai dari laci kasir",
        // Seluruh uang yang diterima dikembalikan: bagian POS + ready cake.
        debit: Number(sale.total) + Number(sale.ready_cake_total ?? 0),
        credit: 0,
        running_balance: null,
        category: "Sales Refund",
        branch: acct?.default_branch ?? null,
        sort_order: (maxRow?.sort_order ?? -1) + 1,
        drawer_neutral: false,
      });
    }
  }

  revalidatePath("/pos", "layout");
  revalidatePath("/admin/finance", "layout");
  revalidatePath("/admin/cake-orders");
  if (!cakeReverse.ok)
    return {
      ok: false,
      error: `Transaksi sudah dibatalkan, TETAPI pembayaran ready cake-nya gagal dibatalkan (${cakeReverse.error}). Jangan ulangi; minta admin menghapus pembayaran kue itu.`,
    };
  return { ok: true, data: { saleId: sale.id } };
}
