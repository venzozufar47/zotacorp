"use server";

/**
 * Nota belanja Pengadaan & Pengeluaran.
 *
 * Satu nota = satu foto + beberapa baris (bahan baku atau pengeluaran lain). Setiap baris menulis SATU baris buku
 * kas (kategori laporan keuangan, foto nota terlampir, `drawer_neutral` karena uangnya dibawa tim pengadaan,
 * bukan uang laci); baris bahan baku juga menulis barang masuk (`costing_material_receipts`) dan memperbarui
 * harga acuan bahan dengan rata-rata tertimbang. Penyimpanan atomik: gagal di tengah jalan → semua dibatalkan.
 *
 * Semua tulis lewat service-role di balik gate `requireProcurementForBu` — `business_unit` tidak pernah
 * dipercaya dari payload untuk bahan (diverifikasi terhadap master bahan di server).
 */

import { revalidatePath } from "next/cache";
import { createAdminClient } from "./_supabase-admin";
import {
  requireAdmin,
  requireAdminOrPosAssignee,
  requireProcurementForBu,
  type ActionResult,
} from "./_gates";
import { getCurrentUser } from "@/lib/supabase/cached";
import { findOpenShift, currentDrawerCash, type DrawerCashNow } from "@/lib/pos/shift-data";
import { posAccountFilterForCostingBrand } from "@/lib/costing/brands";
import { num } from "@/lib/costing/rows";
import { fetchUnitsMap } from "@/lib/costing/rows";
import { loadBrandProcurement } from "@/lib/procurement/rows";
import { expenseLabel } from "@/lib/procurement/duplicate";
import { addWorkingDays, DEFAULT_LEAD_TIME_DAYS } from "@/lib/procurement/lead-time";
import { EXPENSE_CATEGORY_VALUES } from "@/lib/procurement/categories";
import { isMaterialCategory, suggestMaterialCategory } from "@/lib/procurement/material-category";
import {
  convertQty,
  needsPriceReview,
  priceDeviation,
  unitChoices,
  unitPriceUsage,
  weightedAveragePurchasePrice,
} from "@/lib/procurement/purchase-math";
import { jakartaDateString, jakartaHHMM } from "@/lib/utils/jakarta";
import { addCalendarDays, summarizeUnpaid } from "@/lib/procurement/credit";
import { sendPushToAdmins } from "@/lib/push/web-push";
import { getCashPosition } from "./procurement-wallet.actions";
import { shopeeBalance } from "@/lib/procurement/shopee-wallet";
import { walletLabel } from "@/lib/procurement/wallet-label";
import { isPurchaseUnit } from "@/lib/costing/unit-options";
import { brandBelongsToMaterial, brandNameError, cleanBrandName, findOrCreateBrand, rebuildBrandUsage } from "@/lib/procurement/brand-store";

type Admin = ReturnType<typeof createAdminClient>;

const TMP_BUCKET = "cash-closing-photos";
const RECEIPT_BUCKET = "cashflow-receipts";
const RECEIPT_TYPES = ["image/jpeg", "image/png", "image/webp"];
const RECEIPT_MAX = 5 * 1024 * 1024;
const MAX_LINES = 40;
const round2 = (n: number) => Math.round(n * 100) / 100;

function revalidateAll() {
  revalidatePath("/pengadaan", "layout");
  revalidatePath("/admin/costing", "layout");
  revalidatePath("/admin/finance", "layout");
}

/** Rekening kas Haengbocake untuk brand costing ("Haengbocake Pare" → Cash Haengbocake Pare). */
async function resolveCashAccount(
  admin: Admin,
  businessUnit: string
): Promise<{ id: string; branch: string | null } | null> {
  const f = posAccountFilterForCostingBrand(businessUnit);
  let q = admin
    .from("bank_accounts")
    .select("id, default_branch")
    .eq("business_unit", f.businessUnit)
    .eq("bank", "cash");
  if (f.branch) q = q.eq("default_branch", f.branch);
  const { data } = await q.limit(1).maybeSingle();
  return data ? { id: data.id, branch: data.default_branch ?? f.branch ?? null } : null;
}

/**
 * "shopee" = Saldo Shopee (saldo ShopeePay petugas dari transferan owner). Tidak menulis baris buku kas: uangnya
 * sudah masuk laporan lewat rekening "Dompet Pengadaan" (trigger database, migrasi 348); transfer owner ke dompet
 * sendiri netral (Wealth Transfer).
 * "rekening" = dibayar owner langsung ke supplier dari rekening bank: bebannya sudah ada di rekening koran, jadi nota
 * ini hanya mencatat barang masuk — tanpa buku kas dan tanpa memotong dompet.
 */
export type MoneySource = "pengadaan" | "laci" | "shopee" | "rekening";
/** "utang" = bayar nanti: stok masuk sekarang, uangnya ditulis saat dilunasi (`payPurchase`). */
export type PurchaseSource = MoneySource | "utang";

/** Akses seseorang ke form nota di satu cabang. */
interface PurchaseAuth {
  userId: string;
  isAdmin: boolean;
  /** Petugas pengadaan cabang ini (atau admin): boleh uang pengadaan + bahan baku. */
  isStaff: boolean;
  acct: { id: string; branch: string | null };
  /** Shift yang sedang terbuka di cabang ini (null = tidak ada). */
  shift: { id: string; cashierName: string; openedAt: string } | null;
  /**
   * Isi laci kasir SEKARANG — "open" (shift berjalan) ATAU "closed" (dari hitungan tutup shift
   * terakhir + gerakan kas sesudahnya, lihat `currentDrawerCash`). Keduanya bisa dihitung, jadi
   * uang laci boleh dipakai di keduanya — cuma "unknown" (belum pernah ada hitungan tutup shift
   * sama sekali di cabang ini) yang tidak bisa.
   */
  drawer: DrawerCashNow;
}

/**
 * Siapa boleh apa:
 *  - uang PENGADAAN : hanya petugas pengadaan cabang itu (atau admin);
 *  - uang LACI      : boleh petugas pengadaan ATAU asisten POS cabang itu (akun kasir), selama isi
 *                     laci cabang ini bisa dihitung (shift berjalan ATAU dari hitungan tutup shift
 *                     terakhir) — tidak harus shift sedang terbuka. Lihat `currentDrawerCash`:
 *                     tanpa shift terbuka pun, gerakan kas sejak tutup shift terakhir tetap masuk
 *                     hitungan, jadi mewajibkan shift terbuka di sini cuma memaksa orang salah
 *                     pilih "uang pengadaan" padahal uangnya memang diambil dari laci.
 */
async function authorizePurchaseAccess(
  businessUnit: string
): Promise<{ ok: true; auth: PurchaseAuth } | { ok: false; error: string }> {
  const user = await getCurrentUser();
  if (!user) return { ok: false, error: "Not signed in" };
  const admin = createAdminClient();
  const acct = await resolveCashAccount(admin, businessUnit);
  if (!acct) return { ok: false, error: "Rekening kas cabang ini tidak ditemukan" };
  const staff = await requireProcurementForBu(businessUnit);
  let isStaff = staff.ok;
  const isAdmin = staff.ok && staff.isAdmin;
  if (!isStaff) {
    const pos = await requireAdminOrPosAssignee(acct.id);
    if (!pos.ok) return { ok: false, error: "Forbidden" };
    isStaff = false;
  }
  const [shift, drawer] = await Promise.all([findOpenShift(admin, acct.id), currentDrawerCash(admin, acct.id)]);
  return {
    ok: true,
    auth: {
      userId: user.id,
      isAdmin,
      isStaff,
      acct,
      shift: shift ? { id: shift.id, cashierName: shift.cashierName, openedAt: shift.openedAt } : null,
      drawer,
    },
  };
}

/** Cabang Haengbocake (brand costing) tempat akun ini asisten POS — boleh mencatat pengeluaran uang laci. */
export async function getMyDrawerExpenseBrands(): Promise<string[]> {
  const user = await getCurrentUser();
  if (!user) return [];
  const admin = createAdminClient();
  const { data: asg } = await admin
    .from("bank_account_assignees")
    .select("bank_account_id, scope")
    .eq("user_id", user.id)
    .in("scope", ["full", "pos_only"]);
  const ids = [...new Set((asg ?? []).map((a) => a.bank_account_id))];
  if (ids.length === 0) return [];
  const { data: accts } = await admin
    .from("bank_accounts")
    .select("default_branch")
    .in("id", ids)
    .eq("business_unit", "Haengbocake")
    .eq("bank", "cash");
  const brands = (accts ?? [])
    .map((a) => a.default_branch)
    .filter((b): b is string => b === "Pare" || b === "Semarang")
    .map((b) => `Haengbocake ${b}`);
  return [...new Set(brands)];
}

// ─────────────────────────────────────────────────────────────────────
//  Data untuk form
// ─────────────────────────────────────────────────────────────────────

export interface PurchaseMaterialOption {
  id: string;
  name: string;
  category: string | null;
  purchaseUnit: string;
  purchasePrice: number;
  contentPerPurchase: number;
  usageUnit: string;
  /** Diajukan petugas, belum ditinjau admin. */
  pending: boolean;
  /** Satuan yang boleh diketik untuk bahan ini. */
  unitChoices: string[];
  /** Merek aktif terdaftar untuk bahan ini (opsional dipilih di nota). */
  brands: { id: string; name: string }[];
  /** Merek yang terpilih otomatis: yang sedang dipakai, atau yang terakhir dibeli; null = tanpa merek. */
  defaultBrandId: string | null;
}

/** Pengeluaran cabang dalam 36 jam terakhir — dasar peringatan "nominal ini sudah tercatat". */
export interface RecentExpense {
  amount: number;
  /** Waktu pencatatan (kapan diinput). */
  at: string;
  /** Tanggal nota/pengeluaran (YYYY-MM-DD) — beda dari `at` untuk nota susulan. */
  date: string;
  label: string;
}

const RECENT_EXPENSE_HOURS = 36;
/** Nota susulan bertanggal lampau dibandingkan dengan pengeluaran bertanggal sama: muat tanggal sejauh ini ke belakang. */
const RECENT_EXPENSE_DATE_DAYS = 31;

/**
 * Debit buku kas cabang (nota pengadaan, pengeluaran shift, catatan manual) + nota Saldo Shopee (tak masuk buku kas)
 * dalam jendela terakhir. Hanya untuk mendeteksi pencatatan ganda: nominal yang sama = patut dicek ulang.
 */
async function loadRecentExpenses(admin: Admin, businessUnit: string): Promise<RecentExpense[]> {
  const sinceIso = new Date(Date.now() - RECENT_EXPENSE_HOURS * 3_600_000).toISOString();
  const sinceDate = jakartaDateString(new Date(Date.now() - RECENT_EXPENSE_DATE_DAYS * 86_400_000));
  const out: RecentExpense[] = [];
  const acct = await resolveCashAccount(admin, businessUnit);
  if (acct) {
    const { data: stmts } = await admin.from("cashflow_statements").select("id").eq("bank_account_id", acct.id);
    const ids = (stmts ?? []).map((s) => s.id);
    if (ids.length > 0) {
      // Dicatat baru-baru ini ATAU bertanggal dalam sebulan terakhir (nota susulan bertanggal lampau).
      const { data } = await admin
        .from("cashflow_transactions")
        .select("debit, created_at, transaction_date, description, notes, category")
        .in("statement_id", ids)
        .gt("debit", 0)
        .or(`created_at.gte.${sinceIso},transaction_date.gte.${sinceDate}`)
        .order("created_at", { ascending: false })
        .limit(800);
      for (const t of data ?? []) {
        out.push({
          amount: Number(t.debit),
          at: t.created_at,
          date: String(t.transaction_date ?? "").slice(0, 10) || jakartaDateString(new Date(t.created_at)),
          label: expenseLabel(t),
        });
      }
    }
  }
  const { data: shopee } = await admin
    .from("procurement_purchases" as never)
    .select("total, created_at, purchase_date, vendor")
    .eq("business_unit", businessUnit)
    .in("money_source", ["shopee", "utang"])
    .or(`created_at.gte.${sinceIso},purchase_date.gte.${sinceDate}`)
    .limit(200);
  for (const p of (shopee ?? []) as Record<string, unknown>[]) {
    out.push({
      amount: num(p.total),
      at: String(p.created_at),
      date: String(p.purchase_date ?? "").slice(0, 10) || jakartaDateString(new Date(String(p.created_at))),
      label: `Nota ${walletLabel(businessUnit)}${p.vendor ? ` · ${p.vendor}` : ""}`,
    });
  }
  return out;
}

