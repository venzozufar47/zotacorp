/**
 * Opname siklus (cycle counting) bahan baku. Murni (tanpa database): kelas ABC, toleransi selisih per kategori, dan
 * penyusun daftar "Opname hari ini". Tujuannya cakupan penuh tanpa menghitung semua bahan setiap hari:
 *   A (80% biaya pemakaian) tiap ~3 hari, B (15% berikutnya) mingguan, C (5%) bulanan, D (tak terpakai) kuartalan;
 *   3–4 bahan A yang mahal dan cepat rusak (susu & lemak, telur, buah) dihitung SETIAP hari;
 *   bahan yang hampir habis dan bahan yang selisihnya melewati toleransi kemarin didahulukan.
 * Semua bahan terpakai otomatis tersentuh ≥ sebulan sekali, jadi opname penuh rutin tidak diperlukan.
 *
 * Sejak 4 Des 2026 daftar tidak lagi muncul tiap hari kerja, melainkan tiap 3 hari (lihat `opnameSession`) dengan
 * kuota lebih besar (`SESSION_BUDGET`). "Dihitung setiap hari" di atas berarti: setiap sesi opname.
 */
import type { ProcurementStatus } from "./calc";

export type AbcClass = "A" | "B" | "C" | "D";

/** Cabang yang memakai daftar opname terjadwal beserta pengingat pukul 14.00 & 18.00 di hari sesi. */
export const CYCLE_COUNT_BRANDS: readonly string[] = ["Haengbocake Pare", "Haengbocake Semarang"];

/** Anggaran per hari kerja (jam kerja pengadaan 4 jam, termasuk belanja & checkout): ±12 bahan ≈ 20–25 menit. */
export const DAILY_BUDGET = 12;
export const MINUTES_PER_ITEM = 1.8;
export const DAILY_SET_SIZE = 4;

/** Tanggal (Jakarta) sesi pertama ritme 3 hari sekali. Sebelumnya: tiap hari. */
export const SESSION_START = "2026-12-04";
/**
 * Titik hitung jadwal 3 hari. Digeser ke 10 Des 2026 karena sesi Senin 7 Des di Semarang terlewat (petugasnya libur
 * Senin) dan Owner ingin sesi berikutnya 10 Des. Sebelum tanggal ini yang ditentukan hanya `nextDate`.
 */
export const SESSION_ANCHOR = "2026-12-10";
/** Titik hitung khusus cabang. Semarang: Owner memajukan sesi 25 Des ke 24 Des 2026; hitungan 3 hari mulai lagi dari situ. */
export const SESSION_ANCHOR_BY_BRAND: Record<string, string> = { "Haengbocake Semarang": "2026-12-24" };
export const SESSION_EVERY_DAYS = 3;
/** Kuota satu sesi (±86 menit). Dinaikkan Owner dari 36 (24 Des 2026) karena opname hanya 3 hari sekali. */
export const SESSION_BUDGET = 48;
/** Batas jatah hitung ulang per sesi: tanpa ini bahan yang berulang kali selisih memenuhi daftar tiap sesi. */
export const RECHECK_SHARE = 1 / 4;
/** Jatah untuk bahan jatuh tempo yang paling lama tidak dihitung, supaya semua bahan bergiliran. */
export const ROTATION_SHARE = 1 / 3;

