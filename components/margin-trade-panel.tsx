"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { AccountSummary, ChallengeSide, MarginView, TodayView } from "@/lib/challenge/game";
import { previewLongBuy, targetLeverageLots } from "@/lib/challenge/margin-lots";
import { formatNumber } from "@/lib/format";
import { LOT_SIZE, quickLots } from "@/lib/paper-trading";
import { cn } from "@/lib/utils";

type FocusHint = "long" | "short";

const CASH_FRACTIONS = [
  { label: "1/4", value: 0.25 },
  { label: "1/2", value: 0.5 },
  { label: "全仓", value: 1 },
] as const;

const LEVERAGE_TARGETS = [
  { label: "1.25×", value: 1.25 },
  { label: "1.5×", value: 1.5 },
  { label: "2×满融", value: 2 },
] as const;

const SHORT_FRACTIONS = [
  { label: "1/4", value: 0.25 },
  { label: "1/2", value: 0.5 },
  { label: "3/4", value: 0.75 },
  { label: "全额", value: 1 },
] as const;

const EXIT_FRACTIONS = [
  { label: "1/4", value: 0.25 },
  { label: "1/2", value: 0.5 },
  { label: "全部", value: 1 },
] as const;

function wan(amount: number): string {
  if (amount >= 10_000) return `${formatNumber(amount / 10_000, 2)} 万`;
  return `${formatNumber(amount, 0)} 元`;
}

