"use client";

import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ColorType,
  CrosshairMode,
  TickMarkType,
  createChart,
  type IChartApi,
  type ISeriesApi,
  type Logical,
  type MouseEventParams,
  type Time,
} from "lightweight-charts";
import type { ReviewBar, ReviewKind, ReviewSeries } from "@/lib/review";
import {
  applyForwardAdjust,
  computeRangeStats,
  formatActionBrief,
  layoutEventLabels,
  type EventLayoutResult,
} from "@/lib/review-utils";

export type ReviewPanelKey = string;

export type ArrowAnno = {
  id: string;
  type: "arrow";
  panelKey: ReviewPanelKey;
  tradeDate: string;
  text: string;
  anchor: "high" | "low" | "close";
  boxX: number;
  boxY: number;
};

export type EventLineAnno = {
  id: string;
  type: "eventLine";
  tradeDate: string;
  text: string;
  offsetX?: number;
  offsetY?: number;
};

export type ExtremumAnno = {
  id: string;
  type: "extremum";
  panelKey: ReviewPanelKey;
  tradeDate: string;
  text: string;
};

export type StageAnno = {
  id: string;
  type: "stage";
  startDate: string;
  endDate: string;
  text: string;
};

export type ReviewAnnotation = ArrowAnno | EventLineAnno | ExtremumAnno | StageAnno;

// 时间轴刻度：年初刻度写年份，月初刻度写年月，日刻度写月日，避免只显示孤立的日数。
// 可见区间超过约半年时，日刻度不再标注，避免在轴端出现单独的月日。
function formatTick(time: Time, tickType: TickMarkType, visibleBars = 0): string {
  let y: number, m: number, d: number;
  if (typeof time === "string") {
    const [ys, ms, ds] = time.split("-");
    y = Number(ys); m = Number(ms); d = Number(ds);
  } else if (typeof time === "number") {
    const dt = new Date(time * 1000);
    y = dt.getUTCFullYear(); m = dt.getUTCMonth() + 1; d = dt.getUTCDate();
  } else {
    y = time.year; m = time.month; d = time.day;
  }
  const mm = String(m).padStart(2, "0");
  const dd = String(d).padStart(2, "0");
  if (tickType === TickMarkType.Year) return String(y);
  if (tickType === TickMarkType.Month) return y + "-" + mm;
  if (visibleBars > 120) return "";
  return mm + "-" + dd;
}

function visibleBarsOf(holder: { chart?: IChartApi }): number {
  const r = holder.chart?.timeScale().getVisibleLogicalRange();
  return r ? r.to - r.from : 0;
}

export function panelKeyOf(kind: ReviewKind, code: string): ReviewPanelKey {
  return kind + ":" + code;
}

function levelLabel(series: ReviewSeries): string {
  if (series.kind === "industry") return "一级";
  if (series.kind === "sw2") return "二级";
  if (series.kind === "sw3") return "三级";
  return "";
}

export function axisTitle(series: ReviewSeries, priceAdjust: "none" | "qfq" = "none"): string {
  if (series.kind === "index") return series.name + "点位";
  if (series.kind === "stock") {
    return series.name + "（" + series.code + "）" + (priceAdjust === "qfq" ? "前复权" : "不复权收盘价");
  }
  const lv = levelLabel(series);
  return "申万" + series.name + "（" + lv + "）指数点位";
}

export function shortLabel(series: ReviewSeries): string {
  if (series.kind === "index" || series.kind === "stock") return series.name;
  const lv = levelLabel(series);
  return "申万" + series.name + "（" + lv + "）";
}

const LINE_COLORS = ["#b4332a", "#003778", "#1d6b45", "#c47d2c", "#6b3fa0", "#2c4c7c", "#8b5a2b", "#5F82AA"];

type Props = {
  seriesList: ReviewSeries[];
  annotations: ReviewAnnotation[];
  title: string;
  viewMode: "panels" | "overlay";
  priceAdjust?: "none" | "qfq";
  compactExport?: boolean;
  annotationMode: "select" | "arrow" | "eventLine" | "extremum" | "stage";
  activePanelKey: ReviewPanelKey | null;
  onActivePanelKey: (key: ReviewPanelKey | null) => void;
  onAddArrow: (panelKey: ReviewPanelKey, tradeDate: string, anchor: "high" | "low" | "close") => void;
  onAddEventLine: (tradeDate: string) => void;
  onAddExtremum: (panelKey: ReviewPanelKey, tradeDate: string, close: number) => void;
  onUpdateAnnotation: (id: string, patch: Partial<ReviewAnnotation>) => void;
  onDeleteAnnotation: (id: string) => void;
  exportRef?: React.RefObject<HTMLDivElement | null>;
};

type ChartSlot = {
  key: ReviewPanelKey;
  chart: IChartApi;
  candles?: ISeriesApi<"Candlestick">;
  container: HTMLDivElement;
  barsByDate: Map<string, ReviewBar>;
};

const UP = "#b4332a";
const DOWN = "#1d6b45";
const BLUE = "#003778";

function median(vals: number[]): number {
  if (!vals.length) return 0;
  const a = [...vals].sort((x, y) => x - y);
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}

function assignScales(seriesList: ReviewSeries[]): { left: ReviewSeries[]; right: ReviewSeries[] } {
  if (seriesList.length <= 1) return { left: seriesList, right: [] };
  const meds = seriesList.map((s) => ({
    s,
    m: median(s.bars.map((b) => b.close).filter((v) => v > 0)),
  }));
  const positive = meds.filter((x) => x.m > 0);
  if (!positive.length) return { left: seriesList, right: [] };
  const base = Math.max(...positive.map((x) => x.m));
  const left: ReviewSeries[] = [];
  const right: ReviewSeries[] = [];
  for (const item of meds) {
    const ratio = base / Math.max(item.m, 1e-9);
    if (ratio >= 5) right.push(item.s);
    else left.push(item.s);
  }
  if (!left.length) return { left: right, right: [] };
  return { left, right };
}

/** 中文楷体（无楷体时回退 Noto Serif CJK SC），英文与数字 Arial */
const REVIEW_FONT =
  'Arial, "Kaiti SC", "STKaiti", "KaiTi", "楷体", "Noto Serif CJK SC", serif';

/** 图内一块面板（分栏的一栏，或同图的整张图）的像素几何，坐标相对图表容器左上角 */
type PlotGeom = {
  left: number;
  right: number;
  width: number;
  height: number;
  dates: string[];
  xs: Array<number | null>;
};

type LabelRect = { left: number; top: number; width: number; height: number };

function dayNumber(iso: string): number {
  const y = Number(iso.slice(0, 4));
  const m = Number(iso.slice(5, 7));
  const d = Number(iso.slice(8, 10));
  return Date.UTC(y, (m || 1) - 1, d || 1) / 86400000;
}

