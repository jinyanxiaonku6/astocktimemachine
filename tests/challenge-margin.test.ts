import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createClient } from "@libsql/client";

const dir = mkdtempSync(path.join(tmpdir(), "hqtm-margin-"));
const scoresFile = path.join(dir, "scores.sqlite");
process.env.SCORES_DB = scoresFile;
delete process.env.SCORES_DATABASE_URL;
delete process.env.TURSO_DATABASE_URL;
delete process.env.TURSO_WRITE_AUTH_TOKEN;

import {
  HOLD_DAYS,
  INITIAL_CASH,
  ChallengeError,
  parseOrders,
  playGame,
  type ChallengeBar,
  type ChallengeOrder,
  type ChallengeView,
  type GameData,
} from "../lib/challenge/game";
import {
  DAYS_PER_YEAR,
  FINANCE_RATE,
  LONG_CAP,
  MAINTENANCE_MIN,
  SHORT_RATE,
  countPlayerTrades,
  maintenanceRatio,
  parseMode,
  playByMode,
  playMarginGame,
} from "../lib/challenge/margin";
import { previewLongBuy, targetLeverageLots } from "../lib/challenge/margin-lots";
import { issueProgress, verifyProgress } from "../lib/challenge/progress";
import { boardFor, buildScoreRecord, insertScore, myRecord, storedOrders } from "../lib/challenge/scores";
import { marksFromLedger, parseModeParam, shareGameUrl, shareHomeUrl } from "../lib/challenge/share";
import { calcFees, round2 } from "../lib/paper-trading";

function tradingDates(start: string, count: number): string[] {
  const out: string[] = [];
  const d = new Date(`${start}T00:00:00Z`);
  while (out.length < count) {
    const wd = d.getUTCDay();
    if (wd !== 0 && wd !== 6) out.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}

/** 历史 25 根在 10 元附近（最后一根收 10.00），series 是抽中日起每天的收盘价。开局日 2015-02-09（周一）。 */
function fixtureGame(id: string, series: number[]): GameData {
  const closes = [...Array.from({ length: 25 }, (_, i) => 10 + (i % 3) * 0.1), ...series];
  const all = tradingDates("2015-01-05", closes.length);
  const day0Index = 25;
  const bars: ChallengeBar[] = all.map((date, i) => {
    const prev = closes[i - 1] ?? closes[i];
    return { date, open: prev, high: Math.max(prev, closes[i]), low: Math.min(prev, closes[i]), close: closes[i], volume: 1000, amount: 1000 * closes[i], totalMv: 1e9 };
  });
  const bench: Record<string, number> = {};
  all.slice(day0Index).forEach((date, i) => (bench[date] = 1000 + i * 5));
  return {
    id,
    code: "600000",
    market: "sh",
    board: "main",
    nameAsOf: "浦发银行",
    listDate: "1999-11-10",
    days: all.slice(day0Index, day0Index + HOLD_DAYS + 1),
    bars,
    offsets: all.map((_, i) => i - day0Index),
    day0Index,
    actions: [],
    bench,
  };
}

function pad(series: number[]): number[] {
  const out = [...series];
  while (out.length < HOLD_DAYS + 1) out.push(out.at(-1)!);
  return out;
}

const flat = fixtureGame("FLATAA", pad([10]));
const order = (step: number, side: ChallengeOrder["side"], lots: number): ChallengeOrder => ({ step, side, lots });
const day = (g: GameData, step: number, orders: ChallengeOrder[]) => playMarginGame(g, step, orders);
const calendarDays = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 86_400_000);

// ---------- 规则常数 ----------

test("margin constants match the rules the user agreed to", () => {
  assert.equal(FINANCE_RATE, 0.07);
  assert.equal(SHORT_RATE, 0.09);
  assert.equal(MAINTENANCE_MIN, 1.3);
  assert.equal(LONG_CAP, 2);
  assert.equal(DAYS_PER_YEAR, 365);
  assert.equal(INITIAL_CASH, 1_000_000);
  assert.equal(parseMode(undefined), "normal");
  assert.equal(parseMode("margin"), "margin");
  assert.throws(() => parseMode("x"), ChallengeError);
  assert.deepEqual(parseOrders([order(0, "margin_buy", 1), order(0, "short", 1), order(0, "cover", 1)]).map((o) => o.side), ["margin_buy", "short", "cover"]);
  assert.throws(() => parseOrders([order(0, "hack" as never, 1)]), ChallengeError);
});

