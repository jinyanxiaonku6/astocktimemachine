// 随机挑战的涨跌停规则。纯函数，不碰数据库和界面。
//
// 只在「当日收盘价正好等于涨停价/跌停价」时拦截：收盘涨停买不进，收盘跌停卖不出。
// 收盘价越过了按规则算出的涨跌停价，说明当天实际上不设涨跌幅（新股、股改复牌、退市整理首日等），
// 这种日子不拦，规则不会误伤。
//
// 规则来源（交易所 / 证监会原文，核对日期 2026-12-06）：
// - 主板 10%：《上海证券交易所交易规则（2023 年修订）》3.3.13、3.3.17（涨跌幅限制价格 = 前收盘价 × (1 ± 比例)，四舍五入到 0.01 元）。
// - 主板风险警示股票（ST、*ST）5%，2026-07-06 起调整为 10%：
//   上交所《上海证券交易所交易规则（2026 年修订）》发布稿（2026-04-24），深交所同步修订，2026-07-06 起施行。
// - S 板（未完成股改）5%：上交所《关于对未股改股票实施差异化交易制度的通知》，2007-01-08 起。
// - 创业板 2020-08-24 起 20%（存量股票同步由 10% 调到 20%，风险警示股票同为 20%），注册制新股前 5 个交易日不设限：
//   《深圳证券交易所创业板交易特别规定》、证监会 2020-08-21 答记者问。
// - 科创板 20%，新股前 5 个交易日不设限：《上海证券交易所科创板股票交易特别规定》（2019-07-22 开市）。
// - 北交所 30%，上市首日不设限：《北京证券交易所交易规则（试行）》（2021-11-15）；精选层 2020-07-27 起同为 30%。
// - 主板注册制新股前 5 个交易日不设限（2023-04-10 起），此前新股首日按发行价 +44%/-36% 控制（2014-06 起）。
//   库里没有发行价，首日不判断；挑战要求抽中日之前至少 20 根 K 线，所以 20 天持有期里不会碰到新股首 5 日。
//
// ST 身份：库里的简称历史几乎都是现行简称（stock_name 里没有带日期的 ST 记录），没法按当时简称判断。
// 所以按价格行为推断「这段时间是否适用 5% 限制」：在当天前 30 根、后 10 根 K 线里，
// 只要有一天最高价或最低价越过了 5% 涨跌停价，就说明当时不是 5% 限制；
// 没有越过、且至少有两天收盘正好落在 5% 涨跌停价上，就按 5%（ST、*ST、S 股）处理。
// 有带日期的风险警示简称时（nameAsOf 以 ST、*ST、S*ST、SST 开头）直接按风险警示处理。

export type Board = "main" | "chinext" | "star" | "bse";

export const CHINEXT_20PCT_FROM = "2020-08-24";
export const MAIN_RISK_WARNING_10PCT_FROM = "2026-07-06";

export type LimitBar = {
  date: string;
  high: number;
  low: number;
  close: number;
  /** 涨跌停计算基准：前收盘价，除权除息日为除权除息参考价 */
  base: number | null;
};

export function boardOf(code: string, market?: string | null): Board {
  if (market === "bj" || /^(4|8|92)/.test(code)) return "bse";
  if (/^68[89]/.test(code)) return "star";
  if (/^30[01]/.test(code)) return "chinext";
  return "main";
}

export function isRiskWarningName(name: string | null | undefined): boolean {
  if (!name) return false;
  const compact = name.replace(/\s+/g, "").toUpperCase();
  return /^(\*?ST|S\*?ST|SST)/.test(compact);
}

/** 这一天、这个板块能不能出现 5% 风险警示限制（只有这时候才需要推断 ST）。 */
export function riskWarningMatters(board: Board, date: string): boolean {
  if (board === "main") return date < MAIN_RISK_WARNING_10PCT_FROM;
  if (board === "chinext") return date < CHINEXT_20PCT_FROM;
  return false;
}

export function limitPct(board: Board, date: string, riskWarning: boolean): number {
  switch (board) {
    case "bse":
      return 0.3;
    case "star":
      return 0.2;
    case "chinext":
      if (date >= CHINEXT_20PCT_FROM) return 0.2;
      return riskWarning ? 0.05 : 0.1;
    default:
      return riskWarning && date < MAIN_RISK_WARNING_10PCT_FROM ? 0.05 : 0.1;
  }
}

