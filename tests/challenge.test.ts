import assert from "node:assert/strict";
import test from "node:test";
import {
  boardOf,
  exReferencePrice,
  inferRiskWarning,
  isRiskWarningName,
  limitPct,
  limitPrices,
  limitStatus,
  type LimitBar,
} from "../lib/challenge/rules";
import { normalizeGameId, randomGameId } from "../lib/challenge/id";
import {
  HOLD_DAYS,
  HISTORY_BARS,
  INITIAL_CASH,
  ChallengeError,
  benchReturn,
  buyAndHoldReturn,
  eligibleDayIndexes,
  isEligibleStock,
  limitBarsOf,
  pickIndex,
  playGame,
  seededRandom,
  type ChallengeBar,
  type GameData,
} from "../lib/challenge/game";
import { calcFees, round2 } from "../lib/paper-trading";
import { INDICATOR_WARMUP_BARS } from "../lib/indicators";

// ---------- 规则 ----------

test("board classification", () => {
  assert.equal(boardOf("600519", "sh"), "main");
  assert.equal(boardOf("000001", "sz"), "main");
  assert.equal(boardOf("002594", "sz"), "main");
  assert.equal(boardOf("300750", "sz"), "chinext");
  assert.equal(boardOf("301001", "sz"), "chinext");
  assert.equal(boardOf("688981", "sh"), "star");
  assert.equal(boardOf("830799", "bj"), "bse");
  assert.equal(boardOf("920001", "bj"), "bse");
});

test("limit pct follows the rule in force on the date", () => {
  assert.equal(limitPct("main", "2015-06-01", false), 0.1);
  assert.equal(limitPct("main", "2015-06-01", true), 0.05);
  assert.equal(limitPct("main", "2026-07-03", true), 0.05);
  assert.equal(limitPct("main", "2026-07-06", true), 0.1, "主板 ST 自 2026-07-06 起 10%");
  assert.equal(limitPct("chinext", "2020-08-21", false), 0.1);
  assert.equal(limitPct("chinext", "2020-08-21", true), 0.05);
  assert.equal(limitPct("chinext", "2020-08-24", false), 0.2);
  assert.equal(limitPct("chinext", "2020-08-24", true), 0.2);
  assert.equal(limitPct("star", "2019-07-22", true), 0.2);
  assert.equal(limitPct("bse", "2022-01-04", false), 0.3);
});

test("limit prices round half up to the cent", () => {
  assert.deepEqual(limitPrices(10.05, 0.1), { up: 11.06, down: 9.05 }); // 11.055 -> 11.06, 9.045 -> 9.05
  assert.deepEqual(limitPrices(4.32, 0.05), { up: 4.54, down: 4.1 }); // 4.536 / 4.104
  assert.deepEqual(limitPrices(0.05, 0.05), { up: 0.06, down: 0.04 }); // 差不足 0.01 时按 ±0.01
  assert.deepEqual(limitPrices(20, 0.2), { up: 24, down: 16 });
});

test("ex-right reference price", () => {
  // 10 派 3 元
  assert.equal(exReferencePrice(10, { cashPer10: 3, bonusPer10: 0, transferPer10: 0, rightsPer10: 0, rightsPrice: null }), 9.7);
  // 10 转 10 派 2
  assert.equal(exReferencePrice(20, { cashPer10: 2, bonusPer10: 0, transferPer10: 10, rightsPer10: 0, rightsPrice: null }), 9.9);
  // 10 配 3，配股价 5
  assert.equal(exReferencePrice(10, { cashPer10: 0, bonusPer10: 0, transferPer10: 0, rightsPer10: 3, rightsPrice: 5 }), 8.85);
});

test("risk-warning names", () => {
  assert.equal(isRiskWarningName("ST星源"), true);
  assert.equal(isRiskWarningName("*ST海润"), true);
  assert.equal(isRiskWarningName("S*ST前锋"), true);
  assert.equal(isRiskWarningName("SST天海"), true);
  assert.equal(isRiskWarningName("平安银行"), false);
});

function walk(start: string, closes: number[], opts: { highPct?: number } = {}): LimitBar[] {
  const out: LimitBar[] = [];
  const d = new Date(`${start}T00:00:00Z`);
  for (let i = 0; i < closes.length; i += 1) {
    const prev = i > 0 ? closes[i - 1] : null;
    const close = closes[i];
    const hp = opts.highPct ?? 0.01;
    out.push({
      date: d.toISOString().slice(0, 10),
      close,
      high: Math.max(close, prev ?? close) * (1 + hp),
      low: Math.min(close, prev ?? close) * (1 - hp),
      base: prev,
    });
    d.setUTCDate(d.getUTCDate() + 1);
  }
  // 收盘在涨跌停的日子，最高/最低价不可能越过涨跌停价
  return out;
}