// ---------- 杠杆上限 ----------

test("financing: total long market value is capped at 2x net assets", () => {
  const open = day(flat, 0, []);
  const maxLots = open.margin!.maxMarginBuyLots;
  // 100 万净资产、10 元：约 2000 手，扣掉手续费后略少
  assert.ok(maxLots > 1990 && maxLots < 2000, `最多 ${maxLots} 手`);
  const ok = day(flat, 0, [order(0, "margin_buy", maxLots)]);
  assert.equal(ok.rejected, undefined);
  assert.equal(ok.accepted, 1);
  assert.ok(ok.margin!.leverage! <= 2 + 1e-9 && ok.margin!.leverage! > 1.98);
  assert.ok(ok.margin!.loan > 990_000 && ok.margin!.loan < 1_000_000, "借的是现金不够的部分");
  assert.ok(Math.abs(ok.account.cash) < 1e-6, "现金先用光");
  const over = day(flat, 0, [order(0, "margin_buy", maxLots + 1)]);
  assert.match(over.rejected!.reason, /融资上限/);
  assert.equal(over.accepted, 0);
  // 已经加满之后再加一手也不行
  const again = day(flat, 0, [order(0, "margin_buy", maxLots), order(0, "margin_buy", 1)]);
  assert.match(again.rejected!.reason, /融资上限/);
  assert.equal(again.accepted, 1);
  assert.equal(again.margin!.maxMarginBuyLots, 0);
});

test("financing: cash-only buy cannot exceed cash; margin buy below cash borrows nothing", () => {
  const cashBuy = day(flat, 0, [order(0, "buy", 1500)]);
  assert.match(cashBuy.rejected!.reason, /现金不足/);
  const small = day(flat, 0, [order(0, "margin_buy", 100)]);
  assert.equal(small.margin!.loan, 0);
  assert.equal(small.margin!.ratio, null);
  const fee = calcFees("buy", 100 * 100 * 10).fee;
  assert.equal(round2(small.account.cash), round2(INITIAL_CASH - 100_000 - fee));
});

test("shorting: market value is capped at 1x net assets, and long and short cannot be mixed", () => {
  const open = day(flat, 0, []);
  const maxLots = open.margin!.maxShortLots;
  assert.ok(maxLots > 990 && maxLots < 1000, `最多 ${maxLots} 手`);
  const ok = day(flat, 0, [order(0, "short", maxLots)]);
  assert.equal(ok.rejected, undefined);
  assert.ok(ok.margin!.shortMarketValue <= INITIAL_CASH);
  assert.equal(ok.margin!.shortShares, maxLots * 100);
  const over = day(flat, 0, [order(0, "short", maxLots + 1)]);
  assert.match(over.rejected!.reason, /融券上限/);
  // 空头在手不能融资买入，多头在手不能融券
  assert.match(day(flat, 0, [order(0, "short", 10), order(0, "margin_buy", 1)]).rejected!.reason, /融券/);
  assert.match(day(flat, 0, [order(0, "margin_buy", 10), order(0, "short", 1)]).rejected!.reason, /多头/);
});

// ---------- 利息 ----------

test("financing interest accrues per calendar day at 7% a year, weekends included", () => {
  const lots = 1000;
  const orders = [order(0, "margin_buy", lots)];
  const open = day(flat, 0, orders);
  const loan = open.margin!.loan;
  assert.ok(loan > 0);
  assert.equal(open.margin!.interestFinance, 0, "开局日当天没有利息");
  const days = flat.days;
  // 开局日 2015-02-09 周一；第 4 天是周五，第 5 天是下周一（隔 3 个自然日）
  for (const step of [1, 4, 5, 9]) {
    const view = day(flat, step, orders);
    const expected = (loan * FINANCE_RATE * calendarDays(days[0], days[step])) / DAYS_PER_YEAR;
    assert.ok(Math.abs(view.margin!.interestFinance - expected) < 0.2, `第 ${step} 天利息 ${view.margin!.interestFinance} ≠ ${expected.toFixed(2)}`);
  }
  assert.equal(calendarDays(days[4], days[5]), 3, "周五到周一按 3 天计息");
  // 利息计入净资产：收益比不借钱时少
  const last = day(flat, 9, orders);
  const fee = calcFees("buy", lots * 100 * 10).fee;
  assert.ok(last.account.equity < INITIAL_CASH - fee, "利息和手续费压低了净资产");
});

