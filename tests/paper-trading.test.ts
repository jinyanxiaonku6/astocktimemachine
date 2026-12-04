import assert from "node:assert/strict";
import test from "node:test";
import {
  calcFees,
  canNavigateTo,
  createAccount,
  holdingOf,
  isForwardLocked,
  isReadOnly,
  markToMarket,
  maxBuyLots,
  maxSellLots,
  minNavigableDate,
  parseAccount,
  placeOrder,
  quickLots,
  resetAccount,
  round2,
  serializeAccount,
  setInitialCash,
  stateAt,
  visibleTrades,
  annualizedReturn,
  buildEquityCurve,
  buildLedger,
  forwardFillCloses,
  maxDrawdown,
  sellWinRate,
  type Account,
  type CorporateAction,
} from "../lib/paper-trading";
import {
  addCalendarMonths,
  addCalendarYears,
  dividendTaxRate,
  holdingBucket,
} from "../lib/corporate-actions";

function must(result: ReturnType<typeof placeOrder>): Account {
  assert.equal(result.ok, true, result.ok ? "" : result.reason);
  return (result as { ok: true; value: Account }).value;
}

const near = (a: number | null, b: number, eps = 0.005) => {
  assert.ok(a != null && Math.abs(a - b) <= eps, `${a} vs ${b}`);
};

function buy(account: Account, date: string, code: string, lots: number, price: number, name = code) {
  return must(placeOrder(account, { date, side: "buy", lots, price, code, name }));
}

function sell(account: Account, date: string, code: string, lots: number, price: number, name = code) {
  return must(placeOrder(account, { date, side: "sell", lots, price, code, name }));
}

test("fees: commission both sides, stamp duty on sell only", () => {
  assert.deepEqual(calcFees("buy", 100000), { commission: 50, stampDuty: 0, fee: 50 });
  assert.deepEqual(calcFees("sell", 100000), { commission: 50, stampDuty: 50, fee: 100 });
  assert.deepEqual(calcFees("buy", 1234.56), { commission: 0.62, stampDuty: 0, fee: 0.62 });
});

test("buy: lots, amount, fee and cash", () => {
  const next = buy(createAccount(), "2024-01-02", "000001", 10, 10, "平安银行");
  const trade = next.trades[0];
  assert.equal(trade.code, "000001");
  assert.equal(trade.name, "平安银行");
  assert.equal(trade.shares, 1000);
  assert.equal(trade.amount, 10000);
  assert.equal(trade.fee, 5);
  const state = stateAt(next, "2024-01-02");
  assert.equal(state.cash, 1_000_000 - 10005);
  const held = holdingOf(state.holdings, "000001");
  assert.equal(held?.shares, 1000);
  near(held?.costPrice ?? null, 10.005, 1e-9);
});

test("lot rounding: only whole lots accepted", () => {
  const account = createAccount();
  const base = { date: "2024-01-02", side: "buy" as const, price: 10, code: "000001" };
  assert.equal(placeOrder(account, { ...base, lots: 0 }).ok, false);
  assert.equal(placeOrder(account, { ...base, lots: 1.5 }).ok, false);
  assert.equal(placeOrder(account, { ...base, lots: -2 }).ok, false);
  assert.equal(placeOrder(account, { ...base, lots: 1, price: 0 }).ok, false);
});

test("buy limited by cash including fee; max lots and quick buttons", () => {
  const account = setInitialCash(createAccount(), 10000);
  assert.equal(account.ok, true);
  const acc = (account as { ok: true; value: Account }).value;
  assert.equal(maxBuyLots(10000, 10), 9);
  assert.equal(placeOrder(acc, { date: "2024-01-02", side: "buy", lots: 10, price: 10, code: "000001" }).ok, false);
  buy(acc, "2024-01-02", "000001", 9, 10);
  assert.equal(maxBuyLots(10000, 10000), 0);
  assert.equal(quickLots(9, 0.25), 2);
  assert.equal(quickLots(9, 0.5), 4);
  assert.equal(quickLots(9, 1), 9);
  assert.equal(quickLots(2, 0.25), 1);
  assert.equal(quickLots(0, 0.5), 0);
});

