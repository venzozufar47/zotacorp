import test from "node:test";
import assert from "node:assert/strict";
import { defaultLetter, isSignatureDataUrl, letterSummary, parseLetter } from "./letter.ts";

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

test("tanda tangan hanya data URL PNG/JPG", () => {
  assert.equal(isSignatureDataUrl("data:image/png;base64,iVBORw0KGgo="), true);
  assert.equal(isSignatureDataUrl("data:image/webp;base64,AAAA"), false);
  assert.equal(isSignatureDataUrl("https://contoh.test/ttd.png"), false);
});