export interface PurchaseFormData {
  businessUnit: string;
  /** Pengeluaran 36 jam terakhir, untuk peringatan duplikat nominal. */
  recentExpenses: RecentExpense[];
  materials: PurchaseMaterialOption[];
  /** Toko/supplier yang pernah dipakai, terbaru dulu — untuk isian cepat. */
  vendors: string[];
  /** Satuan pakai yang boleh dipilih saat mengajukan bahan baru. */
  usageUnits: { code: string; label: string }[];
  /** Sumber uang yang boleh dipakai pengguna ini di cabang ini. */
  access: {
    pengadaan: boolean;
    laci: boolean;
    /** Alasan "uang laci" belum bisa dipakai (mis. isi laci belum pernah dihitung). */
    laciReason: string | null;
    /** Kasir shift yang sedang berjalan (untuk keterangan); null juga saat laci dipakai dari hitungan tutup shift terakhir. */
    shiftCashier: string | null;
    /** "open" = shift berjalan, "closed" = dari hitungan tutup shift terakhir, "unknown" = belum pernah ada hitungan. */
    drawerState: "open" | "closed" | "unknown";
    /** Petugas non-pengadaan: hanya pengeluaran lain (tanpa bahan baku). */
    lainOnly: boolean;
    /** Saldo uang pengadaan cabang ini (saldo buku − isi laci); null = tak diketahui / bukan petugas. */
    walletBalance: number | null;
    /** Saldo Shopee: hanya petugas pengadaan. */
    shopee: boolean;
    shopeeBalance: number | null;
  };
}

export async function getPurchaseFormData(businessUnit: string): Promise<ActionResult<PurchaseFormData>> {
  const access = await authorizePurchaseAccess(businessUnit);
  if (!access.ok) return { ok: false, error: access.error };
  const { auth } = access;
  const admin = createAdminClient();
  const accessInfo: PurchaseFormData["access"] = {
    pengadaan: auth.isStaff,
    laci: auth.drawer.state !== "unknown",
    laciReason: auth.drawer.state === "unknown" ? "Isi laci cabang ini belum pernah dihitung" : null,
    shiftCashier: auth.shift?.cashierName ?? null,
    drawerState: auth.drawer.state,
    lainOnly: !auth.isStaff,
    walletBalance: null,
    shopee: auth.isStaff,
    shopeeBalance: null,
  };
  if (auth.isStaff) {
    const pos = await getCashPosition(businessUnit);
    if (pos.ok && pos.data) accessInfo.walletBalance = pos.data.procurementBalance ?? null;
    accessInfo.shopeeBalance = await shopeeBalance(admin, businessUnit);
  }
  // Petugas non-pengadaan (akun kasir): tanpa master bahan / harga acuan — hanya pengeluaran laci.
  const recentExpenses = await loadRecentExpenses(admin, businessUnit);
  if (!auth.isStaff) {
    return {
      ok: true,
      data: {
        businessUnit,
        recentExpenses,
        materials: [],
        vendors: [],
        usageUnits: [],
        access: accessInfo,
      },
    };
  }
  const [{ data: mats }, units, { data: vend }, { data: brandRows }, { data: usageRows }, { data: lastRecs }] = await Promise.all([
    admin
      .from("costing_materials" as never)
      .select("id, name, category, purchase_unit, purchase_price, content_per_purchase, usage_unit, review_status")
      .eq("business_unit", businessUnit)
      .eq("is_active", true)
      .order("name"),
    fetchUnitsMap(admin),
    admin
      .from("procurement_purchases" as never)
      .select("vendor")
      .eq("business_unit", businessUnit)
      .not("vendor", "is", null)
      .order("created_at", { ascending: false })
      .limit(60),
    admin.from("costing_material_brands" as never).select("id, material_id, name").eq("business_unit", businessUnit).eq("is_active", true).order("name"),
    admin.from("costing_material_brand_usage" as never).select("material_id, brand_id").eq("business_unit", businessUnit).is("ended_on", null),
    admin
      .from("costing_material_receipts" as never)
      .select("material_id, brand_id")
      .eq("business_unit", businessUnit)
      .not("brand_id", "is", null)
      .order("receipt_date", { ascending: false })
      .order("created_at", { ascending: false })
      .limit(600),
  ]);
  const brandsByMaterial = new Map<string, { id: string; name: string }[]>();
  for (const b of (brandRows ?? []) as { id: string; material_id: string; name: string }[]) {
    const arr = brandsByMaterial.get(b.material_id) ?? [];
    arr.push({ id: b.id, name: b.name });
    brandsByMaterial.set(b.material_id, arr);
  }
  const activeBrand = new Map(((usageRows ?? []) as { material_id: string; brand_id: string }[]).map((u) => [u.material_id, u.brand_id]));
  const lastBrand = new Map<string, string>();
  for (const r of (lastRecs ?? []) as { material_id: string; brand_id: string }[]) if (!lastBrand.has(r.material_id)) lastBrand.set(r.material_id, r.brand_id);
  const materials = ((mats ?? []) as Record<string, unknown>[]).map((r) => {
    const m = {
      purchaseUnit: r.purchase_unit as string,
      contentPerPurchase: num(r.content_per_purchase),
      usageUnit: r.usage_unit as string,
    };
    return {
      id: r.id as string,
      name: r.name as string,
      category: (r.category as string | null) ?? null,
      purchaseUnit: m.purchaseUnit,
      purchasePrice: num(r.purchase_price),
      contentPerPurchase: m.contentPerPurchase,
      usageUnit: m.usageUnit,
      pending: r.review_status === "pending",
      unitChoices: unitChoices(m, units),
      ...(() => {
        const brands = brandsByMaterial.get(r.id as string) ?? [];
        const ids = new Set(brands.map((b) => b.id));
        const pick = [activeBrand.get(r.id as string), lastBrand.get(r.id as string)].find((id) => id && ids.has(id)) ?? null;
        return { brands, defaultBrandId: pick };
      })(),
    } satisfies PurchaseMaterialOption;
  });
  const vendors = [
    ...new Set(((vend ?? []) as Record<string, unknown>[]).map((v) => String(v.vendor ?? "").trim()).filter(Boolean)),
  ].slice(0, 12);
  return {
    ok: true,
    data: {
      businessUnit,
      recentExpenses,
      materials,
      vendors,
      usageUnits: [
        { code: "gram", label: "gram" },
        { code: "ml", label: "ml" },
        { code: "pcs", label: "pcs" },
      ],
      access: accessInfo,
    },
  };
}

// ─────────────────────────────────────────────────────────────────────
//  Foto nota + bahan baru
// ─────────────────────────────────────────────────────────────────────

