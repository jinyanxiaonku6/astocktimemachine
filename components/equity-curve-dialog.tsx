"use client";

import { Fragment, useEffect, useRef, useState } from "react";
import {
  ColorType,
  CrosshairMode,
  createChart,
  type IChartApi,
  type MouseEventParams,
  type Time,
} from "lightweight-charts";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { formatPct } from "@/lib/format";
import {
  buildEquityCurve,
  type Account,
  type EquityCurve,
  type EquityPoint,
} from "@/lib/paper-trading";
import { cn } from "@/lib/utils";

const ACCOUNT_COLOR = "#003778";
const BENCH_COLOR = "#808080";

function signedPct(value: number | null): string {
  if (value == null) return "—";
  return formatPct(value);
}

function Stat({ label, value, tone }: { label: string; value: string; tone?: number | null }) {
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
    </div>
  );
}

export function EquityCurveDialog({
  open,
  onOpenChange,
  account,
  asOf,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  account: Account;
  asOf: string;
}) {
  const [curve, setCurve] = useState<EquityCurve | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!open) return;
    const first = account.trades.filter((trade) => trade.date <= asOf).map((trade) => trade.date).sort()[0];
    if (!first) {
      setCurve(buildEquityCurve(account, asOf, [], {}, []));
      setError(null);
      setLoading(false);
      return;
    }
    const codes = [...new Set(account.trades.filter((trade) => trade.date <= asOf).map((trade) => trade.code))];
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    const params = new URLSearchParams({ from: first, to: asOf, codes: codes.join(",") });
    fetch(`/api/paper-history?${params}`, { signal: controller.signal, cache: "no-store" })
      .then(async (response) => {
        const body = await response.json();
        if (!response.ok) throw new Error(body.message || "收益曲线没有加载出来。");
        if (controller.signal.aborted) return;
        const history = body as {
          days: string[];
          stocks: Record<string, { date: string; close: number }[]>;
          benchmark: { date: string; close: number }[];
          actions?: {
            code: string;
            exDate: string;
            recordDate: string | null;
            payDate: string | null;
            cashPer10: number;
            bonusPer10: number;
            transferPer10: number;
            rightsPer10: number;
            rightsPrice: number | null;
          }[];
        };
        const days = history.days.filter((day) => day <= asOf);
        const actions = (history.actions ?? []).map((item) => ({
          code: item.code,
          exDate: item.exDate,
          recordDate: item.recordDate,
          payDate: item.payDate,
          cashPer10: item.cashPer10,
          bonusPer10: item.bonusPer10,
          transferPer10: item.transferPer10,
          rightsPer10: item.rightsPer10,
          rightsPrice: item.rightsPrice,
        }));
        setCurve(buildEquityCurve(account, asOf, days, history.stocks, history.benchmark, actions));
      })
      .catch((reason: unknown) => {
        if (reason instanceof DOMException && reason.name === "AbortError") return;
        if (!controller.signal.aborted) {
          setError(reason instanceof Error ? reason.message : "收益曲线没有加载出来。");
          setCurve(null);
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [open, account, asOf]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>账户收益率曲线</DialogTitle>
          <DialogDescription>从首笔成交日到 {asOf}，按每个交易日收盘回放。灰色线是同期沪深300全收益指数。</DialogDescription>
        </DialogHeader>
        {loading && <p className="text-sm text-muted-foreground">正在计算收益曲线…</p>}
        {error && <p className="text-sm text-up">{error}</p>}
        {curve && !loading && (
          <>
            <div className="grid grid-cols-2 gap-x-4 gap-y-2 sm:grid-cols-5">
              <Stat label="累计收益" value={signedPct(curve.totalReturn)} tone={curve.totalReturn} />
              <Stat label="年化收益" value={signedPct(curve.annualized)} tone={curve.annualized} />
              <Stat label="最大回撤" value={signedPct(curve.maxDrawdown)} tone={curve.maxDrawdown} />
              <Stat label="胜率" value={curve.winRate == null ? "—" : `${(curve.winRate * 100).toFixed(1)}%`} />
              <Stat label="沪深300全收益同期" value={signedPct(curve.benchReturn)} tone={curve.benchReturn} />
            </div>
            {curve.points.length === 0 ? (
              <p className="text-sm text-muted-foreground">这一段没有可画的净值。</p>
            ) : (
              <EquityChart points={curve.points} />
            )}
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

function EquityChart({ points }: { points: EquityPoint[] }) {
  const ref = useRef<HTMLDivElement>(null);
  const tooltipRef = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<EquityPoint | null>(null);

  useEffect(() => {
    const element = ref.current;
    if (!element || points.length === 0) return;
    const byDate = new Map(points.map((point) => [point.date, point]));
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
      timeScale: { borderColor: "#ddd4c4", rightOffset: 2 },
      crosshair: { mode: CrosshairMode.Normal },
      localization: {
        priceFormatter: (value: number) => `${(value * 100).toFixed(2)}%`,
      },
    });
    const account = chart.addLineSeries({
      color: ACCOUNT_COLOR,
      lineWidth: 2,
      priceLineVisible: false,
      lastValueVisible: true,
    });
    const bench = chart.addLineSeries({
      color: BENCH_COLOR,
      lineWidth: 1,
      priceLineVisible: false,
      lastValueVisible: true,
    });
    account.setData(points.map((point) => ({ time: point.date as Time, value: point.returnPct })));
    bench.setData(
      points
        .filter((point) => point.benchReturnPct != null)
        .map((point) => ({ time: point.date as Time, value: point.benchReturnPct as number })),
    );
    const onMove = (param: MouseEventParams) => {
      if (param.time == null) {
        setHover(null);
        return;
      }
      const date = typeof param.time === "string" ? param.time.slice(0, 10) : null;
      setHover(date ? byDate.get(date) ?? null : null);
    };
    chart.subscribeCrosshairMove(onMove);
    chart.timeScale().fitContent();
    return () => {
      chart.unsubscribeCrosshairMove(onMove);
      chart.remove();
      setHover(null);
    };
  }, [points]);

  return (
    <div className="relative h-[280px] w-full">
      <div ref={ref} className="h-full w-full" />
      {hover && (
        <div
          ref={tooltipRef}
          className="pointer-events-none absolute right-3 top-3 z-10 min-w-[160px] rounded-md border border-border bg-card/95 px-2.5 py-2 text-xs shadow-sm"
        >
          <p className="text-foreground">{hover.date}</p>
          <dl className="mt-1.5 grid grid-cols-[auto_1fr] gap-x-4 gap-y-0.5">
            <Fragment>
              <dt className="text-muted-foreground">账户</dt>
              <dd className="text-right tabular-nums" style={{ color: ACCOUNT_COLOR }}>
                {formatPct(hover.returnPct)}
              </dd>
              <dt className="text-muted-foreground">沪深300</dt>
              <dd className="text-right tabular-nums" style={{ color: BENCH_COLOR }}>
                {hover.benchReturnPct == null ? "—" : formatPct(hover.benchReturnPct)}
              </dd>
            </Fragment>
          </dl>
        </div>
      )}
    </div>
  );
}

export function EquityCurveButton({ account, asOf }: { account: Account; asOf: string }) {
  const [open, setOpen] = useState(false);
  const hasTrades = account.trades.some((trade) => trade.date <= asOf);
  return (
    <>
      <Button type="button" variant="outline" size="sm" disabled={!hasTrades} onClick={() => setOpen(true)}>
        收益曲线
      </Button>
      <EquityCurveDialog open={open} onOpenChange={setOpen} account={account} asOf={asOf} />
    </>
  );
}
