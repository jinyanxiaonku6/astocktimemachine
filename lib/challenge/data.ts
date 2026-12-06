// 随机挑战的取数：由局号确定性地抽出「哪一天、哪只股票」，并把这局需要的 K 线、除权、对照指数一次装好。
// 只读库，不写库。装好的局缓存在进程内存里，同一局后续每一步不再查库。

import { databaseUrl, many, one, type Row } from "@/lib/db";
import { boardOf } from "@/lib/challenge/rules";
import {
  ChallengeError,
  HISTORY_BARS,
  HOLD_DAYS,
  MIN_PRIOR_BARS,
  POOL_END,
  eligibleDayIndexes,
  isEligibleStock,
  pickIndex,
  seededRandom,
  type ChallengeBar,
  type GameData,
} from "@/lib/challenge/game";
import type { CorporateAction } from "@/lib/paper-trading";

/** 推断 ST 需要约 30 根；MACD/均线预热建议 80 根。多取的不发给客户端。 */
const EXTRA_BARS = 80;
const MAX_DAY_ATTEMPTS = 6;
const MAX_STOCK_ATTEMPTS = 40;
const CACHE_SIZE = 300;

type Cache = { url: string; days?: Promise<string[]>; games: Map<string, Promise<GameData>> };
const globalForChallenge = globalThis as typeof globalThis & { __challengeCache?: Cache };

function cache(): Cache {
  const url = databaseUrl();
  const current = globalForChallenge.__challengeCache;
  if (current && current.url === url) return current;
  const fresh: Cache = { url, games: new Map() };
  globalForChallenge.__challengeCache = fresh;
  return fresh;
}

function str(row: Row | undefined, key: string): string | null {
  const value = row?.[key];
  if (value == null) return null;
  const s = String(value);
  return s.length ? s : null;
}

