"use client";

import { Fragment, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  ColorType,
  CrosshairMode,
  createChart,
  type IChartApi,
  type ISeriesApi,
  type LineData,
  type LogicalRange,
  type MouseEventParams,
  type Time,
} from "lightweight-charts";
import {
  formatAmount,
  formatCnDate,
  formatHands,
  formatNumber,
  formatPct,
  formatWeekday,
  toneClass,
} from "@/lib/format";
import type { Bar } from "@/lib/types";
import { cn } from "@/lib/utils";

type HoverState = {
  bar: Bar;
  prevClose: number | null;
  x: number;
  y: number;
};

type BarLookup = Map<string, { bar: Bar; prevClose: number | null }>;

function buildLookup(bars: Bar[]): BarLookup {
  const byDate: BarLookup = new Map();
  for (let index = 0; index < bars.length; index += 1) {
    byDate.set(bars[index].tradeDate, {
      bar: bars[index],
      prevClose: index > 0 ? bars[index - 1].close : null,
    });
  }
  return byDate;
}

export function KlineChart({
  bars,
  volumeKnown,
  onRequestJump,
}: {
  bars: Bar[];
  volumeKnown: boolean;
  onRequestJump?: (tradeDate: string) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const tooltipRef = useRef<HTMLDivElement>(null);
  const onRequestJumpRef = useRef(onRequestJump);
  onRequestJumpRef.current = onRequestJump;
  const [hover, setHover] = useState<HoverState | null>(null);

  const chartRef = useRef<IChartApi | null>(null);
  const candlesRef = useRef<ISeriesApi<"Candlestick"> | null>(null);
  const ma5Ref = useRef<ISeriesApi<"Line"> | null>(null);
  const ma20Ref = useRef<ISeriesApi<"Line"> | null>(null);
  const volumeRef = useRef<ISeriesApi<"Histogram"> | null>(null);
  const byDateRef = useRef<BarLookup>(new Map());
  const prevBarCountRef = useRef(0);
  const hasFittedRef = useRef(false);

  useEffect(() => {
    const element = ref.current;
    if (!element || bars.length === 0) return;

    const chart: IChartApi = createChart(element, {
      autoSize: true,
      layout: {
        background: { type: ColorType.Solid, color: "#faf7f1" },
        textColor: "#6f675c",
        fontFamily: '"PingFang SC","Microsoft YaHei","Noto Sans SC",sans-serif',
        attributionLogo: false,
      },
      grid: {
        vertLines: { color: "#efe8dc" },
        horzLines: { color: "#efe8dc" },
      },
      rightPriceScale: { borderColor: "#ddd4c4" },
      timeScale: { borderColor: "#ddd4c4", rightOffset: 2 },
      crosshair: { mode: CrosshairMode.Normal },
    });

    const candles = chart.addCandlestickSeries({
      upColor: "#b4332a",
      downColor: "#1d6b45",
      borderUpColor: "#b4332a",
      borderDownColor: "#1d6b45",
      wickUpColor: "#b4332a",
      wickDownColor: "#1d6b45",
    });
    const ma5 = chart.addLineSeries({
      color: "#8a8175",
      lineWidth: 1,
      priceLineVisible: false,
      lastValueVisible: false,
      crosshairMarkerVisible: false,
    });
    const ma20 = chart.addLineSeries({
      color: "#2c4c7c",
      lineWidth: 1,
      priceLineVisible: false,
      lastValueVisible: false,
      crosshairMarkerVisible: false,
    });

    let volume: ISeriesApi<"Histogram"> | null = null;
    if (volumeKnown) {
      volume = chart.addHistogramSeries({
        priceFormat: {
          type: "custom",
          minMove: 1,
          formatter: (shares: number) => {
            const hands = shares / 100;
            if (Math.abs(hands) >= 10000) return `${(hands / 10000).toFixed(1)}万手`;
            return `${Math.round(hands)}手`;
          },
        },
        priceScaleId: "volume",
      });
      volume.priceScale().applyOptions({ scaleMargins: { top: 0.78, bottom: 0 } });
    }

    const resolve = (param: MouseEventParams): HoverState | null => {
      if (param.time == null || param.point == null) return null;
      const date = timeToIso(param.time);
      if (!date) return null;
      const found = byDateRef.current.get(date);
      if (!found) return null;
      return { ...found, x: param.point.x, y: param.point.y };
    };

    const onMove = (param: MouseEventParams) => {
      setHover(resolve(param));
    };
    const onDblClick = (param: MouseEventParams) => {
      const next = resolve(param);
      if (next) onRequestJumpRef.current?.(next.bar.tradeDate);
    };

    chart.subscribeCrosshairMove(onMove);
    chart.subscribeDblClick(onDblClick);

    chartRef.current = chart;
    candlesRef.current = candles;
    ma5Ref.current = ma5;
    ma20Ref.current = ma20;
    volumeRef.current = volume;
    prevBarCountRef.current = 0;
    hasFittedRef.current = false;

    return () => {
      chart.unsubscribeCrosshairMove(onMove);
      chart.unsubscribeDblClick(onDblClick);
      chart.remove();
      chartRef.current = null;
      candlesRef.current = null;
      ma5Ref.current = null;
      ma20Ref.current = null;
      volumeRef.current = null;
      prevBarCountRef.current = 0;
      hasFittedRef.current = false;
      setHover(null);
    };
    // bars are applied in the update effect; this effect only (re)creates the chart shell.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [volumeKnown]);

  useEffect(() => {
    const chart = chartRef.current;
    const candles = candlesRef.current;
    const ma5 = ma5Ref.current;
    const ma20 = ma20Ref.current;
    if (!chart || !candles || !ma5 || !ma20 || bars.length === 0) return;

    const timeScale = chart.timeScale();
    const previousCount = prevBarCountRef.current;
    const visible = previousCount > 0 && hasFittedRef.current ? timeScale.getVisibleLogicalRange() : null;

    byDateRef.current = buildLookup(bars);
    candles.setData(
      bars.map((bar) => ({
        time: bar.tradeDate as Time,
        open: bar.open,
        high: bar.high,
        low: bar.low,
        close: bar.close,
      })),
    );
    ma5.setData(movingAverage(bars, 5));
    ma20.setData(movingAverage(bars, 20));
    if (volumeRef.current) {
      volumeRef.current.setData(
        bars.map((bar) => ({
          time: bar.tradeDate as Time,
          value: bar.volume ?? 0,
          color: bar.close >= bar.open ? "rgba(180,51,42,0.38)" : "rgba(29,107,69,0.38)",
        })),
      );
    }

    restoreVisibleRange(timeScale, visible, previousCount, bars.length);
    prevBarCountRef.current = bars.length;
    hasFittedRef.current = true;
  }, [bars]);

  useLayoutEffect(() => {
    const tooltip = tooltipRef.current;
    const container = ref.current;
    if (!tooltip || !container || !hover) return;
    const width = tooltip.offsetWidth;
    const height = tooltip.offsetHeight;
    const pad = 16;
    let left = hover.x + pad;
    let top = hover.y + pad;
    if (left + width > container.clientWidth - 8) left = hover.x - width - pad;
    if (top + height > container.clientHeight - 8) top = hover.y - height - pad;
    left = Math.max(8, Math.min(left, Math.max(8, container.clientWidth - width - 8)));
    top = Math.max(8, Math.min(top, Math.max(8, container.clientHeight - height - 8)));
    tooltip.style.left = `${left}px`;
    tooltip.style.top = `${top}px`;
  }, [hover]);

  return (
    <div className="relative h-[380px] w-full sm:h-[440px]">
      <div ref={ref} className="h-full w-full" />
      {hover && (
        <div
          ref={tooltipRef}
          className="pointer-events-none absolute z-10 min-w-[168px] rounded-md border border-border bg-card/95 px-2.5 py-2 shadow-sm"
          style={{ left: hover.x + 16, top: hover.y + 16 }}
        >
          <TooltipBody bar={hover.bar} prevClose={hover.prevClose} volumeKnown={volumeKnown} />
        </div>
      )}
    </div>
  );
}

function restoreVisibleRange(
  timeScale: IChartApi["timeScale"] extends () => infer T ? T : never,
  visible: LogicalRange | null,
  previousCount: number,
  nextCount: number,
) {
  if (visible && previousCount > 0) {
    const width = visible.to - visible.from;
    const wasFollowingRight = visible.to >= previousCount - 1 - 3;
    if (wasFollowingRight) {
      const to = nextCount - 1 + 2;
      timeScale.setVisibleLogicalRange({ from: to - width, to });
    } else {
      timeScale.setVisibleLogicalRange(visible);
    }
    return;
  }
  timeScale.fitContent();
}

function timeToIso(time: Time): string | null {
  if (typeof time === "string") return time.length >= 10 ? time.slice(0, 10) : time;
  if (typeof time === "number") {
    const date = new Date(time * 1000);
    if (Number.isNaN(date.getTime())) return null;
    return date.toISOString().slice(0, 10);
  }
  if (typeof time === "object" && time && "year" in time && "month" in time && "day" in time) {
    const month = String(time.month).padStart(2, "0");
    const day = String(time.day).padStart(2, "0");
    return `${time.year}-${month}-${day}`;
  }
  return null;
}

function formatSigned(value: number): string {
  const sign = value > 0 ? "+" : "";
  return `${sign}${formatNumber(value)}`;
}

function TooltipBody({
  bar,
  prevClose,
  volumeKnown,
}: {
  bar: Bar;
  prevClose: number | null;
  volumeKnown: boolean;
}) {
  const change = prevClose != null ? bar.close - prevClose : null;
  const pct = prevClose != null && prevClose !== 0 ? (bar.close - prevClose) / prevClose : null;
  const vsPrev = (value: number) => (prevClose == null ? undefined : value - prevClose);
  const rows: { label: string; value: string; tone?: number | null }[] = [
    { label: "开", value: formatNumber(bar.open), tone: vsPrev(bar.open) },
    { label: "高", value: formatNumber(bar.high), tone: vsPrev(bar.high) },
    { label: "低", value: formatNumber(bar.low), tone: vsPrev(bar.low) },
    { label: "收", value: formatNumber(bar.close), tone: change },
    { label: "涨跌额", value: change == null ? "—" : formatSigned(change), tone: change },
    { label: "涨跌幅", value: pct == null ? "—" : formatPct(pct), tone: pct },
  ];
  if (volumeKnown && bar.volume != null) {
    rows.push({ label: "成交量", value: formatHands(bar.volume) });
  }
  if (volumeKnown && bar.amount != null) {
    rows.push({ label: "成交额", value: formatAmount(bar.amount) });
  }

  return (
    <>
      <p className="text-[11px] leading-4 text-foreground">
        {formatCnDate(bar.tradeDate)} {formatWeekday(bar.tradeDate)}
      </p>
      <dl className="mt-1.5 grid grid-cols-[auto_1fr] gap-x-5 gap-y-0.5 text-xs leading-5">
        {rows.map((row) => (
          <Fragment key={row.label}>
            <dt className="text-muted-foreground">{row.label}</dt>
            <dd className={cn("text-right tabular-nums", row.tone !== undefined ? toneClass(row.tone) : "")}>
              {row.value}
            </dd>
          </Fragment>
        ))}
      </dl>
    </>
  );
}

function movingAverage(bars: Bar[], window: number): LineData[] {
  const points: LineData[] = [];
  let sum = 0;
  for (let index = 0; index < bars.length; index += 1) {
    sum += bars[index].close;
    if (index >= window) sum -= bars[index - window].close;
    if (index >= window - 1) {
      points.push({ time: bars[index].tradeDate as Time, value: sum / window });
    }
  }
  return points;
}
