import { test } from "node:test";
import assert from "node:assert/strict";
import { buildTodayPlan, opnameSession, SESSION_ANCHOR_BY_BRAND, ONBOARDING_BUDGET, DAILY_BUDGET, SESSION_BUDGET, type PlanMaterial } from "./cycle-count.ts";

const NOW = Date.parse("2026-11-05T03:00:00Z");
const mk = (id: string, o: Partial<PlanMaterial> = {}): PlanMaterial => ({
  id,
  category: "Tepung & Pati",
  cls: "B",
  usageCost: 1000,
  lastCountBeforeToday: null,
  countedToday: false,
  status: "aman",
  lastOutOfTolerance: false,
  inRecipe: true,
  everCounted: false,
  ...o,
});

test("Tahap 1: bahan belum pernah dihitung didahulukan, kuota 20, urut biaya pemakaian", () => {
  const ms = Array.from({ length: 30 }, (_, i) => mk(`m${i}`, { usageCost: i }));
  const plan = buildTodayPlan(ms, NOW);
  assert.equal(plan.length, ONBOARDING_BUDGET);
  assert.equal(plan[0].id, "m29");
  assert.ok(plan.every((p) => p.reasons.includes("belum_pernah")));
});

test("bahan di luar resep yang belum pernah dihitung tidak masuk daftar", () => {
  const ms = [mk("a"), mk("b", { inRecipe: false })];
  assert.deepEqual(
    buildTodayPlan(ms, NOW).map((p) => p.id),
    ["a"]
  );
});

test("Tahap 2 (semua pernah dihitung): kembali ke ABC dengan kuota biasa", () => {
  const last = new Date(NOW - 10 * 86_400_000).toISOString();
  const ms = Array.from({ length: 30 }, (_, i) => mk(`m${i}`, { everCounted: true, lastCountBeforeToday: last, cls: "A" }));
  assert.equal(buildTodayPlan(ms, NOW).length, DAILY_BUDGET);
});

test("hitung ulang dibatasi 3 slot di Tahap 1", () => {
  const last = new Date(NOW - 2 * 86_400_000).toISOString();
  const re = Array.from({ length: 6 }, (_, i) => mk(`r${i}`, { everCounted: true, lastCountBeforeToday: last, lastOutOfTolerance: true }));
  const fresh = Array.from({ length: 25 }, (_, i) => mk(`f${i}`));
  const plan = buildTodayPlan([...re, ...fresh], NOW);
  assert.equal(plan.filter((p) => p.reasons.includes("hitung_ulang")).length, 3);
  assert.equal(plan.length, ONBOARDING_BUDGET);
});

/** Daftar tanggal sesi Desember 2026 untuk satu bitmask hari kerja. */
const sessions = (mask: number) =>
  Array.from({ length: 28 }, (_, i) => i + 4)
    .filter((d) => opnameSession(`2026-12-${String(d).padStart(2, "0")}`, mask).isSessionDay);

test("3 hari sekali dihitung dari 10 Des; hari libur menggeser sesi", () => {
  assert.deepEqual(sessions(126), [10, 14, 17, 21, 24, 28, 31]); // Senin–Sabtu
  assert.deepEqual(sessions(124), [10, 15, 18, 22, 25, 29]); // Selasa–Sabtu
  assert.deepEqual(opnameSession("2026-12-09", 124), { isSessionDay: false, nextDate: "2026-12-10" });
  assert.deepEqual(opnameSession("2026-12-11", 126), { isSessionDay: false, nextDate: "2026-12-14" });
});

test("Semarang: sesi 25 Des dimajukan ke 24 Des, berikutnya 29 Des", () => {
  const anchor = SESSION_ANCHOR_BY_BRAND["Haengbocake Semarang"];
  assert.deepEqual(opnameSession("2026-12-24", 124, anchor), { isSessionDay: true, nextDate: "2026-12-24" });
  assert.deepEqual(opnameSession("2026-12-25", 124, anchor), { isSessionDay: false, nextDate: "2026-12-29" });
  assert.equal(SESSION_ANCHOR_BY_BRAND["Haengbocake Pare"], undefined);
});

test("sebelum 4 Des tetap tiap hari", () => {
  for (const d of ["2026-11-29", "2026-12-01", "2026-12-03"]) assert.equal(opnameSession(d, 126).isSessionDay, true);
});

test("kuota sesi penuh, juga saat masih ada bahan yang belum pernah dihitung", () => {
  const last = new Date(NOW - 10 * 86_400_000).toISOString();
  const old = Array.from({ length: 50 }, (_, i) => mk(`m${i}`, { everCounted: true, lastCountBeforeToday: last, cls: "A" }));
  assert.equal(buildTodayPlan(old, NOW, SESSION_BUDGET).length, SESSION_BUDGET);
  assert.equal(buildTodayPlan([...old, mk("baru")], NOW, SESSION_BUDGET).length, SESSION_BUDGET);
});

const DAY = 86_400_000;
const counted = (id: string, daysAgo: number, o: Partial<PlanMaterial> = {}) =>
  mk(id, { everCounted: true, lastCountBeforeToday: new Date(NOW - daysAgo * DAY).toISOString(), ...o });

test("hitung ulang dibatasi seperempat kuota (selisih rupiah terbesar), sisanya giliran bahan terlama", () => {
  const re = Array.from({ length: 40 }, (_, i) => counted(`r${i}`, 3, { cls: "A", lastOutOfTolerance: true, lastVarianceValue: -1000 * i }));
  const old = Array.from({ length: 60 }, (_, i) => counted(`o${i}`, 31 + i, { cls: "C" }));
  const ids = buildTodayPlan([...re, ...old], NOW, SESSION_BUDGET).map((p) => p.id);
  assert.equal(ids.length, SESSION_BUDGET);
  assert.equal(new Set(ids).size, SESSION_BUDGET);
  for (let i = 28; i < 40; i++) assert.ok(ids.includes(`r${i}`));
  for (let i = 44; i < 60; i++) assert.ok(ids.includes(`o${i}`));
});

test("bahan yang hanya hitung ulang tidak menggeser bahan jatuh tempo", () => {
  const re = Array.from({ length: 40 }, (_, i) => counted(`r${i}`, 1, { lastOutOfTolerance: true, lastVarianceValue: 1000 * i }));
  const old = Array.from({ length: 60 }, (_, i) => counted(`o${i}`, 31 + i, { cls: "C" }));
  const plan = buildTodayPlan([...re, ...old], NOW, SESSION_BUDGET);
  assert.equal(plan.filter((p) => p.reasons.includes("hitung_ulang")).length, 12);
});

test("satu bahan baru ikut daftar rutin, tidak menahannya", () => {
  const old = Array.from({ length: 60 }, (_, i) => counted(`o${i}`, 40));
  const plan = buildTodayPlan([...old, mk("baru")], NOW, SESSION_BUDGET);
  assert.equal(plan.length, SESSION_BUDGET);
  assert.equal(plan[0].id, "baru");
});