/** 日期在升序交易日数组中的最近下标；早于首日取 0，晚于末日取末位 */
function nearestIndex(dates: string[], target: string): number | null {
  if (!dates.length) return null;
  if (target <= dates[0]) return 0;
  if (target >= dates[dates.length - 1]) return dates.length - 1;
  let lo = 0;
  let hi = dates.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (dates[mid] === target) return mid;
    if (dates[mid] < target) lo = mid + 1;
    else hi = mid - 1;
  }
  // hi < target < lo
  const dBefore = dayNumber(target) - dayNumber(dates[hi]);
  const dAfter = dayNumber(dates[lo]) - dayNumber(target);
  return dBefore <= dAfter ? hi : lo;
}

/** 非交易日吸附到最近交易日后取横坐标；结果限制在绘图区内 */
function xForDate(geom: PlotGeom, date: string): number | null {
  const idx = nearestIndex(geom.dates, date);
  if (idx == null) return null;
  const x = geom.xs[idx];
  if (x == null || !Number.isFinite(x)) return null;
  return Math.min(geom.right, Math.max(geom.left, x));
}

function barSpacingOf(geom: PlotGeom): number {
  const xs = geom.xs.filter((x): x is number => x != null && Number.isFinite(x));
  if (xs.length < 2) return 0;
  return Math.abs(xs[xs.length - 1] - xs[0]) / (xs.length - 1);
}

/**
 * 从图表读取几何：横坐标 = 左价格轴宽度 + timeScale 坐标。
 * 分栏隐藏左轴（宽度 0），同图显示左轴。
 */
function readPlotGeom(chart: IChartApi, container: HTMLDivElement, dates: string[]): PlotGeom {
  let left = 0;
  let plotW = container.clientWidth;
  const xs: Array<number | null> = [];
  try {
    left = chart.priceScale("left").width() || 0;
    plotW = chart.timeScale().width() || container.clientWidth - left;
    const ts = chart.timeScale();
    for (let i = 0; i < dates.length; i++) {
      const c = ts.logicalToCoordinate(i as Logical);
      xs.push(c == null ? null : c + left);
    }
  } catch {
    /* chart removed */
  }
  return {
    left,
    right: left + plotW,
    width: container.clientWidth,
    height: container.clientHeight,
    dates,
    xs,
  };
}

function unionDates(seriesList: ReviewSeries[]): string[] {
  const set = new Set<string>();
  for (const s of seriesList) for (const b of s.bars) set.add(b.tradeDate);
  return [...set].sort();
}

function rectsOverlap(a: LabelRect, b: LabelRect, gap: number): boolean {
  return (
    a.left < b.left + b.width + gap &&
    b.left < a.left + a.width + gap &&
    a.top < b.top + b.height + gap &&
    b.top < a.top + a.height + gap
  );
}

function clampRect(r: LabelRect, bounds: LabelRect): LabelRect {
  const maxLeft = Math.max(bounds.left, bounds.left + bounds.width - r.width);
  const maxTop = Math.max(bounds.top, bounds.top + bounds.height - r.height);
  return {
    ...r,
    left: Math.min(Math.max(bounds.left, r.left), maxLeft),
    top: Math.min(Math.max(bounds.top, r.top), maxTop),
  };
}

/**
 * 渲染时的箭头文字框避让：事件标签固定在图顶一行，箭头框若与事件标签或其他箭头框重叠，
 * 则向下、向右或向左平移到最近的空位，并保持在面板内。
 */
function pointInRect(x: number, y: number, r: LabelRect, pad: number): boolean {
  return x > r.left - pad && x < r.left + r.width + pad && y > r.top - pad && y < r.top + r.height + pad;
}

function formatStatPct(v: number | null): string {
  if (v == null || !Number.isFinite(v)) return "—";
  const p = v * 100;
  return (p > 0 ? "+" : "") + p.toFixed(1) + "%";
}

function formatStatPrice(v: number): string {
  if (!Number.isFinite(v)) return "—";
  return v >= 1000 ? v.toFixed(0) : v.toFixed(2);
}

function displayBarsOf(series: ReviewSeries, priceAdjust: "none" | "qfq"): ReviewBar[] {
  if (series.kind === "stock" && priceAdjust === "qfq") {
    return applyForwardAdjust(series.bars, series.actions);
  }
  return series.bars;
}

function resolveArrowRects(
  arrows: Array<{ id: string; rect: LabelRect; targetX: number; targetY: number }>,
  fixed: LabelRect[],
  bounds: LabelRect,
  lockedIds?: Set<string>,
): Record<string, LabelRect> {
  const gap = 4;
  const placed: LabelRect[] = [...fixed];
  const out: Record<string, LabelRect> = {};
  const hits = (r: LabelRect) => placed.some((p) => rectsOverlap(r, p, gap));
  const ordered = [...arrows].sort((a, b) => a.rect.top - b.rect.top || a.rect.left - b.rect.left);
  for (const item of ordered) {
    const base = clampRect(item.rect, bounds);
    // 箭头线（文字框中心到数据点）穿过事件标签时，同样需要挪开文字框
    const lineBlocked = (r: LabelRect) => {
      // 文字框盖住自己所指的数据点时，箭头线长度为零
      return pointInRect(item.targetX, item.targetY, r, 10);
    };
    if (lockedIds?.has(item.id) || (!hits(base) && !lineBlocked(base))) {
      placed.push(base);
      out[item.id] = base;
      continue;
    }
    const candidates: LabelRect[] = [];
    for (const p of placed) {
      candidates.push({ ...base, top: p.top + p.height + gap });
      candidates.push({ ...base, left: p.left + p.width + gap });
      candidates.push({ ...base, left: p.left - base.width - gap });
      candidates.push({ ...base, top: p.top - base.height - gap });
    }
    let best: LabelRect | null = null;
    let bestCost = Infinity;
    const consider = (c: LabelRect) => {
      const cc = clampRect(c, bounds);
      if (hits(cc)) return;
      // 同等距离时优先向下；箭头线穿过事件标签的位置加大代价
      const cost =
        Math.abs(cc.left - base.left) +
        Math.abs(cc.top - base.top) +
        (cc.top < base.top ? 6 : 0) +
        (lineBlocked(cc) ? 400 : 0);
      if (cost < bestCost) {
        bestCost = cost;
        best = cc;
      }
    };
    for (const c of candidates) consider(c);
    if (!best) {
      for (let t = bounds.top; t <= bounds.top + bounds.height - base.height && !best; t += 6) {
        consider({ ...base, top: t });
      }
    }
    if (!best || lineBlocked(best) || hits(best)) {
      const grid: LabelRect[] = [];
      for (let t = bounds.top; t <= bounds.top + bounds.height - base.height; t += 8) {
        for (let l = bounds.left; l <= bounds.left + bounds.width - base.width; l += 8) {
          grid.push({ ...base, left: l, top: t });
        }
      }
      for (const c of grid) consider(c);
    }
    const chosen: LabelRect = best ?? base;
    placed.push(chosen);
    out[item.id] = chosen;
  }
  return out;
}

