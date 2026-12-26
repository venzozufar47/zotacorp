import { test } from "node:test";
import assert from "node:assert/strict";
import { pesananReceiptBody, type PesananReceiptSource } from "./pesanan-receipt.ts";

const pesanan = (o: Partial<PesananReceiptSource> = {}): PesananReceiptSource => ({
  id: "10a0555f-3c0f-436c-8e0d-12e144fc8bca",
  customerName: "Rudiansyah",
  fulfillmentType: "take_away",
  total: 130_000,
  grossTotal: 130_000,
  discountAmount: 0,
  items: [{ productName: "Snack Box", variantName: "Isi 3", sugarLevel: null, iceLevel: null, qty: 10, subtotal: 130_000 }],
  ...o,
});

test("belum bayar: metode pending, tanpa uang tunai dan kembalian", () => {
  const d = pesananReceiptBody(pesanan(), { method: "pending", cashReceived: 200_000 });
  assert.equal(d.method, "pending");
  assert.equal(d.cashReceived, null);
  assert.equal(d.change, null);
  assert.equal(d.saleShortId, "10a0555f");
  assert.equal(d.items[0].name, "Snack Box — Isi 3");
  assert.equal(d.items[0].note, null);
});

test("pesanan berdiskon: jumlah item = subtotal, potongan ikut tercetak", () => {
  const d = pesananReceiptBody(pesanan({ total: 97_500, grossTotal: 115_000, discountAmount: 17_500 }), { method: "qris" });
  assert.equal(d.grossTotal - d.discountAmount, d.total);
  assert.equal(d.discountAmount, 17_500);
});

test("tunai: kembalian dari total setelah diskon", () => {
  const d = pesananReceiptBody(pesanan({ total: 97_500, grossTotal: 115_000, discountAmount: 17_500 }), { method: "cash", cashReceived: 100_000 });
  assert.equal(d.cashReceived, 100_000);
  assert.equal(d.change, 2_500);
});
