import assert from "node:assert/strict";
import test from "node:test";
import { MarketError } from "../lib/db";
import { queryEvents } from "../lib/events";
import { getKline, getSession, getStockMeta, getStocks } from "../lib/market";

async function allStocks(asOf: string) {
  const rows = [];
  for (let offset = 0; ; offset += 100) {
    const page = await getStocks({ asOf, sort: "code", offset: String(offset), limit: "100" });
    rows.push(...page.stocks);
    if (page.stocks.length < 100) return { rows, total: page.total };
  }
}

test("2007-10-16 stops on that close and hides later indices", async () => {
  const session = await getSession("2007-10-16");
  assert.equal(session.priceDate, "2007-10-16");
  assert.equal(session.asOf, "2007-10-16");
  assert.equal(session.nextTradingDay, "2007-10-17");
  assert.equal(session.next5TradingDay, "2007-10-23");
  const shanghai = session.indices.find((item) => item.code === "sh000001");
  assert.ok(shanghai);
  assert.ok(Math.abs(shanghai.close - 6092.06) < 0.05);
  assert.ok(Math.abs(shanghai.high - 6124.04) < 0.05);
  assert.ok(session.indices.some((item) => item.code === "sh000300"));
  assert.equal(session.indices.some((item) => item.code === "sz399006"), false);
  assert.equal(session.indices.some((item) => item.code === "sh000688"), false);
  assert.equal(session.indices.some((item) => item.code === "sh000852"), false);
  assert.ok(session.indices.every((item) => item.launchDate <= session.priceDate && item.tradeDate <= session.priceDate));
  const { rows: stocks, total } = await allStocks("2007-10-16");
  assert.equal(stocks.length, total);
  assert.equal(total, session.breadth.traded);
  assert.equal(session.breadth.up + session.breadth.down + session.breadth.flat, session.breadth.traded);
  assert.equal(session.breadth.listed, session.breadth.traded + session.breadth.suspended);
  assert.ok(stocks.every((stock) => stock.listDate <= "2007-10-16"));
  assert.ok(stocks.every((stock) => stock.tradeDate === session.priceDate));
  assert.deepEqual(session.events, []);
  assert.ok(session.coverage.eventCount > 0);
  const events = await queryEvents({ asOf: "2007-10-16", scope: "all", limit: "100" });
  assert.ok(events.events.every((event) => event.eventDate <= "2007-10-16"));
  assert.ok(events.events.some((event) => event.eventDate === "2005-04-29"));
  assert.ok(events.events.some((event) => event.title.includes("6124")));
  assert.equal(events.events.some((event) => event.eventDate === "2015-06-12"), false);
  assert.equal(new Set(stocks.map((stock) => stock.code)).size, stocks.length);
  const sdb = stocks.find((stock) => stock.code === "000001");
  assert.equal(sdb?.name, "深发展A");
  assert.equal(sdb?.nameAsOf, true);
});

test("stock pages sort by the day's own rows and match the k-line", async () => {
  const up = await getStocks({ asOf: "2015-06-12", sort: "pct", limit: "20" });
  assert.ok(up.stocks.length > 0);
  for (let i = 1; i < up.stocks.length; i += 1) {
    assert.ok((up.stocks[i - 1].pct ?? -9) >= (up.stocks[i].pct ?? -9));
  }
  const down = await getStocks({ asOf: "2015-06-12", sort: "pct_asc", limit: "20" });
  assert.ok((down.stocks[0].pct ?? 0) <= (up.stocks[0].pct ?? 0));
  const amount = await getStocks({ asOf: "2015-06-12", sort: "amount", limit: "20" });
  for (let i = 1; i < amount.stocks.length; i += 1) {
    assert.ok((amount.stocks[i - 1].amount ?? 0) >= (amount.stocks[i].amount ?? 0));
  }
  const first = up.stocks[0];
  const kline = await getKline("2015-06-12", "stock", first.code, "120");
  assert.equal(kline.ok, true);
  if (!kline.ok) return;
  assert.equal(kline.quote.close, first.close);
  assert.ok(Math.abs((kline.quote.pct ?? 0) - (first.pct ?? 0)) < 1e-9);
  const banks = await getStocks({ asOf: "2015-06-12", industry: "银行", limit: "100" });
  assert.ok(banks.stocks.every((stock) => stock.industryName === "银行"));
  assert.equal(banks.total, banks.stocks.length);
  const search = await getStocks({ asOf: "2015-06-12", q: "茅台" });
  assert.ok(search.stocks.some((stock) => stock.code === "600519"));
  const prefix = await getStocks({ asOf: "2015-06-12", q: "6005" });
  assert.ok(prefix.stocks.every((stock) => stock.code.startsWith("6005")));
});

test("a weekend keeps earlier prices and does not reveal the next session", async () => {
  const session = await getSession("2007-10-13");
  assert.ok(session.priceDate < "2007-10-13");
  assert.equal(session.nextTradingDay, "2007-10-15");
  assert.equal(session.next5TradingDay, "2007-10-19");
  const weekendEvents = await queryEvents({ asOf: "2007-10-13", scope: "all", limit: "100" });
  assert.ok(weekendEvents.events.every((event) => event.eventDate <= "2007-10-13"));
  assert.equal(weekendEvents.events.some((event) => event.eventDate === "2007-10-16"), false);
  const friday = await getSession(session.priceDate);
  const left = session.indices.find((item) => item.code === "sh000001");
  const right = friday.indices.find((item) => item.code === "sh000001");
  assert.equal(left?.close, right?.close);
  assert.deepEqual(session.breadth, friday.breadth);
});

