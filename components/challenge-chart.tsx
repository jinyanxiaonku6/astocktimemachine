"use client";

import { useEffect, useRef } from "react";
import {
  ColorType,
  CrosshairMode,
  createChart,
  type IChartApi,
  type ISeriesApi,
  type SeriesMarker,
  type Time,
  type UTCTimestamp,
} from "lightweight-charts";

export type ChallengeChartBar = { t: number; open: number; high: number; low: number; close: number; volume: number | null };
export type ChallengeMarker = { t: number; side: "buy" | "sell"; lots: number };

// 相对交易日偏移 t 映射成假时间戳：图表按根等距排布，只用它排序，标签另行格式化。
const BASE = 1_500_000_000;
const toTime = (t: number) => (BASE + t * 86_400) as UTCTimestamp;
const fromTime = (time: Time) => Math.round((Number(time) - BASE) / 86_400);

function label(t: number, dates?: Map<number, string>): string {
  const date = dates?.get(t);
  if (date) return date.slice(2);
  if (t === 0) return "开局日";
  return t > 0 ? `第${t}天` : `${t}天`;
}

export function ChallengeChart({
  bars,
  markers,
  dates,
}: {
  bars: ChallengeChartBar[];
  markers: ChallengeMarker[];
  /** 结算后才有：t -> 真实日期 */
  dates?: Map<number, string>;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const candlesRef = useRef<ISeriesApi<"Candlestick"> | null>(null);
  const volumeRef = useRef<ISeriesApi<"Histogram"> | null>(null);
  const datesRef = useRef(dates);
  datesRef.current = dates;

  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const chart = createChart(element, {
      autoSize: true,
      layout: {
        background: { type: ColorType.Solid, color: "#faf7f1" },
        textColor: "#6f675c",
        fontFamily: '"Kaiti SC","STKaiti","KaiTi","PingFang SC","Microsoft YaHei",serif',
        attributionLogo: false,
      },
      grid: { vertLines: { visible: false }, horzLines: { color: "#efe8dc" } },
      rightPriceScale: { borderColor: "#ddd4c4" },
      timeScale: {
        borderColor: "#ddd4c4",
        rightOffset: 3,
        tickMarkFormatter: (time: Time) => label(fromTime(time), datesRef.current),
      },
      localization: { timeFormatter: (time: Time) => label(fromTime(time), datesRef.current) },
      crosshair: { mode: CrosshairMode.Normal },
    });
    candlesRef.current = chart.addCandlestickSeries({
      upColor: "#b4332a",
      downColor: "#1d6b45",
      borderUpColor: "#b4332a",
      borderDownColor: "#1d6b45",
      wickUpColor: "#b4332a",
      wickDownColor: "#1d6b45",
    });
    volumeRef.current = chart.addHistogramSeries({ priceFormat: { type: "volume" }, priceScaleId: "volume" });
    volumeRef.current.priceScale().applyOptions({ scaleMargins: { top: 0.8, bottom: 0 } });
    chartRef.current = chart;
    return () => {
      chart.remove();
      chartRef.current = null;
    };
  }, []);

  useEffect(() => {
    const candles = candlesRef.current;
    const volume = volumeRef.current;
    if (!candles || !volume) return;
    candles.setData(bars.map((bar) => ({ time: toTime(bar.t), open: bar.open, high: bar.high, low: bar.low, close: bar.close })));
    volume.setData(
      bars.map((bar) => ({
        time: toTime(bar.t),
        value: bar.volume ?? 0,
        color: bar.close >= bar.open ? "rgba(180,51,42,0.35)" : "rgba(29,107,69,0.35)",
      })),
    );
    const shown = new Set(bars.map((bar) => bar.t));
    const grouped = new Map<string, ChallengeMarker>();
    for (const marker of markers) {
      if (!shown.has(marker.t)) continue;
      const key = `${marker.t}-${marker.side}`;
      const prev = grouped.get(key);
      grouped.set(key, prev ? { ...prev, lots: prev.lots + marker.lots } : { ...marker });
    }
    const list: SeriesMarker<Time>[] = [...grouped.values()]
      .sort((a, b) => a.t - b.t || (a.side === "buy" ? -1 : 1))
      .map((marker) => ({
        time: toTime(marker.t),
        position: marker.side === "buy" ? "belowBar" : "aboveBar",
        color: marker.side === "buy" ? "#b4332a" : "#1d6b45",
        shape: marker.side === "buy" ? "arrowUp" : "arrowDown",
        text: `${marker.side === "buy" ? "买" : "卖"}${marker.lots}手`,
      }));
    candles.setMarkers(list);
    // 结算后横轴换成真实日期：重新设一次格式化函数，让图表重画刻度
    chartRef.current?.applyOptions({
      timeScale: { tickMarkFormatter: (time: Time) => label(fromTime(time), dates) },
      localization: { timeFormatter: (time: Time) => label(fromTime(time), dates) },
    });
    chartRef.current?.timeScale().fitContent();
  }, [bars, markers, dates]);

  return <div ref={ref} className="h-[380px] w-full sm:h-[460px]" />;
}