/** Unggah foto nota ke bucket sementara; dipindah ke lampiran buku kas saat nota disimpan. */
export async function uploadPurchaseReceipt(formData: FormData): Promise<ActionResult<{ path: string }>> {
  const businessUnit = formData.get("businessUnit");
  const file = formData.get("file");
  if (typeof businessUnit !== "string" || !businessUnit) return { ok: false, error: "Unit bisnis wajib" };
  if (!(file instanceof File)) return { ok: false, error: "File wajib" };
  const access = await authorizePurchaseAccess(businessUnit);
  if (!access.ok) return { ok: false, error: access.error };
  const gate = { userId: access.auth.userId };
  if (!RECEIPT_TYPES.includes(file.type)) return { ok: false, error: "Foto harus JPG, PNG, atau WEBP" };
  if (file.size > RECEIPT_MAX) return { ok: false, error: "Foto maksimal 5 MB" };
  const admin = createAdminClient();
  const acct = access.auth.acct;
  const ext = file.type === "image/png" ? "png" : file.type === "image/webp" ? "webp" : "jpg";
  const path = `${acct.id}/purchase-tmp/${gate.userId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
  const { error } = await admin.storage.from(TMP_BUCKET).upload(path, Buffer.from(await file.arrayBuffer()), {
    contentType: file.type,
  });
  if (error) return { ok: false, error: error.message };
  return { ok: true, data: { path } };
}

export async function discardPurchaseReceipt(input: { businessUnit: string; path: string }): Promise<ActionResult> {
  const access = await authorizePurchaseAccess(input.businessUnit);
  if (!access.ok) return { ok: false, error: access.error };
  const gate = { userId: access.auth.userId };
  if (input.path.includes("..") || !input.path.startsWith(`${access.auth.acct.id}/purchase-tmp/${gate.userId}-`))
    return { ok: false, error: "Berkas bukan milikmu" };
  await createAdminClient().storage.from(TMP_BUCKET).remove([input.path]);
  return { ok: true };
}

/**
 * Ajukan bahan baru dari form belanja. Langsung bisa dipakai di nota, berstatus `pending` sampai admin
 * meninjau (merapikan nama/satuan/susut) — sebelum itu jangan dipakai di resep. Nama kembar (tanpa
 * memandang huruf besar/kecil) di brand yang sama mengembalikan bahan yang sudah ada.
 */
export async function proposeMaterial(input: {
  businessUnit: string;
  name: string;
  purchaseUnit: string;
  contentPerPurchase: number;
  usageUnit: string;
  purchasePrice: number;
  /** Kategori baku; kosong = ditebak dari nama. Tak bisa ditebak dan tak dipilih = ditolak (tak boleh tanpa kategori). */
  category?: string | null;
}): Promise<ActionResult<{ id: string; existed: boolean; category: string }>> {
  const gate = await requireProcurementForBu(input.businessUnit);
  if (!gate.ok) return { ok: false, error: gate.error };
  const name = input.name.trim().replace(/\s+/g, " ");
  const purchaseUnit = input.purchaseUnit.trim();
  const usageUnit = input.usageUnit.trim().toLowerCase();
  if (name.length < 2 || name.length > 80) return { ok: false, error: "Nama bahan 2–80 huruf" };
  if (!purchaseUnit || purchaseUnit.length > 20) return { ok: false, error: "Satuan beli wajib (mis. sak, dus, pack)" };
  if (!["gram", "ml", "pcs", "meter"].includes(usageUnit)) return { ok: false, error: "Satuan pakai harus gram, ml, pcs, atau meter" };
  if (!isPurchaseUnit(purchaseUnit)) return { ok: false, error: "Pilih satuan beli dari daftar" };
  if (!(input.contentPerPurchase > 0)) return { ok: false, error: "Isi per satuan beli harus > 0" };
  if (!(input.purchasePrice > 0)) return { ok: false, error: "Harga beli harus > 0" };
  const category = isMaterialCategory(input.category) ? input.category : suggestMaterialCategory(name);
  if (!category) return { ok: false, error: "Pilih kategori bahan" };

  const admin = createAdminClient();
  const { data: dup } = await admin
    .from("costing_materials" as never)
    .select("id, category")
    .eq("business_unit", input.businessUnit)
    // % dan _ pada nama bukan wildcard: di-escape supaya "tepung_" tidak cocok dengan "tepung terigu".
    .ilike("name", name.replace(/[\\%_]/g, (c) => `\\${c}`))
    .maybeSingle();
  if (dup) {
    const d = dup as { id: string; category: string | null };
    return { ok: true, data: { id: d.id, existed: true, category: d.category ?? category } };
  }

  const { data, error } = await admin
    .from("costing_materials" as never)
    .insert({
      business_unit: input.businessUnit,
      name,
      category,
      purchase_unit: purchaseUnit,
      purchase_price: round2(input.purchasePrice),
      content_per_purchase: input.contentPerPurchase,
      usage_unit: usageUnit,
      review_status: "pending",
      proposed_by: gate.userId,
      created_by: gate.userId,
    } as never)
    .select("id")
    .single();
  if (error || !data) return { ok: false, error: error?.message ?? "Gagal mengajukan bahan" };
  await admin.from("costing_material_changes" as never).insert({
    material_id: (data as { id: string }).id,
    business_unit: input.businessUnit,
    material_name: name,
    action: "create",
    changes: {
      purchase_unit: { from: null, to: purchaseUnit },
      content_per_purchase: { from: null, to: input.contentPerPurchase },
      usage_unit: { from: null, to: usageUnit },
      purchase_price: { from: null, to: input.purchasePrice },
    },
    sensitive: false,
    changed_by: gate.userId,
  } as never);
  revalidateAll();
  return { ok: true, data: { id: (data as { id: string }).id, existed: false, category } };
}

// ─────────────────────────────────────────────────────────────────────
//  Simpan nota
// ─────────────────────────────────────────────────────────────────────

export type PurchaseLineInput =
  | {
      kind: "bahan";
      materialId: string;
      qty: number;
      unit: string;
      total: number;
      /** Merek terdaftar (opsional). */
      brandId?: string | null;
      /** Merek baru: dibuat di server dalam satu paket dengan nota (opsional; diabaikan bila brandId ada). */
      newBrandName?: string | null;
      /**
       * Status barang baris ini: "langsung" (sudah di tangan, langsung menambah stok) atau "dipesan" (belum tiba, stok
       * bertambah saat dikonfirmasi tiba). Kosong = ikut `CreatePurchaseInput.delivery`; satu nota boleh campur.
       */
      delivery?: "langsung" | "dipesan";
    }
  | { kind: "lain"; category: string; description: string; total: number };

export interface CreatePurchaseInput {
  businessUnit: string;
  /** Kunci idempotensi dari klien (UUID): kirim ulang karena timeout/klik ganda tidak membuat nota kembar. */
  clientId?: string;
  /** Wajib dipilih eksplisit: dari mana uangnya. */
  moneySource: PurchaseSource;
  /** Wajib bila `moneySource` = "utang": tanggal jatuh tempo (YYYY-MM-DD), tidak lebih awal dari tanggal nota. */
  dueDate?: string;
  receiptPath: string;
  purchaseDate?: string;
  vendor?: string | null;
  notes?: string | null;
  lines: PurchaseLineInput[];
  /**
   * Mode EDIT: nota yang digantikan. Isinya dibalik dulu (buku kas, barang masuk, harga acuan) lalu ditulis ulang dari
   * payload ini — jadi pengalamannya seperti input ulang. Identitas nota (id, pencatat, waktu catat) dipertahankan
   * supaya hitungan kas laci per shift tidak bergeser.
   */
  replaceId?: string;
  /** Mode edit: pakai foto nota yang sudah tersimpan (tanpa unggah baru). */
  keepReceipt?: boolean;
  /**
   * Edit dari halaman Audit: petugas pengadaan cabang ini boleh mengoreksi nota siapa pun (bukan hanya pencatatnya di hari
   * yang sama), kecuali nota uang laci. Tanpa flag ini aturan lama berlaku.
   */
  viaAudit?: boolean;
  /**
   * Status bawaan untuk baris bahan yang tak menyebut `delivery` sendiri. "langsung" (bawaan): barang sudah di tangan,
   * langsung menambah stok. "dipesan": sudah dibayar/dipesan tetapi belum tiba, stok baru bertambah saat dikonfirmasi tiba
   * (lead time terukur dari sini). Mode edit tanpa nilai ini mempertahankan status pesanan lama.
   */
  delivery?: "langsung" | "dipesan";
}

interface OldSnapshot {
  head: Record<string, unknown>;
  lines: Record<string, unknown>[];
  txs: Record<string, unknown>[];
  receipts: Record<string, unknown>[];
}

async function loadOldSnapshot(admin: Admin, id: string): Promise<OldSnapshot | null> {
  const { data: head } = await admin.from("procurement_purchases" as never).select("*").eq("id", id).maybeSingle();
  if (!head) return null;
  const { data: lineRows } = await admin.from("procurement_purchase_lines" as never).select("*").eq("purchase_id", id);
  const lines = (lineRows ?? []) as Record<string, unknown>[];
  const txIds = lines.map((l) => l.cashflow_transaction_id as string | null).filter((v): v is string => !!v);
  const lineIds = lines.map((l) => l.id as string);
  const [{ data: txs }, { data: recs }] = await Promise.all([
    txIds.length ? admin.from("cashflow_transactions").select("*").in("id", txIds) : Promise.resolve({ data: [] }),
    lineIds.length
      ? admin.from("costing_material_receipts" as never).select("*").in("purchase_line_id", lineIds)
      : Promise.resolve({ data: [] }),
  ]);
  return {
    head: head as Record<string, unknown>,
    lines,
    txs: (txs ?? []) as unknown as Record<string, unknown>[],
    receipts: (recs ?? []) as unknown as Record<string, unknown>[],
  };
}

interface Created {
  brandIds: string[];
  txIds: string[];
  txFiles: string[];
  receiptIds: string[];
  filePaths: string[];
}

/**
 * Pembungkus: error tak terduga (jaringan, penyimpanan) di tengah penulisan tidak boleh meninggalkan nota setengah
 * jadi — apalagi pada mode edit, saat nota lama sudah dibalik. `ctx.rollback` diisi begitu fase tulis dimulai.
 */
export async function createPurchase(
  input: CreatePurchaseInput
): Promise<ActionResult<{ id: string; total: number; flagged: number; newBrands?: { materialId: string; id: string; name: string }[] }>> {
  const ctx: { rollback?: () => Promise<void> } = {};
  try {
    return await createPurchaseImpl(input, ctx);
  } catch (e) {
    try {
      await ctx.rollback?.();
    } catch {
      // Pembatalan terbaik-usaha.
    }
    return { ok: false, error: e instanceof Error ? e.message : "Gagal menyimpan nota" };
  }
}

async function createPurchaseImpl(
  input: CreatePurchaseInput,
  ctx: { rollback?: () => Promise<void> }
): Promise<ActionResult<{ id: string; total: number; flagged: number; newBrands?: { materialId: string; id: string; name: string }[] }>> {
  if (!["pengadaan", "laci", "shopee", "rekening", "utang"].includes(input.moneySource))
    return { ok: false, error: "Pilih sumber uangnya dulu" };
  const access = await authorizePurchaseAccess(input.businessUnit);
  if (!access.ok) return { ok: false, error: access.error };
  const { auth } = access;
  const gate = { userId: auth.userId };
  if (input.moneySource !== "laci" && !auth.isStaff)
    return { ok: false, error: "Forbidden" };
  const writeLedger = input.moneySource === "pengadaan" || input.moneySource === "laci";
  if (input.moneySource === "laci" && auth.drawer.state === "unknown")
    return {
      ok: false,
      error: "Isi laci cabang ini belum bisa dihitung — pakai uang pengadaan dulu",
    };
  if (!auth.isStaff && input.lines.some((l) => l.kind === "bahan"))
    return { ok: false, error: "Bahan baku dicatat oleh petugas pengadaan" };
  if (!Array.isArray(input.lines) || input.lines.length === 0) return { ok: false, error: "Isi minimal satu baris" };
  if (input.lines.length > MAX_LINES) return { ok: false, error: `Maksimal ${MAX_LINES} baris per nota` };

  const admin = createAdminClient();
  const acct = auth.acct;

  // Mode edit: muat nota lama + cek hak. Aturan sama dengan hapus: admin kapan saja; pencatatnya sendiri hanya di hari
  // yang sama, dan nota uang laci hanya selama shift-nya masih berjalan.
  const replaceId = input.replaceId ?? null;
  let old: OldSnapshot | null = null;
  if (replaceId) {
    old = await loadOldSnapshot(admin, replaceId);
    if (!old || old.head.business_unit !== input.businessUnit) return { ok: false, error: "Nota tidak ditemukan" };
    const auditEdit =
      input.viaAudit === true && auth.isStaff && old.head.money_source !== "laci" && input.moneySource !== "laci";
    if (!auth.isAdmin && !auditEdit) {
      const createdAt = old.head.created_at as string;
      if (old.head.created_by !== gate.userId) return { ok: false, error: "Hanya pencatatnya yang bisa mengubah nota" };
      if (jakartaDateString(new Date(createdAt)) !== jakartaDateString(new Date()))
        return { ok: false, error: "Hanya bisa diubah di hari yang sama — minta owner untuk koreksi" };
      if (old.head.money_source === "laci" || input.moneySource === "laci") {
        const sh = auth.shift;
        if (!sh || new Date(createdAt).getTime() < new Date(sh.openedAt).getTime())
          return { ok: false, error: "Nota uang laci hanya bisa diubah selama shift-nya masih berjalan — minta owner untuk koreksi" };
      }
    }
  }
  const keepReceipt = !!old && input.keepReceipt === true;
  if (
    !keepReceipt &&
    (!input.receiptPath ||
      input.receiptPath.includes("..") ||
      !input.receiptPath.startsWith(`${acct.id}/purchase-tmp/${gate.userId}-`))
  ) {
    return { ok: false, error: "Foto nota wajib — ambil foto notanya dulu" };
  }
  const oldDate = old ? (old.head.purchase_date as string) : null;

  const now = new Date();
  const today = jakartaDateString(now);
  const date = input.purchaseDate || today;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return { ok: false, error: "Tanggal tidak valid" };
  if (date > today) return { ok: false, error: "Tanggal nota tidak boleh di masa depan" };
  // Uang laci selalu "hari ini": kas laci dihitung dari saat dicatat (shift berjalan). Nota susulan dengan tanggal
  // kemarin akan terhitung di hitungan shift hari ini dan memunculkan selisih palsu.
  // (Edit nota uang laci yang tanggalnya tidak diubah dikecualikan: tanggalnya memang sudah "hari itu".)
  const isCredit = input.moneySource === "utang";
  if (isCredit) {
    if (!input.vendor?.trim()) return { ok: false, error: "Isi nama toko/supplier — supaya jelas siapa yang ditagih" };
    if (!input.dueDate || !/^\d{4}-\d{2}-\d{2}$/.test(input.dueDate)) return { ok: false, error: "Isi tanggal jatuh tempo" };
    if (input.dueDate < date) return { ok: false, error: "Jatuh tempo tidak boleh lebih awal dari tanggal nota" };
    if (input.dueDate > addCalendarDays(today, 365)) return { ok: false, error: "Jatuh tempo terlalu jauh — periksa lagi" };
  }
  if (old && old.head.money_source === "utang" && !isCredit)
    return { ok: false, error: 'Untuk melunasi nota ini pakai tombol "Bayar", bukan edit' };
  // Nota yang dulu bayar-nanti dan sudah lunas: tanggal bayar dibawa saat diedit, supaya baris kas tetap di bulan bayar.
  const carryPaid = !!old && !isCredit && old.head.due_date != null;
  const ledgerDate = carryPaid && old!.head.paid_date ? (old!.head.paid_date as string) : date;
  const sameAsOldLaci = !!old && old.head.money_source === "laci" && date === oldDate;
  if (input.moneySource === "laci" && date !== today && !sameAsOldLaci)
    return { ok: false, error: "Pengeluaran uang laci hanya bisa dicatat untuk hari ini" };

  // Validasi + hitung ulang tiap baris di server.
  const units = await fetchUnitsMap(admin);
  const matIds = [...new Set(input.lines.flatMap((l) => (l.kind === "bahan" ? [l.materialId] : [])))];
  const matById = new Map<string, Record<string, unknown>>();
  if (matIds.length > 0) {
    const { data: mats } = await admin
      .from("costing_materials" as never)
      .select("id, business_unit, name, purchase_unit, purchase_price, content_per_purchase, usage_unit, is_active, review_status, shopee_url")
      .in("id", matIds);
    for (const m of (mats ?? []) as Record<string, unknown>[]) matById.set(m.id as string, m);
  }
  type ProcRow = Awaited<ReturnType<typeof loadBrandProcurement>>["rows"][number];
  const loadProcRows = async (): Promise<Map<string, ProcRow>> =>
    matIds.length
      ? new Map(
          (await loadBrandProcurement(admin, { businessUnit: input.businessUnit, includeUntracked: true })).rows.map((r) => [
            r.material.id,
            r,
          ])
        )
      : new Map();
  // Edit: stok perkiraan baru dimuat SETELAH nota lama dibalik (barang masuk lama tidak boleh terhitung dua kali).
  let procRows: Map<string, ProcRow> = old ? new Map() : await loadProcRows();

  interface Calc {
    sort: number;
    kind: "bahan" | "lain";
    category: string;
    description: string;
    total: number;
    materialId: string | null;
    qtyInput: number | null;
    unitInput: string | null;
    qtyPurchase: number | null;
    qtyUsage: number | null;
    unitPriceUsage: number | null;
    mat: Record<string, unknown> | null;
    qtyLabel: string | null;
    brandId: string | null;
    newBrandName: string | null;
    /** Status yang diminta baris ini (null = ikut bawaan nota). */
    deliveryReq: "langsung" | "dipesan" | null;
  }
  const calcs: Calc[] = [];
  let sort = 0;
  for (const l of input.lines) {
    const total = round2(Number(l.total));
    if (!Number.isFinite(total) || total <= 0) return { ok: false, error: "Total tiap baris harus > 0" };
    if (total > 500_000_000) return { ok: false, error: "Nominal terlalu besar — periksa lagi" };
    if (l.kind === "lain") {
      if (!EXPENSE_CATEGORY_VALUES.includes(l.category)) return { ok: false, error: "Kategori tidak dikenal" };
      const description = l.description.trim();
      if (description.length < 2 || description.length > 120) return { ok: false, error: "Keterangan 2–120 huruf" };
      calcs.push({
        sort: sort++,
        kind: "lain",
        category: l.category,
        description,
        total,
        materialId: null,
        qtyInput: null,
        unitInput: null,
        qtyPurchase: null,
        qtyUsage: null,
        unitPriceUsage: null,
        mat: null,
        qtyLabel: null,
        brandId: null,
        newBrandName: null,
        deliveryReq: null,
      });
    } else {
      if (l.delivery != null && l.delivery !== "langsung" && l.delivery !== "dipesan")
        return { ok: false, error: "Status barang tidak dikenal" };
      const mat = matById.get(l.materialId);
      // Bahan dari brand lain diperlakukan sama dengan "tidak ada" — jangan jadi oracle.
      if (!mat || mat.business_unit !== input.businessUnit || mat.is_active !== true)
        return { ok: false, error: "Ada bahan yang tidak valid untuk cabang ini" };
      const mu = {
        purchaseUnit: mat.purchase_unit as string,
        contentPerPurchase: num(mat.content_per_purchase),
        usageUnit: mat.usage_unit as string,
      };
      const conv = convertQty(Number(l.qty), l.unit, mu, units);
      if (!conv) return { ok: false, error: `Jumlah/satuan "${mat.name}" tidak bisa dikonversi` };
      // Merek opsional: yang terdaftar harus milik bahan ini; merek baru cukup nama (dibuat saat menulis).
      let brandId: string | null = null;
      let newBrandName: string | null = null;
      if (l.brandId) {
        if (!(await brandBelongsToMaterial(admin, l.brandId, l.materialId))) return { ok: false, error: "Merek tidak cocok dengan bahan" };
        brandId = l.brandId;
      } else if (l.newBrandName?.trim()) {
        const nm = cleanBrandName(l.newBrandName);
        const bad = brandNameError(nm);
        if (bad) return { ok: false, error: bad };
        newBrandName = nm;
      }
      calcs.push({
        sort: sort++,
        kind: "bahan",
        category: "Cost of Goods Sold",
        description: `Beli ${mat.name} ${Number(l.qty).toLocaleString("id-ID")} ${l.unit}`,
        total,
        materialId: l.materialId,
        qtyInput: Number(l.qty),
        unitInput: l.unit,
        qtyPurchase: conv.qtyPurchaseUnits,
        qtyUsage: conv.qtyUsageUnits,
        unitPriceUsage: unitPriceUsage(total, conv.qtyUsageUnits),
        mat,
        qtyLabel: `${Number(l.qty).toLocaleString("id-ID")} ${l.unit}`,
        brandId,
        newBrandName,
        deliveryReq: l.delivery ?? null,
      });
    }
  }
  const grandTotal = round2(calcs.reduce((s, c) => s + c.total, 0));

  // ── Tulis ──
  const created: Created = { brandIds: [], txIds: [], txFiles: [], receiptIds: [], filePaths: [] };
  const priceUndo: { materialId: string; before: number; after: number; priceUpdatedAt: string }[] = [];
  const clientId = !old && input.clientId && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.clientId) ? input.clientId : null;
  if (clientId) {
    const { data: existing } = await admin
      .from("procurement_purchases" as never)
      .select("id, total, created_by")
      .eq("id", clientId)
      .maybeSingle();
    const ex = existing as { id: string; total: number | string; created_by: string | null } | null;
    // Sudah tersimpan (percobaan sebelumnya berhasil): jawab sukses, jangan menulis ulang.
    if (ex && ex.created_by === gate.userId) return { ok: true, data: { id: ex.id, total: num(ex.total), flagged: 0 } };
    if (ex) return { ok: false, error: "Nota dengan kode ini sudah ada" };
  }
  if (input.moneySource === "laci" && (input.delivery === "dipesan" || calcs.some((c) => c.deliveryReq === "dipesan")))
    return { ok: false, error: "Uang laci hanya untuk belanja yang barangnya langsung di tangan" };
  const purchaseId = replaceId ?? clientId ?? crypto.randomUUID();
  // Pesanan dalam perjalanan: edit tanpa pilihan eksplisit mempertahankan status lama.
  const oldInTransit = (old?.receipts ?? []).filter((r) => r.arrived_at == null);
  // Bawaan nota untuk baris tanpa status sendiri. Uang laci selalu "di tangan".
  const defaultInTransit =
    input.moneySource === "laci" ? false : input.delivery ? input.delivery === "dipesan" : oldInTransit.length > 0;
  const lineInTransit = (c: Calc) =>
    c.kind !== "bahan" ? false : input.moneySource === "laci" ? false : c.deliveryReq ? c.deliveryReq === "dipesan" : defaultInTransit;
  const orderedAtIso = (oldInTransit[0]?.ordered_at as string | undefined) ?? now.toISOString();
  // Mode edit: identitas & waktu catat nota lama dipertahankan (hitungan kas laci per shift dikunci dari created_at).
  const purchaseTime = old ? ((old.head.purchase_time as string | null) ?? jakartaHHMM(now)) : jakartaHHMM(now);
  const ownerId = old ? ((old.head.created_by as string | null) ?? gate.userId) : gate.userId;
  const ledgerCreatedAt =
    old && old.head.money_source === input.moneySource ? (old.head.created_at as string) : now.toISOString();
  let reverted = false;
  const priceReverts: { materialId: string; from: number; to: number }[] = [];
  const restoreOld = async () => {
    if (!old || !reverted) return;
    try {
      await admin.from("procurement_purchases" as never).insert(old.head as never);
      if (old.txs.length)
        await admin.from("cashflow_transactions").insert(
          old.txs.map(stripTx) as never
        );
      if (old.receipts.length)
        await admin
          .from("costing_material_receipts" as never)
          .insert(old.receipts.map((r) => ({ ...r, purchase_line_id: null })) as never);
      if (old.lines.length) await admin.from("procurement_purchase_lines" as never).insert(old.lines as never);
      for (const r of old.receipts) {
        if (r.purchase_line_id)
          await admin
            .from("costing_material_receipts" as never)
            .update({ purchase_line_id: r.purchase_line_id } as never)
            .eq("id", r.id as string);
      }
      for (const pr of priceReverts) {
        await admin
          .from("costing_materials" as never)
          .update({ purchase_price: pr.from } as never)
          .eq("id", pr.materialId)
          .eq("purchase_price", pr.to);
      }
    } catch {
      // Pemulihan terbaik-usaha: kegagalan di sini tak boleh menutupi error aslinya.
    }
  };
  const rollback = async () => {
    for (const u of priceUndo.reverse()) {
      await admin
        .from("costing_materials" as never)
        .update({ purchase_price: u.before, price_updated_at: u.priceUpdatedAt } as never)
        .eq("id", u.materialId);
    }
    if (created.receiptIds.length) await admin.from("costing_material_receipts" as never).delete().in("id", created.receiptIds);
    if (created.brandIds.length) await admin.from("costing_material_brands" as never).delete().in("id", created.brandIds);
    if (created.txIds.length) await admin.from("cashflow_transactions").delete().in("id", created.txIds);
    // Mode edit: sebelum nota lama dibalik, baris dengan id ini ADALAH nota lama — jangan dihapus.
    if (!old || reverted) await admin.from("procurement_purchases" as never).delete().eq("id", purchaseId);
    const files = [...created.txFiles, ...created.filePaths];
    if (files.length) await admin.storage.from(RECEIPT_BUCKET).remove(files);
    await restoreOld();
  };
  ctx.rollback = rollback;
  const stripTx = (t: Record<string, unknown>) => {
    const rest = { ...t };
    delete rest.effective_period; // kolom turunan: tak boleh diisi eksplisit
    return rest;
  };

  const srcBucket = keepReceipt ? RECEIPT_BUCKET : TMP_BUCKET;
  const srcPath = keepReceipt ? (old!.head.receipt_path as string) : input.receiptPath;
  const ext = srcPath.split(".").pop() ?? "jpg";
  // Salinan dibuat di sisi Storage (tanpa mengunduh foto ke server): setiap simpan/edit nota dulu
  // mengunduh foto penuh lalu mengunggahnya N+1 kali, dan unduhan itulah yang membebani egress.
  const upload = async (path: string) =>
    admin.storage.from(srcBucket).copy(srcPath, path, { destinationBucket: RECEIPT_BUCKET });

  const mainPath = `${acct.id}/purchase-${purchaseId}/${Date.now()}.${ext}`;
  const up0 = await upload(mainPath);
  if (up0.error) return { ok: false, error: "Foto nota tidak ditemukan — ambil ulang fotonya" };
  created.filePaths.push(mainPath);

  if (old) {
    // Balik nota lama: buku kas dulu, lalu nota (baris + barang masuk ikut terhapus lewat cascade), lalu harga acuan.
    const oldTxIds = old.txs.map((t) => t.id as string);
    if (oldTxIds.length) {
      const { error } = await admin.from("cashflow_transactions").delete().in("id", oldTxIds);
      if (error) {
        // Satu perintah hapus (atomik): tak ada yang berubah, cukup bersihkan foto baru.
        await admin.storage.from(RECEIPT_BUCKET).remove(created.filePaths);
        return { ok: false, error: error.message };
      }
    }
    const { error: delErr } = await admin.from("procurement_purchases" as never).delete().eq("id", purchaseId);
    if (delErr) {
      // Buku kas lama sudah terhapus tapi nota belum: kembalikan baris buku kas dari snapshot.
      if (old.txs.length) await admin.from("cashflow_transactions").insert(old.txs.map(stripTx) as never);
      await admin.storage.from(RECEIPT_BUCKET).remove(created.filePaths);
      return { ok: false, error: delErr.message };
    }
    reverted = true;
    for (const l of [...old.lines].sort((a, b) => num(b.sort_order) - num(a.sort_order))) {
      if (!l.material_id || l.ref_price_before == null || l.ref_price_after == null) continue;
      if (round2(num(l.ref_price_before)) === round2(num(l.ref_price_after))) continue;
      const { data: mat } = await admin
        .from("costing_materials" as never)
        .select("purchase_price, content_per_purchase")
        .eq("id", l.material_id as string)
        .maybeSingle();
      const mrow = mat as Record<string, unknown> | null;
      if (mrow && round2(num(mrow.purchase_price)) === round2(num(l.ref_price_after))) {
        await admin
          .from("costing_materials" as never)
          .update({ purchase_price: num(l.ref_price_before), price_updated_at: new Date().toISOString() } as never)
          .eq("id", l.material_id as string);
        priceReverts.push({
          materialId: l.material_id as string,
          from: num(l.ref_price_after),
          to: num(l.ref_price_before),
        });
      }
    }
    procRows = await loadProcRows();
    // Harga acuan di master bisa berubah oleh pembalikan di atas: muat ulang supaya acuan baru dihitung dari yang benar.
    if (matIds.length) {
      const { data: fresh } = await admin
        .from("costing_materials" as never)
        .select("id, purchase_price, price_updated_at")
        .in("id", matIds);
      for (const m of (fresh ?? []) as Record<string, unknown>[]) {
        const cur = matById.get(m.id as string);
        if (cur) {
          cur.purchase_price = m.purchase_price;
          cur.price_updated_at = m.price_updated_at;
        }
      }
    }
  }

  const { error: hErr } = await admin.from("procurement_purchases" as never).insert({
    id: purchaseId,
    business_unit: input.businessUnit,
    bank_account_id: acct.id,
    purchase_date: date,
    purchase_time: purchaseTime,
    vendor: input.vendor?.trim() || null,
    total: grandTotal,
    receipt_path: mainPath,
    notes: input.notes?.trim() || null,
    money_source: input.moneySource,
    ...(isCredit
      ? { due_date: input.dueDate }
      : carryPaid
        ? {
            due_date: old!.head.due_date,
            paid_date: old!.head.paid_date,
            paid_by: old!.head.paid_by,
            payment_proof_path: old!.head.payment_proof_path,
          }
        : {}),
    created_by: ownerId,
    ...(old ? { created_at: old.head.created_at as string } : {}),
  } as never);
  if (hErr) {
    await rollback();
    return { ok: false, error: hErr.message };
  }

  // Statement kas bulan nota (tidak diperlukan untuk Saldo Shopee: tanpa baris buku kas).
  let statementId: string | null = null;
  let txSort = 0;
  if (writeLedger) {
    const [y, m] = ledgerDate.split("-").map(Number);
    const { data: stmt } = await admin
      .from("cashflow_statements")
      .select("id")
      .eq("bank_account_id", acct.id)
      .eq("period_year", y)
      .eq("period_month", m)
      .maybeSingle();
    statementId = stmt?.id ?? null;
    if (!statementId) {
      const { data: ns, error } = await admin
        .from("cashflow_statements")
        .insert({
          bank_account_id: acct.id,
          period_month: m,
          period_year: y,
          opening_balance: 0,
          closing_balance: 0,
          status: "draft",
          created_by: gate.userId,
        })
        .select("id")
        .single();
      if (error || !ns) {
        await rollback();
        return { ok: false, error: error?.message ?? "Gagal membuat statement kas" };
      }
      statementId = ns.id;
    }
    const { data: maxRow } = await admin
      .from("cashflow_transactions")
      .select("sort_order")
      .eq("statement_id", statementId)
      .order("sort_order", { ascending: false })
      .limit(1)
      .maybeSingle();
    txSort = (maxRow?.sort_order ?? -1) + 1;
  }

  // Isi laci bisa berubah status sejak form dibuka (mis. shift baru dibuka lalu langsung ditutup
  // tanpa hitungan tutup): cek ulang, bukan dipin ke shift yang sama — laci tetap sah dipakai baik
  // shift sedang berjalan maupun dari hitungan tutup shift terakhir (lihat `authorizePurchaseAccess`).
  if (input.moneySource === "laci") {
    const nowDrawer = await currentDrawerCash(admin, acct.id);
    if (nowDrawer.state === "unknown") {
      await rollback();
      return { ok: false, error: "Isi laci cabang ini tidak bisa dihitung lagi — pakai uang pengadaan atau minta owner." };
    }
  }

  const { data: me } = await admin.from("profiles").select("full_name, nickname").eq("id", ownerId).maybeSingle();
  const actor = me?.nickname || me?.full_name || "petugas pengadaan";
  const vendorLabel = input.vendor?.trim() ? ` · ${input.vendor.trim()}` : "";

  // Tahan harga per bahan di memori supaya beberapa baris bahan yang sama saling menyambung.
  const runningPrice = new Map<string, number>();
  const runningStock = new Map<string, number | null>();
  let flagged = 0;

  // Merek baru dari baris nota dibuat sekarang (di dalam paket penulisan, ikut dibatalkan bila nota gagal).
  const newBrandIds = new Map<string, string>();
  const newBrandsOut: { materialId: string; id: string; name: string }[] = [];
  for (const c of calcs) {
    if (c.kind !== "bahan" || !c.materialId || c.brandId || !c.newBrandName) continue;
    const key = c.materialId + "|" + c.newBrandName.toLowerCase();
    let id = newBrandIds.get(key);
    if (!id) {
      const r = await findOrCreateBrand(admin, { materialId: c.materialId, businessUnit: input.businessUnit, name: c.newBrandName, userId: gate.userId });
      if (!r.ok) {
        await rollback();
        return { ok: false, error: r.error };
      }
      id = r.id;
      if (r.created) {
        created.brandIds.push(id);
        newBrandsOut.push({ materialId: c.materialId, id, name: c.newBrandName });
      }
      newBrandIds.set(key, id);
    }
    c.brandId = id;
  }

  for (const c of calcs) {
    let txId: string | null = null;
    if (writeLedger && statementId) {
    const { data: tx, error: txErr } = await admin
      .from("cashflow_transactions")
      .insert({
        statement_id: statementId,
        transaction_date: ledgerDate,
        transaction_time: purchaseTime,
        created_at: ledgerCreatedAt,
        description: `${c.description}${vendorLabel}`,
        notes:
          old && old.head.money_source === input.moneySource && typeof old.txs[0]?.notes === "string"
            ? (old.txs[0].notes as string)
            : input.moneySource === "laci"
            ? `Pengeluaran uang laci · dicatat ${actor}${auth.shift ? ` · kasir shift ${auth.shift.cashierName}` : ""} — nota terlampir`
            : `Nota pengadaan · dicatat ${actor} — nota terlampir`,
        debit: c.total,
        credit: 0,
        running_balance: null,
        category: c.category,
        branch: acct.branch,
        sort_order: txSort++,
        // Uang pengadaan dibawa tim pengadaan (tidak menyentuh laci); uang laci mengurangi kas laci shift ini.
        drawer_neutral: input.moneySource === "pengadaan",
      })
      .select("id")
      .single();
    if (txErr || !tx) {
      await rollback();
      return { ok: false, error: txErr?.message ?? "Gagal mencatat ke buku kas" };
    }
    created.txIds.push(tx.id);
    const txFile = `${acct.id}/${tx.id}-${Date.now()}.${ext}`;
    const up = await upload(txFile);
    if (up.error) {
      await rollback();
      return { ok: false, error: up.error.message };
    }
    created.txFiles.push(txFile);
    const { error: attErr } = await admin.from("cashflow_transactions").update({ attachment_path: txFile }).eq("id", tx.id);
    if (attErr) {
      await rollback();
      return { ok: false, error: attErr.message };
    }
    txId = tx.id;
    }

    let receiptId: string | null = null;
    let refBefore: number | null = null;
    let refAfter: number | null = null;
    let flag: "ok" | "tinjau" = "ok";

    if (c.kind === "bahan" && c.mat && c.materialId && c.qtyPurchase && c.qtyUsage) {
      const content = num(c.mat.content_per_purchase);
      const paidPerPurchase = c.total / c.qtyPurchase;
      const ref = runningPrice.get(c.materialId) ?? num(c.mat.purchase_price);
      const pending = c.mat.review_status === "pending";
      const dev = pending ? null : priceDeviation(c.unitPriceUsage ?? 0, ref / content);
      const stock = runningStock.has(c.materialId)
        ? runningStock.get(c.materialId)!
        : (procRows.get(c.materialId)?.metrics.onHand ?? null);

      refBefore = round2(ref);
      if (needsPriceReview(dev)) {
        flag = "tinjau";
        flagged++;
        refAfter = refBefore; // harga acuan tidak diubah otomatis
      } else {
        refAfter = round2(
          pending
            ? paidPerPurchase
            : weightedAveragePurchasePrice({
                stockUsage: stock,
                contentPerPurchase: content,
                refPricePerPurchase: ref,
                boughtPurchaseUnits: c.qtyPurchase,
                paidPerPurchaseUnit: paidPerPurchase,
              })
        );
      }
      runningPrice.set(c.materialId, refAfter);
      runningStock.set(c.materialId, (stock ?? 0) + c.qtyUsage);

      const { data: rec, error: recErr } = await admin
        .from("costing_material_receipts" as never)
        .insert({
          business_unit: input.businessUnit,
          material_id: c.materialId,
          qty_purchase_units: c.qtyPurchase,
          content_per_purchase_snapshot: content,
          qty_usage_units: c.qtyUsage,
          unit_price_paid: round2(paidPerPurchase),
          total_paid: c.total,
          supplier: input.vendor?.trim() || null,
          purchase_url_snapshot: (c.mat.shopee_url as string | null) ?? null,
          receipt_date: date,
          receipt_time: purchaseTime,
          notes: "Dari nota belanja pengadaan",
          created_by: ownerId,
          brand_id: c.brandId,
          ...(lineInTransit(c)
            ? {
                ordered_at: orderedAtIso,
                arrived_at: null,
                expected_at: addWorkingDays(
                  date,
                  Math.ceil(procRows.get(c.materialId)?.lead.days ?? DEFAULT_LEAD_TIME_DAYS)
                ),
              }
            : {}),
        } as never)
        .select("id")
        .single();
      if (recErr || !rec) {
        await rollback();
        return { ok: false, error: recErr?.message ?? "Gagal mencatat barang masuk" };
      }
      receiptId = (rec as { id: string }).id;
      created.receiptIds.push(receiptId);
    }

    const { data: line, error: lineErr } = await admin
      .from("procurement_purchase_lines" as never)
      .insert({
        purchase_id: purchaseId,
        sort_order: c.sort,
        kind: c.kind,
        material_id: c.materialId,
        qty_input: c.qtyInput,
        unit_input: c.unitInput,
        qty_purchase_units: c.qtyPurchase,
        qty_usage_units: c.qtyUsage,
        unit_price_usage: c.unitPriceUsage,
        total: c.total,
        category: c.category,
        description: c.description,
        cashflow_transaction_id: txId,
        receipt_id: receiptId,
        brand_id: c.kind === "bahan" ? c.brandId : null,
        ref_price_before: refBefore,
        ref_price_after: refAfter,
        price_flag: flag,
      } as never)
      .select("id")
      .single();
    if (lineErr || !line) {
      await rollback();
      return { ok: false, error: lineErr?.message ?? "Gagal menyimpan baris nota" };
    }
    if (receiptId) {
      const { error: linkErr } = await admin
        .from("costing_material_receipts" as never)
        .update({ purchase_line_id: (line as { id: string }).id } as never)
        .eq("id", receiptId);
      if (linkErr) {
        await rollback();
        return { ok: false, error: linkErr.message };
      }
    }
  }

  // Harga acuan baru diterapkan TERAKHIR (setelah semua tulis berhasil) — satu perubahan per bahan.
  for (const [materialId, finalPrice] of runningPrice) {
    const mat = matById.get(materialId)!;
    const before = round2(num(mat.purchase_price));
    if (finalPrice === before) continue;
    const priceUpdatedAt = new Date().toISOString();
    const { error } = await admin
      .from("costing_materials" as never)
      .update({ purchase_price: finalPrice, price_updated_at: priceUpdatedAt } as never)
      .eq("id", materialId);
    if (error) {
      await rollback();
      return { ok: false, error: error.message };
    }
    priceUndo.push({ materialId, before, after: finalPrice, priceUpdatedAt: String(mat.price_updated_at ?? priceUpdatedAt) });
    await admin.from("costing_material_price_history" as never).insert({
      material_id: materialId,
      purchase_price: finalPrice,
      content_per_purchase: num(mat.content_per_purchase),
      created_by: gate.userId,
    } as never);
  }

  // Semua penulisan sudah berhasil: kegagalan setelah titik ini (bersih-bersih, notifikasi) tak boleh membatalkan nota.
  ctx.rollback = undefined;
  // Riwayat merek yang dipakai mengikuti barang masuk bermerek yang tersisa (termasuk bahan yang baru saja dilepas dari nota ini).
  if (calcs.some((c) => c.brandId) || old?.lines.some((l) => l.brand_id)) {
    const touched = new Set<string>([...matIds, ...(old?.lines.map((l) => l.material_id as string | null).filter((v): v is string => !!v) ?? [])]);
    await Promise.all([...touched].map((id) => rebuildBrandUsage(admin, id).catch(() => undefined)));
  }
  if (!keepReceipt) await admin.storage.from(TMP_BUCKET).remove([input.receiptPath]);
  if (old) {
    // Foto lama baru dibuang setelah semuanya berhasil (foto baru sudah disalin ke jalurnya sendiri).
    const oldFiles = [
      old.head.receipt_path as string,
      ...old.txs.map((t) => t.attachment_path as string | null).filter((v): v is string => !!v),
      ...(old.head.payment_proof_path && !carryPaid ? [old.head.payment_proof_path as string] : []),
    ];
    if (oldFiles.length) await admin.storage.from(RECEIPT_BUCKET).remove(oldFiles);
  }
  // Uang yang diambil owner (Dividend) dicatat petugas: owner langsung diberi tahu supaya bisa mencocokkan.
  const dividend = old ? 0 : calcs.filter((c) => c.category === "Dividend").reduce((sum, c) => sum + c.total, 0);
  if (dividend > 0) {
    try {
      await sendPushToAdmins({
        title: "Uang diambil owner dicatat",
        body: `${input.businessUnit.replace("Haengbocake ", "")} · Rp ${dividend.toLocaleString("id-ID")} dicatat sebagai Dividend`,
        url: "/admin/costing/pengadaan/nota",
      });
    } catch {
      // Notifikasi gagal tak boleh membatalkan nota yang sudah tersimpan.
    }
  }
  revalidateAll();
  return { ok: true, data: { id: purchaseId, total: grandTotal, flagged, newBrands: newBrandsOut } };
}

// ─────────────────────────────────────────────────────────────────────
//  Riwayat & ringkasan
// ─────────────────────────────────────────────────────────────────────

export interface PurchaseLineView {
  id: string;
  kind: "bahan" | "lain";
  description: string;
  category: string;
  total: number;
  materialName: string | null;
  qtyLabel: string | null;
  /** Rp per satuan pakai yang dibayar. */
  unitPriceUsage: number | null;
  usageUnit: string | null;
  priceFlag: "ok" | "tinjau";
  /** Selisih relatif vs harga acuan saat dibeli (+0,2 = 20% lebih mahal). */
  deviation: number | null;
  /** Merek yang dicatat pada baris ini (null = tanpa merek). */
  brandId: string | null;
  brandName: string | null;
  /** Data mentah untuk mengedit nota (bahan: id + jumlah + satuan yang diketik). */
  materialId: string | null;
  qtyInput: number | null;
  unitInput: string | null;
  /** Barang baris ini dipesan tetapi belum dikonfirmasi tiba (stok belum bertambah). */
  inTransit: boolean;
  /** Perkiraan tiba (YYYY-MM-DD) bila masih dalam perjalanan. */
  expectedAt: string | null;
}

export interface PurchaseView {
  id: string;
  businessUnit: string;
  purchaseDate: string;
  purchaseTime: string | null;
  vendor: string | null;
  total: number;
  notes: string | null;
  createdByName: string | null;
  createdAt: string;
  receiptUrl: string | null;
  canDelete: boolean;
  /** Edit semua isi nota (seperti input ulang). Aturan sama dengan canDelete. */
  canEdit: boolean;
  /** Sama aturan dengan canDelete: admin kapan saja, pencatatnya sendiri hanya di hari yang sama. */
  canChangeSource: boolean;
  /** Boleh diedit dari halaman Audit (petugas/admin cabang ini, selain nota uang laci). */
  canAuditEdit: boolean;
  /** Kapan nota ditandai "Sesuai" oleh auditor (null = belum diaudit). */
  auditedAt: string | null;
  auditedByName: string | null;
  moneySource: PurchaseSource;
  /** Jatuh tempo (nota bayar-nanti, belum maupun sudah lunas); null = bukan nota bayar-nanti. */
  dueDate: string | null;
  /** Tanggal pelunasan; null = belum dibayar atau bukan nota bayar-nanti. */
  paidDate: string | null;
  paymentProofUrl: string | null;
  lines: PurchaseLineView[];
}

/**
 * `businessUnit` null = semua cabang (hanya admin).
 * `moneySource` menyaring di basis data. `category` menyaring setelah baris nota dimuat (nota yang punya minimal satu
 * baris berkategori itu), jadi `limit` berlaku pada nota SEBELUM disaring kategori: persempit tanggal untuk rentang panjang.
 */
export async function listPurchases(
  businessUnit: string | null,
  opts: { from?: string; to?: string; limit?: number; category?: string; moneySource?: PurchaseSource } = {}
): Promise<ActionResult<PurchaseView[]>> {
  let isAdmin = false;
  let userId = "";
  if (businessUnit) {
    const gate = await requireProcurementForBu(businessUnit);
    if (!gate.ok) return { ok: false, error: gate.error };
    isAdmin = gate.isAdmin;
    userId = gate.userId;
  } else {
    const gate = await requireAdmin();
    if (!gate.ok) return { ok: false, error: gate.error };
    isAdmin = true;
    userId = gate.userId;
  }
  const admin = createAdminClient();
  let q = admin
    .from("procurement_purchases" as never)
    .select("id, business_unit, purchase_date, purchase_time, vendor, total, notes, receipt_path, created_by, created_at, money_source, audited_at, audited_by, due_date, paid_date, payment_proof_path")
    .order("purchase_date", { ascending: false })
    .order("created_at", { ascending: false })
    .limit(Math.min(opts.limit ?? 40, 200));
  if (businessUnit) q = q.eq("business_unit", businessUnit);
  if (opts.from) q = q.gte("purchase_date", opts.from);
  if (opts.to) q = q.lte("purchase_date", opts.to);
  if (opts.moneySource) q = q.eq("money_source", opts.moneySource);
  const { data, error } = await q;
  if (error) return { ok: false, error: error.message };
  let heads = (data ?? []) as Record<string, unknown>[];
  if (heads.length === 0) return { ok: true, data: [] };

  const ids = heads.map((h) => h.id as string);
  const { data: lineRows } = await admin
    .from("procurement_purchase_lines" as never)
    .select("*")
    .in("purchase_id", ids)
    .order("sort_order")
    .limit(10000);
  const lines = (lineRows ?? []) as Record<string, unknown>[];
  if (opts.category) {
    const withCategory = new Set(
      lines.filter((l) => l.category === opts.category).map((l) => l.purchase_id as string)
    );
    heads = heads.filter((h) => withCategory.has(h.id as string));
    if (heads.length === 0) return { ok: true, data: [] };
  }
  const matIds = [...new Set(lines.map((l) => l.material_id as string | null).filter((v): v is string => !!v))];
  const matInfo = new Map<string, { name: string; usageUnit: string; content: number }>();
  if (matIds.length) {
    const { data: mats } = await admin
      .from("costing_materials" as never)
      .select("id, name, usage_unit, content_per_purchase")
      .in("id", matIds);
    for (const m of (mats ?? []) as Record<string, unknown>[])
      matInfo.set(m.id as string, { name: m.name as string, usageUnit: m.usage_unit as string, content: num(m.content_per_purchase) });
  }
  // Barang yang masih dalam perjalanan per baris nota. Diambil lewat pesanan yang belum tiba (jumlahnya kecil), bukan
  // lewat daftar id baris — ratusan id membuat alamat permintaan terlalu panjang.
  const transitByLine = new Map<string, string | null>();
  if (lines.some((l) => l.kind === "bahan")) {
    let tq = admin
      .from("costing_material_receipts" as never)
      .select("purchase_line_id, expected_at")
      .is("arrived_at", null)
      .not("purchase_line_id", "is", null)
      .limit(2000);
    if (businessUnit) tq = tq.eq("business_unit", businessUnit);
    const { data: transit } = await tq;
    for (const r of (transit ?? []) as Record<string, unknown>[]) {
      const id = r.purchase_line_id as string;
      const cur = transitByLine.get(id);
      const exp = (r.expected_at as string | null) ?? null;
      // Tiba sebagian = beberapa pesanan untuk satu baris: pakai perkiraan paling awal.
      transitByLine.set(id, cur == null || (exp != null && exp < cur) ? exp : cur);
    }
  }
  const brandIds = [...new Set(lines.map((l) => l.brand_id as string | null).filter((v): v is string => !!v))];
  const brandNames = new Map<string, string>();
  if (brandIds.length) {
    const { data: bs } = await admin.from("costing_material_brands" as never).select("id, name").in("id", brandIds);
    for (const b of (bs ?? []) as { id: string; name: string }[]) brandNames.set(b.id, b.name);
  }
  const userIds = [
    ...new Set(
      heads.flatMap((h) => [h.created_by as string | null, h.audited_by as string | null]).filter((v): v is string => !!v)
    ),
  ];
  const names = new Map<string, string>();
  if (userIds.length) {
    const { data: ps } = await admin.from("profiles").select("id, full_name, nickname").in("id", userIds);
    for (const p of ps ?? []) names.set(p.id, p.nickname || p.full_name || "—");
  }
  const urls = new Map<string, string>();
  const { data: signed } = await admin.storage
    .from(RECEIPT_BUCKET)
    .createSignedUrls(
      heads.flatMap((h) => [h.receipt_path as string, ...(h.payment_proof_path ? [h.payment_proof_path as string] : [])]),
      3600
    );
  for (const s of signed ?? []) if (s.path && s.signedUrl) urls.set(s.path, s.signedUrl);

  const today = jakartaDateString(new Date());
  const byPurchase = new Map<string, PurchaseLineView[]>();
  for (const l of lines) {
    const info = l.material_id ? matInfo.get(l.material_id as string) : undefined;
    const qtyLabel =
      l.qty_input != null && l.unit_input ? `${num(l.qty_input).toLocaleString("id-ID")} ${l.unit_input}` : null;
    const refBefore = l.ref_price_before == null ? null : num(l.ref_price_before);
    const dev =
      refBefore != null && info && l.unit_price_usage != null
        ? priceDeviation(num(l.unit_price_usage), refBefore / info.content)
        : null;
    const view: PurchaseLineView = {
      id: l.id as string,
      kind: l.kind as "bahan" | "lain",
      description: l.description as string,
      category: l.category as string,
      total: num(l.total),
      materialName: info?.name ?? null,
      qtyLabel,
      unitPriceUsage: l.unit_price_usage == null ? null : num(l.unit_price_usage),
      usageUnit: info?.usageUnit ?? null,
      priceFlag: (l.price_flag as "ok" | "tinjau") ?? "ok",
      deviation: dev,
      brandId: (l.brand_id as string | null) ?? null,
      brandName: l.brand_id ? brandNames.get(l.brand_id as string) ?? null : null,
      materialId: (l.material_id as string | null) ?? null,
      qtyInput: l.qty_input == null ? null : num(l.qty_input),
      unitInput: (l.unit_input as string | null) ?? null,
      inTransit: transitByLine.has(l.id as string),
      expectedAt: transitByLine.get(l.id as string) ?? null,
    };
    const arr = byPurchase.get(l.purchase_id as string) ?? [];
    arr.push(view);
    byPurchase.set(l.purchase_id as string, arr);
  }

  return {
    ok: true,
    data: heads.map((h) => {
      const createdBy = (h.created_by as string | null) ?? null;
      const sameDay = jakartaDateString(new Date(h.created_at as string)) === today;
      return {
        id: h.id as string,
        businessUnit: h.business_unit as string,
        purchaseDate: h.purchase_date as string,
        purchaseTime: (h.purchase_time as string | null) ?? null,
        vendor: (h.vendor as string | null) ?? null,
        total: num(h.total),
        notes: (h.notes as string | null) ?? null,
        createdByName: createdBy ? names.get(createdBy) ?? null : null,
        createdAt: h.created_at as string,
        receiptUrl: urls.get(h.receipt_path as string) ?? null,
        canDelete: isAdmin || (createdBy === userId && sameDay),
        canEdit: isAdmin || (createdBy === userId && sameDay),
        // Nota Saldo Shopee tidak punya baris buku kas yang bisa dibalik: koreksinya hapus lalu catat ulang.
        canChangeSource: (h.money_source === "pengadaan" || h.money_source === "laci") && (isAdmin || (createdBy === userId && sameDay)),
        canAuditEdit: h.money_source !== "laci",
        auditedAt: (h.audited_at as string | null) ?? null,
        auditedByName: h.audited_by ? names.get(h.audited_by as string) ?? null : null,
        moneySource:
          h.money_source === "laci" || h.money_source === "shopee" || h.money_source === "rekening" || h.money_source === "utang"
            ? h.money_source
            : "pengadaan",
        dueDate: (h.due_date as string | null) ?? null,
        paidDate: (h.paid_date as string | null) ?? null,
        paymentProofUrl: h.payment_proof_path ? urls.get(h.payment_proof_path as string) ?? null : null,
        lines: byPurchase.get(h.id as string) ?? [],
      };
    }),
  };
}

export interface PurchaseSummary {
  from: string;
  to: string;
  noteCount: number;
  total: number;
  byCategory: { category: string; total: number }[];
  flaggedLines: number;
}

/** Ringkasan rentang tanggal untuk header riwayat / monitoring. `businessUnit` null = semua (admin). */
export async function getPurchaseSummary(
  businessUnit: string | null,
  from: string,
  to: string
): Promise<ActionResult<PurchaseSummary>> {
  if (businessUnit) {
    const gate = await requireProcurementForBu(businessUnit);
    if (!gate.ok) return { ok: false, error: gate.error };
  } else {
    const gate = await requireAdmin();
    if (!gate.ok) return { ok: false, error: gate.error };
  }
  const admin = createAdminClient();
  let q = admin
    .from("procurement_purchases" as never)
    .select("id, total")
    .neq("money_source", "utang") // belum dibayar = uang belum keluar
    .gte("purchase_date", from)
    .lte("purchase_date", to)
    .limit(2000);
  if (businessUnit) q = q.eq("business_unit", businessUnit);
  const { data: heads } = await q;
  const hs = (heads ?? []) as Record<string, unknown>[];
  if (hs.length === 0)
    return { ok: true, data: { from, to, noteCount: 0, total: 0, byCategory: [], flaggedLines: 0 } };
  const { data: lines } = await admin
    .from("procurement_purchase_lines" as never)
    .select("category, total, price_flag")
    .in("purchase_id", hs.map((h) => h.id as string))
    .limit(10000);
  const cat = new Map<string, number>();
  let flagged = 0;
  for (const l of (lines ?? []) as Record<string, unknown>[]) {
    cat.set(l.category as string, (cat.get(l.category as string) ?? 0) + num(l.total));
    if (l.price_flag === "tinjau") flagged++;
  }
  return {
    ok: true,
    data: {
      from,
      to,
      noteCount: hs.length,
      total: round2(hs.reduce((s, h) => s + num(h.total), 0)),
      byCategory: [...cat.entries()].map(([category, total]) => ({ category, total: round2(total) })).sort((a, b) => b.total - a.total),
      flaggedLines: flagged,
    },
  };
}

// ─────────────────────────────────────────────────────────────────────
//  Audit nota
// ─────────────────────────────────────────────────────────────────────

/** Tandai nota "Sesuai" (audited=true) atau batalkan tandanya. Petugas pengadaan cabang itu atau admin. */
export async function setPurchaseAudited(id: string, audited: boolean): Promise<ActionResult<{ auditedAt: string | null }>> {
  const admin = createAdminClient();
  const { data: head } = await admin
    .from("procurement_purchases" as never)
    .select("business_unit")
    .eq("id", id)
    .maybeSingle();
  const bu = (head as { business_unit: string } | null)?.business_unit;
  if (!bu) return { ok: false, error: "Nota tidak ditemukan" };
  const gate = await requireProcurementForBu(bu);
  if (!gate.ok) return { ok: false, error: gate.error };
  const auditedAt = audited ? new Date().toISOString() : null;
  const { error } = await admin
    .from("procurement_purchases" as never)
    .update({ audited_at: auditedAt, audited_by: audited ? gate.userId : null } as never)
    .eq("id", id);
  if (error) return { ok: false, error: error.message };
  return { ok: true, data: { auditedAt } };
}

// ─────────────────────────────────────────────────────────────────────
//  Hapus nota
// ─────────────────────────────────────────────────────────────────────

/**
 * Hapus nota beserta baris buku kas, barang masuk, dan fotonya. Petugas hanya bisa menghapus notanya sendiri di
 * hari yang sama; admin kapan saja. Harga acuan bahan dikembalikan HANYA bila belum berubah lagi sejak nota ini.
 */
export async function deletePurchase(id: string): Promise<ActionResult> {
  const admin = createAdminClient();
  const { data: head } = await admin
    .from("procurement_purchases" as never)
    .select("id, business_unit, created_by, created_at, receipt_path, money_source, payment_proof_path")
    .eq("id", id)
    .maybeSingle();
  const h = head as Record<string, unknown> | null;
  if (!h) return { ok: false, error: "Nota tidak ditemukan" };
  const access = await authorizePurchaseAccess(h.business_unit as string);
  if (!access.ok) return { ok: false, error: access.error };
  const gate = { userId: access.auth.userId, isAdmin: access.auth.isAdmin };
  if (!gate.isAdmin) {
    if (h.created_by !== gate.userId) return { ok: false, error: "Hanya pencatatnya yang bisa menghapus" };
    if (jakartaDateString(new Date(h.created_at as string)) !== jakartaDateString(new Date()))
      return { ok: false, error: "Hanya bisa dihapus di hari yang sama — minta owner untuk koreksi" };
    // Nota uang laci mengubah hitungan kas shift: hanya bisa dihapus selama shift yang sama masih berjalan.
    if (h.money_source === "laci") {
      const sh = access.auth.shift;
      if (!sh || new Date(h.created_at as string).getTime() < new Date(sh.openedAt).getTime())
        return { ok: false, error: "Nota uang laci hanya bisa dihapus selama shift-nya masih berjalan — minta owner untuk koreksi" };
    }
  }

  const { data: lineRows } = await admin
    .from("procurement_purchase_lines" as never)
    .select("*")
    .eq("purchase_id", id)
    .order("sort_order", { ascending: false });
  const lines = (lineRows ?? []) as Record<string, unknown>[];

  const txIds = lines.map((l) => l.cashflow_transaction_id as string | null).filter((v): v is string => !!v);
  const files: string[] = [h.receipt_path as string, ...(h.payment_proof_path ? [h.payment_proof_path as string] : [])];
  if (txIds.length) {
    const { data: txs } = await admin.from("cashflow_transactions").select("attachment_path").in("id", txIds);
    for (const t of txs ?? []) if (t.attachment_path) files.push(t.attachment_path);
  }
  // Barang masuk ikut terhapus lewat ON DELETE CASCADE dari baris nota; ledger dihapus eksplisit.
  if (txIds.length) {
    const { error } = await admin.from("cashflow_transactions").delete().in("id", txIds);
    if (error) return { ok: false, error: error.message };
  }
  const { error } = await admin.from("procurement_purchases" as never).delete().eq("id", id);
  if (error) return { ok: false, error: error.message };
  // Kembalikan harga acuan (urutan terbalik) bila belum bergeser lagi — SETELAH penghapusan berhasil, supaya
  // kegagalan hapus tidak meninggalkan harga yang sudah dikembalikan sementara nota masih ada.
  for (const l of lines) {
    if (!l.material_id || l.ref_price_before == null || l.ref_price_after == null) continue;
    if (round2(num(l.ref_price_before)) === round2(num(l.ref_price_after))) continue;
    const { data: mat } = await admin
      .from("costing_materials" as never)
      .select("purchase_price, content_per_purchase")
      .eq("id", l.material_id as string)
      .maybeSingle();
    const mrow = mat as Record<string, unknown> | null;
    if (mrow && round2(num(mrow.purchase_price)) === round2(num(l.ref_price_after))) {
      await admin
        .from("costing_materials" as never)
        .update({ purchase_price: num(l.ref_price_before), price_updated_at: new Date().toISOString() } as never)
        .eq("id", l.material_id as string);
      await admin.from("costing_material_price_history" as never).insert({
        material_id: l.material_id,
        purchase_price: num(l.ref_price_before),
        content_per_purchase: num(mrow.content_per_purchase),
        created_by: gate.userId,
      } as never);
    }
  }

  // Riwayat merek yang dipakai disusun ulang dari barang masuk yang tersisa.
  const brandMats = [...new Set(lines.filter((l) => l.brand_id && l.material_id).map((l) => l.material_id as string))];
  await Promise.all(brandMats.map((m) => rebuildBrandUsage(admin, m).catch(() => undefined)));
  await admin.storage.from(RECEIPT_BUCKET).remove(files);
  revalidateAll();
  return { ok: true };
}

// ─────────────────────────────────────────────────────────────────────
//  Ubah sumber uang nota yang sudah terlanjur disimpan
// ─────────────────────────────────────────────────────────────────────

/**
 * Pindahkan sumber uang nota yang sudah tersimpan (mis. salah pilih "uang pengadaan" padahal uangnya
 * diambil dari laci — lihat komplain Tasya, Okt 2026). Membalik `drawer_neutral` di SEMUA baris buku
 * kas nota ini supaya kas laci ikut terkoreksi, bukan cuma label `money_source`-nya.
 *
 * Aturan sama dengan `deletePurchase`: admin kapan saja, pencatatnya sendiri hanya di hari yang sama.
 * Pindah KE "laci" tambahan syaratnya: nota harus bertanggal hari ini (sama seperti pencatatan laci
 * baru) dan isi laci cabang ini harus bisa dihitung sekarang — kalau tidak, baris lama yang dipindah
 * ke laci akan ikut mempengaruhi jendela kas (`cashMovementInWindow`, dikunci dari `created_at`, bukan
 * `purchase_date`) tanpa ada hitungan tutup shift yang jadi acuan.
 */
export async function updatePurchaseMoneySource(input: { id: string; newSource: MoneySource }): Promise<ActionResult> {
  if (input.newSource !== "pengadaan" && input.newSource !== "laci") return { ok: false, error: "Sumber uang tidak dikenal" };
  // (Saldo Shopee sengaja tak bisa jadi tujuan: lihat `canChangeSource`.)
  const admin = createAdminClient();
  const { data: head } = await admin
    .from("procurement_purchases" as never)
    .select("id, business_unit, created_by, created_at, purchase_date, paid_date, money_source")
    .eq("id", input.id)
    .maybeSingle();
  const h = head as Record<string, unknown> | null;
  if (!h) return { ok: false, error: "Nota tidak ditemukan" };
  if (h.money_source === input.newSource) return { ok: true };
  if (h.money_source === "shopee" || h.money_source === "rekening" || h.money_source === "utang")
    return { ok: false, error: "Nota ini tidak bisa dipindah sumbernya — hapus lalu catat ulang" };

  const access = await authorizePurchaseAccess(h.business_unit as string);
  if (!access.ok) return { ok: false, error: access.error };
  const { auth } = access;
  if (!auth.isAdmin) {
    if (h.created_by !== auth.userId) return { ok: false, error: "Hanya pencatatnya yang bisa mengubah sumber uang" };
    if (jakartaDateString(new Date(h.created_at as string)) !== jakartaDateString(new Date()))
      return { ok: false, error: "Hanya bisa diubah di hari yang sama — minta owner untuk koreksi" };
  }
  if (input.newSource === "laci") {
    // Nota yang dulu bayar-nanti: uangnya keluar pada tanggal bayar, bukan tanggal nota.
    if (((h.paid_date ?? h.purchase_date) as string) !== jakartaDateString(new Date()))
      return { ok: false, error: "Hanya nota bertanggal hari ini yang bisa dipindah ke uang laci" };
    if (auth.drawer.state === "unknown")
      return { ok: false, error: "Isi laci cabang ini belum bisa dihitung — tidak bisa dipindah ke uang laci" };
  }

  const { data: lineRows } = await admin
    .from("procurement_purchase_lines" as never)
    .select("cashflow_transaction_id")
    .eq("purchase_id", input.id);
  const txIds = ((lineRows ?? []) as Record<string, unknown>[])
    .map((l) => l.cashflow_transaction_id as string | null)
    .filter((v): v is string => !!v);
  if (txIds.length === 0) return { ok: false, error: "Baris buku kas nota ini tidak ditemukan" };

  const { error: txErr } = await admin
    .from("cashflow_transactions")
    .update({ drawer_neutral: input.newSource === "pengadaan" })
    .in("id", txIds);
  if (txErr) return { ok: false, error: txErr.message };

  const { error } = await admin
    .from("procurement_purchases" as never)
    .update({ money_source: input.newSource } as never)
    .eq("id", input.id);
  if (error) return { ok: false, error: error.message };

  revalidateAll();
  return { ok: true };
}

// ─────────────────────────────────────────────────────────────────────
//  Bayar nanti: ringkasan utang & pelunasan
// ─────────────────────────────────────────────────────────────────────

export interface UnpaidRow {
  id: string;
  businessUnit: string;
  vendor: string | null;
  total: number;
  dueDate: string;
  purchaseDate: string;
}

/** Nota belum dibayar, jatuh tempo terdekat dulu. `businessUnit` null = semua cabang (hanya admin). */
export async function listUnpaid(businessUnit: string | null): Promise<ActionResult<UnpaidRow[]>> {
  if (businessUnit) {
    const gate = await requireProcurementForBu(businessUnit);
    if (!gate.ok) return { ok: false, error: gate.error };
  } else {
    const gate = await requireAdmin();
    if (!gate.ok) return { ok: false, error: gate.error };
  }
  const admin = createAdminClient();
  let q = admin
    .from("procurement_purchases" as never)
    .select("id, business_unit, vendor, total, due_date, purchase_date")
    .eq("money_source", "utang")
    .order("due_date", { ascending: true })
    .limit(500);
  if (businessUnit) q = q.eq("business_unit", businessUnit);
  const { data, error } = await q;
  if (error) return { ok: false, error: error.message };
  return {
    ok: true,
    data: ((data ?? []) as Record<string, unknown>[]).map((r) => ({
      id: r.id as string,
      businessUnit: r.business_unit as string,
      vendor: (r.vendor as string | null) ?? null,
      total: num(r.total),
      dueDate: r.due_date as string,
      purchaseDate: r.purchase_date as string,
    })),
  };
}

export async function getUnpaidSummary(businessUnit: string | null) {
  const res = await listUnpaid(businessUnit);
  if (!res.ok) return res;
  return { ok: true as const, data: summarizeUnpaid(res.data ?? [], jakartaDateString(new Date())) };
}

export interface PaymentOptions {
  pengadaan: boolean;
  walletBalance: number | null;
  laci: boolean;
  laciReason: string | null;
  shopee: boolean;
  shopeeBalance: number | null;
}

/** Uang yang bisa dipakai melunasi nota di cabang ini, beserta saldonya (untuk lembar "Bayar"). */
export async function getPaymentOptions(businessUnit: string): Promise<ActionResult<PaymentOptions>> {
  const access = await authorizePurchaseAccess(businessUnit);
  if (!access.ok) return { ok: false, error: access.error };
  const { auth } = access;
  if (!auth.isStaff) return { ok: false, error: "Forbidden" };
  const admin = createAdminClient();
  const [pos, shopee] = await Promise.all([getCashPosition(businessUnit), shopeeBalance(admin, businessUnit)]);
  return {
    ok: true,
    data: {
      pengadaan: true,
      walletBalance: pos.ok && pos.data ? (pos.data.procurementBalance ?? null) : null,
      laci: auth.drawer.state !== "unknown",
      laciReason: auth.drawer.state === "unknown" ? "Isi laci cabang ini belum pernah dihitung" : null,
      shopee: true,
      shopeeBalance: shopee,
    },
  };
}

export interface PayPurchaseInput {
  id: string;
  /** Uang yang dipakai membayar. */
  source: MoneySource;
  /** Tanggal bayar (YYYY-MM-DD); kosong = hari ini. Uang laci selalu hari ini. */
  paidDate?: string;
  /** Foto bukti bayar (opsional), hasil `uploadPurchaseReceipt`. */
  proofPath?: string | null;
}

/**
 * Lunasi nota bayar-nanti (penuh, tanpa cicilan). Uangnya ditulis SEKALI di sini, lewat jalur yang sama dengan nota
 * biasa: pengadaan/laci → baris buku kas bertanggal bayar; dompet → trigger database; dibayar owner → tanpa baris kas.
 * Stok tidak disentuh (sudah masuk saat nota dicatat).
 */
export async function payPurchase(input: PayPurchaseInput): Promise<ActionResult> {
  if (!["pengadaan", "laci", "shopee", "rekening"].includes(input.source)) return { ok: false, error: "Pilih uang pembayarnya dulu" };
  const admin = createAdminClient();
  const { data: head } = await admin.from("procurement_purchases" as never).select("*").eq("id", input.id).maybeSingle();
  const h = head as Record<string, unknown> | null;
  if (!h) return { ok: false, error: "Nota tidak ditemukan" };
  if (h.money_source !== "utang") return { ok: false, error: "Nota ini sudah dibayar" };
  const businessUnit = h.business_unit as string;
  const access = await authorizePurchaseAccess(businessUnit);
  if (!access.ok) return { ok: false, error: access.error };
  const { auth } = access;
  if (!auth.isStaff) return { ok: false, error: "Forbidden" };
  if (input.source === "laci" && auth.drawer.state === "unknown")
    return { ok: false, error: "Isi laci cabang ini belum bisa dihitung — pakai uang lain" };

  const now = new Date();
  const today = jakartaDateString(now);
  const paidDate = input.paidDate || today;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(paidDate)) return { ok: false, error: "Tanggal bayar tidak valid" };
  if (paidDate > today) return { ok: false, error: "Tanggal bayar tidak boleh di masa depan" };
  if (paidDate < (h.purchase_date as string)) return { ok: false, error: "Tanggal bayar tidak boleh lebih awal dari tanggal nota" };
  if (input.source === "laci" && paidDate !== today) return { ok: false, error: "Uang laci hanya bisa dipakai untuk hari ini" };

  const acct = auth.acct;
  const proofSrc = input.proofPath ?? null;
  if (proofSrc && (proofSrc.includes("..") || !proofSrc.startsWith(`${acct.id}/purchase-tmp/${auth.userId}-`)))
    return { ok: false, error: "Foto bukti bayar tidak valid — ambil ulang" };
  let proofPath: string | null = null;
  if (proofSrc) {
    const ext = proofSrc.split(".").pop() ?? "jpg";
    proofPath = `${acct.id}/purchase-${input.id}/proof-${Date.now()}.${ext}`;
    const cp = await admin.storage.from(TMP_BUCKET).copy(proofSrc, proofPath, { destinationBucket: RECEIPT_BUCKET });
    if (cp.error) return { ok: false, error: "Foto bukti bayar tidak ditemukan — ambil ulang fotonya" };
  }

  // Klaim dulu (hanya satu pembayaran yang menang bila diklik dua kali), baru tulis uangnya.
  const { data: claimed, error: claimErr } = await admin
    .from("procurement_purchases" as never)
    .update({ money_source: input.source, paid_date: paidDate, paid_by: auth.userId, payment_proof_path: proofPath } as never)
    .eq("id", input.id)
    .eq("money_source", "utang")
    .select("id");
  if (claimErr || !claimed || (claimed as unknown[]).length === 0) {
    if (proofPath) await admin.storage.from(RECEIPT_BUCKET).remove([proofPath]);
    return { ok: false, error: claimErr?.message ?? "Nota ini sudah dibayar" };
  }

  const createdTx: string[] = [];
  const createdFiles: string[] = [];
  const undo = async () => {
    if (createdTx.length) await admin.from("cashflow_transactions").delete().in("id", createdTx);
    if (createdFiles.length) await admin.storage.from(RECEIPT_BUCKET).remove(createdFiles);
    if (proofPath) await admin.storage.from(RECEIPT_BUCKET).remove([proofPath]);
    await admin
      .from("procurement_purchases" as never)
      .update({ money_source: "utang", paid_date: null, paid_by: null, payment_proof_path: null } as never)
      .eq("id", input.id);
    // Dompet: tarik kembali baris beban yang ditulis trigger.
    await admin.from("procurement_purchase_lines" as never).select("id, total").eq("purchase_id", input.id).then(async ({ data }) => {
      for (const l of (data ?? []) as { id: string; total: number }[])
        await admin.from("procurement_purchase_lines" as never).update({ total: l.total } as never).eq("id", l.id);
    });
  };

  try {
    const { data: lineRows } = await admin
      .from("procurement_purchase_lines" as never)
      .select("id, description, category, total, sort_order")
      .eq("purchase_id", input.id)
      .order("sort_order");
    const lines = (lineRows ?? []) as { id: string; description: string; category: string; total: number | string }[];

    if (input.source === "pengadaan" || input.source === "laci") {
      const [y, m] = paidDate.split("-").map(Number);
      let statementId: string | null = (
        await admin.from("cashflow_statements").select("id").eq("bank_account_id", acct.id).eq("period_year", y).eq("period_month", m).maybeSingle()
      ).data?.id ?? null;
      if (!statementId) {
        const { data: ns, error } = await admin
          .from("cashflow_statements")
          .insert({ bank_account_id: acct.id, period_month: m, period_year: y, opening_balance: 0, closing_balance: 0, status: "draft", created_by: auth.userId })
          .select("id")
          .single();
        if (error || !ns) throw new Error(error?.message ?? "Gagal membuat statement kas");
        statementId = ns.id;
      }
      const { data: maxRow } = await admin
        .from("cashflow_transactions")
        .select("sort_order")
        .eq("statement_id", statementId)
        .order("sort_order", { ascending: false })
        .limit(1)
        .maybeSingle();
      let sort = (maxRow?.sort_order ?? -1) + 1;
      const { data: me } = await admin.from("profiles").select("full_name, nickname").eq("id", auth.userId).maybeSingle();
      const actor = me?.nickname || me?.full_name || "petugas pengadaan";
      const vendorLabel = h.vendor ? ` · ${String(h.vendor).trim()}` : "";
      const receiptPath = h.receipt_path as string;
      const ext = receiptPath.split(".").pop() ?? "jpg";
      for (const l of lines) {
        const { data: tx, error: txErr } = await admin
          .from("cashflow_transactions")
          .insert({
            statement_id: statementId,
            transaction_date: paidDate,
            transaction_time: jakartaHHMM(now),
            created_at: now.toISOString(),
            description: `${l.description}${vendorLabel}`,
            notes:
              input.source === "laci"
                ? `Pelunasan nota bayar nanti · uang laci · dibayar ${actor}${auth.shift ? ` · kasir shift ${auth.shift.cashierName}` : ""} — nota terlampir`
                : `Pelunasan nota bayar nanti · dibayar ${actor} — nota terlampir`,
            debit: num(l.total),
            credit: 0,
            running_balance: null,
            category: l.category,
            branch: acct.branch,
            sort_order: sort++,
            drawer_neutral: input.source === "pengadaan",
          })
          .select("id")
          .single();
        if (txErr || !tx) throw new Error(txErr?.message ?? "Gagal mencatat ke buku kas");
        createdTx.push(tx.id);
        const txFile = `${acct.id}/${tx.id}-${Date.now()}.${ext}`;
        const up = await admin.storage.from(RECEIPT_BUCKET).copy(receiptPath, txFile);
        if (up.error) throw new Error(up.error.message);
        createdFiles.push(txFile);
        const { error: attErr } = await admin.from("cashflow_transactions").update({ attachment_path: txFile }).eq("id", tx.id);
        if (attErr) throw new Error(attErr.message);
        const { error: linkErr } = await admin
          .from("procurement_purchase_lines" as never)
          .update({ cashflow_transaction_id: tx.id } as never)
          .eq("id", l.id);
        if (linkErr) throw new Error(linkErr.message);
      }
    } else if (input.source === "shopee") {
      // Trigger dompet menulis beban saat baris diperbarui (bertanggal bayar).
      for (const l of lines) {
        const { error } = await admin.from("procurement_purchase_lines" as never).update({ total: num(l.total) } as never).eq("id", l.id);
        if (error) throw new Error(error.message);
      }
    }
  } catch (e) {
    try {
      await undo();
    } catch {
      // Pembatalan terbaik-usaha.
    }
    return { ok: false, error: e instanceof Error ? e.message : "Gagal menandai lunas" };
  }
  if (proofSrc) await admin.storage.from(TMP_BUCKET).remove([proofSrc]);
  revalidateAll();
  return { ok: true };
}

// ─────────────────────────────────────────────────────────────────────
//  Tinjauan admin
// ─────────────────────────────────────────────────────────────────────

export interface PendingMaterialRow {
  id: string;
  businessUnit: string;
  name: string;
  purchaseUnit: string;
  contentPerPurchase: number;
  usageUnit: string;
  purchasePrice: number;
  proposedByName: string | null;
  createdAt: string;
}

export async function listPendingMaterials(): Promise<ActionResult<PendingMaterialRow[]>> {
  const gate = await requireAdmin();
  if (!gate.ok) return { ok: false, error: gate.error };
  const admin = createAdminClient();
  const { data, error } = await admin
    .from("costing_materials" as never)
    .select("id, business_unit, name, purchase_unit, content_per_purchase, usage_unit, purchase_price, proposed_by, created_at")
    .eq("review_status", "pending")
    .order("created_at", { ascending: false });
  if (error) return { ok: false, error: error.message };
  const rows = (data ?? []) as Record<string, unknown>[];
  const ids = [...new Set(rows.map((r) => r.proposed_by as string | null).filter((v): v is string => !!v))];
  const names = new Map<string, string>();
  if (ids.length) {
    const { data: ps } = await admin.from("profiles").select("id, full_name, nickname").in("id", ids);
    for (const p of ps ?? []) names.set(p.id, p.nickname || p.full_name || "—");
  }
  return {
    ok: true,
    data: rows.map((r) => ({
      id: r.id as string,
      businessUnit: r.business_unit as string,
      name: r.name as string,
      purchaseUnit: r.purchase_unit as string,
      contentPerPurchase: num(r.content_per_purchase),
      usageUnit: r.usage_unit as string,
      purchasePrice: num(r.purchase_price),
      proposedByName: r.proposed_by ? names.get(r.proposed_by as string) ?? null : null,
      createdAt: r.created_at as string,
    })),
  };
}

export async function approveMaterial(id: string): Promise<ActionResult> {
  const gate = await requireAdmin();
  if (!gate.ok) return { ok: false, error: gate.error };
  const { error } = await createAdminClient()
    .from("costing_materials" as never)
    .update({ review_status: "approved" } as never)
    .eq("id", id);
  if (error) return { ok: false, error: error.message };
  revalidateAll();
  return { ok: true };
}

/** Admin menyetujui harga baris yang ditandai "tinjau": harga acuan = harga yang dibayar, tanda dibersihkan. */
export async function acceptFlaggedPrice(lineId: string): Promise<ActionResult> {
  const gate = await requireAdmin();
  if (!gate.ok) return { ok: false, error: gate.error };
  const admin = createAdminClient();
  const { data: line } = await admin
    .from("procurement_purchase_lines" as never)
    .select("id, material_id, qty_purchase_units, total, price_flag")
    .eq("id", lineId)
    .maybeSingle();
  const l = line as Record<string, unknown> | null;
  if (!l || l.price_flag !== "tinjau" || !l.material_id) return { ok: false, error: "Baris tidak perlu ditinjau" };
  if (!(num(l.qty_purchase_units) > 0)) return { ok: false, error: "Jumlah baris tidak valid" };
  const paidPerPurchase = round2(num(l.total) / num(l.qty_purchase_units));
  const { data: mat } = await admin
    .from("costing_materials" as never)
    .select("content_per_purchase")
    .eq("id", l.material_id as string)
    .maybeSingle();
  const { error } = await admin
    .from("costing_materials" as never)
    .update({ purchase_price: paidPerPurchase, price_updated_at: new Date().toISOString() } as never)
    .eq("id", l.material_id as string);
  if (error) return { ok: false, error: error.message };
  await admin.from("costing_material_price_history" as never).insert({
    material_id: l.material_id,
    purchase_price: paidPerPurchase,
    content_per_purchase: num((mat as Record<string, unknown> | null)?.content_per_purchase),
    created_by: gate.userId,
  } as never);
  await admin
    .from("procurement_purchase_lines" as never)
    .update({ price_flag: "ok", ref_price_after: paidPerPurchase } as never)
    .eq("id", lineId);
  revalidateAll();
  return { ok: true };
}

/** Admin menolak harga baris: tanda dibersihkan, harga acuan dibiarkan (mis. salah ketik nominal). */
export async function dismissFlaggedPrice(lineId: string): Promise<ActionResult> {
  const gate = await requireAdmin();
  if (!gate.ok) return { ok: false, error: gate.error };
  const { error } = await createAdminClient()
    .from("procurement_purchase_lines" as never)
    .update({ price_flag: "ok" } as never)
    .eq("id", lineId);
  if (error) return { ok: false, error: error.message };
  revalidateAll();
  return { ok: true };
}
