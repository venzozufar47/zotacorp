import test from "node:test";
import assert from "node:assert/strict";
import { formatLeaveRange, leaveRangesOverlap, resolveLeaveDates } from "./dates.ts";

const TODAY = "2026-12-02";

test("sakit tanpa tanggal: hari ini saja", () => {
  const r = resolveLeaveDates({ kind: "sakit" }, TODAY);
  assert.deepEqual(r, { ok: true, value: { startDate: TODAY, endDate: TODAY, etaTime: null } });
});

test("sakit rentang tiga hari", () => {
  const r = resolveLeaveDates({ kind: "sakit", startDate: "2026-12-02", endDate: "2026-12-04" }, TODAY);
  assert.equal(r.ok && r.value.endDate, "2026-12-04");
});

test("tanggal selesai sebelum mulai ditolak", () => {
  const r = resolveLeaveDates({ kind: "sakit", startDate: "2026-12-04", endDate: "2026-12-03" }, TODAY);
  assert.equal(r.ok, false);
});

test("tanggal ngawur ditolak, termasuk 30 Februari", () => {
  assert.equal(resolveLeaveDates({ kind: "sakit", startDate: "2026-02-30" }, TODAY).ok, false);
  assert.equal(resolveLeaveDates({ kind: "sakit", startDate: "besok" }, TODAY).ok, false);
});

test("hari yang sudah lewat boleh diajukan sampai 62 hari ke belakang, maju 60 hari", () => {
  assert.equal(resolveLeaveDates({ kind: "sakit", startDate: "2026-12-01" }, TODAY).ok, true);
  assert.equal(resolveLeaveDates({ kind: "sakit", startDate: "2026-10-01" }, TODAY).ok, true);
  assert.equal(resolveLeaveDates({ kind: "sakit", startDate: "2026-09-30" }, TODAY).ok, false);
  assert.equal(resolveLeaveDates({ kind: "lainnya", startDate: "2027-01-31" }, TODAY).ok, true);
  assert.equal(resolveLeaveDates({ kind: "lainnya", startDate: "2027-02-02" }, TODAY).ok, false);
});

test("rentang lebih dari 31 hari ditolak", () => {
  const r = resolveLeaveDates({ kind: "lainnya", startDate: "2026-12-02", endDate: "2027-01-03" }, TODAY);
  assert.equal(r.ok, false);
});

test("izin datang terlambat: satu hari, jam tiba wajib", () => {
  assert.equal(resolveLeaveDates({ kind: "izin_telat" }, TODAY).ok, false);
  assert.equal(resolveLeaveDates({ kind: "izin_telat", etaTime: "25:00" }, TODAY).ok, false);
  const r = resolveLeaveDates(
    { kind: "izin_telat", startDate: "2026-12-03", endDate: "2026-12-09", etaTime: "10:30" },
    TODAY
  );
  assert.deepEqual(r, {
    ok: true,
    value: { startDate: "2026-12-03", endDate: "2026-12-03", etaTime: "10:30" },
  });
});

test("izin keluar toko: satu hari, tanpa jam tiba", () => {
  const r = resolveLeaveDates({ kind: "izin_keluar_toko", etaTime: "10:30" }, TODAY);
  assert.deepEqual(r, { ok: true, value: { startDate: TODAY, endDate: TODAY, etaTime: null } });
});

test("jam tiba dengan detik dinormalkan ke HH:MM", () => {
  const r = resolveLeaveDates({ kind: "izin_telat", etaTime: "10:30:00" }, TODAY);
  assert.equal(r.ok && r.value.etaTime, "10:30");
  assert.equal(resolveLeaveDates({ kind: "izin_telat", etaTime: "10:30:99" }, TODAY).ok, false);
});

test("tanggal kosong dianggap hari ini, tanggal akhir kosong ikut mulai", () => {
  const r = resolveLeaveDates({ kind: "sakit", startDate: "", endDate: "" }, TODAY);
  assert.deepEqual(r, { ok: true, value: { startDate: TODAY, endDate: TODAY, etaTime: null } });
});

test("format rentang", () => {
  assert.equal(formatLeaveRange("2026-11-13", "2026-11-13"), "13 Nov");
  assert.equal(formatLeaveRange("2026-11-13", "2026-11-15"), "13–15 Nov");
  assert.equal(formatLeaveRange("2026-11-30", "2026-12-02"), "30 Nov–2 Des");
});

test("tumpang tindih rentang menghitung batas", () => {
  assert.equal(leaveRangesOverlap({ start: "2026-12-01", end: "2026-12-03" }, { start: "2026-12-03", end: "2026-12-05" }), true);
  assert.equal(leaveRangesOverlap({ start: "2026-12-01", end: "2026-12-02" }, { start: "2026-12-03", end: "2026-12-05" }), false);
});
