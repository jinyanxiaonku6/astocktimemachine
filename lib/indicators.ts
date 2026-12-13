/**
 * 均线、MACD 与 KDJ（A 股常见算法）。
 * - MACD(12,26,9)：DIF = EMA12 − EMA26，DEA = DIF 的 EMA9，柱 = 2×(DIF−DEA)。
 *   EMA 以对应周期的 SMA 作种子；不足种子长度的位置为 null。
 * - KDJ(9,3,3)：9 日 RSV = (C − L9) / (H9 − L9) × 100（H9 = L9 时按 50），
 *   K/D 初始为 50，按 K = 2/3×前K + 1/3×RSV，D = 2/3×前D + 1/3×K，J = 3K − 2D 递推；
 *   前 8 根不足 9 日窗口时为 null。
 */

/** 让可见窗口第一根就有完整 MACD(12,26,9) 的建议预热根数（只用来算，不画进窗口）。 */
export const INDICATOR_WARMUP_BARS = 80;

/** MACD 在理想预热下，可见第一根要对齐的最少前置根数：EMA26 种子 26 + DEA 种子 9 − 1 = 33。 */
export const MACD_MIN_PRIOR_BARS = 33;

export function smaSeries(values: number[], period: number): (number | null)[] {
  const out: (number | null)[] = Array(values.length).fill(null);
  if (period <= 0) return out;
  let sum = 0;
  for (let i = 0; i < values.length; i += 1) {
    sum += values[i];
    if (i >= period) sum -= values[i - period];
    if (i >= period - 1) out[i] = sum / period;
  }
  return out;
}

/** EMA：前 period 个有效值用 SMA 作种子，之后按 k=2/(period+1) 递推。 */
export function emaSeries(values: number[], period: number): (number | null)[] {
  const out: (number | null)[] = Array(values.length).fill(null);
  if (period <= 0 || values.length < period) return out;
  let sum = 0;
  for (let i = 0; i < period; i += 1) sum += values[i];
  let ema = sum / period;
  out[period - 1] = ema;
  const k = 2 / (period + 1);
  for (let i = period; i < values.length; i += 1) {
    ema = values[i] * k + ema * (1 - k);
    out[i] = ema;
  }
  return out;
}

/**
 * 对已有序列做 EMA，跳过前导 null；第一个连续非 null 窗口用 SMA 作种子。
 * 返回与 input 等长的数组。
 */
export function emaOfNullable(values: (number | null)[], period: number): (number | null)[] {
  const out: (number | null)[] = Array(values.length).fill(null);
  if (period <= 0) return out;
  const buf: number[] = [];
  let ema: number | null = null;
  const k = 2 / (period + 1);
  for (let i = 0; i < values.length; i += 1) {
    const v = values[i];
    if (v == null) {
      buf.length = 0;
      ema = null;
      continue;
    }
    if (ema == null) {
      buf.push(v);
      if (buf.length === period) {
        ema = buf.reduce((a, b) => a + b, 0) / period;
        out[i] = ema;
      }
      continue;
    }
    ema = v * k + ema * (1 - k);
    out[i] = ema;
  }
  return out;
}

export type MacdPoint = {
  dif: number | null;
  dea: number | null;
  /** 柱状图 = 2×(DIF−DEA)；DIF 或 DEA 为空时为 null */
  macd: number | null;
};

export function macdSeries(closes: number[], fast = 12, slow = 26, signal = 9): MacdPoint[] {
  const fastEma = emaSeries(closes, fast);
  const slowEma = emaSeries(closes, slow);
  const dif: (number | null)[] = closes.map((_, i) => {
    const a = fastEma[i];
    const b = slowEma[i];
    if (a == null || b == null) return null;
    return a - b;
  });
  const dea = emaOfNullable(dif, signal);
  return closes.map((_, i) => {
    const d = dif[i];
    const e = dea[i];
    return {
      dif: d,
      dea: e,
      macd: d == null || e == null ? null : 2 * (d - e),
    };
  });
}

export type VisibleIndicators = {
  ma5: (number | null)[];
  ma10: (number | null)[];
  ma20: (number | null)[];
  dif: (number | null)[];
  dea: (number | null)[];
  macd: (number | null)[];
};