test("T+1: same-day sell rejected, next day allowed", () => {
  let account = buy(createAccount(), "2024-01-02", "000001", 10, 10);
  const same = placeOrder(account, { date: "2024-01-02", side: "sell", lots: 1, price: 10.5, code: "000001" });
  assert.equal(same.ok, false);
  assert.match((same as { reason: string }).reason, /T\+1/);
  assert.equal(holdingOf(stateAt(account, "2024-01-02").holdings, "000001")?.sellable, 0);
  assert.equal(holdingOf(stateAt(account, "2024-01-03").holdings, "000001")?.sellable, 1000);
  account = sell(account, "2024-01-03", "000001", 4, 11);
  assert.equal(holdingOf(stateAt(account, "2024-01-03").holdings, "000001")?.sellable, 600);
  assert.equal(placeOrder(account, { date: "2024-01-03", side: "sell", lots: 7, price: 11, code: "000001" }).ok, false);
  assert.equal(maxSellLots(holdingOf(stateAt(account, "2024-01-03").holdings, "000001")?.sellable ?? 0), 6);
});

test("T+1: buying again on the sell day does not add sellable shares", () => {
  let account = buy(createAccount(), "2024-01-02", "000001", 5, 10);
  account = buy(account, "2024-01-03", "000001", 5, 10);
  assert.equal(holdingOf(stateAt(account, "2024-01-03").holdings, "000001")?.sellable, 500);
  assert.equal(placeOrder(account, { date: "2024-01-03", side: "sell", lots: 6, price: 10, code: "000001" }).ok, false);
  sell(account, "2024-01-03", "000001", 5, 10);
});

test("sell: stamp duty, cash and average cost", () => {
  let account = buy(createAccount(), "2024-01-02", "000001", 10, 10);
  account = sell(account, "2024-01-03", "000001", 5, 12);
  const sold = account.trades[1];
  assert.equal(sold.amount, 6000);
  assert.equal(sold.commission, 3);
  assert.equal(sold.stampDuty, 3);
  assert.equal(sold.fee, 6);
  const state = stateAt(account, "2024-01-03");
  assert.equal(holdingOf(state.holdings, "000001")?.shares, 500);
  assert.equal(state.cash, 1_000_000 - 10005 + 6000 - 6);
  near(holdingOf(state.holdings, "000001")?.costPrice ?? null, 10.005, 1e-9);
});

test("mark to market: moving forward updates P&L, day P&L uses previous close", () => {
  const account = buy(createAccount(), "2024-01-02", "000001", 10, 10);
  const day0 = markToMarket(account, "2024-01-02", { "000001": { close: 10, prevClose: 9.8 } });
  assert.equal(day0.marketValue, 10000);
  near(day0.totalPnl, -5);
  near(day0.dayPnl, -5);
  const day1 = markToMarket(account, "2024-01-03", { "000001": { close: 11, prevClose: 10 } });
  assert.equal(day1.marketValue, 11000);
  near(day1.dayPnl, 1000);
  near(day1.holdings[0].positionPnl, 11000 - 10005);
  near(day1.holdings[0].positionPnlPct, (11000 - 10005) / 10005, 1e-9);
  near(day1.totalPnl, 995);
  near(day1.totalPnlPct, 995 / 1_000_000, 1e-9);
  const day2 = markToMarket(account, "2024-01-04", { "000001": { close: 9, prevClose: 11 } });
  near(day2.dayPnl, -2000);
  near(day2.totalPnl, -1005);
});

test("day P&L includes a sell made at the close", () => {
  let account = buy(createAccount(), "2024-01-02", "000001", 10, 10);
  account = sell(account, "2024-01-03", "000001", 10, 11);
  const view = markToMarket(account, "2024-01-03", { "000001": { close: 11, prevClose: 10 } });
  assert.equal(view.holdings.length, 0);
  near(view.dayPnl, 1000 - 11000 * 0.001);
  near(view.totalPnl, 11000 - 11 - 10005);
});

