// 模拟买卖的纯计算模块。不依赖浏览器、数据库和界面。
// 规则：综合账户，资金共用；按观察日收盘价成交；100 股一手；佣金万五双边；卖出印花税万五；T+1 按股票分别计算；不限涨跌停。
// K 线用不复权价。除权日按 corporate_action 自动送转/派现（扣股息税）/默认配股；跳跃观察日也会补上跳过的除权。

import {
  actionHasEffect,
  dayBefore,
  dividendTaxRate,
  type CorporateAction,
} from "@/lib/corporate-actions";

export type { CorporateAction } from "@/lib/corporate-actions";

export const LOT_SIZE = 100;
export const COMMISSION_RATE = 0.0005;
export const STAMP_DUTY_RATE = 0.0005;
export const MIN_COMMISSION = 0;
export const DEFAULT_INITIAL_CASH = 1_000_000;

export type OrderSide = "buy" | "sell";
export type Side = OrderSide | "dividend" | "bonus" | "rights";

export type Trade = {
  id: string;
  date: string;
  code: string;
  name: string;
  side: Side;
  price: number;
  shares: number;
  amount: number;
  commission: number;
  stampDuty: number;
  fee: number;
};

export type Account = {
  initialCash: number;
  trades: Trade[];
};

export type Result<T> = { ok: true; value: T } | { ok: false; reason: string };

export type HoldingSnapshot = {
  code: string;
  shares: number;
  /** 持仓总成本，含买入佣金，按加权平均法随卖出等比例减少 */
  totalCost: number;
  costPrice: number | null;
};

export type Book = {
  cash: number;
  holdings: HoldingSnapshot[];
};

export type HoldingState = HoldingSnapshot & {
  boughtToday: number;
  soldToday: number;
  /** 当日可卖股数：观察日之前买入、且今天还没卖掉的部分 */
  sellable: number;
};

export type AccountState = {
  cash: number;
  holdings: HoldingState[];
  before: Book;
};

export type MarkPrice = {
  name?: string;
  close: number | null;
  /** 上一交易日收盘价。停牌时不要传更早的前收，让估值按最近收盘价计当日盈亏为零。 */
  prevClose: number | null;
  suspended?: boolean;
};

export type HoldingView = {
  code: string;
  name: string;
  shares: number;
  sellable: number;
  costPrice: number | null;
  totalCost: number;
  close: number | null;
  marketValue: number | null;
  positionPnl: number | null;
  positionPnlPct: number | null;
  suspended: boolean;
};

export type AccountView = {
  cash: number;
  marketValue: number | null;
  equity: number | null;
  dayPnl: number | null;
  dayPnlPct: number | null;
  totalPnl: number | null;
  totalPnlPct: number | null;
  holdings: HoldingView[];
};

export function round2(value: number): number {
  const sign = value < 0 ? -1 : 1;
  return (sign * Math.round(Math.abs(value) * 100 + 1e-9)) / 100;
}

export function calcFees(side: OrderSide, amount: number): { commission: number; stampDuty: number; fee: number } {
  const commission = amount > 0 ? Math.max(MIN_COMMISSION, round2(amount * COMMISSION_RATE)) : 0;
  const stampDuty = side === "sell" ? round2(amount * STAMP_DUTY_RATE) : 0;
  return { commission, stampDuty, fee: round2(commission + stampDuty) };
}

export function createAccount(initialCash: number = DEFAULT_INITIAL_CASH): Account {
  return { initialCash, trades: [] };
}

export function lastTradeDate(account: Account): string | null {
  const user = account.trades.filter((trade) => trade.side === "buy" || trade.side === "sell");
  return user.length === 0 ? null : user[user.length - 1].date;
}

/** 账户是否只读：观察日早于最后一笔成交日。开仓后界面会锁住回退，此判断作安全兜底。 */
export function isReadOnly(account: Account, date: string): boolean {
  const last = lastTradeDate(account);
  return last != null && date < last;
}