test("short interest accrues at 9% on the sold amount", () => {
  const orders = [order(0, "short", 500)];
  const view = day(flat, 5, orders);
  const proceeds = 500 * 100 * 10;
  const expected = (proceeds * SHORT_RATE * calendarDays(flat.days[0], flat.days[5])) / DAYS_PER_YEAR;
  assert.ok(Math.abs(view.margin!.interestShort - expected) < 0.2, `${view.margin!.interestShort} ≠ ${expected.toFixed(2)}`);
  assert.equal(view.margin!.interestFinance, 0);
});

// ---------- 维持担保比例与强平 ----------

test("maintenance ratio formula", () => {
  const state = {
    cash: 0, longShares: 200_000, longLocked: 0, longCost: 0, shortShares: 0, shortLocked: 0, shortProceeds: 0,
    loan: 1_000_000, interestFinance: 0, interestShort: 0,
  } as unknown as Parameters<typeof maintenanceRatio>[0];
  assert.equal(maintenanceRatio(state, 10), 2);
  assert.ok(Math.abs(maintenanceRatio(state, 6.5)! - 1.3) < 1e-9);
});

const crash = fixtureGame("CRASHA", pad([10, 9.2, 8.5, 7.8, 7.2, 6.6, 6.1, 6.1, 6.1, 6.1]));

test("forced liquidation: long is closed at the close when the ratio falls below 130%", () => {
  const lots = day(crash, 0, []).margin!.maxMarginBuyLots;
  const orders = [order(0, "margin_buy", lots)];
  // 第 3 天：10 -> 7.8，比例 = 2 × 0.78 = 1.56；第 4 天 7.2 → 1.44；第 5 天 6.6 → 1.32；第 6 天 6.1 → 1.22 < 1.3
  for (const step of [1, 2, 3, 4, 5]) {
    const view = day(crash, step, orders);
    assert.equal(view.ledger.some((i) => i.kind === "liq_sell"), false, `第 ${step} 天还不该强平`);
  }
  const risk5 = day(crash, 5, orders);
  assert.equal(risk5.margin!.liquidationRisk, false, "1.32 以上");
  const at6 = day(crash, 6, orders);
  assert.equal(at6.margin!.liquidationRisk, true, "第 6 天收盘比例低于 130%，今天看得到风险");
  assert.equal(at6.ledger.some((i) => i.kind === "liq_sell"), false, "当天收盘还没执行强平");
  const at7 = day(crash, 7, orders);
  const liq = at7.ledger.filter((i) => i.kind === "liq_sell");
  assert.equal(liq.length, 1, "第 6 天收盘强平一次");
  assert.equal(liq[0].t, 6);
  assert.equal(liq[0].shares, lots * 100);
  assert.equal(at7.account.shares, 0);
  assert.equal(at7.margin!.loan, 0, "强平后还清融资");
  assert.ok(at7.account.equity > 0 && at7.account.equity < INITIAL_CASH * 0.7);
  // 之后行情怎么走都不影响净资产
  const later = day(crash, 12, orders);
  assert.ok(Math.abs(later.account.equity - at7.account.equity) < 1e-6, "平仓还清负债后净资产不再变化");
  // 强平在揭晓时拿得到真实日期
  const final = playMarginGame(crash, HOLD_DAYS, orders, true);
  const idx = final.ledger.findIndex((i) => i.kind === "liq_sell");
  assert.equal(final.reveal!.ledgerDates[idx], crash.days[6]);
});

