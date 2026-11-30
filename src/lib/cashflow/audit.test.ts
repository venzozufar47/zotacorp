import { test } from "node:test";
import assert from "node:assert/strict";
import {
  applyFilter,
  byCounterparty,
  counterparty,
  EMPTY_FILTER,
  filterFromParams,
  filterToParams,
  periodRange,
  toCsv,
  totals,
  type AuditRow,
} from "./audit.ts";

const row = (o: Partial<AuditRow>): AuditRow => ({
  id: "x",
  date: "2026-11-05",
  time: null,
  sourceDestination: null,
  transactionDetails: null,
  notes: null,
  description: "d",
  debit: 0,
  credit: 0,
  runningBalance: null,
  category: "Salaries & Wages",
  branch: "Pare",
  effectivePeriodYear: null,
  effectivePeriodMonth: null,
  ...o,
});

test("gaji Oktober yang dibayar November: ikut Oktober bila dasarnya periode", () => {
  const r = row({ debit: 100, effectivePeriodYear: 2026, effectivePeriodMonth: 10 });
  const okt = { ...EMPTY_FILTER, from: "2026-10-01", to: "2026-10-31" };
  assert.equal(applyFilter([r], okt).length, 0);
  assert.equal(applyFilter([r], { ...okt, basis: "periode" }).length, 1);
});

test("filter kategori, arah, nominal, dan semua kata pencarian", () => {
  const rows = [
    row({ id: "a", debit: 500, notes: "gaji mingguan mas Yuan" }),
    row({ id: "b", credit: 900, category: "Sales", notes: "cake" }),
    row({ id: "c", debit: 50, category: null }),
  ];
  const ids = (f: Partial<typeof EMPTY_FILTER>) => applyFilter(rows, { ...EMPTY_FILTER, ...f }).map((r) => r.id);
  assert.deepEqual(ids({ categories: ["Salaries & Wages"] }), ["a"]);
  assert.deepEqual(ids({ direction: "masuk" }), ["b"]);
  assert.deepEqual(ids({ min: 100, max: 600 }), ["a"]);
  assert.deepEqual(ids({ query: "yuan gaji" }), ["a"]);
  assert.deepEqual(ids({ incomplete: true }), ["c"]);
  assert.deepEqual(totals(rows), { count: 3, masuk: 900, keluar: 550, net: 350 });
});

test("pindah dana disembunyikan kecuali diminta atau dipilih kategorinya", () => {
  const rows = [row({ id: "a", debit: 5 }), row({ id: "w", debit: 9, category: "Wealth Transfer" })];
  const ids = (f: Partial<typeof EMPTY_FILTER>) => applyFilter(rows, { ...EMPTY_FILTER, ...f }).map((r) => r.id);
  assert.deepEqual(ids({}), ["a"]);
  assert.deepEqual(ids({ transfers: true }), ["a", "w"]);
  assert.deepEqual(ids({ categories: ["Wealth Transfer"] }), ["w"]);
});

test("filter sumber uang memisahkan laci dari dompet", () => {
  const rows = [row({ id: "l", debit: 1, source: "Laci" }), row({ id: "s", debit: 2, source: "Seabank" })];
  assert.deepEqual(applyFilter(rows, { ...EMPTY_FILTER, sources: ["Seabank"] }).map((r) => r.id), ["s"]);
  assert.equal(filterFromParams(filterToParams({ ...EMPTY_FILTER, sources: ["Laci"] })).sources[0], "Laci");
});

test("orang yang sama lewat dua bank terkumpul jadi satu penerima", () => {
  const a = row({ sourceDestination: "NISA ALYA ALMAIDAH BRI 017201100215508", debit: 10 });
  const b = row({ sourceDestination: "NISA ALYA ALMAIDAH ShopeePay 085856115482", debit: 5 });
  assert.equal(counterparty(a), "NISA ALYA ALMAIDAH");
  assert.equal(counterparty(b), "NISA ALYA ALMAIDAH");
  assert.equal(counterparty(row({ sourceDestination: "Outgoing Transfer Fee" })), "Outgoing Transfer Fee");
  const [g] = byCounterparty([a, b]);
  assert.equal(g.count, 2);
  assert.equal(g.keluar, 15);
});

test("rentang pintasan periode melewati pergantian tahun", () => {
  assert.deepEqual(periodRange("bulan-lalu", "2027-01-15"), { from: "2026-12-01", to: "2026-12-31" });
  assert.deepEqual(periodRange("3-bulan", "2026-11-30"), { from: "2026-09-01", to: "2026-11-30" });
});

test("filter bolak-balik lewat URL; CSV menetralkan teks berawalan rumus", () => {
  const f = { ...EMPTY_FILTER, categories: ["Salaries & Wages"], basis: "periode" as const, min: 5, query: "a b" };
  assert.deepEqual(filterFromParams(new URLSearchParams(filterToParams(f).toString())), f);
  const csv = toCsv([row({ sourceDestination: "=HYPERLINK(1)", notes: 'a,"b"', debit: 7 })]);
  assert.ok(csv.includes("'=HYPERLINK(1)"));
  assert.ok(csv.includes('"a,""b"""'));
});