/** 综合账户已有成交后，观察日只能往后，与当前看哪只股票无关。 */
export function isForwardLocked(account: Account | null | undefined): boolean {
  return account != null && account.trades.some((trade) => trade.side === "buy" || trade.side === "sell");
}

/**
 * 开仓后最早可去的观察日：当前观察日。
 * 若当前观察日已经早于最后一笔成交日，则提到最后成交日。
 * 未开仓返回 null，表示不限制。
 */
export function minNavigableDate(account: Account | null | undefined, asOf: string): string | null {
  if (!isForwardLocked(account) || !account) return null;
  const last = lastTradeDate(account);
  if (last == null) return null;
  return asOf > last ? asOf : last;
}

export function canNavigateTo(
  account: Account | null | undefined,
  asOf: string,
  nextDate: string | null | undefined,
): boolean {
  if (!nextDate) return false;
  const min = minNavigableDate(account, asOf);
  return min == null || nextDate >= min;
}

export function setInitialCash(account: Account, cash: number): Result<Account> {
  if (account.trades.length > 0) return { ok: false, reason: "已有成交记录，请先重置账户再改初始资金。" };
  if (!Number.isFinite(cash) || cash < 1000) return { ok: false, reason: "初始资金至少 1000 元。" };
  if (cash > 1e10) return { ok: false, reason: "初始资金不能超过 100 亿元。" };
  return { ok: true, value: { ...account, initialCash: round2(cash) } };
}

function upsertHolding(map: Map<string, HoldingSnapshot>, code: string, shares: number, totalCost: number) {
  if (shares <= 0) {
    map.delete(code);
    return;
  }
  map.set(code, { code, shares, totalCost, costPrice: totalCost / shares });
}

type Lot = { buyDate: string; shares: number };

function cloneLots(lots: Lot[]): Lot[] {
  return lots.map((lot) => ({ buyDate: lot.buyDate, shares: lot.shares }));
}

function addLot(lots: Lot[], buyDate: string, shares: number) {
  if (shares <= 0) return;
  const last = lots[lots.length - 1];
  if (last && last.buyDate === buyDate) last.shares += shares;
  else lots.push({ buyDate, shares });
}

function removeLotsFifo(lots: Lot[], shares: number): void {
  let left = shares;
  while (left > 0 && lots.length > 0) {
    const head = lots[0];
    if (head.shares <= left) {
      left -= head.shares;
      lots.shift();
    } else {
      head.shares -= left;
      left = 0;
    }
  }
}

function applyTradeToBook(
  cash: number,
  map: Map<string, HoldingSnapshot>,
  lotsByCode: Map<string, Lot[]>,
  trade: Trade,
): number {
  const cur = map.get(trade.code) ?? { code: trade.code, shares: 0, totalCost: 0, costPrice: null };
  const lots = lotsByCode.get(trade.code) ?? [];
  if (trade.side === "buy") {
    cash = round2(cash - trade.amount - trade.fee);
    upsertHolding(map, trade.code, cur.shares + trade.shares, cur.totalCost + trade.amount + trade.commission);
    addLot(lots, trade.date, trade.shares);
    lotsByCode.set(trade.code, lots);
  } else if (trade.side === "sell") {
    const average = cur.shares > 0 ? cur.totalCost / cur.shares : 0;
    cash = round2(cash + trade.amount - trade.fee);
    const shares = cur.shares - trade.shares;
    const totalCost = shares === 0 ? 0 : cur.totalCost - average * trade.shares;
    upsertHolding(map, trade.code, shares, totalCost);
    removeLotsFifo(lots, trade.shares);
    if (lots.length === 0) lotsByCode.delete(trade.code);
    else lotsByCode.set(trade.code, lots);
  } else if (trade.side === "dividend") {
    cash = round2(cash + trade.amount - trade.fee);
  } else if (trade.side === "bonus") {
    upsertHolding(map, trade.code, cur.shares + trade.shares, cur.totalCost);
    addLot(lots, trade.date, trade.shares);
    lotsByCode.set(trade.code, lots);
  } else if (trade.side === "rights") {
    cash = round2(cash - trade.amount - trade.fee);
    upsertHolding(map, trade.code, cur.shares + trade.shares, cur.totalCost + trade.amount + trade.commission);
    if (trade.shares > 0) {
      addLot(lots, trade.date, trade.shares);
      lotsByCode.set(trade.code, lots);
    }
  }
  return cash;
}

