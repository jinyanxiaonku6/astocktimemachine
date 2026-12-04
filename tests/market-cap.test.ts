import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { MarketError } from "../lib/db";
import { getKline, getSession, getStocks, resetMvSupportCache } from "../lib/market";

// Two copies of the sample DB: one as before the migration (no total_mv), one with a
// synthetic total_mv = round(close * 1e9 + code) plus idx_stock_daily_mv.
const sample = path.resolve(process.env.MARKET_DB || "data/online-sample.sqlite");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hqtm-mv-"));
const plain = path.join(dir, "plain.sqlite");
const withMv = path.join(dir, "mv.sqlite");
execFileSync("sqlite3", [sample, `VACUUM INTO '${plain}'`]);
fs.copyFileSync(plain, withMv);
execFileSync("sqlite3", [
  withMv,
  `ALTER TABLE stock_daily ADD COLUMN total_mv REAL;
   UPDATE stock_daily SET total_mv = ROUND(close * 1e9 + CAST(code AS INTEGER)) WHERE close > 0 AND code <> '600000';
   CREATE INDEX idx_stock_daily_mv ON stock_daily(trade_date, total_mv);`,
]);

function useDb(file: string) {
  process.env.MARKET_DB = file;
  resetMvSupportCache();
}

test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

test("before the migration: no 总市值, mv sort is refused, other sorts still work", async () => {
  useDb(plain);
  const session = await getSession("2015-06-12");
  assert.equal(session.coverage.hasTotalMv, false);
  await assert.rejects(
    () => getStocks({ asOf: "2015-06-12", sort: "mv" }),
    (error: unknown) => error instanceof MarketError && error.code === "NO_TOTAL_MV",
  );
  const page = await getStocks({ asOf: "2015-06-12", sort: "pct", limit: "10" });
  assert.ok(page.stocks.length > 0);
  assert.ok(page.stocks.every((stock) => stock.totalMv === null));
  const kline = await getKline("2015-06-12", "stock", "600519", "120");
  assert.ok(kline.ok);
  if (kline.ok) assert.equal(kline.quote.totalMv, null);
});

test("mv sort walks that day's rows by 总市值 descending, only the price date", async () => {
  useDb(withMv);
  const session = await getSession("2015-06-12");
  assert.equal(session.coverage.hasTotalMv, true);
  const rows = [];
  for (let offset = 0; ; offset += 100) {
    const page = await getStocks({ asOf: "2015-06-12", sort: "mv", offset: String(offset), limit: "100" });
    rows.push(...page.stocks);
    if (page.stocks.length < 100) break;
  }
  assert.ok(rows.length > 50);
  assert.ok(rows.every((stock) => stock.tradeDate === session.priceDate && stock.totalMv != null));
  for (let i = 1; i < rows.length; i += 1) assert.ok(rows[i - 1].totalMv! >= rows[i].totalMv!);
  // rows without 总股本 data (NULL) are left out of the mv ranking
  assert.equal(rows.some((stock) => stock.code === "600000"), false);
  const first = rows[0];
  assert.equal(first.totalMv, Math.round(first.close! * 1e9 + Number(first.code)));
});

test("a weekend uses the last session's 总市值 and never a later one", async () => {
  useDb(withMv);
  // 2015-06-13 is a Saturday: price date is Friday 2015-06-12.
  const page = await getStocks({ asOf: "2015-06-13", sort: "mv", limit: "5" });
  assert.equal(page.priceDate, "2015-06-12");
  assert.ok(page.stocks.every((stock) => stock.tradeDate === "2015-06-12"));
  const kline = await getKline("2015-06-13", "stock", "600519", "120");
  assert.ok(kline.ok);
  if (kline.ok) {
    const last = kline.bars.at(-1)!;
    assert.equal(last.tradeDate, "2015-06-12");
    assert.equal(kline.quote.totalMvDate, "2015-06-12");
    assert.equal(kline.quote.totalMv, Math.round(last.close * 1e9 + 600519));
  }
});

test("industry filter and search carry 总市值 too", async () => {
  useDb(withMv);
  const search = await getStocks({ asOf: "2015-06-12", q: "600519", sort: "mv" });
  assert.equal(search.stocks[0]?.code, "600519");
  assert.ok(search.stocks[0].totalMv! > 0);
  const industry = search.stocks[0].industryName;
  if (industry) {
    const page = await getStocks({ asOf: "2015-06-12", sort: "mv", industry, limit: "20" });
    for (let i = 1; i < page.stocks.length; i += 1) assert.ok(page.stocks[i - 1].totalMv! >= page.stocks[i].totalMv!);
  }
});
