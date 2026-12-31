import { test } from "node:test";
import assert from "node:assert/strict";
import { resignedSlipStays } from "./resigned.ts";

const des = (o = {}) => ({ net_total: 78_261, payment_status: "unpaid", month: 12, year: 2026, ...o });

test("belum dibayar: selalu tampil, kapan pun resign", () => {
  assert.equal(resignedSlipStays(des(), "2026-12-31T11:21:31Z"), true);
  assert.equal(resignedSlipStays(des(), "2027-06-01T00:00:00Z"), true);
  assert.equal(resignedSlipStays(des(), null), true);
});

test("slip Rp0 tidak pernah tampil", () => {
  assert.equal(resignedSlipStays(des({ net_total: 0 }), "2026-12-31T11:21:31Z"), false);
});

test("sudah lunas: tampil hanya bila resign di bulan slip atau bulan sesudahnya", () => {
  const paid = des({ payment_status: "paid" });
  assert.equal(resignedSlipStays(paid, "2026-12-01T00:00:00Z"), true);
  assert.equal(resignedSlipStays(paid, "2027-01-31T10:00:00Z"), true);
  assert.equal(resignedSlipStays(paid, "2027-01-31T18:00:00Z"), false); // 1 Februari WIB
  assert.equal(resignedSlipStays(paid, "2026-11-27T00:00:00Z"), false);
  assert.equal(resignedSlipStays(paid, null), false);
});
