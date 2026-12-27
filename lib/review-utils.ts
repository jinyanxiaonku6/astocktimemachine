import type { ReviewBar, ReviewCorporateAction } from "./review";

export type ReviewRangeStats = {
  startDate: string;
  endDate: string;
  startClose: number;
  endClose: number;
  pct: number | null;
  high: number;
  highDate: string;
  low: number;
  lowDate: string;
  maxDrawdown: number;
  peakDate: string;
  troughDate: string;
};

/**
 * 仅用于复盘页 `/review` 的乘法前复权计算（锚定区间最后一根真实收盘价，向早期平滑复权）。
 * 绝不写入数据库，不影响主页防穿越不复权口径。
 */
export function applyForwardAdjust(
  bars: ReviewBar[],
  actions: ReviewCorporateAction[] | undefined,
): ReviewBar[] {
  if (!bars.length || !actions?.length) return bars;
  // 按除权日从晚到早叠乘复权因子
  const sorted = [...actions].sort((a, b) => (a.exDate < b.exDate ? 1 : a.exDate > b.exDate ? -1 : 0));
  const out = bars.map((b) => ({ ...b }));
  for (const act of sorted) {
    // 找除权日前最近一根 K 线的未复权前收盘价（以当前累计前复权前的原始 bar 计算因子比例，等价于用当前 out[idx] 因为同一因子的比例不变）
    let prevIdx = -1;
    for (let i = out.length - 1; i >= 0; i -= 1) {
      if (out[i].tradeDate < act.exDate) {
        prevIdx = i;
        break;
      }
    }
    if (prevIdx < 0) continue;
    const rawPrev = bars[prevIdx].close;
    if (!(rawPrev > 0)) continue;
    const cashPerShare = (act.cashPer10 || 0) / 10;
    const shareDelta = ((act.bonusPer10 || 0) + (act.transferPer10 || 0) + (act.rightsPer10 || 0)) / 10;
    const rightsCash = ((act.rightsPer10 || 0) / 10) * (act.rightsPrice ?? 0);
    const exRef = (rawPrev - cashPerShare + rightsCash) / (1 + shareDelta);
    if (!(exRef > 0)) continue;
    const factor = exRef / rawPrev;
    if (!Number.isFinite(factor) || factor <= 0 || Math.abs(factor - 1) < 1e-9) continue;
    for (let i = 0; i <= prevIdx; i += 1) {
      out[i].open = Number((out[i].open * factor).toFixed(4));
      out[i].high = Number((out[i].high * factor).toFixed(4));
      out[i].low = Number((out[i].low * factor).toFixed(4));
      out[i].close = Number((out[i].close * factor).toFixed(4));
    }
  }
  return out;
}

/** 计算可见/当前区间内的涨跌幅、最高/最低价及最大回撤（收盘价口径）。 */
export function computeRangeStats(bars: ReviewBar[]): ReviewRangeStats | null {
  if (!bars.length) return null;
  const first = bars[0];
  const last = bars[bars.length - 1];
  let high = first.high;
  let highDate = first.tradeDate;
  let low = first.low;
  let lowDate = first.tradeDate;

  let runningPeak = first.close;
  let runningPeakDate = first.tradeDate;
  let maxDrawdown = 0;
  let peakDate = first.tradeDate;
  let troughDate = first.tradeDate;

  for (const b of bars) {
    if (b.high > high) {
      high = b.high;
      highDate = b.tradeDate;
    }
    if (b.low < low) {
      low = b.low;
      lowDate = b.tradeDate;
    }
    if (b.close > runningPeak) {
      runningPeak = b.close;
      runningPeakDate = b.tradeDate;
    } else if (runningPeak > 0) {
      const dd = (b.close - runningPeak) / runningPeak;
      if (dd < maxDrawdown) {
        maxDrawdown = dd;
        peakDate = runningPeakDate;
        troughDate = b.tradeDate;
      }
    }
  }

  const pct = first.close > 0 ? (last.close - first.close) / first.close : null;
  return {
    startDate: first.tradeDate,
    endDate: last.tradeDate,
    startClose: first.close,
    endClose: last.close,
    pct,
    high,
    highDate,
    low,
    lowDate,
    maxDrawdown,
    peakDate,
    troughDate,
  };
}

/** 格式化单条除权除息摘要，如「10派15元 送2转4」。 */
export function formatActionBrief(act: ReviewCorporateAction): string {
  const parts: string[] = [];
  if (act.cashPer10 > 0) parts.push(`派${trimNum(act.cashPer10)}元`);
  if (act.bonusPer10 > 0) parts.push(`送${trimNum(act.bonusPer10)}股`);
  if (act.transferPer10 > 0) parts.push(`转${trimNum(act.transferPer10)}股`);
  if (act.rightsPer10 > 0) {
    const price = act.rightsPrice != null ? `@${trimNum(act.rightsPrice)}元` : "";
    parts.push(`配${trimNum(act.rightsPer10)}股${price}`);
  }
  return parts.length ? `每10股${parts.join(" ")}` : "除权除息";
}

function trimNum(n: number): string {
  return Number(n.toFixed(3)).toString();
}

export type EventLayoutInput = {
  id: string;
  anchorX: number;
  width: number;
  height: number;
  manualDx?: number;
  manualDy?: number;
};

