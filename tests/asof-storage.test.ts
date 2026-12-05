import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_ASOF,
  isAsOfDate,
  parseStoredAsOf,
  resolveInitialAsOf,
} from "../lib/asof-storage";

test("root URL restores the saved observation date", () => {
  assert.equal(
    resolveInitialAsOf({ urlDate: null, storedDate: "2020-03-23" }),
    "2020-03-23",
  );
  assert.equal(
    resolveInitialAsOf({ urlDate: undefined, storedDate: "2015-06-12" }),
    "2015-06-12",
  );
  assert.equal(
    resolveInitialAsOf({ urlDate: "", storedDate: "2018-01-02" }),
    "2018-01-02",
  );
});

test("an explicit ?date= wins over the saved date", () => {
  assert.equal(
    resolveInitialAsOf({ urlDate: "2008-10-28", storedDate: "2020-03-23" }),
    "2008-10-28",
  );
});

test("forward-lock clamps a shared or restored date to the last trade day", () => {
  assert.equal(
    resolveInitialAsOf({
      urlDate: "2007-10-16",
      storedDate: "2020-03-23",
      lastTradeDate: "2010-06-01",
    }),
    "2010-06-01",
  );
  assert.equal(
    resolveInitialAsOf({
      urlDate: null,
      storedDate: "2008-01-02",
      lastTradeDate: "2010-06-01",
    }),
    "2010-06-01",
  );
  assert.equal(
    resolveInitialAsOf({
      urlDate: null,
      storedDate: "2020-03-23",
      lastTradeDate: "2010-06-01",
    }),
    "2020-03-23",
  );
  assert.equal(
    resolveInitialAsOf({
      urlDate: "2020-03-23",
      lastTradeDate: "2010-06-01",
    }),
    "2020-03-23",
  );
});

test("no saved date still defaults to 2007-10-16", () => {
  assert.equal(DEFAULT_ASOF, "2007-10-16");
  assert.equal(resolveInitialAsOf({ urlDate: null, storedDate: null }), "2007-10-16");
  assert.equal(resolveInitialAsOf({}), "2007-10-16");
  assert.equal(resolveInitialAsOf({ urlDate: "not-a-date", storedDate: "bad" }), "2007-10-16");
  assert.equal(resolveInitialAsOf({ storedDate: "  " }), "2007-10-16");
});

test("invalid stored or URL dates are ignored", () => {
  assert.equal(isAsOfDate("2020-03-23"), true);
  assert.equal(isAsOfDate("2020-3-23"), false);
  assert.equal(isAsOfDate(null), false);
  assert.equal(parseStoredAsOf("2020-03-23"), "2020-03-23");
  assert.equal(parseStoredAsOf(" 2015-06-12 "), "2015-06-12");
  assert.equal(parseStoredAsOf("hqtm:paper:v2"), null);
  assert.equal(parseStoredAsOf(null), null);
  assert.equal(
    resolveInitialAsOf({ urlDate: "20200323", storedDate: "2015-06-12" }),
    "2015-06-12",
  );
});