test("forced liquidation of a short position when price rises", () => {
  const rally = fixtureGame("RALLYA", pad([10, 10.9, 11.8, 12.8, 13.9, 15.1, 16.4, 16.4, 16.4, 16.4]));
  const lots = day(rally, 0, []).margin!.maxShortLots;
  const orders = [order(0, "short", lots)];
  const at8 = day(rally, 8, orders);
  const liq = at8.ledger.filter((i) => i.kind === "liq_cover");
  assert.equal(liq.length, 1);
  assert.ok(liq[0].t >= 5 && liq[0].t <= 6, `第 ${liq[0].t} 天强平`);
  assert.equal(at8.margin!.shortShares, 0);
  assert.equal(countPlayerTrades(at8.ledger), 1, "强平不算玩家的成交笔数");
});

test("no forced liquidation on the settlement day itself", () => {
  const late = fixtureGame("LATEAA", pad([10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 5]));
  const lots = day(late, 0, []).margin!.maxMarginBuyLots;
  const final = playMarginGame(late, HOLD_DAYS, [order(0, "margin_buy", lots)], true);
  assert.equal(final.ledger.some((i) => i.kind === "liq_sell"), false);
  assert.ok(final.reveal!.playerReturn < -0.9, "最后一天暴跌照样按市值结算");
});

// ---------- 涨跌停 ----------

// 第 1 天涨停（10→11.00），第 2 天正常，第 3 天跌停（11.5→10.35），之后正常
const limits = fixtureGame("LIMITA", pad([10, 11, 11.5, 10.35, 10.4, 10.4]));

test("limit-up close: margin buy and cover are forbidden", () => {
  const before = [order(0, "short", 100), order(0, "short", 1)];
  const up = day(limits, 1, [order(1, "margin_buy", 10)]);
  assert.match(up.rejected!.reason, /涨停/);
  assert.equal(up.margin!.maxMarginBuyLots, 0);
  assert.equal(up.today.limitUp, true);
  // 买券还券：第 0 天融券，第 1 天涨停还券被拒
  const cover = day(limits, 1, [order(0, "short", 100), order(1, "cover", 100)]);
  assert.match(cover.rejected!.reason, /涨停.*买券还券|买券还券.*涨停/);
  assert.equal(cover.margin!.maxCoverLots, 0);
  assert.equal(before.length, 2);
  // 第 2 天不涨停，可以还券
  const ok = day(limits, 2, [order(0, "short", 100), order(2, "cover", 100)]);
  assert.equal(ok.rejected, undefined);
  assert.equal(ok.margin!.shortShares, 0);
});

test("limit-down close: sell and short are forbidden", () => {
  const sell = day(limits, 3, [order(0, "margin_buy", 100), order(3, "sell", 100)]);
  assert.match(sell.rejected!.reason, /跌停/);
  assert.equal(sell.today.limitDown, true);
  assert.equal(sell.margin!.maxRepayLots, 0);
  const short = day(limits, 3, [order(3, "short", 100)]);
  assert.match(short.rejected!.reason, /跌停.*融券卖出|融券卖出.*跌停/);
  assert.equal(short.margin!.maxShortLots, 0);
  // 跌停日可以买入（普通规则），第 4 天能卖
  assert.equal(day(limits, 3, [order(3, "margin_buy", 10)]).rejected, undefined);
  assert.equal(day(limits, 4, [order(0, "margin_buy", 100), order(4, "sell", 100)]).rejected, undefined);
});

test("liquidation blocked by limit-down is postponed to the next sellable close", () => {
  // 连续跌停：10 → 9.00 → 8.10 → 7.29 → 6.56 → 5.90，之后 5.90 持平
  const stuck = fixtureGame("STUCKA", pad([10, 9, 8.1, 7.29, 6.56, 5.9, 5.9, 5.9]));
  const lots = day(stuck, 0, []).margin!.maxMarginBuyLots;
  const orders = [order(0, "margin_buy", lots)];
  const view = day(stuck, 8, orders);
  const blocked = view.ledger.filter((i) => i.kind === "liq_blocked");
  assert.ok(blocked.length >= 1, "跌停日强平被顺延");
  assert.ok(blocked.every((i) => /跌停/.test(i.note ?? "")));
  const liq = view.ledger.filter((i) => i.kind === "liq_sell");
  assert.equal(liq.length, 1);
  assert.ok(liq[0].t > blocked.at(-1)!.t, "顺延到跌停结束后的收盘成交");
  assert.equal(liq[0].price, 5.9);
  assert.equal(view.account.shares, 0);
});