function fold(initialCash: number, trades: Trade[]): Book {
  let cash = initialCash;
  const map = new Map<string, HoldingSnapshot>();
  const lotsByCode = new Map<string, Lot[]>();
  for (const trade of trades) cash = applyTradeToBook(cash, map, lotsByCode, trade);
  return { cash, holdings: [...map.values()].sort((a, b) => a.code.localeCompare(b.code)) };
}

function taxOnLots(lots: Lot[], cashPerShare: number, entitlement: number, holdingEnd: string, ruleDate: string): number {
  let left = entitlement;
  let tax = 0;
  for (const lot of lots) {
    if (left <= 0) break;
    const take = Math.min(lot.shares, left);
    const rate = dividendTaxRate(lot.buyDate, holdingEnd, ruleDate);
    tax = round2(tax + round2(take * cashPerShare * rate));
    left -= take;
  }
  return tax;
}

/**
 * 用户买卖 + 除权事件按时间展开。同一天先除权（开盘），再用户买卖（收盘）。
 * 资格股数 = 除权日之前收盘后持股（通常即股权登记日终了）。
 */
export function buildLedger(account: Account, actions: CorporateAction[], asOf: string): Trade[] {
  const userTrades = account.trades.filter(
    (trade) => trade.date <= asOf && (trade.side === "buy" || trade.side === "sell"),
  );
  const relevant = actions
    .filter((action) => action.exDate <= asOf && actionHasEffect(action))
    .slice()
    .sort((a, b) => a.exDate.localeCompare(b.exDate) || a.code.localeCompare(b.code));

  type Event =
    | { kind: "action"; date: string; action: CorporateAction; seq: number }
    | { kind: "trade"; date: string; trade: Trade; seq: number };
  const events: Event[] = [];
  relevant.forEach((action, index) => events.push({ kind: "action", date: action.exDate, action, seq: index }));
  userTrades.forEach((trade, index) => events.push({ kind: "trade", date: trade.date, trade, seq: index }));
  events.sort((a, b) => {
    if (a.date !== b.date) return a.date.localeCompare(b.date);
    if (a.kind !== b.kind) return a.kind === "action" ? -1 : 1;
    return a.seq - b.seq;
  });

  let cash = account.initialCash;
  const map = new Map<string, HoldingSnapshot>();
  const lotsByCode = new Map<string, Lot[]>();
  const ledger: Trade[] = [];
  let synthetic = 0;

  for (const event of events) {
    if (event.kind === "trade") {
      cash = applyTradeToBook(cash, map, lotsByCode, event.trade);
      ledger.push(event.trade);
      continue;
    }
    const action = event.action;
    const held = map.get(action.code);
    const entitlement = held?.shares ?? 0;
    if (entitlement <= 0) continue;

    const lots = cloneLots(lotsByCode.get(action.code) ?? []);
    const holdingEnd = dayBefore(action.exDate);
    const ruleDate = action.recordDate || action.exDate;
    const name = action.code;

    const bonusShares = Math.floor(entitlement * ((action.bonusPer10 + action.transferPer10) / 10) + 1e-9);
    if (bonusShares > 0) {
      synthetic += 1;
      const trade: Trade = {
        id: `ca-bonus-${action.code}-${action.exDate}-${synthetic}`,
        date: action.exDate,
        code: action.code,
        name,
        side: "bonus",
        price: 0,
        shares: bonusShares,
        amount: 0,
        commission: 0,
        stampDuty: 0,
        fee: 0,
      };
      cash = applyTradeToBook(cash, map, lotsByCode, trade);
      ledger.push(trade);
    }

    if (action.cashPer10 > 0) {
      const cashPerShare = action.cashPer10 / 10;
      const gross = round2(entitlement * cashPerShare);
      if (gross > 0) {
        const tax = taxOnLots(lots, cashPerShare, entitlement, holdingEnd, ruleDate);
        synthetic += 1;
        const trade: Trade = {
          id: `ca-div-${action.code}-${action.exDate}-${synthetic}`,
          date: action.exDate,
          code: action.code,
          name,
          side: "dividend",
          price: cashPerShare,
          shares: entitlement,
          amount: gross,
          commission: 0,
          stampDuty: tax,
          fee: tax,
        };
        cash = applyTradeToBook(cash, map, lotsByCode, trade);
        ledger.push(trade);
      }
    }

    if (action.rightsPer10 > 0 && action.rightsPrice != null && action.rightsPrice > 0) {
      const entitled = Math.floor((entitlement * action.rightsPer10) / 10 + 1e-9);
      const affordable = Math.floor((cash + 1e-9) / action.rightsPrice);
      const subscribed = Math.max(0, Math.min(entitled, affordable));
      const unsubscribed = entitled - subscribed;
      synthetic += 1;
      if (subscribed > 0) {
        const amount = round2(subscribed * action.rightsPrice);
        const trade: Trade = {
          id: `ca-rights-${action.code}-${action.exDate}-${synthetic}`,
          date: action.exDate,
          code: action.code,
          name: unsubscribed > 0 ? `${name}(未认购${unsubscribed}股)` : name,
          side: "rights",
          price: action.rightsPrice,
          shares: subscribed,
          amount,
          commission: 0,
          stampDuty: 0,
          fee: 0,
        };
        cash = applyTradeToBook(cash, map, lotsByCode, trade);
        ledger.push(trade);
      } else if (entitled > 0) {
        ledger.push({
          id: `ca-rights-skip-${action.code}-${action.exDate}-${synthetic}`,
          date: action.exDate,
          code: action.code,
          name: `${name}(现金不足未配${entitled}股)`,
          side: "rights",
          price: action.rightsPrice,
          shares: 0,
          amount: 0,
          commission: 0,
          stampDuty: 0,
          fee: 0,
        });
      }
    }
  }

  return ledger;
}