test("ST inference: 5% regime is detected from repeated 5% limit closes with no larger moves", () => {
  const closes = [10];
  for (let i = 0; i < 40; i += 1) closes.push(round2(closes.at(-1)! * (i % 7 === 3 ? 1.05 : i % 7 === 5 ? 0.95 : 1.01)));
  const bars = walk("2015-03-02", closes);
  for (const bar of bars) {
    if (bar.base && Math.abs(bar.close - limitPrices(bar.base, 0.05).up) < 0.006) bar.high = bar.close;
    if (bar.base && Math.abs(bar.close - limitPrices(bar.base, 0.05).down) < 0.006) bar.low = bar.close;
  }
  const idx = bars.findIndex((bar, i) => i > 20 && bar.base && Math.abs(bar.close - limitPrices(bar.base, 0.05).up) < 0.006);
  assert.ok(idx > 0);
  assert.equal(inferRiskWarning(bars, idx, "main"), true);
  const status = limitStatus(bars, idx, "main");
  assert.equal(status.pct, 0.05);
  assert.equal(status.limitUp, true);
  // 同样的走势放到 2026-07-06 之后，主板 ST 也是 10%，不再拦
  const late = bars.map((bar, i) => ({ ...bar, date: `2026-08-${String((i % 28) + 1).padStart(2, "0")}` }));
  assert.equal(limitStatus(late, idx, "main").limitUp, false);
});

test("ST inference: one move beyond 5% intraday means a 10% stock", () => {
  const closes = [10];
  for (let i = 0; i < 40; i += 1) closes.push(round2(closes.at(-1)! * (i % 7 === 3 ? 1.05 : 1.0)));
  const bars = walk("2015-03-02", closes);
  bars[15].high = bars[15].base! * 1.07;
  const idx = bars.findIndex((bar, i) => i > 20 && bar.base && Math.abs(bar.close - limitPrices(bar.base, 0.05).up) < 0.006);
  assert.equal(inferRiskWarning(bars, idx, "main"), false);
  assert.equal(limitStatus(bars, idx, "main").limitUp, false);
});

test("10% limit-up and limit-down detection; over-limit days (no limit in force) are not blocked", () => {
  const bars: LimitBar[] = [
    { date: "2015-01-05", high: 10, low: 9.8, close: 10, base: null },
    { date: "2015-01-06", high: 11, low: 10.2, close: 11, base: 10 },
    { date: "2015-01-07", high: 11.5, low: 9.9, close: 9.9, base: 11 },
    { date: "2015-01-08", high: 14.5, low: 10, close: 14, base: 9.9 }, // 股改复牌等不设涨跌幅的日子
  ];
  assert.equal(limitStatus(bars, 1, "main").limitUp, true);
  assert.equal(limitStatus(bars, 2, "main").limitDown, true);
  assert.equal(limitStatus(bars, 3, "main").limitUp, false);
  assert.equal(limitStatus(bars, 0, "main").limitUp, false, "无前收不判断");
});

// ---------- 局号与抽题 ----------

test("game id normalization and generation", () => {
  assert.equal(normalizeGameId(" ab3k-9m "), "AB3K9M", "空格和短横线忽略");
  assert.equal(normalizeGameId("AB3K9"), null);
  assert.equal(normalizeGameId("ab3k9m"), "AB3K9M");
  assert.equal(normalizeGameId("AB0K9M"), null, "0 不在字母表里");
  const id = randomGameId();
  assert.equal(normalizeGameId(id), id);
});

test("seeded random is deterministic per id and differs across ids", () => {
  const a = seededRandom("AB3K9M");
  const b = seededRandom("AB3K9M");
  const c = seededRandom("AB3K9N");
  const xs = Array.from({ length: 20 }, () => a());
  const ys = Array.from({ length: 20 }, () => b());
  const zs = Array.from({ length: 20 }, () => c());
  assert.deepEqual(xs, ys);
  assert.notDeepEqual(xs, zs);
  assert.ok(xs.every((x) => x >= 0 && x < 1));
  assert.equal(pickIndex(() => 0.9999999, 5), 4);
});

test("eligible days need 20 trading days after, within the pool", () => {
  const days = Array.from({ length: 40 }, (_, i) => `2005-04-${String(i + 1).padStart(2, "0")}`);
  const idx = eligibleDayIndexes(days, "2005-04-08", "2005-04-40");
  assert.equal(days[idx[0]], "2005-04-08");
  assert.equal(idx.at(-1), 39 - HOLD_DAYS);
});

