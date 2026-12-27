import assert from "node:assert/strict";
import test from "node:test";
import type { ReviewBar, ReviewCorporateAction } from "../lib/review";
import {
  applyForwardAdjust,
  buildReviewHref,
  computeRangeStats,
  formatActionBrief,
  HISTORICAL_MOMENTS,
  layoutEventLabels,
} from "../lib/review-utils";

test("applyForwardAdjust scales pre-ex-date bars smoothly while keeping post-ex-date prices untouched", () => {
  const bars: ReviewBar[] = [
    { tradeDate: "2026-06-12", open: 490, high: 500, low: 480, close: 500, volume: 100, amount: 50000 },
    { tradeDate: "2026-06-15", open: 350, high: 360, low: 345, close: 355, volume: 120, amount: 42600 },
    { tradeDate: "2026-06-16", open: 355, high: 370, low: 350, close: 365, volume: 110, amount: 40150 },
  ];
  // 10派10元转4股: exRef = (500 - 1) / 1.4 = 356.42857, factor = 356.42857 / 500 = 0.7128571
  const actions: ReviewCorporateAction[] = [
    { exDate: "2026-06-15", cashPer10: 10, bonusPer10: 0, transferPer10: 4, rightsPer10: 0, rightsPrice: null },
  ];
  const adj = applyForwardAdjust(bars, actions);
  assert.equal(adj.length, 3);
  // Pre-ex-date close smoothly adjusts to ~356.43 (no artificial -29% crash cliff)
  assert.ok(Math.abs(adj[0].close - 356.4286) < 0.01);
  // Post-ex-date bars stay identical to real prices
  assert.equal(adj[1].close, 355);
  assert.equal(adj[2].close, 365);
  // Original input array is not mutated
  assert.equal(bars[0].close, 500);
});

test("computeRangeStats computes return, high/low, and peak-to-trough max drawdown", () => {
  const bars: ReviewBar[] = [
    { tradeDate: "2026-01-05", open: 100, high: 105, low: 98, close: 100, volume: null, amount: null },
    { tradeDate: "2026-06-30", open: 190, high: 205, low: 185, close: 200, volume: null, amount: null },
    { tradeDate: "2026-11-20", open: 85, high: 90, low: 78, close: 80, volume: null, amount: null },
    { tradeDate: "2026-12-11", open: 105, high: 112, low: 102, close: 110, volume: null, amount: null },
  ];
  const stats = computeRangeStats(bars);
  assert.ok(stats);
  assert.ok(Math.abs((stats.pct ?? 0) - 0.1) < 1e-9);
  assert.equal(stats.high, 205);
  assert.equal(stats.highDate, "2026-06-30");
  assert.equal(stats.low, 78);
  assert.equal(stats.lowDate, "2026-11-20");
  assert.ok(Math.abs(stats.maxDrawdown - -0.6) < 1e-9);
  assert.equal(stats.peakDate, "2026-06-30");
  assert.equal(stats.troughDate, "2026-11-20");
});

test("formatActionBrief formats dividend, bonus, transfer, and rights cleanly", () => {
  assert.equal(
    formatActionBrief({ exDate: "2026-06-15", cashPer10: 15.5, bonusPer10: 0, transferPer10: 4, rightsPer10: 0, rightsPrice: null }),
    "每10股派15.5元 转4股",
  );
  assert.equal(
    formatActionBrief({ exDate: "2020-05-01", cashPer10: 0, bonusPer10: 0, transferPer10: 0, rightsPer10: 3, rightsPrice: 12.5 }),
    "每10股配3股@12.5元",
  );
});

test("layoutEventLabels never reverses chronological order and staggers crowded right-side events onto lower rows", () => {
  // Reproduces the 2015 / 2026 crowded-right-half bug where old placeEventLabels pushed 08-11 left of 06-12
  const res = layoutEventLabels(
    [
      { id: "early", anchorX: 520, width: 220, height: 38 },
      { id: "late", anchorX: 700, width: 220, height: 38 },
      { id: "very-late", anchorX: 760, width: 220, height: 38 },
    ],
    { left: 10, right: 820, topBase: 4, maxHeight: 140 },
  );
  // Early stays left of or equal to late; never swaps chronological order
  assert.ok(res.early.left <= res.late.left, `early(${res.early.left}) must be <= late(${res.late.left})`);
  // Crowded third event staggers onto a lower row instead of jumping left of early
  assert.ok(res["very-late"].top > res.early.top, "crowded third event should stagger downward");
  assert.ok(res["very-late"].left >= 10 && res["very-late"].left + 220 <= 820);
});

test("layoutEventLabels respects manual drag offsets clamped within plot bounds", () => {
  const res = layoutEventLabels(
    [{ id: "ev1", anchorX: 400, width: 160, height: 36, manualDx: 80, manualDy: 24 }],
    { left: 10, right: 800, topBase: 4, maxHeight: 140 },
  );
  // Centered left = 320, +80 = 400; topBase 4 + 24 = 28
  assert.equal(res.ev1.left, 400);
  assert.equal(res.ev1.top, 28);
});

test("buildReviewHref constructs clean deep-link URL to /review with kind, code, range, and title", () => {
  const href = buildReviewHref({
    kind: "stock",
    code: "600519",
    name: "贵州茅台",
    startDate: "2025-12-26",
    endDate: "2026-12-25",
  });
  const url = new URL(href, "https://example.com");
  assert.equal(url.pathname, "/review");
  assert.equal(url.searchParams.get("items"), "stock:600519");
  assert.equal(url.searchParams.get("start"), "2025-12-26");
  assert.equal(url.searchParams.get("end"), "2026-12-25");
  assert.equal(url.searchParams.get("title"), "贵州茅台复盘");
  assert.equal(url.searchParams.get("view"), "panels");
});

test("HISTORICAL_MOMENTS are valid chronologically ordered ISO dates", () => {
  assert.ok(HISTORICAL_MOMENTS.length >= 6);
  for (let i = 0; i < HISTORICAL_MOMENTS.length; i += 1) {
    assert.match(HISTORICAL_MOMENTS[i].date, /^\d{4}-\d{2}-\d{2}$/);
    if (i > 0) assert.ok(HISTORICAL_MOMENTS[i].date > HISTORICAL_MOMENTS[i - 1].date);
  }
});
