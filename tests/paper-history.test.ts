import assert from "node:assert/strict";
import test from "node:test";
import { MarketError } from "../lib/db";
import { getPaperHistory, getPaperQuotes } from "../lib/market";

test("paper history returns trading days, held closes, and CSI 300 total return in range", async () => {
  const history = await getPaperHistory("2007-10-15", "2007-10-23", ["000001", "600519"]);
  assert.equal(history.from, "2007-10-15");
  assert.equal(history.to, "2007-10-23");
  assert.deepEqual(history.days, ["2007-10-15", "2007-10-16", "2007-10-17", "2007-10-18", "2007-10-19", "2007-10-22", "2007-10-23"]);
  assert.equal(history.benchmarkCode, "csiH00300");
  assert.equal(history.benchmarkName, "沪深300全收益");
  assert.ok(Array.isArray(history.actions));
  assert.ok(history.days.every((day) => day >= history.from && day <= history.to));
  assert.ok(history.benchmark.length > 0);
  assert.ok(history.benchmark.every((point) => point.date <= history.to));
  const lastBench = history.benchmark.find((point) => point.date === "2007-10-23");
  assert.ok(lastBench);
  assert.ok(lastBench.close > 0);
  const pingAn = history.stocks["000001"];
  assert.ok(pingAn && pingAn.length > 0);
  assert.ok(pingAn.every((point) => point.close > 0));
  assert.ok(pingAn.some((point) => point.date === "2007-10-16"));
  assert.equal(pingAn.some((point) => point.date > "2007-10-23"), false);
  const maoTai = history.stocks["600519"];
  assert.ok(maoTai && maoTai.length > 0);
});

test("paper history includes a lookback close before the range start", async () => {
  const history = await getPaperHistory("2007-10-16", "2007-10-16", ["000001"]);
  assert.deepEqual(history.days, ["2007-10-16"]);
  const points = history.stocks["000001"];
  assert.ok(points.some((point) => point.date === "2007-10-16"));
  assert.ok(points.some((point) => point.date < "2007-10-16"));
  assert.ok(history.benchmark.some((point) => point.date < "2007-10-16"));
});

test("paper quotes return last close on or before the observation date", async () => {
  const result = await getPaperQuotes("2007-10-16", ["000001", "600519"]);
  assert.equal(result.asOf, "2007-10-16");
  assert.equal(result.priceDate, "2007-10-16");
  const pingAn = result.quotes["000001"];
  assert.ok(pingAn);
  assert.ok(pingAn.close && pingAn.close > 0);
  assert.equal(pingAn.suspended, false);
});

test("paper history rejects inverted ranges", async () => {
  await assert.rejects(
    () => getPaperHistory("2007-10-23", "2007-10-16", ["000001"]),
    (error: unknown) => error instanceof MarketError && error.code === "BAD_RANGE",
  );
});

test("paper history covers a multi-year span with several codes and a lookback", async () => {
  const codes = ["000001", "600519", "000002", "600036", "601318"];
  const history = await getPaperHistory("2010-01-04", "2015-06-12", codes);
  assert.equal(history.from, "2010-01-04");
  assert.equal(history.to, "2015-06-12");
  assert.ok(history.days.length > 1000);
  assert.equal(history.days[0] >= "2010-01-04", true);
  assert.equal(history.days.at(-1), "2015-06-12");
  assert.ok(history.benchmark.some((point) => point.date < "2010-01-04"));
  assert.ok(history.benchmark.some((point) => point.date === "2015-06-12"));
  for (const code of codes) {
    const points = history.stocks[code];
    assert.ok(points && points.length > 0);
    assert.ok(points.every((point) => point.close > 0));
    assert.equal(points.some((point) => point.date > "2015-06-12"), false);
    assert.ok(points.some((point) => point.date < "2010-01-04"));
    assert.ok(points.some((point) => point.date === "2015-06-12"));
  }
});
