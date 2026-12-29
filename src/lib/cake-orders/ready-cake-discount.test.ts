import { test } from "node:test";
import assert from "node:assert/strict";
import { applySaleDiscount, readyCakePriceError, restoreSaleDiscount, type ReadyCakePricing } from "./ready-cake-discount.ts";

const cake = (o: Partial<ReadyCakePricing> = {}): ReadyCakePricing => ({
  base_price_idr: 75_000,
  add_ons_idr: 10_000,
  delivery_fee_idr: 0,
  discount_kind: "none",
  discount_value: 0,
  discount_idr: 0,
  total_idr: 85_000,
  ...o,
});

test("diskon 20%: total pesanan = harga jual, selisihnya jadi diskon nominal", () => {
  const p = applySaleDiscount(cake(), 68_000);
  assert.equal(p.total_idr, 68_000);
  assert.equal(p.discount_kind, "nominal");
  assert.equal(p.discount_idr, 17_000);
  assert.equal(75_000 + 10_000 - p.discount_idr, p.total_idr);
  assert.equal("payment_status" in p, false);
});

test("dibatalkan: harga dan diskon semula kembali", () => {
  const before = cake();
  const sold = { ...before, ...applySaleDiscount(before, 68_000) };
  const r = restoreSaleDiscount(sold, sold.pre_sale_discount);
  assert.deepEqual(r, { pre_sale_discount: null, discount_kind: "none", discount_value: 0, discount_idr: 0, total_idr: 85_000 });
});

test("pesanan yang sudah berdiskon persen: ditambah diskon kasir lalu kembali persis", () => {
  const before = cake({ discount_kind: "percent", discount_value: 10, discount_idr: 8_500, total_idr: 76_500 });
  const p = applySaleDiscount(before, 60_000);
  assert.equal(p.discount_idr, 25_000);
  const r = restoreSaleDiscount({ ...before, ...p }, p.pre_sale_discount);
  assert.equal(r.discount_kind, "percent");
  assert.equal(r.discount_value, 10);
  assert.equal(r.total_idr, 76_500);
});

test("gratis: ditandai lunas, dan kembali belum lunas saat dibatalkan", () => {
  const p = applySaleDiscount(cake(), 0);
  assert.equal(p.total_idr, 0);
  assert.equal(p.payment_status, "paid");
  assert.equal(restoreSaleDiscount({ ...cake(), ...p }, p.pre_sale_discount).payment_status, "unpaid");
});

test("harga diskon tidak sah ditolak", () => {
  assert.equal(readyCakePriceError("A", 85_000, 68_000), null);
  assert.equal(readyCakePriceError("A", 85_000, 0), null);
  for (const bad of [85_000, 90_000, -1, 68_000.5, Number.NaN]) assert.ok(readyCakePriceError("A", 85_000, bad));
});