// ---------- T+1 ----------

test("T+1: margin-bought shares and shorted shares are locked until the next trading day", () => {
  assert.match(day(flat, 0, [order(0, "margin_buy", 10), order(0, "sell", 10)]).rejected!.reason, /下一个交易日/);
  assert.match(day(flat, 0, [order(0, "short", 10), order(0, "cover", 10)]).rejected!.reason, /下一个交易日/);
  assert.equal(day(flat, 1, [order(0, "margin_buy", 10), order(1, "sell", 10)]).rejected, undefined);
  assert.equal(day(flat, 1, [order(0, "short", 10), order(1, "cover", 10)]).rejected, undefined);
});

test("selling repays the margin loan first", () => {
  const lots = day(flat, 0, []).margin!.maxMarginBuyLots;
  const view = day(flat, 1, [order(0, "margin_buy", lots), order(1, "sell", lots)]);
  assert.equal(view.account.shares, 0);
  assert.ok(view.margin!.loan < 1, "全部卖出后融资负债还清（只剩利息）");
  assert.ok(view.account.equity > 0.99 * INITIAL_CASH && view.account.equity < INITIAL_CASH);
});

// ---------- 普通模式不变 ----------

test("normal mode is untouched: margin sides are rejected and results equal playGame", () => {
  const orders = [order(0, "buy", 100), order(3, "sell", 40)];
  const a = playByMode("normal", flat, 7, orders, false);
  const b = playGame(flat, 7, orders, false);
  assert.deepEqual(a, b);
  assert.equal(a.mode, undefined);
  assert.equal(a.margin, undefined);
  for (const side of ["margin_buy", "short", "cover"] as const) {
    const view = playGame(flat, 0, [order(0, side, 1)], false);
    assert.equal(view.accepted, 0);
    assert.match(view.rejected!.reason, /普通模式/);
  }
  // 数值钉死：开局全仓 100 手 @10 的账户
  const fee = calcFees("buy", 100 * 100 * 10).fee;
  const pinned = playGame(flat, 0, [order(0, "buy", 100)], false);
  assert.equal(round2(pinned.account.cash), round2(INITIAL_CASH - 100_000 - fee));
  assert.equal(pinned.account.shares, 10_000);
});

test("margin mode with cash-only buys and sells gives the same return as normal mode", () => {
  const g = fixtureGame("SAMEAA", pad([10, 10.2, 10.5, 10.4, 10.9, 11, 11.2, 11.1, 11.4, 11.5]));
  const orders = [order(0, "buy", 500), order(4, "sell", 200), order(8, "sell", 300)];
  const normal = playGame(g, HOLD_DAYS, orders, true);
  const margin = playMarginGame(g, HOLD_DAYS, orders, true);
  assert.equal(margin.accepted, 3);
  assert.ok(Math.abs(margin.reveal!.playerReturn - normal.reveal!.playerReturn) < 1e-9);
  assert.equal(margin.reveal!.holdReturn, normal.reveal!.holdReturn, "买入持有按不加杠杆算");
  assert.equal(margin.reveal!.benchReturn, normal.reveal!.benchReturn);
  assert.deepEqual(margin.bars, normal.bars, "行情部分完全一样");
  assert.equal(margin.mode, "margin");
});

test("margin view hides the date, code and name before settlement", () => {
  const view = day(flat, 3, [order(0, "short", 10)]);
  const text = JSON.stringify(view);
  assert.equal(view.reveal, undefined);
  assert.ok(!text.includes("2015-02"));
  assert.ok(!text.includes("600000"));
  assert.ok(!text.includes("浦发"));
  for (const item of view.ledger) assert.equal("date" in item, false);
});

// ---------- 进度凭证 ----------

