"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { EquityCurveButton } from "@/components/equity-curve-dialog";
import type { CorporateAction } from "@/lib/corporate-actions";
import { cn } from "@/lib/utils";
import { formatNumber, formatPct, toneClass } from "@/lib/format";
import {
  LOT_SIZE,
  calcFees,
  holdingOf,
  isReadOnly,
  lastTradeDate,
  loadAccount,
  markToMarket,
  maxBuyLots,
  maxSellLots,
  placeOrder,
  quickLots,
  resetAccount,
  round2,
  saveAccount,
  setInitialCash,
  stateAt,
  visibleTrades,
  type Account,
  type MarkPrice,
  type OrderSide,
} from "@/lib/paper-trading";

export type PaperTradingPanelProps = {
  /** 当前选中的个股，未选个股时为 null */
  code: string | null;
  name: string;
  date: string | null;
  close: number | null;
  sessionReady: boolean;
  tradeReady: boolean;
  suspended: boolean;
  delisted: boolean;
  hasBar: boolean;
  quotes: Record<string, MarkPrice>;
  onAccountChange?: (account: Account) => void;
  onSelectStock?: (code: string) => void;
  dateControls?: ReactNode;
};

const FRACTIONS = [
  { label: "1/4仓", value: 0.25 },
  { label: "半仓", value: 0.5 },
  { label: "全仓", value: 1 },
];

function money(value: number | null): string {
  return value == null ? "—" : formatNumber(value);
}

function signedMoney(value: number | null): string {
  if (value == null) return "—";
  return `${value > 0 ? "+" : ""}${formatNumber(value)}`;
}

function Metric({ label, value, tone, sub }: { label: string; value: string; tone?: string; sub?: string }) {
  return (
    <div className="min-w-0">
      <div className="text-[11px] text-muted-foreground">{label}</div>
      <div className={cn("truncate text-sm tabular-nums", tone)}>{value}</div>
      {sub !== undefined && <div className={cn("truncate text-[11px] tabular-nums", tone)}>{sub}</div>}
    </div>
  );
}