/** 从文字框边缘指向数据点的线段起点 */
function edgePoint(box: LabelRect, tx: number, ty: number): { x: number; y: number } {
  const cx = box.left + box.width / 2;
  const cy = box.top + box.height / 2;
  const dx = tx - cx;
  const dy = ty - cy;
  if (dx === 0 && dy === 0) return { x: cx, y: cy };
  const sx = dx !== 0 ? box.width / 2 / Math.abs(dx) : Infinity;
  const sy = dy !== 0 ? box.height / 2 / Math.abs(dy) : Infinity;
  const s = Math.min(sx, sy, 1);
  return { x: cx + dx * s, y: cy + dy * s };
}

function sameRects(a: Record<string, LabelRect>, b: Record<string, LabelRect>): boolean {
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  for (const k of ka) {
    const ra = a[k];
    const rb = b[k];
    if (!rb) return false;
    if (
      Math.abs(ra.left - rb.left) > 0.5 ||
      Math.abs(ra.top - rb.top) > 0.5 ||
      Math.abs(ra.width - rb.width) > 0.5 ||
      Math.abs(ra.height - rb.height) > 0.5
    ) {
      return false;
    }
  }
  return true;
}

export function ReviewChart(props: Props) {
  if (props.viewMode === "overlay") return <OverlayChart {...props} />;
  return <PanelsChart {...props} />;
}


