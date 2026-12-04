import { test } from "node:test";
import assert from "node:assert/strict";
import { validateFeedback } from "./validate.ts";
import { computeFeedbackStats, targetDays } from "./stats.ts";
import { feedbackDailyTargetFor } from "./constants.ts";
import { DEFAULT_THRESHOLDS } from "../scorecard/thresholds.ts";

const ok = { visitType: "first", rating: 5, aspects: ["kebersihan"], comment: "", productWish: "" };

test("isian sah dibersihkan", () => {
  const r = validateFeedback({ ...ok, comment: "  enak   banget  ", productWish: " roti sobek " });
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.equal(r.data.comment, "enak banget");
    assert.equal(r.data.productWish, "roti sobek");
    assert.equal(r.data.comment === null, false);
  }
});

test("wajib: jenis kunjungan, bintang 1-5, dan masukan (tombol atau tulisan)", () => {
  assert.equal(validateFeedback({ ...ok, visitType: "x" }).ok, false);
  assert.equal(validateFeedback({ ...ok, rating: 0 }).ok, false);
  assert.equal(validateFeedback({ ...ok, rating: 6 }).ok, false);
  assert.equal(validateFeedback({ ...ok, rating: 4.5 }).ok, false);
  assert.equal(validateFeedback({ ...ok, aspects: [], comment: "" }).ok, false);
  assert.equal(validateFeedback({ ...ok, aspects: [], comment: "bagus" }).ok, true);
});

test("tombol tak dikenal dibuang; 'sudah bagus semua' menggantikan yang lain", () => {
  const r = validateFeedback({ ...ok, aspects: ["kebersihan", "xx", "sudah_bagus", "harga"] });
  assert.equal(r.ok && r.data.aspects.join(","), "sudah_bagus");
  const r2 = validateFeedback({ ...ok, aspects: ["xx"] });
  assert.equal(r2.ok, false);
});

test("urutan tampil dibersihkan: kunci tak dikenal dan duplikat dibuang", () => {
  const r = validateFeedback({ ...ok, aspectOrder: ["harga", "xx", "rasa", "harga", 5] });
  assert.equal(r.ok && r.data.aspectOrder?.join(","), "harga,rasa");
  const none = validateFeedback({ ...ok });
  assert.equal(none.ok && none.data.aspectOrder, null);
});

test("hari target hanya hari kerja, dan tidak menghitung hari sebelum feedback pertama", () => {
  assert.equal(targetDays(null, "2026-11-10"), 26); // 30 hari dikurangi 4 Minggu
  assert.equal(targetDays("2026-11-10", "2026-11-10"), 1);
  assert.equal(targetDays("2026-11-01", "2026-11-10"), 8); // 1 dan 8 November hari Minggu
  assert.equal(targetDays("2026-09-01", "2026-11-10"), 26);
  assert.equal(targetDays("2026-08-01", "2026-08-31"), 23); // jendela 2–31 Agu: 5 Minggu + 17 dan 25 Agu tanggal merah
});

test("hijau turun ke kuning bila jumlah di bawah target; merah tidak karena jumlah", () => {
  const t = DEFAULT_THRESHOLDS; // hijau >= 4,5; kuning >= 4
  const many = Array(30).fill(5); // 3 per hari x 10 hari
  assert.equal(computeFeedbackStats(many, 10, t).band, "green");
  assert.equal(computeFeedbackStats(many, 11, t).band, "yellow");
  assert.equal(computeFeedbackStats([4.2, 4.2], 10, t).band, "yellow");
  assert.equal(computeFeedbackStats([3, 3], 10, t).band, "red");
  const empty = computeFeedbackStats([], 10, t);
  assert.equal(empty.band, null);
  assert.equal(empty.average, null);
});

test("target 3 per hari berlaku mulai Desember 2026", () => {
  assert.equal(feedbackDailyTargetFor("2026-11-30"), 5);
  assert.equal(feedbackDailyTargetFor("2026-12-01"), 3);
});

test("urutan acak: semua tombol tepat sekali, 'sudah bagus semua' terakhir", async () => {
  const { shuffledAspectOrder } = await import("./order.ts");
  const { FEEDBACK_ASPECTS } = await import("./constants.ts");
  for (const rand of [() => 0, () => 0.999, Math.random]) {
    const o = shuffledAspectOrder(rand);
    assert.equal(o.length, FEEDBACK_ASPECTS.length);
    assert.equal(new Set(o).size, o.length);
    assert.equal(o[o.length - 1], "sudah_bagus");
  }
});