export function holdingOf<T extends { code: string }>(holdings: T[], code: string): T | null {
  return holdings.find((item) => item.code === code) ?? null;
}

/** 账户在某个交易日收盘后的状态；actions 会在除权日自动入账（含跳过的日期）。 */
export function stateAt(account: Account, date: string, actions: CorporateAction[] = []): AccountState {
  const ledger = buildLedger(account, actions, date);
  const upTo = ledger.filter((trade) => trade.date <= date);
  const earlier = upTo.filter((trade) => trade.date < date);
  const today = upTo.filter((trade) => trade.date === date);
  const now = fold(account.initialCash, upTo);
  const before = fold(account.initialCash, earlier);
  const codes = new Set([...now.holdings.map((h) => h.code), ...today.map((t) => t.code)]);
  const holdings: HoldingState[] = [...codes]
    .sort((a, b) => a.localeCompare(b))
    .map((code) => {
      const current = holdingOf(now.holdings, code);
      const prev = holdingOf(before.holdings, code);
      const boughtToday = today
        .filter((t) => t.code === code && (t.side === "buy" || t.side === "bonus" || t.side === "rights"))
        .reduce((sum, t) => sum + t.shares, 0);
      const soldToday = today.filter((t) => t.code === code && t.side === "sell").reduce((sum, t) => sum + t.shares, 0);
      return {
        code,
        shares: current?.shares ?? 0,
        totalCost: current?.totalCost ?? 0,
        costPrice: current?.costPrice ?? null,
        boughtToday,
        soldToday,
        sellable: Math.max(0, (prev?.shares ?? 0) - soldToday),
      };
    })
    .filter((item) => item.shares > 0 || item.boughtToday > 0 || item.soldToday > 0);
  return { cash: now.cash, holdings, before };
}

