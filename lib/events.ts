import { MarketError, many, one, type Row } from "./db";
import { parseAsOf } from "./date";
import type { Category, EventItem } from "./types";

const CATEGORIES = new Set<Category>(["policy", "industry", "company", "market"]);
const MACRO = new Set<Category>(["policy", "industry", "market"]);

export type EventScope = "macro" | "company" | "all";

export type EventQuery = {
  asOf: string | null;
  category?: string | null;
  scope?: string | null;
  q?: string | null;
  symbol?: string | null;
  cursor?: string | null;
  limit?: string | null;
};

export type EventPage = {
  asOf: string;
  scope: EventScope;
  category: Category | "all";
  q: string;
  symbol: string | null;
  total: number;
  limit: number;
  nextCursor: string | null;
  events: EventItem[];
};

function text(row: Row | undefined, key: string): string | null {
  const value = row?.[key];
  if (value == null) return null;
  const string = String(value);
  return string.length ? string : null;
}

export function mapEvent(row: Row): EventItem {
  const category = text(row, "category");
  if (!category || !CATEGORIES.has(category as Category)) {
    throw new MarketError(500, "BAD_EVENT", "大事记分类损坏了。");
  }
  const symbols = (text(row, "symbols") ?? "")
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  return {
    id: Number(row.id),
    eventDate: text(row, "eventDate") ?? "",
    category: category as Category,
    title: text(row, "title") ?? "",
    summary: text(row, "summary") ?? "",
    symbols,
    sourceName: text(row, "sourceName") ?? "",
    sourceUrl: text(row, "sourceUrl"),
    sourceNote: text(row, "sourceNote"),
  };
}

function parseScope(raw: string | null | undefined): EventScope {
  if (!raw || raw === "macro") return "macro";
  if (raw === "company" || raw === "all") return raw;
  throw new MarketError(400, "BAD_SCOPE", "scope 只能是 macro、company 或 all。");
}

function parseCategory(raw: string | null | undefined): Category | "all" {
  if (!raw || raw === "all") return "all";
  if (CATEGORIES.has(raw as Category)) return raw as Category;
  throw new MarketError(400, "BAD_CATEGORY", "分类只能是 policy、industry、company、market。");
}

function parseCursor(raw: string | null | undefined): { eventDate: string; id: number } | null {
  if (!raw) return null;
  const match = /^(\d{4}-\d{2}-\d{2}):(\d+)$/.exec(raw);
  if (!match) throw new MarketError(400, "BAD_CURSOR", "cursor 格式是 YYYY-MM-DD:id。");
  return { eventDate: match[1], id: Number(match[2]) };
}

function encodeCursor(event: EventItem): string {
  return `${event.eventDate}:${event.id}`;
}

const SELECT_SQL = `
  SELECT id, event_date AS eventDate, category, title, summary, symbols,
         source_name AS sourceName, source_url AS sourceUrl, source_note AS sourceNote
  FROM event
`;

export async function queryEvents(params: EventQuery): Promise<EventPage> {
  const asOf = parseAsOf(params.asOf);
  const scope = parseScope(params.scope);
  const category = parseCategory(params.category);
  const q = (params.q ?? "").trim();
  const symbol = (params.symbol ?? "").trim() || null;
  if (symbol && !/^\d{6}$/.test(symbol)) {
    throw new MarketError(400, "BAD_SYMBOL", "股票代码要六位数字。");
  }
  const limitRaw = Number(params.limit ?? 40);
  const limit = Number.isFinite(limitRaw) ? Math.min(100, Math.max(1, Math.floor(limitRaw))) : 40;
  const cursor = parseCursor(params.cursor);

  const where: string[] = ["event_date <= ?"];
  const args: Array<string | number> = [asOf];

  if (category !== "all") {
    where.push("category = ?");
    args.push(category);
  } else if (scope === "macro") {
    where.push("category IN ('policy', 'industry', 'market')");
  } else if (scope === "company") {
    where.push("category = 'company'");
  }

  if (symbol) {
    where.push("(',' || symbols || ',') LIKE ?");
    args.push(`%,${symbol},%`);
  }

  if (q) {
    where.push("(title LIKE ? OR summary LIKE ? OR symbols LIKE ?)");
    const needle = `%${q.replace(/[%_]/g, "")}%`;
    args.push(needle, needle, needle);
  }

  if (cursor) {
    where.push("(event_date < ? OR (event_date = ? AND id < ?))");
    args.push(cursor.eventDate, cursor.eventDate, cursor.id);
  }

  const whereSql = where.join(" AND ");
  // Count ignores cursor so the UI can show the full filtered total.
  const countWhere: string[] = ["event_date <= ?"];
  const countArgs: Array<string | number> = [asOf];
  if (category !== "all") {
    countWhere.push("category = ?");
    countArgs.push(category);
  } else if (scope === "macro") {
    countWhere.push("category IN ('policy', 'industry', 'market')");
  } else if (scope === "company") {
    countWhere.push("category = 'company'");
  }
  if (symbol) {
    countWhere.push("(',' || symbols || ',') LIKE ?");
    countArgs.push(`%,${symbol},%`);
  }
  if (q) {
    countWhere.push("(title LIKE ? OR summary LIKE ? OR symbols LIKE ?)");
    const needle = `%${q.replace(/[%_]/g, "")}%`;
    countArgs.push(needle, needle, needle);
  }
  const totalRow = await one(`SELECT COUNT(*) AS n FROM event WHERE ${countWhere.join(" AND ")}`, ...countArgs);
  const total = Number(totalRow?.n ?? 0);

  const rows = await many(
    `${SELECT_SQL} WHERE ${whereSql} ORDER BY event_date DESC, id DESC LIMIT ?`,
    ...args,
    limit + 1,
  );
  const mapped = rows.slice(0, limit).map(mapEvent);
  const nextCursor = rows.length > limit && mapped.length ? encodeCursor(mapped[mapped.length - 1]) : null;

  return {
    asOf,
    scope,
    category,
    q,
    symbol,
    total,
    limit,
    nextCursor,
    events: mapped,
  };
}

/** Stock K-line sidebar: company events for one code, capped. */
export async function eventsForSymbol(asOfInput: string, code: string, limit = 30): Promise<EventItem[]> {
  const asOf = parseAsOf(asOfInput);
  const rows = await many(
    `${SELECT_SQL}
     WHERE event_date <= ?
       AND (',' || symbols || ',') LIKE ?
     ORDER BY event_date DESC, id DESC
     LIMIT ?`,
    asOf,
    `%,${code},%`,
    limit,
  );
  return rows.map(mapEvent);
}

export { CATEGORIES, MACRO };
