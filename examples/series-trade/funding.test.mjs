import { test } from "vitest";
import assert from "node:assert/strict";
import { selectTestInputs } from "./funding.mjs";

const coin = (value, days = 2) => ({ value, expiresAt: new Date(days * 86_400_000) });
const select = coins => selectTestInputs(coins, 13_962n, "mutinynet", 86_400, 0);

test("the trade leaves unrelated assets and large or ineligible coins at the source", () => {
  const eligible = [coin(5_551), coin(10_119)];
  const other = [coin(99_670), coin(3_000, 1), coin(4_000, 7), { ...coin(1_000), assets: [{}] }];
  assert.deepEqual(select([...other, ...eligible]), { inputs: eligible, total: 15_670n });
  assert.equal(select(other), undefined);
});

test("the test funding budget permits exact inputs and spendable change only", () => {
  assert.equal(select([coin(13_962)]).total, 13_962n);
  assert.equal(select([coin(14_291)]), undefined);
  assert.equal(select([coin(14_292)]).total, 14_292n);
  assert.equal(select([coin(20_001)]), undefined);
  assert.equal(select(Array.from({ length: 10 }, () => coin(1_500))), undefined);
  assert.throws(() => selectTestInputs([], 13_963n, "mutinynet", 86_400));
  assert.throws(() => selectTestInputs([], 13_962n, "bitcoin", 86_400));
});
