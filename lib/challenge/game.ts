// 随机挑战：抽题的随机数、下单回放、结算。纯计算，不碰数据库；数据由 lib/challenge/data.ts 装好传进来。
// 交易计算复用看盘页的模拟交易（lib/paper-trading.ts）：T+1、佣金万五、卖出印花税万五、100 股一手、除权日自动送转派现配股。
// 本模块只多加一条：收盘涨停买不进、收盘跌停卖不出（lib/challenge/rules.ts）。

import { createHash } from "node:crypto";
import {
  createAccount,
  buildLedger,
  markToMarket,
  maxBuyLots,
  maxSellLots,
  placeOrder,
  sellWinRate,
  stateAt,
  holdingOf,
  type Account,
  type CorporateAction,
  type OrderSide,
} from "@/lib/paper-trading";
import { limitStatus, type Board, type LimitBar, type LimitStatus, exReferencePrice } from "@/lib/challenge/rules";
import { INDICATOR_WARMUP_BARS, warmupClosesFrom, warmupHlcFrom, type HlcTuple } from "@/lib/indicators";

export const HOLD_DAYS = 20;
export const HISTORY_BARS = 120;
export const MIN_PRIOR_BARS = 20;
export const INITIAL_CASH = 1_000_000;
/** 沪深300全收益从 2005-04-08 起有点位，抽题从这天开始，保证结算时有对照。 */
export const DRAW_FROM = "2005-04-08";
/** 题库截止日固定下来：以后行情库往后更新，同一个局号仍抽到同一天同一只。 */
export const POOL_END = "2026-12-04";
export const MAX_ORDERS = 200;

// ---------- 随机数 ----------

/** 由局号派生的确定性随机数序列（SHA-256 计数器模式），返回 [0,1)。 */
export function seededRandom(id: string): () => number {
  let counter = 0;
  let pool: number[] = [];
  return () => {
    if (pool.length === 0) {
      const digest = createHash("sha256").update(`hqtm-challenge-v1:${id}:${counter}`).digest();
      counter += 1;
      pool = [];
      for (let i = 0; i < 8; i += 1) pool.push(digest.readUInt32BE(i * 4) / 2 ** 32);
    }
    return pool.shift() as number;
  };
}

export function pickIndex(random: () => number, length: number): number {
  if (length <= 0) throw new Error("empty");
  return Math.min(length - 1, Math.floor(random() * length));
}

/** 可抽的交易日下标：不早于 DRAW_FROM，且后面还有 HOLD_DAYS 个交易日（不超过题库截止日）。 */
export function eligibleDayIndexes(days: string[], from = DRAW_FROM, end = POOL_END): number[] {
  const out: number[] = [];
  for (let i = 0; i < days.length; i += 1) {
    if (days[i] < from) continue;
    const settle = days[i + HOLD_DAYS];
    if (!settle || settle > end) break;
    out.push(i);
  }
  return out;
}

export type StockOnDay = {
  code: string;
  volume: number | null;
  close: number | null;
  listDate: string | null;
  delistDate: string | null;
};

/** 当天可抽的股票：已上市、到结算日都没退市、当天有成交（未停牌）。后来退市的公司照样算。 */
export function isEligibleStock(stock: StockOnDay, day0: string, day20: string): boolean {
  if (!stock.listDate || stock.listDate > day0) return false;
  if (stock.delistDate && stock.delistDate <= day20) return false;
  if (!(stock.volume != null && stock.volume > 0)) return false;
  if (!(stock.close != null && stock.close > 0)) return false;
  return true;
}

// ---------- 一局的数据 ----------

export type ChallengeBar = {
  date: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number | null;
  amount: number | null;
  totalMv: number | null;
};

export type GameData = {
  id: string;
  code: string;
  market: string;
  board: Board;
  nameAsOf: string;
  listDate: string | null;
  /** 市场交易日：days[0] 是抽中日，days[HOLD_DAYS] 是结算日 */
  days: string[];
  /** 个股 K 线，升序：抽中日及之前最多 HISTORY_BARS + 80 根（多出的用于推断 ST 与指标预热，不送给客户端），加上持有期内的 */
  bars: ChallengeBar[];
  /** 与 bars 对齐：相对抽中日的市场交易日偏移 */
  offsets: number[];
  day0Index: number;
  actions: CorporateAction[];
  /** 沪深300全收益：date -> close，已向前补齐到 days 每一天 */
  bench: Record<string, number>;
};

