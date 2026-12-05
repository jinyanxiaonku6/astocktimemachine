// 成绩的校验、重算、写入和查询。收益一律由服务器按「局号 + 订单」重算，不采信客户端上报的数字。

import { MarketError } from "@/lib/db";
import { ChallengeError, HOLD_DAYS, type ChallengeOrder, type GameData } from "@/lib/challenge/game";
import { countPlayerTrades, playByMode, type ChallengeMode } from "@/lib/challenge/margin";
import { getScoresDb, scoreMany } from "@/lib/challenge/scores-db";
import {
  type BoardRow,
  type BoardView,
  type MyRecordView,
  type MyScore,
  type RecordItem,
  type RecordSummary,
} from "@/lib/challenge/score-types";

export const TOP_N = 10;
export const RECORD_LIST_LIMIT = 50;

export { validateNickname, validatePlayerId } from "@/lib/challenge/nickname";

// ---------- 重算 ----------

export type ScoreRecord = {
  gameId: string;
  mode: ChallengeMode;
  playerReturn: number;
  holdReturn: number | null;
  benchReturn: number | null;
  tradeCount: number;
  startDate: string;
  code: string;
  stockName: string;
  board: string;
  orders: ChallengeOrder[];
};

/** 按订单把这局从头走完到第 20 天并重算三个数字。只采用服务器接受的订单（遇到第一笔不合规就停）。 */
export function buildScoreRecord(game: GameData, orders: ChallengeOrder[], mode: ChallengeMode = "normal"): ScoreRecord {
  const view = playByMode(mode, game, HOLD_DAYS, orders, true);
  const reveal = view.reveal;
  if (!reveal) throw new ChallengeError(400, "这局还没走完。");
  const accepted = orders.slice(0, view.accepted);
  return {
    gameId: game.id,
    mode,
    playerReturn: reveal.playerReturn,
    holdReturn: reveal.holdReturn,
    benchReturn: reveal.benchReturn,
    tradeCount: countPlayerTrades(view.ledger),
    startDate: reveal.startDate,
    code: reveal.code,
    stockName: reveal.name,
    board: reveal.board,
    orders: accepted,
  };
}

// ---------- 读写 ----------

