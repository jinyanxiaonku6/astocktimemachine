// 复盘页云同步：优先读写成绩库的 review_state 表；
// 当线上表级写令牌尚未放行 review_state（或表未建）时，自动回退到 player_login_link 的专属保留行
// （token_hash = 'review-state:' + player_id，expires_at = '9999-12-31T00:00:00.000Z'，used_at 存 JSON），
// 与总排行榜披露行（ranking-opt:）保持同一兼容策略，且不影响账号表防删锁。

import { MarketError } from "@/lib/db";
import { getScoresDb, scoreMany } from "@/lib/challenge/scores-db";

export const MAX_REVIEW_PAYLOAD_BYTES = 256 * 1024;
export const MAX_REVIEW_ANNOTATIONS = 500;
export const MAX_REVIEW_PORTFOLIOS = 100;
export const MAX_PORTFOLIO_STOCKS = 50;
export const DEFAULT_REVIEW_TITLE = "复盘图";

const VALID_ANNO_TYPES = new Set(["arrow", "eventLine", "extremum", "stage"]);
const FALLBACK_PREFIX = "review-state:";
const FALLBACK_EXPIRES = "9999-12-31T00:00:00.000Z";

function fallbackKey(playerId: string): string {
  return FALLBACK_PREFIX + playerId;
}

export type ReviewCloudPortfolio = {
  id: string;
  name: string;
  stocks: Array<{ code: string; name: string }>;
};

export type ReviewCloudState = {
  title: string;
  annotations: Array<Record<string, unknown>>;
  portfolios: ReviewCloudPortfolio[];
};

function isUnavailableError(error: unknown): boolean {
  if (error instanceof MarketError && error.code === "SCORES_NOT_READY") return true;
  const message = error instanceof Error ? error.message : String(error);
  return /no such table|prohibited|SQLITE_AUTH/i.test(message);
}

function unavailableError(): MarketError {
  return new MarketError(503, "REVIEW_SYNC_UNAVAILABLE", "云同步表尚未就绪或未授权，当前仅保存于本机。");
}

/** 校验并清洗客户端提交的复盘状态，限制条目数与总字节大小。 */
export function parseReviewCloudState(raw: unknown): ReviewCloudState {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new MarketError(400, "BAD_REVIEW_STATE", "复盘同步数据格式不对。");
  }
  const input = raw as Record<string, unknown>;
  const rawTitle = typeof input.title === "string" ? input.title.slice(0, 120) : DEFAULT_REVIEW_TITLE;
  const title = rawTitle.trim().length > 0 ? rawTitle : DEFAULT_REVIEW_TITLE;

  if (!Array.isArray(input.annotations)) {
    throw new MarketError(400, "BAD_REVIEW_STATE", "annotations 必须是数组。");
  }
  if (input.annotations.length > MAX_REVIEW_ANNOTATIONS) {
    throw new MarketError(400, "BAD_REVIEW_STATE", `标注最多保存 ${MAX_REVIEW_ANNOTATIONS} 条。`);
  }
  const annotations: Array<Record<string, unknown>> = [];
  for (const item of input.annotations) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new MarketError(400, "BAD_REVIEW_STATE", "标注条目格式不对。");
    }
    const obj = item as Record<string, unknown>;
    if (typeof obj.id !== "string" || obj.id.length === 0 || obj.id.length > 80) {
      throw new MarketError(400, "BAD_REVIEW_STATE", "标注缺少合法 id。");
    }
    if (typeof obj.type !== "string" || !VALID_ANNO_TYPES.has(obj.type)) {
      throw new MarketError(400, "BAD_REVIEW_STATE", "标注类型不合法。");
    }
    annotations.push(obj);
  }

  if (!Array.isArray(input.portfolios)) {
    throw new MarketError(400, "BAD_REVIEW_STATE", "portfolios 必须是数组。");
  }
  if (input.portfolios.length > MAX_REVIEW_PORTFOLIOS) {
    throw new MarketError(400, "BAD_REVIEW_STATE", `个股组合最多保存 ${MAX_REVIEW_PORTFOLIOS} 个。`);
  }
  const portfolios: ReviewCloudPortfolio[] = [];
  for (const item of input.portfolios) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new MarketError(400, "BAD_REVIEW_STATE", "组合条目格式不对。");
    }
    const obj = item as Record<string, unknown>;
    if (typeof obj.id !== "string" || obj.id.length === 0 || obj.id.length > 80) {
      throw new MarketError(400, "BAD_REVIEW_STATE", "组合缺少合法 id。");
    }
    if (typeof obj.name !== "string" || obj.name.trim().length === 0 || obj.name.length > 80) {
      throw new MarketError(400, "BAD_REVIEW_STATE", "组合名称不合法。");
    }
    if (!Array.isArray(obj.stocks) || obj.stocks.length > MAX_PORTFOLIO_STOCKS) {
      throw new MarketError(400, "BAD_REVIEW_STATE", `单个组合最多包含 ${MAX_PORTFOLIO_STOCKS} 只股票。`);
    }
    const stocks: Array<{ code: string; name: string }> = [];
    for (const s of obj.stocks) {
      if (!s || typeof s !== "object" || Array.isArray(s)) {
        throw new MarketError(400, "BAD_REVIEW_STATE", "组合股票格式不对。");
      }
      const st = s as Record<string, unknown>;
      if (typeof st.code !== "string" || !/^\d{6}$/.test(st.code)) {
        throw new MarketError(400, "BAD_REVIEW_STATE", "组合股票代码不对。");
      }
      const name = typeof st.name === "string" && st.name.trim() ? st.name.slice(0, 40) : st.code;
      stocks.push({ code: st.code, name });
    }
    portfolios.push({ id: obj.id, name: obj.name.trim(), stocks });
  }

  const state: ReviewCloudState = { title, annotations, portfolios };
  if (Buffer.byteLength(JSON.stringify(state), "utf8") > MAX_REVIEW_PAYLOAD_BYTES) {
    throw new MarketError(413, "REVIEW_STATE_TOO_LARGE", "复盘标注内容过大，请精简后再同步。");
  }
  return state;
}

