// 两融交易面板的纯计算辅助：按目标杠杆倍数算手数、预估是否动用融资。浏览器和服务器共用。
import { LOT_SIZE, calcFees } from "@/lib/paper-trading";

/**
 * 计算达到目标多头杠杆倍数（如 1.25 / 1.5 / 2.0）还需要额外买入的手数。
 * 规则与 lib/challenge/margin.ts 保持一致：总持仓市值 <= targetMultiple * (净资产 - 买入手续费)，且不超过 maxMarginBuyLots。
 */
export function targetLeverageLots(params: {
  targetMultiple: number;
  equity: number;
  longMarketValue: number;
  price: number;
  maxMarginBuyLots: number;
}): number {
  const { targetMultiple, equity, longMarketValue, price, maxMarginBuyLots } = params;
  if (!(price > 0) || !(equity > 0) || maxMarginBuyLots < 1) return 0;
  if (targetMultiple >= 2) return maxMarginBuyLots;
  const fits = (lots: number) => {
    const amount = lots * LOT_SIZE * price;
    const fee = calcFees("buy", amount).fee;
    return longMarketValue + amount <= targetMultiple * (equity - fee) + 1e-6;
  };
  let lots = Math.max(
    0,
    Math.floor((targetMultiple * equity - longMarketValue) / (1 + targetMultiple * 0.0005) / (LOT_SIZE * price)),
  );
  while (lots > 0 && !fits(lots)) lots -= 1;
  while (lots < maxMarginBuyLots && fits(lots + 1)) lots += 1;
  return Math.min(maxMarginBuyLots, Math.max(0, lots));
}

export type LongBuyPreview = {
  /** 实际应提交的方向：不超过自有现金走 "buy"（不上杠杆），超出走 "margin_buy" */
  side: "buy" | "margin_buy";
  amount: number;
  fee: number;
  borrow: number;
  estLeverage: number | null;
  exceedsLimit: boolean;
};

export function previewLongBuy(params: {
  lots: number;
  price: number;
  cash: number;
  equity: number;
  longMarketValue: number;
  maxCashBuyLots: number;
  maxMarginBuyLots: number;
}): LongBuyPreview | null {
  const { lots, price, cash, equity, longMarketValue, maxCashBuyLots, maxMarginBuyLots } = params;
  if (!Number.isInteger(lots) || lots < 1 || !(price > 0)) return null;
  const amount = lots * LOT_SIZE * price;
  const fee = calcFees("buy", amount).fee;
  const cost = amount + fee;
  const useCash = Math.min(Math.max(0, cash), cost);
  const borrow = Math.max(0, cost - useCash);
  const side = lots <= maxCashBuyLots && borrow < 1e-6 ? "buy" : "margin_buy";
  const nextEquity = equity - fee;
  const estLeverage = nextEquity > 0 ? (longMarketValue + amount) / nextEquity : null;
  return {
    side,
    amount,
    fee,
    borrow,
    estLeverage,
    exceedsLimit: lots > maxMarginBuyLots,
  };
}