function numOrNull(value: unknown): number | null {
  if (value == null || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** 写入一行；同一玩家同一局号已有就不写（只记第一次）。返回是否真的写入了。 */
export async function insertScore(playerId: string, nickname: string, record: ScoreRecord, now = new Date()): Promise<boolean> {
  const result = await getScoresDb()
    .execute({
      sql: `INSERT INTO challenge_score
              (game_id, player_id, mode, nickname, player_return, hold_return, bench_return, trade_count,
               start_date, code, stock_name, board, orders, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT (game_id, player_id, mode) DO NOTHING`,
      args: [
        record.gameId,
        playerId,
        record.mode,
        nickname,
        record.playerReturn,
        record.holdReturn,
        record.benchReturn,
        record.tradeCount,
        record.startDate,
        record.code,
        record.stockName,
        record.board,
        JSON.stringify(record.orders),
        now.toISOString(),
      ],
    })
    .catch((error) => {
      const message = error instanceof Error ? error.message : String(error);
      if (/no such table/i.test(message)) {
        throw new MarketError(503, "SCORES_NOT_READY", "成绩表还没建好，先跑 node scripts/migrate-scores.mjs。");
      }
      throw error;
    });
  return result.rowsAffected > 0;
}

/** 本局号的排名视图。该玩家在这个局号没有成绩时返回 null（没玩完不给看，避免从别人的成绩反推走势）。 */
export async function boardFor(gameId: string, playerId: string, mode: ChallengeMode = "normal"): Promise<BoardView | null> {
  const mine = await scoreMany(
    `SELECT player_return, hold_return, bench_return, trade_count, created_at
     FROM challenge_score WHERE game_id = ? AND player_id = ? AND mode = ?`,
    gameId,
    playerId,
    mode,
  );
  if (mine.length === 0) return null;
  const myReturn = Number(mine[0].player_return);
  const [counts, topRows] = await Promise.all([
    scoreMany(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN player_return > ? THEN 1 ELSE 0 END) AS higher,
              SUM(CASE WHEN player_return < ? THEN 1 ELSE 0 END) AS lower
       FROM challenge_score WHERE game_id = ? AND mode = ?`,
      myReturn,
      myReturn,
      gameId,
      mode,
    ),
    scoreMany(
      `SELECT player_id, nickname, player_return, hold_return, trade_count
       FROM challenge_score WHERE game_id = ? AND mode = ?
       ORDER BY player_return DESC, created_at ASC, id ASC LIMIT ?`,
      gameId,
      mode,
      TOP_N,
    ),
  ]);
  const total = Number(counts[0].total);
  const higher = Number(counts[0].higher ?? 0);
  const lower = Number(counts[0].lower ?? 0);
  const others = total - 1;
  const me: MyScore = {
    rank: higher + 1,
    total,
    beatenPct: others > 0 ? lower / others : null,
    playerReturn: myReturn,
    holdReturn: numOrNull(mine[0].hold_return),
    benchReturn: numOrNull(mine[0].bench_return),
    tradeCount: Number(mine[0].trade_count),
    createdAt: String(mine[0].created_at),
  };
  // 并列名次：和前一名收益相同就同名次
  const top: BoardRow[] = [];
  topRows.forEach((row, index) => {
    const value = Number(row.player_return);
    const prev = top[index - 1];
    const rank = prev && prev.playerReturn === value ? prev.rank : index + 1;
    top.push({
      rank,
      nickname: String(row.nickname),
      playerReturn: value,
      holdReturn: numOrNull(row.hold_return),
      tradeCount: Number(row.trade_count),
      isMe: String(row.player_id) === playerId,
    });
  });
  return { game: gameId, mode, total, me, top };
}

/** 改名：同步更新这个玩家已有的全部成绩行。返回更新的行数。 */
export async function renamePlayer(playerId: string, nickname: string): Promise<number> {
  const result = await getScoresDb().execute({
    sql: "UPDATE challenge_score SET nickname = ? WHERE player_id = ? AND nickname <> ?",
    args: [nickname, playerId, nickname],
  });
  return result.rowsAffected;
}

export async function myRecord(playerId: string, mode: ChallengeMode = "normal"): Promise<MyRecordView> {
  const [summaryRows, listRows, nameRows] = await Promise.all([
    scoreMany(
      `SELECT COUNT(*) AS games,
              SUM(CASE WHEN hold_return IS NOT NULL THEN 1 ELSE 0 END) AS holdGames,
              SUM(CASE WHEN hold_return IS NOT NULL AND player_return > hold_return THEN 1 ELSE 0 END) AS beatHold,
              AVG(CASE WHEN hold_return IS NOT NULL THEN player_return - hold_return END) AS avgExcessHold,
              AVG(player_return) AS avgReturn,
              SUM(CASE WHEN bench_return IS NOT NULL THEN 1 ELSE 0 END) AS benchGames,
              SUM(CASE WHEN bench_return IS NOT NULL AND player_return > bench_return THEN 1 ELSE 0 END) AS beatBench,
              AVG(CASE WHEN bench_return IS NOT NULL THEN player_return - bench_return END) AS avgExcessBench
       FROM challenge_score WHERE player_id = ? AND mode = ?`,
      playerId,
      mode,
    ),
    scoreMany(
      // 一条 SQL：先取该玩家最近 50 局，再按局号汇总名次和人数（并列名次 = 收益更高的人数 + 1，与结算页一致）。
      // 读取行数约为 50 + 这 50 个局号的参赛人数之和（走 idx_challenge_score_game），不是每行一次查询，也不是全表扫描。
      `WITH recent AS (
         SELECT game_id, start_date, code, stock_name, board, player_return, hold_return, bench_return, trade_count, created_at, id
         FROM challenge_score
         WHERE player_id = ? AND mode = ?
         ORDER BY created_at DESC, id DESC
         LIMIT ?
       )
       SELECT r.game_id, r.start_date, r.code, r.stock_name, r.board, r.player_return, r.hold_return, r.bench_return,
              r.trade_count, r.created_at,
              COUNT(*) AS total,
              SUM(CASE WHEN s.player_return > r.player_return THEN 1 ELSE 0 END) + 1 AS rank
       FROM recent r
       JOIN challenge_score s ON s.game_id = r.game_id AND s.mode = ?
       GROUP BY r.game_id, r.start_date, r.code, r.stock_name, r.board, r.player_return, r.hold_return, r.bench_return,
                r.trade_count, r.created_at, r.id
       ORDER BY r.created_at DESC, r.id DESC`,
      playerId,
      mode,
      RECORD_LIST_LIMIT,
      mode,
    ),
    scoreMany(
      "SELECT nickname FROM challenge_score WHERE player_id = ? ORDER BY created_at DESC, id DESC LIMIT 1",
      playerId,
    ),
  ]);
  const s = summaryRows[0] ?? {};
  const games = Number(s.games ?? 0);
  const holdGames = Number(s.holdGames ?? 0);
  const benchGames = Number(s.benchGames ?? 0);
  const summary: RecordSummary = {
    games,
    holdGames,
    beatHold: Number(s.beatHold ?? 0),
    beatHoldPct: holdGames > 0 ? Number(s.beatHold ?? 0) / holdGames : null,
    avgExcessVsHold: numOrNull(s.avgExcessHold),
    avgReturn: numOrNull(s.avgReturn),
    beatBenchPct: benchGames > 0 ? Number(s.beatBench ?? 0) / benchGames : null,
    avgExcessVsBench: numOrNull(s.avgExcessBench),
  };
  const items: RecordItem[] = listRows.map((row) => ({
    gameId: String(row.game_id),
    startDate: String(row.start_date),
    code: String(row.code),
    stockName: String(row.stock_name),
    board: String(row.board),
    playerReturn: Number(row.player_return),
    holdReturn: numOrNull(row.hold_return),
    benchReturn: numOrNull(row.bench_return),
    tradeCount: Number(row.trade_count),
    createdAt: String(row.created_at),
    rank: Number(row.rank),
    total: Number(row.total),
  }));
  return { nickname: nameRows[0] ? String(nameRows[0].nickname) : null, mode, summary, items };
}

/** 复盘用：取这个玩家在这个局号当时被接受的订单；没有成绩返回 null。 */
export async function storedOrders(playerId: string, gameId: string, mode: ChallengeMode = "normal"): Promise<ChallengeOrder[] | null> {
  const rows = await scoreMany("SELECT orders FROM challenge_score WHERE game_id = ? AND player_id = ? AND mode = ?", gameId, playerId, mode);
  if (rows.length === 0) return null;
  try {
    const parsed = JSON.parse(String(rows[0].orders));
    return Array.isArray(parsed) ? (parsed as ChallengeOrder[]) : [];
  } catch {
    return [];
  }
}
