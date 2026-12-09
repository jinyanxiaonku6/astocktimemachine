"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  ColorType,
  CrosshairMode,
  createChart,
  type IChartApi,
  type ISeriesApi,
  type MouseEventParams,
  type Time,
} from "lightweight-charts";
import type { ReviewBar, ReviewKind, ReviewSeries } from "@/lib/review";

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

export function panelKeyOf(kind: ReviewKind, code: string): ReviewPanelKey {
  return kind + ":" + code;
}

function levelLabel(series: ReviewSeries): string {
  if (series.kind === "industry") return "一级";
  if (series.kind === "sw2") return "二级";
  if (series.kind === "sw3") return "三级";
  return "";
}

export function axisTitle(series: ReviewSeries): string {
  if (series.kind === "index") return series.name + "点位";
  if (series.kind === "stock") return series.name + "（" + series.code + "）不复权收盘价";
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

export function ReviewChart(props: Props) {
  if (props.viewMode === "overlay") return <OverlayChart {...props} />;
  return <PanelsChart {...props} />;
}


function PanelsChart({
  seriesList,
  annotations,
  title,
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
  const [layoutVersion, setLayoutVersion] = useState(0);
  const [plotSize, setPlotSize] = useState<Record<string, { w: number; h: number }>>({});

  useLayoutEffect(() => {
    const slots: ChartSlot[] = [];
    const cleanups: Array<() => void> = [];

    for (const series of seriesList) {
      const key = panelKeyOf(series.kind, series.code);
      const el = panelRefs.current[key];
      if (!el) continue;

      const chart = createChart(el, {
        layout: {
          attributionLogo: false,
          background: { type: ColorType.Solid, color: "#ffffff" },
          textColor: "#404040",
          fontSize: 11,
          fontFamily: 'Arial, "Liberation Sans", "Noto Serif CJK SC", serif',
        },
        grid: {
          vertLines: { visible: false },
          horzLines: { color: "#eee7db", style: 0, visible: true },
        },
        rightPriceScale: {
          borderVisible: false,
          scaleMargins: { top: 0.12, bottom: 0.08 },
        },
        leftPriceScale: { visible: false },
        timeScale: {
          borderVisible: false,
          timeVisible: false,
          rightOffset: 2,
          fixLeftEdge: true,
          fixRightEdge: true,
        },
        crosshair: { mode: CrosshairMode.Normal },
        handleScroll: { vertTouchDrag: false },
        width: el.clientWidth || 800,
        height: el.clientHeight || 280,
      });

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

      const barsByDate = new Map(series.bars.map((b) => [b.tradeDate, b]));
      candles.setData(
        series.bars.map((b) => ({
          time: b.tradeDate as Time,
          open: b.open,
          high: b.high,
          low: b.low,
          close: b.close,
        })),
      );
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
        setLayoutVersion((v) => v + 1);
      };
      chart.timeScale().subscribeVisibleTimeRangeChange(onRange);
      cleanups.push(() => chart.timeScale().unsubscribeVisibleTimeRangeChange(onRange));
    }

    slotsRef.current = slots;
    setLayoutVersion((v) => v + 1);

    const ro = new ResizeObserver(() => {
      const sizes: Record<string, { w: number; h: number }> = {};
      for (const slot of slotsRef.current) {
        const w = slot.container.clientWidth;
        const h = slot.container.clientHeight;
        slot.chart.applyOptions({ width: w, height: h });
        sizes[slot.key] = { w, h };
      }
      setPlotSize(sizes);
      setLayoutVersion((v) => v + 1);
    });
    for (const slot of slots) ro.observe(slot.container);

    return () => {
      ro.disconnect();
      for (const fn of cleanups) fn();
      for (const slot of slots) slot.chart.remove();
      slotsRef.current = [];
    };
  }, [seriesList, annotationMode, onActivePanelKey, onAddArrow, onAddEventLine, onAddExtremum]);

  void layoutVersion;

  const dateX = (tradeDate: string, slot: ChartSlot): number | null => {
    const t = slot.chart.timeScale().timeToCoordinate(tradeDate as Time);
    return t == null ? null : t;
  };

  const priceY = (panelKey: string, tradeDate: string, anchor: "high" | "low" | "close"): number | null => {
    const slot = slotsRef.current.find((s) => s.key === panelKey);
    if (!slot?.candles) return null;
    const bar = slot.barsByDate.get(tradeDate);
    if (!bar) return null;
    const price = anchor === "high" ? bar.high : anchor === "low" ? bar.low : bar.close;
    const y = slot.candles.priceToCoordinate(price);
    return y == null ? null : y;
  };

  const stages = annotations.filter((a): a is StageAnno => a.type === "stage");
  const eventLines = annotations.filter((a): a is EventLineAnno => a.type === "eventLine");

  return (
    <div ref={exportRef ?? wrapRef} className="rounded-md border border-[#e6ddd0] bg-white p-3">
      <h2 className="mb-2 px-1 text-center text-[15px] font-semibold tracking-wide text-[#1c1916]">
        {title || "复盘图"}
      </h2>
      {stages.length > 0 && (
        <StageBandRow stages={stages} slot={slotsRef.current[0] ?? null} onUpdate={onUpdateAnnotation} onDelete={onDeleteAnnotation} />
      )}
      <div className="flex flex-col gap-0">
        {seriesList.map((series, idx) => {
          const key = panelKeyOf(series.kind, series.code);
          const arrows = annotations.filter((a): a is ArrowAnno => a.type === "arrow" && a.panelKey === key);
          const extrema = annotations.filter((a): a is ExtremumAnno => a.type === "extremum" && a.panelKey === key);
          const size = plotSize[key];
          return (
            <div key={key} className={"relative border-t border-[#eee7db] first:border-t-0" + (activePanelKey === key ? " ring-1 ring-[#5F82AA]" : "")}>
              <div className="pointer-events-none absolute left-2 top-2 z-10 max-w-[46%] text-[11px] leading-4 text-[#404040]">{axisTitle(series)}</div>
              <div ref={(el: HTMLDivElement | null) => { panelRefs.current[key] = el; }} className="h-[280px] w-full" />
              <div className="pointer-events-none absolute inset-0 z-20">
                {eventLines.map((ev) => {
                  const slot = slotsRef.current.find((s) => s.key === key);
                  if (!slot) return null;
                  const x = dateX(ev.tradeDate, slot);
                  if (x == null) return null;
                  return (
                    <div key={ev.id}>
                      <div className="absolute inset-y-0 border-l border-dashed border-[#5F82AA]" style={{ left: x }} />
                      {idx === 0 && (
                        <div className="pointer-events-auto absolute top-1 -translate-x-1/2" style={{ left: x, width: "max-content", maxWidth: 240 }}>
                          <EditableChip text={ev.text} onChange={(text) => onUpdateAnnotation(ev.id, { text })} onDelete={() => onDeleteAnnotation(ev.id)} tone="blue" />
                        </div>
                      )}
                    </div>
                  );
                })}
                {arrows.map((ar) => {
                  const slot = slotsRef.current.find((s) => s.key === key);
                  const x = slot ? dateX(ar.tradeDate, slot) : null;
                  const y = priceY(key, ar.tradeDate, ar.anchor);
                  if (x == null || y == null || !size) return null;
                  const boxLeft = ar.boxX * size.w;
                  const boxTop = ar.boxY * size.h;
                  return (
                    <DraggableArrow key={ar.id} x={x} y={y} boxLeft={boxLeft} boxTop={boxTop} text={ar.text} width={size.w} height={size.h}
                      onMove={(bx, by) => onUpdateAnnotation(ar.id, { boxX: bx / size.w, boxY: by / size.h })}
                      onChangeText={(text) => onUpdateAnnotation(ar.id, { text })}
                      onDelete={() => onDeleteAnnotation(ar.id)} />
                  );
                })}
                {extrema.map((ex) => {
                  const slot = slotsRef.current.find((s) => s.key === key);
                  if (!slot) return null;
                  const x = dateX(ex.tradeDate, slot);
                  const y = priceY(key, ex.tradeDate, "close");
                  if (x == null || y == null) return null;
                  return (
                    <div key={ex.id} className="pointer-events-auto absolute" style={{ left: x, top: y }}>
                      <div className="-translate-x-1/2 -translate-y-1/2"><span className="inline-block h-2 w-2 rounded-full bg-black" /></div>
                      <div className="absolute left-2 top-0 min-w-[90px]">
                        <EditableChip text={ex.text} onChange={(text) => onUpdateAnnotation(ex.id, { text })} onDelete={() => onDeleteAnnotation(ex.id)} tone="black" />
                      </div>
                    </div>
                  );
                })}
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
  annotationMode,
  onAddEventLine,
  onUpdateAnnotation,
  onDeleteAnnotation,
  exportRef,
}: Props) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const [layoutVersion, setLayoutVersion] = useState(0);
  const scales = assignScales(seriesList);
  const left = scales.left;
  const right = scales.right;

  useLayoutEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    const colorMap = new Map<string, string>();
    seriesList.forEach((s, i) => colorMap.set(panelKeyOf(s.kind, s.code), LINE_COLORS[i % LINE_COLORS.length]));

    const chart = createChart(el, {
      layout: {
        attributionLogo: false,
        background: { type: ColorType.Solid, color: "#ffffff" },
        textColor: "#404040",
        fontSize: 11,
        fontFamily: 'Arial, "Liberation Sans", "Noto Serif CJK SC", serif',
      },
      grid: {
        vertLines: { visible: false },
        horzLines: { color: "#eee7db", style: 0, visible: true },
      },
      rightPriceScale: {
        visible: right.length > 0,
        borderVisible: false,
        scaleMargins: { top: 0.1, bottom: 0.08 },
      },
      leftPriceScale: {
        visible: true,
        borderVisible: false,
        scaleMargins: { top: 0.1, bottom: 0.08 },
      },
      timeScale: {
        borderVisible: false,
        timeVisible: false,
        rightOffset: 2,
        fixLeftEdge: true,
        fixRightEdge: true,
      },
      crosshair: { mode: CrosshairMode.Normal },
      width: el.clientWidth || 800,
      height: el.clientHeight || 420,
    });

    for (const series of left) {
      const key = panelKeyOf(series.kind, series.code);
      const line = chart.addLineSeries({
        color: colorMap.get(key) || UP,
        lineWidth: 2,
        priceScaleId: "left",
        priceLineVisible: false,
        lastValueVisible: false,
      });
      line.setData(series.bars.map((b) => ({ time: b.tradeDate as Time, value: b.close })));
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
      line.setData(series.bars.map((b) => ({ time: b.tradeDate as Time, value: b.close })));
    }

    chart.timeScale().fitContent();

    const onClick = (param: MouseEventParams) => {
      if (!param.time || typeof param.time !== "string") return;
      if (annotationMode === "eventLine") onAddEventLine(param.time);
    };
    chart.subscribeClick(onClick);
    chart.timeScale().subscribeVisibleTimeRangeChange(() => setLayoutVersion((v) => v + 1));

    chartRef.current = chart;
    setLayoutVersion((v) => v + 1);

    const ro = new ResizeObserver(() => {
      chart.applyOptions({ width: el.clientWidth, height: el.clientHeight });
      setLayoutVersion((v) => v + 1);
    });
    ro.observe(el);

    return () => {
      ro.disconnect();
      chart.unsubscribeClick(onClick);
      chart.remove();
      chartRef.current = null;
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seriesList, annotationMode, onAddEventLine]);

  void layoutVersion;

  const eventLines = annotations.filter((a): a is EventLineAnno => a.type === "eventLine");
  const stages = annotations.filter((a): a is StageAnno => a.type === "stage");
  const chart = chartRef.current;

  return (
    <div ref={exportRef ?? wrapRef} className="rounded-md border border-[#e6ddd0] bg-white p-3">
      <h2 className="mb-2 px-1 text-center text-[15px] font-semibold tracking-wide text-[#1c1916]">
        {title || "复盘图"}
      </h2>
      <div className="mb-2 flex flex-wrap items-center gap-3 px-1 text-[11px]">
        {seriesList.map((s, i) => {
          const key = panelKeyOf(s.kind, s.code);
          const onRight = right.some((r) => panelKeyOf(r.kind, r.code) === key);
          return (
            <span key={key} className="inline-flex items-center gap-1">
              <span className="inline-block h-0.5 w-4" style={{ background: LINE_COLORS[i % LINE_COLORS.length] }} />
              {shortLabel(s)}
              {onRight ? "（右轴）" : ""}
            </span>
          );
        })}
      </div>
      {right.length > 0 && (
        <p className="mb-1 text-right text-[11px] text-[#404040]">
          右轴：{right.map((s) => shortLabel(s)).join("、")}
        </p>
      )}
      {stages.length > 0 && (
        <div className="mb-2 flex flex-wrap gap-2">
          {stages.map((st) => (
            <EditableChip
              key={st.id}
              text={st.text}
              onChange={(text) => onUpdateAnnotation(st.id, { text })}
              onDelete={() => onDeleteAnnotation(st.id)}
              tone="stage"
            />
          ))}
        </div>
      )}
      <div className="relative">
        <div ref={hostRef} className="h-[420px] w-full" />
        <div className="pointer-events-none absolute inset-0 z-20">
          {chart &&
            eventLines.map((ev) => {
              const x = chart.timeScale().timeToCoordinate(ev.tradeDate as Time);
              if (x == null) return null;
              return (
                <div key={ev.id}>
                  <div className="absolute inset-y-0 border-l border-dashed border-[#5F82AA]" style={{ left: x }} />
                  <div className="pointer-events-auto absolute top-1 -translate-x-1/2" style={{ left: x, width: "max-content", maxWidth: 240 }}>
                    <EditableChip
                      text={ev.text}
                      onChange={(text) => onUpdateAnnotation(ev.id, { text })}
                      onDelete={() => onDeleteAnnotation(ev.id)}
                      tone="blue"
                    />
                  </div>
                </div>
              );
            })}
        </div>
      </div>
      {seriesList.length === 0 && (
        <p className="py-16 text-center text-sm text-muted-foreground">从左侧选择指数、行业或个股加入图中。</p>
      )}
    </div>
  );
}

function StageBandRow({
  stages,
  slot,
  onUpdate,
  onDelete,
}: {
  stages: StageAnno[];
  slot: ChartSlot | null;
  onUpdate: (id: string, patch: Partial<ReviewAnnotation>) => void;
  onDelete: (id: string) => void;
}) {
  if (!slot) {
    return (
      <div className="mb-2 flex flex-wrap gap-2">
        {stages.map((st) => (
          <EditableChip
            key={st.id}
            text={st.text}
            onChange={(text) => onUpdate(st.id, { text })}
            onDelete={() => onDelete(st.id)}
            tone="stage"
          />
        ))}
      </div>
    );
  }
  const sorted = [...stages].sort((a, b) => a.startDate.localeCompare(b.startDate));
  return (
    <div className="relative mb-2 h-9 w-full">
      {sorted.map((st, i) => {
        const x0 = slot.chart.timeScale().timeToCoordinate(st.startDate as Time);
        const x1 = slot.chart.timeScale().timeToCoordinate(st.endDate as Time);
        if (x0 == null || x1 == null) return null;
        const leftPos = Math.min(x0, x1);
        const width = Math.max(40, Math.abs(x1 - x0));
        return (
          <div key={st.id} className="absolute top-0" style={{ left: leftPos, width }}>
            {i > 0 && <div className="absolute left-0 top-0 h-9 border-l border-dashed border-[#5F82AA]" />}
            <div className="px-1">
              <EditableChip
                text={st.text}
                onChange={(text) => onUpdate(st.id, { text })}
                onDelete={() => onDelete(st.id)}
                tone="stage"
              />
            </div>
          </div>
        );
      })}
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

function DraggableArrow({
  x,
  y,
  boxLeft,
  boxTop,
  text,
  width,
  height,
  onMove,
  onChangeText,
  onDelete,
}: {
  x: number;
  y: number;
  boxLeft: number;
  boxTop: number;
  text: string;
  width: number;
  height: number;
  onMove: (boxLeft: number, boxTop: number) => void;
  onChangeText: (text: string) => void;
  onDelete: () => void;
}) {
  const dragging = useRef(false);
  return (
    <div className="pointer-events-none absolute inset-0">
      <svg className="absolute inset-0 h-full w-full overflow-visible">
        <defs>
          <marker id="review-arrow" markerWidth="8" markerHeight="8" refX="6" refY="3" orient="auto">
            <path d="M0,0 L6,3 L0,6 Z" fill={BLUE} />
          </marker>
        </defs>
        <line
          x1={boxLeft + 60}
          y1={boxTop + 14}
          x2={x}
          y2={y}
          stroke={BLUE}
          strokeWidth={1}
          markerEnd="url(#review-arrow)"
        />
      </svg>
      <div
        className="pointer-events-auto absolute"
        style={{ left: boxLeft, top: boxTop }}
        onPointerDown={(e) => {
          dragging.current = true;
          const startX = e.clientX;
          const startY = e.clientY;
          const originL = boxLeft;
          const originT = boxTop;
          const move = (ev: PointerEvent) => {
            if (!dragging.current) return;
            const nl = Math.min(width - 40, Math.max(0, originL + ev.clientX - startX));
            const nt = Math.min(height - 24, Math.max(0, originT + ev.clientY - startY));
            onMove(nl, nt);
          };
          const up = () => {
            dragging.current = false;
            window.removeEventListener("pointermove", move);
            window.removeEventListener("pointerup", up);
          };
          window.addEventListener("pointermove", move);
          window.addEventListener("pointerup", up);
        }}
      >
        <EditableChip text={text} onChange={onChangeText} onDelete={onDelete} tone="blue" />
      </div>
    </div>
  );
}

export function autoExtremaForSeries(series: ReviewSeries): ExtremumAnno[] {
  if (!series.bars.length) return [];
  let hi = series.bars[0];
  let lo = series.bars[0];
  for (const b of series.bars) {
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