/** 每根 K 线的涨跌停基准：前一根收盘价；中间（含停牌期间）有除权除息的，用除权除息参考价。 */
export function limitBarsOf(bars: ChallengeBar[], actions: CorporateAction[]): LimitBar[] {
  return bars.map((bar, i) => {
    if (i === 0) return { date: bar.date, high: bar.high, low: bar.low, close: bar.close, base: null };
    const prev = bars[i - 1];
    let base = prev.close;
    for (const action of actions) {
      if (action.exDate > prev.date && action.exDate <= bar.date) base = exReferencePrice(base, action);
    }
    return { date: bar.date, high: bar.high, low: bar.low, close: bar.close, base };
  });
}

// ---------- 下单回放 ----------

/** 普通模式只有 buy / sell；两融模式多三种：融资买入、融券卖出、买券还券（sell 在两融里是卖券还款）。 */
export type ChallengeSide = OrderSide | "margin_buy" | "short" | "cover";
export const CHALLENGE_SIDES: readonly ChallengeSide[] = ["buy", "sell", "margin_buy", "short", "cover"];

export type ChallengeOrder = { step: number; side: ChallengeSide; lots: number };

export type LedgerItem = {
  t: number;
  /** buy/sell/dividend/bonus/rights 普通模式用；其余只在两融模式出现 */
  kind: "buy" | "sell" | "dividend" | "bonus" | "rights" | "margin_buy" | "short" | "cover" | "liq_sell" | "liq_cover" | "liq_blocked";
  price: number;
  shares: number;
  amount: number;
  fee: number;
  note?: string;
};

export type TodayView = {
  t: number;
  suspended: boolean;
  close: number;
  base: number | null;
  pct: number | null;
  limitPct: number;
  limitUpPrice: number | null;
  limitDownPrice: number | null;
  limitUp: boolean;
  limitDown: boolean;
};

export type AccountSummary = {
  cash: number;
  shares: number;
  sellable: number;
  costPrice: number | null;
  marketValue: number;
  equity: number;
  returnPct: number;
  maxBuyLots: number;
  maxSellLots: number;
};

export type ChallengeEquityPoint = {
  t: number;
  date: string;
  equity: number;
  returnPct: number;
  holdReturnPct: number | null;
  benchReturnPct: number | null;
};

export type ChallengeEquityCurve = {
  points: ChallengeEquityPoint[];
  maxDrawdown: number | null;
  maxDrawdownPeakT: number | null;
  maxDrawdownTroughT: number | null;
  winRate: number | null;
  closedTrades: number;
};

export type RevealView = {
  code: string;
  name: string;
  board: Board;
  startDate: string;
  endDate: string;
  /** 与 bars 对齐的真实日期 */
  dates: string[];
  playerReturn: number;
  holdReturn: number | null;
  holdNotional: number;
  holdBlockedAtOpen: boolean;
  benchReturn: number | null;
  ledgerDates: string[];
  /** 第 0..HOLD_DAYS 天的收盘净值曲线、最大回撤与了结胜率 */
  curve: ChallengeEquityCurve;
};

export type ChallengeView = {
  id: string;
  step: number;
  holdDays: number;
  initialCash: number;
  bars: Array<{ t: number; open: number; high: number; low: number; close: number; volume: number | null; amount: number | null; totalMv: number | null }>;
  /** 可见窗口之前的收盘价，只给图表算均线/MACD，不带日期 */
  warmupCloses: number[];
  /** 可见窗口之前的 [high, low, close]，只给图表算 KDJ，不带日期 */
  warmupHlc: HlcTuple[];
  today: TodayView;
  account: AccountSummary;
  ledger: LedgerItem[];
  accepted: number;
  rejected?: { index: number; reason: string };
  reveal?: RevealView;
  /** 进度凭证，由接口层签发；下一次请求要带上 */
  token?: string;
  /** 只在两融模式出现；普通模式的回包里没有这两个字段 */
  mode?: "margin";
  margin?: MarginView;
};

/** 两融账户的明细。比例都是小数（1.3 = 130%）。 */
export type MarginView = {
  loan: number;
  interestFinance: number;
  interestShort: number;
  shortShares: number;
  shortSellable: number;
  shortMarketValue: number;
  shortProceeds: number;
  longMarketValue: number;
  /** 维持担保比例 = (现金 + 持仓市值) ÷ (融资负债 + 融券市值 + 应计利息)；没有负债时为 null */
  ratio: number | null;
  /** 总持仓市值 ÷ 净资产 */
  leverage: number | null;
  /** 当前低于 130%：下一次收盘会被强平（涨跌停受阻则顺延） */
  liquidationRisk: boolean;
  maxMarginBuyLots: number;
  maxShortLots: number;
  maxCoverLots: number;
  maxRepayLots: number;
  financeRate: number;
  shortRate: number;
  maintenanceMin: number;
};

