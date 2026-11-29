import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { carryoverError, noteRequired, reasonLabel } from "./carryover.ts";

describe("carryoverError", () => {
  it("menerima alasan preset tanpa catatan", () => {
    assert.equal(carryoverError("sale", { reasonCode: "bayar_besok", note: "" }, false), null);
    assert.equal(carryoverError("cake", { reasonCode: "ambil_besok", note: "" }, false), null);
  });

  it("menolak kode yang bukan milik jenisnya", () => {
    assert.notEqual(carryoverError("sale", { reasonCode: "ambil_besok", note: "" }, false), null);
    assert.notEqual(carryoverError("cake", { reasonCode: "bayar_besok", note: "" }, false), null);
    assert.notEqual(carryoverError("sale", { reasonCode: "", note: "" }, false), null);
  });

  it("Lainnya wajib catatan minimal 3 karakter", () => {
    assert.notEqual(carryoverError("sale", { reasonCode: "lainnya", note: "  " }, false), null);
    assert.notEqual(carryoverError("sale", { reasonCode: "lainnya", note: "ab" }, false), null);
    assert.equal(carryoverError("sale", { reasonCode: "lainnya", note: "abc" }, false), null);
  });

  it("pesanan yang sudah pernah ditunda wajib catatan baru walau alasannya preset", () => {
    assert.notEqual(carryoverError("sale", { reasonCode: "bayar_besok", note: "" }, true), null);
    assert.equal(carryoverError("sale", { reasonCode: "bayar_besok", note: "janji transfer Jumat" }, true), null);
    assert.equal(noteRequired("bayar_besok", true), true);
    assert.equal(noteRequired("bayar_besok", false), false);
  });
});

describe("reasonLabel", () => {
  it("memetakan kode ke label, kode asing apa adanya", () => {
    assert.equal(reasonLabel("sale", "bayar_besok"), "Pelanggan bayar besok");
    assert.equal(reasonLabel("cake", "belum_datang"), "Pelanggan belum datang");
    assert.equal(reasonLabel("sale", "xyz"), "xyz");
  });
});
