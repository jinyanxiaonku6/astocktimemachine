import assert from "node:assert/strict";
import { test } from "node:test";
import {
  INDICATOR_WARMUP_BARS,
  MACD_MIN_PRIOR_BARS,
  emaSeries,
  indicatorsForVisible,
  kdjForVisible,
  kdjSeries,
  macdSeries,
  smaSeries,
  warmupClosesFrom,
  warmupHlcFrom,
  type HlcTuple,
} from "@/lib/indicators";

test("SMA aligns to the right and needs a full window", () => {
  const values = [1, 2, 3, 4, 5, 6];
  assert.deepEqual(smaSeries(values, 3), [null, null, 2, 3, 4, 5]);
  assert.deepEqual(smaSeries(values, 5), [null, null, null, null, 3, 4]);
});

test("EMA seeds with SMA then recurses", () => {
  const values = [2, 4, 6, 8, 10, 12];
  const ema = emaSeries(values, 3);
  assert.equal(ema[0], null);
  assert.equal(ema[1], null);
  assert.equal(ema[2], 4);
  // k = 0.5; next = 8*0.5 + 4*0.5 = 6
  assert.equal(ema[3], 6);
  assert.equal(ema[4], 8);
  assert.equal(ema[5], 10);
});

test("MACD uses 2*(DIF-DEA) and needs about 33 prior bars for a full first point", () => {
  // 稳定上升序列，预热足够后 DIF/DEA/柱都应为有限数
  const closes = Array.from({ length: 80 }, (_, i) => 10 + i * 0.1);
  const series = macdSeries(closes);
  assert.ok(series.slice(0, 25).every((p) => p.dif == null));
  assert.ok(series[25].dif != null);
  // DEA 还要 8 根 DIF 之后才有（SMA 种子）
  assert.ok(series.slice(25, 25 + 8).every((p) => p.dea == null));
  assert.ok(series[25 + 8].dea != null);
  assert.ok(series[25 + 8].macd != null);
  const p = series[50];
  assert.ok(p.dif != null && p.dea != null && p.macd != null);
  assert.ok(Math.abs(p.macd! - 2 * (p.dif! - p.dea!)) < 1e-9);
  assert.equal(MACD_MIN_PRIOR_BARS, 33);
});

test("indicatorsForVisible does not leak warmup into the returned length or use future closes", () => {
  const warmup = Array.from({ length: INDICATOR_WARMUP_BARS }, (_, i) => 8 + Math.sin(i / 3) * 2);
  const visible = Array.from({ length: 20 }, (_, i) => 10 + Math.cos(i / 2) * 1.5);
  const full = indicatorsForVisible(warmup, visible);
  assert.equal(full.ma5.length, visible.length);
  assert.equal(full.ma10.length, visible.length);
  assert.equal(full.macd.length, visible.length);
  // 可见第一根应有完整 MA10 / MACD（预热 80 > 33）
  assert.ok(full.ma10[0] != null);
  assert.ok(full.dif[0] != null);
  assert.ok(full.dea[0] != null);
  assert.ok(full.macd[0] != null);

  // MA10 第一根 = 预热末 9 根 + 可见第一根的均价
  const ma10Seed = warmup.slice(-9).concat(visible[0]);
  assert.equal(full.ma10[0], ma10Seed.reduce((a, b) => a + b, 0) / 10);

  // 无预热时可见第一根没有完整 MACD；有预热时有 —— 证明预热参与了计算
  const cold = indicatorsForVisible([], visible);
  assert.equal(cold.macd[0], null);
  assert.ok(full.macd[0] != null);

  // 截断可见最后一根不应改变前面的值（无未来泄露）
  const trimmed = indicatorsForVisible(warmup, visible.slice(0, -1));
  for (let i = 0; i < trimmed.macd.length; i += 1) {
    assert.equal(trimmed.ma10[i], full.ma10[i]);
    assert.equal(trimmed.dif[i], full.dif[i]);
    assert.equal(trimmed.dea[i], full.dea[i]);
    assert.equal(trimmed.macd[i], full.macd[i]);
  }
});

test("warmupClosesFrom never includes the visible start bar or future bars", () => {
  const closes = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  assert.deepEqual(warmupClosesFrom(closes, 0, 80), []);
  assert.deepEqual(warmupClosesFrom(closes, 4, 3), [2, 3, 4]);
  assert.deepEqual(warmupClosesFrom(closes, 4, 80), [1, 2, 3, 4]);
  assert.ok(!warmupClosesFrom(closes, 4, 80).includes(5));
});

test("KDJ(9,3,3) computes standard RSV/K/D/J and handles flat high===low cleanly", () => {
  // 10 根单调上升：[high, low, close]
  const rising: HlcTuple[] = Array.from({ length: 12 }, (_, i) => [10 + i + 1, 10 + i, 10 + i + 1]);
  const res = kdjSeries(rising);
  assert.ok(res.slice(0, 8).every((p) => p.k == null && p.d == null && p.j == null));
  // 第 9 根 (i=8): H9=19, L9=10, C=19 => RSV=100; K=2/3*50+1/3*100=66.6667; D=2/3*50+1/3*K=55.5556; J=3K-2D
  const p8 = res[8];
  assert.ok(p8.k != null && p8.d != null && p8.j != null);
  assert.ok(Math.abs(p8.k! - (200 / 3)) < 1e-9);
  assert.ok(Math.abs(p8.d! - (500 / 9)) < 1e-9);
  assert.ok(Math.abs(p8.j! - (3 * p8.k! - 2 * p8.d!)) < 1e-9);

  // H9 === L9（一字板平盘）：不应出 NaN，RSV=50 => K=50, D=50, J=50
  const flat: HlcTuple[] = Array.from({ length: 12 }, () => [10, 10, 10]);
  const flatRes = kdjSeries(flat);
  assert.equal(flatRes[8].k, 50);
  assert.equal(flatRes[8].d, 50);
  assert.equal(flatRes[8].j, 50);
  assert.equal(flatRes[11].j, 50);
});

test("kdjForVisible and warmupHlcFrom align with visible bars and never leak future bars", () => {
  const all = Array.from({ length: 100 }, (_, i) => {
    const base = 10 + Math.sin(i / 4) * 2;
    return { high: base + 0.5, low: base - 0.5, close: base + (i % 2 === 0 ? 0.2 : -0.2) };
  });
  const visibleStart = 80;
  const warmup = warmupHlcFrom(all, visibleStart, INDICATOR_WARMUP_BARS);
  assert.equal(warmup.length, 80);
  assert.deepEqual(warmup.at(-1), [all[79].high, all[79].low, all[79].close]);
  const visible = all.slice(visibleStart);
  const full = kdjForVisible(warmup, visible);
  assert.equal(full.k.length, visible.length);
  assert.ok(full.k[0] != null && full.d[0] != null && full.j[0] != null);

  // 无预热时第 0 根为 null
  const cold = kdjForVisible([], visible);
  assert.equal(cold.k[0], null);

  // 截断最后一根不改变前面任何 KDJ 值
  const trimmed = kdjForVisible(warmup, visible.slice(0, -1));
  for (let i = 0; i < trimmed.k.length; i += 1) {
    assert.equal(trimmed.k[i], full.k[i]);
    assert.equal(trimmed.d[i], full.d[i]);
    assert.equal(trimmed.j[i], full.j[i]);
  }
});
