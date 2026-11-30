/**
 * Logika halaman audit rekening: filter, ringkasan, pengelompokan, alamat URL, dan ekspor CSV.
 * Tanpa import apa pun supaya bisa diuji langsung dengan `node --test`.
 */

export interface AuditRow {
  id: string;
  date: string;
  time: string | null;
  sourceDestination: string | null;
  transactionDetails: string | null;
  notes: string | null;
  description: string;
  debit: number;
  credit: number;
  runningBalance: number | null;
  category: string | null;
  branch: string | null;
  effectivePeriodYear: number | null;
  effectivePeriodMonth: number | null;
  /** Sumber uang di kas cabang: "Laci", "Pengadaan", "Shopee"/"Seabank", atau "Kas". Kosong di rekening bank. */
  source?: string | null;
}

export type Direction = "semua" | "masuk" | "keluar";

export interface AuditFilter {
  /** YYYY-MM-DD; kosong = tanpa batas. */
  from: string;
  to: string;
  /** "tanggal" = tanggal mutasi; "periode" = bulan yang ditanggung (gaji Oktober dibayar November → Oktober). */
  basis: "tanggal" | "periode";
  categories: string[];
  branches: string[];
  direction: Direction;
  min: number | null;
  max: number | null;
  query: string;
  /** Hanya baris tanpa kategori atau cabang. */
  incomplete: boolean;
  /** Ikutkan pindah dana (Wealth Transfer). Bawaan tidak: bukan pemasukan atau belanja, hanya mengaburkan audit. */
  transfers: boolean;
  sources: string[];
}

export const TRANSFER_CATEGORY = "Wealth Transfer";

export const EMPTY_FILTER: AuditFilter = {
  from: "",
  to: "",
  basis: "tanggal",
  categories: [],
  branches: [],
  direction: "semua",
  min: null,
  max: null,
  query: "",
  incomplete: false,
  transfers: false,
  sources: [],
};

export const NO_VALUE = "(kosong)";

/** Bulan (YYYY-MM) yang ditanggung baris: periode efektif bila ada, selain itu bulan mutasi. */
export function effectiveMonth(row: AuditRow): string {
  if (row.effectivePeriodYear && row.effectivePeriodMonth)
    return `${row.effectivePeriodYear}-${String(row.effectivePeriodMonth).padStart(2, "0")}`;
  return row.date.slice(0, 7);
}

function inRange(row: AuditRow, f: AuditFilter): boolean {
  if (f.basis === "periode") {
    const m = effectiveMonth(row);
    return (!f.from || m >= f.from.slice(0, 7)) && (!f.to || m <= f.to.slice(0, 7));
  }
  return (!f.from || row.date >= f.from) && (!f.to || row.date <= f.to);
}

function haystack(r: AuditRow): string {
  return [r.sourceDestination, r.transactionDetails, r.notes, r.description, r.category, r.branch]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
}

export function applyFilter<T extends AuditRow>(rows: T[], f: AuditFilter): T[] {
  const words = f.query.toLowerCase().split(/\s+/).filter(Boolean);
  return rows.filter((r) => {
    if (!inRange(r, f)) return false;
    // Memilih kategorinya secara langsung tetap menampilkannya.
    if (!f.transfers && r.category === TRANSFER_CATEGORY && !f.categories.includes(TRANSFER_CATEGORY)) return false;
    if (f.direction === "masuk" && !(r.credit > 0)) return false;
    if (f.direction === "keluar" && !(r.debit > 0)) return false;
    if (f.categories.length && !f.categories.includes(r.category ?? NO_VALUE)) return false;
    if (f.branches.length && !f.branches.includes(r.branch ?? NO_VALUE)) return false;
    if (f.incomplete && r.category && r.branch) return false;
    if (f.sources.length && !f.sources.includes(r.source ?? NO_VALUE)) return false;
    const amount = r.debit || r.credit;
    if (f.min !== null && amount < f.min) return false;
    if (f.max !== null && amount > f.max) return false;
    if (words.length) {
      const hay = haystack(r);
      if (!words.every((w) => hay.includes(w))) return false;
    }
    return true;
  });
}

export interface Totals {
  count: number;
  masuk: number;
  keluar: number;
  net: number;
}

export function totals(rows: AuditRow[]): Totals {
  let masuk = 0;
  let keluar = 0;
  for (const r of rows) {
    masuk += r.credit;
    keluar += r.debit;
  }
  return { count: rows.length, masuk, keluar, net: masuk - keluar };
}

export interface Group extends Totals {
  key: string;
}

function groupBy(rows: AuditRow[], keyOf: (r: AuditRow) => string): Group[] {
  const map = new Map<string, AuditRow[]>();
  for (const r of rows) {
    const k = keyOf(r);
    const list = map.get(k);
    if (list) list.push(r);
    else map.set(k, [r]);
  }
  return [...map]
    .map(([key, list]) => ({ key, ...totals(list) }))
    .sort((a, b) => b.masuk + b.keluar - (a.masuk + a.keluar));
}

export const byCategory = (rows: AuditRow[]) => groupBy(rows, (r) => r.category ?? NO_VALUE);

const BANK_TAIL =
  /\s+(?:Bank\s+[A-Za-z ]+?|BCA(?:\s+Digital)?|BRI|BNI|BTN|BSI|Mandiri|Seabank|SeaBank|Jago|ShopeePay|GoPay|DANA|OVO|PLN|CIMB\s+Niaga|OCBC(?:\s+NISP)?)?\s*\d{6,}.*$/i;

