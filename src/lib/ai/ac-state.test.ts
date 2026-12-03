import { test } from "node:test";
import assert from "node:assert/strict";
import { acStateFromObservation } from "./ac-state";

test("mati hanya bila sirip tertutup dan lampu padam", () => {
  assert.equal(acStateFromObservation({ unit: "close", louver: "closed", light: "off" }), "off");
});

test("satu tanda menyala cukup untuk menolak", () => {
  assert.equal(acStateFromObservation({ unit: "close", louver: "open", light: "unclear" }), "on");
  assert.equal(acStateFromObservation({ unit: "close", louver: "closed", light: "on" }), "on");
});

test("foto terlalu jauh, tanpa AC, atau tanda tak jelas tidak dianggap mati", () => {
  assert.equal(acStateFromObservation({ unit: "far", louver: "closed", light: "off" }), "unreadable");
  assert.equal(acStateFromObservation({ unit: "none" }), "unreadable");
  assert.equal(acStateFromObservation({ unit: "close", louver: "closed", light: "unclear" }), "unreadable");
});
