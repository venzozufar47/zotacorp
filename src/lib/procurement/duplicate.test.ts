import { test } from "node:test";
import assert from "node:assert/strict";
import { expenseLabel, likelyDuplicate } from "./duplicate.ts";

const AUTO = "Pengeluaran uang laci · dicatat Diva · kasir shift Diva — nota terlampir";

test("ongkir yang sama di uang laci terdeteksi walau nominal kelipatan 5.000", () => {
  const label = expenseLabel({ description: "Ongkir cake m sahwa", notes: AUTO });
  assert.equal(label, "Ongkir cake m sahwa");
  assert.equal(likelyDuplicate(65_000, "Ongkir cake sahwaludin", label), true);
});

test("nominal bulat dengan belanja berbeda tidak memicu peringatan", () => {
  assert.equal(likelyDuplicate(10_000, "Refund uang cake vania bowen", "Ongkir cake"), false);
  assert.equal(likelyDuplicate(20_000, "Es batu · Toko es", "Beli strawberry · Toko buah"), false);
});

test("nominal tidak bulat yang sama selalu diperingatkan", () => {
  assert.equal(likelyDuplicate(28_858, "Paper bag", "Lakban"), true);
});

test("tanpa keterangan memakai catatan lalu kategori", () => {
  assert.equal(expenseLabel({ description: " ", notes: "Catatan", category: "Utilities" }), "Catatan");
  assert.equal(expenseLabel({ category: "Utilities" }), "Utilities");
});