export function visibleTrades(
  account: Account,
  date: string,
  actions: CorporateAction[] = [],
): { shown: Trade[]; hidden: number } {
  const shown = buildLedger(account, actions, date).filter((trade) => trade.date <= date);
  const hidden = account.trades.filter((trade) => trade.date > date).length;
  return { shown, hidden };
}
function buyCost(price: number, lots: number): number {
  const amount = round2(price * lots * LOT_SIZE);
  return round2(amount + calcFees("buy", amount).fee);
}

/** 现金最多能买几手（含佣金） */
export function maxBuyLots(cash: number, price: number): number {
  if (!(price > 0) || !(cash > 0)) return 0;
  let lots = Math.floor(cash / (price * LOT_SIZE));
  while (lots > 0 && buyCost(price, lots) > cash + 1e-9) lots -= 1;
  return Math.max(0, lots);
}

export function maxSellLots(sellable: number): number {
  return Math.max(0, Math.floor(sellable / LOT_SIZE));
}

/** 快捷仓位：按比例取整手，至少 1 手（可用不足 1 手时为 0） */
export function quickLots(maxLots: number, fraction: number): number {
  if (maxLots <= 0) return 0;
  if (fraction >= 1) return maxLots;
  return Math.max(1, Math.floor(maxLots * fraction));
}

export type OrderInput = { date: string; side: OrderSide; lots: number; price: number; code: string; name?: string };

/**
 * actions 可选：传入时按除权后的现金和持股校验（分红到账可用、送转股计入持仓）。
 * 看盘页不传，行为不变。
 */
export function placeOrder(account: Account, order: OrderInput, actions: CorporateAction[] = []): Result<Account> {
  const { date, side, lots, price, code } = order;
  if (!code) return { ok: false, reason: "先选一只股票再买卖。" };
  if (!Number.isInteger(lots) || lots < 1) return { ok: false, reason: "数量要填整数手，至少 1 手。" };
  if (!Number.isFinite(price) || price <= 0) return { ok: false, reason: "这一天没有成交价，不能买卖。" };
  if (isReadOnly(account, date)) return { ok: false, reason: "已回到最后一笔成交之前，仅查看。" };
  const shares = lots * LOT_SIZE;
  const amount = round2(price * shares);
  const fees = calcFees(side, amount);
  const state = stateAt(account, date, actions);
  const holding = holdingOf(state.holdings, code);
  if (side === "buy") {
    if (round2(amount + fees.fee) > state.cash + 1e-9) return { ok: false, reason: "可用资金不足。" };
  } else {
    const sellable = holding?.sellable ?? 0;
    const held = holding?.shares ?? 0;
    const boughtToday = holding?.boughtToday ?? 0;
    if (shares > sellable) {
      if (held >= shares && boughtToday > 0) {
        return { ok: false, reason: "T+1：当天买入的股票要到下一个交易日才能卖。" };
      }
      return { ok: false, reason: held === 0 ? "没有持仓可卖。" : "可卖股数不足。" };
    }
  }
  const trade: Trade = {
    id: `${date}-${code}-${account.trades.length + 1}-${side}`,
    date,
    code,
    name: order.name?.trim() || code,
    side,
    price,
    shares,
    amount,
    commission: fees.commission,
    stampDuty: fees.stampDuty,
    fee: fees.fee,
  };
  return { ok: true, value: { ...account, trades: [...account.trades, trade] } };
}

export function resetAccount(account: Account): Account {
  return createAccount(account.initialCash);
}