function PanelsChart({
  seriesList,
  annotations,
  title,
  priceAdjust = "none",
  compactExport = false,
  annotationMode,
  activePanelKey,
  onActivePanelKey,
  onAddArrow,
  onAddEventLine,
  onAddExtremum,
  onUpdateAnnotation,
  onDeleteAnnotation,
  exportRef,
}: Props) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const panelRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const slotsRef = useRef<ChartSlot[]>([]);
  const syncingRef = useRef(false);
  const [geoms, setGeoms] = useState<Record<string, PlotGeom>>({});
  const panelHeight = compactExport ? (seriesList.length >= 2 ? 205 : 320) : 280;

  useLayoutEffect(() => {
    const slots: ChartSlot[] = [];
    const cleanups: Array<() => void> = [];

    for (let sIdx = 0; sIdx < seriesList.length; sIdx += 1) {
      const series = seriesList[sIdx];
      const key = panelKeyOf(series.kind, series.code);
      const el = panelRefs.current[key];
      if (!el) continue;

      const tickHolder: { chart?: IChartApi } = {};

      const chart = createChart(el, {
        layout: {
          attributionLogo: false,
          background: { type: ColorType.Solid, color: "#ffffff" },
          textColor: "#404040",
          fontSize: 11,
          fontFamily: REVIEW_FONT,
        },
        grid: {
          vertLines: { visible: false },
          horzLines: { color: "#eee7db", style: 0, visible: true },
        },
        rightPriceScale: {
          borderVisible: false,
          scaleMargins: { top: sIdx === 0 ? 0.25 : 0.21, bottom: 0.08 },
        },
        leftPriceScale: { visible: false },
        timeScale: {
          borderVisible: false,
          timeVisible: false,
          tickMarkFormatter: (t: Time, ty: TickMarkType) => formatTick(t, ty, visibleBarsOf(tickHolder)),
          rightOffset: 2,
          fixLeftEdge: true,
          fixRightEdge: true,
        },
        crosshair: { mode: CrosshairMode.Normal },
        handleScroll: { vertTouchDrag: false },
        width: el.clientWidth || 800,
        height: el.clientHeight || panelHeight,
      });
      tickHolder.chart = chart;

      const candles = chart.addCandlestickSeries({
        upColor: UP,
        downColor: DOWN,
        borderUpColor: UP,
        borderDownColor: DOWN,
        wickUpColor: UP,
        wickDownColor: DOWN,
        priceLineVisible: false,
        lastValueVisible: false,
      });

      const bars = displayBarsOf(series, priceAdjust);
      const barsByDate = new Map(bars.map((b) => [b.tradeDate, b]));
      candles.setData(
        bars.map((b) => ({
          time: b.tradeDate as Time,
          open: b.open,
          high: b.high,
          low: b.low,
          close: b.close,
        })),
      );
      if (series.kind === "stock" && series.actions?.length) {
        const markers = series.actions
          .filter((a) => barsByDate.has(a.exDate))
          .map((a) => ({
            time: a.exDate as Time,
            position: "belowBar" as const,
            color: "#c47d2c",
            shape: "circle" as const,
            text: "权",
          }));
        if (markers.length) candles.setMarkers(markers);
      }
      chart.timeScale().fitContent();

      const slot: ChartSlot = { key, chart, candles, container: el, barsByDate };
      slots.push(slot);

      const onClick = (param: MouseEventParams) => {
        onActivePanelKey(key);
        if (!param.time || typeof param.time !== "string") return;
        const tradeDate = param.time;
        const bar = barsByDate.get(tradeDate);
        if (!bar) return;
        if (annotationMode === "arrow") onAddArrow(key, tradeDate, "high");
        else if (annotationMode === "eventLine") onAddEventLine(tradeDate);
        else if (annotationMode === "extremum") onAddExtremum(key, tradeDate, bar.close);
      };
      chart.subscribeClick(onClick);
      cleanups.push(() => chart.unsubscribeClick(onClick));

      const onRange = () => {
        if (syncingRef.current) return;
        const range = chart.timeScale().getVisibleRange();
        if (!range) return;
        syncingRef.current = true;
        for (const other of slotsRef.current) {
          if (other.key === key) continue;
          try { other.chart.timeScale().setVisibleRange(range); } catch {}
        }
        syncingRef.current = false;
        publishGeoms();
      };
      chart.timeScale().subscribeVisibleTimeRangeChange(onRange);
      cleanups.push(() => chart.timeScale().unsubscribeVisibleTimeRangeChange(onRange));
    }

    slotsRef.current = slots;

    function publishGeoms() {
      const next: Record<string, PlotGeom> = {};
      for (const slot of slotsRef.current) {
        const dates = [...slot.barsByDate.keys()].sort();
        next[slot.key] = readPlotGeom(slot.chart, slot.container, dates);
      }
      setGeoms(next);
    }
    publishGeoms();
    const raf = requestAnimationFrame(publishGeoms);

    const ro = new ResizeObserver(() => {
      for (const slot of slotsRef.current) {
        const w = slot.container.clientWidth;
        const h = slot.container.clientHeight;
        slot.chart.applyOptions({ width: w, height: h });
      }
      publishGeoms();
    });
    for (const slot of slots) ro.observe(slot.container);

    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      for (const fn of cleanups) fn();
      for (const slot of slots) slot.chart.remove();
      slotsRef.current = [];
    };
  }, [seriesList, priceAdjust, panelHeight, annotationMode, onActivePanelKey, onAddArrow, onAddEventLine, onAddExtremum]);

  const priceY = (panelKey: string, tradeDate: string, anchor: "high" | "low" | "close"): number | null => {
    const slot = slotsRef.current.find((s) => s.key === panelKey);
    if (!slot?.candles) return null;
    let bar = slot.barsByDate.get(tradeDate);
    if (!bar) {
      const dates = [...slot.barsByDate.keys()].sort();
      const idx = nearestIndex(dates, tradeDate);
      if (idx == null) return null;
      bar = slot.barsByDate.get(dates[idx]);
    }
    if (!bar) return null;
    const price = anchor === "high" ? bar.high : anchor === "low" ? bar.low : bar.close;
    try {
      const y = slot.candles.priceToCoordinate(price);
      return y == null ? null : y;
    } catch {
      return null;
    }
  };

  const stages = annotations.filter((a): a is StageAnno => a.type === "stage");
  const eventLines = annotations.filter((a): a is EventLineAnno => a.type === "eventLine");

  return (
    <div
      ref={exportRef ?? wrapRef}
      className="rounded-md border border-[#e6ddd0] bg-white p-3"
      style={{ fontFamily: REVIEW_FONT }}
    >
      <h2 className="mb-2 px-1 text-center text-[15px] font-semibold tracking-wide text-[#1c1916]">
        {title || "复盘图"}
      </h2>
      <div className="flex flex-col gap-0">
        {seriesList.map((series, idx) => {
          const key = panelKeyOf(series.kind, series.code);
          const arrows = annotations.filter((a): a is ArrowAnno => a.type === "arrow" && a.panelKey === key);
          const extrema = annotations.filter((a): a is ExtremumAnno => a.type === "extremum" && a.panelKey === key);
          const geom = geoms[key] ?? null;
          const arrowItems: OverlayArrowItem[] = [];
          const extremaItems: OverlayExtremumItem[] = [];
          if (geom) {
            for (const ar of arrows) {
              const x = xForDate(geom, ar.tradeDate);
              const y = priceY(key, ar.tradeDate, ar.anchor);
              if (x == null || y == null) continue;
              arrowItems.push({
                id: ar.id,
                targetX: x,
                targetY: y,
                baseLeft: ar.boxX * geom.width,
                baseTop: ar.boxY * geom.height,
                text: ar.text,
              });
            }
            for (const ex of extrema) {
              const x = xForDate(geom, ex.tradeDate);
              const y = priceY(key, ex.tradeDate, "close");
              if (x == null || y == null) continue;
              extremaItems.push({ id: ex.id, x, y, text: ex.text });
            }
          }
          const displayBars = displayBarsOf(series, priceAdjust);
          const stats = computeRangeStats(displayBars);
          const actionsInBars =
            series.kind === "stock" && series.actions?.length
              ? series.actions.filter((a) => displayBars.some((b) => b.tradeDate === a.exDate))
              : [];
          const actionsTooltip = actionsInBars
            .map((a) => `${a.exDate} ${formatActionBrief(a)}`)
            .join("\n");
          return (
            <div
              key={key}
              className={
                "relative border-t border-[#eee7db] pt-1 first:border-t-0" +
                (activePanelKey === key ? " ring-1 ring-[#5F82AA]" : "")
              }
            >
              <StageBandRow geom={geom} stages={stages} onUpdate={onUpdateAnnotation} onDelete={onDeleteAnnotation} />
              <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-0.5 px-2 pb-0.5 pt-1 text-[11px] leading-4 text-[#404040]">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-medium text-[#1c1916]">{axisTitle(series, priceAdjust)}</span>
                  {actionsInBars.length > 0 && (
                    <span
                      className="rounded border border-[#d8b47c] bg-[#fdf6ea] px-1 py-0 text-[10px] text-[#8c5210]"
                      title={actionsTooltip}
                    >
                      含 {actionsInBars.length} 次除权
                    </span>
                  )}
                </div>
                {stats && (
                  <div className="flex flex-wrap items-center gap-x-2.5 tabular-nums text-[11px] text-[#5c574f]">
                    <span>
                      区间{" "}
                      <strong
                        className={
                          stats.pct == null
                            ? "font-medium"
                            : stats.pct >= 0
                              ? "font-semibold text-[#b4332a]"
                              : "font-semibold text-[#1d6b45]"
                        }
                      >
                        {formatStatPct(stats.pct)}
                      </strong>
                    </span>
                    <span>高 {formatStatPrice(stats.high)}</span>
                    <span>低 {formatStatPrice(stats.low)}</span>
                    <span>
                      最大回撤{" "}
                      <strong className="font-medium text-[#1d6b45]">
                        {formatStatPct(stats.maxDrawdown)}
                      </strong>
                    </span>
                  </div>
                )}
              </div>
              <div className="relative pt-1">
                <div
                  ref={(el: HTMLDivElement | null) => {
                    panelRefs.current[key] = el;
                  }}
                  style={{ height: panelHeight }}
                  className="w-full"
                />
                {geom && (
                  <ChartAnnotationOverlay
                    geom={geom}
                    eventLines={eventLines}
                    arrows={arrowItems}
                    extrema={extremaItems}
                    stageBoundaries={stageBoundaryXs(geom, stages)}
                    showEventLabels={idx === 0}
                    onUpdate={onUpdateAnnotation}
                    onDelete={onDeleteAnnotation}
                  />
                )}
              </div>
            </div>
          );
        })}
      </div>
      {seriesList.length === 0 && (
        <p className="py-16 text-center text-sm text-muted-foreground">从左侧选择指数、行业或个股加入图中。</p>
      )}
    </div>
  );
}

