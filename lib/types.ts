export type Category = "policy" | "industry" | "company" | "market";

export type EventItem = {
  id: number;
  eventDate: string;
  category: Category;
  title: string;
  summary: string;
  symbols: string[];
  sourceName: string;
  sourceUrl: string | null;
  sourceNote: string | null;
};

export type IndexQuote = {
  code: string;
  name: string;
  launchDate: string;
  tradeDate: string;
  open: number;
  high: number;
  low: number;
  close: number;
  prevClose: number | null;
  pct: number | null;
};

export type IndustryQuote = {
  code: string;
  name: string;
  startDate: string;
  tradeDate: string;
  close: number;
  prevClose: number | null;
  pct: number | null;
};

export type StockQuote = {
  code: string;
  name: string;
  nameAsOf: boolean;
  industryName: string | null;
  listDate: string;
  close: number | null;
  prevClose: number | null;
  pct: number | null;
  amount: number | null;
  volume: number | null;
  /** 总市值（元）= 当日不复权收盘价 × 当日总股本；无股本数据时为 null。 */
  totalMv: number | null;
  /** 历史市盈率 PE(TTM) = 当日总市值 ÷ 观察日已公开最新滚动4季度归母净利润；负值表示亏损，缺数据时为 null。 */
  peTtm: number | null;
  tradeDate: string | null;
  suspended: boolean;
};

export type StockSort = "pct" | "pct_asc" | "amount" | "mv" | "pe" | "code";

export type StockPage = {
  asOf: string;
  priceDate: string;
  sort: StockSort;
  total: number;
  offset: number;
  limit: number;
  stocks: StockQuote[];
};

export type Session = {
  asOf: string;
  priceDate: string;
  previousPriceDate: string | null;
  previousTradingDay: string | null;
  nextTradingDay: string | null;
  next5TradingDay: string | null;
  shanghaiToday: string;
  indices: IndexQuote[];
  industries: IndustryQuote[];
  events: EventItem[];
  breadth: { up: number; down: number; flat: number; suspended: number; listed: number; traded: number };
  coverage: {
    builtAt: string;
    priceMax: string;
    stockCount: number;
    eventCount: number;
    adjust: string;
    vendor: string;
    hasTotalMv: boolean;
    hasPeTtm: boolean;
  };
  notes: string[];
};

export type Bar = {
  tradeDate: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number | null;
  amount: number | null;
  /** 总市值（元）。看盘页 K 线目前不带这一项；时光盲盒悬停时如有则显示。 */
  totalMv?: number | null;
};

export type Kline = {
  ok: true;
  asOf: string;
  priceDate: string;
  kind: "index" | "industry" | "stock";
  code: string;
  name: string;
  nameAsOf: boolean;
  industryName: string | null;
  listDate: string | null;
  listLabel: string;
  historyTruncated: boolean;
  volumeKnown: boolean;
  bars: Bar[];
  /** 可见 K 线之前的收盘价，只给均线/MACD 预热，不画进图。 */
  warmupCloses?: number[];
  /** 可见 K 线之前的 [high, low, close]，只给 KDJ 预热，不带日期也不画进图。 */
  warmupHlc?: [number, number, number][];
  quote: {
    tradeDate: string | null;
    open: number | null;
    high: number | null;
    low: number | null;
    close: number | null;
    prevClose: number | null;
    pct: number | null;
    amount: number | null;
    volume: number | null;
    totalMv: number | null;
    totalMvDate: string | null;
    peTtm: number | null;
    peReportDate: string | null;
    suspended: boolean;
    delisted: boolean;
  };
  events: EventItem[];
};

export type KlineMiss = {
  ok: false;
  reason: "not_listed" | "not_found";
  message: string;
  listDate?: string | null;
};

export type Selection = {
  kind: "index" | "industry" | "stock";
  code: string;
};
