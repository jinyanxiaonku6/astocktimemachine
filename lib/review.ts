import { many, one, MarketError, type Row } from "./db";

export type ReviewKind = "index" | "industry" | "sw2" | "sw3" | "stock";

export type ReviewCatalogItem = {
  kind: ReviewKind;
  code: string;
  name: string;
  level?: 2 | 3;
  startDate: string;
  endDate: string | null;
  discontinued: boolean;
};

export type ReviewBar = {
  tradeDate: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number | null;
  amount: number | null;
};

export type ReviewCorporateAction = {
  exDate: string;
  cashPer10: number;
  bonusPer10: number;
  transferPer10: number;
  rightsPer10: number;
  rightsPrice: number | null;
};

export type ReviewSeries = {
  kind: ReviewKind;
  code: string;
  name: string;
  level?: 2 | 3;
  startDate: string;
  endDate: string | null;
  bars: ReviewBar[];
  actions?: ReviewCorporateAction[];
};

export type ReviewEventCandidate = {
  id: number;
  eventDate: string;
  category: string;
  title: string;
  summary: string;
  sourceName: string;
  sourceUrl: string | null;
};

const TRADE_MIN = "1991-07-15";
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * 复盘页截止日期跟随行情库里实际存在的最新交易日：
 * 取 meta.price_max、trading_day 以及各日线表最大日期中的最大值。
 * 以后增量更新数据后无需再改代码。
 */
async function latestMarketDate(): Promise<string> {
  const candidates: string[] = [];
  const push = (row: Row | undefined) => {
    const d = row ? text(row, "d") : null;
    if (d && DATE_RE.test(d)) candidates.push(d);
  };
  try {
    push(await one("SELECT value AS d FROM meta WHERE key = 'price_max' LIMIT 1"));
  } catch {
    /* meta 表缺失时只看日线表 */
  }
  for (const table of ["trading_day", "index_daily", "industry_daily", "stock_daily", "sw_sub_industry_daily"]) {
    try {
      push(await one(`SELECT MAX(trade_date) AS d FROM ${table}`));
    } catch {
      /* 表缺失（如样本库没有申万二三级）时跳过 */
    }
  }
  if (!candidates.length) {
    throw new MarketError(503, "MISSING_DB", "行情库里没有可用的交易日。");
  }
  return candidates.reduce((a, b) => (a > b ? a : b));
}

function text(row: Row, key: string): string | null {
  const v = row[key];
  if (v == null) return null;
  return String(v);
}

