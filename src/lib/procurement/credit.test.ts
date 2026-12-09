import { test } from "node:test";
import assert from "node:assert/strict";
import { addCalendarDays, dueLabel, dueStatus, summarizeUnpaid } from "./credit.ts";

test("klasifikasi jatuh tempo", () => {
    assert.deepEqual(dueStatus("2026-12-08", "2026-12-10"), { kind: "overdue", days: -2 });
    assert.equal(dueStatus("2026-12-10", "2026-12-10").kind, "today");
    assert.equal(dueStatus("2026-12-13", "2026-12-10").kind, "soon");
    assert.equal(dueStatus("2026-12-14", "2026-12-10").kind, "later");
});
test("lintas bulan dan tahun", () => {
    assert.equal(addCalendarDays("2026-12-30", 7), "2027-01-06");
    assert.equal(dueStatus("2027-01-02", "2026-12-31").days, 2);
});
test("label", () => {
    assert.equal(dueLabel("2026-12-07", "2026-12-10"), "Lewat 3 hari");
    assert.equal(dueLabel("2026-12-11", "2026-12-10"), "Jatuh tempo besok");
    assert.equal(dueLabel("2026-12-20", "2026-12-10"), "Jatuh tempo 20 Des (10 hari lagi)");
});
test("ringkasan", () => {
    const s = summarizeUnpaid(
      [
        { total: 100, dueDate: "2026-12-01" },
        { total: 50.5, dueDate: "2026-12-20" },
      ],
      "2026-12-10"
    );
    assert.deepEqual(s, { count: 2, total: 150.5, overdueCount: 1, overdueTotal: 100 });
});
