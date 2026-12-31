import { test } from "node:test";
import assert from "node:assert/strict";
import { parseWorkHoursOverrides, workHoursOn } from "./work-hours.ts";

const tarisa = {
  work_start_time: "14:00:00",
  work_end_time: "21:30:00",
  work_hours_overrides: [{ dow: 6, start: "09:00", end: "21:30" }],
};

test("Sabtu memakai jam khusus, hari lain jam umum", () => {
  assert.deepEqual(workHoursOn(tarisa, "2026-12-19"), { start: "09:00", end: "21:30" });
  assert.deepEqual(workHoursOn(tarisa, "2026-12-18"), { start: "14:00:00", end: "21:30:00" });
  assert.deepEqual(workHoursOn(tarisa, "2027-01-02"), { start: "09:00", end: "21:30" });
});

test("tanpa jam khusus atau tanpa profil: jam umum", () => {
  assert.deepEqual(workHoursOn({ work_start_time: "08:00", work_end_time: "18:00" }, "2026-12-19"), { start: "08:00", end: "18:00" });
  assert.deepEqual(workHoursOn(null, "2026-12-19"), { start: "09:00", end: "18:00" });
});

test("isian rusak dibuang, hari kembar memakai yang terakhir", () => {
  assert.deepEqual(parseWorkHoursOverrides("x"), []);
  assert.deepEqual(
    parseWorkHoursOverrides([
      null,
      { dow: 7, start: "09:00", end: "10:00" },
      { dow: 1, start: "18:00", end: "09:00" },
      { dow: 2, start: "9", end: "10:00" },
      { dow: 6, start: "08:00", end: "12:00" },
      { dow: 0, start: "08:00", end: "12:00" },
      { dow: 6, start: "09:00", end: "21:30" },
    ]),
    [
      { dow: 0, start: "08:00", end: "12:00" },
      { dow: 6, start: "09:00", end: "21:30" },
    ]
  );
});