test("progress token is bound to the mode", () => {
  const none: ChallengeOrder[] = [];
  const normalToken = issueProgress("MODEAA", 0, none);
  const marginToken = issueProgress("MODEAA", 0, none, "margin");
  assert.equal(normalToken, issueProgress("MODEAA", 0, none, "normal"));
  assert.notEqual(normalToken, marginToken);
  assert.doesNotThrow(() => verifyProgress("MODEAA", 1, none, normalToken));
  assert.doesNotThrow(() => verifyProgress("MODEAA", 1, none, marginToken, "margin"));
  assert.throws(() => verifyProgress("MODEAA", 1, none, normalToken, "margin"), ChallengeError);
  assert.throws(() => verifyProgress("MODEAA", 1, none, marginToken, "normal"), ChallengeError);
});

// ---------- 分享 ----------

test("share links and markers carry the mode", () => {
  assert.equal(shareGameUrl("G9334N"), "https://astocktimemachine.onrender.com/challenge?id=G9334N");
  assert.equal(shareGameUrl("G9334N", "normal"), "https://astocktimemachine.onrender.com/challenge?id=G9334N");
  assert.equal(shareGameUrl("G9334N", "margin"), "https://astocktimemachine.onrender.com/challenge?id=G9334N&mode=margin");
  assert.equal(shareHomeUrl(), "https://astocktimemachine.onrender.com/challenge");
  assert.equal(shareHomeUrl("margin"), "https://astocktimemachine.onrender.com/challenge?mode=margin");
  assert.equal(parseModeParam("?id=G9334N&mode=margin"), "margin");
  assert.equal(parseModeParam("?id=G9334N"), "normal");
  assert.equal(parseModeParam("?mode=bogus"), "normal");
  assert.deepEqual(
    marksFromLedger([
      { t: 0, kind: "margin_buy" },
      { t: 2, kind: "short" },
      { t: 3, kind: "cover" },
      { t: 6, kind: "liq_sell" },
      { t: 6, kind: "liq_blocked" },
      { t: 7, kind: "dividend" },
    ]),
    [
      { t: 0, side: "buy" },
      { t: 2, side: "sell" },
      { t: 3, side: "buy" },
      { t: 6, side: "liq" },
    ],
  );
});

// ---------- 成绩：模式分开 ----------

async function migrateFresh(file: string) {
  // 永远只跑本地文件：把可能存在的线上迁移变量清掉
  const env: NodeJS.ProcessEnv = { ...process.env, SCORES_DB: file };
  delete env.SCORES_MIGRATE_URL;
  delete env.SCORES_MIGRATE_TOKEN;
  return execFileSync("node", ["scripts/migrate-scores.mjs"], { env, cwd: process.cwd(), encoding: "utf8" });
}

test("migration 002 upgrades old rows to mode='normal' and is safe to run twice", async () => {
  const file = path.join(dir, "legacy.sqlite");
  const db = createClient({ url: `file:${file}` });
  const first = readFileSync(path.join(process.cwd(), "migrations", "001_challenge_score.sql"), "utf8")
    .split("\n").filter((l) => !l.trim().startsWith("--")).join("\n").split(";").map((s) => s.trim()).filter(Boolean);
  await db.batch(first, "write");
  await db.execute({
    sql: `INSERT INTO challenge_score (game_id, player_id, nickname, player_return, hold_return, bench_return, trade_count, start_date, code, stock_name, board, orders, created_at)
          VALUES ('OLDAAA','player-oldoldoldold01','老玩家',0.05,0.04,0.01,2,'2015-02-09','600000','浦发银行','main','[]','2026-12-01T00:00:00Z')`,
    args: [],
  });
  db.close();
  const log1 = await migrateFresh(file);
  assert.match(log1, /002 已执行/);
  const log2 = await migrateFresh(file);
  assert.match(log2, /002 已执行过，跳过/);
  const after = createClient({ url: `file:${file}` });
  const rows = (await after.execute("SELECT game_id, mode, nickname, player_return FROM challenge_score")).rows;
  assert.deepEqual(rows.map((r) => ({ ...r })), [{ game_id: "OLDAAA", mode: "normal", nickname: "老玩家", player_return: 0.05 }]);
  // 同一人同一局号，两种模式各能写一行，同模式第二行违反唯一约束
  const insert = (mode: string) =>
    after.execute({
      sql: `INSERT INTO challenge_score (game_id, player_id, mode, nickname, player_return, hold_return, bench_return, trade_count, start_date, code, stock_name, board, orders, created_at)
            VALUES ('OLDAAA','player-oldoldoldold01',?, 'x',0,0,0,0,'d','c','s','main','[]','t')`,
      args: [mode],
    });
  await insert("margin");
  await assert.rejects(() => insert("margin"), /UNIQUE/);
  await assert.rejects(() => insert("normal"), /UNIQUE/);
  const cols = (await after.execute("PRAGMA table_info(challenge_score)")).rows.find((r) => r.name === "mode");
  assert.equal(cols?.dflt_value, "'normal'");
  after.close();
});

