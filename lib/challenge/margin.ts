// 两融模式（简化版融资融券）：在同一局的行情上，多出融资买入、融券卖出、买券还券、卖券还款四种操作。
// 纯计算，不碰数据库。普通模式完全不经过这里。
//
// 规则（页面「两融规则」与此一致）：
// - 本金 100 万。融资只借自有现金不足的部分；总持仓市值不得超过净资产的 2 倍（最多 1 倍杠杆）。
// - 融券卖出的市值不得超过净资产的 1 倍。同一时间只能是多头或空头。
// - 融资年息 7%，按融资余额和自然日计息；融券年息 9%，按融券卖出金额和自然日计息；一年按 365 天。
//   利息每天累计成负债，不滚动计息，计入净资产。
// - 维持担保比例 = (现金 + 持仓市值) ÷ (融资负债 + 融券市值 + 应计利息)。收盘低于 130% 强平：
//   当天收盘价平掉全部持仓；遇到停牌、涨停（买券还券）或跌停（卖出）平不掉的，顺延到下一个可成交的收盘。
//   第 20 天是结算日，不再执行强平。
// - 收盘涨停不能买（含融资买入、买券还券），收盘跌停不能卖（含卖券还款、融券卖出）。
// - T+1：当天买入的不能当天卖，当天融券卖出的不能当天还券。强平不受 T+1 限制。
// - 手续费、印花税同普通模式（佣金万五，卖出和融券卖出另收印花税万五）。
// - 分红送转照常入账，不扣股息税；融券持仓要补偿现金分红，送转股数计入应还数量；配股在两融局里按放弃处理。
// - 计分仍是 第 20 天净资产 ÷ 100 万 − 1，对照的买入持有和沪深300 都是不加杠杆的。

import { LOT_SIZE, calcFees, maxBuyLots, round2 } from "@/lib/paper-trading";
import { limitStatus } from "@/lib/challenge/rules";
import {
  ChallengeError,
  INITIAL_CASH,
  buildChallengeCurve,
  limitBarsOf,
  parseOrders,
  playGame,
  type ChallengeOrder,
  type ChallengeView,
  type GameData,
  type LedgerItem,
  type MarginView,
} from "@/lib/challenge/game";

export type ChallengeMode = "normal" | "margin";

export const FINANCE_RATE = 0.07;
export const SHORT_RATE = 0.09;
export const MAINTENANCE_MIN = 1.3;
/** 总持仓（多头）市值 ≤ 净资产 × 2 */
export const LONG_CAP = 2;
/** 融券卖出市值 ≤ 净资产 × 1 */
export const SHORT_CAP = 1;
export const DAYS_PER_YEAR = 365;

export function parseMode(raw: unknown): ChallengeMode {
  if (raw == null || raw === "" || raw === "normal") return "normal";
  if (raw === "margin") return "margin";
  throw new ChallengeError(400, "模式不对。");
}

export const MODE_LABEL: Record<ChallengeMode, string> = { normal: "普通", margin: "两融" };

type State = {
  cash: number;
  longShares: number;
  longLocked: number;
  longCost: number;
  shortShares: number;
  shortLocked: number;
  shortProceeds: number;
  loan: number;
  interestFinance: number;
  interestShort: number;
};

type Log = LedgerItem & { date: string };