export class ChallengeError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

type Prepared = {
  game: GameData;
  limits: LimitBar[];
  barIndexByDate: Map<string, number>;
  dayOffset: Map<string, number>;
};

function prepare(game: GameData): Prepared {
  const barIndexByDate = new Map<string, number>();
  game.bars.forEach((bar, i) => barIndexByDate.set(bar.date, i));
  const dayOffset = new Map<string, number>();
  game.days.forEach((day, i) => dayOffset.set(day, i));
  game.bars.forEach((bar, i) => dayOffset.set(bar.date, game.offsets[i]));
  return { game, limits: limitBarsOf(game.bars, game.actions), barIndexByDate, dayOffset };
}

/** 某个持有期日（step）当天的涨跌停状态；停牌返回 null。 */
export function limitOnStep(game: GameData, step: number): LimitStatus | null {
  const p = prepare(game);
  const index = p.barIndexByDate.get(game.days[step]);
  if (index == null) return null;
  return limitStatus(p.limits, index, game.board, game.nameAsOf);
}

function lastBarIndexOnOrBefore(game: GameData, date: string): number {
  let found = -1;
  for (let i = 0; i < game.bars.length; i += 1) {
    if (game.bars[i].date <= date) found = i;
    else break;
  }
  return found;
}

function offsetOfDate(p: Prepared, date: string): number {
  const direct = p.dayOffset.get(date);
  if (direct != null) return direct;
  // 除权日不是交易日时，记到下一个交易日
  const next = p.game.days.findIndex((day) => day >= date);
  return next >= 0 ? next : HOLD_DAYS;
}

function equityAt(game: GameData, account: Account, date: string, base: number | null): number {
  const index = lastBarIndexOnOrBefore(game, date);
  const bar = game.bars[index];
  const suspended = bar.date !== date;
  const view = markToMarket(
    account,
    date,
    { [game.code]: { close: bar.close, prevClose: suspended ? bar.close : base, suspended } },
    game.actions,
  );
  return view.equity ?? account.initialCash;
}

/** 开局日收盘买入并持有到结算日（含分红送配），返回每日累计收益率序列。 */
export function buyAndHoldCurve(game: GameData): { daily: Array<number | null>; notional: number } {
  const close0 = game.bars[game.day0Index].close;
  const day0 = game.days[0];
  let notional = INITIAL_CASH;
  while (maxBuyLots(notional, close0) < 1 && notional < 1e9) notional *= 10;
  const lots = maxBuyLots(notional, close0);
  if (lots < 1) return { daily: game.days.map(() => null), notional };
  const placed = placeOrder(
    createAccount(notional),
    { date: day0, side: "buy", lots, price: close0, code: game.code, name: game.code },
    game.actions,
  );
  if (!placed.ok) return { daily: game.days.map(() => null), notional };
  const daily = game.days.map((day) => equityAt(game, placed.value, day, null) / notional - 1);
  return { daily, notional };
}

/** 开局日收盘买入并持有到结算日（含分红送配）。100 万仍买不起一手（股价超过约 1 万元）时放大本金测算。 */
export function buyAndHoldReturn(game: GameData): { ret: number | null; notional: number } {
  const { daily, notional } = buyAndHoldCurve(game);
  return { ret: daily[HOLD_DAYS] ?? null, notional };
}

export function benchReturn(game: GameData): number | null {
  const start = game.bench[game.days[0]];
  const end = game.bench[game.days[HOLD_DAYS]];
  if (!(start > 0) || !(end > 0)) return null;
  return end / start - 1;
}

/** 计算单局最大回撤及起止交易日偏移（复用 paper-trading.ts 同一口径：高峰到其后最低点跌幅，负数或 0）。 */
export function maxDrawdownDetail(points: Array<{ t: number; equity: number }>): {
  maxDrawdown: number | null;
  peakT: number | null;
  troughT: number | null;
} {
  if (points.length === 0) return { maxDrawdown: null, peakT: null, troughT: null };
  let peak = points[0].equity;
  let peakT = points[0].t;
  let worst = 0;
  let bestPeakT: number | null = null;
  let bestTroughT: number | null = null;
  for (const pt of points) {
    if (pt.equity > peak) {
      peak = pt.equity;
      peakT = pt.t;
    }
    if (peak > 0) {
      const dd = (pt.equity - peak) / peak;
      if (dd < worst) {
        worst = dd;
        bestPeakT = peakT;
        bestTroughT = pt.t;
      }
    }
  }
  return { maxDrawdown: worst, peakT: bestPeakT, troughT: bestTroughT };
}

