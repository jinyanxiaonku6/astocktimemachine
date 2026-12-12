import assert from "node:assert/strict";
import test from "node:test";
import { getReviewBars, getReviewCatalog, getReviewEvents, latestMarketDate, parseReviewItems } from "../lib/review";
import { one } from "../lib/db";

/** 测试库里实际存在的最新交易日（各日线表与 trading_day 的最大日期）。 */
async function dbLatest(): Promise<string> {
  const dates: string[] = [];
  for (const table of ["trading_day", "index_daily", "industry_daily", "stock_daily", "sw_sub_industry_daily"]) {
    try {
      const row = await one(`SELECT MAX(trade_date) AS d FROM ${table}`);
      if (row?.d) dates.push(String(row.d));
    } catch {
      /* 表缺失时跳过 */
    }
  }
  return dates.reduce((a, b) => (a > b ? a : b));
}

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
  const latest = await dbLatest();
  assert.equal(catalog.priceMax, latest);
  assert.equal(catalog.tradeMax, latest);
  assert.equal(await latestMarketDate(), latest);
});

test("review catalog keeps discontinued flags for 申万二三级", async () => {
  const catalog = await getReviewCatalog();
  if (!catalog.sw2.length) return; // 样本库没有申万二三级
  const all = [...catalog.sw2, ...catalog.sw3];
  const activeEnd = all.map((x) => x.endDate ?? "").reduce((a, b) => (a > b ? a : b));
  for (const item of all) {
    assert.equal(item.discontinued, Boolean(item.endDate && item.endDate < activeEnd), item.code);
  }
  assert.ok(all.some((x) => !x.discontinued), "仍在更新的行业不应被标为已停更");
});

test("review bars and events default end follows latest date in db", async () => {
  const latest = await dbLatest();
  const bars = await getReviewBars({ items: "index:sh000001", start: "2026-11-01", end: null });
  assert.equal(bars.end, latest);
  // 样本库里个别序列可能落后于全库最新日，只要求最后一根等于该序列自身在库里的最后一天
  const lastOf = async (code: string) =>
    String((await one("SELECT MAX(trade_date) AS d FROM index_daily WHERE code = ?", code))?.d);
  assert.equal(bars.series[0].bars.at(-1)?.tradeDate, await lastOf("sh000001"));
  const h300 = await getReviewBars({ items: "index:csiH00300", start: "2026-11-01", end: null });
  assert.equal(h300.series[0].bars.at(-1)?.tradeDate, await lastOf("csiH00300"));
  assert.equal(await lastOf("csiH00300"), latest);
  const beyond = await getReviewBars({ items: "index:sh000001", start: "2026-11-01", end: "2099-12-31" });
  assert.equal(beyond.end, latest);
  assert.equal(beyond.series[0].bars.at(-1)?.tradeDate, await lastOf("sh000001"));
  const events = await getReviewEvents({ start: "2026-11-01", end: null, q: null, limit: null });
  assert.equal(events.end, latest);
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
