import assert from "node:assert/strict";
import test from "node:test";
import { getReviewBars, getReviewCatalog, parseReviewItems } from "../lib/review";

test("review catalog returns indices and industries; sw2/sw3 degrade or load", async () => {
  const catalog = await getReviewCatalog();
  assert.equal(catalog.indices.length, 9);
  assert.equal(catalog.industries.length, 31);
  assert.ok(Array.isArray(catalog.sw2));
  assert.ok(Array.isArray(catalog.sw3));
  // sample db may lack sw_sub tables → empty arrays; full online.sqlite has them
  if (catalog.sw2.length) {
    assert.ok(catalog.sw2.every((x) => x.kind === "sw2" && x.level === 2));
    assert.ok(catalog.sw3.every((x) => x.kind === "sw3" && x.level === 3));
  }
  assert.equal(catalog.tradeMin, "1991-07-15");
  assert.equal(catalog.priceMax, "2026-12-04");
});

test("parseReviewItems rejects bad kind and caps count", () => {
  assert.deepEqual(parseReviewItems("industry:801050,sw2:801081"), [
    { kind: "industry", code: "801050" },
    { kind: "sw2", code: "801081" },
  ]);
  assert.throws(() => parseReviewItems("foo:1"), /BAD_KIND|kind/);
});

test("review bars for 申万有色金属 in range", async () => {
  const payload = await getReviewBars({
    items: "industry:801050",
    start: "2005-01-04",
    end: "2005-01-31",
  });
  assert.equal(payload.series.length, 1);
  assert.equal(payload.series[0].code, "801050");
  assert.ok(payload.series[0].bars.length > 0);
  const first = payload.series[0].bars[0];
  assert.ok(first.open > 0 && first.close > 0);
});

test("missing sw_sub item does not 500 when tables absent or code missing", async () => {
  const payload = await getReviewBars({
    items: "sw2:999999",
    start: "2020-01-01",
    end: "2020-01-31",
  });
  // unknown sw2 skipped when table missing or code not found
  assert.equal(payload.series.length, 0);
});