test("stock eligibility keeps later-delisted companies and drops suspended or already-gone ones", () => {
  const base = { code: "000001", volume: 1000, close: 10, listDate: "2000-01-01", delistDate: null };
  assert.equal(isEligibleStock(base, "2010-01-04", "2010-02-01"), true);
  assert.equal(isEligibleStock({ ...base, delistDate: "2018-05-01" }, "2010-01-04", "2010-02-01"), true, "后来退市的也算");
  assert.equal(isEligibleStock({ ...base, delistDate: "2010-01-20" }, "2010-01-04", "2010-02-01"), false, "持有期内退市");
  assert.equal(isEligibleStock({ ...base, volume: 0 }, "2010-01-04", "2010-02-01"), false, "停牌");
  assert.equal(isEligibleStock({ ...base, listDate: "2010-01-05" }, "2010-01-04", "2010-02-01"), false, "还没上市");
});

// ---------- 回放与结算 ----------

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

/** 25 根历史 + 20 天持有期。closes 覆盖全部 46 天（下标 25 是抽中日）。 */
function fixtureGame(closes: number[], extra: Partial<GameData> = {}): GameData {
  const all = tradingDates("2015-01-05", closes.length);
  const day0Index = 25;
  const bars: ChallengeBar[] = all.map((date, i) => {
    const prev = closes[i - 1] ?? closes[i];
    return { date, open: prev, high: Math.max(prev, closes[i]), low: Math.min(prev, closes[i]), close: closes[i], volume: 1000, amount: 1000 * closes[i], totalMv: 1e9 };
  });
  const bench: Record<string, number> = {};
  all.slice(day0Index).forEach((date, i) => (bench[date] = 1000 + i * 5));
  return {
    id: "TESTAA",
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
    ...extra,
  };
}

function flatThen(series: number[]): number[] {
  return [...Array.from({ length: 25 }, (_, i) => 10 + (i % 3) * 0.1), ...series];
}

test("anti-peek: only bars up to the step are sent, and no date/code/name before reveal", () => {
  const game = fixtureGame(flatThen(Array.from({ length: 21 }, (_, i) => 10 + i * 0.05)));
  const view = playGame(game, 3, []);
  assert.equal(view.bars.at(-1)?.t, 3);
  assert.ok(view.bars.every((bar) => bar.t <= 3));
  assert.ok(view.bars.length <= HISTORY_BARS + 3);
  const json = JSON.stringify(view);
  assert.equal(json.includes("600000"), false);
  assert.equal(json.includes("浦发"), false);
  assert.equal(/\d{4}-\d{2}-\d{2}/.test(json), false, "回传里不能有日期");
  assert.equal(view.reveal, undefined);
  assert.throws(() => playGame(game, 5, [], true), ChallengeError);
});

test("T+1, fees and settlement math", () => {
  const series = Array.from({ length: 21 }, (_, i) => round2(10 + i * 0.1)); // 10.0 -> 12.0
  const game = fixtureGame(flatThen(series));
  // 当天买当天卖：T+1 拦下
  const same = playGame(game, 0, [{ step: 0, side: "buy", lots: 10 }, { step: 0, side: "sell", lots: 10 }]);
  assert.equal(same.accepted, 1);
  assert.match(same.rejected?.reason ?? "", /T\+1/);
  // 第 0 天买 50 手，第 10 天卖 50 手，持到第 20 天结算
  const orders = [
    { step: 0, side: "buy" as const, lots: 50 },
    { step: 10, side: "sell" as const, lots: 50 },
  ];
  const end = playGame(game, HOLD_DAYS, orders, true);
  const buyAmt = 10 * 5000;
  const sellAmt = 11 * 5000;
  const cash = round2(INITIAL_CASH - buyAmt - calcFees("buy", buyAmt).fee + sellAmt - calcFees("sell", sellAmt).fee);
  assert.equal(end.account.cash, cash);
  assert.ok(Math.abs(end.reveal!.playerReturn - (cash / INITIAL_CASH - 1)) < 1e-12);
  // 开局买入持有：999 手（10 元 × 100 股 × 999 = 999,000，加佣金仍够），结算按 12 元估值
  const lots = 999;
  const holdCash = round2(INITIAL_CASH - lots * 1000 - calcFees("buy", lots * 1000).fee);
  const holdEquity = holdCash + lots * 100 * 12;
  assert.ok(Math.abs(end.reveal!.holdReturn! - (holdEquity / INITIAL_CASH - 1)) < 1e-9);
  assert.ok(Math.abs(end.reveal!.benchReturn! - (1100 / 1000 - 1)) < 1e-12);
  assert.equal(end.reveal!.code, "600000");
  assert.equal(end.reveal!.startDate, game.days[0]);
  assert.equal(end.reveal!.dates.length, end.bars.length);
  assert.deepEqual(end.ledger.map((item) => [item.t, item.kind]), [[0, "buy"], [10, "sell"]]);
});