test("no position and no price still works", () => {
  const account = createAccount();
  const view = markToMarket(account, "2024-01-02", {});
  assert.equal(view.equity, 1_000_000);
  assert.equal(view.totalPnl, 0);
  assert.equal(view.dayPnl, 0);
  const held = buy(account, "2024-01-02", "000001", 1, 10);
  const stale = markToMarket(held, "2024-01-03", {});
  assert.equal(stale.equity, null);
  assert.equal(stale.totalPnl, null);
  assert.equal(stale.holdings[0].shares, 100);
  assert.equal(stale.holdings[0].close, null);
});

test("read-only before the last trade date, view as of earlier date", () => {
  let account = buy(createAccount(), "2024-01-02", "000001", 10, 10);
  account = sell(account, "2024-01-05", "000001", 5, 12);
  assert.equal(isReadOnly(account, "2024-01-04"), true);
  assert.equal(isReadOnly(account, "2024-01-05"), false);
  assert.equal(isReadOnly(account, "2024-01-08"), false);
  const back = placeOrder(account, { date: "2024-01-03", side: "buy", lots: 1, price: 10, code: "000002" });
  assert.equal(back.ok, false);
  assert.match((back as { reason: string }).reason, /仅查看/);
  assert.equal(holdingOf(stateAt(account, "2024-01-04").holdings, "000001")?.shares, 1000);
  assert.equal(stateAt(account, "2024-01-01").holdings.length, 0);
  assert.equal(stateAt(account, "2024-01-01").cash, 1_000_000);
  assert.deepEqual(
    { shown: visibleTrades(account, "2024-01-04").shown.length, hidden: visibleTrades(account, "2024-01-04").hidden },
    { shown: 1, hidden: 1 },
  );
  sell(account, "2024-01-05", "000001", 5, 12);
});

test("initial cash editable only when fresh", () => {
  const account = createAccount();
  const edited = setInitialCash(account, 500000);
  assert.equal(edited.ok, true);
  const fresh = (edited as { ok: true; value: Account }).value;
  assert.equal(fresh.initialCash, 500000);
  assert.equal(setInitialCash(account, -1).ok, false);
  assert.equal(setInitialCash(account, Number.NaN).ok, false);
  const traded = buy(fresh, "2024-01-02", "000001", 1, 10);
  assert.equal(setInitialCash(traded, 800000).ok, false);
});

test("reset clears trades and keeps initial cash", () => {
  let account = (setInitialCash(createAccount(), 200000) as { ok: true; value: Account }).value;
  account = buy(account, "2024-01-02", "000001", 3, 10);
  const reset = resetAccount(account);
  assert.equal(reset.trades.length, 0);
  assert.equal(stateAt(reset, "2024-01-02").cash, 200000);
  assert.equal(markToMarket(reset, "2024-01-05", { "000001": { close: 12, prevClose: 11 } }).totalPnl, 0);
});

test("storage round trip uses v2 and ignores v1 or bad data", () => {
  const account = buy(createAccount(), "2024-01-02", "000001", 3, 10, "平安银行");
  const back = parseAccount(serializeAccount(account));
  assert.deepEqual(back, account);
  assert.deepEqual(parseAccount(null), createAccount());
  assert.deepEqual(parseAccount("{oops"), createAccount());
  assert.deepEqual(parseAccount(JSON.stringify({ v: 1, initialCash: 1_000_000, trades: [] })), createAccount());
  assert.deepEqual(parseAccount(JSON.stringify({ v: 2, initialCash: 1, trades: [{ x: 1 }] })), createAccount());
});

