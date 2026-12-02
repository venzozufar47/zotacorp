import test from "node:test";
import assert from "node:assert/strict";
import { computeSickCredit } from "./sick-credit.ts";

const MON_FRI = [1, 2, 3, 4, 5];

test("hanya hari kerja yang dikreditkan: Sen–Jum sakit Kamis sampai Selasa = 4 hari", () => {
  // 2026-12-03 Kamis … 2026-12-08 Selasa; Sabtu 5 dan Minggu 6 dilewati.
  const r = computeSickCredit({
    leaves: [{ start: "2026-12-03", end: "2026-12-08" }],
    month: 12, year: 2026, weekdays: MON_FRI, attendedDates: [],
  });
  assert.deepEqual(r.dates, ["2026-12-03", "2026-12-04", "2026-12-07", "2026-12-08"]);
  assert.deepEqual(r.overQuota, []);
});

test("hari yang sudah punya absen tidak dikreditkan lagi", () => {
  const r = computeSickCredit({
    leaves: [{ start: "2026-12-03", end: "2026-12-04" }],
    month: 12, year: 2026, weekdays: MON_FRI, attendedDates: ["2026-12-03"],
  });
  assert.deepEqual(r.dates, ["2026-12-04"]);
});

test("izin yang bertumpuk tidak menghitung satu hari dua kali", () => {
  const r = computeSickCredit({
    leaves: [
      { start: "2026-12-07", end: "2026-12-08" },
      { start: "2026-12-08", end: "2026-12-09" },
    ],
    month: 12, year: 2026, weekdays: MON_FRI, attendedDates: [],
  });
  assert.deepEqual(r.dates, ["2026-12-07", "2026-12-08", "2026-12-09"]);
});

test("rentang lintas bulan: hanya bagian bulan ini yang dikreditkan", () => {
  const leave = [{ start: "2026-11-30", end: "2026-12-02" }];
  const nov = computeSickCredit({ leaves: leave, month: 11, year: 2026, weekdays: MON_FRI, attendedDates: [] });
  const dec = computeSickCredit({ leaves: leave, month: 12, year: 2026, weekdays: MON_FRI, attendedDates: [] });
  assert.deepEqual(nov.dates, ["2026-11-30"]);
  assert.deepEqual(dec.dates, ["2026-12-01", "2026-12-02"]);
});

test("kuota tahunan: hari ke-13 dan seterusnya tidak dibayar, urut tanggal", () => {
  // Sen–Jum selama tiga pekan di Maret = 15 hari kerja.
  const r = computeSickCredit({
    leaves: [{ start: "2026-03-02", end: "2026-03-20" }],
    month: 3, year: 2026, weekdays: MON_FRI, attendedDates: [], quota: 12,
  });
  assert.equal(r.dates.length, 12);
  assert.deepEqual(r.overQuota, ["2026-03-18", "2026-03-19", "2026-03-20"]);
  assert.equal(r.usedInYear, 12);
});

test("kuota terpakai di bulan sebelumnya mengurangi bulan ini", () => {
  const leaves = [
    { start: "2026-01-05", end: "2026-01-16" }, // 10 hari kerja
    { start: "2026-02-02", end: "2026-02-05" }, // 4 hari kerja
  ];
  const feb = computeSickCredit({ leaves, month: 2, year: 2026, weekdays: MON_FRI, attendedDates: [], quota: 12 });
  assert.deepEqual(feb.dates, ["2026-02-02", "2026-02-03"]);
  assert.deepEqual(feb.overQuota, ["2026-02-04", "2026-02-05"]);
  const jan = computeSickCredit({ leaves, month: 1, year: 2026, weekdays: MON_FRI, attendedDates: [], quota: 12 });
  assert.equal(jan.dates.length, 10);
});

test("izin tahun lain tidak ikut kuota tahun ini", () => {
  const r = computeSickCredit({
    leaves: [{ start: "2025-12-29", end: "2026-01-02" }],
    month: 1, year: 2026, weekdays: MON_FRI, attendedDates: [],
  });
  assert.deepEqual(r.dates, ["2026-01-01", "2026-01-02"]);
});

test("pola kerja Sen–Sab: Sabtu ikut dikreditkan", () => {
  const r = computeSickCredit({
    leaves: [{ start: "2026-12-05", end: "2026-12-06" }],
    month: 12, year: 2026, weekdays: [1, 2, 3, 4, 5, 6], attendedDates: [],
  });
  assert.deepEqual(r.dates, ["2026-12-05"]);
});

test("tanpa izin atau tanpa hari kerja: kosong", () => {
  assert.deepEqual(
    computeSickCredit({ leaves: [], month: 12, year: 2026, weekdays: MON_FRI, attendedDates: [] }).dates,
    []
  );
  assert.deepEqual(
    computeSickCredit({ leaves: [{ start: "2026-12-03", end: "2026-12-04" }], month: 12, year: 2026, weekdays: [], attendedDates: [] }).dates,
    []
  );
});

test("izin setelah akhir bulan diabaikan", () => {
  const r = computeSickCredit({
    leaves: [{ start: "2027-01-04", end: "2027-01-05" }],
    month: 12, year: 2026, weekdays: MON_FRI, attendedDates: [],
  });
  assert.deepEqual(r.dates, []);
});
