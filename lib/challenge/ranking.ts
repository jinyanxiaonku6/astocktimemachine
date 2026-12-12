// 总排行榜：披露开关、按 player_id 汇总、榜上唯一显示名。
// 披露存在 player_ranking_opt_in；缺表或缺行一律视为未参与。

import { MarketError } from "@/lib/db";
import { nameKeyOf } from "@/lib/challenge/account";
import { getScoresDb, scoreMany } from "@/lib/challenge/scores-db";
import type { ChallengeMode } from "@/lib/challenge/margin";
import type { OverallBoardRow, OverallBoardView, OverallSort } from "@/lib/challenge/score-types";

export type RankingIdentity = {
  playerId: string;
  baseName: string;
  registered: boolean;
  /** 该身份第一次留下成绩的时间（ISO），用于未登录重名排序 */
  firstCreatedAt: string;
};

function isMissingTable(error: unknown): boolean {
  if (error instanceof MarketError && error.code === "SCORES_NOT_READY") return true;
  const message = error instanceof Error ? error.message : String(error);
  return /no such table/i.test(message);
}

/** 是否已披露并参与总榜。缺表、缺行都返回 false。 */
export async function getRankingOptIn(playerId: string): Promise<boolean> {
  try {
    const rows = await scoreMany("SELECT opt_in FROM player_ranking_opt_in WHERE player_id = ?", playerId);
    return rows.length > 0 && Number(rows[0].opt_in) === 1;
  } catch (error) {
    if (isMissingTable(error)) return false;
    throw error;
  }
}

/** 写入披露选择。缺表时抛出 SCORES_NOT_READY。 */
export async function setRankingOptIn(playerId: string, optIn: boolean, now = new Date()): Promise<boolean> {
  try {
    await getScoresDb().execute({
      sql: "INSERT INTO player_ranking_opt_in (player_id, opt_in, updated_at) VALUES (?, ?, ?)\n            ON CONFLICT (player_id) DO UPDATE SET opt_in = excluded.opt_in, updated_at = excluded.updated_at",
      args: [playerId, optIn ? 1 : 0, now.toISOString()],
    });
    return optIn;
  } catch (error) {
    if (isMissingTable(error)) {
      throw new MarketError(503, "SCORES_NOT_READY", "总榜披露表还没建好，先跑 node scripts/migrate-scores.mjs。");
    }
    throw error;
  }
}

/**
 * 总榜显示名：已登录用账号名；未登录且不重名用原昵称；
 * 未登录且重名（含与已登录同名）按第一次成绩时间从早到晚写成 名（1）、名（2）。
 * 已登录与未登录同名时，已登录保留原名，未登录从（1）起。
 */
export function displayNamesForRanking(identities: RankingIdentity[]): Map<string, string> {
  const groups = new Map<string, RankingIdentity[]>();
  for (const identity of identities) {
    const key = nameKeyOf(identity.baseName);
    const list = groups.get(key);
    if (list) list.push(identity);
    else groups.set(key, [identity]);
  }

  const result = new Map<string, string>();
  for (const group of groups.values()) {
    const registered = group.filter((item) => item.registered);
    const anonymous = group
      .filter((item) => !item.registered)
      .slice()
      .sort((a, b) => {
        if (a.firstCreatedAt !== b.firstCreatedAt) return a.firstCreatedAt < b.firstCreatedAt ? -1 : 1;
        return a.playerId < b.playerId ? -1 : 1;
      });

    for (const item of registered) result.set(item.playerId, item.baseName);

    if (anonymous.length === 0) continue;
    if (registered.length === 0 && anonymous.length === 1) {
      result.set(anonymous[0].playerId, anonymous[0].baseName);
      continue;
    }
    anonymous.forEach((item, index) => {
      result.set(item.playerId, item.baseName + "（" + (index + 1) + "）");
    });
  }
  return result;
}

type Agg = {
  playerId: string;
  baseName: string;
  registered: boolean;
  firstCreatedAt: string;
  games: number;
  holdGames: number;
  sumExcessHold: number;
  benchGames: number;
  sumExcessBench: number;
  nav: number;
};

function metricOf(row: OverallBoardRow, sort: OverallSort): number | null {
  if (sort === "avgExcessHold") return row.avgExcessHold;
  if (sort === "careerCumReturn") return row.careerCumReturn;
  return row.avgExcessBench;
}