test("limit-up blocks buys and limit-down blocks sells", () => {
  const series = [10, 11, 12.1, 12.1, 10.89, 10.89, ...Array.from({ length: 15 }, () => 10.89)];
  const game = fixtureGame(flatThen(series));
  // 第 1 天收盘 11 = 10 × 1.1，涨停
  const up = playGame(game, 1, [{ step: 1, side: "buy", lots: 1 }]);
  assert.equal(up.accepted, 0);
  assert.equal(up.rejected?.reason, "收盘涨停，买不进。");
  assert.equal(up.today.limitUp, true);
  // 第 0 天买入，第 4 天收盘 10.89 = 12.1 × 0.9，跌停卖不出；第 5 天能卖
  const down = playGame(game, 4, [{ step: 0, side: "buy", lots: 10 }, { step: 4, side: "sell", lots: 10 }]);
  assert.equal(down.accepted, 1);
  assert.equal(down.rejected?.reason, "收盘跌停，卖不出。");
  const ok = playGame(game, 5, [{ step: 0, side: "buy", lots: 10 }, { step: 5, side: "sell", lots: 10 }]);
  assert.equal(ok.accepted, 2);
});

test("dividends are applied on the ex-date without revealing it", () => {
  const series = Array.from({ length: 21 }, () => 10);
  const game0 = fixtureGame(flatThen(series));
  const exDate = game0.days[5];
  const game = { ...game0, actions: [{ code: "600000", exDate, recordDate: null, payDate: null, cashPer10: 5, bonusPer10: 0, transferPer10: 0, rightsPer10: 0, rightsPrice: null }] };
  const view = playGame(game, 6, [{ step: 0, side: "buy", lots: 10 }]);
  const div = view.ledger.find((item) => item.kind === "dividend");
  assert.ok(div);
  assert.equal(div.t, 5);
  assert.equal(div.amount, 500);
  assert.equal(div.fee, 100, "持有不足一个月按 20% 扣税");
  assert.equal(JSON.stringify(view).includes(exDate), false);
  // 除息日的涨跌停基准是除息参考价 9.5，而不是前收 10
  const limits = limitBarsOf(game.bars, game.actions);
  assert.equal(limits[game.day0Index + 5].base, 9.5);
});

test("100万 can buy a 1500-yuan stock; buy-and-hold uses the same 100万 notional", () => {
  const series = Array.from({ length: 21 }, () => 1500);
  const game = fixtureGame([...Array.from({ length: 25 }, () => 1500), ...series]);
  const hold = buyAndHoldReturn(game);
  assert.equal(hold.notional, INITIAL_CASH);
  assert.ok(hold.ret != null && hold.ret < 0 && hold.ret > -0.001);
  assert.ok(benchReturn(game)! > 0);
  const view = playGame(game, 0, [{ step: 0, side: "buy", lots: 1 }]);
  assert.equal(view.rejected, undefined);
  assert.equal(view.accepted, 1);
  assert.equal(view.initialCash, INITIAL_CASH);
  assert.ok(view.account.maxBuyLots >= 5);
});

test("buy-and-hold scales the notional only when 100万 still cannot buy one lot", () => {
  const series = Array.from({ length: 21 }, () => 15_000);
  const game = fixtureGame([...Array.from({ length: 25 }, () => 15_000), ...series]);
  const hold = buyAndHoldReturn(game);
  assert.equal(hold.notional, 10_000_000);
  assert.ok(hold.ret != null && hold.ret < 0 && hold.ret > -0.001);
  const view = playGame(game, 0, [{ step: 0, side: "buy", lots: 1 }]);
  assert.equal(view.account.maxBuyLots, 0);
  assert.equal(view.rejected?.reason, "可用资金不足。");
});