test("combined account: cash is shared across stocks", () => {
  let account = (setInitialCash(createAccount(), 20000) as { ok: true; value: Account }).value;
  account = buy(account, "2024-01-02", "000001", 10, 10);
  // 买了 10005，剩 9995，不够再买 10 手 10 元的 600000
  assert.equal(placeOrder(account, { date: "2024-01-02", side: "buy", lots: 10, price: 10, code: "600000" }).ok, false);
  account = buy(account, "2024-01-02", "600000", 5, 8);
  const state = stateAt(account, "2024-01-02");
  assert.equal(holdingOf(state.holdings, "000001")?.shares, 1000);
  assert.equal(holdingOf(state.holdings, "600000")?.shares, 500);
  assert.equal(state.cash, 20000 - 10005 - (4000 + 2));
  assert.equal(maxBuyLots(state.cash, 10) < 10, true);
});

test("T+1 is per stock: can sell yesterday's A while today's B is locked", () => {
  let account = buy(createAccount(), "2024-01-02", "000001", 10, 10);
  account = buy(account, "2024-01-03", "600000", 5, 8);
  const state = stateAt(account, "2024-01-03");
  assert.equal(holdingOf(state.holdings, "000001")?.sellable, 1000);
  assert.equal(holdingOf(state.holdings, "600000")?.sellable, 0);
  assert.equal(placeOrder(account, { date: "2024-01-03", side: "sell", lots: 1, price: 8, code: "600000" }).ok, false);
  account = sell(account, "2024-01-03", "000001", 4, 11);
  assert.equal(holdingOf(stateAt(account, "2024-01-03").holdings, "000001")?.shares, 600);
});

test("mark to market values every holding; suspended uses last close and has no day move", () => {
  let account = buy(createAccount(), "2024-01-02", "000001", 10, 10);
  account = buy(account, "2024-01-02", "600000", 10, 8);
  const view = markToMarket(account, "2024-01-03", {
    "000001": { name: "平安银行", close: 11, prevClose: 10 },
    "600000": { name: "浦发银行", close: 8, prevClose: 7.5, suspended: true },
  });
  assert.equal(view.holdings.length, 2);
  assert.equal(view.holdings[0].name, "平安银行");
  assert.equal(view.holdings[1].suspended, true);
  assert.equal(view.marketValue, 11000 + 8000);
  // 开盘估值：000001 用前收 10，600000 停牌用最近收盘 8；现金 = 1000000-10005-8004
  const cash = 1_000_000 - 10005 - 8004;
  const start = cash + 1000 * 10 + 1000 * 8;
  near(view.dayPnl, 11000 + 8000 + cash - start);
  near(view.dayPnl, 1000);
  near(view.totalPnl, cash + 19000 - 1_000_000);
});

test("forward lock is global and does not depend on which stock is in view", () => {
  const empty = createAccount();
  assert.equal(isForwardLocked(empty), false);
  assert.equal(canNavigateTo(empty, "2024-01-10", "2007-10-16"), true);
  assert.equal(canNavigateTo(empty, "2024-01-10", null), false);

  const account = buy(createAccount(), "2024-01-02", "000001", 1, 10);
  assert.equal(isForwardLocked(account), true);
  assert.equal(minNavigableDate(account, "2024-01-02"), "2024-01-02");
  assert.equal(canNavigateTo(account, "2024-01-02", "2024-01-01"), false);
  assert.equal(canNavigateTo(account, "2024-01-02", "2024-01-03"), true);
  // 已经走到更晚的观察日，即使去看另一只股票，也不能退回到开仓日或中间日期
  assert.equal(minNavigableDate(account, "2024-01-10"), "2024-01-10");
  assert.equal(canNavigateTo(account, "2024-01-10", "2024-01-05"), false);
  assert.equal(canNavigateTo(account, "2024-01-10", "2024-01-02"), false);
  assert.equal(canNavigateTo(account, "2024-01-10", "2024-01-11"), true);
  assert.equal(minNavigableDate(account, "2023-12-29"), "2024-01-02");
  assert.equal(canNavigateTo(account, "2023-12-29", "2024-01-01"), false);
  assert.equal(canNavigateTo(account, "2023-12-29", "2024-01-02"), true);

  const later = buy(account, "2024-01-08", "600000", 1, 8);
  assert.equal(minNavigableDate(later, "2024-01-10"), "2024-01-10");
  assert.equal(canNavigateTo(later, "2024-01-10", "2024-01-08"), false);

  const reset = resetAccount(later);
  assert.equal(isForwardLocked(reset), false);
  assert.equal(canNavigateTo(reset, "2024-01-10", "2007-10-16"), true);
});