function OverlayChart({
  seriesList,
  annotations,
  title,
  priceAdjust = "none",
  compactExport = false,
  annotationMode,
  onAddEventLine,
  onUpdateAnnotation,
  onDeleteAnnotation,
  exportRef,
}: Props) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const lineSeriesRef = useRef<Map<string, ISeriesApi<"Line">>>(new Map());
  const [geom, setGeom] = useState<PlotGeom | null>(null);
  const overlayHeight = compactExport ? 330 : 420;
  const scales = assignScales(seriesList);
  const left = scales.left;
  const right = scales.right;

  useLayoutEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    const colorMap = new Map<string, string>();
    seriesList.forEach((s, i) => colorMap.set(panelKeyOf(s.kind, s.code), LINE_COLORS[i % LINE_COLORS.length]));

    const tickHolder: { chart?: IChartApi } = {};

    const chart = createChart(el, {
      layout: {
        attributionLogo: false,
        background: { type: ColorType.Solid, color: "#ffffff" },
        textColor: "#404040",
        fontSize: 11,
        fontFamily: REVIEW_FONT,
      },
      grid: {
        vertLines: { visible: false },
        horzLines: { color: "#eee7db", style: 0, visible: true },
      },
      rightPriceScale: {
        visible: right.length > 0,
        borderVisible: false,
        scaleMargins: { top: 0.22, bottom: 0.08 },
      },
      leftPriceScale: {
        visible: true,
        borderVisible: false,
        scaleMargins: { top: 0.22, bottom: 0.08 },
      },
      timeScale: {
        borderVisible: false,
        timeVisible: false,
        tickMarkFormatter: (t: Time, ty: TickMarkType) => formatTick(t, ty, visibleBarsOf(tickHolder)),
        rightOffset: 2,
        fixLeftEdge: true,
        fixRightEdge: true,
      },
      crosshair: { mode: CrosshairMode.Normal },
      width: el.clientWidth || 800,
      height: el.clientHeight || overlayHeight,
    });
    tickHolder.chart = chart;

    const lineSeries = new Map<string, ISeriesApi<"Line">>();
    for (const series of left) {
      const key = panelKeyOf(series.kind, series.code);
      const line = chart.addLineSeries({
        color: colorMap.get(key) || UP,
        lineWidth: 2,
        priceScaleId: "left",
        priceLineVisible: false,
        lastValueVisible: false,
      });
      line.setData(displayBarsOf(series, priceAdjust).map((b) => ({ time: b.tradeDate as Time, value: b.close })));
      lineSeries.set(key, line);
    }
    for (const series of right) {
      const key = panelKeyOf(series.kind, series.code);
      const line = chart.addLineSeries({
        color: colorMap.get(key) || BLUE,
        lineWidth: 2,
        priceScaleId: "right",
        priceLineVisible: false,
        lastValueVisible: false,
      });
      line.setData(displayBarsOf(series, priceAdjust).map((b) => ({ time: b.tradeDate as Time, value: b.close })));
      lineSeries.set(key, line);
    }
    lineSeriesRef.current = lineSeries;

    chart.timeScale().fitContent();

    const dates = unionDates(seriesList);
    const host = el;
    function publishGeom() {
      if (!chartRef.current) return;
      setGeom(readPlotGeom(chartRef.current, host, dates));
    }

    const onClick = (param: MouseEventParams) => {
      if (!param.time || typeof param.time !== "string") return;
      if (annotationMode === "eventLine") onAddEventLine(param.time);
    };
    chart.subscribeClick(onClick);
    chart.timeScale().subscribeVisibleTimeRangeChange(() => publishGeom());

    chartRef.current = chart;
    publishGeom();
    const raf = requestAnimationFrame(publishGeom);

    const ro = new ResizeObserver(() => {
      chart.applyOptions({ width: el.clientWidth, height: el.clientHeight });
      publishGeom();
    });
    ro.observe(el);

    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      chart.unsubscribeClick(onClick);
      chart.remove();
      chartRef.current = null;
      lineSeriesRef.current = new Map();
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seriesList, priceAdjust, overlayHeight, annotationMode, onAddEventLine]);

  const eventLines = annotations.filter((a): a is EventLineAnno => a.type === "eventLine");
  const stages = annotations.filter((a): a is StageAnno => a.type === "stage");
  const arrows = annotations.filter((a): a is ArrowAnno => a.type === "arrow");
  const extrema = annotations.filter((a): a is ExtremumAnno => a.type === "extremum");

  const priceYFor = (panelKey: string, tradeDate: string, anchor: "high" | "low" | "close"): number | null => {
    const line = lineSeriesRef.current.get(panelKey);
    const series = seriesList.find((x) => panelKeyOf(x.kind, x.code) === panelKey);
    if (!line || !series || !series.bars.length) return null;
    const dates = series.bars.map((b) => b.tradeDate);
    const idx = nearestIndex(dates, tradeDate);
    if (idx == null) return null;
    const bar = series.bars[idx];
    const price = anchor === "high" ? bar.high : anchor === "low" ? bar.low : bar.close;
    try {
      const y = line.priceToCoordinate(price);
      return y == null ? null : y;
    } catch {
      return null;
    }
  };

  const arrowItems: OverlayArrowItem[] = [];
  const extremaItems: OverlayExtremumItem[] = [];
  if (geom) {
    for (const ar of arrows) {
      const x = xForDate(geom, ar.tradeDate);
      const y = priceYFor(ar.panelKey, ar.tradeDate, ar.anchor);
      if (x == null || y == null) continue;
      arrowItems.push({
        id: ar.id,
        targetX: x,
        targetY: y,
        baseLeft: ar.boxX * geom.width,
        baseTop: ar.boxY * geom.height,
        text: ar.text,
      });
    }
    for (const ex of extrema) {
      const x = xForDate(geom, ex.tradeDate);
      const y = priceYFor(ex.panelKey, ex.tradeDate, "close");
      if (x == null || y == null) continue;
      extremaItems.push({ id: ex.id, x, y, text: ex.text });
    }
  }

  return (
    <div
      ref={exportRef ?? wrapRef}
      className="rounded-md border border-[#e6ddd0] bg-white p-3"
      style={{ fontFamily: REVIEW_FONT }}
    >
      <h2 className="mb-2 px-1 text-center text-[15px] font-semibold tracking-wide text-[#1c1916]">
        {title || "复盘图"}
      </h2>
      <div className="mb-2 flex flex-wrap items-center gap-3 px-1 text-[11px]">
        {seriesList.map((s, i) => {
          const key = panelKeyOf(s.kind, s.code);
          const onRight = right.some((r) => panelKeyOf(r.kind, r.code) === key);
          const stats = computeRangeStats(displayBarsOf(s, priceAdjust));
          return (
            <span key={key} className="inline-flex items-center gap-1">
              <span className="inline-block h-0.5 w-4" style={{ background: LINE_COLORS[i % LINE_COLORS.length] }} />
              {shortLabel(s)}
              {s.kind === "stock" && priceAdjust === "qfq" ? "·前复权" : ""}
              {onRight ? "（右轴）" : ""}
              {stats?.pct != null && (
                <span className={stats.pct >= 0 ? "text-[#b4332a]" : "text-[#1d6b45]"}>
                  {formatStatPct(stats.pct)}
                </span>
              )}
            </span>
          );
        })}
      </div>
      {right.length > 0 && (
        <p className="mb-1 text-right text-[11px] text-[#404040]">
          右轴：{right.map((s) => shortLabel(s)).join("、")}
        </p>
      )}
      <StageBandRow geom={geom} stages={stages} onUpdate={onUpdateAnnotation} onDelete={onDeleteAnnotation} />
      <div className="relative pt-1">
        <div ref={hostRef} style={{ height: overlayHeight }} className="w-full" />
        {geom && (
          <ChartAnnotationOverlay
            geom={geom}
            eventLines={eventLines}
            arrows={arrowItems}
            extrema={extremaItems}
            stageBoundaries={stageBoundaryXs(geom, stages)}
            showEventLabels
            onUpdate={onUpdateAnnotation}
            onDelete={onDeleteAnnotation}
          />
        )}
      </div>
      {seriesList.length === 0 && (
        <p className="py-16 text-center text-sm text-muted-foreground">从左侧选择指数、行业或个股加入图中。</p>
      )}
    </div>
  );
}