/**
 * 用「预热收盘价 + 可见收盘价」算指标，只返回与可见窗口等长的序列。
 * warmupCloses 在可见窗口之前，不得画进图、也不得当作可见 K 线。
 */
export function indicatorsForVisible(warmupCloses: number[], visibleCloses: number[]): VisibleIndicators {
  const closes = warmupCloses.concat(visibleCloses);
  const start = warmupCloses.length;
  const ma5 = smaSeries(closes, 5).slice(start);
  const ma10 = smaSeries(closes, 10).slice(start);
  const ma20 = smaSeries(closes, 20).slice(start);
  const macd = macdSeries(closes);
  return {
    ma5,
    ma10,
    ma20,
    dif: macd.slice(start).map((p) => p.dif),
    dea: macd.slice(start).map((p) => p.dea),
    macd: macd.slice(start).map((p) => p.macd),
  };
}

/** 从完整序列里切出可见窗口左侧最多 limit 根收盘价作预热（不含 visibleStart 本身）。 */
export function warmupClosesFrom(closes: number[], visibleStart: number, limit = INDICATOR_WARMUP_BARS): number[] {
  if (visibleStart <= 0) return [];
  const from = Math.max(0, visibleStart - limit);
  return closes.slice(from, visibleStart);
}

/** 仅含 [high, low, close] 的无日期预热元组，用于 KDJ 等需要高低价的指标预热。 */
export type HlcTuple = [number, number, number];

export type KdjPoint = {
  k: number | null;
  d: number | null;
  j: number | null;
};

export type VisibleKdj = {
  k: (number | null)[];
  d: (number | null)[];
  j: (number | null)[];
};

/** KDJ(9,3,3) 序列：前 n−1 根为 null，之后以 K0=50、D0=50 递推。 */
export function kdjSeries(hlc: HlcTuple[], n = 9, m1 = 3, m2 = 3): KdjPoint[] {
  const out: KdjPoint[] = Array.from({ length: hlc.length }, () => ({ k: null, d: null, j: null }));
  if (n <= 0 || m1 <= 0 || m2 <= 0 || hlc.length < n) return out;
  let prevK = 50;
  let prevD = 50;
  for (let i = n - 1; i < hlc.length; i += 1) {
    let highN = -Infinity;
    let lowN = Infinity;
    for (let j = i - n + 1; j <= i; j += 1) {
      const [h, l] = hlc[j];
      if (h > highN) highN = h;
      if (l < lowN) lowN = l;
    }
    const close = hlc[i][2];
    const span = highN - lowN;
    const rsv = Number.isFinite(span) && Number.isFinite(close) && span > 0 ? ((close - lowN) / span) * 100 : 50;
    const k = ((m1 - 1) * prevK + rsv) / m1;
    const d = ((m2 - 1) * prevD + k) / m2;
    const j = 3 * k - 2 * d;
    prevK = k;
    prevD = d;
    out[i] = { k, d, j };
  }
  return out;
}

/** 用「预热 HLC + 可见 K 线」算 KDJ，只返回与可见窗口等长的序列。 */
export function kdjForVisible(
  warmupHlc: HlcTuple[],
  visibleBars: Array<{ high: number; low: number; close: number }>,
  n = 9,
  m1 = 3,
  m2 = 3,
): VisibleKdj {
  const combined: HlcTuple[] = warmupHlc.concat(visibleBars.map((bar) => [bar.high, bar.low, bar.close]));
  const start = warmupHlc.length;
  const series = kdjSeries(combined, n, m1, m2).slice(start);
  return {
    k: series.map((p) => p.k),
    d: series.map((p) => p.d),
    j: series.map((p) => p.j),
  };
}

/** 从完整 K 线序列里切出可见窗口左侧最多 limit 根 [high, low, close] 作预热（不含 visibleStart 本身，也不带日期）。 */
export function warmupHlcFrom(
  bars: Array<{ high: number; low: number; close: number }>,
  visibleStart: number,
  limit = INDICATOR_WARMUP_BARS,
): HlcTuple[] {
  if (visibleStart <= 0) return [];
  const from = Math.max(0, visibleStart - limit);
  return bars.slice(from, visibleStart).map((bar) => [bar.high, bar.low, bar.close]);
}