/** 按每日收盘资产组装单局收益曲线（含买入持有和沪深300对照）。 */
export function buildChallengeCurve(
  game: GameData,
  playerEquities: number[],
  winRate: number | null,
  closedTrades: number,
  holdDaily?: Array<number | null>,
): ChallengeEquityCurve {
  const holdSeries = holdDaily ?? buyAndHoldCurve(game).daily;
  const benchStart = game.bench[game.days[0]];
  const points: ChallengeEquityPoint[] = game.days.map((day, t) => {
    const equity = playerEquities[t] ?? INITIAL_CASH;
    const benchClose = game.bench[day];
    return {
      t,
      date: day,
      equity,
      returnPct: equity / INITIAL_CASH - 1,
      holdReturnPct: holdSeries[t] ?? null,
      benchReturnPct: benchStart > 0 && benchClose > 0 ? benchClose / benchStart - 1 : null,
    };
  });
  const dd = maxDrawdownDetail(points);
  return {
    points,
    maxDrawdown: dd.maxDrawdown,
    maxDrawdownPeakT: dd.peakT,
    maxDrawdownTroughT: dd.troughT,
    winRate,
    closedTrades,
  };
}

export function parseOrders(raw: unknown): ChallengeOrder[] {
  if (raw == null) return [];
  if (!Array.isArray(raw)) throw new ChallengeError(400, "orders 格式不对。");
  if (raw.length > MAX_ORDERS) throw new ChallengeError(400, `一局最多 ${MAX_ORDERS} 笔。`);
  return raw.map((item) => {
    const o = item as Record<string, unknown>;
    const step = Number(o?.step);
    const lots = Number(o?.lots);
    const side = o?.side;
    if (!Number.isInteger(step) || step < 0 || step > HOLD_DAYS) throw new ChallengeError(400, "交易日不对。");
    if (typeof side !== "string" || !CHALLENGE_SIDES.includes(side as ChallengeSide)) throw new ChallengeError(400, "买卖方向不对。");
    if (!Number.isInteger(lots) || lots < 1 || lots > 1_000_000) throw new ChallengeError(400, "手数不对。");
    return { step, side: side as ChallengeSide, lots };
  });
}

/**
 * 按真实日期回放这局到 step 天收盘。只回传 step 之前（含）的 K 线；日期、代码、简称只在 reveal 里给。
 * 订单按顺序校验，遇到第一笔不合规的就停，后面的都不算。
 */
