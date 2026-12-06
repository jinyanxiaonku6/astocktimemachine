"use client";

import { Fragment, useEffect, useRef, useState } from "react";
import {
  ColorType,
  CrosshairMode,
  LineStyle,
  createChart,
  type IChartApi,
  type MouseEventParams,
  type Time,
  type UTCTimestamp,
} from "lightweight-charts";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { fetchBoard, fetchChallengeView, fetchReplay } from "@/lib/challenge/client";
import type { ChallengeEquityCurve, ChallengeEquityPoint, RevealView } from "@/lib/challenge/game";
import type { BoardView, CareerPoint, ScoreMode } from "@/lib/challenge/score-types";
import { formatNumber, formatPct, toneClass } from "@/lib/format";
import { cn } from "@/lib/utils";

const ACCOUNT_COLOR = "#003778";
const HOLD_COLOR = "#c46b1a";
const BENCH_COLOR = "#808080";
const UP_COLOR = "#b4332a";
const DOWN_COLOR = "#1d6b45";

function signedPct(value: number | null): string {
  if (value == null) return "—";
  return formatPct(value);
}

function MetricStat({
  label,
  value,
  tone,
  sub,
}: {
  label: string;
  value: string;
  tone?: number | null;
  sub?: string;
}) {
  const color =
    tone == null || Number.isNaN(tone) || Math.abs(tone) < 1e-12
      ? "text-foreground"
      : tone > 0
        ? "text-up"
        : "text-down";
  return (
    <div className="min-w-0">
      <div className="text-[11px] text-muted-foreground">{label}</div>
      <div className={cn("truncate text-sm tabular-nums", color)}>{value}</div>
      {sub && <div className="truncate text-[11px] tabular-nums text-muted-foreground">{sub}</div>}
    </div>
  );
}

// ---------- 1. 单局收益曲线与最大回撤弹窗 ----------

export type CurveDialogTarget = {
  gameId: string;
  mode: ScoreMode;
  rank?: number | null;
  total?: number | null;
  beatenPct?: number | null;
  /** 结算/复盘页已拿到 reveal 时直接传入，零额外请求 */
  reveal?: RevealView | null;
};

type CachedReveal = {
  reveal: RevealView;
  beatenPct: number | null;
};