function usableClose(price: MarkPrice | undefined): number | null {
  if (!price || price.close == null || !Number.isFinite(price.close) || price.close <= 0) return null;
  return price.close;
}

/** 停牌或当日无成交时，用最近收盘价计市值，当日价差按 0。 */
function startPrice(price: MarkPrice | undefined): number | null {
  const close = usableClose(price);
  if (close == null) return null;
  if (price?.suspended) return close;
  if (price && price.prevClose != null && Number.isFinite(price.prevClose) && price.prevClose > 0) return price.prevClose;
  return close;
}

/** 按观察日各股收盘价和前收盘价估值 */
export function markToMarket(account: Account, date: string, prices: Record<string, MarkPrice>, actions: CorporateAction[] = []): AccountView {
  const state = stateAt(account, date, actions);
  const lastNames = new Map<string, string>();
  for (const trade of buildLedger(account, actions, date)) {
    if (trade.date <= date && trade.name) lastNames.set(trade.code, trade.name);
  }

  let pricedAll = true;
  const holdings: HoldingView[] = state.holdings
    .filter((item) => item.shares > 0)
    .map((item) => {
      const quote = prices[item.code];
      const close = usableClose(quote);
      if (item.shares > 0 && close == null) pricedAll = false;
      const marketValue = close == null ? null : round2(item.shares * close);
      const positionPnl = marketValue == null ? null : round2(marketValue - item.totalCost);
      const positionPnlPct =
        positionPnl == null || item.totalCost <= 0 ? null : positionPnl / item.totalCost;
      return {
        code: item.code,
        name: quote?.name || lastNames.get(item.code) || item.code,
        shares: item.shares,
        sellable: item.sellable,
        costPrice: item.costPrice,
        totalCost: item.totalCost,
        close,
        marketValue,
        positionPnl,
        positionPnlPct,
        suspended: Boolean(quote?.suspended),
      };
    });

  if (!pricedAll && holdings.some((item) => item.shares > 0 && item.close == null)) {
    return {
      cash: state.cash,
      marketValue: null,
      equity: null,
      dayPnl: null,
      dayPnlPct: null,
      totalPnl: null,
      totalPnlPct: null,
      holdings,
    };
  }

  const marketValue = round2(holdings.reduce((sum, item) => sum + (item.marketValue ?? 0), 0));
  const equity = round2(state.cash + marketValue);

  let startOfDay: number | null = state.before.cash;
  for (const prev of state.before.holdings) {
    const open = startPrice(prices[prev.code]);
    if (open == null) {
      startOfDay = null;
      break;
    }
    startOfDay = round2(startOfDay + prev.shares * open);
  }

  const dayPnl = startOfDay == null ? null : round2(equity - startOfDay);
  const dayPnlPct = dayPnl == null || startOfDay == null || startOfDay <= 0 ? null : dayPnl / startOfDay;
  const totalPnl = round2(equity - account.initialCash);
  return {
    cash: state.cash,
    marketValue,
    equity,
    dayPnl,
    dayPnlPct,
    totalPnl,
    totalPnlPct: account.initialCash > 0 ? totalPnl / account.initialCash : null,
    holdings,
  };
}

function isTrade(value: unknown): value is Trade {
  if (typeof value !== "object" || value === null) return false;
  const t = value as Record<string, unknown>;
  return (
    typeof t.id === "string" &&
    typeof t.date === "string" &&
    /^\d{4}-\d{2}-\d{2}$/.test(t.date) &&
    typeof t.code === "string" &&
    t.code.length > 0 &&
    typeof t.name === "string" &&
    (t.side === "buy" || t.side === "sell") &&
    typeof t.price === "number" &&
    typeof t.shares === "number" &&
    typeof t.amount === "number" &&
    typeof t.commission === "number" &&
    typeof t.stampDuty === "number" &&
    typeof t.fee === "number" &&
    Number.isFinite(t.price) &&
    Number.isFinite(t.shares) &&
    Number.isFinite(t.amount) &&
    Number.isFinite(t.fee)
  );
}

