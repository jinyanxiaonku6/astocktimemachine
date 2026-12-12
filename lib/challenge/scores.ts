// 成绩的校验、重算、写入和查询。收益一律由服务器按「局号 + 订单」重算，不采信客户端上报的数字。

import { MarketError } from "@/lib/db";
import { ChallengeError, HOLD_DAYS, type ChallengeOrder, type GameData } from "@/lib/challenge/game";
import { countPlayerTrades, playByMode, type ChallengeMode } from "@/lib/challenge/margin";
import { getScoresDb, scoreMany } from "@/lib/challenge/scores-db";
import { getRankingOptIn } from "@/lib/challenge/ranking";
import { maxDrawdown } from "@/lib/paper-trading";
import {
  type BoardRow,
  type BoardView,
  type CareerPoint,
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
  const [allRows, nameRows] = await Promise.all([
    scoreMany(
      // 一次查询取该玩家在当前模式下的全部历史局，并按局号汇总名次、参赛人数与跑赢人数（走 idx_challenge_score_player + idx_challenge_score_game）。
      `WITH mine AS (
         SELECT game_id, start_date, code, stock_name, board, player_return, hold_return, bench_return, trade_count, created_at, id
         FROM challenge_score
         WHERE player_id = ? AND mode = ?
       )
       SELECT m.game_id, m.start_date, m.code, m.stock_name, m.board, m.player_return, m.hold_return, m.bench_return,
              m.trade_count, m.created_at,
              COUNT(*) AS total,
              SUM(CASE WHEN s.player_return > m.player_return THEN 1 ELSE 0 END) + 1 AS rank,
              SUM(CASE WHEN s.player_return < m.player_return THEN 1 ELSE 0 END) AS lower
       FROM mine m
       JOIN challenge_score s ON s.game_id = m.game_id AND s.mode = ?
       GROUP BY m.game_id, m.start_date, m.code, m.stock_name, m.board, m.player_return, m.hold_return, m.bench_return,
                m.trade_count, m.created_at, m.id
       ORDER BY m.created_at ASC, m.id ASC`,
      playerId,
      mode,
      mode,
    ),
    scoreMany(
      "SELECT nickname FROM challenge_score WHERE player_id = ? ORDER BY created_at DESC, id DESC LIMIT 1",
      playerId,
    ),
  ]);

  const games = allRows.length;
  let holdGames = 0;
  let beatHold = 0;
  let sumExcessHold = 0;
  let sumReturn = 0;
  let benchGames = 0;
  let beatBench = 0;
  let sumExcessBench = 0;
  let rankedGames = 0;
  let firstPlaces = 0;
  let sumBeatenPct = 0;

  let nav = 1;
  let holdNav = 1;
  let benchNav = 1;
  let hasHold = false;
  let hasBench = false;
  const navSeries: number[] = [1];

  const history: CareerPoint[] = [];
  const allItems: RecordItem[] = [];

  for (let i = 0; i < allRows.length; i += 1) {
    const row = allRows[i];
    const playerReturn = Number(row.player_return);
    const holdReturn = numOrNull(row.hold_return);
    const benchReturn = numOrNull(row.bench_return);
    const rank = Number(row.rank);
    const total = Number(row.total);
    const lower = Number(row.lower ?? 0);

    sumReturn += playerReturn;
    if (holdReturn != null) {
      holdGames += 1;
      if (playerReturn > holdReturn) beatHold += 1;
      sumExcessHold += playerReturn - holdReturn;
      holdNav = Math.max(0, holdNav * (1 + holdReturn));
      hasHold = true;
    }
    if (benchReturn != null) {
      benchGames += 1;
      if (playerReturn > benchReturn) beatBench += 1;
      sumExcessBench += playerReturn - benchReturn;
      benchNav = Math.max(0, benchNav * (1 + benchReturn));
      hasBench = true;
    }
    if (total >= 2) {
      rankedGames += 1;
      if (rank === 1) firstPlaces += 1;
      sumBeatenPct += lower / (total - 1);
    }

    nav = Math.max(0, nav * (1 + playerReturn));
    navSeries.push(nav);

    const gameId = String(row.game_id);
    const startDate = String(row.start_date);
    const code = String(row.code);
    const stockName = String(row.stock_name);
    const createdAt = String(row.created_at);

    history.push({
      index: i + 1,
      gameId,
      startDate,
      code,
      stockName,
      createdAt,
      playerReturn,
      holdReturn,
      benchReturn,
      rank,
      total,
      cumReturn: nav - 1,
      cumHoldReturn: hasHold ? holdNav - 1 : null,
      cumBenchReturn: hasBench ? benchNav - 1 : null,
    });

    allItems.push({
      gameId,
      startDate,
      code,
      stockName,
      board: String(row.board),
      playerReturn,
      holdReturn,
      benchReturn,
      tradeCount: Number(row.trade_count),
      createdAt,
      rank,
      total,
    });
  }

  const summary: RecordSummary = {
    games,
    holdGames,
    beatHold,
    beatHoldPct: holdGames > 0 ? beatHold / holdGames : null,
    avgExcessVsHold: holdGames > 0 ? sumExcessHold / holdGames : null,
    avgReturn: games > 0 ? sumReturn / games : null,
    beatBenchPct: benchGames > 0 ? beatBench / benchGames : null,
    avgExcessVsBench: benchGames > 0 ? sumExcessBench / benchGames : null,
    rankedGames,
    firstPlaces,
    avgBeatenPct: rankedGames > 0 ? sumBeatenPct / rankedGames : null,
    careerCumReturn: games > 0 ? nav - 1 : null,
    careerMaxDrawdown: games > 0 ? maxDrawdown(navSeries) : null,
  };

  // 最近 RECORD_LIST_LIMIT 局，新的在前
  const items = allItems.slice(-RECORD_LIST_LIMIT).reverse();
  const rankingOptIn = await getRankingOptIn(playerId);

  return { nickname: nameRows[0] ? String(nameRows[0].nickname) : null, mode, summary, items, history, rankingOptIn };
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
