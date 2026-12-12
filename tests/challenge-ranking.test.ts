import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createClient } from "@libsql/client";

const dir = mkdtempSync(path.join(tmpdir(), "hqtm-ranking-"));
const scoresFile = path.join(dir, "scores.sqlite");
process.env.SCORES_DB = scoresFile;
delete process.env.SCORES_DATABASE_URL;
delete process.env.TURSO_DATABASE_URL;
delete process.env.TURSO_WRITE_AUTH_TOKEN;

import { insertScore, myRecord, type ScoreRecord } from "../lib/challenge/scores";
import {
  displayNamesForRanking,
  getRankingOptIn,
  overallBoard,
  setRankingOptIn,
} from "../lib/challenge/ranking";
import { registerAccount } from "../lib/challenge/account";
import { POST as optRoute } from "../app/api/challenge/ranking-opt-in/route";
import { POST as overallRoute } from "../app/api/challenge/overall-leaderboard/route";
import { MarketError } from "../lib/db";
import { resetScoresDb } from "../lib/challenge/scores-db";

function migrate() {
  const env: NodeJS.ProcessEnv = { ...process.env, SCORES_DB: scoresFile };
  for (const key of ["SCORES_MIGRATE_URL", "SCORES_MIGRATE_TOKEN", "SCORES_ADMIN_URL", "SCORES_ADMIN_TOKEN"]) delete env[key];
  const result = spawnSync("node", ["scripts/migrate-scores.mjs"], { env, cwd: process.cwd(), encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
}

migrate();

function record(partial: Partial<ScoreRecord> & Pick<ScoreRecord, "gameId" | "playerReturn">): ScoreRecord {
  return {
    mode: "normal",
    holdReturn: 0,
    benchReturn: 0,
    tradeCount: 1,
    startDate: "2015-02-09",
    code: "600000",
    stockName: "浦发银行",
    board: "main",
    orders: [],
    ...partial,
  };
}

test("displayNamesForRanking: unique, duplicate anonymous, and registered keep name", () => {
  const names = displayNamesForRanking([
    { playerId: "p-1a", baseName: "1", registered: false, firstCreatedAt: "2026-01-01T00:00:00Z" },
    { playerId: "p-1b", baseName: "1", registered: false, firstCreatedAt: "2026-02-01T00:00:00Z" },
    { playerId: "p-uni-reg", baseName: "unicorn", registered: true, firstCreatedAt: "2026-01-01T00:00:00Z" },
    { playerId: "p-uni-anon", baseName: "unicorn", registered: false, firstCreatedAt: "2026-03-01T00:00:00Z" },
    { playerId: "p-solo", baseName: "韭留美", registered: false, firstCreatedAt: "2026-01-01T00:00:00Z" },
  ]);
  assert.equal(names.get("p-1a"), "1（1）");
  assert.equal(names.get("p-1b"), "1（2）");
  assert.equal(names.get("p-uni-reg"), "unicorn");
  assert.equal(names.get("p-uni-anon"), "unicorn（1）");
  assert.equal(names.get("p-solo"), "韭留美");
});

test("ranking opt-in defaults false; set/get; missing table treated as false", async () => {
  const me = "player-aaaaaaaaaaaaaaa1";
  assert.equal(await getRankingOptIn(me), false);
  assert.equal(await setRankingOptIn(me, true), true);
  assert.equal(await getRankingOptIn(me), true);
  assert.equal(await setRankingOptIn(me, false), false);
  assert.equal(await getRankingOptIn(me), false);

  // 缺表：新建空库只建成绩表，不建披露表
  const bare = path.join(dir, "bare.sqlite");
  const prev = process.env.SCORES_DB;
  process.env.SCORES_DB = bare;
  resetScoresDb();
  const db = createClient({ url: `file:${bare}` });
  await db.execute(`CREATE TABLE challenge_score (
    id INTEGER PRIMARY KEY, game_id TEXT, player_id TEXT, mode TEXT, nickname TEXT,
    player_return REAL, hold_return REAL, bench_return REAL, trade_count INTEGER,
    start_date TEXT, code TEXT, stock_name TEXT, board TEXT, orders TEXT, created_at TEXT
  )`);
  db.close();
  assert.equal(await getRankingOptIn("player-bbbbbbbbbbbbbbb2"), false);
  await assert.rejects(() => setRankingOptIn("player-bbbbbbbbbbbbbbb2", true), (err: unknown) => {
    assert.ok(err instanceof MarketError);
    assert.equal(err.code, "SCORES_NOT_READY");
    return true;
  });
  process.env.SCORES_DB = prev;
  resetScoresDb();
});

test("overallBoard aggregates by player_id, respects opt-in, sorts, and unique names", async () => {
  const early1 = "player-cccccccccccccccc1";
  const late1 = "player-dddddddddddddddd2";
  const uniReg = "player-eeeeeeeeeeeeeeee3";
  const uniAnon = "player-ffffffffffffffff4";
  const outsider = "player-gggggggggggggggg5";

  await insertScore(early1, "1", record({ gameId: "GAME01", playerReturn: 0.10, holdReturn: 0.00, benchReturn: 0.02 }), new Date("2026-01-01T00:00:00Z"));
  await insertScore(early1, "1", record({ gameId: "GAME02", playerReturn: 0.00, holdReturn: 0.00, benchReturn: 0.00 }), new Date("2026-01-02T00:00:00Z"));
  await insertScore(late1, "1", record({ gameId: "GAME03", playerReturn: 0.50, holdReturn: 0.00, benchReturn: 0.00 }), new Date("2026-02-01T00:00:00Z"));

  await registerAccount(uniReg, "unicorn");
  await insertScore(uniReg, "unicorn", record({ gameId: "GAME04", playerReturn: 0.05, holdReturn: 0.00, benchReturn: 0.01 }), new Date("2026-01-03T00:00:00Z"));
  await insertScore(uniAnon, "unicorn", record({ gameId: "GAME05", playerReturn: 0.20, holdReturn: 0.00, benchReturn: 0.00 }), new Date("2026-03-01T00:00:00Z"));
  await insertScore(outsider, "旁观", record({ gameId: "GAME06", playerReturn: 0.99, holdReturn: 0.00, benchReturn: 0.00 }), new Date("2026-01-04T00:00:00Z"));

  await setRankingOptIn(early1, true);
  await setRankingOptIn(late1, true);
  await setRankingOptIn(uniReg, true);
  await setRankingOptIn(uniAnon, true);
  // outsider 不披露

  const byHold = await overallBoard(early1, "normal", "avgExcessHold");
  assert.equal(byHold.total, 4);
  assert.ok(!byHold.rows.some((r) => r.playerId === outsider));
  assert.equal(byHold.rows.find((r) => r.playerId === late1)?.displayName, "1（2）");
  assert.equal(byHold.rows.find((r) => r.playerId === early1)?.displayName, "1（1）");
  assert.equal(byHold.rows.find((r) => r.playerId === uniReg)?.displayName, "unicorn");
  assert.equal(byHold.rows.find((r) => r.playerId === uniAnon)?.displayName, "unicorn（1）");

  // late1 一局 +50%，应排在最前（平均超额）
  assert.equal(byHold.rows[0].playerId, late1);
  assert.equal(byHold.me?.playerId, early1);

  // early1 两局：10% 再 0% -> 跨局累计 10%
  const byCum = await overallBoard(early1, "normal", "careerCumReturn");
  const earlyRow = byCum.rows.find((r) => r.playerId === early1);
  assert.ok(earlyRow);
  assert.ok(Math.abs((earlyRow!.careerCumReturn ?? 0) - 0.10) < 1e-9);

  // 跨局最大回撤与「我的战绩」同一口径：净值从高峰回落
  const ddPlayer = "player-iiiiiiiiiiiiiiii7";
  await insertScore(ddPlayer, "回撤", record({ gameId: "DD0001", playerReturn: 0.20, holdReturn: 0 }), new Date("2026-05-01T00:00:00Z"));
  await insertScore(ddPlayer, "回撤", record({ gameId: "DD0002", playerReturn: -0.10, holdReturn: 0 }), new Date("2026-05-02T00:00:00Z"));
  await setRankingOptIn(ddPlayer, true);
  const ddBoard = await overallBoard(ddPlayer, "normal", "avgExcessHold");
  const ddRow = ddBoard.rows.find((r) => r.playerId === ddPlayer);
  assert.ok(ddRow);
  // 1 -> 1.2 -> 1.08，回撤 (1.08-1.2)/1.2 = -0.10
  assert.ok(Math.abs((ddRow!.careerMaxDrawdown ?? 0) - (-0.10)) < 1e-9);
  assert.equal(earlyRow!.careerMaxDrawdown, 0);

  // myRecord 带上披露状态
  const mine = await myRecord(early1);
  assert.equal(mine.rankingOptIn, true);
  const out = await myRecord(outsider);
  assert.equal(out.rankingOptIn, false);

  // 未披露不能看总榜
  const denied = await overallRoute(new Request("http://localhost/api/challenge/overall-leaderboard", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ playerId: outsider }),
  }));
  assert.equal(denied.status, 403);
  const deniedBody = await denied.json();
  assert.equal(deniedBody.error, "OPT_IN_REQUIRED");

  // 披露后可看
  const enabled = await optRoute(new Request("http://localhost/api/challenge/ranking-opt-in", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ playerId: outsider, optIn: true }),
  }));
  assert.equal(enabled.status, 200);
  assert.deepEqual(await enabled.json(), { optIn: true });

  const allowed = await overallRoute(new Request("http://localhost/api/challenge/overall-leaderboard", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ playerId: outsider, sort: "avgExcessHold" }),
  }));
  assert.equal(allowed.status, 200);
  const board = await allowed.json();
  assert.equal(board.total, 6);
  assert.ok(board.rows.some((r: { playerId: string }) => r.playerId === outsider));
});

test("overallBoard keeps normal and margin separate", async () => {
  const me = "player-hhhhhhhhhhhhhhhh6";
  await insertScore(me, "分模式", record({ gameId: "NORM01", mode: "normal", playerReturn: 0.10, holdReturn: 0 }), new Date("2026-04-01T00:00:00Z"));
  await insertScore(me, "分模式", record({ gameId: "MARG01", mode: "margin", playerReturn: 0.30, holdReturn: 0 }), new Date("2026-04-02T00:00:00Z"));
  await setRankingOptIn(me, true);
  const normal = await overallBoard(me, "normal", "avgExcessHold");
  const margin = await overallBoard(me, "margin", "avgExcessHold");
  const n = normal.rows.find((r) => r.playerId === me);
  const m = margin.rows.find((r) => r.playerId === me);
  assert.equal(n?.games, 1);
  assert.equal(m?.games, 1);
  assert.ok(Math.abs((n?.avgExcessHold ?? 0) - 0.10) < 1e-9);
  assert.ok(Math.abs((m?.avgExcessHold ?? 0) - 0.30) < 1e-9);
});
