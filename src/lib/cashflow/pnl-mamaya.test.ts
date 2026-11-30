import { test } from "node:test";
import assert from "node:assert/strict";
import { gabungMamaya } from "./pnl-mamaya.ts";
import type { BranchPnL, PnLReport } from "./pnl.ts";

const cabang = (rev: number, exp: number): BranchPnL => ({
  operatingRevenue: rev,
  operatingExpense: exp,
  operatingProfit: rev - exp,
  nonOpRevenue: 0,
  nonOpExpense: 0,
  byCategory: [
    { category: "Sales", kind: "operating", credit: rev, debit: 0, directCredit: rev, directDebit: 0,
      posQrisCredit: 0, posQrisDebit: 0, pusatCredit: 0, pusatDebit: 0,
      details: [{ date: `2026-11-0${rev > 50 ? 2 : 1}`, description: "x", amount: rev }] },
  ],
});

test("Mamaya dilebur ke Semarang tanpa mengubah laporan asli", () => {
  const asli = {
    months: [{ byBranch: { Semarang: cabang(100, 60), Pare: cabang(40, 10), Mamaya: cabang(30, 5) } }],
  } as unknown as PnLReport;
  const [m] = gabungMamaya(asli).months;
  const s = m.byBranch.Semarang;
  assert.deepEqual([s.operatingRevenue, s.operatingExpense, s.operatingProfit], [130, 65, 65]);
  assert.equal(s.byCategory.length, 1);
  assert.equal(s.byCategory[0].credit, 130);
  assert.deepEqual(s.byCategory[0].details?.map((d) => d.amount), [30, 100]);
  assert.equal(m.byBranch.Mamaya.operatingRevenue, 30);
  assert.equal(m.byBranch.Pare.operatingRevenue, 40);
  assert.equal(asli.months[0].byBranch.Semarang.byCategory[0].credit, 100);
});
