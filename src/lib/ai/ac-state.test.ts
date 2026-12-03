import { test } from "node:test";
import assert from "node:assert/strict";
import { acIssueFromObservation as issue, acRejectMessage } from "./ac-state";

test("unit lampu saja: mati hanya bila dekat dan lampu padam", () => {
  assert.equal(issue({ unit: "close", light: "off" }), null);
  assert.equal(issue({ unit: "close", light: "on" }), "light_on");
  assert.equal(issue({ unit: "far", light: "on" }), "light_on");
  assert.equal(issue({ unit: "far", light: "off" }), "too_far");
  assert.equal(issue({ unit: "none", light: "on" }), "no_ac");
  assert.equal(issue({ unit: "close", light: "unclear" }), "light_unclear");
});

test("unit yang mulutnya menutup: mulut harus tertutup juga", () => {
  assert.equal(issue({ unit: "close", light: "off", louver: "closed" }, true), null);
  assert.equal(issue({ unit: "close", light: "on", louver: "open" }, true), "still_on");
  assert.equal(issue({ unit: "close", light: "off", louver: "open" }, true), "louver_open");
  assert.equal(issue({ unit: "close", light: "off", louver: "unclear" }, true), "louver_unclear");
});

test("pesan menyebut tanda yang sesuai unitnya", () => {
  assert.match(acRejectMessage("light_on"), /Lampu di sisi kanan/);
  assert.match(acRejectMessage("light_on", true), /Angka suhu/);
});