/** 综合账户使用 v2。v1 分股账户的键一律忽略，不自动迁移。 */
export const STORAGE_KEY = "hqtm:paper:v2";
export const LEGACY_STORAGE_PREFIX = "hqtm:paper:v1:";

export function serializeAccount(account: Account): string {
  return JSON.stringify({ v: 2, initialCash: account.initialCash, trades: account.trades });
}

/** 读浏览器里存的综合账户；内容不合法或仍是旧版分股格式，就当作没有，返回新账户 */
export function parseAccount(raw: string | null): Account {
  if (!raw) return createAccount();
  try {
    const data = JSON.parse(raw) as { v?: number; initialCash?: unknown; trades?: unknown };
    if (data.v !== 2 || typeof data.initialCash !== "number" || !Array.isArray(data.trades)) return createAccount();
    if (!Number.isFinite(data.initialCash) || data.initialCash <= 0) return createAccount();
    if (!data.trades.every(isTrade)) return createAccount();
    const trades = data.trades as Trade[];
    for (let i = 1; i < trades.length; i += 1) {
      if (trades[i].date < trades[i - 1].date) return createAccount();
    }
    return { initialCash: data.initialCash, trades };
  } catch {
    return createAccount();
  }
}

export function loadAccount(): Account {
  try {
    return parseAccount(window.localStorage.getItem(STORAGE_KEY));
  } catch {
    return createAccount();
  }
}

export function saveAccount(account: Account): void {
  window.localStorage.setItem(STORAGE_KEY, serializeAccount(account));
}



export const TRADING_DAYS_PER_YEAR = 244;

export type PricePoint = { date: string; close: number };

export type EquityPoint = {
  date: string;
  equity: number;
  returnPct: number;
  benchReturnPct: number | null;
};

export type EquityCurve = {
  points: EquityPoint[];
  totalReturn: number | null;
  annualized: number | null;
  maxDrawdown: number | null;
  winRate: number | null;
  benchReturn: number | null;
};

/** 把收盘价序列补齐到每个交易日：停牌或跳过的日期沿用此前最近一次收盘价。 */
export function forwardFillCloses(days: string[], series: PricePoint[]): Map<string, number> {
  const filled = new Map<string, number>();
  const sorted = [...series].filter((item) => item.close > 0).sort((a, b) => a.date.localeCompare(b.date));
  let index = 0;
  let last: number | null = null;
  for (const day of days) {
    while (index < sorted.length && sorted[index].date <= day) {
      last = sorted[index].close;
      index += 1;
    }
    if (last != null) filled.set(day, last);
  }
  return filled;
}

/** 最大回撤，按总资产高峰到其后最低点的跌幅，结果为负数或 0。 */
export function maxDrawdown(equities: number[]): number | null {
  if (equities.length === 0) return null;
  let peak = equities[0];
  let worst = 0;
  for (const equity of equities) {
    if (equity > peak) peak = equity;
    if (peak > 0) {
      const drawdown = (equity - peak) / peak;
      if (drawdown < worst) worst = drawdown;
    }
  }
  return worst;
}

/** 按交易日年化，一年按 244 个交易日。不足 2 个交易日时无法计算。 */
export function annualizedReturn(totalReturn: number, tradingDays: number, daysPerYear = TRADING_DAYS_PER_YEAR): number | null {
  if (!Number.isFinite(totalReturn) || totalReturn <= -1) return null;
  if (!Number.isFinite(tradingDays) || tradingDays < 2) return null;
  return (1 + totalReturn) ** (daysPerYear / tradingDays) - 1;
}