function StageBandRow({
  geom,
  stages,
  onUpdate,
  onDelete,
}: {
  geom: PlotGeom | null;
  stages: StageAnno[];
  onUpdate: (id: string, patch: Partial<ReviewAnnotation>) => void;
  onDelete: (id: string) => void;
}) {
  if (!stages.length) return null;
  const spans = geom ? stageSpans(geom, stages) : [];
  return (
    <div className="relative h-8 w-full" style={{ fontFamily: REVIEW_FONT }} data-review-stage-row="1">
      {spans.map((sp) => (
        <div key={sp.stage.id} className="absolute bottom-1 top-1" style={{ left: sp.left, width: sp.width }}>
          <StageBar
            text={sp.stage.text}
            onChange={(text) => onUpdate(sp.stage.id, { text })}
            onDelete={() => onDelete(sp.stage.id)}
          />
        </div>
      ))}
    </div>
  );
}

type StageSpan = { stage: StageAnno; left: number; width: number };

/** 阶段色条：起止日期吸附到最近交易日，左右各延伸半根K线，限制在绘图区内 */
function stageSpans(geom: PlotGeom, stages: StageAnno[]): StageSpan[] {
  if (!geom.dates.length) return [];
  const first = geom.dates[0];
  const last = geom.dates[geom.dates.length - 1];
  const half = barSpacingOf(geom) / 2;
  const sorted = [...stages].sort((a, b) => a.startDate.localeCompare(b.startDate));
  const out: StageSpan[] = [];
  for (const st of sorted) {
    const s = st.startDate <= st.endDate ? st.startDate : st.endDate;
    const e = st.startDate <= st.endDate ? st.endDate : st.startDate;
    if (e < first || s > last) continue;
    const x0 = xForDate(geom, s);
    const x1 = xForDate(geom, e);
    if (x0 == null || x1 == null) continue;
    const left = Math.max(geom.left, Math.min(x0, x1) - half);
    const right = Math.min(geom.right, Math.max(x0, x1) + half);
    out.push({ stage: st, left, width: Math.max(6, right - left) });
  }
  return out;
}

/** 阶段分界：各阶段色条的左右边缘，去掉贴近绘图区两端和彼此重合的位置 */
function stageBoundaryXs(geom: PlotGeom, stages: StageAnno[]): number[] {
  const xs: number[] = [];
  for (const sp of stageSpans(geom, stages)) {
    xs.push(sp.left, sp.left + sp.width);
  }
  xs.sort((a, b) => a - b);
  const out: number[] = [];
  for (const x of xs) {
    if (x <= geom.left + 1.5 || x >= geom.right - 1.5) continue;
    if (out.length && Math.abs(out[out.length - 1] - x) < 3) continue;
    out.push(x);
  }
  return out;
}