/**
 * Nama pihak lawan tanpa nama bank dan nomor rekening, supaya transfer ke orang yang sama lewat rekening berbeda
 * terkumpul jadi satu.
 */
export function counterparty(r: AuditRow): string {
  const raw = (r.sourceDestination ?? "").trim() || (r.description ?? "").trim();
  const name = raw.replace(BANK_TAIL, "").trim();
  return name || raw || NO_VALUE;
}

export const byCounterparty = (rows: AuditRow[]) => groupBy(rows, (r) => counterparty(r).toUpperCase());

// ── Pintasan ────────────────────────────────────────────────────────────

export interface QuickView {
  id: string;
  label: string;
  categories: string[];
}

export const QUICK_VIEWS: QuickView[] = [
  { id: "gaji", label: "Gaji", categories: ["Salaries & Wages"] },
  { id: "bahan", label: "Bahan", categories: ["Cost of Goods Sold"] },
  { id: "penjualan", label: "Penjualan", categories: ["Sales", "Revenue"] },
  { id: "aset", label: "Aset", categories: ["Asset Investment"] },
  { id: "dividen", label: "Dividen", categories: ["Dividend"] },
  { id: "transfer", label: "Pindah dana", categories: [TRANSFER_CATEGORY] },
];

export type PeriodId = "bulan-ini" | "bulan-lalu" | "3-bulan" | "tahun-ini" | "semua";

export const PERIODS: { id: PeriodId; label: string }[] = [
  { id: "bulan-ini", label: "Bulan ini" },
  { id: "bulan-lalu", label: "Bulan lalu" },
  { id: "3-bulan", label: "3 bulan" },
  { id: "tahun-ini", label: "Tahun ini" },
  { id: "semua", label: "Semua" },
];

const iso = (y: number, m: number, d: number) => new Date(Date.UTC(y, m, d)).toISOString().slice(0, 10);

/** Rentang tanggal sebuah pintasan periode, dihitung dari `today` (YYYY-MM-DD). */
export function periodRange(id: PeriodId, today: string): { from: string; to: string } {
  const y = Number(today.slice(0, 4));
  const m = Number(today.slice(5, 7)) - 1;
  if (id === "bulan-ini") return { from: iso(y, m, 1), to: iso(y, m + 1, 0) };
  if (id === "bulan-lalu") return { from: iso(y, m - 1, 1), to: iso(y, m, 0) };
  if (id === "3-bulan") return { from: iso(y, m - 2, 1), to: iso(y, m + 1, 0) };
  if (id === "tahun-ini") return { from: iso(y, 0, 1), to: iso(y, 11, 31) };
  return { from: "", to: "" };
}

// ── URL & CSV ───────────────────────────────────────────────────────────

export function filterToParams(f: AuditFilter): URLSearchParams {
  const p = new URLSearchParams();
  if (f.from) p.set("dari", f.from);
  if (f.to) p.set("sampai", f.to);
  if (f.basis !== "tanggal") p.set("basis", f.basis);
  for (const c of f.categories) p.append("kat", c);
  for (const b of f.branches) p.append("cab", b);
  if (f.direction !== "semua") p.set("arah", f.direction);
  if (f.min !== null) p.set("min", String(f.min));
  if (f.max !== null) p.set("maks", String(f.max));
  if (f.query) p.set("cari", f.query);
  if (f.incomplete) p.set("kosong", "1");
  if (f.transfers) p.set("pindah", "1");
  for (const s of f.sources) p.append("sumber", s);
  return p;
}

export function filterFromParams(p: URLSearchParams): AuditFilter {
  const num = (k: string) => {
    const v = p.get(k);
    return v !== null && v !== "" && Number.isFinite(Number(v)) ? Number(v) : null;
  };
  const date = (k: string) => (/^\d{4}-\d{2}-\d{2}$/.test(p.get(k) ?? "") ? (p.get(k) as string) : "");
  const arah = p.get("arah");
  return {
    from: date("dari"),
    to: date("sampai"),
    basis: p.get("basis") === "periode" ? "periode" : "tanggal",
    categories: p.getAll("kat"),
    branches: p.getAll("cab"),
    direction: arah === "masuk" || arah === "keluar" ? arah : "semua",
    min: num("min"),
    max: num("maks"),
    query: p.get("cari") ?? "",
    incomplete: p.get("kosong") === "1",
    transfers: p.get("pindah") === "1",
    sources: p.getAll("sumber"),
  };
}

function csvCell(v: string | number | null): string {
  const s = v === null ? "" : String(v);
  // Awalan = + - @ pada teks bisa dibaca Excel sebagai rumus.
  const safe = typeof v === "string" && /^[=+\-@]/.test(s) ? `'${s}` : s;
  return /[",\n;]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

export function toCsv(rows: AuditRow[]): string {
  const head = ["Tanggal", "Jam", "Pihak", "Jenis", "Catatan", "Keluar", "Masuk", "Saldo", "Kategori", "Cabang", "Periode", "Sumber"];
  const body = rows.map((r) =>
    [
      r.date,
      r.time,
      r.sourceDestination ?? r.description,
      r.transactionDetails,
      r.notes,
      r.debit || null,
      r.credit || null,
      r.runningBalance,
      r.category,
      r.branch,
      effectiveMonth(r),
      r.source ?? null,
    ]
      .map(csvCell)
      .join(",")
  );
  return [head.join(","), ...body].join("\n");
}