test("history shown is at most HISTORY_BARS including the open day, and shorter histories are shown in full", () => {
  // 130 根开局前 + 开局日 + 20 天持有：展示开局日前 119 根和开局日，共 120 根，再加上走到的持有日
  const prior = 130;
  const closes = [...Array.from({ length: prior }, (_, i) => 8 + (i % 5) * 0.02), ...Array.from({ length: 21 }, (_, i) => 10 + i * 0.05)];
  const rebuilt = fixtureGame(closes);
  const fixed: GameData = {
    ...rebuilt,
    day0Index: prior,
    days: rebuilt.bars.slice(prior, prior + 21).map((bar) => bar.date),
    offsets: rebuilt.bars.map((_, i) => i - prior),
  };
  const open = playGame(fixed, 0, []);
  assert.equal(open.bars.length, HISTORY_BARS);
  assert.equal(open.bars[0].t, -(HISTORY_BARS - 1));
  assert.equal(open.bars.at(-1)?.t, 0);
  assert.ok(open.bars.every((bar) => bar.t <= 0));
  // day0Index=130, shownFrom=11 → 预热最多 11 根，且不带日期、不拉长可见窗口
  assert.ok(open.warmupCloses.length > 0);
  assert.ok(open.warmupCloses.length <= INDICATOR_WARMUP_BARS);
  assert.equal(open.warmupCloses.length, 11);
  assert.ok(open.warmupCloses.every((value) => typeof value === "number"));
  assert.equal(open.warmupHlc.length, 11);
  assert.ok(open.warmupHlc.every((row) => row.length === 3 && row.every((value) => typeof value === "number")));
  const mid = playGame(fixed, 5, []);
  assert.equal(mid.bars.length, HISTORY_BARS + 5);
  assert.equal(mid.bars.at(-1)?.t, 5);
  assert.equal(mid.warmupCloses.length, open.warmupCloses.length);
  assert.equal(mid.warmupHlc.length, open.warmupHlc.length);
  assert.ok(JSON.stringify(mid).match(/\d{4}-\d{2}-\d{2}/) == null);

  // 历史只有 40 根（含开局日）时有多少显示多少，不补齐到 120
  const shortCloses = [...Array.from({ length: 40 }, (_, i) => 9 + (i % 3) * 0.1), ...Array.from({ length: 21 }, (_, i) => 10 + i * 0.05)];
  const short = fixtureGame(shortCloses);
  const shortFixed: GameData = {
    ...short,
    day0Index: 39,
    days: short.bars.slice(39, 60).map((bar) => bar.date),
    offsets: short.bars.map((_, i) => i - 39),
  };
  const shortView = playGame(shortFixed, 0, []);
  assert.equal(shortView.bars.length, 40);
  assert.equal(shortView.bars[0].t, -39);
  assert.deepEqual(shortView.warmupCloses, []);
  assert.deepEqual(shortView.warmupHlc, []);
});

test("longer history does not change settlement or buy-and-hold returns", () => {
  const hold = Array.from({ length: 21 }, (_, i) => Math.round((10 + i * 0.1) * 100) / 100);
  const shortCloses = [...Array.from({ length: 25 }, () => 10), ...hold];
  const longCloses = [...Array.from({ length: 130 }, (_, i) => 8 + (i % 7) * 0.03), ...hold];
  const short = fixtureGame(shortCloses);
  const long0 = fixtureGame(longCloses);
  const long: GameData = {
    ...long0,
    day0Index: 130,
    days: long0.bars.slice(130, 151).map((bar) => bar.date),
    offsets: long0.bars.map((_, i) => i - 130),
    // 持有期和基准与短历史那局对齐，保证比的是「多出来的历史」而不是日期差
    bench: Object.fromEntries(short.days.map((d, i) => [d, short.bench[short.days[i]]])),
  };
  // days/dates of long may differ because tradingDates starts from 2015-01-05 with more bars; rebuild bench on long.days
  const longAligned: GameData = {
    ...long,
    days: long.days,
    bench: Object.fromEntries(long.days.map((d, i) => [d, 1000 + i * 5])),
  };
  const shortAligned: GameData = {
    ...short,
    bench: Object.fromEntries(short.days.map((d, i) => [d, 1000 + i * 5])),
  };
  const orders = [
    { step: 0, side: "buy" as const, lots: 100 },
    { step: 8, side: "sell" as const, lots: 50 },
  ];
  const a = playGame(shortAligned, 20, orders, true).reveal!;
  const b = playGame(longAligned, 20, orders, true).reveal!;
  assert.equal(a.playerReturn, b.playerReturn);
  assert.equal(a.holdReturn, b.holdReturn);
  assert.equal(a.benchReturn, b.benchReturn);
  assert.equal(a.holdBlockedAtOpen, b.holdBlockedAtOpen);
});
