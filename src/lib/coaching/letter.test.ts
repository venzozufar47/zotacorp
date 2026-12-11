import test from "node:test";
import assert from "node:assert/strict";
import { defaultLetter, letterSummary, parseLetter, unitName } from "./letter.ts";

const filled = { ...defaultLetter("sp1"), dasar: [{ judul: "Kedisiplinan waktu", uraian: "Sering telat" }] };

test("surat lengkap lolos, butir kosong dibuang", () => {
  const res = parseLetter({ ...filled, dasar: [...filled.dasar, { judul: " ", uraian: "" }] });
  assert.ok(res.ok);
  assert.equal(res.letter.dasar.length, 1);
  assert.equal(letterSummary("sp1", res.letter), "Surat Peringatan Pertama (SP1)\n1. Kedisiplinan waktu");
});

test("dasar penerbitan wajib punya judul dan uraian", () => {
  assert.equal(parseLetter(defaultLetter("sp1")).ok, false);
  assert.equal(parseLetter({ ...filled, dasar: [{ judul: "Etika", uraian: "" }] }).ok, false);
  assert.equal(parseLetter(null).ok, false);
});

test("istilah mengikuti unit bisnis dan atasan", () => {
  const kp = defaultLetter("sp1", { unit: "Haengbocake", atasan: "Kepala Produksi" });
  assert.match(kp.pembuka, /keputusan Kepala Produksi setelah berdiskusi dengan Owner Haengbocake/);
  const yeobo = defaultLetter("sp1", { unit: unitName("Yeobo Space"), atasan: null });
  assert.match(yeobo.pembuka, /keputusan Owner Yeobo Space\./);
  assert.doesNotMatch(yeobo.pembuka + yeobo.perbaikan, /Haengbocake|Koordinator/);
  assert.equal(unitName("Haengbocake Pare"), "Haengbocake");
});