export function playGame(game: GameData, stepInput: unknown, ordersInput: unknown, wantReveal = false): ChallengeView {
  const step = Number(stepInput);
  if (!Number.isInteger(step) || step < 0 || step > HOLD_DAYS) throw new ChallengeError(400, `天数要在 0 到 ${HOLD_DAYS} 之间。`);
  const orders = parseOrders(ordersInput);
  const p = prepare(game);
  const date = game.days[step];

  let account = createAccount(INITIAL_CASH);
  let accepted = 0;
  let rejected: { index: number; reason: string } | undefined;
  let lastStep = 0;
  for (let i = 0; i < orders.length; i += 1) {
    const order = orders[i];
    const reason = (() => {
      if (order.step > step) return "还没到这一天。";
      if (order.step < lastStep) return "订单要按日期先后排列。";
      if (order.side !== "buy" && order.side !== "sell") return "普通模式没有这个操作。";
      const day = game.days[order.step];
      const index = p.barIndexByDate.get(day);
      if (index == null) return "这一天停牌，不能交易。";
      const status = limitStatus(p.limits, index, game.board, game.nameAsOf);
      if (order.side === "buy" && status.limitUp) return "收盘涨停，买不进。";
      if (order.side === "sell" && status.limitDown) return "收盘跌停，卖不出。";
      const placed = placeOrder(
        account,
        { date: day, side: order.side, lots: order.lots, price: game.bars[index].close, code: game.code, name: game.code },
        game.actions,
      );
      if (!placed.ok) return placed.reason;
      account = placed.value;
      return null;
    })();
    if (reason) {
      rejected = { index: i, reason };
      break;
    }
    lastStep = order.step;
    accepted += 1;
  }

  // 当天行情
  const lastIndex = lastBarIndexOnOrBefore(game, date);
  const todayIndex = p.barIndexByDate.get(date);
  const suspended = todayIndex == null;
  const lastBar = game.bars[lastIndex];
  const status = suspended ? null : limitStatus(p.limits, todayIndex, game.board, game.nameAsOf);
  const base = suspended ? null : p.limits[todayIndex].base;
  const today: TodayView = {
    t: step,
    suspended,
    close: lastBar.close,
    base,
    pct: !suspended && base ? lastBar.close / base - 1 : null,
    limitPct: status?.pct ?? 0,
    limitUpPrice: status?.up ?? null,
    limitDownPrice: status?.down ?? null,
    limitUp: status?.limitUp ?? false,
    limitDown: status?.limitDown ?? false,
  };

  // 账户
  const state = stateAt(account, date, game.actions);
  const holding = holdingOf(state.holdings, game.code);
  const equity = equityAt(game, account, date, base);
  const shares = holding?.shares ?? 0;
  const summary: AccountSummary = {
    cash: state.cash,
    shares,
    sellable: holding?.sellable ?? 0,
    costPrice: holding?.costPrice ?? null,
    marketValue: shares * lastBar.close,
    equity,
    returnPct: equity / INITIAL_CASH - 1,
    maxBuyLots: suspended ? 0 : maxBuyLots(state.cash, lastBar.close),
    maxSellLots: suspended ? 0 : maxSellLots(holding?.sellable ?? 0),
  };

  const ledgerTrades = buildLedger(account, game.actions, date).filter((trade) => trade.date <= date);
  const ledger: LedgerItem[] = ledgerTrades.map((trade) => {
    const item: LedgerItem = {
      t: offsetOfDate(p, trade.date),
      kind: trade.side,
      price: trade.price,
      shares: trade.shares,
      amount: trade.amount,
      fee: trade.fee,
    };
    if (trade.side === "rights" && trade.shares === 0) item.note = "现金不足，未参与配股";
    return item;
  });

  const shownFrom = Math.max(0, game.day0Index - (HISTORY_BARS - 1));
  const shown: number[] = [];
  for (let i = shownFrom; i < game.bars.length; i += 1) {
    if (game.bars[i].date > date) break;
    shown.push(i);
  }
  const bars = shown.map((i) => ({
    t: game.offsets[i],
    open: game.bars[i].open,
    high: game.bars[i].high,
    low: game.bars[i].low,
    close: game.bars[i].close,
    volume: game.bars[i].volume,
    amount: game.bars[i].amount,
    totalMv: game.bars[i].totalMv,
  }));
  const warmupCloses = warmupClosesFrom(
    game.bars.map((bar) => bar.close),
    shownFrom,
    INDICATOR_WARMUP_BARS,
  );
  const warmupHlc = warmupHlcFrom(game.bars, shownFrom, INDICATOR_WARMUP_BARS);

  const view: ChallengeView = {
    id: game.id,
    step,
    holdDays: HOLD_DAYS,
    initialCash: INITIAL_CASH,
    bars,
    warmupCloses,
    warmupHlc,
    today,
    account: summary,
    ledger,
    accepted,
    ...(rejected ? { rejected } : {}),
  };

  if (wantReveal) {
    if (step < HOLD_DAYS) throw new ChallengeError(400, `走完 ${HOLD_DAYS} 个交易日才能揭晓。`);
    const hold = buyAndHoldCurve(game);
    const day0Status = limitStatus(p.limits, game.day0Index, game.board, game.nameAsOf);
    const playerEquities = game.days.map((day) => equityAt(game, account, day, null));
    const endDay = game.days[HOLD_DAYS];
    const closedTrades = account.trades.filter((trade) => trade.date <= endDay && trade.side === "sell").length;
    const curve = buildChallengeCurve(game, playerEquities, sellWinRate(account, endDay), closedTrades, hold.daily);
    view.reveal = {
      code: game.code,
      name: game.nameAsOf,
      board: game.board,
      startDate: game.days[0],
      endDate: endDay,
      dates: shown.map((i) => game.bars[i].date),
      playerReturn: summary.returnPct,
      holdReturn: hold.daily[HOLD_DAYS] ?? null,
      holdNotional: hold.notional,
      holdBlockedAtOpen: day0Status.limitUp,
      benchReturn: benchReturn(game),
      ledgerDates: ledgerTrades.map((trade) => trade.date),
      curve,
    };
  }
  return view;
}