/** 已了结卖出中，扣费后相对持仓成本盈利的笔数占比。没有卖出时返回 null。 */
export function sellWinRate(account: Account, date: string): number | null {
  const trades = account.trades.filter((trade) => trade.date <= date && (trade.side === "buy" || trade.side === "sell"));
  const book = new Map<string, { shares: number; totalCost: number }>();
  let sells = 0;
  let wins = 0;
  for (const trade of trades) {
    const current = book.get(trade.code) ?? { shares: 0, totalCost: 0 };
    if (trade.side === "buy") {
      current.shares += trade.shares;
      current.totalCost += trade.amount + trade.commission;
      book.set(trade.code, current);
    } else {
      sells += 1;
      const average = current.shares > 0 ? current.totalCost / current.shares : 0;
      const realized = trade.amount - trade.fee - average * trade.shares;
      if (realized > 0) wins += 1;
      const shares = current.shares - trade.shares;
      const totalCost = shares <= 0 ? 0 : current.totalCost - average * trade.shares;
      if (shares <= 0) book.delete(trade.code);
      else book.set(trade.code, { shares, totalCost });
    }
  }
  if (sells === 0) return null;
  return wins / sells;
}

function firstTradeDateOnOrBefore(account: Account, asOf: string): string | null {
  const dates = account.trades
    .filter((trade) => trade.date <= asOf && (trade.side === "buy" || trade.side === "sell"))
    .map((trade) => trade.date);
  if (dates.length === 0) return null;
  return dates.reduce((min, date) => (date < min ? date : min));
}

/** 从首笔成交日到观察日，按每个交易日收盘回放账户净值，并叠对照基准（沪深300全收益）。 */
export function buildEquityCurve(
  account: Account,
  asOf: string,
  days: string[],
  stockSeries: Record<string, PricePoint[]>,
  benchSeries: PricePoint[],
  actions: CorporateAction[] = [],
): EquityCurve {
  const empty: EquityCurve = {
    points: [],
    totalReturn: null,
    annualized: null,
    maxDrawdown: null,
    winRate: null,
    benchReturn: null,
  };
  const start = firstTradeDateOnOrBefore(account, asOf);
  if (!start) return empty;
  const window = days.filter((day) => day >= start && day <= asOf);
  if (window.length === 0) return empty;

  const filled: Record<string, Map<string, number>> = {};
  for (const [code, series] of Object.entries(stockSeries)) {
    filled[code] = forwardFillCloses(window, series);
  }
  const benchLast = [...benchSeries]
    .filter((point) => point.close > 0)
    .sort((a, b) => a.date.localeCompare(b.date))
    .at(-1)?.date;
  const benchDays = benchLast ? window.filter((day) => day <= benchLast) : [];
  const bench = forwardFillCloses(benchDays, benchSeries);
  const benchBase = bench.get(window[0]) ?? null;

  const points: EquityPoint[] = [];
  for (const day of window) {
    const state = stateAt(account, day, actions);
    const prices: Record<string, MarkPrice> = {};
    for (const holding of state.holdings) {
      if (holding.shares <= 0) continue;
      const close = filled[holding.code]?.get(day) ?? null;
      prices[holding.code] = { close, prevClose: null };
    }
    const view = markToMarket(account, day, prices, actions);
    if (view.equity == null) continue;
    const benchClose = bench.get(day);
    points.push({
      date: day,
      equity: view.equity,
      returnPct: account.initialCash > 0 ? view.equity / account.initialCash - 1 : 0,
      benchReturnPct:
        benchBase != null && benchClose != null && benchBase > 0 && (!benchLast || day <= benchLast)
          ? benchClose / benchBase - 1
          : null,
    });
  }

  const last = points.at(-1);
  const totalReturn = last ? last.returnPct : null;
  return {
    points,
    totalReturn,
    annualized: totalReturn == null ? null : annualizedReturn(totalReturn, points.length),
    maxDrawdown: maxDrawdown(points.map((point) => point.equity)),
    winRate: sellWinRate(account, asOf),
    benchReturn: last?.benchReturnPct ?? null,
  };
}
