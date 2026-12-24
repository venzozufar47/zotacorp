/**
 * Perakit daftar "Opname hari ini" satu cabang dari data nyata (stok, pemakaian teoretis, riwayat opname).
 * BUKAN "use server": dipakai halaman/server action (di balik gate) dan cron pengingat (tanpa sesi pengguna).
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/lib/supabase/types";
import { num } from "@/lib/costing/rows";
import { jakartaDateString } from "@/lib/utils/jakarta";
import { loadBrandProcurement, loadOpnameHistory, type ProcurementRow } from "./rows";
import {
  CYCLE_COUNT_BRANDS,
  DAILY_BUDGET,
  SESSION_ANCHOR_BY_BRAND,
  SESSION_BUDGET,
  SESSION_START,
  opnameSession,
  buildTodayPlan,
  classifyAbc,
  isNewMaterial,
  provisionalClass,
  estimateMinutes,
  toleranceFor,
  varianceCheck,
  type AbcClass,
  type CountReason,
  type PlanMaterial,
} from "./cycle-count";

type DB = SupabaseClient<Database>;

export interface CountPlanItem {
  row: ProcurementRow;
  /** null di tahap 1 (opname awal): belum ada kelas ABC. */
  cls: AbcClass | null;
  /** Kelas sementara: bahan baru yang belum punya data pemakaian. */
  provisional: boolean;
  reasons: CountReason[];
  done: boolean;
  tolerance: number;
}

export interface CountPlan {
  enabled: boolean;
  items: CountPlanItem[];
  doneCount: number;
  total: number;
  /** Perkiraan menit untuk bahan yang BELUM dihitung hari ini. */
  minutesLeft: number;
  /** Hari ini bukan hari kerja petugas yang meminta: opname dimatikan (daftar kosong). */
  offDay?: boolean;
  /** Hari ini di luar jadwal 3 hari sekali (daftar kosong): tanggal sesi berikutnya. */
  nextDate?: string;
  /** 1 = opname awal (masih ada bahan aktif yang belum pernah dihitung; daftar harian ditahan), 2 = siklus ABC rutin. */
  phase: 1 | 2;
  /** Kemajuan opname awal: bahan aktif yang sudah pernah dihitung dari seluruhnya. */
  onboarding: { counted: number; total: number };
}

export const isCycleCountBrand = (businessUnit: string) => CYCLE_COUNT_BRANDS.includes(businessUnit);

/** Satu baris daftar yang dibekukan (kolom `items` di procurement_count_plans). */
interface FrozenItem {
  id: string;
  cls: AbcClass;
  reasons: CountReason[];
  provisional: boolean;
}

/** Gabungan hari kerja petugas pengadaan cabang (owner/admin tidak ikut menentukan). Tanpa petugas: Senin–Sabtu. */
async function brandWorkdays(supabase: DB, businessUnit: string): Promise<number> {
  const { data: assigned } = await supabase
    .from("procurement_assignments")
    .select("user_id")
    .eq("business_unit", businessUnit);
  const ids = (assigned ?? []).map((a) => a.user_id);
  if (ids.length === 0) return 126;
  const { data } = await supabase.from("profiles").select("role, workdays").in("id", ids);
  return (data ?? []).filter((p) => p.role !== "admin").reduce((mask, p) => mask | (p.workdays ?? 126), 0) || 126;
}

const PLAN_TABLE = "procurement_count_plans" as never;

async function readFrozenPlan(supabase: DB, businessUnit: string, planDate: string): Promise<FrozenItem[] | null> {
  const { data } = await supabase
    .from(PLAN_TABLE)
    .select("items")
    .eq("business_unit", businessUnit)
    .eq("plan_date", planDate)
    .maybeSingle();
  const items = (data as { items?: unknown } | null)?.items;
  return Array.isArray(items) ? (items as FrozenItem[]) : null;
}

/**
 * Daftar hanya ada di hari sesi (3 hari sekali, lihat `opnameSession`); di luar itu kosong berisi `nextDate`.
 * Daftar "Opname hari ini" DIBEKUKAN per cabang per tanggal Jakarta: dibuat sekali saat pertama dihitung (halaman
 * dibuka atau pengingat jam 14.00) lalu dipakai sepanjang hari. Perubahan stok, pemakaian, kelas ABC, atau bahan baru
 * tidak mengubah daftar sampai besok; yang berubah hanya tanda "sudah dihitung" (dibaca hidup dari opname hari itu).
 */