test("forward fill uses last close on or before each day", () => {
  const days = ["2024-01-02", "2024-01-03", "2024-01-04", "2024-01-05"];
  const filled = forwardFillCloses(days, [
    { date: "2023-12-29", close: 9 },
    { date: "2024-01-02", close: 10 },
    { date: "2024-01-04", close: 12 },
  ]);
  assert.equal(filled.get("2024-01-02"), 10);
  assert.equal(filled.get("2024-01-03"), 10);
  assert.equal(filled.get("2024-01-04"), 12);
  assert.equal(filled.get("2024-01-05"), 12);
});

test("max drawdown is the worst peak-to-trough drop in total assets", () => {
  assert.equal(maxDrawdown([]), null);
  assert.equal(maxDrawdown([100]), 0);
  near(maxDrawdown([100, 120, 90, 108]) ?? 0, (90 - 120) / 120);
});

test("annualized return uses 244 trading days", () => {
  assert.equal(annualizedReturn(0.1, 1), null);
  near(annualizedReturn(0.1, 244) ?? 0, 0.1, 1e-9);
  near(annualizedReturn(0, 50) ?? 0, 0, 1e-12);
});

test("sell win rate uses realized P&L after fees against average cost", () => {
  assert.equal(sellWinRate(createAccount(), "2024-01-10"), null);
  let account = buy(createAccount(), "2024-01-02", "000001", 10, 10);
  assert.equal(sellWinRate(account, "2024-01-10"), null);
  account = sell(account, "2024-01-03", "000001", 5, 12);
  // 买入成本 10.005，卖出净额 12 - 12*0.001 = 11.988，盈利
  assert.equal(sellWinRate(account, "2024-01-03"), 1);
  account = sell(account, "2024-01-04", "000001", 5, 9);
  // 一赢一亏
  assert.equal(sellWinRate(account, "2024-01-04"), 0.5);
  assert.equal(sellWinRate(account, "2024-01-03"), 1);
});

test("equity curve replays every trading day up to asOf and ignores later data", () => {
  let account = buy(createAccount(), "2024-01-02", "000001", 10, 10);
  account = buy(account, "2024-01-02", "600000", 10, 8);
  const days = ["2024-01-02", "2024-01-03", "2024-01-04", "2024-01-05", "2024-01-08"];
  const curve = buildEquityCurve(
    account,
    "2024-01-05",
    days,
    {
      "000001": [
        { date: "2024-01-02", close: 10 },
        { date: "2024-01-03", close: 11 },
        { date: "2024-01-05", close: 9 },
      ],
      "600000": [
        { date: "2024-01-02", close: 8 },
        { date: "2024-01-05", close: 8 },
      ],
    },
    [
      { date: "2024-01-02", close: 3000 },
      { date: "2024-01-03", close: 3030 },
      { date: "2024-01-04", close: 3060 },
      { date: "2024-01-05", close: 2970 },
      { date: "2024-01-08", close: 3300 },
    ],
  );
  assert.deepEqual(curve.points.map((p) => p.date), ["2024-01-02", "2024-01-03", "2024-01-04", "2024-01-05"]);
  const cash = 1_000_000 - 10005 - 8004;
  near(curve.points[0].equity, cash + 10000 + 8000);
  near(curve.points[1].equity, cash + 11000 + 8000);
  near(curve.points[2].equity, cash + 11000 + 8000); // 000001 停牌沿用 11，600000 沿用 8
  near(curve.points[3].equity, cash + 9000 + 8000);
  near(curve.points[3].benchReturnPct ?? 0, 2970 / 3000 - 1, 1e-9);
  assert.equal(curve.points.some((p) => p.date === "2024-01-08"), false);
  near(curve.totalReturn ?? 0, curve.points[3].returnPct);
  near(curve.benchReturn ?? 0, 2970 / 3000 - 1, 1e-9);
  near(curve.maxDrawdown ?? 0, (curve.points[3].equity - curve.points[1].equity) / curve.points[1].equity);
});


