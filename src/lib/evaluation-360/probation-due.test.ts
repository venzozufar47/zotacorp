import { test } from "node:test";
import assert from "node:assert/strict";
import { addOneMonth, isDue, probationEndedFor, sameBranchIds } from "./probation-due.ts";

test("satu bulan dijepit ke akhir bulan dan lintas tahun", () => {
  assert.equal(addOneMonth("2026-11-10"), "2026-12-10");
  assert.equal(addOneMonth("2027-01-31"), "2027-02-28");
  assert.equal(addOneMonth("2026-12-02"), "2027-01-02");
});

test("jatuh tempo: tepat sebulan, tidak lebih awal, tidak susulan lama", () => {
  assert.equal(isDue("2026-11-10", "2026-12-09"), false);
  assert.equal(isDue("2026-11-10", "2026-12-10"), true);
  assert.equal(isDue("2026-11-10", "2026-12-20"), true);
  assert.equal(isDue("2026-10-27", "2026-12-10"), false);
});

test("probation selesai genap 90 hari", () => {
  assert.equal(probationEndedFor("2027-03-02"), "2026-12-02");
});

test("peserta hanya dari lokasi yang sama", () => {
  const links = [
    { employee_id: "a", location_id: "smg" },
    { employee_id: "b", location_id: "smg" },
    { employee_id: "c", location_id: "pare" },
  ];
  assert.deepEqual(sameBranchIds("a", links), ["a", "b"]);
  assert.deepEqual(sameBranchIds("x", links), []);
});