const addDays = (date: string, n: number) =>
  new Date(Date.parse(`${date}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/**
 * Jadwal sesi opname sebuah cabang. Sesi berikutnya = 3 hari kalender setelah sesi sebelumnya; bila jatuh di luar hari
 * kerja petugas, digeser ke hari kerja berikutnya (dan hitungan 3 hari dimulai lagi dari situ).
 * `workdays` = bitmask `profiles.workdays` (bit 0 = Minggu). `nextDate` = hari sesi pertama pada/sesudah `today`.
 */
export function opnameSession(
  today: string,
  workdays: number,
  anchor: string = SESSION_ANCHOR
): { isSessionDay: boolean; nextDate: string } {
  if (today < SESSION_START) return { isSessionDay: true, nextDate: today };
  const mask = workdays & 127 || 126;
  let d = anchor;
  for (;;) {
    while (!((mask >> new Date(`${d}T00:00:00Z`).getUTCDay()) & 1)) d = addDays(d, 1);
    if (d >= today) return { isSessionDay: d === today, nextDate: d };
    d = addDays(d, SESSION_EVERY_DAYS);
  }
}

/**
 * Tahap 1 (pendataan awal): selama bahan yang belum pernah dihitung lebih dari ONBOARDING_BUDGET, daftar memprioritaskan
 * bahan-bahan itu (biaya pemakaian terbesar dulu). Bila tinggal sedikit (mis. satu bahan baru), bahan itu cukup ikut di
 * daftar rutin; daftar rutin tidak ditahan. Hitung ulang karena selisih tetap didahulukan, tetapi dibatasi supaya tidak memakan kuota.
 */
export const ONBOARDING_BUDGET = 20;
export const ONBOARDING_RECHECK_CAP = 3;

export const INTERVAL_DAYS: Record<AbcClass, number> = { A: 3, B: 7, C: 30, D: 90 };

/** Kategori yang cepat rusak: bahan kelas A di sini masuk daftar harian. */
export const PERISHABLE_CATEGORIES = ["Susu & Lemak", "Telur", "Buah & Kacang"];

/**
 * Toleransi selisih fisik vs estimasi (fraksi dari estimasi), menurut praktik F&B: barang kering dan kemasan yang
 * dihitung per satuan hampir harus pas (2%), produk susu/lemak dan telur punya susut wajar (4–5%), buah segar paling
 * longgar (8%) karena kupas/busuk. Di atas toleransi → hitung ulang + alasan wajib.
 */
export const CATEGORY_TOLERANCE: Record<string, number> = {
  "Tepung & Pati": 0.02,
  "Gula & Pemanis": 0.02,
  "Kemasan & Label": 0.02,
  "Coklat & Kakao": 0.03,
  "Bahan Setengah Jadi": 0.03,
  "Perlengkapan Saji": 0.03,
  "Susu & Lemak": 0.04,
  Telur: 0.05,
  "Topping & Isian": 0.05,
  "Pengembang, Perisa & Garam": 0.05,
  Minuman: 0.05,
  "Buah & Kacang": 0.08,
};
export const DEFAULT_TOLERANCE = 0.05;

/** Selisih bernilai di bawah ini tidak dianggap melewati toleransi (angka kecil gampang berisik: sejumput garam). */
export const MIN_VARIANCE_VALUE = 5_000;

export const VARIANCE_REASONS = [
  { key: "tumpah_rusak", label: "Tumpah / rusak" },
  { key: "kadaluarsa", label: "Kadaluarsa / dibuang" },
  { key: "salah_takar", label: "Salah takar / terpakai lebih" },
  { key: "belanja_belum_dicatat", label: "Belanja belum dicatat" },
  { key: "salah_hitung", label: "Salah hitung sebelumnya" },
  { key: "lainnya", label: "Lainnya" },
] as const;
export type VarianceReason = (typeof VARIANCE_REASONS)[number]["key"];
export const isVarianceReason = (v: string): v is VarianceReason => VARIANCE_REASONS.some((r) => r.key === v);

export function toleranceFor(category: string | null | undefined): number {
  return CATEGORY_TOLERANCE[category?.trim() ?? ""] ?? DEFAULT_TOLERANCE;
}

export interface VarianceCheck {
  /** fisik − estimasi (satuan pakai). */
  diff: number;
  /** Selisih relatif terhadap estimasi (0,05 = 5%). */
  pct: number;
  /** Nilai selisih (rupiah), bertanda. */
  value: number;
  tolerance: number;
  outOfTolerance: boolean;
}

export function varianceCheck(p: {
  category: string | null | undefined;
  expected: number;
  physical: number;
  unitCost: number;
}): VarianceCheck {
  const diff = p.physical - p.expected;
  const base = Math.max(p.expected, 0);
  const pct = base > 0 ? diff / base : p.physical > 0 ? 1 : 0;
  const value = diff * p.unitCost;
  const tolerance = toleranceFor(p.category);
  return {
    diff,
    pct,
    value,
    tolerance,
    outOfTolerance: Math.abs(pct) > tolerance && Math.abs(value) >= MIN_VARIANCE_VALUE,
  };
}

/**
 * Kelas ABC dari biaya pemakaian periode. Bahan yang melewati batas 80% tetap kelas A (cumulative SEBELUM dirinya
 * < 80%). Tanpa data pemakaian sama sekali → semua B (jadwal mingguan sebagai titik tengah yang aman).
 */
export function classifyAbc(
  costs: Map<string, number>,
  allIds: string[],
  /** Kelas sementara bahan baru yang belum punya data pemakaian (lihat `provisionalClass`). */
  provisional: Map<string, AbcClass> = new Map()
): Map<string, AbcClass> {
  const out = new Map<string, AbcClass>();
  const positive = allIds.filter((id) => (costs.get(id) ?? 0) > 0).sort((a, b) => (costs.get(b) ?? 0) - (costs.get(a) ?? 0));
  if (positive.length === 0) {
    for (const id of allIds) out.set(id, provisional.get(id) ?? "B");
    return out;
  }
  const total = positive.reduce((s, id) => s + (costs.get(id) ?? 0), 0);
  let cum = 0;
  for (const id of positive) {
    const before = cum / total;
    out.set(id, before < 0.8 ? "A" : before < 0.95 ? "B" : "C");
    cum += costs.get(id) ?? 0;
  }
  for (const id of allIds) if (!out.has(id)) out.set(id, provisional.get(id) ?? "D");
  return out;
}

/** Bahan dibuat kurang dari ini (hari) dan belum ada pemakaian → kelas sementara, bukan D. */
export const NEW_MATERIAL_DAYS = 60;

/**
 * Kelas sementara untuk bahan BARU tanpa data pemakaian, supaya pengadaan tidak menunggu pemakaian terekam dulu:
 * kategori cepat rusak (susu & lemak, telur, buah) → A (cek rutin), lainnya → B (mingguan). Begitu ada biaya
 * pemakaian, kelas ditentukan ABC sungguhan. Bahan lama tanpa pemakaian tetap D (tidak aktif).
 */
export function provisionalClass(category: string | null | undefined): AbcClass {
  return PERISHABLE_CATEGORIES.includes(category?.trim() ?? "") ? "A" : "B";
}

export function isNewMaterial(createdAtIso: string | null | undefined, nowMs: number): boolean {
  if (!createdAtIso) return false;
  const t = Date.parse(createdAtIso);
  return Number.isFinite(t) && nowMs - t < NEW_MATERIAL_DAYS * 86_400_000;
}

export type CountReason = "harian" | "hitung_ulang" | "hampir_habis" | "jatuh_tempo" | "belum_pernah";

export interface PlanMaterial {
  id: string;
  category: string | null;
  cls: AbcClass;
  /** Biaya pemakaian periode (untuk urutan di dalam kelas). */
  usageCost: number;
  /** ISO hitungan terakhir SEBELUM hari ini (null = belum pernah). Hitungan hari ini tidak ikut agar daftar stabil. */
  lastCountBeforeToday: string | null;
  /** Sudah dihitung hari ini. */
  countedToday: boolean;
  status: ProcurementStatus;
  /** Hitungan terakhir melewati toleransi. */
  lastOutOfTolerance: boolean;
  /** Nilai selisih (rupiah) hitungan terakhir: penentu urutan hitung ulang. */
  lastVarianceValue?: number;
  /** Kelas masih sementara (bahan baru tanpa data pemakaian). */
  provisional?: boolean;
  /** Bahan dipakai di resep. Bahan di luar resep yang belum pernah dihitung tidak masuk daftar. */
  inRecipe?: boolean;
  /** Pernah dihitung (termasuk hari ini). */
  everCounted?: boolean;
}

export interface PlanItem {
  id: string;
  reasons: CountReason[];
  done: boolean;
}

const CLASS_RANK: Record<AbcClass, number> = { A: 0, B: 1, C: 2, D: 3 };
const MS_DAY = 86_400_000;

/** Daftar hitung satu hari sesi: stabil sepanjang hari (hitungan hari ini tidak mengubah susunan, hanya menandai selesai). */
export function buildTodayPlan(allMaterials: PlanMaterial[], nowMs: number, budget = DAILY_BUDGET): PlanItem[] {
  // "Perlu diopname" = ada di resep, atau sudah punya riwayat hitung. Selain itu tidak masuk daftar.
  const materials = allMaterials.filter((m) => m.inRecipe !== false || m.everCounted);
  const onboarding = materials.filter((m) => m.everCounted === false).length > ONBOARDING_BUDGET;
  const daysSince = (iso: string | null) => (iso ? Math.max(0, (nowMs - Date.parse(iso)) / MS_DAY) : Number.POSITIVE_INFINITY);

  const daily = new Set(
    materials
      .filter(
        (m) =>
          m.cls === "A" && (m.usageCost > 0 || m.provisional) && PERISHABLE_CATEGORIES.includes(m.category?.trim() ?? "")
      )
      .sort((a, b) => b.usageCost - a.usageCost)
      .slice(0, DAILY_SET_SIZE)
      .map((m) => m.id)
  );

  type Cand = { m: PlanMaterial; reasons: CountReason[]; priority: number; ratio: number };
  const cands: Cand[] = [];
  for (const m of materials) {
    const reasons: CountReason[] = [];
    let priority = 99;
    const since = daysSince(m.lastCountBeforeToday);
    if (m.lastOutOfTolerance && m.lastCountBeforeToday) {
      reasons.push("hitung_ulang");
      priority = Math.min(priority, 5);
    }
    if (daily.has(m.id)) {
      reasons.push("harian");
      priority = Math.min(priority, 1);
    }
    if (m.lastCountBeforeToday && (m.status === "habis" || m.status === "kritis")) {
      reasons.push("hampir_habis");
      priority = Math.min(priority, 2);
    } else if (m.lastCountBeforeToday && m.status === "menipis") {
      reasons.push("hampir_habis");
      priority = Math.min(priority, 4);
    }
    if (!m.lastCountBeforeToday) {
      reasons.push("belum_pernah");
      priority = Math.min(priority, 3);
    } else if (since >= INTERVAL_DAYS[m.cls]) {
      reasons.push("jatuh_tempo");
      priority = Math.min(priority, 3);
    }
    if (reasons.length === 0 && !m.countedToday) continue;
    cands.push({ m, reasons, priority, ratio: Number.isFinite(since) ? since / INTERVAL_DAYS[m.cls] : 1e6 });
  }

  const doneFirst = cands.filter((c) => c.m.countedToday);
  const rest = cands
    .filter((c) => !c.m.countedToday)
    .sort(
      (a, b) =>
        a.priority - b.priority ||
        CLASS_RANK[a.m.cls] - CLASS_RANK[b.m.cls] ||
        b.ratio - a.ratio ||
        b.m.usageCost - a.m.usageCost
    );
  const slots = Math.max(0, (onboarding ? Math.max(ONBOARDING_BUDGET, budget) : budget) - doneFirst.length);
  const picked = new Map<string, Cand>();
  const take = (list: Cand[], max = slots) => {
    let n = 0;
    for (const c of list) {
      if (picked.size >= slots || n >= max) return;
      if (picked.has(c.m.id)) continue;
      picked.set(c.m.id, c);
      n++;
    }
  };
  // Selisih rupiah terbesar dulu, supaya jatah hitung ulang yang terbatas dipakai untuk yang paling berarti.
  const recheck = rest
    .filter((c) => c.reasons.includes("hitung_ulang"))
    .sort((a, b) => Math.abs(b.m.lastVarianceValue ?? 0) - Math.abs(a.m.lastVarianceValue ?? 0));
  const fresh = rest.filter((c) => c.reasons.includes("belum_pernah")).sort((a, b) => b.m.usageCost - a.m.usageCost);
  const longestUncounted = rest
    .filter((c) => c.reasons.includes("jatuh_tempo"))
    .sort((a, b) => daysSince(b.m.lastCountBeforeToday) - daysSince(a.m.lastCountBeforeToday));

  if (onboarding) {
    take(recheck, ONBOARDING_RECHECK_CAP);
    take(fresh);
  } else {
    take(fresh);
    take(rest.filter((c) => c.reasons.includes("harian")));
    take(recheck, Math.round(budget * RECHECK_SHARE));
    take(longestUncounted, Math.round(budget * ROTATION_SHARE));
  }
  // Sisa tempat: hampir habis, lalu jatuh tempo, terakhir hitung ulang yang tidak kebagian jatah.
  take(rest);
  return [...doneFirst, ...picked.values()].map((c) => ({ id: c.m.id, reasons: c.reasons, done: c.m.countedToday }));
}

export function estimateMinutes(items: number): number {
  return Math.round(items * MINUTES_PER_ITEM);
}
