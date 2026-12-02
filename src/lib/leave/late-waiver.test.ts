/* eslint-disable @typescript-eslint/no-explicit-any -- klien Supabase tiruan */
import test from "node:test";
import assert from "node:assert/strict";
import { applyLateWaiver, findLateLeave } from "./late-waiver.ts";

const TZ = "Asia/Jakarta";
/** Jam dinding Jakarta pada 2026-11-13. */
const at = (hhmm: string) => new Date(`2026-11-13T${hhmm}:00+07:00`);

test("tiba sebelum jam izin: dibebaskan penuh, menit telat asli tetap tercatat", () => {
  // Kasus Tasya 13 Nov: jadwal 08.30, tiba 09.49, izin masuk jam 10.
  const w = applyLateWaiver({ arrival: at("09:49"), eta: "10:00", lateMinutes: 79, timezone: TZ });
  assert.equal(w.status, "late_excused");
  assert.equal(w.lateMinutes, 79);
});

test("tiba tepat di jam izin: dibebaskan", () => {
  const w = applyLateWaiver({ arrival: at("10:00"), eta: "10:00", lateMinutes: 90, timezone: TZ });
  assert.equal(w.status, "late_excused");
});

test("tiba lewat jam izin: hanya selisihnya yang tetap telat", () => {
  const w = applyLateWaiver({ arrival: at("10:19"), eta: "10:00", lateMinutes: 109, timezone: TZ });
  assert.equal(w.status, "late");
  assert.equal(w.lateMinutes, 19);
  assert.match(w.note, /19 menit/);
});

test("menit telat tidak pernah naik, walau selisih lebih besar", () => {
  const w = applyLateWaiver({ arrival: at("13:00"), eta: "06:00", lateMinutes: 30, timezone: TZ });
  assert.equal(w.lateMinutes, 30);
});

test("jam tiba berformat detik dan nama atasan masuk ke catatan", () => {
  const w = applyLateWaiver({ arrival: at("09:00"), eta: "10:30:00", lateMinutes: 30, timezone: TZ, approverName: "Ika" });
  assert.equal(w.status, "late_excused");
  assert.match(w.note, /10:30/);
  assert.match(w.note, /Ika/);
});

test("zona waktu diperhitungkan: 02.49 UTC = 09.49 Jakarta", () => {
  const w = applyLateWaiver({ arrival: new Date("2026-11-13T02:49:00Z"), eta: "10:00", lateMinutes: 79, timezone: TZ });
  assert.equal(w.status, "late_excused");
});

test("findLateLeave memilih jam tiba paling lambat dan menyebut atasan", async () => {
  const tables: Record<string, any[]> = {
    leave_requests: [{ eta_time: "09:30:00", approver_id: "a1" }, { eta_time: "10:30:00", approver_id: "a2" }],
    profiles: [{ id: "a2", full_name: "Ika" }],
  };
  const chain = (rows: any[]) => {
    const q: any = {
      select: () => q, eq: (c: string, v: unknown) => { rows = rows.filter((r) => r[c] === undefined || r[c] === v); return q; },
      not: () => q, lte: () => q, gte: () => q,
      maybeSingle: async () => ({ data: rows[0] ?? null }),
      then: (res: any) => res({ data: rows }),
    };
    return q;
  };
  const client = { from: (t: string) => chain(tables[t]) };
  const r = await findLateLeave(client, "u1", "2026-11-13");
  assert.deepEqual(r, { eta: "10:30", approverName: "Ika" });
});

import { bonusDayAllowed, waivesLate } from "./late-waiver.ts";
import { groupPendingByLeader } from "./reminder-groups.ts";

test("admin memaafkan telat: status dimaafkan atau menit diturunkan dianggap pembebasan", () => {
  assert.equal(waivesLate({ currentStatus: "late", currentLateMinutes: 30, nextStatus: "late_excused" }), true);
  assert.equal(waivesLate({ currentStatus: "late", currentLateMinutes: 30, nextLateMinutes: 10 }), true);
  assert.equal(waivesLate({ currentStatus: "late", currentLateMinutes: 30, nextLateMinutes: 0 }), true);
});

test("koreksi lain bukan pembebasan: menit naik, status sama, atau sudah dimaafkan", () => {
  assert.equal(waivesLate({ currentStatus: "late", currentLateMinutes: 30, nextLateMinutes: 45 }), false);
  assert.equal(waivesLate({ currentStatus: "late", currentLateMinutes: 30, nextLateMinutes: 30 }), false);
  assert.equal(waivesLate({ currentStatus: "late_excused", currentLateMinutes: 30, nextStatus: "late_excused" }), false);
  assert.equal(waivesLate({ currentStatus: "on_time", currentLateMinutes: 0, nextStatus: "on_time" }), false);
  assert.equal(waivesLate({ currentStatus: "late", currentLateMinutes: 30 }), false);
});

test("hari bonus: sah di luar jadwal atau libur nasional, tidak sah di hari kerja", () => {
  const monFri = 0b0111110; // Sen–Jum
  assert.equal(bonusDayAllowed({ workdaysMask: monFri, dayOfWeek: 6, isNationalHoliday: false }), true);
  assert.equal(bonusDayAllowed({ workdaysMask: monFri, dayOfWeek: 0, isNationalHoliday: false }), true);
  assert.equal(bonusDayAllowed({ workdaysMask: monFri, dayOfWeek: 3, isNationalHoliday: false }), false);
  assert.equal(bonusDayAllowed({ workdaysMask: monFri, dayOfWeek: 3, isNationalHoliday: true }), true);
  assert.equal(bonusDayAllowed({ workdaysMask: null, dayOfWeek: 3, isNationalHoliday: false }), true);
});

test("pengingat: tiap kepala dihitung sendiri, anggota beberapa kepala dihitung di semuanya", () => {
  const links = [
    { leader_id: "A", member_id: "m1" },
    { leader_id: "B", member_id: "m1" },
    { leader_id: "A", member_id: "m2" },
  ];
  const r = groupPendingByLeader([{ userId: "m1" }, { userId: "m2" }, { userId: "m2" }, { userId: "tanpa-kepala" }], links);
  assert.equal(r.get("A"), 3);
  assert.equal(r.get("B"), 1);
  assert.equal(r.has("tanpa-kepala"), false);
});