export type EventLayoutResult = {
  left: number;
  top: number;
};

/**
 * 严格保序 + 自动多层错落（stagger）的事件竖虚线标签排布算法：
 * 1. 按时间/锚点 anchorX 升序处理，绝不把晚日期标签推到早日期标签左侧；
 * 2. 若某事件带有用户手动拖拽偏移 manualDx/manualDy，优先尊重并在边界内夹紧；
 * 3. 自动布局优先尝试顶层（row 0），与同行已有标签重叠时依次下探到 row 1、row 2，
 *    既保持时间顺序清晰又避免盖住相邻事件框。
 */
export function layoutEventLabels(
  infos: EventLayoutInput[],
  plot: { left: number; right: number; topBase?: number; maxHeight?: number },
): Record<string, EventLayoutResult> {
  const gapX = 6;
  const gapY = 4;
  const topBase = plot.topBase ?? 4;
  const maxBottom = plot.maxHeight ?? 140;
  const out: Record<string, EventLayoutResult> = {};

  const clampX = (rawLeft: number, width: number) => {
    const maxLeft = Math.max(plot.left, plot.right - width);
    return Math.min(maxLeft, Math.max(plot.left, rawLeft));
  };

  // 每层已占用的右边界，保证同一层内严格从左到右不重叠、不倒序
  const rows: Array<{ top: number; height: number; right: number }> = [];
  const ordered = [...infos].sort((a, b) => a.anchorX - b.anchorX);

  for (const info of ordered) {
    const centered = clampX(info.anchorX - info.width / 2, info.width);

    if (info.manualDx != null || info.manualDy != null) {
      const left = clampX(centered + (info.manualDx ?? 0), info.width);
      const top = Math.max(2, Math.min(maxBottom - info.height, topBase + (info.manualDy ?? 0)));
      out[info.id] = { left, top };
      continue;
    }

    // 在保证不越界且不倒序的前提下，寻找能放下当前标签的最浅层
    let placedRow = -1;
    let chosenLeft = centered;
    for (let r = 0; r < rows.length; r += 1) {
      const row = rows[r];
      const minLeft = row.right + gapX;
      if (centered >= minLeft) {
        chosenLeft = centered;
        placedRow = r;
        break;
      }
      // 允许小幅向右微调（不超过 48px 且不超过右边界），避免轻微擦边就换行
      if (minLeft - centered <= 48 && minLeft + info.width <= plot.right) {
        chosenLeft = minLeft;
        placedRow = r;
        break;
      }
    }

    if (placedRow >= 0) {
      const row = rows[placedRow];
      row.right = chosenLeft + info.width;
      row.height = Math.max(row.height, info.height);
      out[info.id] = { left: chosenLeft, top: row.top };
    } else {
      const nextTop =
        rows.length === 0
          ? topBase
          : rows[rows.length - 1].top + rows[rows.length - 1].height + gapY;
      // 最多放 3 层，防止超出上半图区；再多时落在最后一层右接或居中
      if (nextTop + info.height <= maxBottom) {
        rows.push({ top: nextTop, height: info.height, right: centered + info.width });
        out[info.id] = { left: centered, top: nextTop };
      } else {
        const last = rows[rows.length - 1];
        const fallbackLeft = clampX(Math.max(centered, last.right + gapX), info.width);
        last.right = Math.max(last.right, fallbackLeft + info.width);
        out[info.id] = { left: fallbackLeft, top: last.top };
      }
    }
  }

  return out;
}

export type HistoricalMoment = {
  date: string;
  label: string;
  note: string;
};

/** 主页「历史时刻」快捷穿梭清单（按时间升序，均为真实交易日）。 */
export const HISTORICAL_MOMENTS: readonly HistoricalMoment[] = [
  { date: "2007-10-16", label: "6124 历史高点", note: "上证盘中触及 6124.04" },
  { date: "2008-10-28", label: "1664 危机见底", note: "金融危机熊市低点" },
  { date: "2015-06-12", label: "5178 杠杆见顶", note: "杠杆牛市冲顶拐点" },
  { date: "2016-01-04", label: "指数熔断首日", note: "两度触发熔断提前收市" },
  { date: "2020-02-03", label: "疫情节后开盘", note: "千股跌停后的黄金坑" },
  { date: "2021-02-18", label: "核心资产见顶", note: "白马抱团高点回落" },
  { date: "2024-09-24", label: "924 政策大涨", note: "金融组合拳放量启动" },
  { date: "2026-06-30", label: "2026 科技见顶", note: "科创50 阶段高点 2208" },
];

/** 构造主页 K 线「一键带入复盘页 /review」的链接。 */
export function buildReviewHref(input: {
  kind: "index" | "industry" | "stock";
  code: string;
  name: string;
  startDate?: string | null;
  endDate: string;
}): string {
  const params = new URLSearchParams();
  params.set("items", `${input.kind}:${input.code}`);
  if (input.startDate && /^\d{4}-\d{2}-\d{2}$/.test(input.startDate)) {
    params.set("start", input.startDate);
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(input.endDate)) {
    params.set("end", input.endDate);
  }
  params.set("title", `${input.name}复盘`);
  params.set("view", "panels");
  return `/review?${params.toString()}`;
}

