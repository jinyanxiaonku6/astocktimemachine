import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createClient } from "@libsql/client";
import { getDb, MarketError } from "../lib/db";
import { formatPe } from "../lib/format";
import { getKline, getSession, getStocks, resetMvSupportCache } from "../lib/market";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hqtm-pe-"));
const withoutPeDb = path.join(dir, "no-pe.sqlite");
const withPeDb = path.join(dir, "with-pe.sqlite");

const prevMarketDb = process.env.MARKET_DB;
const prevTursoUrl = process.env.TURSO_DATABASE_URL;

async function initBaseFixture(file: string, includePe: boolean) {
  const client = createClient({ url: `file:${file}` });
  const statements = [
    `CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
    `CREATE TABLE trading_day (trade_date TEXT PRIMARY KEY)`,
    `CREATE TABLE day_stats (trade_date TEXT PRIMARY KEY, listed INTEGER, traded INTEGER, up INTEGER, down INTEGER, flat INTEGER)`,
    `CREATE TABLE index_info (code TEXT PRIMARY KEY, name TEXT, launch_date TEXT, sort_order INTEGER)`,
    `CREATE TABLE index_daily (code TEXT, trade_date TEXT, open REAL, high REAL, low REAL, close REAL, volume REAL, amount REAL, PRIMARY KEY (code, trade_date))`,
    `CREATE TABLE industry_info (code TEXT PRIMARY KEY, name TEXT, start_date TEXT, sort_order INTEGER)`,
    `CREATE TABLE industry_daily (code TEXT, trade_date TEXT, open REAL, high REAL, low REAL, close REAL, volume REAL, amount REAL, PRIMARY KEY (code, trade_date))`,
    `CREATE TABLE stock (code TEXT PRIMARY KEY, name TEXT, list_date TEXT, delist_date TEXT, sw_name TEXT)`,
    `CREATE INDEX idx_stock_list ON stock(list_date)`,
    `CREATE INDEX idx_stock_delist ON stock(delist_date)`,
    `CREATE INDEX idx_stock_sw ON stock(sw_name)`,
    `CREATE TABLE stock_name (code TEXT, name TEXT, start_date TEXT, end_date TEXT, is_pit INTEGER, PRIMARY KEY (code, start_date))`,
    `CREATE TABLE stock_daily (trade_date TEXT, code TEXT, open REAL, high REAL, low REAL, close REAL, prev_close REAL, pct REAL, volume REAL, amount REAL, total_mv REAL, PRIMARY KEY (trade_date, code))`,
    `CREATE INDEX idx_stock_daily_code ON stock_daily(code, trade_date)`,
    `CREATE INDEX idx_stock_daily_pct ON stock_daily(trade_date, pct)`,
    `CREATE INDEX idx_stock_daily_amount ON stock_daily(trade_date, amount)`,
    `CREATE INDEX idx_stock_daily_mv ON stock_daily(trade_date, total_mv)`,
    `CREATE TABLE event (id INTEGER PRIMARY KEY, event_date TEXT, category TEXT, title TEXT, summary TEXT, symbols TEXT, source_name TEXT, source_url TEXT, source_note TEXT)`,
    `INSERT INTO meta VALUES ('price_min', '2025-04-02'), ('price_max', '2025-04-03'), ('stock_count', '4')`,
    `INSERT INTO trading_day VALUES ('2025-04-02'), ('2025-04-03')`,
    `INSERT INTO day_stats VALUES ('2025-04-02', 4, 4, 2, 1, 1), ('2025-04-03', 4, 4, 2, 1, 1)`,
    `INSERT INTO stock VALUES
      ('600519', '贵州茅台', '2001-08-27', NULL, '食品饮料'),
      ('000001', '平安银行', '1991-04-03', NULL, '银行'),
      ('000002', '万科A', '1991-01-29', NULL, '房地产'),
      ('300001', '特锐德', '2009-10-30', NULL, '食品饮料')`,
    `INSERT INTO stock_daily VALUES
      ('2025-04-02', '600519', 1590, 1605, 1585, 1600, 1590, 0.0063, 1000, 1600000, 2000000000000),
      ('2025-04-02', '000001', 11.4, 11.6, 11.3, 11.5, 11.4, 0.0088, 5000, 57500, 200000000000),
      ('2025-04-02', '000002', 7.1, 7.2, 6.9, 7.0, 7.1, -0.0141, 4000, 28000, 80000000000),
      ('2025-04-02', '300001', 20.0, 20.0, 20.0, 20.0, 20.0, 0.0, 1000, 20000, 20000000000),
      ('2025-04-03', '600519', 1600, 1610, 1595, 1600, 1600, 0.0, 1000, 1600000, 2000000000000),
      ('2025-04-03', '000001', 11.5, 11.7, 11.4, 11.5, 11.5, 0.0, 5000, 57500, 200000000000),
      ('2025-04-03', '000002', 7.0, 7.1, 6.8, 7.0, 7.0, 0.0, 4000, 28000, 80000000000),
      ('2025-04-03', '300001', 20.0, 20.5, 19.8, 20.0, 20.0, 0.0, 1000, 20000, 20000000000)`,
  ];
  if (includePe) {
    statements.push(
      `CREATE TABLE stock_earnings (
        code TEXT NOT NULL,
        announce_date TEXT NOT NULL,
        report_date TEXT NOT NULL,
        net_profit_parent REAL,
        ttm_net_profit REAL NOT NULL,
        source TEXT NOT NULL,
        PRIMARY KEY (code, announce_date, report_date)
      ) WITHOUT ROWID`,
      // 600519: 2024Q3 TTM = 800亿 (PE=25 on 20000亿), 2024FY TTM = 1000亿 announced 2025-04-03 (PE=20)
      // 000001: 2024FY TTM = 400亿 announced 2025-03-15 (PE=5.0)
      // 000002: 2024FY TTM = -400亿 announced 2025-03-31 (loss -> PE=-2.0)
      // 300001: no earnings row -> peTtm = null
      `INSERT INTO stock_earnings VALUES
        ('600519', '2024-10-26', '2024-09-30', 60800000000, 80000000000, 'em_yjbb'),
        ('600519', '2025-04-03', '2024-12-31', 100000000000, 100000000000, 'em_yjbb'),
        ('000001', '2025-03-15', '2024-12-31', 40000000000, 40000000000, 'em_yjbb'),
        ('000002', '2025-03-31', '2024-12-31', -40000000000, -40000000000, 'em_yjbb')`,
    );
  }
  await client.batch(statements, "write");
  client.close();
}

function useDb(file: string) {
  delete process.env.TURSO_DATABASE_URL;
  process.env.MARKET_DB = file;
  resetMvSupportCache();
}

test.before(async () => {
  await Promise.all([initBaseFixture(withoutPeDb, false), initBaseFixture(withPeDb, true)]);
});

test.after(() => {
  try {
    getDb().close();
  } catch {
    // ignore
  }
  if (prevMarketDb === undefined) delete process.env.MARKET_DB;
  else process.env.MARKET_DB = prevMarketDb;
  if (prevTursoUrl === undefined) delete process.env.TURSO_DATABASE_URL;
  else process.env.TURSO_DATABASE_URL = prevTursoUrl;
  resetMvSupportCache();
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  } catch {
    // Windows native libsql handles may linger briefly after close
  }
});

test("formatPe formats null, negative loss, regular positive, and extreme values", () => {
  assert.equal(formatPe(null), "—");
  assert.equal(formatPe(undefined), "—");
  assert.equal(formatPe(Number.NaN), "—");
  assert.equal(formatPe(0), "—");
  assert.equal(formatPe(-12.3), "亏损");
  assert.equal(formatPe(23.46), "23.5");
  assert.equal(formatPe(5), "5.0");
  assert.equal(formatPe(1234.6), "1,235");
});

test("without stock_earnings table: hasPeTtm is false, pe sort rejects, other queries degrade cleanly", async () => {
  useDb(withoutPeDb);
  const session = await getSession("2025-04-02");
  assert.equal(session.coverage.hasTotalMv, true);
  assert.equal(session.coverage.hasPeTtm, false);

  await assert.rejects(
    () => getStocks({ asOf: "2025-04-02", sort: "pe" }),
    (error: unknown) => error instanceof MarketError && error.code === "NO_PE_TTM",
  );

  const page = await getStocks({ asOf: "2025-04-02", sort: "mv", limit: "10" });
  assert.equal(page.stocks.length, 4);
  assert.ok(page.stocks.every((s) => s.peTtm === null));

  const kline = await getKline("2025-04-02", "stock", "600519", "120");
  assert.equal(kline.ok, true);
  if (kline.ok) {
    assert.equal(kline.quote.peTtm, null);
    assert.equal(kline.quote.peReportDate, null);
  }
});

test("point-in-time boundary: report announced on 2025-04-03 is invisible on 2025-04-02 and visible on 2025-04-03", async () => {
  useDb(withPeDb);
  const session = await getSession("2025-04-02");
  assert.equal(session.coverage.hasPeTtm, true);

  const before = await getKline("2025-04-02", "stock", "600519", "120");
  assert.equal(before.ok, true);
  if (before.ok) {
    assert.equal(before.quote.peTtm, 25);
    assert.equal(before.quote.peReportDate, "2024-09-30");
  }

  const onDay = await getKline("2025-04-03", "stock", "600519", "120");
  assert.equal(onDay.ok, true);
  if (onDay.ok) {
    assert.equal(onDay.quote.peTtm, 20);
    assert.equal(onDay.quote.peReportDate, "2024-12-31");
  }

  const loss = await getKline("2025-04-03", "stock", "000002", "120");
  assert.equal(loss.ok, true);
  if (loss.ok) {
    assert.equal(loss.quote.peTtm, -2);
    assert.equal(loss.quote.peReportDate, "2024-12-31");
  }
});

test("sort=pe orders profitable stocks ascending, excludes losses/missing, and supports industry filter & search", async () => {
  useDb(withPeDb);

  const pePage = await getStocks({ asOf: "2025-04-03", sort: "pe", limit: "20" });
  assert.equal(pePage.total, 2);
  assert.deepEqual(
    pePage.stocks.map((s) => [s.code, s.peTtm]),
    [
      ["000001", 5],
      ["600519", 20],
    ],
  );

  // Industry filter on sort=pe only keeps profitable stocks in that industry.
  const indPe = await getStocks({ asOf: "2025-04-03", sort: "pe", industry: "食品饮料", limit: "20" });
  assert.equal(indPe.total, 1);
  assert.equal(indPe.stocks[0]?.code, "600519");
  assert.equal(indPe.stocks[0]?.peTtm, 20);

  // Non-PE sort still carries negative PE for loss-making stocks and null for missing.
  const mvPage = await getStocks({ asOf: "2025-04-03", sort: "mv", limit: "20" });
  const byCode = new Map(mvPage.stocks.map((s) => [s.code, s.peTtm]));
  assert.equal(byCode.get("600519"), 20);
  assert.equal(byCode.get("000001"), 5);
  assert.equal(byCode.get("000002"), -2);
  assert.equal(byCode.get("300001"), null);

  // Search with sort=pe puts positive PE first, followed by loss/null.
  const search = await getStocks({ asOf: "2025-04-03", q: "00000", sort: "pe" });
  assert.deepEqual(
    search.stocks.map((s) => s.code),
    ["000001", "000002"],
  );
});
