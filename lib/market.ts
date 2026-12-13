import type { InValue } from "@libsql/client";
import { MarketError, many, one, type Row } from "./db";
import { parseAsOf, shanghaiToday } from "./date";
import { eventsForSymbol } from "./events";
import { INDICATOR_WARMUP_BARS, type HlcTuple } from "./indicators";
import type {
  Bar,
  IndexQuote,
  IndustryQuote,
  Kline,
  KlineMiss,
  Session,
  StockPage,
  StockQuote,
  StockSort,
} from "./types";

export { parseAsOf, shanghaiToday } from "./date";

function text(row: Row | undefined, key: string): string | null {
  const value = row?.[key];
  if (value == null) return null;
  const string = String(value);
  return string.length ? string : null;
}

function num(row: Row | undefined, key: string): number | null {
  const value = row?.[key];
  if (value == null || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function pct(close: number | null, prev: number | null): number | null {
  if (close == null || prev == null || prev === 0) return null;
  return (close - prev) / prev;
}

async function meta(): Promise<Record<string, string>> {
  const rows = await many("SELECT key, value FROM meta");
  return Object.fromEntries(rows.map((row) => [String(row.key), String(row.value)]));
}

type MvSupport = { column: boolean; index: boolean };
const globalForMv = globalThis as typeof globalThis & {
  __mvSupport?: { at: number; value: MvSupport };
  __peSupport?: { at: number; value: boolean };
};
const MV_TTL_MS = 5 * 60 * 1000;

/**
 * Whether stock_daily already has total_mv (总市值, 元) and its
 * (trade_date, total_mv) index. Cached for a few minutes so the app keeps
 * working against a database that has not been migrated yet.
 */
export async function mvSupport(): Promise<MvSupport> {
  const cached = globalForMv.__mvSupport;
  if (cached && Date.now() - cached.at < MV_TTL_MS) return cached.value;
  const [cols, idx] = await Promise.all([
    many("SELECT name FROM pragma_table_info('stock_daily') WHERE name = 'total_mv'"),
    many("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_stock_daily_mv'"),
  ]);
  const value = { column: cols.length > 0, index: idx.length > 0 };
  globalForMv.__mvSupport = { at: Date.now(), value };
  return value;
}

export function resetMvSupportCache() {
  globalForMv.__mvSupport = undefined;
  globalForMv.__peSupport = undefined;
}

/** Whether stock_earnings table exists AND stock_daily has total_mv so PE(TTM) can be computed. */
export async function peSupport(): Promise<boolean> {
  const cached = globalForMv.__peSupport;
  if (cached && Date.now() - cached.at < MV_TTL_MS) return cached.value;
  const [mv, tbl] = await Promise.all([
    mvSupport(),
    many("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'stock_earnings'"),
  ]);
  const value = mv.column && tbl.length > 0;
  globalForMv.__peSupport = { at: Date.now(), value };
  return value;
}

async function priceDateOf(asOf: string): Promise<string> {
  const row = await one("SELECT MAX(trade_date) AS d FROM trading_day WHERE trade_date <= ?", asOf);
  const priceDate = text(row, "d");
  if (!priceDate) {
    throw new MarketError(404, "NO_SESSION", "这一天之前没有交易日。");
  }
  return priceDate;
}

export async function getSession(input: string | null): Promise<Session> {
  const asOf = parseAsOf(input);
  const priceDate = await priceDateOf(asOf);
  const today = shanghaiToday();
  const [prevRow, info] = await Promise.all([
    one("SELECT MAX(trade_date) AS d FROM trading_day WHERE trade_date < ?", priceDate),
    meta(),
  ]);
  const previousPriceDate = text(prevRow, "d");
  const priceMax = info.price_max || priceDate;

  const forwardCap = today < priceMax ? today : priceMax;
  const [mv, hasPe] = await Promise.all([mvSupport(), peSupport()]);
  const [indexRows, industryRows, upcomingDays, stats, gap] = await Promise.all([
    many(
      `
      SELECT i.code, i.name, i.launch_date AS launchDate,
             d.trade_date AS tradeDate, d.open, d.high, d.low, d.close,
             p.close AS prevClose
      FROM index_info i
      JOIN index_daily d ON d.code = i.code AND d.trade_date = ?
      LEFT JOIN index_daily p ON p.code = i.code AND p.trade_date = ?
      WHERE i.launch_date <= ?
      ORDER BY i.sort_order
      `,
      priceDate,
      previousPriceDate,
      priceDate,
    ),
    many(
      `
      SELECT i.code, i.name, i.start_date AS startDate,
             d.trade_date AS tradeDate, d.close, p.close AS prevClose
      FROM industry_info i
      JOIN industry_daily d ON d.code = i.code AND d.trade_date = ?
      LEFT JOIN industry_daily p ON p.code = i.code AND p.trade_date = ?
      WHERE i.start_date <= ?
      `,
      priceDate,
      previousPriceDate,
      priceDate,
    ),
    many(
      `
      SELECT trade_date AS d
      FROM trading_day
      WHERE trade_date > ? AND trade_date <= ?
      ORDER BY trade_date
      LIMIT 5
      `,
      asOf,
      forwardCap,
    ),
    one("SELECT listed, traded, up, down, flat FROM day_stats WHERE trade_date = ?", priceDate),
    gapAdjustment(asOf, priceDate),
  ]);

  const indices = indexRows.map((row): IndexQuote => {
    const close = num(row, "close");
    const prevClose = num(row, "prevClose");
    return {
      code: text(row, "code") ?? "",
      name: text(row, "name") ?? "",
      launchDate: text(row, "launchDate") ?? "",
      tradeDate: text(row, "tradeDate") ?? "",
      open: num(row, "open") ?? 0,
      high: num(row, "high") ?? 0,
      low: num(row, "low") ?? 0,
      close: close ?? 0,
      prevClose,
      pct: pct(close, prevClose),
    };
  });

  const industries = industryRows
    .map((row): IndustryQuote => {
      const close = num(row, "close");
      const prevClose = num(row, "prevClose");
      return {
        code: text(row, "code") ?? "",
        name: text(row, "name") ?? "",
        startDate: text(row, "startDate") ?? "",
        tradeDate: text(row, "tradeDate") ?? "",
        close: close ?? 0,
        prevClose,
        pct: pct(close, prevClose),
      };
    })
    .sort((a, b) => (b.pct ?? -999) - (a.pct ?? -999));

  const listed = (num(stats, "listed") ?? 0) + gap.listedDelta;
  const traded = (num(stats, "traded") ?? 0) - gap.tradedRemoved;
  const breadth = {
    up: (num(stats, "up") ?? 0) - gap.up,
    down: (num(stats, "down") ?? 0) - gap.down,
    flat: (num(stats, "flat") ?? 0) - gap.flat,
    suspended: Math.max(0, listed - traded),
    listed,
    traded,
  };

  const notes = [
    "价格、涨跌和 K 线只用观察日当天及以前的不复权日线。除权除息日会跳空。",
  ];
  if (priceDate !== asOf) {
    notes.push(`观察日不是交易日，行情停在 ${priceDate}。大事记仍收到 ${asOf}。`);
  }
  if (asOf > priceMax && priceDate === priceMax) {
    notes.push(`行情库目前收到 ${priceMax}。`);
  }

  return {
    asOf,
    priceDate,
    previousPriceDate,
    previousTradingDay: previousPriceDate,
    nextTradingDay: text(upcomingDays[0], "d"),
    next5TradingDay: text(upcomingDays[4], "d"),
    shanghaiToday: today,
    indices,
    industries,
    events: [],
    breadth,
    coverage: {
      builtAt: info.built_at ?? "",
      priceMax,
      stockCount: Number(info.stock_count ?? 0),
      eventCount: Number(info.event_count ?? 0),
      adjust: "不复权",
      vendor: info.price_vendor ?? "",
      hasTotalMv: mv.column,
      hasPeTtm: hasPe,
    },
    notes,
  };
}

/**
 * day_stats is keyed by trading day. When the chosen date is a weekend or
 * holiday, stocks listed or delisted in (priceDate, asOf] change the as-of
 * universe. Both lookups go through small date indexes on `stock`.
 */
async function gapAdjustment(asOf: string, priceDate: string) {
  const empty = { listedDelta: 0, tradedRemoved: 0, up: 0, down: 0, flat: 0 };
  if (asOf === priceDate) return empty;
  const [listedRow, delisted] = await Promise.all([
    one(
      "SELECT COUNT(*) AS n FROM stock INDEXED BY idx_stock_list WHERE list_date > ? AND list_date <= ?",
      priceDate,
      asOf,
    ),
    many(
      `
      SELECT s.code, d.pct, d.trade_date AS tradeDate
      FROM stock s INDEXED BY idx_stock_delist
      LEFT JOIN stock_daily d ON d.trade_date = ? AND d.code = s.code
      WHERE s.delist_date > ? AND s.delist_date <= ? AND s.list_date <= ?
      `,
      priceDate,
      priceDate,
      asOf,
      priceDate,
    ),
  ]);
  const result = { ...empty, listedDelta: (num(listedRow, "n") ?? 0) - delisted.length };
  for (const row of delisted) {
    if (!text(row, "tradeDate")) continue;
    result.tradedRemoved += 1;
    const value = num(row, "pct");
    if (value == null || Math.abs(value) <= 1e-12) result.flat += 1;
    else if (value > 0) result.up += 1;
    else result.down += 1;
  }
  return result;
}

const SORTS: Record<Exclude<StockSort, "pe">, { index: string; where: string; order: string }> = {
  mv: { index: "INDEXED BY idx_stock_daily_mv", where: "AND d.total_mv IS NOT NULL", order: "d.total_mv DESC, d.code DESC" },
  pct: { index: "INDEXED BY idx_stock_daily_pct", where: "", order: "d.pct DESC, d.code DESC" },
  pct_asc: { index: "INDEXED BY idx_stock_daily_pct", where: "AND d.pct IS NOT NULL", order: "d.pct ASC, d.code" },
  amount: { index: "INDEXED BY idx_stock_daily_amount", where: "", order: "d.amount DESC, d.code DESC" },
  // stock_daily's primary key is (trade_date, code): already in code order.
  code: { index: "", where: "", order: "d.code" },
};

const VALID_SORTS = new Set<string>(["mv", "pct", "pct_asc", "amount", "pe", "code"]);

const NAME_JOIN = `
  LEFT JOIN stock_name n
    ON n.code = s.code
   AND n.start_date = (
     SELECT MAX(start_date) FROM stock_name
     WHERE code = s.code AND start_date <= ? AND (end_date IS NULL OR end_date > ?)
   )
`;

function calcPeTtm(totalMv: number | null, ttmNetProfit: number | null): number | null {
  if (totalMv == null || !(totalMv > 0) || ttmNetProfit == null || ttmNetProfit === 0) return null;
  const ratio = totalMv / ttmNetProfit;
  return Number.isFinite(ratio) ? ratio : null;
}

function mapStock(row: Row, priceDate: string): StockQuote {
  const tradeDate = text(row, "tradeDate");
  const close = num(row, "close");
  const traded = tradeDate === priceDate;
  const totalMv = num(row, "totalMv");
  const ttmNetProfit = num(row, "ttmNetProfit");
  return {
    code: text(row, "code") ?? "",
    name: text(row, "nameAsOf") ?? text(row, "currentName") ?? text(row, "code") ?? "",
    nameAsOf: num(row, "nameIsPit") === 1,
    industryName: text(row, "industryName"),
    listDate: text(row, "listDate") ?? "",
    close,
    prevClose: num(row, "prevClose"),
    pct: traded ? num(row, "pct") : null,
    amount: traded ? num(row, "amount") : null,
    volume: traded ? num(row, "volume") : null,
    totalMv,
    peTtm: calcPeTtm(totalMv, ttmNetProfit),
    tradeDate,
    suspended: tradeDate != null && tradeDate < priceDate,
  };
}

/**
 * One page of the stock list for a date. Without a search, it walks that
 * day's rows through (trade_date, pct|amount) indexes and stops after the
 * page, so a page reads about `limit` bars instead of the whole market.
 * A search looks up at most 50 stocks and finds each one's last bar on or
 * before the price date (suspended stocks included).
 */
export async function getStocks(params: {
  asOf: string | null;
  sort?: string | null;
  industry?: string | null;
  q?: string | null;
  offset?: string | null;
  limit?: string | null;
}): Promise<StockPage> {
  const asOf = parseAsOf(params.asOf);
  const priceDate = await priceDateOf(asOf);
  const sort = (params.sort || "pct") as StockSort;
  if (!VALID_SORTS.has(sort)) throw new MarketError(400, "BAD_SORT", "排序用 pct、pct_asc、amount、mv、pe 或 code。");
  const [mv, hasPe] = await Promise.all([mvSupport(), peSupport()]);
  if (sort === "mv" && !mv.column) throw new MarketError(400, "NO_TOTAL_MV", "总市值数据还没上线，暂时不能按总市值排序。");
  if (sort === "pe" && !hasPe) throw new MarketError(400, "NO_PE_TTM", "市盈率数据还没上线，暂时不能按市盈率排序。");
  const mvCol = mv.column ? "d.total_mv AS totalMv" : "NULL AS totalMv";
  const peCol = hasPe
    ? `(SELECT e.ttm_net_profit FROM stock_earnings e WHERE e.code = s.code AND e.announce_date <= ? ORDER BY e.announce_date DESC, e.report_date DESC LIMIT 1) AS ttmNetProfit`
    : "NULL AS ttmNetProfit";
  const peArg: InValue[] = hasPe ? [asOf] : [];
  const limit = Math.min(100, Math.max(1, Number(params.limit) || 50));
  const offset = Math.max(0, Math.min(10_000, Number(params.offset) || 0));
  const industry = params.industry?.trim() || null;
  const q = params.q?.trim() || "";

  if (q) {
    if (q.length > 20) throw new MarketError(400, "BAD_QUERY", "搜索词太长。");
    let codes: string[];
    if (/^\d{1,6}$/.test(q)) {
      const rows = await many(
        "SELECT code FROM stock WHERE code >= ? AND code < ? ORDER BY code LIMIT 200",
        q,
        `${q}:`,
      );
      codes = rows.map((row) => String(row.code));
    } else {
      const like = `%${q.replace(/[%_\\]/g, (ch) => `\\${ch}`)}%`;
      const rows = await many(
        `SELECT code FROM stock WHERE name LIKE ? ESCAPE '\\'
         UNION SELECT code FROM stock_name WHERE name LIKE ? ESCAPE '\\'
         ORDER BY code LIMIT 200`,
        like,
        like,
      );
      codes = rows.map((row) => String(row.code));
    }
    if (codes.length === 0) return { asOf, priceDate, sort, total: 0, offset: 0, limit, stocks: [] };
    const placeholders = codes.map(() => "?").join(",");
    const rows = await many(
      `
      SELECT s.code, s.name AS currentName, s.list_date AS listDate, s.sw_name AS industryName,
             n.name AS nameAsOf, n.is_pit AS nameIsPit,
             d.close, d.prev_close AS prevClose, d.pct, d.volume, d.amount, ${mvCol}, ${peCol}, d.trade_date AS tradeDate
      FROM stock s
      ${NAME_JOIN}
      LEFT JOIN stock_daily d
        ON d.code = s.code
       AND d.trade_date = (
         SELECT MAX(trade_date) FROM stock_daily INDEXED BY idx_stock_daily_code
         WHERE code = s.code AND trade_date <= ?
       )
      WHERE s.code IN (${placeholders})
        AND s.list_date IS NOT NULL AND s.list_date <= ?
        AND (s.delist_date IS NULL OR s.delist_date > ?)
        ${industry ? "AND s.sw_name = ?" : ""}
      ORDER BY s.code
      LIMIT 50
      `,
      ...peArg,
      asOf,
      asOf,
      priceDate,
      ...codes,
      asOf,
      asOf,
      ...(industry ? [industry] : []),
    );
    const stocks = rows.map((row) => mapStock(row, priceDate));
    stocks.sort((a, b) => compareStocks(a, b, sort));
    return { asOf, priceDate, sort, total: stocks.length, offset: 0, limit, stocks };
  }

  if (sort === "pe") {
    const baseCte = industry
      ? `
        WITH base AS (
          SELECT d.code, s.name AS currentName, s.list_date AS listDate, s.sw_name AS industryName,
                 d.close, d.prev_close AS prevClose, d.pct, d.volume, d.amount, d.total_mv AS totalMv, d.trade_date AS tradeDate,
                 (SELECT e.ttm_net_profit FROM stock_earnings e
                  WHERE e.code = d.code AND e.announce_date <= ?
                  ORDER BY e.announce_date DESC, e.report_date DESC LIMIT 1) AS ttmNetProfit
          FROM stock s INDEXED BY idx_stock_sw
          JOIN stock_daily d ON d.trade_date = ? AND d.code = s.code
          WHERE s.sw_name = ? AND (s.delist_date IS NULL OR s.delist_date > ?) AND d.total_mv > 0
        )
      `
      : `
        WITH base AS (
          SELECT d.code, s.name AS currentName, s.list_date AS listDate, s.sw_name AS industryName,
                 d.close, d.prev_close AS prevClose, d.pct, d.volume, d.amount, d.total_mv AS totalMv, d.trade_date AS tradeDate,
                 (SELECT e.ttm_net_profit FROM stock_earnings e
                  WHERE e.code = d.code AND e.announce_date <= ?
                  ORDER BY e.announce_date DESC, e.report_date DESC LIMIT 1) AS ttmNetProfit
          FROM stock_daily d
          JOIN stock s ON s.code = d.code
          WHERE d.trade_date = ? AND (s.delist_date IS NULL OR s.delist_date > ?) AND d.total_mv > 0
        )
      `;
    const baseArgs: InValue[] = industry ? [asOf, priceDate, industry, asOf] : [asOf, priceDate, asOf];
    const [page, count] = await Promise.all([
      many(
        `${baseCte}
         SELECT b.*, n.name AS nameAsOf, n.is_pit AS nameIsPit
         FROM base b
         LEFT JOIN stock_name n
           ON n.code = b.code
          AND n.start_date = (
            SELECT MAX(start_date) FROM stock_name
            WHERE code = b.code AND start_date <= ? AND (end_date IS NULL OR end_date > ?)
          )
         WHERE b.ttmNetProfit > 0
         ORDER BY (b.totalMv / b.ttmNetProfit) ASC, b.code ASC
         LIMIT ? OFFSET ?`,
        ...baseArgs,
        asOf,
        asOf,
        limit,
        offset,
      ),
      one(`${baseCte} SELECT COUNT(*) AS n FROM base WHERE ttmNetProfit > 0`, ...baseArgs),
    ]);
    return {
      asOf,
      priceDate,
      sort,
      total: num(count, "n") ?? 0,
      offset,
      limit,
      stocks: page.map((row) => mapStock(row, priceDate)),
    };
  }

  const select = `
    SELECT d.code, s.name AS currentName, s.list_date AS listDate, s.sw_name AS industryName,
           n.name AS nameAsOf, n.is_pit AS nameIsPit,
           d.close, d.prev_close AS prevClose, d.pct, d.volume, d.amount, ${mvCol}, ${peCol}, d.trade_date AS tradeDate
  `;
  const base = SORTS[sort];
  // Without the index (not yet migrated), sort that day's rows in memory.
  const plan = sort === "mv" && !mv.index ? { ...base, index: "" } : base;
  let rows: Row[];
  let total: number;
  if (industry) {
    // Industry members first (small index range), then each one's bar that day.
    const base = `
      FROM stock s INDEXED BY idx_stock_sw
      JOIN stock_daily d ON d.trade_date = ? AND d.code = s.code
      WHERE s.sw_name = ? AND (s.delist_date IS NULL OR s.delist_date > ?) ${plan.where}
    `;
    const [page, count] = await Promise.all([
      many(
        `${select}
         FROM stock s INDEXED BY idx_stock_sw
         ${NAME_JOIN}
         JOIN stock_daily d ON d.trade_date = ? AND d.code = s.code
         WHERE s.sw_name = ? AND (s.delist_date IS NULL OR s.delist_date > ?) ${plan.where}
         ORDER BY ${plan.order}
         LIMIT ? OFFSET ?`,
        ...peArg,
        asOf,
        asOf,
        priceDate,
        industry,
        asOf,
        limit,
        offset,
      ),
      one(`SELECT COUNT(*) AS n ${base}`, priceDate, industry, asOf),
    ]);
    rows = page;
    total = num(count, "n") ?? 0;
  } else {
    const [page, stats, gap] = await Promise.all([
      many(
        `${select}
         FROM stock_daily d ${plan.index}
         JOIN stock s ON s.code = d.code
         ${NAME_JOIN}
         WHERE d.trade_date = ? AND (s.delist_date IS NULL OR s.delist_date > ?) ${plan.where}
         ORDER BY ${plan.order}
         LIMIT ? OFFSET ?`,
        ...peArg,
        asOf,
        asOf,
        priceDate,
        asOf,
        limit,
        offset,
      ),
      one("SELECT traded AS n FROM day_stats WHERE trade_date = ?", priceDate),
      gapAdjustment(asOf, priceDate),
    ]);
    rows = page;
    total = Math.max(0, (num(stats, "n") ?? 0) - gap.tradedRemoved);
  }
  return {
    asOf,
    priceDate,
    sort,
    total,
    offset,
    limit,
    stocks: rows.map((row) => mapStock(row, priceDate)),
  };
}

function compareStocks(a: StockQuote, b: StockQuote, sort: StockSort): number {
  if (sort === "code") return a.code.localeCompare(b.code);
  if (sort === "amount") return (b.amount ?? -1) - (a.amount ?? -1);
  if (sort === "mv") return (b.totalMv ?? -1) - (a.totalMv ?? -1) || b.code.localeCompare(a.code);
  if (sort === "pe") {
    const ap = a.peTtm != null && a.peTtm > 0 ? a.peTtm : Number.POSITIVE_INFINITY;
    const bp = b.peTtm != null && b.peTtm > 0 ? b.peTtm : Number.POSITIVE_INFINITY;
    return ap - bp || a.code.localeCompare(b.code);
  }
  if (a.pct == null && b.pct == null) return a.code.localeCompare(b.code);
  if (a.pct == null) return 1;
  if (b.pct == null) return -1;
  return sort === "pct_asc" ? a.pct - b.pct : b.pct - a.pct;
}

async function barsBefore(
  table: "index_daily" | "industry_daily" | "stock_daily",
  code: string,
  cap: string,
  range: string,
  extra = 0,
): Promise<Bar[]> {
  const limit = range === "all" ? "" : "LIMIT ?";
  const params: InValue[] = [code, cap];
  if (range !== "all") params.push(Number(range) + Math.max(0, extra));
  const source = table === "stock_daily" ? "stock_daily INDEXED BY idx_stock_daily_code" : table;
  const rows = await many(
    `
    SELECT tradeDate, open, high, low, close, volume, amount FROM (
      SELECT trade_date AS tradeDate, open, high, low, close, volume, amount
      FROM ${source}
      WHERE code = ? AND trade_date <= ?
      ORDER BY trade_date DESC
      ${limit}
    )
    ORDER BY tradeDate ASC
    `,
    ...params,
  );
  return rows.map((row) => ({
    tradeDate: text(row, "tradeDate") ?? "",
    open: num(row, "open") ?? 0,
    high: num(row, "high") ?? 0,
    low: num(row, "low") ?? 0,
    close: num(row, "close") ?? 0,
    volume: num(row, "volume"),
    amount: num(row, "amount"),
  }));
}

function quoteFrom(bars: Bar[], priceDate: string, suspended: boolean, delisted: boolean) {
  const last = bars.at(-1) ?? null;
  const prev = bars.length >= 2 ? bars[bars.length - 2] : null;
  const traded = last != null && last.tradeDate === priceDate && !delisted;
  return {
    tradeDate: last?.tradeDate ?? null,
    open: traded ? last.open : null,
    high: traded ? last.high : null,
    low: traded ? last.low : null,
    close: last?.close ?? null,
    prevClose: traded ? (prev?.close ?? null) : null,
    pct: traded ? pct(last.close, prev?.close ?? null) : null,
    amount: traded ? last.amount : null,
    volume: traded ? last.volume : null,
    totalMv: null as number | null,
    totalMvDate: null as string | null,
    peTtm: null as number | null,
    peReportDate: null as string | null,
    suspended,
    delisted,
  };
}


/** 有限窗口时多取预热根，切开可见 K 线与仅用于指标的预热序列；all 不需要预热。 */
function splitWarmup(bars: Bar[], range: string): { bars: Bar[]; warmupCloses: number[]; warmupHlc: HlcTuple[] } {
  if (range === "all") return { bars, warmupCloses: [], warmupHlc: [] };
  const want = Number(range);
  if (!Number.isFinite(want) || want <= 0 || bars.length <= want) return { bars, warmupCloses: [], warmupHlc: [] };
  const visible = bars.slice(-want);
  const prior = bars.slice(0, bars.length - want);
  return {
    bars: visible,
    warmupCloses: prior.map((bar) => bar.close),
    warmupHlc: prior.map((bar) => [bar.high, bar.low, bar.close]),
  };
}

export async function getKline(input: string | null, kind: string, code: string, rangeInput: string | null): Promise<Kline | KlineMiss> {
  const asOf = parseAsOf(input);
  const priceDate = await priceDateOf(asOf);
  const range = rangeInput || "250";
  if (range !== "120" && range !== "250" && range !== "all") {
    throw new MarketError(400, "BAD_RANGE", "K 线范围用 120、250 或 all。");
  }
  if (kind !== "index" && kind !== "industry" && kind !== "stock") {
    throw new MarketError(400, "BAD_KIND", "品种用 index、industry 或 stock。");
  }
  if (!/^[0-9A-Za-z.]+$/.test(code)) {
    throw new MarketError(400, "BAD_CODE", "代码不正确。");
  }

  if (kind === "index") {
    const info = await one("SELECT name, launch_date AS launchDate FROM index_info WHERE code = ?", code);
    if (!info) throw new MarketError(404, "NOT_FOUND", "没有这个指数。");
    const launchDate = text(info, "launchDate") ?? "";
    if (launchDate > priceDate) {
      return { ok: false, reason: "not_listed", message: `${text(info, "name")} 在这一天还没有发布。`, listDate: launchDate };
    }
    const fetched = (await barsBefore("index_daily", code, priceDate, range, INDICATOR_WARMUP_BARS)).filter(
      (bar) => bar.tradeDate >= launchDate,
    );
    const { bars, warmupCloses, warmupHlc } = splitWarmup(fetched, range);
    const suspended = bars.at(-1)?.tradeDate !== priceDate;
    return {
      ok: true,
      asOf,
      priceDate,
      kind,
      code,
      name: text(info, "name") ?? code,
      nameAsOf: true,
      industryName: null,
      listDate: launchDate,
      listLabel: "发布",
      historyTruncated: false,
      volumeKnown: false,
      bars,
      warmupCloses,
      warmupHlc,
      quote: quoteFrom(bars, priceDate, suspended, false),
      events: [],
    };
  }

  if (kind === "industry") {
    const info = await one("SELECT name, start_date AS startDate FROM industry_info WHERE code = ?", code);
    if (!info) throw new MarketError(404, "NOT_FOUND", "没有这个行业指数。");
    const startDate = text(info, "startDate") ?? "";
    if (startDate > priceDate) {
      return { ok: false, reason: "not_listed", message: `${text(info, "name")} 指数在这一天还没有点位。`, listDate: startDate };
    }
    const fetched = (await barsBefore("industry_daily", code, priceDate, range, INDICATOR_WARMUP_BARS)).filter(
      (bar) => bar.tradeDate >= startDate,
    );
    const { bars, warmupCloses, warmupHlc } = splitWarmup(fetched, range);
    return {
      ok: true,
      asOf,
      priceDate,
      kind,
      code,
      name: text(info, "name") ?? code,
      nameAsOf: true,
      industryName: null,
      listDate: startDate,
      listLabel: "序列起点",
      historyTruncated: false,
      volumeKnown: false,
      bars,
      warmupCloses,
      warmupHlc,
      quote: quoteFrom(bars, priceDate, bars.at(-1)?.tradeDate !== priceDate, false),
      events: [],
    };
  }

  const stock = await one(
    `SELECT code, name, list_date AS listDate, delist_date AS delistDate, sw_name AS industryName
     FROM stock WHERE code = ?`,
    code,
  );
  if (!stock) throw new MarketError(404, "NOT_FOUND", "库里没有这只股票。");
  const listDate = text(stock, "listDate");
  const delistDate = text(stock, "delistDate");
  if (!listDate || listDate > asOf) {
    return {
      ok: false,
      reason: "not_listed",
      message: listDate ? `${text(stock, "name")} 于 ${listDate} 上市，这一天还没有。` : "上市日未知，观察日不展示。",
      listDate,
    };
  }
  const cap = delistDate && delistDate <= asOf ? previousDay(delistDate) : priceDate;
  const nameRow = await one(
    `
    SELECT name, is_pit AS isPit FROM stock_name
    WHERE code = ? AND start_date <= ? AND (end_date IS NULL OR end_date > ?)
    ORDER BY start_date DESC LIMIT 1
    `,
    code,
    asOf,
    asOf,
  );
  const fetched = (await barsBefore("stock_daily", code, cap, range, INDICATOR_WARMUP_BARS)).filter(
    (bar) => bar.tradeDate >= listDate && bar.tradeDate <= cap,
  );
  const { bars, warmupCloses, warmupHlc } = splitWarmup(fetched, range);
  const events = await eventsForSymbol(asOf, code, 40);
  const delisted = Boolean(delistDate && delistDate <= asOf);
  const lastDate = bars.at(-1)?.tradeDate ?? null;
  const first = bars[0]?.tradeDate;
  const historyTruncated = Boolean(first && listDate < first && daysBetween(listDate, first) > 31);
  const quote = quoteFrom(bars, priceDate, !delisted && lastDate != null && lastDate < priceDate, delisted);
  if (lastDate && !delisted && (await mvSupport()).column) {
    // Last bar on or before the observation date only: no future data.
    const mvRow = await one("SELECT total_mv AS v FROM stock_daily WHERE trade_date = ? AND code = ?", lastDate, code);
    quote.totalMv = num(mvRow, "v");
    quote.totalMvDate = quote.totalMv == null ? null : lastDate;
    if (quote.totalMv != null && quote.totalMv > 0 && (await peSupport())) {
      const earnRow = await one(
        `SELECT report_date AS reportDate, ttm_net_profit AS ttmNetProfit
         FROM stock_earnings
         WHERE code = ? AND announce_date <= ?
         ORDER BY announce_date DESC, report_date DESC
         LIMIT 1`,
        code,
        asOf,
      );
      const ttm = num(earnRow, "ttmNetProfit");
      quote.peTtm = calcPeTtm(quote.totalMv, ttm);
      quote.peReportDate = quote.peTtm != null ? text(earnRow, "reportDate") : null;
    }
  }
  return {
    ok: true,
    asOf,
    priceDate,
    kind: "stock",
    code,
    name: text(nameRow, "name") ?? text(stock, "name") ?? code,
    nameAsOf: num(nameRow, "isPit") === 1,
    industryName: text(stock, "industryName"),
    listDate,
    listLabel: "上市",
    historyTruncated,
    volumeKnown: true,
    bars,
    warmupCloses,
    warmupHlc,
    quote,
    events,
  };
}

function previousDay(iso: string): string {
  const [year, month, day] = iso.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  date.setUTCDate(date.getUTCDate() - 1);
  return date.toISOString().slice(0, 10);
}

function daysBetween(start: string, end: string): number {
  const a = Date.parse(`${start}T00:00:00Z`);
  const b = Date.parse(`${end}T00:00:00Z`);
  return Math.round((b - a) / 86_400_000);
}

export async function getStockMeta(code: string): Promise<{ listDate: string | null; name: string } | null> {
  const row = await one("SELECT name, list_date AS listDate FROM stock WHERE code = ?", code);
  if (!row) return null;
  return { name: text(row, "name") ?? code, listDate: text(row, "listDate") };
}

export type ClosePoint = { date: string; close: number };

export type CorporateActionRow = {
  code: string;
  exDate: string;
  recordDate: string | null;
  payDate: string | null;
  cashPer10: number;
  bonusPer10: number;
  transferPer10: number;
  rightsPer10: number;
  rightsPrice: number | null;
  source: string | null;
};

export type PaperHistory = {
  from: string;
  to: string;
  days: string[];
  stocks: Record<string, ClosePoint[]>;
  benchmark: ClosePoint[];
  benchmarkCode: "csiH00300";
  benchmarkName: "沪深300全收益";
  actions: CorporateActionRow[];
};

export type PaperQuote = {
  name: string;
  close: number | null;
  prevClose: number | null;
  suspended: boolean;
};

function closePoints(rows: Row[]): ClosePoint[] {
  const points: ClosePoint[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const date = text(row, "tradeDate");
    const close = num(row, "close");
    if (!date || close == null || close <= 0 || seen.has(date)) continue;
    seen.add(date);
    points.push({ date, close });
  }
  points.sort((a, b) => a.date.localeCompare(b.date));
  return points;
}

function parseStockCodes(codesInput: string[], limit = 80): string[] {
  return [...new Set(codesInput.map((code) => code.trim()).filter((code) => /^\d{6}$/.test(code)))].slice(0, limit);
}

function stockLookbackSql(count: number): string {
  return Array.from({ length: count }, () => {
    return `SELECT * FROM (
      SELECT code, trade_date AS tradeDate, close
      FROM stock_daily
      WHERE code = ? AND trade_date < ?
      ORDER BY trade_date DESC
      LIMIT 1
    )`;
  }).join(" UNION ALL ");
}

/**
 * Trading days in the range, plus closes for the held codes and 沪深300.
 * Each series includes the last close before the range so a suspended name
 * can be forward-filled. Lookbacks are a per-code index seek (ORDER BY
 * trade_date DESC LIMIT 1), not a correlated MAX over all history up to `to`.
 */
export async function getPaperHistory(
  fromInput: string | null,
  toInput: string | null,
  codesInput: string[],
): Promise<PaperHistory> {
  const to = parseAsOf(toInput);
  const from = parseAsOf(fromInput);
  if (from > to) {
    throw new MarketError(400, "BAD_RANGE", "起始日不能晚于结束日。");
  }
  const cap = await priceDateOf(to);
  const start = from > cap ? cap : from;
  const codes = parseStockCodes(codesInput);
  const stocks: Record<string, ClosePoint[]> = {};
  for (const code of codes) stocks[code] = [];

  const stockPromise =
    codes.length === 0
      ? Promise.resolve([] as Row[])
      : many(
          `
          SELECT code, trade_date AS tradeDate, close
          FROM stock_daily
          WHERE code IN (${codes.map(() => "?").join(",")})
            AND trade_date >= ? AND trade_date <= ?
          UNION ALL ${stockLookbackSql(codes.length)}
          `,
          ...codes,
          start,
          cap,
          ...codes.flatMap((code) => [code, start]),
        );

  const actionPromise =
    codes.length === 0
      ? Promise.resolve([] as Row[])
      : many(
          `
          SELECT code,
                 ex_date AS exDate,
                 record_date AS recordDate,
                 pay_date AS payDate,
                 cash_per_10 AS cashPer10,
                 bonus_per_10 AS bonusPer10,
                 transfer_per_10 AS transferPer10,
                 rights_per_10 AS rightsPer10,
                 rights_price AS rightsPrice,
                 source
          FROM corporate_action
          WHERE code IN (${codes.map(() => "?").join(",")})
            AND ex_date >= ? AND ex_date <= ?
          ORDER BY ex_date, code
          `,
          ...codes,
          start,
          cap,
        ).catch((error) => {
          // Table may be absent on older sample DBs used in unit tests.
          const message = error instanceof Error ? error.message : String(error);
          if (/no such table/i.test(message)) return [] as Row[];
          throw error;
        });

  const [dayRows, stockRows, benchRows, actionRows] = await Promise.all([
    many(
      "SELECT trade_date AS d FROM trading_day WHERE trade_date >= ? AND trade_date <= ? ORDER BY trade_date",
      start,
      cap,
    ),
    stockPromise,
    many(
      `
      SELECT trade_date AS tradeDate, close
      FROM index_daily
      WHERE code = 'csiH00300' AND trade_date >= ? AND trade_date <= ?
      UNION ALL
      SELECT * FROM (
        SELECT trade_date AS tradeDate, close
        FROM index_daily
        WHERE code = 'csiH00300' AND trade_date < ?
        ORDER BY trade_date DESC
        LIMIT 1
      )
      `,
      start,
      cap,
      start,
    ),
    actionPromise,
  ]);

  const days = dayRows.map((row) => text(row, "d")).filter((value): value is string => Boolean(value));

  if (codes.length > 0) {
    const buckets = new Map<string, Row[]>();
    for (const row of stockRows) {
      const code = text(row, "code");
      if (!code) continue;
      const list = buckets.get(code) ?? [];
      list.push(row);
      buckets.set(code, list);
    }
    for (const code of codes) {
      stocks[code] = closePoints(buckets.get(code) ?? []);
    }
  }

  const actions: CorporateActionRow[] = [];
  for (const row of actionRows) {
    const code = text(row, "code");
    const exDate = text(row, "exDate");
    if (!code || !exDate) continue;
    actions.push({
      code,
      exDate,
      recordDate: text(row, "recordDate"),
      payDate: text(row, "payDate"),
      cashPer10: num(row, "cashPer10") ?? 0,
      bonusPer10: num(row, "bonusPer10") ?? 0,
      transferPer10: num(row, "transferPer10") ?? 0,
      rightsPer10: num(row, "rightsPer10") ?? 0,
      rightsPrice: num(row, "rightsPrice"),
      source: text(row, "source"),
    });
  }

  return {
    from: start,
    to: cap,
    days,
    stocks,
    benchmark: closePoints(benchRows),
    benchmarkCode: "csiH00300",
    benchmarkName: "沪深300全收益",
    actions,
  };
}

/** Last close on or before the observation date for a short list of codes. */
export async function getPaperQuotes(
  asOfInput: string | null,
  codesInput: string[],
): Promise<{ asOf: string; priceDate: string; quotes: Record<string, PaperQuote> }> {
  const asOf = parseAsOf(asOfInput);
  const priceDate = await priceDateOf(asOf);
  const codes = parseStockCodes(codesInput);
  const quotes: Record<string, PaperQuote> = {};
  if (codes.length === 0) return { asOf, priceDate, quotes };

  const placeholders = codes.map(() => "?").join(",");
  const rows = await many(
    `
    SELECT s.code, s.name AS currentName,
           n.name AS nameAsOf, n.is_pit AS nameIsPit,
           d.close, d.prev_close AS prevClose, d.trade_date AS tradeDate
    FROM stock s
    ${NAME_JOIN}
    LEFT JOIN stock_daily d
      ON d.code = s.code
     AND d.trade_date = (
       SELECT MAX(trade_date) FROM stock_daily INDEXED BY idx_stock_daily_code
       WHERE code = s.code AND trade_date <= ?
     )
    WHERE s.code IN (${placeholders})
    `,
    asOf,
    asOf,
    priceDate,
    ...codes,
  );

  for (const row of rows) {
    const code = text(row, "code");
    if (!code) continue;
    const tradeDate = text(row, "tradeDate");
    const close = num(row, "close");
    const suspended = tradeDate != null && tradeDate < priceDate;
    quotes[code] = {
      name: text(row, "nameAsOf") ?? text(row, "currentName") ?? code,
      close: close != null && close > 0 ? close : null,
      prevClose: suspended ? (close != null && close > 0 ? close : null) : num(row, "prevClose"),
      suspended,
    };
  }

  return { asOf, priceDate, quotes };
}

/** Corporate actions for held codes up to asOf (inclusive). */
export async function getCorporateActions(
  fromInput: string | null,
  toInput: string | null,
  codesInput: string[],
): Promise<CorporateActionRow[]> {
  const history = await getPaperHistory(fromInput, toInput, codesInput);
  return history.actions;
}
