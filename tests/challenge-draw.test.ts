// 用一个临时小库测试抽题：确定性、后来退市的公司在池子里、持有期内退市/停牌/历史不足的不会被抽到。
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createClient } from "@libsql/client";

const dir = mkdtempSync(path.join(tmpdir(), "hqtm-challenge-"));
const file = path.join(dir, "fixture.sqlite");
process.env.MARKET_DB = file;
delete process.env.TURSO_DATABASE_URL;

function businessDays(start: string, end: string): string[] {
  const out: string[] = [];
  const d = new Date(`${start}T00:00:00Z`);
  while (d.toISOString().slice(0, 10) <= end) {
    const wd = d.getUTCDay();
    if (wd !== 0 && wd !== 6) out.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}

const DAYS = businessDays("2005-02-01", "2005-07-29");

async function buildFixture() {
  const db = createClient({ url: `file:${file}` });
  await db.batch([
    "CREATE TABLE trading_day (trade_date TEXT PRIMARY KEY)",
    "CREATE TABLE stock (code TEXT PRIMARY KEY, market TEXT NOT NULL, name TEXT NOT NULL, list_date TEXT, delist_date TEXT, sw_code TEXT, sw_name TEXT, csi300_in_date TEXT, list_date_source TEXT)",
    "CREATE TABLE stock_name (code TEXT NOT NULL, name TEXT NOT NULL, start_date TEXT NOT NULL, end_date TEXT, is_pit INTEGER NOT NULL, source_note TEXT, PRIMARY KEY (code, start_date))",
    "CREATE TABLE stock_daily (trade_date TEXT NOT NULL, code TEXT NOT NULL, open REAL NOT NULL, high REAL NOT NULL, low REAL NOT NULL, close REAL NOT NULL, volume REAL, amount REAL, turnover REAL, prev_close REAL, pct REAL, total_mv REAL, PRIMARY KEY (trade_date, code)) WITHOUT ROWID",
    "CREATE INDEX idx_stock_daily_code ON stock_daily(code, trade_date)",
    "CREATE TABLE index_daily (code TEXT NOT NULL, trade_date TEXT NOT NULL, open REAL NOT NULL, high REAL NOT NULL, low REAL NOT NULL, close REAL NOT NULL, volume REAL, amount REAL, PRIMARY KEY (code, trade_date))",
    "CREATE TABLE corporate_action (action_key TEXT PRIMARY KEY, code TEXT NOT NULL, ex_date TEXT NOT NULL, record_date TEXT, pay_date TEXT, cash_per_10 REAL NOT NULL DEFAULT 0, bonus_per_10 REAL NOT NULL DEFAULT 0, transfer_per_10 REAL NOT NULL DEFAULT 0, rights_per_10 REAL NOT NULL DEFAULT 0, rights_price REAL, plan_progress TEXT, source TEXT NOT NULL, source_note TEXT)",
  ], "write");
  const stmts: { sql: string; args: (string | number | null)[] }[] = [];
  for (const d of DAYS) {
    stmts.push({ sql: "INSERT INTO trading_day VALUES (?)", args: [d] });
    stmts.push({ sql: "INSERT INTO index_daily VALUES ('csiH00300', ?, 1000, 1000, 1000, 1000, 1, 1)", args: [d] });
  }
  const stocks: [string, string, string, string | null][] = [
    ["600001", "长期在市", "1995-01-01", null],
    ["600002", "后来退市", "1996-01-01", "2010-06-30"],
    ["600003", "五月退市", "1997-01-01", "2005-05-16"],
    ["600004", "全程停牌", "1998-01-01", null],
    ["600005", "三月上市", "2005-03-01", null],
  ];
  for (const [code, name, list, delist] of stocks) {
    stmts.push({ sql: "INSERT INTO stock (code, market, name, list_date, delist_date) VALUES (?, 'sh', ?, ?, ?)", args: [code, name, list, delist] });
  }
  for (const d of DAYS) {
    for (const [code, , list, delist] of stocks) {
      if (code === "600004") continue;
      if (d < list) continue;
      if (delist && d >= delist) continue;
      stmts.push({ sql: "INSERT INTO stock_daily (trade_date, code, open, high, low, close, volume) VALUES (?, ?, 10, 10.1, 9.9, 10, 1000)", args: [d, code] });
    }
  }
  await db.batch(stmts, "write");
  db.close();
}

const ready = buildFixture();

test("draws are deterministic and respect eligibility (including later-delisted companies)", async () => {
  await ready;
  const { drawGame, tradingDays } = await import("../lib/challenge/data");
  const { HOLD_DAYS, MIN_PRIOR_BARS } = await import("../lib/challenge/game");
  const { randomGameId } = await import("../lib/challenge/id");
  const days = await tradingDays();
  assert.equal(days.length, DAYS.length);

  const a = await drawGame("AB3K9M");
  const b = await drawGame("AB3K9M");
  assert.equal(a.code, b.code);
  assert.equal(a.days[0], b.days[0]);

  let seed = 1;
  const random = () => {
    seed = (seed * 16807) % 2147483647;
    return seed / 2147483647;
  };
  const seen = new Set<string>();
  for (let i = 0; i < 120; i += 1) {
    const game = await drawGame(randomGameId(random));
    const day0 = game.days[0];
    const day20 = game.days[HOLD_DAYS];
    assert.ok(day0 >= "2005-04-08");
    assert.equal(game.days.length, HOLD_DAYS + 1);
    assert.notEqual(game.code, "600004", "停牌股不会被抽到");
    if (game.code === "600003") assert.ok(day20 < "2005-05-16", "持有期内退市的不会被抽到");
    if (game.code === "600005") assert.ok(game.day0Index >= MIN_PRIOR_BARS, "历史不足 20 根的顺延");
    assert.equal(game.bars[game.day0Index].date, day0);
    assert.ok(game.day0Index >= MIN_PRIOR_BARS);
    seen.add(game.code);
  }
  assert.ok(seen.has("600002"), "后来退市的公司在池子里");
  assert.ok(seen.has("600001"));
});