function compareRows(a: OverallBoardRow, b: OverallBoardRow, sort: OverallSort): number {
  const av = metricOf(a, sort);
  const bv = metricOf(b, sort);
  if (av == null && bv == null) {
    if (b.games !== a.games) return b.games - a.games;
    return a.playerId < b.playerId ? -1 : 1;
  }
  if (av == null) return 1;
  if (bv == null) return -1;
  if (bv !== av) return bv > av ? 1 : -1;
  if (b.games !== a.games) return b.games - a.games;
  return a.playerId < b.playerId ? -1 : 1;
}

export function parseOverallSort(raw: unknown): OverallSort {
  if (raw === "avgExcessHold" || raw === "careerCumReturn" || raw === "avgExcessBench") return raw;
  return "avgExcessHold";
}

/** 总榜：只含已披露的玩家。调用方需先确认当前玩家已披露。 */
export async function overallBoard(
  playerId: string,
  mode: ChallengeMode = "normal",
  sort: OverallSort = "avgExcessHold",
): Promise<OverallBoardView> {
  const rows = await scoreMany(
    `SELECT s.player_id AS player_id,
            s.nickname AS nickname,
            s.player_return AS player_return,
            s.hold_return AS hold_return,
            s.bench_return AS bench_return,
            s.created_at AS created_at,
            s.id AS id,
            a.name AS account_name
     FROM challenge_score s
     INNER JOIN player_ranking_opt_in o ON o.player_id = s.player_id AND o.opt_in = 1
     LEFT JOIN player_account a ON a.player_id = s.player_id
     WHERE s.mode = ?
     ORDER BY s.player_id ASC, s.created_at ASC, s.id ASC`,
    mode,
  );

  const aggs = new Map<string, Agg>();
  for (const row of rows) {
    const id = String(row.player_id);
    const createdAt = String(row.created_at);
    const playerReturn = Number(row.player_return);
    const holdReturn = row.hold_return == null || row.hold_return === "" ? null : Number(row.hold_return);
    const benchReturn = row.bench_return == null || row.bench_return === "" ? null : Number(row.bench_return);
    const registered = row.account_name != null && String(row.account_name).length > 0;
    const nickname = String(row.nickname);
    let agg = aggs.get(id);
    if (!agg) {
      agg = {
        playerId: id,
        baseName: registered ? String(row.account_name) : nickname,
        registered,
        firstCreatedAt: createdAt,
        games: 0,
        holdGames: 0,
        sumExcessHold: 0,
        benchGames: 0,
        sumExcessBench: 0,
        nav: 1,
      };
      aggs.set(id, agg);
    }
    if (!agg.registered) agg.baseName = nickname;
    agg.games += 1;
    agg.nav = Math.max(0, agg.nav * (1 + playerReturn));
    if (holdReturn != null && Number.isFinite(holdReturn)) {
      agg.holdGames += 1;
      agg.sumExcessHold += playerReturn - holdReturn;
    }
    if (benchReturn != null && Number.isFinite(benchReturn)) {
      agg.benchGames += 1;
      agg.sumExcessBench += playerReturn - benchReturn;
    }
  }

  const identities: RankingIdentity[] = [...aggs.values()].map((agg) => ({
    playerId: agg.playerId,
    baseName: agg.baseName,
    registered: agg.registered,
    firstCreatedAt: agg.firstCreatedAt,
  }));
  const names = displayNamesForRanking(identities);

  const boardRows: OverallBoardRow[] = [...aggs.values()].map((agg) => ({
    rank: 0,
    playerId: agg.playerId,
    displayName: names.get(agg.playerId) ?? agg.baseName,
    games: agg.games,
    avgExcessHold: agg.holdGames > 0 ? agg.sumExcessHold / agg.holdGames : null,
    careerCumReturn: agg.games > 0 ? agg.nav - 1 : null,
    avgExcessBench: agg.benchGames > 0 ? agg.sumExcessBench / agg.benchGames : null,
    isMe: agg.playerId === playerId,
  }));

  boardRows.sort((a, b) => compareRows(a, b, sort));
  boardRows.forEach((row, index) => {
    const prev = boardRows[index - 1];
    const same =
      prev &&
      metricOf(prev, sort) != null &&
      metricOf(row, sort) != null &&
      metricOf(prev, sort) === metricOf(row, sort);
    row.rank = same ? prev.rank : index + 1;
  });

  return {
    mode: mode === "margin" ? "margin" : "normal",
    sort,
    optIn: true,
    total: boardRows.length,
    me: boardRows.find((row) => row.isMe) ?? null,
    rows: boardRows,
  };
}