function num(row: Row, key: string): number | null {
  const v = row[key];
  if (v == null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

async function tableExists(name: string): Promise<boolean> {
  try {
    const row = await one(
      "SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1",
      name,
    );
    return Boolean(row);
  } catch {
    return false;
  }
}

/**
 * 申万二三级的 end_date 在增量更新时不会随最新交易日推进（仍在更新的行业停在建表时的日期），
 * 因此以清单里最大的 end_date 作为“仍在更新”的基准：早于该基准的视为已停更。
 */
function discontinued(endDate: string | null, activeEnd: string | null): boolean {
  return Boolean(endDate && activeEnd && endDate < activeEnd);
}

export async function getReviewCatalog(): Promise<{
  indices: ReviewCatalogItem[];
  industries: ReviewCatalogItem[];
  sw2: ReviewCatalogItem[];
  sw3: ReviewCatalogItem[];
  tradeMin: string;
  tradeMax: string;
  priceMax: string;
}> {
  const indices = (
    await many(
      `SELECT code, name, launch_date AS startDate FROM index_info ORDER BY sort_order, code`,
    )
  ).map((row) => {
    const startDate = text(row, "startDate") ?? TRADE_MIN;
    return {
      kind: "index" as const,
      code: text(row, "code") ?? "",
      name: text(row, "name") ?? "",
      startDate,
      endDate: null as string | null,
      discontinued: false,
    };
  });

  const industries = (
    await many(`SELECT code, name, start_date AS startDate FROM industry_info ORDER BY code`)
  ).map((row) => {
    const startDate = text(row, "startDate") ?? "1999-12-30";
    return {
      kind: "industry" as const,
      code: text(row, "code") ?? "",
      name: text(row, "name") ?? "",
      startDate,
      endDate: null as string | null,
      discontinued: false,
    };
  });

  const sw2: ReviewCatalogItem[] = [];
  const sw3: ReviewCatalogItem[] = [];
  if (await tableExists("sw_sub_industry_info")) {
    const activeEndRow = await one("SELECT MAX(end_date) AS d FROM sw_sub_industry_info");
    const activeEnd = activeEndRow ? text(activeEndRow, "d") : null;
    const rows = await many(
      `SELECT code, name, level, start_date AS startDate, end_date AS endDate
       FROM sw_sub_industry_info
       ORDER BY level, code`,
    );
    for (const row of rows) {
      const level = num(row, "level");
      const endDate = text(row, "endDate");
      const item: ReviewCatalogItem = {
        kind: level === 3 ? "sw3" : "sw2",
        code: text(row, "code") ?? "",
        name: text(row, "name") ?? "",
        level: level === 3 ? 3 : 2,
        startDate: text(row, "startDate") ?? "1999-12-30",
        endDate,
        discontinued: discontinued(endDate, activeEnd),
      };
      if (item.kind === "sw3") sw3.push(item);
      else sw2.push(item);
    }
  }

  const latest = await latestMarketDate();
  return {
    indices,
    industries,
    sw2,
    sw3,
    tradeMin: TRADE_MIN,
    tradeMax: latest,
    priceMax: latest,
  };
}

export type ReviewItemRef = { kind: ReviewKind; code: string };

export function parseReviewItems(raw: string | null): ReviewItemRef[] {
  if (!raw?.trim()) return [];
  const out: ReviewItemRef[] = [];
  const seen = new Set<string>();
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const colon = trimmed.indexOf(":");
    if (colon <= 0) throw new MarketError(400, "BAD_ITEMS", "items 格式为 kind:code，多个用逗号分隔。");
    const kind = trimmed.slice(0, colon) as ReviewKind;
    const code = trimmed.slice(colon + 1);
    if (!["index", "industry", "sw2", "sw3", "stock"].includes(kind)) {
      throw new MarketError(400, "BAD_KIND", "kind 用 index、industry、sw2、sw3 或 stock。");
    }
    if (!/^[0-9A-Za-z.]+$/.test(code)) {
      throw new MarketError(400, "BAD_CODE", "代码不正确。");
    }
    const key = `${kind}:${code}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ kind, code });
  }
  if (out.length > 12) {
    throw new MarketError(400, "TOO_MANY", "一次最多请求 12 个对象。");
  }
  return out;
}

function clampDate(value: string | null, fallback: string, tradeMax: string): string {
  if (!value || !DATE_RE.test(value)) return fallback;
  if (value < TRADE_MIN) return TRADE_MIN;
  if (value > tradeMax) return tradeMax;
  return value;
}

async function loadBars(
  table: string,
  code: string,
  start: string,
  end: string,
): Promise<ReviewBar[]> {
  const rows = await many(
    `SELECT trade_date AS tradeDate, open, high, low, close, volume, amount
     FROM ${table}
     WHERE code = ? AND trade_date >= ? AND trade_date <= ?
     ORDER BY trade_date ASC`,
    code,
    start,
    end,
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

async function seriesMeta(ref: ReviewItemRef): Promise<{
  name: string;
  startDate: string;
  endDate: string | null;
  level?: 2 | 3;
  table: string;
} | null> {
  if (ref.kind === "index") {
    const info = await one(
      "SELECT name, launch_date AS startDate FROM index_info WHERE code = ?",
      ref.code,
    );
    if (!info) return null;
    return {
      name: text(info, "name") ?? ref.code,
      startDate: text(info, "startDate") ?? TRADE_MIN,
      endDate: null,
      table: "index_daily",
    };
  }
  if (ref.kind === "industry") {
    const info = await one(
      "SELECT name, start_date AS startDate FROM industry_info WHERE code = ?",
      ref.code,
    );
    if (!info) return null;
    return {
      name: text(info, "name") ?? ref.code,
      startDate: text(info, "startDate") ?? "1999-12-30",
      endDate: null,
      table: "industry_daily",
    };
  }
  if (ref.kind === "sw2" || ref.kind === "sw3") {
    if (!(await tableExists("sw_sub_industry_info"))) return null;
    const want = ref.kind === "sw2" ? 2 : 3;
    const info = await one(
      "SELECT name, level, start_date AS startDate, end_date AS endDate FROM sw_sub_industry_info WHERE code = ?",
      ref.code,
    );
    if (!info) return null;
    const level = num(info, "level");
    if (level !== want) return null;
    return {
      name: text(info, "name") ?? ref.code,
      startDate: text(info, "startDate") ?? "1999-12-30",
      endDate: text(info, "endDate"),
      level: want,
      table: "sw_sub_industry_daily",
    };
  }
  const info = await one(
    `SELECT s.code,
            COALESCE(
              (SELECT n.name FROM stock_name n WHERE n.code = s.code ORDER BY n.start_date DESC LIMIT 1),
              s.code
            ) AS name,
            s.list_date AS startDate
     FROM stock s WHERE s.code = ?`,
    ref.code,
  );
  if (!info) return null;
  return {
    name: text(info, "name") ?? ref.code,
    startDate: text(info, "startDate") ?? TRADE_MIN,
    endDate: null,
    table: "stock_daily",
  };
}

async function loadCorporateActions(
  code: string,
  start: string,
  end: string,
): Promise<ReviewCorporateAction[]> {
  if (!(await tableExists("corporate_action"))) return [];
  const rows = await many(
    `SELECT ex_date AS exDate, cash_per_10 AS cashPer10, bonus_per_10 AS bonusPer10,
            transfer_per_10 AS transferPer10, rights_per_10 AS rightsPer10, rights_price AS rightsPrice
     FROM corporate_action
     WHERE code = ? AND ex_date >= ? AND ex_date <= ?
     ORDER BY ex_date ASC`,
    code,
    start,
    end,
  );
  return rows.map((row) => ({
    exDate: text(row, "exDate") ?? "",
    cashPer10: num(row, "cashPer10") ?? 0,
    bonusPer10: num(row, "bonusPer10") ?? 0,
    transferPer10: num(row, "transferPer10") ?? 0,
    rightsPer10: num(row, "rightsPer10") ?? 0,
    rightsPrice: num(row, "rightsPrice"),
  }));
}

export async function getReviewBars(input: {
  items: string | null;
  start: string | null;
  end: string | null;
}): Promise<{ start: string; end: string; series: ReviewSeries[] }> {
  const refs = parseReviewItems(input.items);
  const latest = await latestMarketDate();
  const start = clampDate(input.start, "2005-01-04", latest);
  const end = clampDate(input.end, latest, latest);
  if (start > end) throw new MarketError(400, "BAD_RANGE", "起始日不能晚于结束日。");

  const series: ReviewSeries[] = [];
  for (const ref of refs) {
    const meta = await seriesMeta(ref);
    if (!meta) {
      if (ref.kind === "sw2" || ref.kind === "sw3") continue;
      throw new MarketError(404, "NOT_FOUND", `没有找到 ${ref.kind}:${ref.code}。`);
    }
    const [bars, actions] = await Promise.all([
      loadBars(meta.table, ref.code, start, end),
      ref.kind === "stock" ? loadCorporateActions(ref.code, start, end) : Promise.resolve(undefined),
    ]);
    series.push({
      kind: ref.kind,
      code: ref.code,
      name: meta.name,
      level: meta.level,
      startDate: meta.startDate,
      endDate: meta.endDate,
      bars,
      ...(actions !== undefined ? { actions } : {}),
    });
  }
  return { start, end, series };
}

export async function getReviewEvents(input: {
  start: string | null;
  end: string | null;
  q: string | null;
  limit: string | null;
}): Promise<{ start: string; end: string; events: ReviewEventCandidate[] }> {
  const latest = await latestMarketDate();
  const start = clampDate(input.start, "2005-01-04", latest);
  const end = clampDate(input.end, latest, latest);
  const limit = Math.min(200, Math.max(1, Number(input.limit) || 80));
  const q = input.q?.trim() ?? "";
  const args: Array<string | number> = [start, end];
  let where = "event_date >= ? AND event_date <= ?";
  if (q) {
    where += " AND (title LIKE ? OR summary LIKE ?)";
    args.push(`%${q}%`, `%${q}%`);
  }
  args.push(limit);
  const rows = await many(
    `SELECT id, event_date AS eventDate, category, title, summary, source_name AS sourceName, source_url AS sourceUrl
     FROM event
     WHERE ${where}
     ORDER BY event_date ASC, id ASC
     LIMIT ?`,
    ...args,
  );
  return {
    start,
    end,
    events: rows.map((row) => ({
      id: Number(row.id),
      eventDate: text(row, "eventDate") ?? "",
      category: text(row, "category") ?? "",
      title: text(row, "title") ?? "",
      summary: text(row, "summary") ?? "",
      sourceName: text(row, "sourceName") ?? "",
      sourceUrl: text(row, "sourceUrl"),
    })),
  };
}

export { TRADE_MIN, latestMarketDate };
