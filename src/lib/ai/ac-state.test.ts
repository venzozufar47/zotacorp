import { test } from "node:test";
import assert from "node:assert/strict";
import { acStateFromObservation } from "./ac-state";

test("mati hanya bila AC terlihat dekat dan lampunya padam", () => {
  assert.equal(acStateFromObservation({ unit: "close", light: "off" }), "off");
});

test("lampu menyala ditolak, juga dari jauh", () => {
  assert.equal(acStateFromObservation({ unit: "close", light: "on" }), "on");
  assert.equal(acStateFromObservation({ unit: "far", light: "on" }), "on");
});

test("terlalu jauh, tanpa AC, atau lampu tak jelas tidak dianggap mati", () => {
  assert.equal(acStateFromObservation({ unit: "far", light: "off" }), "unreadable");
  assert.equal(acStateFromObservation({ unit: "none", light: "on" }), "unreadable");
  assert.equal(acStateFromObservation({ unit: "close", light: "unclear" }), "unreadable");
});

test("unit yang mulutnya menutup: mulut harus tertutup juga", () => {
  assert.equal(acStateFromObservation({ unit: "close", light: "off", louver: "closed" }, true), "off");
  assert.equal(acStateFromObservation({ unit: "close", light: "off", louver: "open" }, true), "on");
  assert.equal(acStateFromObservation({ unit: "close", light: "off", louver: "unclear" }, true), "unreadable");
});
