// 成绩库连接。与行情库完全分开：行情继续用只读令牌（lib/db.ts），成绩只用这里的连接。
//
// 线上（任选其一，推荐 A）：
//   A. 独立小库：SCORES_DATABASE_URL=libsql://<成绩库>…  +  TURSO_WRITE_AUTH_TOKEN=<只对 challenge_score 有读/加/改权限的令牌>
//   B. 与行情库同库：不设 SCORES_DATABASE_URL，只设 TURSO_WRITE_AUTH_TOKEN（令牌权限限定在 challenge_score 表）。
// 本地：没有 TURSO_DATABASE_URL 也没有 SCORES_DATABASE_URL 时，写 SCORES_DB 指定的文件（默认 data/scores.sqlite）。
// 线上没配写令牌时成绩功能关闭（返回 SCORES_DISABLED），游戏本身照常可玩。
// 令牌只在这里读取，不会进日志或回包。

import path from "node:path";
import { createClient, type Client, type InValue } from "@libsql/client";
import { MarketError } from "@/lib/db";

export type ScoreRow = Record<string, unknown>;

type Slot = { client?: Client; key?: string };
const globalForScores = globalThis as typeof globalThis & { __scoresDb?: Slot };

type Config = { url: string; authToken?: string };

export function scoresConfig(): Config | null {
  const explicit = process.env.SCORES_DATABASE_URL?.trim();
  const remoteMarket = process.env.TURSO_DATABASE_URL?.trim();
  const writeToken = process.env.TURSO_WRITE_AUTH_TOKEN?.trim();
  if (explicit) {
    if (explicit.startsWith("file:")) return { url: explicit };
    return writeToken ? { url: explicit, authToken: writeToken } : null;
  }
  if (remoteMarket) {
    return writeToken ? { url: remoteMarket, authToken: writeToken } : null;
  }
  const file = process.env.SCORES_DB || path.join(process.cwd(), "data", "scores.sqlite");
  return { url: file.startsWith("file:") ? file : `file:${file}` };
}

export function scoresEnabled(): boolean {
  return scoresConfig() != null;
}

export function getScoresDb(): Client {
  const config = scoresConfig();
  if (!config) throw new MarketError(503, "SCORES_DISABLED", "成绩榜暂未开通。");
  const key = `${config.url}|${config.authToken ? "t" : "-"}`;
  const slot = (globalForScores.__scoresDb ??= {});
  if (slot.client && slot.key === key) return slot.client;
  slot.client?.close();
  slot.client = createClient({ url: config.url, authToken: config.authToken });
  slot.key = key;
  return slot.client;
}

export async function scoreMany(sql: string, ...params: InValue[]): Promise<ScoreRow[]> {
  try {
    const result = await getScoresDb().execute({ sql, args: params });
    return result.rows as unknown as ScoreRow[];
  } catch (error) {
    if (error instanceof MarketError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    if (/no such table/i.test(message)) {
      throw new MarketError(503, "SCORES_NOT_READY", "成绩表还没建好，先跑 node scripts/migrate-scores.mjs。");
    }
    throw error;
  }
}

/** 测试和热重载时释放连接。 */
export function resetScoresDb() {
  globalForScores.__scoresDb?.client?.close();
  globalForScores.__scoresDb = undefined;
}