export async function computeCountPlan(supabase: DB, businessUnit: string, now = new Date()): Promise<CountPlan> {
  const empty: CountPlan = {
    enabled: false,
    items: [],
    doneCount: 0,
    total: 0,
    minutesLeft: 0,
    phase: 2,
    onboarding: { counted: 0, total: 0 },
  };
  if (!isCycleCountBrand(businessUnit)) return empty;

  const today = jakartaDateString(now);
  const session = opnameSession(today, await brandWorkdays(supabase, businessUnit), SESSION_ANCHOR_BY_BRAND[businessUnit]);
  if (!session.isSessionDay) return { ...empty, enabled: true, nextDate: session.nextDate };

  const { rows, usage } = await loadBrandProcurement(supabase, { businessUnit });
  if (rows.length === 0) return { ...empty, enabled: true };

  const history = await loadOpnameHistory(supabase, businessUnit);
  const opnames = history.opnames;
  const opById = new Map(opnames.map((o) => [o.id, o]));

  type Hit = { atMs: number; at: string; date: string; expected: number | null; physical: number; unitCost: number };
  const hits = new Map<string, Hit[]>();
  {
    for (const it of history.items) {
      const op = opById.get(it.opname_id as string);
      if (!op) continue;
      const arr = hits.get(it.material_id as string) ?? [];
      arr.push({
        atMs: Date.parse(op.created_at),
        at: op.created_at,
        date: op.opname_date,
        expected: it.expected_qty == null ? null : num(it.expected_qty),
        physical: num(it.physical_qty),
        unitCost: num(it.unit_cost_snapshot),
      });
      hits.set(it.material_id as string, arr);
    }
  }
  const countedToday = (id: string) => (hits.get(id) ?? []).some((x) => x.date === today);

  // Tahap 1 (opname awal) mencakup SEMUA bahan aktif (setengah jadi sudah disaring loader). Selama masih ada bahan
  // yang belum pernah dihitung, daftar harian ABC ditahan: yang tampil hanya bahan yang belum pernah dihitung.
  // Bahan yang sudah punya barang masuk dianggap terdata (pembelian pertama = opname awal): langsung masuk siklus ABC.
  const hasBaseline = (r: ProcurementRow) => hits.has(r.material.id) || r.impliedBaselineAt != null;
  const onboardingCounted = rows.filter(hasBaseline).length;
  const phase: 1 | 2 = onboardingCounted < rows.length ? 1 : 2;
  const onboarding = { counted: onboardingCounted, total: rows.length };

  if (phase === 1) {
    const cost = (r: ProcurementRow) => usage.byMaterial.get(r.material.id)?.cost ?? 0;
    const todo = rows
      .filter((r) => !hasBaseline(r) || countedToday(r.material.id))
      .sort(
        (a, b) =>
          Number(countedToday(a.material.id)) - Number(countedToday(b.material.id)) ||
          cost(b) - cost(a) ||
          (a.material.category ?? "").localeCompare(b.material.category ?? "", "id") ||
          a.material.name.localeCompare(b.material.name, "id")
      );
    const items: CountPlanItem[] = todo.map((row) => ({
      row,
      cls: null,
      provisional: false,
      reasons: [],
      done: countedToday(row.material.id),
      tolerance: toleranceFor(row.material.category),
    }));
    const doneCount = items.filter((i) => i.done).length;
    return {
      enabled: true,
      items,
      doneCount,
      total: items.length,
      minutesLeft: estimateMinutes(items.length - doneCount),
      phase,
      onboarding,
    };
  }

  // Bahan di resep (perlu diopname). Bahan di luar resep baru ikut bila sudah punya riwayat hitung.
  const recipeIds = new Set<string>();
  {
    const allIds = rows.map((r) => r.material.id);
    for (let i = 0; i < allIds.length; i += 100) {
      const { data } = await supabase
        .from("costing_recipe_items" as never)
        .select("material_id")
        .in("material_id", allIds.slice(i, i + 100));
      for (const r of (data ?? []) as { material_id: string | null }[]) if (r.material_id) recipeIds.add(r.material_id);
    }
  }

  const byId = new Map(rows.map((r) => [r.material.id, r]));
  let frozen = await readFrozenPlan(supabase, businessUnit, today);

  if (!frozen) {
    const ids = rows.map((r) => r.material.id);
    const costs = new Map(ids.map((id) => [id, usage.byMaterial.get(id)?.cost ?? 0]));
    // Kelas sementara untuk bahan baru tanpa pemakaian (pengadaan tak perlu menunggu data pemakaian terekam).
    const provisional = new Map<string, AbcClass>();
    for (const r of rows) {
      if ((costs.get(r.material.id) ?? 0) <= 0 && isNewMaterial(r.material.created_at, now.getTime())) {
        provisional.set(r.material.id, provisionalClass(r.material.category));
      }
    }
    const classes = classifyAbc(costs, ids, provisional);

    const materials: PlanMaterial[] = rows.map((r) => {
      const id = r.material.id;
      const h = (hits.get(id) ?? []).sort((a, b) => a.atMs - b.atMs);
      const before = h.filter((x) => x.date < today);
      const last = h[h.length - 1];
      // Tanpa opname sungguhan, pembelian pertama jadi titik awal jadwal ABC (bukan "belum pernah").
      const impliedAt = r.impliedBaselineAt && jakartaDateString(new Date(r.impliedBaselineAt)) < today ? r.impliedBaselineAt : null;
      // Hitungan PERTAMA bahan tak punya pembanding (expected tak bermakna) → tak bisa dinilai melewati toleransi.
      const lastOut =
        h.length >= 2 && last
          ? varianceCheck({
              category: r.material.category,
              expected: last.expected ?? 0,
              physical: last.physical,
              unitCost: last.unitCost,
            }).outOfTolerance
          : false;
      return {
        id,
        category: r.material.category,
        cls: classes.get(id) ?? "B",
        usageCost: costs.get(id) ?? 0,
        lastCountBeforeToday: before.length ? before[before.length - 1].at : impliedAt,
        countedToday: h.some((x) => x.date === today),
        status: r.metrics.status,
        // Sudah dihitung ulang hari ini → tak perlu didahulukan lagi.
        lastOutOfTolerance: lastOut && !(last && last.date === today),
        provisional: provisional.has(id),
        inRecipe: recipeIds.has(id),
        everCounted: hasBaseline(r),
      };
    });

    const built = buildTodayPlan(materials, now.getTime(), today < SESSION_START ? DAILY_BUDGET : SESSION_BUDGET);
    const clsOf = new Map(materials.map((m) => [m.id, m]));
    const toStore: FrozenItem[] = built.map((p) => ({
      id: p.id,
      cls: clsOf.get(p.id)?.cls ?? "B",
      reasons: p.reasons,
      provisional: clsOf.get(p.id)?.provisional ?? false,
    }));
    // Dua permintaan bersamaan: yang kalah diabaikan (PK), lalu semua membaca daftar pemenang.
    await supabase
      .from(PLAN_TABLE)
      .upsert({ business_unit: businessUnit, plan_date: today, items: toStore } as never, {
        onConflict: "business_unit,plan_date",
        ignoreDuplicates: true,
      });
    frozen = (await readFrozenPlan(supabase, businessUnit, today)) ?? toStore;
  }

  // Bahan yang sejak itu dihapus/dinonaktifkan hilang dari daftar; selain itu daftar tidak berubah.
  const items: CountPlanItem[] = [];
  for (const f of frozen) {
    const row = byId.get(f.id);
    if (!row) continue;
    items.push({
      row,
      cls: f.cls,
      provisional: !!f.provisional,
      reasons: f.reasons,
      done: countedToday(f.id),
      tolerance: toleranceFor(row.material.category),
    });
  }
  const doneCount = items.filter((i) => i.done).length;
  return {
    enabled: true,
    items,
    doneCount,
    total: items.length,
    minutesLeft: estimateMinutes(items.length - doneCount),
    phase,
    onboarding,
  };
}
