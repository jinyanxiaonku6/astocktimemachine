import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createClient } from "@libsql/client";

const dir = mkdtempSync(path.join(tmpdir(), "hqtm-scores-"));
const scoresFile = path.join(dir, "scores.sqlite");
process.env.SCORES_DB = scoresFile;
delete process.env.SCORES_DATABASE_URL;
delete process.env.TURSO_DATABASE_URL;
delete process.env.TURSO_WRITE_AUTH_TOKEN;

import { HOLD_DAYS, ChallengeError, playGame, type ChallengeBar, type ChallengeOrder, type GameData } from "../lib/challenge/game";
import { issueProgress, verifyProgress } from "../lib/challenge/progress";
import { rateLimit, resetRateLimits } from "../lib/challenge/ratelimit";
import { scoresConfig, scoresEnabled } from "../lib/challenge/scores-db";
import {
  boardFor,
  buildScoreRecord,
  insertScore,
  myRecord,
  renamePlayer,
  storedOrders,
  validateNickname,
  validatePlayerId,
} from "../lib/challenge/scores";

function tradingDates(start: string, count: number): string[] {
  const out: string[] = [];
  const d = new Date(`${start}T00:00:00Z`);
  while (out.length < count) {
    const wd = d.getUTCDay();
    if (wd !== 0 && wd !== 6) out.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}

function fixtureGame(id: string, series: number[]): GameData {
  const closes = [...Array.from({ length: 25 }, (_, i) => 10 + (i % 3) * 0.1), ...series];
  const all = tradingDates("2015-01-05", closes.length);
  const day0Index = 25;
  const bars: ChallengeBar[] = all.map((date, i) => {
    const prev = closes[i - 1] ?? closes[i];
    return { date, open: prev, high: Math.max(prev, closes[i]), low: Math.min(prev, closes[i]), close: closes[i], volume: 1000, amount: 1000 * closes[i], totalMv: 1e9 };
  });
  const bench: Record<string, number> = {};
  all.slice(day0Index).forEach((date, i) => (bench[date] = 1000 + i * 5));
  return {
    id,
    code: "600000",
    market: "sh",
    board: "main",
    nameAsOf: "浦发银行",
    listDate: "1999-11-10",
    days: all.slice(day0Index, day0Index + HOLD_DAYS + 1),
    bars,
    offsets: all.map((_, i) => i - day0Index),
    day0Index,
    actions: [],
    bench,
  };
}

const up = Array.from({ length: 21 }, (_, i) => Math.round((10 + i * 0.1) * 100) / 100);
const game = fixtureGame("TESTAA", up);

async function migrate() {
  const db = createClient({ url: `file:${scoresFile}` });
  for (const name of ["001_challenge_score.sql", "002_challenge_score_mode.sql", "003_player_account.sql", "004_ranking_opt_in.sql"]) {
    const sql = readFileSync(path.join(process.cwd(), "migrations", name), "utf8")
      .split("\n")
      .filter((line) => !line.trim().startsWith("--"))
      .join("\n")
      .split(";")
      .map((part) => part.trim())
      .filter(Boolean);
    await db.batch(sql, "write");
  }
  db.close();
}

// ---------- 昵称和玩家标识 ----------

test("nickname validation", () => {
  assert.deepEqual(validateNickname("  小明 "), { ok: true, value: "小明" });
  assert.deepEqual(validateNickname("Ａｌｉｃｅ_1"), { ok: true, value: "Alice_1" }, "全角字母规范化");
  assert.equal(validateNickname("").ok, false);
  assert.equal(validateNickname("   ").ok, false);
  assert.equal(validateNickname("一二三四五六七八九十一二").ok, true, "12 个字可以");
  assert.equal(validateNickname("一二三四五六七八九十一二三").ok, false, "13 个字不行");
  assert.equal(validateNickname("a b").ok, false, "中间不允许空格");
  assert.equal(validateNickname("<script>").ok, false);
  assert.equal(validateNickname("张三😀").ok, false);
  assert.equal(validateNickname(123).ok, false);
});

test("player id validation", () => {
  assert.equal(validatePlayerId("abcdefghijklmnop"), "abcdefghijklmnop");
  assert.equal(validatePlayerId("short"), null);
  assert.equal(validatePlayerId("has space has space "), null);
  assert.equal(validatePlayerId(undefined), null);
});

// ---------- 进度凭证 ----------

test("progress token: opening day needs none, later steps need a valid chain", () => {
  const none: ChallengeOrder[] = [];
  assert.doesNotThrow(() => verifyProgress("AAAAAA", 0, none, undefined));
  assert.doesNotThrow(() => verifyProgress("AAAAAA", 0, [{ step: 0, side: "buy", lots: 1 }], undefined));
  assert.throws(() => verifyProgress("AAAAAA", 1, none, undefined), ChallengeError, "没凭证不能到第 1 天");
  assert.throws(() => verifyProgress("AAAAAA", 20, none, undefined), ChallengeError, "不能直接要第 20 天");

  const t0 = issueProgress("AAAAAA", 0, none);
  assert.doesNotThrow(() => verifyProgress("AAAAAA", 1, none, t0));
  assert.throws(() => verifyProgress("AAAAAA", 2, none, t0), ChallengeError, "不能跳天");
  assert.throws(() => verifyProgress("BBBBBB", 1, none, t0), ChallengeError, "凭证只对本局号有效");
  // 第 0 天买了一笔再走：凭证按「已接受的订单」签发，订单必须原样
  const bought: ChallengeOrder[] = [{ step: 0, side: "buy", lots: 1 }];
  const t0b = issueProgress("AAAAAA", 0, bought);
  assert.doesNotThrow(() => verifyProgress("AAAAAA", 1, bought, t0b));
  assert.throws(() => verifyProgress("AAAAAA", 1, [{ step: 0, side: "buy", lots: 5 }], t0b), ChallengeError, "改订单手数");
  assert.throws(() => verifyProgress("AAAAAA", 1, none, t0b), ChallengeError, "删订单");
  assert.throws(() => verifyProgress("AAAAAA", 1, [...bought, { step: 0, side: "sell", lots: 1 }], t0b), ChallengeError, "第 0 天凭证走第 1 天时不能追加订单");

  // 到第 1 天后：在同一天追加订单可以，往前改历史订单不行
  const t1 = issueProgress("AAAAAA", 1, bought);
  assert.doesNotThrow(() => verifyProgress("AAAAAA", 1, [...bought, { step: 1, side: "sell", lots: 1 }], t1));
  assert.throws(() => verifyProgress("AAAAAA", 1, [...bought, { step: 0, side: "sell", lots: 1 }], t1), ChallengeError, "不能在过去的日子下单");
  assert.throws(() => verifyProgress("AAAAAA", 1, [], t1), ChallengeError);
  assert.throws(() => verifyProgress("AAAAAA", 1, bought, "1.1.garbage"), ChallengeError);
  assert.throws(() => verifyProgress("AAAAAA", 1, bought, 42), ChallengeError);
});

// ---------- 限频 ----------

test("rate limit: fixed window", () => {
  resetRateLimits();
  const t = 1_000_000;
  for (let i = 0; i < 3; i++) assert.equal(rateLimit("k", 3, 60_000, t + i).ok, true);
  const blocked = rateLimit("k", 3, 60_000, t + 10);
  assert.equal(blocked.ok, false);
  assert.ok(blocked.retryAfterSec > 0 && blocked.retryAfterSec <= 60);
  assert.equal(rateLimit("other", 3, 60_000, t + 10).ok, true, "不同 key 互不影响");
  assert.equal(rateLimit("k", 3, 60_000, t + 60_001).ok, true, "窗口过后重新计数");
});

// ---------- 配置 ----------

test("scores config: local file by default, remote needs the write token", () => {
  assert.ok(scoresConfig()?.url.startsWith("file:"));
  process.env.TURSO_DATABASE_URL = "libsql://market.example.turso.io";
  assert.equal(scoresEnabled(), false, "线上没有写令牌时成绩功能关闭");
  process.env.TURSO_WRITE_AUTH_TOKEN = "x";
  assert.equal(scoresConfig()?.url, "libsql://market.example.turso.io");
  process.env.SCORES_DATABASE_URL = "libsql://scores.example.turso.io";
  assert.equal(scoresConfig()?.url, "libsql://scores.example.turso.io", "独立成绩库优先");
  delete process.env.SCORES_DATABASE_URL;
  delete process.env.TURSO_DATABASE_URL;
  delete process.env.TURSO_WRITE_AUTH_TOKEN;
  assert.ok(scoresConfig()?.url.startsWith("file:"));
});

// ---------- 重算与写入 ----------

test("server recomputes the score from orders and counts only buys and sells", () => {
  const orders: ChallengeOrder[] = [
    { step: 0, side: "buy", lots: 100 },
    { step: 5, side: "sell", lots: 50 },
  ];
  const record = buildScoreRecord(game, orders);
  const view = playGame(game, HOLD_DAYS, orders, true);
  assert.equal(record.playerReturn, view.reveal?.playerReturn);
  assert.equal(record.tradeCount, 2);
  assert.equal(record.startDate, game.days[0]);
  assert.equal(record.code, "600000");
  assert.equal(record.board, "main");
  assert.ok(record.holdReturn != null && record.benchReturn != null);
  assert.ok(record.playerReturn > 0 && record.playerReturn < record.holdReturn + 1e-9, "上涨行情半仓收益低于满仓持有");
  // 被拒的订单（T+1 当天卖）不进成绩的订单列表，也不计入笔数
  const withReject = buildScoreRecord(game, [{ step: 0, side: "buy", lots: 10 }, { step: 0, side: "sell", lots: 10 }]);
  assert.equal(withReject.orders.length, 1);
  assert.equal(withReject.tradeCount, 1);
  // 不交易：收益 0
  const idle = buildScoreRecord(game, []);
  assert.equal(idle.playerReturn, 0);
  assert.equal(idle.tradeCount, 0);
});

test("score table: first submission only, board rank and beaten percent, rename, my record", async () => {
  await migrate();
  await migrate(); // 迁移可重复执行
  const g = game;
  const me = "player-aaaaaaaaaaaaaaaa";
  const p2 = "player-bbbbbbbbbbbbbbbb";
  const p3 = "player-cccccccccccccccc";

  const best = buildScoreRecord(g, [{ step: 0, side: "buy", lots: 100 }]);
  const mid = buildScoreRecord(g, [{ step: 0, side: "buy", lots: 100 }, { step: 5, side: "sell", lots: 50 }]);
  const idle = buildScoreRecord(g, []);
  assert.ok(best.playerReturn > mid.playerReturn && mid.playerReturn > idle.playerReturn);

  assert.equal(await boardFor(g.id, me), null, "没交成绩看不了排名");
  assert.equal(await insertScore(me, "我", mid, new Date("2026-12-01T01:00:00Z")), true);
  assert.equal(await insertScore(p2, "高手", best, new Date("2026-12-01T02:00:00Z")), true);
  assert.equal(await insertScore(p3, "佛系", idle, new Date("2026-12-01T03:00:00Z")), true);

  // 同一玩家同一局号再交一次（哪怕更好）不覆盖
  assert.equal(await insertScore(me, "我", best, new Date("2026-12-01T04:00:00Z")), false);
  const board = await boardFor(g.id, me);
  assert.ok(board);
  assert.equal(board.total, 3);
  assert.equal(board.me.rank, 2);
  assert.equal(board.me.playerReturn, mid.playerReturn, "按第一次提交计");
  assert.equal(board.me.beatenPct, 0.5, "跑赢 2 位其他玩家中的 1 位");
  assert.deepEqual(board.top.map((r) => r.nickname), ["高手", "我", "佛系"]);
  assert.deepEqual(board.top.map((r) => r.rank), [1, 2, 3]);
  assert.equal(board.top[1].isMe, true);
  assert.equal(board.top[0].isMe, false);

  // 榜单只含昵称，不含玩家标识、订单
  assert.equal(JSON.stringify(board).includes("player-"), false);

  const first = await boardFor(g.id, p2);
  assert.equal(first?.me.rank, 1);
  assert.equal(first?.me.beatenPct, 1);
  const last = await boardFor(g.id, p3);
  assert.equal(last?.me.rank, 3);
  assert.equal(last?.me.beatenPct, 0);

  // 只有一个人的局号
  const solo = fixtureGame("SOLOAA", up);
  await insertScore(me, "我", buildScoreRecord(solo, []));
  const soloBoard = await boardFor("SOLOAA", me);
  assert.equal(soloBoard?.total, 1);
  assert.equal(soloBoard?.me.beatenPct, null);
  assert.equal(soloBoard?.me.rank, 1);

  // 改名同步到该玩家所有成绩
  assert.equal(await renamePlayer(me, "新名字"), 2);
  assert.equal((await boardFor(g.id, me))?.top.find((r) => r.isMe)?.nickname, "新名字");
  assert.equal(await renamePlayer(me, "新名字"), 0);

  // 我的战绩：两局，TESTAA（mid）和 SOLOAA（idle）。上涨行情里都输给买入持有
  const record = await myRecord(me);
  assert.equal(record.nickname, "新名字");
  assert.equal(record.summary.games, 2);
  assert.equal(record.summary.holdGames, 2);
  assert.equal(record.summary.beatHold, 0);
  assert.equal(record.summary.beatHoldPct, 0);
  assert.ok((record.summary.avgExcessVsHold ?? 0) < 0);
  assert.equal(record.items.length, 2);
  assert.equal(record.items[0].gameId, "SOLOAA", "新的在前");
  assert.equal(record.items[0].rank, 1);
  assert.equal(record.items[0].total, 1, "只有 1 人时是第 1 / 1");
  assert.equal(record.items[1].gameId, "TESTAA");
  assert.equal(record.items[1].rank, 2);
  assert.equal(record.items[1].total, 3);
  const p2Record = await myRecord(p2);
  assert.equal(p2Record.summary.games, 1);
  assert.equal(p2Record.summary.beatHold, 0, "满仓买入的收益等于买入持有，不算跑赢");
  assert.equal(p2Record.items[0].rank, 1);
  assert.equal(p2Record.items[0].total, 3);

  // 并列名次：再来一个和「我」收益相同的玩家，两人都是第 2，佛系变成第 4（与结算页 higher+1 口径一致）
  const p4 = "player-dddddddddddddddd";
  await insertScore(p4, "并列", mid, new Date("2026-12-01T05:00:00Z"));
  const tied = await myRecord(me);
  const tiedRow = tied.items.find((item) => item.gameId === g.id);
  assert.equal(tiedRow?.rank, 2);
  assert.equal(tiedRow?.total, 4);
  const boardTied = await boardFor(g.id, me);
  assert.equal(boardTied?.me.rank, 2);
  assert.equal(boardTied?.me.total, 4);
  const lastAfterTie = await boardFor(g.id, p3);
  assert.equal(lastAfterTie?.me.rank, 4, "两人并列第 2 时下一名是第 4");

  // 复盘订单取回原样
  const stored = await storedOrders(me, g.id);
  assert.deepEqual(stored, mid.orders);
  assert.equal(await storedOrders(me, "NOPEAA"), null);

  // 跨局历史曲线与多人排名汇总（SOLOAA 只有 1 人，不计入 rankedGames / firstPlaces）
  assert.equal(tied.summary.rankedGames, 1);
  assert.equal(tied.summary.firstPlaces, 0);
  // TESTAA 共有 4 人：p2 更高，me 与 p4 并列第 2，p3 更低 -> lower=1, others=3 -> 1/3
  assert.ok(Math.abs((tied.summary.avgBeatenPct ?? 0) - 1 / 3) < 1e-9);
  assert.equal(tied.history.length, 2);
  assert.equal(tied.history[0].index, 1);
  assert.equal(tied.history[0].gameId, "TESTAA", "history 按游玩先后升序");
  assert.equal(tied.history[1].index, 2);
  assert.equal(tied.history[1].gameId, "SOLOAA");
  const expectedCum = (1 + mid.playerReturn) * (1 + idle.playerReturn) - 1;
  assert.ok(Math.abs((tied.summary.careerCumReturn ?? 0) - expectedCum) < 1e-9);
  assert.equal(tied.summary.careerMaxDrawdown, 0, "正收益加零收益全程无回撤");
  // p2 在 TESTAA 拿了多人局第 1 名
  assert.equal(p2Record.summary.rankedGames, 1);
  assert.equal(p2Record.summary.firstPlaces, 1);
  assert.equal(p2Record.summary.avgBeatenPct, 1);

  // 再加一局亏损的局，验证跨局最大回撤与连乘净值
  const downSeries = Array.from({ length: 21 }, (_, i) => Math.round((10 - i * 0.2) * 100) / 100);
  const downGame = fixtureGame("DOWNAA", downSeries);
  const lossRec = buildScoreRecord(downGame, [{ step: 0, side: "buy", lots: 900 }]);
  assert.ok(lossRec.playerReturn < -0.2);
  await insertScore(me, "新名字", lossRec, new Date(Date.now() + 60_000));
  const afterLoss = await myRecord(me);
  assert.equal(afterLoss.history.length, 3);
  assert.equal(afterLoss.history[2].gameId, "DOWNAA");
  assert.ok(Math.abs((afterLoss.summary.careerMaxDrawdown ?? 0) - lossRec.playerReturn) < 1e-9, "从前两局高点回撤幅度等于亏损局跌幅");

  // 只有成绩表、账号表和总榜披露表，没有改动其他表
  const db = createClient({ url: `file:${scoresFile}` });
  const tables = await db.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'");
  assert.deepEqual(tables.rows.map((r) => String(r.name)).sort(), ["challenge_score", "player_account", "player_login_link", "player_ranking_opt_in"]);
  db.close();
});

test("single-game reveal equity curve, max drawdown, and sell win rate", () => {
  // 先涨后跌再反弹：第 5 天见顶 15 元，第 12 天见底 9 元，第 20 天回升 12 元
  const series = [
    10, 11, 12, 13, 14, 15,
    14, 13, 12, 11, 10, 9.5, 9,
    9.5, 10, 10.5, 11, 11.2, 11.5, 11.8, 12,
  ];
  const g = fixtureGame("WAVEAA", series);
  const hidden = playGame(g, HOLD_DAYS, [{ step: 0, side: "buy", lots: 500 }], false);
  assert.equal(hidden.reveal, undefined, "未揭晓时不返回曲线与真实日期");

  const orders: ChallengeOrder[] = [
    { step: 0, side: "buy", lots: 500 },
    { step: 5, side: "sell", lots: 200 }, // 15 元卖出盈利
    { step: 12, side: "sell", lots: 100 }, // 9 元卖出亏损
  ];
  const view = playGame(g, HOLD_DAYS, orders, true);
  assert.ok(view.reveal?.curve);
  const curve = view.reveal.curve;
  assert.equal(curve.points.length, HOLD_DAYS + 1);
  assert.equal(curve.points[0].t, 0);
  assert.equal(curve.points[HOLD_DAYS].t, HOLD_DAYS);
  assert.equal(curve.points[0].date, g.days[0]);
  assert.equal(curve.points[HOLD_DAYS].date, g.days[HOLD_DAYS]);
  assert.ok(Math.abs(curve.points[HOLD_DAYS].returnPct - view.reveal.playerReturn) < 1e-12);
  assert.ok(Math.abs((curve.points[HOLD_DAYS].holdReturnPct ?? 0) - (view.reveal.holdReturn ?? 0)) < 1e-12);
  assert.ok(Math.abs((curve.points[HOLD_DAYS].benchReturnPct ?? 0) - (view.reveal.benchReturn ?? 0)) < 1e-12);
  assert.ok(curve.maxDrawdown != null && curve.maxDrawdown < -0.1, "有显著回撤");
  assert.equal(curve.maxDrawdownPeakT, 5);
  assert.equal(curve.maxDrawdownTroughT, 12);
  assert.equal(curve.closedTrades, 2);
  assert.equal(curve.winRate, 0.5, "一盈一亏胜率 50%");

  // 全程未平仓：胜率为 null，笔数为 0
  const holdOnly = playGame(g, HOLD_DAYS, [{ step: 0, side: "buy", lots: 100 }], true);
  assert.equal(holdOnly.reveal?.curve.closedTrades, 0);
  assert.equal(holdOnly.reveal?.curve.winRate, null);
});
