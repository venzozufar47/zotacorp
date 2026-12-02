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