test("dividend tax brackets follow 85号 / 101号 by record date and holding length", () => {
  assert.equal(holdingBucket("2024-01-08", "2024-02-07"), "lt1m");
  assert.equal(holdingBucket("2024-01-08", "2024-02-08"), "1m_1y");
  assert.equal(holdingBucket("2024-01-08", "2025-01-07"), "1m_1y");
  assert.equal(holdingBucket("2024-01-08", "2025-01-08"), "gt1y");
  assert.equal(addCalendarMonths("2024-01-31", 1), "2024-02-29");
  assert.equal(addCalendarYears("2024-01-08", 1), "2025-01-08");

  assert.equal(dividendTaxRate("2010-01-01", "2010-06-01", "2010-06-01"), 0.1); // 102号 flat 10%
  assert.equal(dividendTaxRate("2014-01-01", "2014-01-10", "2014-01-15"), 0.2); // 85号 <1m
  assert.equal(dividendTaxRate("2014-01-01", "2014-06-01", "2014-06-02"), 0.1); // 85号 1m-1y
  assert.equal(dividendTaxRate("2013-01-01", "2014-01-01", "2014-01-02"), 0.05); // 85号 >1y
  assert.equal(dividendTaxRate("2020-01-01", "2020-01-10", "2020-01-15"), 0.2); // 101号 <1m
  assert.equal(dividendTaxRate("2020-01-01", "2020-06-01", "2020-06-02"), 0.1); // 101号 1m-1y
  assert.equal(dividendTaxRate("2019-01-01", "2020-01-01", "2020-01-02"), 0); // 101号 >1y exempt
});

test("送转 increases shares without changing total cost", () => {
  const account = buy(createAccount(), "2024-01-02", "000001", 10, 10);
  const actions: CorporateAction[] = [
    {
      code: "000001",
      exDate: "2024-01-03",
      recordDate: "2024-01-02",
      payDate: null,
      cashPer10: 0,
      bonusPer10: 3,
      transferPer10: 2,
      rightsPer10: 0,
      rightsPrice: null,
    },
  ];
  const state = stateAt(account, "2024-01-03", actions);
  const held = holdingOf(state.holdings, "000001");
  assert.equal(held?.shares, 1500); // 1000 * 1.5
  near(held?.totalCost ?? null, 10005);
  near(held?.costPrice ?? null, 10005 / 1500);
});

test("cash dividend credits net of FIFO tax and logs a 分红 entry", () => {
  let account = buy(createAccount(), "2023-01-02", "000001", 10, 10); // 1000 shares, long
  account = buy(account, "2024-01-20", "000001", 5, 10); // +500, short
  const actions: CorporateAction[] = [
    {
      code: "000001",
      exDate: "2024-02-01",
      recordDate: "2024-01-31",
      payDate: "2024-02-05",
      cashPer10: 10, // 1 yuan per share
      bonusPer10: 0,
      transferPer10: 0,
      rightsPer10: 0,
      rightsPrice: null,
    },
  ];
  // holdingEnd = 2024-01-31；lot1 >1y → 0%；lot2 <1m → 20%
  const ledger = buildLedger(account, actions, "2024-02-01");
  const div = ledger.find((trade) => trade.side === "dividend");
  assert.ok(div);
  assert.equal(div?.amount, 1500);
  near(div?.fee ?? null, round2(500 * 0.2));
  const state = stateAt(account, "2024-02-01", actions);
  const cashBeforeDiv = 1_000_000 - 10005 - 5002.5;
  near(state.cash, round2(cashBeforeDiv + 1500 - (div?.fee ?? 0)));
});