export function PaperTradingPanel({
  code,
  name,
  date,
  close,
  sessionReady,
  tradeReady,
  suspended,
  delisted,
  hasBar,
  quotes,
  onAccountChange,
  onSelectStock,
  dateControls,
}: PaperTradingPanelProps) {
  const [account, setAccount] = useState<Account | null>(null);
  const [lots, setLots] = useState("1");
  const [cashText, setCashText] = useState("");
  const [message, setMessage] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const [resetOpen, setResetOpen] = useState(false);
  const [actions, setActions] = useState<CorporateAction[]>([]);

  const onAccountChangeRef = useRef(onAccountChange);
  onAccountChangeRef.current = onAccountChange;

  useEffect(() => {
    const next = loadAccount();
    setAccount(next);
    setCashText(String(next.initialCash));
    onAccountChangeRef.current?.(next);
  }, []);

  useEffect(() => {
    if (!account || !date) {
      setActions([]);
      return;
    }
    const userTrades = account.trades.filter((trade) => trade.side === "buy" || trade.side === "sell");
    if (userTrades.length === 0) {
      setActions([]);
      return;
    }
    const first = userTrades.map((trade) => trade.date).reduce((min, value) => (value < min ? value : min));
    const codes = [...new Set(userTrades.map((trade) => trade.code))];
    const controller = new AbortController();
    const params = new URLSearchParams({ from: first, to: date, codes: codes.join(",") });
    fetch(`/api/paper-history?${params}`, { signal: controller.signal, cache: "no-store" })
      .then(async (response) => {
        const body = await response.json();
        if (!response.ok || controller.signal.aborted) return;
        const rows = (body.actions ?? []) as CorporateAction[];
        setActions(
          rows.map((row) => ({
            code: row.code,
            exDate: row.exDate,
            recordDate: row.recordDate ?? null,
            payDate: row.payDate ?? null,
            cashPer10: row.cashPer10 ?? 0,
            bonusPer10: row.bonusPer10 ?? 0,
            transferPer10: row.transferPer10 ?? 0,
            rightsPer10: row.rightsPer10 ?? 0,
            rightsPrice: row.rightsPrice ?? null,
          })),
        );
      })
      .catch(() => {
        if (!controller.signal.aborted) setActions([]);
      });
    return () => controller.abort();
  }, [account, date]);

  function commit(next: Account) {
    try {
      saveAccount(next);
    } catch {
      setMessage({ tone: "error", text: "浏览器没有保存成功，刷新后这笔记录可能丢失。" });
    }
    setAccount(next);
    onAccountChangeRef.current?.(next);
  }

  if (!account || !date) {
    return (
      <section className="flex h-full min-h-0 flex-col bg-card px-3 py-3" aria-label="模拟买卖">
        <h3 className="font-serif text-base">模拟买卖</h3>
        <p className="mt-2 text-xs text-muted-foreground">{date ? "正在读取模拟账户…" : "等待观察日…"}</p>
        {dateControls ? <div className="mt-3">{dateControls}</div> : null}
      </section>
    );
  }

  const priced = close != null && close > 0;
  const state = stateAt(account, date, actions);
  const view = markToMarket(account, date, quotes, actions);
  const holding = code ? holdingOf(state.holdings, code) : null;
  const readOnly = isReadOnly(account, date);
  const last = lastTradeDate(account);
  const { shown, hidden } = visibleTrades(account, date, actions);
  const fresh = account.trades.length === 0;

  let blockedReason: string | null = null;
  if (!code) blockedReason = "先在样本股或持仓里点一只股票，再买卖。";
  else if (!sessionReady || !tradeReady) blockedReason = "正在更新这一天的行情，暂不能买卖。";
  else if (delisted) blockedReason = "这只股票已退市，不能买卖。";
  else if (suspended) blockedReason = "这一天停牌，不能买卖。";
  else if (!hasBar || !priced) blockedReason = "这一天没有这只股票的成交价，不能买卖。";
  else if (readOnly) blockedReason = "已回到最后一笔成交之前，仅查看。";
  const canTrade = blockedReason === null && code != null;

  const maxBuy = priced ? maxBuyLots(state.cash, close as number) : 0;
  const maxSell = maxSellLots(holding?.sellable ?? 0);
  const lotsNumber = Number(lots);
  const lotsValid = Number.isInteger(lotsNumber) && lotsNumber >= 1;
  const estimateAmount = lotsValid && priced ? round2((close as number) * lotsNumber * LOT_SIZE) : null;
  const buyFee = estimateAmount == null ? null : calcFees("buy", estimateAmount).fee;
  const sellFee = estimateAmount == null ? null : calcFees("sell", estimateAmount).fee;

  function submit(side: OrderSide) {
    if (!account || !date || !canTrade || !priced || !code) return;
    const result = placeOrder(account, { date, side, lots: lotsNumber, price: close as number, code, name });
    if (!result.ok) {
      setMessage({ tone: "error", text: result.reason });
      return;
    }
    commit(result.value);
    const trade = result.value.trades[result.value.trades.length - 1];
    setMessage({
      tone: "ok",
      text: `已${side === "buy" ? "买入" : "卖出"} ${name} ${trade.shares / LOT_SIZE} 手，成交价 ${formatNumber(trade.price)}，费用 ${formatNumber(trade.fee)}。`,
    });
  }

  function fill(side: OrderSide, fraction: number) {
    const count = quickLots(side === "buy" ? maxBuy : maxSell, fraction);
    if (count < 1) {
      setMessage({ tone: "error", text: side === "buy" ? "可用资金不够买 1 手。" : "当前没有可卖的股票。" });
      return;
    }
    setMessage(null);
    setLots(String(count));
  }

  function commitCash() {
    const result = setInitialCash(account as Account, Number(cashText));
    if (!result.ok) {
      setMessage({ tone: "error", text: result.reason });
      setCashText(String((account as Account).initialCash));
      return;
    }
    commit(result.value);
    setCashText(String(result.value.initialCash));
    setMessage(null);
  }

  function doReset() {
    commit(resetAccount(account as Account));
    setResetOpen(false);
    setMessage({ tone: "ok", text: "账户已重置。" });
  }

  const tradeButtons = (side: OrderSide) => (
    <div className="flex flex-wrap items-center gap-1.5">
      <span className="w-10 text-xs text-muted-foreground">{side === "buy" ? "买入" : "卖出"}</span>
      {FRACTIONS.map((item) => (
        <Button
          key={item.label}
          size="xs"
          variant="outline"
          disabled={!canTrade}
          onClick={() => fill(side, item.value)}
        >
          {item.label}
        </Button>
      ))}
      <Button
        size="sm"
        disabled={!canTrade}
        className={cn("text-white", side === "buy" ? "bg-up hover:bg-up/90" : "bg-down hover:bg-down/90")}
        onClick={() => submit(side)}
      >
        {side === "buy" ? "买入" : "卖出"}
      </Button>
    </div>
  );

  return (
    <section className={cn("flex min-h-[28rem] flex-col bg-card lg:h-full lg:min-h-0 lg:overflow-hidden")} aria-label="模拟买卖">
      <div className="shrink-0 space-y-3 px-3 py-2">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="font-serif text-base">模拟买卖</h3>
          <span className="text-xs text-muted-foreground">综合账户 · {date}收盘</span>
          <div className="ml-auto flex items-center gap-2">
            <label className="flex items-center gap-1 text-xs text-muted-foreground">
              初始资金
              {fresh ? (
                <Input
                  type="number"
                  min={1000}
                  step={10000}
                  value={cashText}
                  aria-label="初始资金"
                  className="h-8 w-32 bg-background text-right tabular-nums"
                  onChange={(event) => setCashText(event.target.value)}
                  onBlur={commitCash}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") event.currentTarget.blur();
                  }}
                />
              ) : (
                <span className="tabular-nums text-foreground">{formatNumber(account.initialCash)}</span>
              )}
            </label>
            <EquityCurveButton account={account} asOf={date} />
            <Button variant="outline" size="sm" disabled={fresh} onClick={() => setResetOpen(true)}>
              重置账户
            </Button>
          </div>
        </div>

        <div className="grid grid-cols-3 gap-x-3 gap-y-1.5 sm:grid-cols-5">
          <Metric label="可用资金" value={money(view.cash)} />
          <Metric label="总市值" value={money(view.marketValue)} />
          <Metric label="总资产" value={money(view.equity)} />
          <Metric
            label="当日盈亏"
            value={signedMoney(view.dayPnl)}
            tone={toneClass(view.dayPnl)}
            sub={view.dayPnlPct == null ? undefined : formatPct(view.dayPnlPct)}
          />
          <Metric
            label="累计盈亏"
            value={signedMoney(view.totalPnl)}
            tone={toneClass(view.totalPnl)}
            sub={view.totalPnlPct == null ? undefined : formatPct(view.totalPnlPct)}
          />
        </div>

        <div>
          <h4 className="text-xs text-muted-foreground">持仓</h4>
          {view.holdings.length === 0 ? (
            <p className="mt-1 text-xs text-muted-foreground">还没有持仓。</p>
          ) : (
            <div className="mt-1 max-h-36 overflow-auto">
              <table className="w-full text-xs tabular-nums">
                <thead className="text-muted-foreground">
                  <tr className="text-right">
                    <th className="py-1 pr-2 text-left font-normal">代码</th>
                    <th className="px-1 py-1 text-left font-normal">简称</th>
                    <th className="px-1 py-1 font-normal">股数/可卖</th>
                    <th className="px-1 py-1 font-normal">成本价</th>
                    <th className="px-1 py-1 font-normal">现价</th>
                    <th className="px-1 py-1 font-normal">市值</th>
                    <th className="px-1 py-1 font-normal">盈亏</th>
                    <th className="py-1 pl-1 font-normal">盈亏%</th>
                  </tr>
                </thead>
                <tbody>
                  {view.holdings.map((item) => {
                    const active = code === item.code;
                    return (
                      <tr
                        key={item.code}
                        className={cn("cursor-pointer border-t border-border/60 text-right hover:bg-muted/70", active && "bg-muted")}
                        onClick={() => onSelectStock?.(item.code)}
                      >
                        <td className="py-1 pr-2 text-left">{item.code}</td>
                        <td className="px-1 py-1 text-left">{item.name}</td>
                        <td className="px-1 py-1">
                          {item.shares.toLocaleString("zh-CN")}
                          <span className="text-muted-foreground">/{item.sellable.toLocaleString("zh-CN")}</span>
                        </td>
                        <td className="px-1 py-1">{item.costPrice == null ? "—" : formatNumber(item.costPrice, 3)}</td>
                        <td className="px-1 py-1">
                          {item.close == null ? "—" : formatNumber(item.close)}
                          {item.suspended ? " 停" : ""}
                        </td>
                        <td className="px-1 py-1">{money(item.marketValue)}</td>
                        <td className={cn("px-1 py-1", toneClass(item.positionPnl))}>{signedMoney(item.positionPnl)}</td>
                        <td className={cn("py-1 pl-1", toneClass(item.positionPnlPct))}>
                          {item.positionPnlPct == null ? "—" : formatPct(item.positionPnlPct)}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>

        <div className="flex flex-col gap-2 border-t border-border pt-2">
          <div className="text-xs text-muted-foreground">
            {code ? (
              <>
                {name} {code}
                {priced ? ` · 收盘价 ${formatNumber(close as number)}` : ""}
              </>
            ) : (
              "未选个股"
            )}
          </div>
          {blockedReason && <p className="text-xs text-muted-foreground">{blockedReason}</p>}
          <div className="flex flex-wrap items-center gap-2">
            <span className="w-10 text-xs text-muted-foreground">数量</span>
            <Input
              type="number"
              min={1}
              step={1}
              value={lots}
              aria-label="数量（手）"
              className="h-8 w-24 bg-background text-right tabular-nums"
              disabled={!canTrade}
              onChange={(event) => {
                setLots(event.target.value);
                setMessage(null);
              }}
            />
            <span className="text-xs text-muted-foreground">手（1 手 = {LOT_SIZE} 股）</span>
            <span className="text-xs tabular-nums text-muted-foreground">
              最多买 {maxBuy} 手 · 最多卖 {maxSell} 手
            </span>
          </div>
          <div className="flex flex-wrap items-start gap-x-3 gap-y-2">
            <div className="flex min-w-0 flex-col gap-2">
              {tradeButtons("buy")}
              {tradeButtons("sell")}
            </div>
            {dateControls ? <div className="flex min-w-0 flex-1 items-center">{dateControls}</div> : null}
          </div>
          {estimateAmount != null && code && (
            <p className="text-[11px] tabular-nums text-muted-foreground">
              {lotsNumber} 手金额 {formatNumber(estimateAmount)}，买入费用 {formatNumber(buyFee ?? 0)}，卖出费用{" "}
              {formatNumber(sellFee ?? 0)}。
            </p>
          )}
          {message && (
            <p className={cn("text-xs", message.tone === "error" ? "text-up" : "text-foreground")} role="status">
              {message.text}
            </p>
          )}
        </div>
      </div>

      <div className="max-h-72 min-h-0 flex-1 overflow-auto border-t border-border px-3 py-2 lg:max-h-none lg:min-h-64">
        <h4 className="text-xs text-muted-foreground">成交记录</h4>
        {shown.length === 0 ? (
          <p className="mt-1 text-xs text-muted-foreground">还没有成交。</p>
        ) : (
          <div className="mt-1">
            <table className="w-full text-xs tabular-nums">
              <thead className="text-muted-foreground">
                <tr className="text-right">
                  <th className="py-1 pr-2 text-left font-normal">日期</th>
                  <th className="px-1 py-1 text-left font-normal">代码</th>
                  <th className="px-1 py-1 text-left font-normal">方向</th>
                  <th className="px-1 py-1 font-normal">成交价</th>
                  <th className="px-1 py-1 font-normal">股数</th>
                  <th className="px-1 py-1 font-normal">金额</th>
                  <th className="px-1 py-1 font-normal">佣金</th>
                  <th className="py-1 pl-1 font-normal">税费</th>
                </tr>
              </thead>
              <tbody>
                {[...shown].reverse().map((trade) => (
                  <tr
                    key={trade.id}
                    className="cursor-pointer border-t border-border/60 text-right hover:bg-muted/70"
                    onClick={() => onSelectStock?.(trade.code)}
                  >
                    <td className="py-1 pr-2 text-left">{trade.date}</td>
                    <td className="px-1 py-1 text-left">
                      {trade.code}
                      {trade.name && trade.name !== trade.code ? (
                        <span className="text-muted-foreground"> {trade.name}</span>
                      ) : null}
                    </td>
                    <td
                      className={cn(
                        "px-1 py-1 text-left",
                        trade.side === "buy" || trade.side === "bonus" || trade.side === "rights"
                          ? "text-up"
                          : trade.side === "dividend"
                            ? "text-foreground"
                            : "text-down",
                      )}
                    >
                      {trade.side === "buy"
                        ? "买入"
                        : trade.side === "sell"
                          ? "卖出"
                          : trade.side === "dividend"
                            ? "分红"
                            : trade.side === "bonus"
                              ? "送转"
                              : "配股"}
                    </td>
                    <td className="px-1 py-1">{formatNumber(trade.price)}</td>
                    <td className="px-1 py-1">{trade.shares.toLocaleString("zh-CN")}</td>
                    <td className="px-1 py-1">{formatNumber(trade.amount)}</td>
                    <td className="px-1 py-1">{formatNumber(trade.commission)}</td>
                    <td className="py-1 pl-1">{formatNumber(trade.stampDuty)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {hidden > 0 && last && (
          <p className="mt-1 text-[11px] text-muted-foreground">这一天之后还有 {hidden} 笔成交。</p>
        )}
      </div>

      <Dialog open={resetOpen} onOpenChange={setResetOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>重置模拟账户？</DialogTitle>
            <DialogDescription>
              全部持仓和成交记录会清空，资金恢复为 {formatNumber(account.initialCash)} 元。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setResetOpen(false)}>
              取消
            </Button>
            <Button onClick={doReset}>确认重置</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}