function daysBetween(a: string, b: string): number {
  const ms = Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`);
  return Math.max(0, Math.round(ms / 86_400_000));
}

function equityOf(s: State, price: number): number {
  return s.cash + s.longShares * price - s.shortShares * price - s.loan - s.interestFinance - s.interestShort;
}

function liabilitiesOf(s: State, price: number): number {
  return s.loan + s.shortShares * price + s.interestFinance + s.interestShort;
}

export function maintenanceRatio(s: Pick<State, "cash" | "longShares" | "shortShares" | "loan" | "interestFinance" | "interestShort">, price: number): number | null {
  const liabilities = liabilitiesOf(s as State, price);
  if (!(liabilities > 0)) return null;
  return (s.cash + s.longShares * price) / liabilities;
}

function newState(): State {
  return {
    cash: INITIAL_CASH,
    longShares: 0,
    longLocked: 0,
    longCost: 0,
    shortShares: 0,
    shortLocked: 0,
    shortProceeds: 0,
    loan: 0,
    interestFinance: 0,
    interestShort: 0,
  };
}

/** 融资买入最多能买几手（总持仓市值 ≤ 2 × 净资产，扣完手续费后）。 */
export function maxMarginBuyLots(s: State, price: number): number {
  if (!(price > 0) || s.shortShares > 0) return 0;
  const equity = equityOf(s, price);
  if (!(equity > 0)) return 0;
  const longMv = s.longShares * price;
  const fits = (lots: number) => {
    const amount = lots * LOT_SIZE * price;
    const fee = calcFees("buy", amount).fee;
    return longMv + amount <= LONG_CAP * (equity - fee) + 1e-6;
  };
  let lots = Math.max(0, Math.floor((LONG_CAP * equity - longMv) / (1 + LONG_CAP * 0.0005) / (LOT_SIZE * price)));
  while (lots > 0 && !fits(lots)) lots -= 1;
  while (fits(lots + 1)) lots += 1;
  return Math.max(0, lots);
}

/** 融券卖出最多能卖几手（融券市值 ≤ 1 × 净资产，扣完手续费后）。 */
export function maxShortLots(s: State, price: number): number {
  if (!(price > 0) || s.longShares > 0) return 0;
  const equity = equityOf(s, price);
  if (!(equity > 0)) return 0;
  const shortMv = s.shortShares * price;
  const fits = (lots: number) => {
    const amount = lots * LOT_SIZE * price;
    const fee = calcFees("sell", amount).fee;
    return shortMv + amount <= SHORT_CAP * (equity - fee) + 1e-6;
  };
  let lots = Math.max(0, Math.floor((SHORT_CAP * equity - shortMv) / (1 + SHORT_CAP * 0.001) / (LOT_SIZE * price)));
  while (lots > 0 && !fits(lots)) lots -= 1;
  while (fits(lots + 1)) lots += 1;
  return Math.max(0, lots);
}

export type MarginSim = {
  state: State;
  ledger: Log[];
  accepted: number;
  rejected?: { index: number; reason: string };
  /** 最后一个收盘价（停牌取之前最近的收盘） */
  price: number;
  suspended: boolean;
  limitUp: boolean;
  limitDown: boolean;
  /** 第 0..step 天每天收盘（含强平后）的净资产 */
  dailyEquities: number[];
  /** 已了结平仓（卖出/买券还券/强平）笔数与盈利笔数 */
  closedTrades: number;
  closedWins: number;
};

/** 回放到 step 天收盘（含当天订单，不含当天收盘的强平检查）。 */
export function simulateMargin(game: GameData, step: number, orders: ChallengeOrder[]): MarginSim {
  const limits = limitBarsOf(game.bars, game.actions);
  const indexByDate = new Map<string, number>();
  game.bars.forEach((bar, i) => indexByDate.set(bar.date, i));

  const state = newState();
  const ledger: Log[] = [];
  const dailyEquities: number[] = [];
  let shortNetProceeds = 0;
  let closedTrades = 0;
  let closedWins = 0;
  let accepted = 0;
  let rejected: { index: number; reason: string } | undefined;
  let oi = 0;

  const priceOn = (date: string): number => {
    let found = game.bars[0].close;
    for (const bar of game.bars) {
      if (bar.date <= date) found = bar.close;
      else break;
    }
    return found;
  };

  const record = (k: number, item: Omit<LedgerItem, "t">) => {
    ledger.push({ ...item, t: k, date: game.days[k] });
  };

  const applyOrder = (order: ChallengeOrder, k: number): string | null => {
    const date = game.days[k];
    const index = indexByDate.get(date);
    if (index == null) return "这一天停牌，不能交易。";
    const status = limitStatus(limits, index, game.board, game.nameAsOf);
    const price = game.bars[index].close;
    const shares = order.lots * LOT_SIZE;
    const amount = round2(shares * price);

    switch (order.side) {
      case "buy":
      case "margin_buy": {
        if (status.limitUp) return "收盘涨停，买不进。";
        if (state.shortShares > 0) return "还有融券没还，先买券还券。";
        const fee = calcFees("buy", amount).fee;
        const cost = round2(amount + fee);
        if (order.side === "buy") {
          if (cost > state.cash + 1e-9) return "现金不足；不够的部分可以用融资买入。";
        } else {
          const equity = equityOf(state, price);
          if (!(state.longShares * price + amount <= LONG_CAP * (equity - fee) + 1e-6)) {
            return "超过融资上限：总持仓市值不能超过净资产的 2 倍。";
          }
        }
        const useCash = Math.min(Math.max(0, state.cash), cost);
        const borrow = round2(cost - useCash);
        state.cash = round2(state.cash - useCash);
        state.loan = round2(state.loan + borrow);
        state.longShares += shares;
        state.longLocked += shares;
        state.longCost = round2(state.longCost + cost);
        record(k, { kind: order.side === "buy" ? "buy" : "margin_buy", price, shares, amount, fee, ...(borrow > 0 ? { note: `借入 ${borrow.toFixed(2)}` } : {}) });
        return null;
      }
      case "sell": {
        if (status.limitDown) return "收盘跌停，卖不出。";
        if (state.longShares <= 0) return "没有可卖的持仓。";
        if (shares > state.longShares - state.longLocked) return "可卖不足：当天买入的要到下一个交易日才能卖。";
        const fee = calcFees("sell", amount).fee;
        const net = round2(amount - fee);
        const avgCost = state.longShares > 0 ? state.longCost / state.longShares : 0;
        closedTrades += 1;
        if (net - avgCost * shares > 0) closedWins += 1;
        const repay = Math.min(state.loan, net);
        state.loan = round2(state.loan - repay);
        state.cash = round2(state.cash + net - repay);
        state.longCost = round2(state.longCost * ((state.longShares - shares) / state.longShares));
        state.longShares -= shares;
        record(k, { kind: "sell", price, shares, amount, fee, ...(repay > 0 ? { note: `还款 ${repay.toFixed(2)}` } : {}) });
        return null;
      }
      case "short": {
        if (status.limitDown) return "收盘跌停，融券卖出被禁止。";
        if (state.longShares > 0) return "还有多头持仓，先卖出再融券。";
        const fee = calcFees("sell", amount).fee;
        const equity = equityOf(state, price);
        if (!(state.shortShares * price + amount <= SHORT_CAP * (equity - fee) + 1e-6)) {
          return "超过融券上限：融券市值不能超过净资产的 1 倍。";
        }
        state.cash = round2(state.cash + amount - fee);
        state.shortShares += shares;
        state.shortLocked += shares;
        state.shortProceeds = round2(state.shortProceeds + amount);
        shortNetProceeds = round2(shortNetProceeds + amount - fee);
        record(k, { kind: "short", price, shares, amount, fee });
        return null;
      }
      case "cover": {
        if (status.limitUp) return "收盘涨停，买券还券被禁止。";
        if (state.shortShares <= 0) return "没有融券需要归还。";
        if (shares > state.shortShares - state.shortLocked) return "当天融券卖出的要到下一个交易日才能还券。";
        const fee = calcFees("buy", amount).fee;
        const cost = round2(amount + fee);
        if (cost > state.cash + 1e-9) return "现金不足，买不了这么多券。";
        const avgProceeds = state.shortShares > 0 ? shortNetProceeds / state.shortShares : 0;
        closedTrades += 1;
        if (avgProceeds * shares - cost > 0) closedWins += 1;
        state.cash = round2(state.cash - cost);
        state.shortProceeds = round2(state.shortProceeds * ((state.shortShares - shares) / state.shortShares));
        shortNetProceeds = round2(shortNetProceeds * ((state.shortShares - shares) / state.shortShares));
        state.shortShares -= shares;
        record(k, { kind: "cover", price, shares, amount, fee });
        return null;
      }
    }
  };

  const liquidate = (k: number) => {
    const date = game.days[k];
    const index = indexByDate.get(date);
    const price = priceOn(date);
    const ratio = maintenanceRatio(state, price);
    if (ratio == null || !(ratio < MAINTENANCE_MIN)) return;
    if (state.longShares <= 0 && state.shortShares <= 0) return;
    const status = index == null ? null : limitStatus(limits, index, game.board, game.nameAsOf);
    if (state.longShares > 0) {
      if (index == null || status?.limitDown) {
        record(k, { kind: "liq_blocked", price, shares: 0, amount: 0, fee: 0, note: index == null ? "停牌，强平顺延" : "跌停，强平顺延" });
        return;
      }
      const shares = state.longShares;
      const amount = round2(shares * price);
      const fee = calcFees("sell", amount).fee;
      const net = round2(amount - fee);
      closedTrades += 1;
      if (net - state.longCost > 0) closedWins += 1;
      const repay = Math.min(state.loan, net);
      state.loan = round2(state.loan - repay);
      state.cash = round2(state.cash + net - repay);
      state.longShares = 0;
      state.longLocked = 0;
      state.longCost = 0;
      record(k, { kind: "liq_sell", price, shares, amount, fee, note: `维持担保比例 ${(ratio * 100).toFixed(0)}%` });
      return;
    }
    if (index == null || status?.limitUp) {
      record(k, { kind: "liq_blocked", price, shares: 0, amount: 0, fee: 0, note: index == null ? "停牌，强平顺延" : "涨停，强平顺延" });
      return;
    }
    const shares = state.shortShares;
    const amount = round2(shares * price);
    const fee = calcFees("buy", amount).fee;
    closedTrades += 1;
    if (shortNetProceeds - (amount + fee) > 0) closedWins += 1;
    state.cash = round2(state.cash - amount - fee);
    state.shortShares = 0;
    state.shortLocked = 0;
    state.shortProceeds = 0;
    shortNetProceeds = 0;
    record(k, { kind: "liq_cover", price, shares, amount, fee, note: `维持担保比例 ${(ratio * 100).toFixed(0)}%` });
  };

  for (let k = 0; k <= step; k += 1) {
    if (k > 0) {
      const prevDate = game.days[k - 1];
      const date = game.days[k];
      // 利息：按上一个收盘后的余额，计到今天（自然日）
      const gap = daysBetween(prevDate, date);
      state.interestFinance += (state.loan * FINANCE_RATE * gap) / DAYS_PER_YEAR;
      state.interestShort += (state.shortProceeds * SHORT_RATE * gap) / DAYS_PER_YEAR;
      // 除权除息：落在 (上一交易日, 今天] 内的都在今天入账
      for (const action of game.actions) {
        if (!(action.exDate > prevDate && action.exDate <= date)) continue;
        const cash10 = action.cashPer10 || 0;
        const stock10 = (action.bonusPer10 || 0) + (action.transferPer10 || 0);
        if (state.longShares > 0) {
          const dividend = round2((state.longShares * cash10) / 10);
          if (dividend > 0) {
            state.cash = round2(state.cash + dividend);
            record(k, { kind: "dividend", price: 0, shares: 0, amount: dividend, fee: 0 });
          }
          const extra = Math.floor((state.longShares * stock10) / 10);
          if (extra > 0) {
            state.longShares += extra;
            record(k, { kind: "bonus", price: 0, shares: extra, amount: 0, fee: 0 });
          }
        }
        if (state.shortShares > 0) {
          const owed = round2((state.shortShares * cash10) / 10);
          if (owed > 0) {
            state.cash = round2(state.cash - owed);
            record(k, { kind: "dividend", price: 0, shares: 0, amount: -owed, fee: 0, note: "融券红利补偿" });
          }
          const extra = Math.floor((state.shortShares * stock10) / 10);
          if (extra > 0) {
            state.shortShares += extra;
            record(k, { kind: "bonus", price: 0, shares: -extra, amount: 0, fee: 0, note: "融券应还股数增加" });
          }
        }
      }
      // 新的一天：T+1 解锁
      state.longLocked = 0;
      state.shortLocked = 0;
    }

    while (oi < orders.length && !rejected) {
      const order = orders[oi];
      if (order.step < k) {
        rejected = { index: oi, reason: "订单要按日期先后排列。" };
        break;
      }
      if (order.step > k) break;
      const reason = applyOrder(order, k);
      if (reason) {
        rejected = { index: oi, reason };
        break;
      }
      oi += 1;
      accepted += 1;
    }

    // 收盘强平检查：只在已经走过的日子（不含当前这一天，也不含结算日）执行
    if (k < step) liquidate(k);
    dailyEquities.push(equityOf(state, priceOn(game.days[k])));
  }
  if (!rejected && oi < orders.length) rejected = { index: oi, reason: "还没到这一天。" };

  const date = game.days[step];
  const index = indexByDate.get(date);
  const price = priceOn(date);
  const status = index == null ? null : limitStatus(limits, index, game.board, game.nameAsOf);
  return {
    state,
    ledger,
    accepted,
    ...(rejected ? { rejected } : {}),
    price,
    suspended: index == null,
    limitUp: status?.limitUp ?? false,
    limitDown: status?.limitDown ?? false,
    dailyEquities,
    closedTrades,
    closedWins,
  };
}

/** 两融模式下回放这局。行情部分（K 线、当天状态、揭晓里的真实日期、买入持有、沪深300）直接取普通回放的结果，账户和流水换成两融的。 */
export function playMarginGame(game: GameData, stepInput: unknown, ordersInput: unknown, wantReveal = false): ChallengeView {
  const orders = parseOrders(ordersInput);
  const base = playGame(game, stepInput, [], wantReveal);
  const step = base.step;
  const sim = simulateMargin(game, step, orders);
  const { state, price } = sim;

  const equity = equityOf(state, price);
  const longMv = state.longShares * price;
  const shortMv = state.shortShares * price;
  const ratio = maintenanceRatio(state, price);
  const suspended = sim.suspended;

  const maxCash = suspended || sim.limitUp || state.shortShares > 0 ? 0 : maxBuyLots(Math.max(0, state.cash), price);
  const maxMargin = suspended || sim.limitUp ? 0 : maxMarginBuyLots(state, price);
  const maxShort = suspended || sim.limitDown ? 0 : maxShortLots(state, price);
  const maxRepay = suspended || sim.limitDown ? 0 : Math.floor((state.longShares - state.longLocked) / LOT_SIZE);
  const maxCoverRaw = suspended || sim.limitUp ? 0 : Math.floor((state.shortShares - state.shortLocked) / LOT_SIZE);
  const maxCover = Math.min(maxCoverRaw, maxBuyLots(Math.max(0, state.cash), price));

  const margin: MarginView = {
    loan: round2(state.loan),
    interestFinance: round2(state.interestFinance),
    interestShort: round2(state.interestShort),
    shortShares: state.shortShares,
    shortSellable: Math.max(0, state.shortShares - state.shortLocked),
    shortMarketValue: round2(shortMv),
    shortProceeds: round2(state.shortProceeds),
    longMarketValue: round2(longMv),
    ratio,
    leverage: equity > 0 ? (longMv + shortMv) / equity : null,
    liquidationRisk: ratio != null && ratio < MAINTENANCE_MIN && (state.longShares > 0 || state.shortShares > 0),
    maxMarginBuyLots: maxMargin,
    maxShortLots: maxShort,
    maxCoverLots: maxCover,
    maxRepayLots: maxRepay,
    financeRate: FINANCE_RATE,
    shortRate: SHORT_RATE,
    maintenanceMin: MAINTENANCE_MIN,
  };

  const view: ChallengeView = {
    ...base,
    mode: "margin",
    margin,
    account: {
      cash: state.cash,
      shares: state.longShares,
      sellable: Math.max(0, state.longShares - state.longLocked),
      costPrice: state.longShares > 0 ? state.longCost / state.longShares : null,
      marketValue: longMv,
      equity,
      returnPct: equity / INITIAL_CASH - 1,
      maxBuyLots: maxCash,
      maxSellLots: maxRepay,
    },
    ledger: sim.ledger.map((item) => {
      const rest: LedgerItem & { date?: string } = { ...item };
      delete rest.date;
      return rest;
    }),
    accepted: sim.accepted,
  };
  if (sim.rejected) view.rejected = sim.rejected;
  else delete view.rejected;
  if (view.reveal) {
    const winRate = sim.closedTrades > 0 ? sim.closedWins / sim.closedTrades : null;
    const holdDaily = view.reveal.curve.points.map((pt) => pt.holdReturnPct);
    const curve = buildChallengeCurve(game, sim.dailyEquities, winRate, sim.closedTrades, holdDaily);
    view.reveal = { ...view.reveal, playerReturn: view.account.returnPct, ledgerDates: sim.ledger.map((item) => item.date), curve };
  }
  return view;
}

/** 按模式回放：普通走原来的 playGame，两融走 playMarginGame。 */
export function playByMode(mode: ChallengeMode, game: GameData, step: unknown, orders: unknown, wantReveal = false): ChallengeView {
  return mode === "margin" ? playMarginGame(game, step, orders, wantReveal) : playGame(game, step, orders, wantReveal);
}

/** 成绩的买卖笔数：只数玩家自己的操作，不含强平。 */
export function countPlayerTrades(ledger: LedgerItem[]): number {
  return ledger.filter((item) => ["buy", "sell", "margin_buy", "short", "cover"].includes(item.kind)).length;
}