test("配股 defaults to participate and uses remaining cash for partial lots", () => {
  const funded = must(setInitialCash(createAccount(), 20_000));
  const account = buy(funded, "2024-01-02", "000049", 10, 10); // cost ~10005, cash ~9995
  const actions: CorporateAction[] = [
    {
      code: "000049",
      exDate: "2024-01-03",
      recordDate: "2024-01-02",
      payDate: "2024-01-08",
      cashPer10: 0,
      bonusPer10: 0,
      transferPer10: 0,
      rightsPer10: 3, // 10配3 -> 300 shares entitled
      rightsPrice: 20, // needs 6000
    },
  ];
  const state = stateAt(account, "2024-01-03", actions);
  const held = holdingOf(state.holdings, "000049");
  assert.equal(held?.shares, 1300);
  const rights = buildLedger(account, actions, "2024-01-03").find((trade) => trade.side === "rights");
  assert.equal(rights?.shares, 300);
  near(rights?.amount ?? null, 6000);

  // cash insufficient: only 1000 cash left after buying more expensive
  const tight = must(setInitialCash(createAccount(), 11_000));
  const poor = buy(tight, "2024-01-02", "000049", 10, 10); // cash ~995
  const partial = stateAt(poor, "2024-01-03", actions);
  const rights2 = buildLedger(poor, actions, "2024-01-03").find((t) => t.side === "rights");
  assert.ok((rights2?.shares ?? 0) < 300);
  assert.ok((rights2?.name ?? "").includes("未认购") || (rights2?.shares ?? 0) > 0);
  assert.equal((holdingOf(partial.holdings, "000049")?.shares ?? 0) > 1000, true);
});

test("jumping over an ex-date still applies 送转 and dividend", () => {
  const account = buy(createAccount(), "2024-01-02", "600000", 10, 10);
  const actions: CorporateAction[] = [
    {
      code: "600000",
      exDate: "2024-01-04",
      recordDate: "2024-01-03",
      payDate: null,
      cashPer10: 5,
      bonusPer10: 10,
      transferPer10: 0,
      rightsPer10: 0,
      rightsPrice: null,
    },
  ];
  const state = stateAt(account, "2024-01-08", actions); // jumped past 01-04
  const held = holdingOf(state.holdings, "600000");
  assert.equal(held?.shares, 2000);
  assert.ok(state.cash > 1_000_000 - 10005); // received net dividend
});

test("equity curve applies corporate actions and can use TR benchmark series", () => {
  const account = buy(createAccount(), "2024-01-02", "000001", 10, 10);
  const actions: CorporateAction[] = [
    {
      code: "000001",
      exDate: "2024-01-03",
      recordDate: "2024-01-02",
      payDate: null,
      cashPer10: 10,
      bonusPer10: 0,
      transferPer10: 0,
      rightsPer10: 0,
      rightsPrice: null,
    },
  ];
  const days = ["2024-01-02", "2024-01-03", "2024-01-04"];
  const curve = buildEquityCurve(
    account,
    "2024-01-04",
    days,
    {
      "000001": [
        { date: "2024-01-02", close: 10 },
        { date: "2024-01-03", close: 9 },
        { date: "2024-01-04", close: 9.5 },
      ],
    },
    [
      { date: "2024-01-02", close: 1000 },
      { date: "2024-01-03", close: 1010 },
      { date: "2024-01-04", close: 1005 },
    ],
    actions,
  );
  assert.equal(curve.points.length, 3);
  // buy 01-02, holdingEnd 01-02 => lt1m => 20% tax on 1000 gross
  const divNet = 1000 - 200;
  const cash0 = 1_000_000 - 10005;
  near(curve.points[1].equity, cash0 + divNet + 9 * 1000);
  near(curve.points[2].benchReturnPct ?? 0, 1005 / 1000 - 1);
});