test("scores: normal and margin boards, personal records and replays are separate", async () => {
  const file = path.join(dir, "scores.sqlite");
  await migrateFresh(file);
  const g = fixtureGame("BOARDA", pad([10, 10.2, 10.5, 10.4, 10.9, 11, 11.2, 11.1, 11.4, 11.5]));
  const a = "player-aaaaaaaaaaaaaaaa";
  const b = "player-bbbbbbbbbbbbbbbb";
  const normalOrders: ChallengeOrder[] = [order(0, "buy", 500)];
  const marginOrders: ChallengeOrder[] = [order(0, "margin_buy", 1500), order(5, "sell", 500)];
  const shortOrders: ChallengeOrder[] = [order(0, "short", 500)];
  const rn = buildScoreRecord(g, normalOrders);
  const rm = buildScoreRecord(g, marginOrders, "margin");
  const rs = buildScoreRecord(g, shortOrders, "margin");
  assert.equal(rn.mode, "normal");
  assert.equal(rm.mode, "margin");
  assert.equal(rm.tradeCount, 2);
  assert.ok(rm.playerReturn > rn.playerReturn, "加杠杆赚得更多");
  assert.ok(rs.playerReturn < 0, "空头在上涨行情里亏");
  assert.equal(rm.playerReturn, playByMode("margin", g, HOLD_DAYS, marginOrders, true).reveal!.playerReturn);

  const t = (m: number) => new Date(`2026-12-02T0${m}:00:00Z`);
  assert.equal(await insertScore(a, "阿甲", rn, t(1)), true);
  assert.equal(await insertScore(a, "阿甲", rm, t(2)), true, "同一局号两融可以再提交一次");
  assert.equal(await insertScore(a, "阿甲", rm, t(3)), false, "同模式第二次不覆盖");
  assert.equal(await insertScore(b, "阿乙", rs, t(4)), true);

  const normalBoard = await boardFor(g.id, a, "normal");
  assert.equal(normalBoard?.total, 1);
  assert.equal(normalBoard?.mode, "normal");
  const marginBoard = await boardFor(g.id, a, "margin");
  assert.equal(marginBoard?.total, 2);
  assert.equal(marginBoard?.mode, "margin");
  assert.equal(marginBoard?.me.rank, 1);
  assert.deepEqual(marginBoard?.top.map((row) => row.nickname), ["阿甲", "阿乙"]);
  assert.equal(await boardFor(g.id, b, "normal"), null, "阿乙没玩过普通模式");

  const myNormal = await myRecord(a);
  const myMargin = await myRecord(a, "margin");
  assert.equal(myNormal.summary.games, 1);
  assert.equal(myMargin.summary.games, 1);
  assert.equal(myMargin.mode, "margin");
  assert.equal(myMargin.items[0].total, 2);
  assert.equal(myNormal.items[0].total, 1);
  assert.equal((await myRecord(b)).summary.games, 0);

  assert.deepEqual(await storedOrders(a, g.id), normalOrders);
  assert.deepEqual(await storedOrders(a, g.id, "margin"), marginOrders);
  assert.equal(await storedOrders(b, g.id), null);
});

