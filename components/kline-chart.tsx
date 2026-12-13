"use client";

import { Fragment, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  ColorType,
  CrosshairMode,
  LineStyle,
  createChart,
  type IChartApi,
  type IPriceLine,
  type ISeriesApi,
  type LineData,
  type LogicalRange,
  type MouseEventParams,
  type SeriesMarker,
  type Time,
  type UTCTimestamp,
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
import { indicatorsForVisible, kdjForVisible, type HlcTuple } from "@/lib/indicators";
import type { Bar } from "@/lib/types";
import { cn } from "@/lib/utils";

export type SubIndicator = "macd" | "kdj";

type HoverState = {
  bar: Bar;
  prevClose: number | null;
  x: number;
  y: number;
  ma5: number | null;
  ma10: number | null;
  ma20: number | null;
  dif: number | null;
  dea: number | null;
  macd: number | null;
  kdjK: number | null;
  kdjD: number | null;
  kdjJ: number | null;
};

type BarLookup = Map<
  string,
  {
    bar: Bar;
    prevClose: number | null;
    ma5: number | null;
    ma10: number | null;
    ma20: number | null;
    dif: number | null;
    dea: number | null;
    macd: number | null;
    kdjK: number | null;
    kdjD: number | null;
    kdjJ: number | null;
  }
>;

const SYNTHETIC_BASE = 1_500_000_000;

const MA5_COLOR = "#8a8175";
const MA10_COLOR = "#c47d2c";
const MA20_COLOR = "#2c4c7c";
const DIF_COLOR = "#8b5a2b";
const DEA_COLOR = "#2c4c7c";
const KDJ_K_COLOR = "#8b5a2b";
const KDJ_D_COLOR = "#2c4c7c";
const KDJ_J_COLOR = "#8f3d7a";

export type KlineMarker = {
  tradeDate: string;
  /** liq = 两融强平 */
  side: "buy" | "sell" | "liq";
  text: string;
};

function isIsoDate(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(value);
}

/** 真实日期用 YYYY-MM-DD；相对日用 t:-12 这种标记，图表内部换成等距时间戳，避免轴线露出真日期。 */
function toChartTime(tradeDate: string, index: number): Time {
  if (isIsoDate(tradeDate)) return tradeDate as Time;
  const match = /^t:(-?\d+)$/.exec(tradeDate);
  const t = match ? Number(match[1]) : index;
  return (SYNTHETIC_BASE + t * 86_400) as UTCTimestamp;
}

function timeKey(time: Time): string {
  if (typeof time === "string") return time;
  if (typeof time === "number") return `ts:${time}`;
  return timeToIso(time) ?? "";
}

function defaultDateLabel(bar: Bar): string {
  if (isIsoDate(bar.tradeDate)) return `${formatCnDate(bar.tradeDate)} ${formatWeekday(bar.tradeDate)}`;
  const match = /^t:(-?\d+)$/.exec(bar.tradeDate);
  if (!match) return bar.tradeDate;
  const t = Number(match[1]);
  if (t === 0) return "开局日";
  return t > 0 ? `第 ${t} 天` : `${t}天`;
}

function defaultTickLabel(bar: Bar): string {
  if (isIsoDate(bar.tradeDate)) return bar.tradeDate.slice(2);
  const match = /^t:(-?\d+)$/.exec(bar.tradeDate);
  if (!match) return bar.tradeDate;
  const t = Number(match[1]);
  if (t === 0) return "开局日";
  return t > 0 ? `第${t}天` : `${t}天`;
}

function usesSyntheticTime(bars: Bar[]): boolean {
  return bars.some((bar) => !isIsoDate(bar.tradeDate));
}

function linePoints(bars: Bar[], values: (number | null)[]): LineData[] {
  const points: LineData[] = [];
  for (let i = 0; i < bars.length; i += 1) {
    const value = values[i];
    if (value == null || !Number.isFinite(value)) continue;
    points.push({ time: toChartTime(bars[i].tradeDate, i), value });
  }
  return points;
}

function buildLookup(bars: Bar[], warmupCloses: number[], warmupHlc: HlcTuple[]): BarLookup {
  const closes = bars.map((bar) => bar.close);
  const ind = indicatorsForVisible(warmupCloses, closes);
  const kdj = kdjForVisible(warmupHlc, bars);
  const byKey: BarLookup = new Map();
  for (let index = 0; index < bars.length; index += 1) {
    const bar = bars[index];
    byKey.set(timeKey(toChartTime(bar.tradeDate, index)), {
      bar,
      prevClose: index > 0 ? bars[index - 1].close : null,
      ma5: ind.ma5[index],
      ma10: ind.ma10[index],
      ma20: ind.ma20[index],
      dif: ind.dif[index],
      dea: ind.dea[index],
      macd: ind.macd[index],
      kdjK: kdj.k[index],
      kdjD: kdj.d[index],
      kdjJ: kdj.j[index],
    });
  }
  return byKey;
}

export function KlineChart({
  bars,
  volumeKnown,
  onRequestJump,
  formatDate,
  formatTick,
  markers,
  initialVisibleBars,
  warmupCloses = [],
  warmupHlc = [],
  subIndicator = "macd",
  heightClassName,
}: {
  bars: Bar[];
  volumeKnown: boolean;
  onRequestJump?: (tradeDate: string) => void;
  formatDate?: (bar: Bar) => string;
  formatTick?: (bar: Bar) => string;
  markers?: KlineMarker[];
  /** 首次打开时从右侧露出的根数；不设则全部放下。历史变长时用这个避免把 120 根挤在一屏里。 */
  initialVisibleBars?: number;
  /** 可见窗口之前的收盘价，只用来算均线/MACD，不画进图。 */
  warmupCloses?: number[];
  /** 可见窗口之前的 [high, low, close]，只用来算 KDJ，不画进图。 */
  warmupHlc?: HlcTuple[];
  /** 底部副图指标：MACD 或 KDJ(9,3,3) */
  subIndicator?: SubIndicator;
  /** 可选自定义容器高度类（默认手机 460px / 桌面 540px） */
  heightClassName?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const tooltipRef = useRef<HTMLDivElement>(null);
  const onRequestJumpRef = useRef(onRequestJump);
  onRequestJumpRef.current = onRequestJump;
  const formatDateRef = useRef(formatDate);
  formatDateRef.current = formatDate;
  const formatTickRef = useRef(formatTick);
  formatTickRef.current = formatTick;
  const subIndicatorRef = useRef<SubIndicator>(subIndicator);
  subIndicatorRef.current = subIndicator;
  const [hover, setHover] = useState<HoverState | null>(null);

  const chartRef = useRef<IChartApi | null>(null);
  const candlesRef = useRef<ISeriesApi<"Candlestick"> | null>(null);
  const ma5Ref = useRef<ISeriesApi<"Line"> | null>(null);
  const ma10Ref = useRef<ISeriesApi<"Line"> | null>(null);
  const ma20Ref = useRef<ISeriesApi<"Line"> | null>(null);
  const volumeRef = useRef<ISeriesApi<"Histogram"> | null>(null);
  const macdHistRef = useRef<ISeriesApi<"Histogram"> | null>(null);
  const difRef = useRef<ISeriesApi<"Line"> | null>(null);
  const deaRef = useRef<ISeriesApi<"Line"> | null>(null);
  const kdjKRef = useRef<ISeriesApi<"Line"> | null>(null);
  const kdjDRef = useRef<ISeriesApi<"Line"> | null>(null);
  const kdjJRef = useRef<ISeriesApi<"Line"> | null>(null);
  const kdjLinesRef = useRef<IPriceLine[]>([]);
  const byDateRef = useRef<BarLookup>(new Map());
  const prevBarCountRef = useRef(0);
  const hasFittedRef = useRef(false);
  const initialVisibleRef = useRef(initialVisibleBars);
  initialVisibleRef.current = initialVisibleBars;
  const synthetic = usesSyntheticTime(bars);

  useEffect(() => {
    const element = ref.current;
    if (!element || bars.length === 0) return;

    const labelFor = (time: Time) => {
      const found = byDateRef.current.get(timeKey(time));
      if (!found) return "";
      return (formatTickRef.current ?? defaultTickLabel)(found.bar);
    };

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
      timeScale: {
        borderColor: "#ddd4c4",
        rightOffset: 2,
        ...(synthetic ? { tickMarkFormatter: labelFor } : {}),
      },
      ...(synthetic ? { localization: { timeFormatter: labelFor } } : {}),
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
    candles.priceScale().applyOptions({
      scaleMargins: { top: 0.02, bottom: volumeKnown ? 0.42 : 0.28 },
    });

    const ma5 = chart.addLineSeries({
      color: MA5_COLOR,
      lineWidth: 1,
      priceLineVisible: false,
      lastValueVisible: false,
      crosshairMarkerVisible: false,
    });
    const ma10 = chart.addLineSeries({
      color: MA10_COLOR,
      lineWidth: 1,
      priceLineVisible: false,
      lastValueVisible: false,
      crosshairMarkerVisible: false,
    });
    const ma20 = chart.addLineSeries({
      color: MA20_COLOR,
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
      volume.priceScale().applyOptions({ scaleMargins: { top: 0.62, bottom: 0.22 } });
    }

    const showMacd = subIndicatorRef.current === "macd";
    const subScaleMargins = { top: volumeKnown ? 0.82 : 0.76, bottom: 0 };

    const macdHist = chart.addHistogramSeries({
      priceScaleId: "macd",
      priceLineVisible: false,
      lastValueVisible: false,
      visible: showMacd,
      priceFormat: { type: "price", precision: 3, minMove: 0.001 },
    });
    macdHist.priceScale().applyOptions({
      scaleMargins: subScaleMargins,
      borderVisible: false,
    });
    const dif = chart.addLineSeries({
      color: DIF_COLOR,
      lineWidth: 1,
      priceScaleId: "macd",
      priceLineVisible: false,
      lastValueVisible: false,
      crosshairMarkerVisible: false,
      visible: showMacd,
    });
    const dea = chart.addLineSeries({
      color: DEA_COLOR,
      lineWidth: 1,
      priceScaleId: "macd",
      priceLineVisible: false,
      lastValueVisible: false,
      crosshairMarkerVisible: false,
      visible: showMacd,
    });

    const kdjK = chart.addLineSeries({
      color: KDJ_K_COLOR,
      lineWidth: 1,
      priceScaleId: "kdj",
      priceLineVisible: false,
      lastValueVisible: false,
      crosshairMarkerVisible: false,
      visible: !showMacd,
      priceFormat: { type: "price", precision: 1, minMove: 0.1 },
    });
    kdjK.priceScale().applyOptions({
      scaleMargins: subScaleMargins,
      borderVisible: false,
    });
    const kdjD = chart.addLineSeries({
      color: KDJ_D_COLOR,
      lineWidth: 1,
      priceScaleId: "kdj",
      priceLineVisible: false,
      lastValueVisible: false,
      crosshairMarkerVisible: false,
      visible: !showMacd,
      priceFormat: { type: "price", precision: 1, minMove: 0.1 },
    });
    const kdjJ = chart.addLineSeries({
      color: KDJ_J_COLOR,
      lineWidth: 1,
      priceScaleId: "kdj",
      priceLineVisible: false,
      lastValueVisible: false,
      crosshairMarkerVisible: false,
      visible: !showMacd,
      priceFormat: { type: "price", precision: 1, minMove: 0.1 },
    });

    const resolve = (param: MouseEventParams): HoverState | null => {
      if (param.time == null || param.point == null) return null;
      const found = byDateRef.current.get(timeKey(param.time));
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
    ma10Ref.current = ma10;
    ma20Ref.current = ma20;
    volumeRef.current = volume;
    macdHistRef.current = macdHist;
    difRef.current = dif;
    deaRef.current = dea;
    kdjKRef.current = kdjK;
    kdjDRef.current = kdjD;
    kdjJRef.current = kdjJ;
    kdjLinesRef.current = [];
    prevBarCountRef.current = 0;
    hasFittedRef.current = false;

    return () => {
      chart.unsubscribeCrosshairMove(onMove);
      chart.unsubscribeDblClick(onDblClick);
      chart.remove();
      chartRef.current = null;
      candlesRef.current = null;
      ma5Ref.current = null;
      ma10Ref.current = null;
      ma20Ref.current = null;
      volumeRef.current = null;
      macdHistRef.current = null;
      difRef.current = null;
      deaRef.current = null;
      kdjKRef.current = null;
      kdjDRef.current = null;
      kdjJRef.current = null;
      kdjLinesRef.current = [];
      prevBarCountRef.current = 0;
      hasFittedRef.current = false;
      setHover(null);
    };
    // bars are applied in the update effect; this effect only (re)creates the chart shell.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [volumeKnown, synthetic]);

  useEffect(() => {
    const macdHist = macdHistRef.current;
    const dif = difRef.current;
    const dea = deaRef.current;
    const kdjK = kdjKRef.current;
    const kdjD = kdjDRef.current;
    const kdjJ = kdjJRef.current;
    if (!macdHist || !dif || !dea || !kdjK || !kdjD || !kdjJ) return;
    const showMacd = subIndicator === "macd";
    macdHist.applyOptions({ visible: showMacd });
    dif.applyOptions({ visible: showMacd });
    dea.applyOptions({ visible: showMacd });
    kdjK.applyOptions({ visible: !showMacd });
    kdjD.applyOptions({ visible: !showMacd });
    kdjJ.applyOptions({ visible: !showMacd });
    for (const line of kdjLinesRef.current) {
      kdjK.removePriceLine(line);
    }
    kdjLinesRef.current = showMacd
      ? []
      : [20, 80].map((level) =>
          kdjK.createPriceLine({
            price: level,
            color: "rgba(111, 103, 92, 0.35)",
            lineWidth: 1,
            lineStyle: LineStyle.Dashed,
            axisLabelVisible: false,
            title: "",
          }),
        );
  }, [subIndicator, volumeKnown, synthetic]);

  useEffect(() => {
    const chart = chartRef.current;
    const candles = candlesRef.current;
    const ma5 = ma5Ref.current;
    const ma10 = ma10Ref.current;
    const ma20 = ma20Ref.current;
    const macdHist = macdHistRef.current;
    const dif = difRef.current;
    const dea = deaRef.current;
    const kdjK = kdjKRef.current;
    const kdjD = kdjDRef.current;
    const kdjJ = kdjJRef.current;
    if (!chart || !candles || !ma5 || !ma10 || !ma20 || !macdHist || !dif || !dea || !kdjK || !kdjD || !kdjJ || bars.length === 0) return;

    const timeScale = chart.timeScale();
    const previousCount = prevBarCountRef.current;
    const visible = previousCount > 0 && hasFittedRef.current ? timeScale.getVisibleLogicalRange() : null;

    const warmup = warmupCloses ?? [];
    const hlcWarmup = warmupHlc ?? [];
    byDateRef.current = buildLookup(bars, warmup, hlcWarmup);
    const ind = indicatorsForVisible(
      warmup,
      bars.map((bar) => bar.close),
    );
    const kdj = kdjForVisible(hlcWarmup, bars);

    candles.setData(
      bars.map((bar, index) => ({
        time: toChartTime(bar.tradeDate, index),
        open: bar.open,
        high: bar.high,
        low: bar.low,
        close: bar.close,
      })),
    );
    ma5.setData(linePoints(bars, ind.ma5));
    ma10.setData(linePoints(bars, ind.ma10));
    ma20.setData(linePoints(bars, ind.ma20));
    if (volumeRef.current) {
      volumeRef.current.setData(
        bars.map((bar, index) => ({
          time: toChartTime(bar.tradeDate, index),
          value: bar.volume ?? 0,
          color: bar.close >= bar.open ? "rgba(180,51,42,0.38)" : "rgba(29,107,69,0.38)",
        })),
      );
    }
    macdHist.setData(
      bars.flatMap((bar, index) => {
        const value = ind.macd[index];
        if (value == null || !Number.isFinite(value)) return [];
        return [
          {
            time: toChartTime(bar.tradeDate, index),
            value,
            color: value >= 0 ? "rgba(180,51,42,0.7)" : "rgba(29,107,69,0.7)",
          },
        ];
      }),
    );
    dif.setData(linePoints(bars, ind.dif));
    dea.setData(linePoints(bars, ind.dea));
    kdjK.setData(linePoints(bars, kdj.k));
    kdjD.setData(linePoints(bars, kdj.d));
    kdjJ.setData(linePoints(bars, kdj.j));

    const list: SeriesMarker<Time>[] = [];
    for (const marker of markers ?? []) {
      const index = bars.findIndex((bar) => bar.tradeDate === marker.tradeDate);
      if (index < 0) continue;
      list.push({
        time: toChartTime(marker.tradeDate, index),
        position: marker.side === "buy" ? "belowBar" : "aboveBar",
        color: marker.side === "buy" ? "#b4332a" : marker.side === "liq" ? "#1c1916" : "#1d6b45",
        shape: marker.side === "buy" ? "arrowUp" : marker.side === "liq" ? "square" : "arrowDown",
        text: marker.text,
      });
    }
    list.sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : 0));
    candles.setMarkers(list);

    restoreVisibleRange(timeScale, visible, previousCount, bars.length, initialVisibleRef.current);
    prevBarCountRef.current = bars.length;
    hasFittedRef.current = true;
  }, [bars, markers, warmupCloses, warmupHlc]);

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
    <div className={cn("relative w-full", heightClassName ?? "h-[460px] sm:h-[540px]")}>
      <div ref={ref} className="h-full w-full" />
      {hover && (
        <div
          ref={tooltipRef}
          className="pointer-events-none absolute z-10 min-w-[148px] rounded-md border border-border bg-card/95 px-2 py-1.5 shadow-sm sm:min-w-[168px] sm:px-2.5 sm:py-2"
          style={{ left: hover.x + 16, top: hover.y + 16 }}
        >
          <TooltipBody
            bar={hover.bar}
            prevClose={hover.prevClose}
            volumeKnown={volumeKnown}
            dateLabel={(formatDate ?? defaultDateLabel)(hover.bar)}
            subIndicator={subIndicator}
            ma5={hover.ma5}
            ma10={hover.ma10}
            ma20={hover.ma20}
            dif={hover.dif}
            dea={hover.dea}
            macd={hover.macd}
            kdjK={hover.kdjK}
            kdjD={hover.kdjD}
            kdjJ={hover.kdjJ}
          />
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
  initialVisibleBars?: number,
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
  if (initialVisibleBars && initialVisibleBars > 0 && nextCount > initialVisibleBars) {
    const to = nextCount - 1 + 2;
    timeScale.setVisibleLogicalRange({ from: to - initialVisibleBars, to });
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
  dateLabel,
  subIndicator,
  ma5,
  ma10,
  ma20,
  dif,
  dea,
  macd,
  kdjK,
  kdjD,
  kdjJ,
}: {
  bar: Bar;
  prevClose: number | null;
  volumeKnown: boolean;
  dateLabel: string;
  subIndicator: SubIndicator;
  ma5: number | null;
  ma10: number | null;
  ma20: number | null;
  dif: number | null;
  dea: number | null;
  macd: number | null;
  kdjK: number | null;
  kdjD: number | null;
  kdjJ: number | null;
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
  if (bar.totalMv != null) {
    rows.push({ label: "总市值", value: formatAmount(bar.totalMv) });
  }
  rows.push(
    { label: "MA5", value: ma5 == null ? "—" : formatNumber(ma5) },
    { label: "MA10", value: ma10 == null ? "—" : formatNumber(ma10) },
    { label: "MA20", value: ma20 == null ? "—" : formatNumber(ma20) },
  );
  if (subIndicator === "kdj") {
    rows.push(
      { label: "K", value: kdjK == null ? "—" : formatNumber(kdjK, 2) },
      { label: "D", value: kdjD == null ? "—" : formatNumber(kdjD, 2) },
      { label: "J", value: kdjJ == null ? "—" : formatNumber(kdjJ, 2) },
    );
  } else {
    rows.push(
      { label: "DIF", value: dif == null ? "—" : formatNumber(dif, 3) },
      { label: "DEA", value: dea == null ? "—" : formatNumber(dea, 3) },
      { label: "MACD", value: macd == null ? "—" : formatNumber(macd, 3), tone: macd },
    );
  }

  return (
    <>
      <p className="text-[11px] leading-4 text-foreground">{dateLabel}</p>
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