function StageBar({
  text,
  onChange,
  onDelete,
}: {
  text: string;
  onChange: (text: string) => void;
  onDelete: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(text);
  useEffect(() => setDraft(text), [text]);
  if (editing) {
    return (
      <div className="relative z-30 flex h-full items-center rounded-md bg-[#003778] px-1">
        <input
          className="w-full min-w-[80px] bg-transparent text-center text-[12px] text-white outline-none"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={() => {
            onChange(draft.trim() || text);
            setEditing(false);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") (e.target as HTMLInputElement).blur();
          }}
          autoFocus
        />
      </div>
    );
  }
  return (
    <button
      type="button"
      className="flex h-full w-full items-center justify-center overflow-hidden whitespace-nowrap rounded-md bg-[#003778] px-1 text-center text-[12px] leading-4 text-white"
      onDoubleClick={() => setEditing(true)}
      onClick={(e) => {
        if (e.altKey) onDelete();
      }}
      title="双击编辑，Alt+单击删除"
    >
      {text}
    </button>
  );
}

type OverlayArrowItem = {
  id: string;
  targetX: number;
  targetY: number;
  baseLeft: number;
  baseTop: number;
  text: string;
};

type OverlayExtremumItem = {
  id: string;
  x: number;
  y: number;
  text: string;
};

/**
 * 图表上方的标注层：竖虚线事件、箭头标注、高低点、阶段分界虚线。
 * 箭头文字框在渲染时自动避让事件标签与其他箭头框。
 */
function ChartAnnotationOverlay({
  geom,
  eventLines,
  arrows,
  extrema,
  stageBoundaries,
  showEventLabels,
  onUpdate,
  onDelete,
}: {
  geom: PlotGeom;
  eventLines: EventLineAnno[];
  arrows: OverlayArrowItem[];
  extrema: OverlayExtremumItem[];
  stageBoundaries: number[];
  showEventLabels: boolean;
  onUpdate: (id: string, patch: Partial<ReviewAnnotation>) => void;
  onDelete: (id: string) => void;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const [resolved, setResolved] = useState<Record<string, LabelRect>>({});
  const [sizes, setSizes] = useState<Record<string, { w: number; h: number }>>({});
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [eventPos, setEventPos] = useState<Record<string, EventLayoutResult>>({});

  const firstDate = geom.dates[0] ?? "";
  const lastDate = geom.dates[geom.dates.length - 1] ?? "";
  const visibleEventLines = useMemo(
    () =>
      firstDate && lastDate
        ? eventLines.filter((ev) => ev.tradeDate >= firstDate && ev.tradeDate <= lastDate)
        : eventLines,
    [eventLines, firstDate, lastDate],
  );

  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const evInputs: Array<{
      id: string;
      anchorX: number;
      width: number;
      height: number;
      manualDx?: number;
      manualDy?: number;
    }> = [];
    const evById = new Map(visibleEventLines.map((e) => [e.id, e]));
    for (const el of root.querySelectorAll<HTMLElement>("[data-review-event-label]")) {
      const id = el.dataset.reviewEventLabel || "";
      const ev = evById.get(id);
      if (!ev) continue;
      const anchorX = xForDate(geom, ev.tradeDate);
      if (anchorX == null) continue;
      const w = el.offsetWidth || 100;
      const h = el.offsetHeight || 36;
      evInputs.push({
        id,
        anchorX,
        width: w,
        height: h,
        manualDx: ev.offsetX,
        manualDy: ev.offsetY,
      });
    }
    const nextEvPos = layoutEventLabels(evInputs, {
      left: geom.left + 4,
      right: geom.right - 4,
      topBase: 4,
      maxHeight: Math.max(88, Math.floor(geom.height * 0.48)),
    });
    setEventPos((prev) => {
      const keys = Object.keys(nextEvPos);
      const same =
        keys.length === Object.keys(prev).length &&
        keys.every(
          (k) =>
            prev[k] &&
            Math.abs(prev[k].left - nextEvPos[k].left) < 0.5 &&
            Math.abs(prev[k].top - nextEvPos[k].top) < 0.5,
        );
      return same ? prev : nextEvPos;
    });

    const fixed: LabelRect[] = evInputs
      .filter((info) => nextEvPos[info.id])
      .map((info) => ({
        left: nextEvPos[info.id].left,
        top: nextEvPos[info.id].top,
        width: info.width,
        height: info.height,
      }));

    const nextSizes: Record<string, { w: number; h: number }> = {};
    const items: Array<{ id: string; rect: LabelRect; targetX: number; targetY: number }> = [];
    for (const ar of arrows) {
      const el = root.querySelector<HTMLElement>(`[data-review-arrow-box="${CSS.escape(ar.id)}"]`);
      const w = el?.offsetWidth || 84;
      const h = el?.offsetHeight || 34;
      nextSizes[ar.id] = { w, h };
      items.push({
        id: ar.id,
        rect: { left: ar.baseLeft, top: ar.baseTop, width: w, height: h },
        targetX: ar.targetX,
        targetY: ar.targetY,
      });
    }
    const bounds: LabelRect = {
      left: geom.left + 2,
      top: 2,
      width: Math.max(0, geom.right - geom.left - 4),
      height: Math.max(0, geom.height - 26),
    };
    const locked = draggingId ? new Set([draggingId]) : undefined;
    const next = resolveArrowRects(items, fixed, bounds, locked);
    setResolved((prev) => (sameRects(prev, next) ? prev : next));
    setSizes((prev) => {
      const keys = Object.keys(nextSizes);
      const same =
        keys.length === Object.keys(prev).length &&
        keys.every((k) => prev[k] && Math.abs(prev[k].w - nextSizes[k].w) < 0.5 && Math.abs(prev[k].h - nextSizes[k].h) < 0.5);
      return same ? prev : nextSizes;
    });
  }, [arrows, visibleEventLines, geom, draggingId]);

  const markerId = "review-arrow-head-" + useId().replace(/[^a-zA-Z0-9_-]/g, "");

  return (
    <div ref={rootRef} className="pointer-events-none absolute inset-0 z-20" style={{ fontFamily: REVIEW_FONT }}>
      {stageBoundaries.map((x, i) => (
        <div
          key={"sb-" + i}
          className="absolute inset-y-0 border-l border-dashed border-[#5F82AA] opacity-80"
          style={{ left: x }}
        />
      ))}
      {visibleEventLines.map((ev) => {
        const x = xForDate(geom, ev.tradeDate);
        if (x == null) return null;
        const pos = eventPos[ev.id];
        const left = pos ? pos.left : Math.max(geom.left + 4, x - 60);
        const top = pos ? pos.top : 4;
        return (
          <div key={ev.id}>
            <div className="absolute inset-y-0 border-l border-dashed border-[#5F82AA]" style={{ left: x }} />
            {showEventLabels && (
              <DraggableEventLabel
                id={ev.id}
                left={left}
                top={top}
                anchorX={x}
                bounds={{ left: geom.left + 4, right: geom.right - 4, height: geom.height }}
                text={ev.text}
                onMove={(dx, dy) => onUpdate(ev.id, { offsetX: dx, offsetY: dy } as Partial<ReviewAnnotation>)}
                onChangeText={(text) => onUpdate(ev.id, { text })}
                onDelete={() => onDelete(ev.id)}
              />
            )}
          </div>
        );
      })}
      <svg className="absolute inset-0 h-full w-full overflow-visible">
        <defs>
          <marker id={markerId} markerWidth="9" markerHeight="9" refX="7" refY="3.5" orient="auto" markerUnits="userSpaceOnUse">
            <path d="M0,0 L8,3.5 L0,7 Z" fill={BLUE} />
          </marker>
        </defs>
        {arrows.map((ar) => {
          const r = resolved[ar.id];
          const sz = sizes[ar.id];
          const box: LabelRect = r ?? {
            left: ar.baseLeft,
            top: ar.baseTop,
            width: sz?.w ?? 84,
            height: sz?.h ?? 34,
          };
          const start = edgePoint(box, ar.targetX, ar.targetY);
          return (
            <line
              key={ar.id}
              x1={start.x}
              y1={start.y}
              x2={ar.targetX}
              y2={ar.targetY}
              stroke={BLUE}
              strokeWidth={1.4}
              markerEnd={`url(#${markerId})`}
            />
          );
        })}
      </svg>
      {arrows.map((ar) => {
        const r = resolved[ar.id];
        const left = r ? r.left : ar.baseLeft;
        const top = r ? r.top : ar.baseTop;
        return (
          <DraggableArrowBox
            key={ar.id}
            id={ar.id}
            left={left}
            top={top}
            text={ar.text}
            bounds={{ left: geom.left, right: geom.right, width: geom.width, height: geom.height }}
            onDragState={(dragging) => setDraggingId(dragging ? ar.id : null)}
            onMove={(nl, nt) =>
              onUpdate(ar.id, {
                boxX: nl / Math.max(1, geom.width),
                boxY: nt / Math.max(1, geom.height),
              } as Partial<ReviewAnnotation>)
            }
            onChangeText={(text) => onUpdate(ar.id, { text })}
            onDelete={() => onDelete(ar.id)}
          />
        );
      })}
      {extrema.map((ex) => (
        <div key={ex.id} className="pointer-events-auto absolute" style={{ left: ex.x, top: ex.y }}>
          <div className="-translate-x-1/2 -translate-y-1/2">
            <span className="inline-block h-2 w-2 rounded-full bg-black" />
          </div>
          <div className="absolute left-2 top-0 min-w-[90px]">
            <EditableChip
              text={ex.text}
              onChange={(text) => onUpdate(ex.id, { text })}
              onDelete={() => onDelete(ex.id)}
              tone="black"
            />
          </div>
        </div>
      ))}
    </div>
  );
}