test("margin mode reveal curve tracks leveraged equity, drawdown, and short cover win rate", () => {
  // 先跌后反弹再跌：第 0 天 10 元融券卖出，第 4 天跌到 8 元盈利还一半，第 10 天涨到 11 元亏损还剩下一半
  const series = [
    10, 9.5, 9, 8.5, 8,
    8.5, 9, 9.5, 10, 10.5, 11,
    10.5, 10, 9.8, 9.6, 9.5, 9.4, 9.3, 9.2, 9.1, 9,
  ];
  const g = fixtureGame("MARGCV", series);
  const orders: ChallengeOrder[] = [
    order(0, "short", 500),
    order(4, "cover", 250), // 盈利平空
    order(10, "cover", 250), // 亏损平空
  ];
  const view = playMarginGame(g, HOLD_DAYS, orders, true);
  assert.ok(view.reveal?.curve);
  const curve = view.reveal.curve;
  assert.equal(curve.points.length, HOLD_DAYS + 1);
  assert.ok(Math.abs(curve.points[HOLD_DAYS].returnPct - view.reveal.playerReturn) < 1e-12);
  assert.ok(curve.maxDrawdown != null && curve.maxDrawdown < -0.05, "反弹期间空头有回撤");
  assert.equal(curve.maxDrawdownPeakT, 4, "第 4 天价格最低时做空净值见顶");
  assert.equal(curve.maxDrawdownTroughT, 10, "第 10 天价格最高时净值见底");
  assert.equal(curve.closedTrades, 2);
  assert.equal(curve.winRate, 0.5, "一笔盈利平空、一笔亏损平空，胜率 50%");
});

test("margin quick leverage lots & buy preview match engine limits", () => {
  const open = playMarginGame(flat, 0, []);
  const maxCash = open.account.maxBuyLots;
  const maxMargin = open.margin!.maxMarginBuyLots;

  // 纯现金买入不借钱、走 buy
  const cashPreview = previewLongBuy({
    lots: maxCash,
    price: open.today.close,
    cash: open.account.cash,
    equity: open.account.equity,
    longMarketValue: open.margin!.longMarketValue,
    maxCashBuyLots: maxCash,
    maxMarginBuyLots: maxMargin,
  });
  assert.equal(cashPreview?.side, "buy");
  assert.equal(cashPreview?.borrow, 0);
  assert.equal(cashPreview?.exceedsLimit, false);

  // 目标 1.25× / 1.5× / 2× 手数全部能被回放引擎接受且杠杆精确贴近目标
  for (const mult of [1.25, 1.5, 2]) {
    const lots = targetLeverageLots({
      targetMultiple: mult,
      equity: open.account.equity,
      longMarketValue: open.margin!.longMarketValue,
      price: open.today.close,
      maxMarginBuyLots: maxMargin,
    });
    assert.ok(lots > maxCash && lots <= maxMargin);
    const preview = previewLongBuy({
      lots,
      price: open.today.close,
      cash: open.account.cash,
      equity: open.account.equity,
      longMarketValue: open.margin!.longMarketValue,
      maxCashBuyLots: maxCash,
      maxMarginBuyLots: maxMargin,
    });
    assert.equal(preview?.side, "margin_buy");
    assert.ok((preview?.borrow ?? 0) > 0);
    const after = playMarginGame(flat, 0, [order(0, "margin_buy", lots)]);
    assert.equal(after.rejected, undefined, `目标 ${mult}x 手数必须被引擎接受`);
    assert.ok((after.margin!.leverage ?? 0) <= mult + 1e-6);
    assert.ok((after.margin!.leverage ?? 0) > mult - 0.02);
  }

  // 已有 1.5× 仓位后，1.25× 和 1.5× 不再提示加仓，2× 返回剩余补仓手数
  const lots15 = targetLeverageLots({
    targetMultiple: 1.5,
    equity: open.account.equity,
    longMarketValue: 0,
    price: open.today.close,
    maxMarginBuyLots: maxMargin,
  });
  const at15 = playMarginGame(flat, 0, [order(0, "margin_buy", lots15)]);
  assert.equal(
    targetLeverageLots({
      targetMultiple: 1.25,
      equity: at15.account.equity,
      longMarketValue: at15.margin!.longMarketValue,
      price: at15.today.close,
      maxMarginBuyLots: at15.margin!.maxMarginBuyLots,
    }),
    0,
  );
  const topUp2 = targetLeverageLots({
    targetMultiple: 2,
    equity: at15.account.equity,
    longMarketValue: at15.margin!.longMarketValue,
    price: at15.today.close,
    maxMarginBuyLots: at15.margin!.maxMarginBuyLots,
  });
  assert.equal(topUp2, at15.margin!.maxMarginBuyLots);
  assert.ok(topUp2 > 0);
});
