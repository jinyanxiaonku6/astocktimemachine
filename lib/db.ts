import path from "node:path";
import { createClient, type Client, type InValue } from "@libsql/client";

export class MarketError extends Error {
  status: number;
  code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "MarketError";
    this.status = status;
    this.code = code;
  }
}

export type Row = Record<string, unknown>;

type Slot = { client?: Client; url?: string };

const globalForDb = globalThis as typeof globalThis & { __marketDb?: Slot };

/**
 * Production: TURSO_DATABASE_URL (libsql://…) + TURSO_AUTH_TOKEN.
 * Local dev: falls back to file:data/online.sqlite (or MARKET_DB=path).
 */
export function databaseUrl(): string {
  const remote = process.env.TURSO_DATABASE_URL?.trim();
  if (remote) return remote;
  const file = process.env.MARKET_DB || path.join(process.cwd(), "data", "online.sqlite");
  return file.startsWith("file:") ? file : `file:${file}`;
}

export function getDb(): Client {
  const url = databaseUrl();
  const slot = (globalForDb.__marketDb ??= {});
  if (slot.client && slot.url === url) return slot.client;
  slot.client?.close();
  if (!url.startsWith("file:") && !process.env.TURSO_AUTH_TOKEN) {
    throw new MarketError(503, "MISSING_TOKEN", "没有配置 TURSO_AUTH_TOKEN。");
  }
  slot.client = createClient({
    url,
    authToken: url.startsWith("file:") ? undefined : process.env.TURSO_AUTH_TOKEN,
  });
  slot.url = url;
  return slot.client;
}

export async function many(sql: string, ...params: InValue[]): Promise<Row[]> {
  try {
    const result = await getDb().execute({ sql, args: params });
    return result.rows as unknown as Row[];
  } catch (error) {
    if (error instanceof MarketError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    if (/no such table|unable to open|SQLITE_CANTOPEN/i.test(message)) {
      throw new MarketError(503, "MISSING_DB", "没有找到行情库。本地运行 scripts/build_online_db.py 生成 data/online.sqlite，或配置 TURSO_DATABASE_URL。");
    }
    throw error;
  }
}

export async function one(sql: string, ...params: InValue[]): Promise<Row | undefined> {
  const rows = await many(sql, ...params);
  return rows[0];
}