export function MarginTradePanel({
  lots,
  onLotsChange,
  account,
  margin,
  today,
  busy,
  atEnd,
  notice,
  onTrade,
  onAdvance,
}: {
  lots: string;
  onLotsChange: (next: string) => void;
  account: AccountSummary;
  margin: MarginView;
  today: TodayView;
  busy: boolean;
  atEnd: boolean;
  notice: string | null;
  onTrade: (side: ChallengeSide) => void;
  onAdvance: () => void;
}) {
  // 仅用于顶部 1 行状态提示：刚点了做空区比例时优先提示融券额度，否则提示做多现金/融资预览
  const [hintDir, setHintDir] = useState<FocusHint>("long");

  const lotsNum = Number(lots);
  const validLots = Number.isInteger(lotsNum) && lotsNum >= 1;
  const estAmount = validLots && today.close > 0 ? lotsNum * LOT_SIZE * today.close : null;

  const longPreview = previewLongBuy({
    lots: lotsNum,
    price: today.close,
    cash: account.cash,
    equity: account.equity,
    longMarketValue: margin.longMarketValue,
    maxCashBuyLots: account.maxBuyLots,
    maxMarginBuyLots: margin.maxMarginBuyLots,
  });

  const buySide: "buy" | "margin_buy" = longPreview?.side ?? (account.maxBuyLots > 0 ? "buy" : "margin_buy");
  const hasLong = account.shares > 0;
  const hasShort = margin.shortShares > 0;
  const disabledMarket = busy || today.suspended;
  const activeHint: FocusHint = hasShort ? "short" : hasLong ? "long" : hintDir;

  const pickLots = (n: number, dir: FocusHint) => {
    setHintDir(dir);
    if (n >= 1) onLotsChange(String(n));
  };

  return (
    <section className="border border-border bg-card p-3 sm:p-4" aria-label="两融交易">
      {/* 共享手数输入 + 预估金额 */}
      <div className="flex items-center gap-1.5 sm:gap-2">
        <span className="shrink-0 whitespace-nowrap text-xs text-muted-foreground">数量</span>
        <Input
          value={lots}
          onChange={(event) => onLotsChange(event.target.value.replace(/[^0-9]/g, ""))}
          className="h-9 w-20 bg-background px-2 text-right text-base tabular-nums sm:h-8 sm:w-24 sm:px-2.5 sm:text-sm"
          aria-label="手数"
          inputMode="numeric"
        />
        <span className="shrink-0 text-sm">手</span>
        <div className="ml-auto flex shrink-0 items-center gap-1.5">
          <Button
            type="button"
            variant="outline"
            className="h-9 px-2.5 text-sm sm:h-8"
            disabled={busy}
            onClick={onAdvance}
          >
            {atEnd ? "结算揭晓" : "下一天"}
          </Button>
          <span className="whitespace-nowrap text-xs tabular-nums text-muted-foreground">
            {estAmount != null ? `约 ${wan(estAmount)}` : "100 股/手"}
          </span>
        </div>
      </div>

      {/* 单行实时资金 / 杠杆预览 */}
      <div className="mt-2 rounded-sm border border-border/70 bg-background/60 px-2.5 py-1.5 text-[11px] tabular-nums">
        {activeHint === "short" ? (
          hasShort ? (
            <span className="text-foreground">
              持融券 {margin.shortShares} 股 · <span className="text-muted-foreground">可融 {margin.maxShortLots} 手 · 可还 {margin.maxCoverLots} 手</span>
            </span>
          ) : validLots && lotsNum > margin.maxShortLots && margin.maxShortLots > 0 ? (
            <span className="text-up">超出融券上限（最多可融 {margin.maxShortLots} 手）</span>
          ) : (
            <span className="text-muted-foreground">
              融券做空 · 最多可融 {margin.maxShortLots} 手（年息 9%）
            </span>
          )
        ) : longPreview ? (
          longPreview.exceedsLimit ? (
            <span className="text-up">超出融资上限（最多可买 {margin.maxMarginBuyLots} 手）</span>
          ) : longPreview.side === "buy" ? (
            <span className="text-foreground">
              无杠杆 · <span className="text-muted-foreground">纯现金买入，不借钱不计息</span>
            </span>
          ) : (
            <span className="text-up">
              上杠杆 · 需融资约 {wan(longPreview.borrow)}
              {longPreview.estLeverage != null && ` · 杠杆约 ${longPreview.estLeverage.toFixed(2)}×`}
            </span>
          )
        ) : (
          <span className="text-muted-foreground">
            现金买 ≤{account.maxBuyLots} 手 · 融资买 ≤{margin.maxMarginBuyLots} 手
          </span>
        )}
      </div>

      {/* 做多区 */}
      <div className={cn("mt-3 space-y-1.5 transition-opacity", hasShort && "opacity-55")} aria-label="做多操作">
        <div className="flex items-center justify-between text-xs">
          <span className="flex items-center gap-1.5 font-medium text-foreground">
            做多
            {hasLong && <span className="h-1.5 w-1.5 rounded-full bg-up" aria-label="持有多头" />}
          </span>
          <span className="text-[11px] text-muted-foreground">
            {hasShort ? "先还券再做多" : "现金无杠杆 / 融资最高 2×"}
          </span>
        </div>

        <div className="flex items-center gap-1.5">
          <span className="w-11 shrink-0 text-[11px] text-muted-foreground">现金买</span>
          <div className="grid flex-1 grid-cols-3 gap-1">
            {CASH_FRACTIONS.map((item) => {
              const n = quickLots(account.maxBuyLots, item.value);
              return (
                <Button
                  key={`cash-${item.label}`}
                  type="button"
                  size="xs"
                  variant="outline"
                  className="h-8 px-1 text-xs tabular-nums sm:h-7 sm:text-[11px]"
                  disabled={disabledMarket || n < 1}
                  title={n >= 1 ? `无杠杆买入 ${n} 手` : "现金不足"}
                  onClick={() => pickLots(n, "long")}
                >
                  {item.label}
                </Button>
              );
            })}
          </div>
          <span className="w-11 shrink-0 text-right text-[10px] tabular-nums text-muted-foreground">
            ≤{account.maxBuyLots}
          </span>
        </div>

        <div className="flex items-center gap-1.5">
          <span className="w-11 shrink-0 text-[11px] text-muted-foreground">融资买</span>
          <div className="grid flex-1 grid-cols-3 gap-1">
            {LEVERAGE_TARGETS.map((item) => {
              const n = targetLeverageLots({
                targetMultiple: item.value,
                equity: account.equity,
                longMarketValue: margin.longMarketValue,
                price: today.close,
                maxMarginBuyLots: margin.maxMarginBuyLots,
              });
              return (
                <Button
                  key={`lev-${item.label}`}
                  type="button"
                  size="xs"
                  variant="outline"
                  className="h-8 border-up/35 px-1 text-xs tabular-nums text-up hover:bg-up/5 hover:text-up sm:h-7 sm:text-[11px]"
                  disabled={disabledMarket || n < 1}
                  title={n >= 1 ? `加仓 ${n} 手至约 ${item.label}` : "已达到或无法买入"}
                  onClick={() => pickLots(n, "long")}
                >
                  {item.label}
                </Button>
              );
            })}
          </div>
          <span className="w-11 shrink-0 text-right text-[10px] tabular-nums text-muted-foreground">
            ≤{margin.maxMarginBuyLots}
          </span>
        </div>

        <div className="flex items-center gap-1.5">
          <span className="w-11 shrink-0 text-[11px] text-muted-foreground">
            {margin.loan > 0 ? "卖还款" : "卖出"}
          </span>
          <div className="grid flex-1 grid-cols-3 gap-1">
            {EXIT_FRACTIONS.map((item) => {
              const n = quickLots(margin.maxRepayLots, item.value);
              return (
                <Button
                  key={`sell-${item.label}`}
                  type="button"
                  size="xs"
                  variant="outline"
                  className="h-8 px-1 text-xs tabular-nums sm:h-7 sm:text-[11px]"
                  disabled={disabledMarket || n < 1}
                  title={n >= 1 ? `卖出 ${n} 手` : "无可卖持仓"}
                  onClick={() => pickLots(n, "long")}
                >
                  {item.label}
                </Button>
              );
            })}
          </div>
          <span className="w-11 shrink-0 text-right text-[10px] tabular-nums text-muted-foreground">
            ≤{margin.maxRepayLots}
          </span>
        </div>

        <div className="grid grid-cols-2 gap-2 pt-0.5">
          <Button
            type="button"
            size="sm"
            className="h-10 bg-up text-white hover:bg-up/90 sm:h-8"
            disabled={disabledMarket || hasShort || (buySide === "buy" ? account.maxBuyLots < 1 : margin.maxMarginBuyLots < 1)}
            onClick={() => onTrade(buySide)}
          >
            {buySide === "buy" ? "现金买入" : "融资买入"}
          </Button>
          <Button
            type="button"
            size="sm"
            className="h-10 bg-down text-white hover:bg-down/90 sm:h-8"
            disabled={disabledMarket || margin.maxRepayLots < 1}
            onClick={() => onTrade("sell")}
          >
            {margin.loan > 0 ? "卖券还款" : "卖出"}
          </Button>
        </div>
      </div>

      {/* 做空区（直接平铺在做多下方，零切换） */}
      <div
        className={cn("mt-3 space-y-1.5 border-t border-border/70 pt-3 transition-opacity", hasLong && "opacity-55")}
        aria-label="做空操作"
      >
        <div className="flex items-center justify-between text-xs">
          <span className="flex items-center gap-1.5 font-medium text-foreground">
            做空
            {hasShort && <span className="h-1.5 w-1.5 rounded-full bg-down" aria-label="持有融券" />}
          </span>
          <span className="text-[11px] text-muted-foreground">
            {hasLong ? "先平多再做空" : "融券最高 1× · 年息 9%"}
          </span>
        </div>

        <div className="flex items-center gap-1.5">
          <span className="w-11 shrink-0 text-[11px] text-muted-foreground">融券卖</span>
          <div className="grid flex-1 grid-cols-4 gap-1">
            {SHORT_FRACTIONS.map((item) => {
              const n = quickLots(margin.maxShortLots, item.value);
              return (
                <Button
                  key={`short-${item.label}`}
                  type="button"
                  size="xs"
                  variant="outline"
                  className="h-8 border-down/35 px-1 text-xs tabular-nums text-down hover:bg-down/5 hover:text-down sm:h-7 sm:text-[11px]"
                  disabled={disabledMarket || n < 1}
                  title={n >= 1 ? `融券卖出 ${n} 手` : "无可融券额度"}
                  onClick={() => pickLots(n, "short")}
                >
                  {item.label}
                </Button>
              );
            })}
          </div>
          <span className="w-11 shrink-0 text-right text-[10px] tabular-nums text-muted-foreground">
            ≤{margin.maxShortLots}
          </span>
        </div>

        <div className="flex items-center gap-1.5">
          <span className="w-11 shrink-0 text-[11px] text-muted-foreground">买券还</span>
          <div className="grid flex-1 grid-cols-3 gap-1">
            {EXIT_FRACTIONS.map((item) => {
              const n = quickLots(margin.maxCoverLots, item.value);
              return (
                <Button
                  key={`cover-${item.label}`}
                  type="button"
                  size="xs"
                  variant="outline"
                  className="h-8 px-1 text-xs tabular-nums sm:h-7 sm:text-[11px]"
                  disabled={disabledMarket || n < 1}
                  title={n >= 1 ? `买券还券 ${n} 手` : "无可还融券"}
                  onClick={() => pickLots(n, "short")}
                >
                  {item.label}
                </Button>
              );
            })}
          </div>
          <span className="w-11 shrink-0 text-right text-[10px] tabular-nums text-muted-foreground">
            ≤{margin.maxCoverLots}
          </span>
        </div>

        <div className="grid grid-cols-2 gap-2 pt-0.5">
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-10 border-down text-down hover:bg-down/10 hover:text-down sm:h-8"
            disabled={disabledMarket || margin.maxShortLots < 1}
            onClick={() => onTrade("short")}
          >
            融券卖出
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-10 border-up text-up hover:bg-up/10 hover:text-up sm:h-8"
            disabled={disabledMarket || margin.maxCoverLots < 1}
            onClick={() => onTrade("cover")}
          >
            买券还券
          </Button>
        </div>
      </div>

      {notice && (
        <p className={cn("mt-2 text-sm", notice.includes("没有成交") ? "text-up" : "text-muted-foreground")} role="status">
          {notice}
        </p>
      )}
    </section>
  );
}