/** 四舍五入到分；先放大再加一个很小的量，避免 10.005 这类浮点误差。 */
export function roundCent(value: number): number {
  return Math.round(value * 100 + 1e-7) / 100;
}

/** 交易规则 3.3.17：四舍五入到 0.01；与前收差不足 0.01 时按前收 ±0.01；跌停价不低于 0.01。 */
export function limitPrices(base: number, pct: number): { up: number; down: number } {
  let up = roundCent(base * (1 + pct));
  let down = roundCent(base * (1 - pct));
  if (up - base < 0.01 - 1e-9) up = roundCent(base + 0.01);
  if (base - down < 0.01 - 1e-9) down = roundCent(base - 0.01);
  if (down < 0.01) down = 0.01;
  return { up, down };
}

export type ExAction = {
  cashPer10: number;
  bonusPer10: number;
  transferPer10: number;
  rightsPer10: number;
  rightsPrice: number | null;
};

/**
 * 除权除息参考价 =（前收盘价 − 每股现金红利 + 配股价 × 每股配股比例）÷（1 + 每股送转比例 + 每股配股比例），四舍五入到分。
 * 除权除息日的涨跌停以这个价为基准。
 */
export function exReferencePrice(prevClose: number, action: ExAction): number {
  const cash = (action.cashPer10 || 0) / 10;
  const bonus = ((action.bonusPer10 || 0) + (action.transferPer10 || 0)) / 10;
  const rightsRatio = action.rightsPrice && action.rightsPrice > 0 ? (action.rightsPer10 || 0) / 10 : 0;
  const rightsCash = rightsRatio > 0 ? (action.rightsPrice as number) * rightsRatio : 0;
  const ref = (prevClose - cash + rightsCash) / (1 + bonus + rightsRatio);
  return ref > 0 ? roundCent(ref) : prevClose;
}

const EPS = 0.0051;

function exceeds5(bar: LimitBar): boolean {
  if (bar.base == null || !(bar.base > 0)) return false;
  const { up, down } = limitPrices(bar.base, 0.05);
  return bar.high > up + EPS || bar.low < down - EPS;
}

function closesAt5(bar: LimitBar): boolean {
  if (bar.base == null || !(bar.base > 0)) return false;
  const { up, down } = limitPrices(bar.base, 0.05);
  return Math.abs(bar.close - up) < EPS || Math.abs(bar.close - down) < EPS;
}

export const ST_WINDOW_BEFORE = 30;
export const ST_WINDOW_AFTER = 10;

/**
 * 推断 bars[index] 这天是否适用 5% 风险警示限制。
 * 只看与这天处于同一规则时期的 K 线（不跨 2020-08-24 创业板改革、2026-07-06 主板 ST 调整）。
 */
export function inferRiskWarning(
  bars: LimitBar[],
  index: number,
  board: Board,
  nameAsOf?: string | null,
): boolean {
  const day = bars[index];
  if (!day || !riskWarningMatters(board, day.date)) return false;
  if (isRiskWarningName(nameAsOf)) return true;
  const from = Math.max(0, index - ST_WINDOW_BEFORE);
  const to = Math.min(bars.length - 1, index + ST_WINDOW_AFTER);
  let hits = 0;
  for (let j = from; j <= to; j += 1) {
    const bar = bars[j];
    if (!riskWarningMatters(board, bar.date)) continue;
    if (exceeds5(bar)) return false;
    if (closesAt5(bar)) hits += 1;
  }
  return hits >= 2;
}

export type LimitStatus = {
  pct: number;
  up: number | null;
  down: number | null;
  limitUp: boolean;
  limitDown: boolean;
  riskWarning: boolean;
};

/** bars[index] 这天的涨跌停状态。基准缺失（上市首日等）时不判断。 */
export function limitStatus(bars: LimitBar[], index: number, board: Board, nameAsOf?: string | null): LimitStatus {
  const bar = bars[index];
  const riskWarning = inferRiskWarning(bars, index, board, nameAsOf);
  const pct = limitPct(board, bar.date, riskWarning);
  if (bar.base == null || !(bar.base > 0)) {
    return { pct, up: null, down: null, limitUp: false, limitDown: false, riskWarning };
  }
  const { up, down } = limitPrices(bar.base, pct);
  return {
    pct,
    up,
    down,
    limitUp: Math.abs(bar.close - up) < EPS,
    limitDown: Math.abs(bar.close - down) < EPS,
    riskWarning,
  };
}