function num(row: Row | undefined, key: string): number | null {
  const value = row?.[key];
  if (value == null || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** 题库范围内的全部交易日（含抽中日之前的，用于算相对偏移），进程内缓存。 */
export function tradingDays(): Promise<string[]> {
  const c = cache();
  c.days ??= many(
    "SELECT trade_date AS d FROM trading_day WHERE trade_date >= '2004-01-01' AND trade_date <= ? ORDER BY trade_date",
    POOL_END,
  )
    .then((rows) => rows.map((row) => str(row, "d")).filter((d): d is string => Boolean(d)))
    .catch((error) => {
      cache().days = undefined;
      throw error;
    });
  return c.days;
}

async function candidatesOn(day0: string, day20: string): Promise<string[]> {
  const rows = await many(
    `
    SELECT d.code AS code, d.volume AS volume, d.close AS close, s.list_date AS listDate, s.delist_date AS delistDate
    FROM stock_daily d
    JOIN stock s ON s.code = d.code
    WHERE d.trade_date = ? AND d.volume > 0 AND d.close > 0
      AND s.list_date IS NOT NULL AND s.list_date <= ?
      AND (s.delist_date IS NULL OR s.delist_date > ?)
    ORDER BY d.code
    `,
    day0,
    day0,
    day20,
  );
  return rows
    .map((row) => ({
      code: str(row, "code") ?? "",
      volume: num(row, "volume"),
      close: num(row, "close"),
      listDate: str(row, "listDate"),
      delistDate: str(row, "delistDate"),
    }))
    .filter((stock) => stock.code && isEligibleStock(stock, day0, day20))
    .map((stock) => stock.code);
}

function toBar(row: Row): ChallengeBar {
  return {
    date: str(row, "d") ?? "",
    open: num(row, "open") ?? 0,
    high: num(row, "high") ?? 0,
    low: num(row, "low") ?? 0,
    close: num(row, "close") ?? 0,
    volume: num(row, "volume"),
    amount: num(row, "amount"),
    totalMv: num(row, "totalMv"),
  };
}

async function barsThrough(code: string, day0: string): Promise<ChallengeBar[]> {
  const rows = await many(
    `
    SELECT trade_date AS d, open, high, low, close, volume, amount, total_mv AS totalMv
    FROM stock_daily INDEXED BY idx_stock_daily_code
    WHERE code = ? AND trade_date <= ?
    ORDER BY trade_date DESC
    LIMIT ?
    `,
    code,
    day0,
    HISTORY_BARS + EXTRA_BARS,
  );
  return rows.map(toBar).reverse();
}

async function loadGame(id: string, code: string, days: string[], dayIndex: number, before: ChallengeBar[]): Promise<GameData> {
  const day0 = days[dayIndex];
  const window = days.slice(dayIndex, dayIndex + HOLD_DAYS + 1);
  const day20 = window[HOLD_DAYS];
  const firstDate = before[0].date;

  const [afterRows, stockRow, nameRow, actionRows, benchRows] = await Promise.all([
    many(
      `SELECT trade_date AS d, open, high, low, close, volume, amount, total_mv AS totalMv
       FROM stock_daily INDEXED BY idx_stock_daily_code
       WHERE code = ? AND trade_date > ? AND trade_date <= ?
       ORDER BY trade_date`,
      code,
      day0,
      day20,
    ),
    one("SELECT market, name, list_date AS listDate FROM stock WHERE code = ?", code),
    one(
      `SELECT name FROM stock_name
       WHERE code = ? AND start_date <= ? AND (end_date IS NULL OR end_date > ?)
       ORDER BY start_date DESC LIMIT 1`,
      code,
      day0,
      day0,
    ),
    many(
      `SELECT code, ex_date AS exDate, record_date AS recordDate, pay_date AS payDate,
              cash_per_10 AS cashPer10, bonus_per_10 AS bonusPer10, transfer_per_10 AS transferPer10,
              rights_per_10 AS rightsPer10, rights_price AS rightsPrice, source
       FROM corporate_action
       WHERE code = ? AND ex_date > ? AND ex_date <= ?
       ORDER BY ex_date`,
      code,
      firstDate,
      day20,
    ).catch((error) => {
      if (/no such table/i.test(String(error))) return [] as Row[];
      throw error;
    }),
    many(
      `SELECT trade_date AS d, close FROM index_daily
       WHERE code = 'csiH00300' AND trade_date <= ? AND trade_date >= ?
       ORDER BY trade_date`,
      day20,
      days[Math.max(0, dayIndex - 10)],
    ),
  ]);

  const bars = [...before, ...afterRows.map(toBar)];
  const dayPos = new Map<string, number>();
  days.forEach((day, i) => dayPos.set(day, i));
  const offsets = bars.map((bar) => (dayPos.get(bar.date) ?? dayIndex) - dayIndex);

  const actions: CorporateAction[] = actionRows.map((row) => ({
    code,
    exDate: str(row, "exDate") ?? "",
    recordDate: str(row, "recordDate"),
    payDate: str(row, "payDate"),
    cashPer10: num(row, "cashPer10") ?? 0,
    bonusPer10: num(row, "bonusPer10") ?? 0,
    transferPer10: num(row, "transferPer10") ?? 0,
    rightsPer10: num(row, "rightsPer10") ?? 0,
    rightsPrice: num(row, "rightsPrice"),
    source: str(row, "source") ?? undefined,
  }));

  const bench: Record<string, number> = {};
  const benchByDate = new Map<string, number>();
  for (const row of benchRows) {
    const d = str(row, "d");
    const close = num(row, "close");
    if (d && close && close > 0) benchByDate.set(d, close);
  }
  let last: number | null = null;
  for (const day of days.slice(Math.max(0, dayIndex - 10), dayIndex + HOLD_DAYS + 1)) {
    if (benchByDate.has(day)) last = benchByDate.get(day) as number;
    if (last != null && day >= day0) bench[day] = last;
  }

  const market = str(stockRow, "market") ?? "";
  return {
    id,
    code,
    market,
    board: boardOf(code, market),
    nameAsOf: str(nameRow, "name") ?? str(stockRow, "name") ?? code,
    listDate: str(stockRow, "listDate"),
    days: window,
    bars,
    offsets,
    day0Index: before.length - 1,
    actions,
    bench,
  };
}

/** 抽题：先等概率抽交易日，再在当天合格的股票里等概率抽一只；抽中的股票之前不足 20 根 K 线就顺延到下一只。 */
export async function drawGame(id: string): Promise<GameData> {
  const days = await tradingDays();
  const eligible = eligibleDayIndexes(days);
  if (eligible.length === 0) throw new ChallengeError(503, "题库里没有可抽的交易日。");
  const random = seededRandom(id);
  for (let attempt = 0; attempt < MAX_DAY_ATTEMPTS; attempt += 1) {
    const dayIndex = eligible[pickIndex(random, eligible.length)];
    const day0 = days[dayIndex];
    const day20 = days[dayIndex + HOLD_DAYS];
    const candidates = await candidatesOn(day0, day20);
    if (candidates.length === 0) continue;
    const start = pickIndex(random, candidates.length);
    for (let t = 0; t < Math.min(candidates.length, MAX_STOCK_ATTEMPTS); t += 1) {
      const code = candidates[(start + t) % candidates.length];
      const before = await barsThrough(code, day0);
      if (before.length < MIN_PRIOR_BARS + 1 || before.at(-1)?.date !== day0) continue;
      return loadGame(id, code, days, dayIndex, before);
    }
  }
  throw new ChallengeError(503, "这个局号没抽到合适的股票，换一个局号试试。");
}

/** 取一局（带进程内缓存）。 */
export function getGame(id: string): Promise<GameData> {
  const c = cache();
  const hit = c.games.get(id);
  if (hit) {
    c.games.delete(id);
    c.games.set(id, hit);
    return hit;
  }
  const promise = drawGame(id).catch((error) => {
    c.games.delete(id);
    throw error;
  });
  c.games.set(id, promise);
  while (c.games.size > CACHE_SIZE) {
    const oldest = c.games.keys().next().value as string;
    c.games.delete(oldest);
  }
  return promise;
}