test("2015-06-12 high is the intraday print, and later names stay hidden", async () => {
  const session = await getSession("2015-06-12");
  assert.equal(session.priceDate, "2015-06-12");
  const shanghai = session.indices.find((item) => item.code === "sh000001");
  assert.ok(shanghai);
  assert.ok(Math.abs(shanghai.high - 5178.19) < 0.05);
  assert.ok(Math.abs(shanghai.close - 5166.35) < 0.05);
  assert.ok(session.indices.some((item) => item.code === "sz399006"));
  assert.equal(session.indices.some((item) => item.code === "sh000688"), false);
  const { rows: stocks } = await allStocks("2015-06-12");
  assert.equal(stocks.find((stock) => stock.code === "000001")?.name, "平安银行");
  const battery = await getStockMeta("300750");
  if (battery?.listDate && battery.listDate > "2015-06-12") {
    assert.equal(stocks.some((stock) => stock.code === "300750"), false);
    const search = await getStocks({ asOf: "2015-06-12", q: "300750" });
    assert.equal(search.stocks.length, 0);
    const hidden = await getKline("2015-06-12", "stock", "300750", "120");
    assert.equal(hidden.ok, false);
  }
  const oil = await getStockMeta("601857");
  if (oil?.listDate && oil.listDate > "2007-10-16") {
    const early = await allStocks("2007-10-16");
    assert.equal(early.rows.some((stock) => stock.code === "601857"), false);
  }
});

test("CSI 300 and STAR 50 respect their launch dates", async () => {
  const before = await getSession("2005-04-07");
  assert.equal(before.indices.some((item) => item.code === "sh000300"), false);
  const onLaunch = await getSession("2005-04-08");
  if (onLaunch.priceDate === "2005-04-08") {
    assert.ok(onLaunch.indices.some((item) => item.code === "sh000300"));
  }
  const star = await getKline("2015-06-12", "index", "sh000688", "all");
  assert.equal(star.ok, false);
  const later = await getSession("2024-09-24");
  assert.ok(later.indices.some((item) => item.code === "sh000688"));
  const laterEvents = await queryEvents({ asOf: "2024-09-24", scope: "macro", limit: "100" });
  assert.ok(laterEvents.events.some((event) => event.eventDate === "2024-09-24"));
  assert.ok(laterEvents.events.every((event) => event.eventDate <= "2024-09-24"));
});

test("k-lines never pass the chosen day", async () => {
  const full = await getKline("2007-10-16", "stock", "600519", "all");
  assert.equal(full.ok, true);
  if (!full.ok) return;
  assert.ok(full.bars.length > 100);
  assert.ok(full.bars.every((bar) => bar.tradeDate <= "2007-10-16"));
  assert.deepEqual(
    full.bars.map((bar) => bar.tradeDate),
    [...full.bars.map((bar) => bar.tradeDate)].sort(),
  );
  const index = await getKline("2007-10-16", "index", "sh000001", "120");
  assert.equal(index.ok, true);
  if (!index.ok) return;
  assert.equal(index.bars.length, 120);
  assert.equal(index.bars.at(-1)?.tradeDate, "2007-10-16");
  assert.ok(index.bars.every((bar) => bar.tradeDate >= "1991-07-15"));
  const maotai = await getKline("2015-06-12", "stock", "600519", "250");
  assert.equal(maotai.ok, true);
  if (!maotai.ok) return;
  assert.ok(maotai.bars.every((bar) => bar.tradeDate <= "2015-06-12"));
  assert.equal(maotai.bars.at(-1)?.tradeDate, "2015-06-12");
  assert.equal(maotai.bars.length, 250);
});

test("future and pre-coverage dates are rejected", async () => {
  const isCode = (code: string) => (error: unknown) => error instanceof MarketError && error.code === code;
  await assert.rejects(() => getSession("2099-01-01"), isCode("FUTURE"));
  await assert.rejects(() => getSession("1999-12-31"), isCode("BEFORE_COVERAGE"));
  await assert.rejects(() => getSession("2007-02-31"), isCode("BAD_DATE"));
  await assert.rejects(() => getStocks({ asOf: "2015-06-12", sort: "x" }), isCode("BAD_SORT"));
});

test("queryEvents paginates and respects scope filters", async () => {
  const page = await queryEvents({ asOf: "2024-09-24", scope: "macro", limit: "10" });
  assert.equal(page.events.length, 10);
  assert.ok(page.total >= 10);
  assert.ok(page.nextCursor);
  assert.ok(page.events.every((event) => event.category !== "company"));
  const next = await queryEvents({
    asOf: "2024-09-24",
    scope: "macro",
    limit: "10",
    cursor: page.nextCursor,
  });
  assert.ok(next.events.length > 0);
  assert.equal(next.events[0].id === page.events[0].id, false);
  const company = await queryEvents({ asOf: "2018-07-15", scope: "company", symbol: "002680", limit: "20" });
  assert.ok(company.events.some((event) => event.title.includes("长生") || event.symbols.includes("002680")));
  const search = await queryEvents({ asOf: "2016-01-07", scope: "all", q: "熔断", limit: "20" });
  assert.ok(search.events.some((event) => event.title.includes("熔断")));
});