export function ChallengeCurveDialog({
  open,
  onOpenChange,
  target,
  playerId,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  target: CurveDialogTarget | null;
  playerId?: string | null;
}) {
  const cacheRef = useRef<Map<string, CachedReveal>>(new Map());
  const [reveal, setReveal] = useState<RevealView | null>(null);
  const [rankInfo, setRankInfo] = useState<{ rank: number; total: number; beatenPct: number | null } | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open || !target) return;
    setError(null);
    if (target.rank != null && target.total != null) {
      setRankInfo({ rank: target.rank, total: target.total, beatenPct: target.beatenPct ?? null });
    } else {
      setRankInfo(null);
    }

    if (target.reveal) {
      setReveal(target.reveal);
      setLoading(false);
      return;
    }

    const key = `${target.mode}:${target.gameId}`;
    const cached = cacheRef.current.get(key);
    if (cached) {
      setReveal(cached.reveal);
      if (target.rank != null && target.total != null) {
        setRankInfo({ rank: target.rank, total: target.total, beatenPct: cached.beatenPct });
      }
      setLoading(false);
      return;
    }

    if (!playerId) {
      setError("缺少玩家标识，无法回放该局。");
      return;
    }

    let cancelled = false;
    setLoading(true);
    setReveal(null);

    Promise.all([
      fetchReplay({ id: target.gameId, playerId, mode: target.mode }).then((stored) =>
        fetchChallengeView({
          id: stored.id,
          step: 20,
          orders: stored.orders,
          token: stored.token,
          reveal: true,
          mode: target.mode,
        }),
      ),
      fetchBoard({ id: target.gameId, playerId, mode: target.mode }).catch(() => null),
    ])
      .then(([view, board]) => {
        if (cancelled) return;
        if (!view.reveal) {
          setError("未能还原这局的收益曲线。");
          return;
        }
        const beatenPct = board?.me.beatenPct ?? null;
        cacheRef.current.set(key, { reveal: view.reveal, beatenPct });
        setReveal(view.reveal);
        if (board) {
          setRankInfo({ rank: board.me.rank, total: board.total, beatenPct });
        } else if (target.rank != null && target.total != null) {
          setRankInfo({ rank: target.rank, total: target.total, beatenPct: null });
        }
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : "收益曲线加载失败。");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [open, target, playerId]);

  const curve = reveal?.curve ?? null;
  const excessVsHold =
    reveal && reveal.holdReturn != null ? reveal.playerReturn - reveal.holdReturn : null;
  const ddSub =
    curve && curve.maxDrawdown != null && curve.maxDrawdown < 0 && curve.maxDrawdownPeakT != null && curve.maxDrawdownTroughT != null
      ? `第 ${curve.maxDrawdownPeakT}→${curve.maxDrawdownTroughT} 天`
      : curve && curve.maxDrawdown === 0
        ? "全程无回撤"
        : undefined;
  const beatenSub =
    rankInfo && rankInfo.total >= 2 && rankInfo.beatenPct != null
      ? `跑赢 ${Math.round(rankInfo.beatenPct * 1000) / 10}% 玩家`
      : rankInfo && rankInfo.total === 1
        ? "仅你 1 人作答"
        : undefined;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto p-4 sm:max-w-3xl sm:p-6">
        <DialogHeader>
          <DialogTitle>
            单局收益曲线
            {target && (
              <span className="ml-2 font-mono text-sm font-normal tracking-widest text-muted-foreground">
                {target.gameId}
              </span>
            )}
          </DialogTitle>
          <DialogDescription>
            {reveal ? (
              <>
                {target?.mode === "margin" ? "两融 · " : ""}
                {reveal.name} {reveal.code} · {reveal.startDate} 至 {reveal.endDate}（第 0~20 交易日收盘回放）
              </>
            ) : (
              "按第 0 至 20 个交易日收盘价回放账户净值，对照买入持有与沪深300全收益。"
            )}
          </DialogDescription>
        </DialogHeader>

        {loading && <p className="py-6 text-sm text-muted-foreground">正在回放该局 20 日收益曲线……</p>}
        {error && <p className="text-sm text-up">{error}</p>}

        {reveal && curve && !loading && (
          <>
            <div className="grid grid-cols-3 gap-x-3 gap-y-2 sm:grid-cols-6 sm:gap-x-4 sm:gap-y-2.5">
              <MetricStat label="本局收益" value={signedPct(reveal.playerReturn)} tone={reveal.playerReturn} />
              <MetricStat label="最大回撤" value={signedPct(curve.maxDrawdown)} tone={curve.maxDrawdown} sub={ddSub} />
              <MetricStat
                label="了结胜率"
                value={curve.winRate == null ? "—" : `${(curve.winRate * 100).toFixed(1)}%`}
                sub={curve.closedTrades > 0 ? `${curve.closedTrades} 笔平仓` : "无平仓"}
              />
              <MetricStat
                label="买入持有"
                value={signedPct(reveal.holdReturn)}
                tone={reveal.holdReturn}
                sub={excessVsHold == null ? undefined : `超额 ${signedPct(excessVsHold)}`}
              />
              <MetricStat label="沪深300同期" value={signedPct(reveal.benchReturn)} tone={reveal.benchReturn} />
              <MetricStat
                label="局号排名"
                value={rankInfo ? `第 ${rankInfo.rank} / ${rankInfo.total}` : "—"}
                sub={beatenSub}
              />
            </div>

            <div className="flex flex-wrap items-center gap-4 text-xs text-muted-foreground">
              <span className="flex items-center gap-1.5">
                <span className="inline-block h-0.5 w-4" style={{ backgroundColor: ACCOUNT_COLOR }} />
                我的收益
              </span>
              <span className="flex items-center gap-1.5">
                <span className="inline-block w-4 border-t-2 border-dashed" style={{ borderColor: HOLD_COLOR }} />
                买入持有
              </span>
              <span className="flex items-center gap-1.5">
                <span className="inline-block h-0.5 w-4" style={{ backgroundColor: BENCH_COLOR }} />
                沪深300全收益
              </span>
            </div>

            <SingleGameEquityChart curve={curve} />
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

function SingleGameEquityChart({ curve }: { curve: ChallengeEquityCurve }) {
  const ref = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<{ point: ChallengeEquityPoint; drawdown: number } | null>(null);

  useEffect(() => {
    const element = ref.current;
    if (!element || curve.points.length === 0) return;

    // 预计算每一天相对截至当日峰值的回撤，供悬停提示显示
    let peak = curve.points[0].equity;
    const byDate = new Map<string, { point: ChallengeEquityPoint; drawdown: number }>();
    for (const pt of curve.points) {
      if (pt.equity > peak) peak = pt.equity;
      const drawdown = peak > 0 ? (pt.equity - peak) / peak : 0;
      byDate.set(pt.date, { point: pt, drawdown });
    }

    const chart: IChartApi = createChart(element, {
      autoSize: true,
      layout: {
        background: { type: ColorType.Solid, color: "#faf7f1" },
        textColor: "#6f675c",
        fontFamily: '"PingFang SC","Microsoft YaHei","Noto Sans SC",sans-serif',
        attributionLogo: false,
      },
      grid: {
        vertLines: { visible: false },
        horzLines: { visible: false },
      },
      rightPriceScale: { borderColor: "#ddd4c4" },
      timeScale: { borderColor: "#ddd4c4", rightOffset: 1 },
      crosshair: { mode: CrosshairMode.Normal },
      localization: {
        priceFormatter: (value: number) => `${(value * 100).toFixed(2)}%`,
      },
    });

    const accountSeries = chart.addLineSeries({
      color: ACCOUNT_COLOR,
      lineWidth: 2,
      priceLineVisible: false,
      lastValueVisible: true,
    });
    const holdSeries = chart.addLineSeries({
      color: HOLD_COLOR,
      lineWidth: 2,
      lineStyle: LineStyle.Dashed,
      priceLineVisible: false,
      lastValueVisible: true,
    });
    const benchSeries = chart.addLineSeries({
      color: BENCH_COLOR,
      lineWidth: 1,
      priceLineVisible: false,
      lastValueVisible: true,
    });

    accountSeries.setData(curve.points.map((pt) => ({ time: pt.date as Time, value: pt.returnPct })));
    holdSeries.setData(
      curve.points
        .filter((pt) => pt.holdReturnPct != null)
        .map((pt) => ({ time: pt.date as Time, value: pt.holdReturnPct as number })),
    );
    benchSeries.setData(
      curve.points
        .filter((pt) => pt.benchReturnPct != null)
        .map((pt) => ({ time: pt.date as Time, value: pt.benchReturnPct as number })),
    );

    const onMove = (param: MouseEventParams) => {
      if (param.time == null) {
        setHover(null);
        return;
      }
      const date = typeof param.time === "string" ? param.time.slice(0, 10) : null;
      setHover(date ? (byDate.get(date) ?? null) : null);
    };
    chart.subscribeCrosshairMove(onMove);
    chart.timeScale().fitContent();

    return () => {
      chart.unsubscribeCrosshairMove(onMove);
      chart.remove();
      setHover(null);
    };
  }, [curve]);

  return (
    <div>
      {/* 手机端固定在图上方的紧凑读数条，避免手指按住曲线时遮挡 */}
      <div className="mb-1.5 min-h-[20px] text-[11px] tabular-nums text-muted-foreground sm:hidden">
        {hover ? (
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5">
            <span className="text-foreground">
              {hover.point.date}（T+{hover.point.t}）
            </span>
            <span style={{ color: ACCOUNT_COLOR }}>我 {formatPct(hover.point.returnPct)}</span>
            <span className={toneClass(hover.drawdown)}>回撤 {formatPct(hover.drawdown)}</span>
            <span style={{ color: HOLD_COLOR }}>
              持有 {hover.point.holdReturnPct == null ? "—" : formatPct(hover.point.holdReturnPct)}
            </span>
          </div>
        ) : (
          <span>按住或左右滑动曲线可查看每日净值与回撤</span>
        )}
      </div>
      <div className="relative h-[220px] w-full sm:h-[280px]">
        <div ref={ref} className="h-full w-full" />
        {hover && (
          <div className="pointer-events-none absolute right-3 top-3 z-10 hidden min-w-[185px] rounded-md border border-border bg-card/95 px-2.5 py-2 text-xs shadow-sm sm:block">
            <p className="text-foreground">
              {hover.point.date}
              <span className="ml-1.5 text-muted-foreground">第 {hover.point.t} 天</span>
            </p>
            <dl className="mt-1.5 grid grid-cols-[auto_1fr] gap-x-4 gap-y-0.5 tabular-nums">
              <Fragment>
                <dt className="text-muted-foreground">我的收益</dt>
                <dd className="text-right" style={{ color: ACCOUNT_COLOR }}>
                  {formatPct(hover.point.returnPct)}
                </dd>
                <dt className="text-muted-foreground">净资产</dt>
                <dd className="text-right text-foreground">{formatNumber(hover.point.equity / 10000, 2)} 万</dd>
                <dt className="text-muted-foreground">当日回撤</dt>
                <dd className={cn("text-right", toneClass(hover.drawdown))}>{formatPct(hover.drawdown)}</dd>
                <dt className="text-muted-foreground">买入持有</dt>
                <dd className="text-right" style={{ color: HOLD_COLOR }}>
                  {hover.point.holdReturnPct == null ? "—" : formatPct(hover.point.holdReturnPct)}
                </dd>
                <dt className="text-muted-foreground">沪深300</dt>
                <dd className="text-right" style={{ color: BENCH_COLOR }}>
                  {hover.point.benchReturnPct == null ? "—" : formatPct(hover.point.benchReturnPct)}
                </dd>
              </Fragment>
            </dl>
          </div>
        )}
      </div>
    </div>
  );
}

// ---------- 2. 跨局历史曲线（我的战绩页） ----------

type CareerChartView = "cum" | "return" | "excess";

export function CareerHistorySection({
  history,
  cumReturn,
  maxDrawdown,
  onSelectGame,
}: {
  history: CareerPoint[];
  cumReturn: number | null;
  maxDrawdown: number | null;
  onSelectGame: (point: CareerPoint) => void;
}) {
  const [view, setView] = useState<CareerChartView>("cum");
  const [hover, setHover] = useState<CareerPoint | null>(null);
  const [hoverOrigin, setHoverOrigin] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const onSelectRef = useRef(onSelectGame);
  onSelectRef.current = onSelectGame;

  useEffect(() => {
    const element = ref.current;
    if (!element || history.length < 2) return;

    const byIndex = new Map<number, CareerPoint>();
    for (const pt of history) byIndex.set(pt.index, pt);

    const chart: IChartApi = createChart(element, {
      autoSize: true,
      layout: {
        background: { type: ColorType.Solid, color: "#faf7f1" },
        textColor: "#6f675c",
        fontFamily: '"PingFang SC","Microsoft YaHei","Noto Sans SC",sans-serif',
        attributionLogo: false,
      },
      grid: {
        vertLines: { visible: false },
        horzLines: { visible: false },
      },
      rightPriceScale: { borderColor: "#ddd4c4" },
      timeScale: {
        borderColor: "#ddd4c4",
        rightOffset: 1,
        tickMarkFormatter: (time: Time) => {
          if (typeof time !== "number") return "";
          const n = Math.round(time);
          return n === 0 ? "起点" : `第${n}局`;
        },
      },
      crosshair: { mode: CrosshairMode.Normal },
      localization: {
        priceFormatter: (value: number) => `${(value * 100).toFixed(2)}%`,
        timeFormatter: (time: Time) => {
          if (typeof time !== "number") return String(time);
          const n = Math.round(time);
          return n === 0 ? "起点" : `第 ${n} 局`;
        },
      },
    });

    if (view === "cum") {
      const accountSeries = chart.addLineSeries({
        color: ACCOUNT_COLOR,
        lineWidth: 2,
        priceLineVisible: false,
        lastValueVisible: true,
      });
      const holdSeries = chart.addLineSeries({
        color: HOLD_COLOR,
        lineWidth: 2,
        lineStyle: LineStyle.Dashed,
        priceLineVisible: false,
        lastValueVisible: true,
      });
      const benchSeries = chart.addLineSeries({
        color: BENCH_COLOR,
        lineWidth: 1,
        priceLineVisible: false,
        lastValueVisible: true,
      });

      accountSeries.setData([
        { time: 0 as UTCTimestamp, value: 0 },
        ...history.map((pt) => ({ time: pt.index as UTCTimestamp, value: pt.cumReturn })),
      ]);

      const holdPts = history.filter((pt) => pt.cumHoldReturn != null);
      if (holdPts.length > 0) {
        holdSeries.setData([
          { time: 0 as UTCTimestamp, value: 0 },
          ...holdPts.map((pt) => ({ time: pt.index as UTCTimestamp, value: pt.cumHoldReturn as number })),
        ]);
      }

      const benchPts = history.filter((pt) => pt.cumBenchReturn != null);
      if (benchPts.length > 0) {
        benchSeries.setData([
          { time: 0 as UTCTimestamp, value: 0 },
          ...benchPts.map((pt) => ({ time: pt.index as UTCTimestamp, value: pt.cumBenchReturn as number })),
        ]);
      }
    } else {
      const hist = chart.addHistogramSeries({
        priceLineVisible: false,
        lastValueVisible: false,
      });
      const bars = history
        .map((pt) => {
          const val = view === "return" ? pt.playerReturn : pt.holdReturn == null ? null : pt.playerReturn - pt.holdReturn;
          if (val == null) return null;
          return {
            time: pt.index as UTCTimestamp,
            value: val,
            color: val >= 0 ? UP_COLOR : DOWN_COLOR,
          };
        })
        .filter((x): x is { time: UTCTimestamp; value: number; color: string } => x !== null);
      hist.setData(bars);
    }

    const onMove = (param: MouseEventParams) => {
      if (typeof param.time !== "number") {
        setHover(null);
        setHoverOrigin(false);
        return;
      }
      const idx = Math.round(param.time);
      if (idx === 0) {
        setHover(null);
        setHoverOrigin(true);
      } else {
        setHoverOrigin(false);
        setHover(byIndex.get(idx) ?? null);
      }
    };

    const onClick = (param: MouseEventParams) => {
      if (typeof param.time !== "number") return;
      const pt = byIndex.get(Math.round(param.time));
      if (pt) onSelectRef.current(pt);
    };

    chart.subscribeCrosshairMove(onMove);
    chart.subscribeClick(onClick);
    chart.timeScale().fitContent();

    return () => {
      chart.unsubscribeCrosshairMove(onMove);
      chart.unsubscribeClick(onClick);
      chart.remove();
      setHover(null);
      setHoverOrigin(false);
    };
  }, [history, view]);

  if (history.length < 2) return null;

  return (
    <section className="mt-4 border border-border bg-card p-3 sm:mt-6 sm:p-4" aria-label="跨局历史曲线">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-sm font-medium text-foreground">
            跨局历史曲线
            <span className="ml-2 text-xs font-normal text-muted-foreground">
              共 {history.length} 局<span className="hidden sm:inline"> · 点击图上任意一局看单局 20 日曲线</span>
            </span>
          </h2>
          <p className="mt-0.5 text-xs text-muted-foreground">
            按游玩先后连乘滚存净值
            {cumReturn != null && (
              <>
                {" "}· 累计收益 <span className={cn("tabular-nums", toneClass(cumReturn))}>{formatPct(cumReturn)}</span>
              </>
            )}
            {maxDrawdown != null && (
              <>
                {" "}· 跨局最大回撤 <span className={cn("tabular-nums", toneClass(maxDrawdown))}>{formatPct(maxDrawdown)}</span>
              </>
            )}
          </p>
        </div>
        <div className="flex items-center gap-1.5" role="tablist" aria-label="跨局曲线视图">
          {(
            [
              { id: "cum", label: "累计净值" },
              { id: "return", label: "逐局收益" },
              { id: "excess", label: "逐局超额" },
            ] as const
          ).map((tab) => (
            <Button
              key={tab.id}
              type="button"
              size="xs"
              role="tab"
              aria-selected={view === tab.id}
              variant={view === tab.id ? "default" : "outline"}
              onClick={() => setView(tab.id)}
            >
              {tab.label}
            </Button>
          ))}
        </div>
      </div>

      {view === "cum" && (
        <div className="mt-2 flex flex-wrap items-center gap-4 text-xs text-muted-foreground">
          <span className="flex items-center gap-1.5">
            <span className="inline-block h-0.5 w-4" style={{ backgroundColor: ACCOUNT_COLOR }} />
            我的累计净值
          </span>
          <span className="flex items-center gap-1.5">
            <span className="inline-block w-4 border-t-2 border-dashed" style={{ borderColor: HOLD_COLOR }} />
            每局买入持有
          </span>
          <span className="flex items-center gap-1.5">
            <span className="inline-block h-0.5 w-4" style={{ backgroundColor: BENCH_COLOR }} />
            同期沪深300
          </span>
        </div>
      )}

      {/* 手机端固定在图上方的紧凑读数条 */}
      <div className="mt-2 min-h-[20px] text-[11px] tabular-nums text-muted-foreground sm:hidden">
        {hover ? (
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5">
            <span className="text-foreground">
              第{hover.index}局 {hover.stockName}
            </span>
            <span className={toneClass(hover.playerReturn)}>单局 {formatPct(hover.playerReturn)}</span>
            <span style={{ color: ACCOUNT_COLOR }}>累计 {formatPct(hover.cumReturn)}</span>
            <span>第{hover.rank}/{hover.total}</span>
          </div>
        ) : hoverOrigin ? (
          <span className="text-foreground">起点 · 0.00%</span>
        ) : (
          <span>点击或按住图上任意一局可查看详情</span>
        )}
      </div>

      <div className="relative mt-1.5 h-[200px] w-full sm:mt-2 sm:h-[240px]">
        <div ref={ref} className="h-full w-full cursor-pointer" />
        {hoverOrigin && (
          <div className="pointer-events-none absolute right-3 top-3 z-10 hidden rounded-md border border-border bg-card/95 px-2.5 py-1.5 text-xs shadow-sm sm:block">
            <p className="text-foreground">起点 · 0.00%</p>
          </div>
        )}
        {hover && (
          <div className="pointer-events-none absolute right-3 top-3 z-10 hidden min-w-[200px] rounded-md border border-border bg-card/95 px-2.5 py-2 text-xs shadow-sm sm:block">
            <p className="text-foreground">
              第 {hover.index} 局 · <span className="font-mono">{hover.gameId}</span>
            </p>
            <p className="text-[11px] text-muted-foreground">
              {hover.stockName} {hover.code} · {hover.startDate}
            </p>
            <dl className="mt-1.5 grid grid-cols-[auto_1fr] gap-x-4 gap-y-0.5 tabular-nums">
              <Fragment>
                <dt className="text-muted-foreground">本局排名</dt>
                <dd className="text-right text-foreground">
                  第 {hover.rank} / {hover.total}
                </dd>
                <dt className="text-muted-foreground">本局收益</dt>
                <dd className={cn("text-right", toneClass(hover.playerReturn))}>{formatPct(hover.playerReturn)}</dd>
                <dt className="text-muted-foreground">买入持有</dt>
                <dd className={cn("text-right", toneClass(hover.holdReturn))}>
                  {hover.holdReturn == null ? "—" : formatPct(hover.holdReturn)}
                </dd>
                <dt className="text-muted-foreground">本局超额</dt>
                <dd className={cn("text-right", toneClass(hover.holdReturn == null ? null : hover.playerReturn - hover.holdReturn))}>
                  {hover.holdReturn == null ? "—" : formatPct(hover.playerReturn - hover.holdReturn)}
                </dd>
                <dt className="text-muted-foreground">累计净值</dt>
                <dd className="text-right" style={{ color: ACCOUNT_COLOR }}>
                  {formatPct(hover.cumReturn)}
                </dd>
              </Fragment>
            </dl>
          </div>
        )}
      </div>
    </section>
  );
}

// ---------- 3. 单局排行榜弹窗（点战绩列表里的「第 X / Y」打开） ----------

export function GameBoardDialog({
  open,
  onOpenChange,
  gameId,
  mode,
  playerId,
  stockLabel,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  gameId: string | null;
  mode: ScoreMode;
  playerId: string | null;
  stockLabel?: string;
}) {
  const [board, setBoard] = useState<BoardView | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open || !gameId || !playerId) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    setBoard(null);
    fetchBoard({ id: gameId, playerId, mode })
      .then((res) => {
        if (!cancelled) setBoard(res);
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : "排行榜加载失败。");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, gameId, mode, playerId]);

  const beaten = board?.me.beatenPct == null ? null : Math.round(board.me.beatenPct * 1000) / 10;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto p-4 sm:max-w-xl sm:p-6">
        <DialogHeader>
          <DialogTitle>
            {mode === "margin" ? "两融榜 · " : ""}局号排名{" "}
            {gameId && <span className="font-mono text-sm font-normal tracking-widest text-muted-foreground">{gameId}</span>}
          </DialogTitle>
          <DialogDescription>{stockLabel ?? "按本局号各玩家首次提交的 20 日收益率排序。"}</DialogDescription>
        </DialogHeader>

        {loading && <p className="py-4 text-sm text-muted-foreground">正在加载排行榜……</p>}
        {error && <p className="text-sm text-up">{error}</p>}

        {board && !loading && (
          <div>
            <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2 border-b border-border pb-2 text-sm">
              <p>
                你的名次：<span className="font-mono text-lg tabular-nums">第 {board.me.rank} 名</span>
                <span className="ml-1 text-muted-foreground">/ {board.total} 人</span>
              </p>
              <p className="text-muted-foreground">
                {beaten == null ? "你是该局号目前唯一的玩家" : `跑赢了 ${beaten}% 的玩家`}
              </p>
            </div>

            <table className="w-full text-sm tabular-nums">
              <thead className="text-left text-xs text-muted-foreground">
                <tr>
                  <th className="py-1 pr-3 font-normal">名次</th>
                  <th className="py-1 pr-3 font-normal">昵称</th>
                  <th className="py-1 pr-3 text-right font-normal">收益</th>
                  <th className="py-1 pr-3 text-right font-normal">买入持有</th>
                  <th className="py-1 text-right font-normal">笔数</th>
                </tr>
              </thead>
              <tbody>
                {board.top.map((row) => (
                  <tr
                    key={`${row.rank}-${row.nickname}-${row.playerReturn}`}
                    className={cn("border-t border-border/60", row.isMe && "bg-muted font-medium")}
                  >
                    <td className="py-1.5 pr-3">{row.rank}</td>
                    <td className="py-1.5 pr-3">
                      {row.nickname}
                      {row.isMe && <span className="ml-1 text-xs text-muted-foreground">（你）</span>}
                    </td>
                    <td className={cn("py-1.5 pr-3 text-right", toneClass(row.playerReturn))}>{formatPct(row.playerReturn)}</td>
                    <td className={cn("py-1.5 pr-3 text-right", toneClass(row.holdReturn))}>
                      {row.holdReturn == null ? "—" : formatPct(row.holdReturn)}
                    </td>
                    <td className="py-1.5 text-right">{row.tradeCount}</td>
                  </tr>
                ))}
                {!board.top.some((row) => row.isMe) && (
                  <tr className="border-t border-dashed border-border bg-muted font-medium">
                    <td className="py-1.5 pr-3">{board.me.rank}</td>
                    <td className="py-1.5 pr-3">
                      你<span className="ml-1 text-xs text-muted-foreground">（榜外）</span>
                    </td>
                    <td className={cn("py-1.5 pr-3 text-right", toneClass(board.me.playerReturn))}>
                      {formatPct(board.me.playerReturn)}
                    </td>
                    <td className={cn("py-1.5 pr-3 text-right", toneClass(board.me.holdReturn))}>
                      {board.me.holdReturn == null ? "—" : formatPct(board.me.holdReturn)}
                    </td>
                    <td className="py-1.5 text-right">{board.me.tradeCount}</td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