/** 首次把本机未同步数据与云端数据合并：云端优先，本机新增 id 补进后面。 */
export function mergeReviewStates(cloud: ReviewCloudState, local: ReviewCloudState): ReviewCloudState {
  const seenAnno = new Set(cloud.annotations.map((a) => String(a.id)));
  const annotations = [
    ...cloud.annotations,
    ...local.annotations.filter((a) => !seenAnno.has(String(a.id))),
  ].slice(0, MAX_REVIEW_ANNOTATIONS);

  const seenPort = new Set(cloud.portfolios.map((p) => p.id));
  const portfolios = [
    ...cloud.portfolios,
    ...local.portfolios.filter((p) => !seenPort.has(p.id)),
  ].slice(0, MAX_REVIEW_PORTFOLIOS);

  const title =
    cloud.title && cloud.title !== DEFAULT_REVIEW_TITLE
      ? cloud.title
      : local.title && local.title.trim()
        ? local.title
        : DEFAULT_REVIEW_TITLE;

  return { title, annotations, portfolios };
}

async function getFallbackReviewState(
  playerId: string,
): Promise<{ state: ReviewCloudState; updatedAt: string } | null> {
  try {
    const rows = await scoreMany(
      "SELECT used_at AS payload, created_at AS updated_at FROM player_login_link WHERE token_hash = ?",
      fallbackKey(playerId),
    );
    if (!rows[0] || !rows[0].payload) return null;
    const parsed = parseReviewCloudState(JSON.parse(String(rows[0].payload)));
    return { state: parsed, updatedAt: String(rows[0].updated_at) };
  } catch (error) {
    if (isUnavailableError(error)) throw unavailableError();
    throw error;
  }
}

export async function getReviewState(
  playerId: string,
): Promise<{ state: ReviewCloudState; updatedAt: string } | null> {
  try {
    const rows = await scoreMany(
      "SELECT payload, updated_at FROM review_state WHERE player_id = ?",
      playerId,
    );
    if (rows[0]) {
      const parsed = parseReviewCloudState(JSON.parse(String(rows[0].payload)));
      return { state: parsed, updatedAt: String(rows[0].updated_at) };
    }
    // 若 review_state 尚无记录，顺手检查兼容保留行，防止未来放行表权限后旧云端数据读不到
    return await getFallbackReviewState(playerId).catch(() => null);
  } catch (error) {
    if (isUnavailableError(error)) return getFallbackReviewState(playerId);
    throw error;
  }
}

export async function saveReviewState(
  playerId: string,
  state: ReviewCloudState,
  now = new Date(),
): Promise<{ updatedAt: string }> {
  const clean = parseReviewCloudState(state);
  const stamp = now.toISOString();
  const payload = JSON.stringify(clean);
  try {
    await getScoresDb().execute({
      sql: `INSERT INTO review_state (player_id, payload, updated_at)
            VALUES (?, ?, ?)
            ON CONFLICT (player_id) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at`,
      args: [playerId, payload, stamp],
    });
    return { updatedAt: stamp };
  } catch (error) {
    if (!isUnavailableError(error)) throw error;
    try {
      await getScoresDb().execute({
        sql: `INSERT INTO player_login_link (token_hash, player_id, session_epoch, created_at, expires_at, used_at)
              VALUES (?, ?, 0, ?, ?, ?)
              ON CONFLICT (token_hash) DO UPDATE SET created_at = excluded.created_at, used_at = excluded.used_at`,
        args: [fallbackKey(playerId), playerId, stamp, FALLBACK_EXPIRES, payload],
      });
      return { updatedAt: stamp };
    } catch (fallbackError) {
      if (isUnavailableError(fallbackError)) throw unavailableError();
      throw fallbackError;
    }
  }
}