function DraggableArrowBox({
  id,
  left,
  top,
  text,
  bounds,
  onDragState,
  onMove,
  onChangeText,
  onDelete,
}: {
  id: string;
  left: number;
  top: number;
  text: string;
  bounds: { left: number; right: number; width: number; height: number };
  onDragState: (dragging: boolean) => void;
  onMove: (left: number, top: number) => void;
  onChangeText: (text: string) => void;
  onDelete: () => void;
}) {
  return (
    <div
      data-review-arrow-box={id}
      className="pointer-events-auto absolute w-max cursor-move"
      style={{ left, top }}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        const target = e.target as HTMLElement;
        if (target.closest("textarea")) return;
        const startX = e.clientX;
        const startY = e.clientY;
        // 从屏幕上显示的位置开始拖动，避免自动避让后的文字框跳动
        const originL = left;
        const originT = top;
        let moved = false;
        const move = (ev: PointerEvent) => {
          const dx = ev.clientX - startX;
          const dy = ev.clientY - startY;
          if (!moved && Math.abs(dx) + Math.abs(dy) < 3) return;
          if (!moved) {
            moved = true;
            // 先把显示位置写回标注，再锁定该框不做避让，拖动过程中文字框跟随指针
            onMove(originL, originT);
            onDragState(true);
          }
          const nl = Math.min(bounds.width - 40, Math.max(0, originL + dx));
          const nt = Math.min(bounds.height - 24, Math.max(0, originT + dy));
          onMove(nl, nt);
        };
        const up = () => {
          window.removeEventListener("pointermove", move);
          window.removeEventListener("pointerup", up);
          if (moved) onDragState(false);
        };
        window.addEventListener("pointermove", move);
        window.addEventListener("pointerup", up);
      }}
    >
      <EditableChip text={text} onChange={onChangeText} onDelete={onDelete} tone="blue" />
    </div>
  );
}

function EditableChip({
  text,
  onChange,
  onDelete,
  tone,
}: {
  text: string;
  onChange: (text: string) => void;
  onDelete: () => void;
  tone: "blue" | "black" | "stage";
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(text);
  useEffect(() => setDraft(text), [text]);
  const cls =
    tone === "stage"
      ? "bg-[#003778] text-white"
      : tone === "blue"
        ? "border border-[#003778] bg-[#F7FAFD] text-[#003778]"
        : "border border-[#404040] bg-white text-[#1c1916]";
  if (editing) {
    return (
      <span className={cls + " inline-flex items-start gap-1 rounded px-1.5 py-0.5 text-[11px]"}>
        <textarea
          className="min-h-[40px] w-[140px] resize-y bg-transparent outline-none"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={() => {
            onChange(draft.trim() || text);
            setEditing(false);
          }}
          autoFocus
        />
        <button type="button" className="opacity-70" onMouseDown={(e) => e.preventDefault()} onClick={onDelete}>
          ×
        </button>
      </span>
    );
  }
  return (
    <button
      type="button"
      className={cls + " rounded px-1.5 py-0.5 text-left text-[11px] leading-4 whitespace-pre"}
      onDoubleClick={() => setEditing(true)}
      onClick={(e) => {
        if (e.altKey) onDelete();
      }}
      title="双击编辑，Alt+单击删除"
    >
      {text}
    </button>
  );
}

function DraggableEventLabel({
  id,
  left,
  top,
  anchorX,
  bounds,
  text,
  onMove,
  onChangeText,
  onDelete,
}: {
  id: string;
  left: number;
  top: number;
  anchorX: number;
  bounds: { left: number; right: number; height: number };
  text: string;
  onMove: (dx: number, dy: number) => void;
  onChangeText: (text: string) => void;
  onDelete: () => void;
}) {
  const boxRef = useRef<HTMLDivElement>(null);
  return (
    <div
      ref={boxRef}
      data-review-event-label={id}
      className="pointer-events-auto absolute cursor-move"
      style={{ left, top, width: "max-content", maxWidth: 240 }}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        const target = e.target as HTMLElement;
        if (target.closest("textarea")) return;
        const el = boxRef.current;
        const width = el?.offsetWidth || 100;
        const height = el?.offsetHeight || 36;
        const startX = e.clientX;
        const startY = e.clientY;
        const originL = left;
        const originT = top;
        const centeredLeft = Math.min(
          Math.max(bounds.left, bounds.right - width),
          Math.max(bounds.left, anchorX - width / 2),
        );
        let moved = false;
        const move = (ev: PointerEvent) => {
          const dpx = ev.clientX - startX;
          const dpy = ev.clientY - startY;
          if (!moved && Math.abs(dpx) + Math.abs(dpy) < 3) return;
          moved = true;
          const nl = Math.min(Math.max(bounds.left, bounds.right - width), Math.max(bounds.left, originL + dpx));
          const nt = Math.min(Math.max(4, bounds.height - height - 24), Math.max(2, originT + dpy));
          onMove(Math.round(nl - centeredLeft), Math.round(nt - 4));
        };
        const up = () => {
          window.removeEventListener("pointermove", move);
          window.removeEventListener("pointerup", up);
        };
        window.addEventListener("pointermove", move);
        window.addEventListener("pointerup", up);
      }}
    >
      <EditableChip text={text} onChange={onChangeText} onDelete={onDelete} tone="blue" />
    </div>
  );
}

export function autoExtremaForSeries(series: ReviewSeries, priceAdjust: "none" | "qfq" = "none"): ExtremumAnno[] {
  const bars = displayBarsOf(series, priceAdjust);
  if (!bars.length) return [];
  let hi = bars[0];
  let lo = bars[0];
  for (const b of bars) {
    if (b.close >= hi.close) hi = b;
    if (b.close <= lo.close) lo = b;
  }
  const key = panelKeyOf(series.kind, series.code);
  const br = String.fromCharCode(10);
  return [
    {
      id: "auto-hi-" + key,
      type: "extremum",
      panelKey: key,
      tradeDate: hi.tradeDate,
      text: hi.tradeDate + br + hi.close.toFixed(2) + " 高点",
    },
    {
      id: "auto-lo-" + key,
      type: "extremum",
      panelKey: key,
      tradeDate: lo.tradeDate,
      text: lo.tradeDate + br + lo.close.toFixed(2) + " 低点",
    },
  ];
}
