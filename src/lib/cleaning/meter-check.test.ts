import test from "node:test";
import assert from "node:assert/strict";
import { isMeterReadingSuspicious } from "./meter-check.ts";

test("salah baca yang menyembunyikan token menipis ditandai", () => {
  // Data nyata Meteran A: foto 63,32 dan 38,17, terbaca 633,32 dan 98,17.
  assert.equal(isMeterReadingSuspicious(633.32, [90.07, 119.5], 90), true);
  assert.equal(isMeterReadingSuspicious(98.17, [633.32, 90.07], 90), true);
});

test("lonjakan tak wajar ditandai walau saldo masih banyak", () => {
  assert.equal(isMeterReadingSuspicious(7749, [402.02, 412.25], 10), true);
});

test("turun, isi ulang saat saldo masih aman, dan bacaan pertama tidak ditandai", () => {
  assert.equal(isMeterReadingSuspicious(342.17, [364.77, 390.98], 90), false);
  assert.equal(isMeterReadingSuspicious(750, [365.22, 290.65], 90), false);
  assert.equal(isMeterReadingSuspicious(424.59, [], 90), false);
});
