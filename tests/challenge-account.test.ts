import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createClient } from "@libsql/client";

const dir = mkdtempSync(path.join(tmpdir(), "hqtm-account-"));
const scoresFile = path.join(dir, "scores.sqlite");
process.env.SCORES_DB = scoresFile;
delete process.env.SCORES_DATABASE_URL;
delete process.env.TURSO_DATABASE_URL;
delete process.env.TURSO_WRITE_AUTH_TOKEN;

import { HOLD_DAYS, type ChallengeBar, type ChallengeOrder, type GameData } from "../lib/challenge/game";
import { resetRateLimits } from "../lib/challenge/ratelimit";
import { boardFor, buildScoreRecord, insertScore, myRecord } from "../lib/challenge/scores";
import {
  AccountError,
  SESSION_COOKIE,
  accountByPlayer,
  checkAnonymousRename,
  consumeLoginLink,
  createLoginLink,
  issueSession,
  loginWithCode,
  mergePlayers,
  nameKeyOf,
  planMerge,
  readCookie,
  registerAccount,
  renameAccount,
  resolveScoreName,
  verifySession,
} from "../lib/challenge/account";
import {
  LOGIN_CODE_ALPHABET,
  generateLoginCode,
  hashLoginCode,
  normalizeLoginCode,
  verifyLoginCode,
} from "../lib/challenge/login-code.mjs";
import { POST as loginRoute } from "../app/api/account/login/route";
import { POST as registerRoute } from "../app/api/account/register/route";
import { POST as deviceLinkRoute } from "../app/api/account/device-link/route";
import { POST as deviceLoginRoute } from "../app/api/account/device-login/route";
import { GET as meRoute } from "../app/api/account/me/route";
import { POST as nicknameRoute } from "../app/api/challenge/nickname/route";

beforeEach(() => resetRateLimits());

function runScript(script: string, args: string[], file: string) {
  const env: NodeJS.ProcessEnv = { ...process.env, SCORES_DB: file };
  // 永远只跑本地文件：清掉可能存在的线上变量
  for (const key of ["SCORES_MIGRATE_URL", "SCORES_MIGRATE_TOKEN", "SCORES_ADMIN_URL", "SCORES_ADMIN_TOKEN"]) delete env[key];
  return spawnSync("node", [script, ...args], { env, cwd: process.cwd(), encoding: "utf8" });
}

const migrated = runScript("scripts/migrate-scores.mjs", [], scoresFile);
assert.equal(migrated.status, 0, migrated.stderr);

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
    id, code: "600000", market: "sh", board: "main", nameAsOf: "浦发银行", listDate: "1999-11-10",
    days: all.slice(day0Index, day0Index + HOLD_DAYS + 1), bars, offsets: all.map((_, i) => i - day0Index),
    day0Index, actions: [], bench,
  };
}

const series = Array.from({ length: 21 }, (_, i) => Math.round((10 + i * 0.1) * 100) / 100);
const g1 = fixtureGame("ACCTG1", series);
const g2 = fixtureGame("ACCTG2", series);
const order = (side: ChallengeOrder["side"], lots: number): ChallengeOrder => ({ step: 0, side, lots });
const rec = (g: GameData, lots: number, mode: "normal" | "margin" = "normal") =>
  buildScoreRecord(g, [order(mode === "margin" ? "margin_buy" : "buy", lots)], mode);
const at = (n: number) => new Date(`2026-12-02T${String(n).padStart(2, "0")}:00:00Z`);
const pid = (tag: string) => `player-${tag}`.padEnd(20, "x").slice(0, 24);

const post = (route: (r: Request) => Promise<Response>, body: unknown, headers: Record<string, string> = {}) =>
  route(new Request("http://localhost/api/x", { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": "9.9.9.9", ...headers }, body: JSON.stringify(body) }));
const cookieOf = (response: Response) => (response.headers.get("set-cookie") ?? "").split(";")[0];

async function scoreRows(player: string) {
  const db = createClient({ url: `file:${scoresFile}` });
  const rows = (await db.execute({ sql: "SELECT game_id, mode, nickname, player_return, created_at FROM challenge_score WHERE player_id = ? ORDER BY game_id, mode", args: [player] })).rows;
  db.close();
  return rows.map((r) => ({ game: String(r.game_id), mode: String(r.mode), nickname: String(r.nickname), ret: Number(r.player_return), at: String(r.created_at) }));
}

// ---------- 登录码和哈希 ----------

test("login code: 12 chars in three groups, no look-alike characters", () => {
  assert.equal(LOGIN_CODE_ALPHABET.length, 31);
  for (const bad of "01OIL") assert.ok(!LOGIN_CODE_ALPHABET.includes(bad), `不应包含 ${bad}`);
  const seen = new Set<string>();
  for (let i = 0; i < 500; i += 1) {
    const code = generateLoginCode();
    assert.match(code, /^[2-9A-HJKMNP-Z]{4}-[2-9A-HJKMNP-Z]{4}-[2-9A-HJKMNP-Z]{4}$/);
    seen.add(code);
  }
  assert.equal(seen.size, 500);
  assert.equal(normalizeLoginCode("k7m2 qx9p-h4tr"), "K7M2QX9PH4TR");
  assert.equal(normalizeLoginCode("K7M2-QX9P-H4T"), null, "少一位");
  assert.equal(normalizeLoginCode("K7M2-QX9P-H4T0"), null, "含 0");
  assert.equal(normalizeLoginCode(42), null);
});

test("login code hash: salted scrypt, no plaintext, verifies only the right code", async () => {
  const code = "K7M2-QX9P-H4TR";
  const a = await hashLoginCode(code);
  const b = await hashLoginCode(code);
  assert.match(a, /^scrypt\$16384\$8\$1\$[0-9a-f]{32}\$[0-9a-f]{64}$/);
  assert.notEqual(a, b, "每次盐不同");
  assert.ok(!a.toUpperCase().includes("K7M2QX9PH4TR"));
  assert.equal(await verifyLoginCode(code, a), true);
  assert.equal(await verifyLoginCode("k7m2qx9ph4tr", a), true, "大小写和短横线不影响");
  assert.equal(await verifyLoginCode("K7M2-QX9P-H4TS", a), false);
  assert.equal(await verifyLoginCode("garbage", a), false);
  assert.equal(await verifyLoginCode(code, "not-a-hash"), false);
});

// ---------- 唯一 ID ----------

test("ID is globally unique, case-insensitive, trimmed, 1–12 characters", async () => {
  const first = await registerAccount(pid("u1"), "  Alice ");
  assert.equal(first.account.name, "Alice");
  assert.match(first.loginCode, /^[2-9A-HJKMNP-Z]{4}(-[2-9A-HJKMNP-Z]{4}){2}$/);
  for (const same of ["alice", "ALICE", " aLiCe  ", "ＡＬＩＣＥ"]) {
    await assert.rejects(() => registerAccount(pid("u2"), same), (e: unknown) => e instanceof AccountError && e.code === "NAME_TAKEN", same);
  }
  assert.equal(nameKeyOf("ＡＬＩＣＥ "), "alice");
  await assert.rejects(() => registerAccount(pid("u2"), ""), (e: unknown) => e instanceof AccountError && e.code === "BAD_NICKNAME");
  await assert.rejects(() => registerAccount(pid("u2"), "   "), AccountError);
  await assert.rejects(() => registerAccount(pid("u2"), "一二三四五六七八九十一二三"), AccountError, "13 个字不行");
  assert.equal((await registerAccount(pid("u2"), "一二三四五六七八九十一二")).account.name, "一二三四五六七八九十一二", "12 个字可以");
  // 同一台设备不能重复注册
  await assert.rejects(() => registerAccount(pid("u1"), "Another"), (e: unknown) => e instanceof AccountError && e.code === "ALREADY_REGISTERED");
  // 库里只存哈希
  const db = createClient({ url: `file:${scoresFile}` });
  const row = (await db.execute({ sql: "SELECT name_key, code_hash, session_epoch FROM player_account WHERE player_id = ?", args: [pid("u1")] })).rows[0];
  db.close();
  assert.equal(row.name_key, "alice");
  assert.ok(!String(row.code_hash).includes(first.loginCode.replace(/-/g, "")));
  assert.equal(Number(row.session_epoch), 1);
});

test("registering binds the current playerId: existing scores stay and take the new name", async () => {
  const p = pid("bind");
  await insertScore(p, "旧昵称", rec(g1, 100), at(1));
  await insertScore(p, "旧昵称", rec(g1, 500, "margin"), at(2));
  const before = await myRecord(p);
  const { account } = await registerAccount(p, "新名字");
  assert.equal(account.playerId, p);
  const rows = await scoreRows(p);
  assert.equal(rows.length, 2);
  assert.ok(rows.every((r) => r.nickname === "新名字"));
  assert.equal((await myRecord(p)).summary.games, before.summary.games, "战绩条数不变");
  assert.equal((await boardFor(g1.id, p))?.top.find((r) => r.isMe)?.nickname, "新名字");
});

test("rename: must be free, keeps scores, board shows the new name", async () => {
  const p = pid("ren");
  await registerAccount(p, "改名前");
  await insertScore(p, "改名前", rec(g2, 100), at(3));
  await insertScore(p, "改名前", rec(g2, 100, "margin"), at(4));
  await registerAccount(pid("ren2"), "占着名字");
  await assert.rejects(() => renameAccount(p, "占着名字"), (e: unknown) => e instanceof AccountError && e.code === "NAME_TAKEN");
  assert.equal((await renameAccount(p, "改名后")).name, "改名后");
  assert.ok((await scoreRows(p)).every((r) => r.nickname === "改名后"));
  assert.equal((await boardFor(g2.id, p, "margin"))?.top[0].nickname, "改名后");
  assert.equal((await boardFor(g2.id, p))?.me.rank, 1);
  // 原名字释放后别人可以注册
  assert.equal((await registerAccount(pid("ren3"), "改名前")).account.name, "改名前");
  // 只改大小写算自己的名字，不算被占
  assert.equal((await renameAccount(p, "改名后A")).name, "改名后A");
  assert.equal((await renameAccount(p, "改名后a")).name, "改名后a");
  await assert.rejects(() => renameAccount(pid("nobody"), "x"), (e: unknown) => e instanceof AccountError && e.code === "NOT_REGISTERED");
});

// ---------- 未注册玩家 ----------

test("unregistered players: free names pass, names held by registered users are refused, registered ones use the account name", async () => {
  await registerAccount(pid("holder"), "Holder");
  const anon = pid("anon1");
  assert.equal(await resolveScoreName(anon, "路人甲"), "路人甲");
  await assert.rejects(() => resolveScoreName(anon, "holder"), (e: unknown) => e instanceof AccountError && e.code === "NAME_TAKEN" && e.status === 409);
  // 两个未注册玩家可以同名（只有注册 ID 才唯一）
  assert.equal(await resolveScoreName(pid("anon2"), "路人甲"), "路人甲");
  // 已注册玩家：不管客户端传什么，用账号名
  assert.equal(await resolveScoreName(pid("holder"), "随便写"), "Holder");
  // 未注册玩家照常出成绩
  assert.equal(await insertScore(anon, "路人甲", rec(g1, 50), at(5)), true);
  assert.equal((await boardFor(g1.id, anon))?.top.find((r) => r.isMe)?.nickname, "路人甲");
  // 改昵称检查
  await assert.rejects(() => checkAnonymousRename(anon, "HOLDER"), (e: unknown) => e instanceof AccountError && e.code === "NAME_TAKEN");
  await assert.rejects(() => checkAnonymousRename(pid("holder"), "别的"), (e: unknown) => e instanceof AccountError && e.code === "ACCOUNT_REGISTERED");
  await assert.doesNotReject(() => checkAnonymousRename(anon, "路人乙"));
  // 路由：占用 409、已注册玩家 403、空闲 200
  assert.equal((await post(nicknameRoute, { playerId: anon, nickname: "holder" })).status, 409);
  assert.equal((await post(nicknameRoute, { playerId: pid("holder"), nickname: "别的" })).status, 403);
  assert.equal((await post(nicknameRoute, { playerId: anon, nickname: "路人乙" })).status, 200);
});

test("old schema (no account tables): scoring paths keep working", async () => {
  const legacy = path.join(dir, "legacy.sqlite");
  const db = createClient({ url: `file:${legacy}` });
  for (const name of ["001_challenge_score.sql", "002_challenge_score_mode.sql"]) {
    const statements = readFileSync(path.join(process.cwd(), "migrations", name), "utf8")
      .split("\n").filter((l) => !l.trim().startsWith("--")).join("\n").split(";").map((s) => s.trim()).filter(Boolean);
    await db.batch(statements, "write");
  }
  db.close();
  process.env.SCORES_DB = legacy;
  try {
    assert.equal(await resolveScoreName(pid("old"), "老用户"), "老用户");
    await assert.doesNotReject(() => checkAnonymousRename(pid("old"), "老用户"));
    assert.equal(await insertScore(pid("old"), "老用户", rec(g1, 10), at(6)), true);
    assert.equal((await meRoute(new Request("http://localhost/api/account/me"))).status, 200);
    const reg = await post(registerRoute, { playerId: pid("old"), name: "新" });
    assert.equal(reg.status, 503, "注册需要先跑迁移，但不影响出成绩");
  } finally {
    process.env.SCORES_DB = scoresFile;
  }
});

// ---------- 登录、限频、会话 ----------

test("login by ID + code: case-insensitive ID, wrong code and unknown ID look the same", async () => {
  const { account, loginCode } = await registerAccount(pid("lg"), "LoginMe");
  const ok = await loginWithCode("  loginme ", loginCode);
  assert.deepEqual(ok, { playerId: account.playerId, name: "LoginMe", epoch: 1 });
  assert.equal(await loginWithCode("LoginMe", "K7M2-QX9P-H4TR"), null);
  assert.equal(await loginWithCode("NoSuchId", loginCode), null);
  assert.equal(await loginWithCode("", loginCode), null);
  const wrong = await post(loginRoute, { name: "LoginMe", code: "K7M2-QX9P-H4TR" });
  const unknown = await post(loginRoute, { name: "NoSuchId", code: "K7M2-QX9P-H4TR" });
  assert.equal(wrong.status, 401);
  assert.equal(unknown.status, 401);
  assert.deepEqual(await wrong.json(), await unknown.json());
  const good = await post(loginRoute, { name: "loginme", code: loginCode.toLowerCase() });
  assert.equal(good.status, 200);
  const cookie = good.headers.get("set-cookie") ?? "";
  assert.match(cookie, new RegExp(`^${SESSION_COOKIE}=`));
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Lax/);
  assert.match(cookie, /Max-Age=31536000/);
  assert.ok(!/Secure/.test(cookie), "本地 http 不带 Secure");
  const https = await post(loginRoute, { name: "loginme", code: loginCode }, { "x-forwarded-proto": "https" });
  assert.match(https.headers.get("set-cookie") ?? "", /Secure/);
});

test("login rate limit: per ID and per IP", async () => {
  await registerAccount(pid("rl"), "RateMe");
  // 同一个 ID：第 11 次起被限
  for (let i = 0; i < 10; i += 1) assert.equal((await post(loginRoute, { name: "RateMe", code: "K7M2-QX9P-H4TR" }, { "x-forwarded-for": `1.1.1.${i}` })).status, 401);
  const limited = await post(loginRoute, { name: "rateme", code: "K7M2-QX9P-H4TR" }, { "x-forwarded-for": "1.1.1.99" });
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get("retry-after")) > 0);
  // 换 ID 但同一个 IP：第 21 次起被限
  resetRateLimits();
  for (let i = 0; i < 20; i += 1) assert.equal((await post(loginRoute, { name: `Guess${i}`, code: "K7M2-QX9P-H4TR" }, { "x-forwarded-for": "2.2.2.2" })).status, 401);
  assert.equal((await post(loginRoute, { name: "Guess99", code: "K7M2-QX9P-H4TR" }, { "x-forwarded-for": "2.2.2.2" })).status, 429);
  assert.equal((await post(loginRoute, { name: "Guess99", code: "K7M2-QX9P-H4TR" }, { "x-forwarded-for": "3.3.3.3" })).status, 401, "别的 IP 不受影响");
});

test("session: signed, expires, bound to the account epoch", async () => {
  const { account } = await registerAccount(pid("ss"), "SessionMe");
  const value = issueSession(account);
  assert.equal((await verifySession(value))?.name, "SessionMe");
  assert.equal(await verifySession(value.slice(0, -2) + "xx"), null, "签名被改");
  assert.equal(await verifySession(value.replace(account.playerId, pid("other"))), null, "换成别人的玩家");
  assert.equal(await verifySession(value, Date.now() + 366 * 86400_000), null, "过期");
  assert.equal(await verifySession(null), null);
  assert.equal(await verifySession("a.b.c"), null);
  assert.equal(readCookie(`x=1; ${SESSION_COOKIE}=${encodeURIComponent(value)}; y=2`, SESSION_COOKIE), value);
  // /me
  const me = await meRoute(new Request("http://localhost/api/account/me", { headers: { cookie: `${SESSION_COOKIE}=${encodeURIComponent(value)}` } }));
  assert.deepEqual(await me.json(), { account: { playerId: account.playerId, name: "SessionMe" } });
  const none = await meRoute(new Request("http://localhost/api/account/me"));
  assert.deepEqual(await none.json(), { account: null });
});

// ---------- 扫码登录 ----------

test("device link: one-time, 5 minutes, token never stored in the clear", async () => {
  const { account } = await registerAccount(pid("dl"), "DeviceMe");
  const link = await createLoginLink(account, new Date("2026-12-06T00:00:00Z"));
  assert.equal(link.expiresAt, "2026-12-06T00:05:00.000Z");
  const db = createClient({ url: `file:${scoresFile}` });
  const stored = (await db.execute("SELECT token_hash FROM player_login_link")).rows.map((r) => String(r.token_hash));
  db.close();
  assert.ok(stored.every((h) => h !== link.token && /^[0-9a-f]{64}$/.test(h)));
  assert.equal(await consumeLoginLink(link.token, new Date("2026-12-06T00:04:59Z")).then((a) => a?.name), "DeviceMe");
  assert.equal(await consumeLoginLink(link.token, new Date("2026-12-06T00:04:59Z")), null, "只能用一次");
  const late = await createLoginLink(account, new Date("2026-12-06T00:00:00Z"));
  assert.equal(await consumeLoginLink(late.token, new Date("2026-12-06T00:05:01Z")), null, "过 5 分钟作废");
  assert.equal(await consumeLoginLink("short", new Date()), null);
  assert.equal(await consumeLoginLink("x".repeat(32), new Date()), null, "不存在的令牌");
  // 并发使用同一个令牌：只有一个成功
  const racing = await createLoginLink(account);
  const results = await Promise.all([consumeLoginLink(racing.token), consumeLoginLink(racing.token), consumeLoginLink(racing.token)]);
  assert.equal(results.filter(Boolean).length, 1);
});

test("device link routes: needs a session; scanning logs in once and sets the cookie", async () => {
  const { account } = await registerAccount(pid("dr"), "RouteMe");
  const cookie = `${SESSION_COOKIE}=${encodeURIComponent(issueSession(account))}`;
  assert.equal((await post(deviceLinkRoute, {})).status, 401, "没登录不能生成");
  const made = await post(deviceLinkRoute, {}, { cookie });
  assert.equal(made.status, 200);
  const { token, expiresAt } = (await made.json()) as { token: string; expiresAt: string };
  assert.ok(Date.parse(expiresAt) - Date.now() <= 5 * 60 * 1000 && Date.parse(expiresAt) - Date.now() > 4 * 60 * 1000);
  const first = await post(deviceLoginRoute, { token });
  assert.equal(first.status, 200);
  assert.equal(((await first.json()) as { name: string }).name, "RouteMe");
  assert.match(first.headers.get("set-cookie") ?? "", /HttpOnly/);
  assert.ok((await verifySession(decodeURIComponent(cookieOf(first).split("=").slice(1).join("="))))?.playerId === account.playerId);
  const second = await post(deviceLoginRoute, { token });
  assert.equal(second.status, 410);
  assert.equal(second.headers.get("set-cookie"), null);
});

// ---------- 管理员重置 ----------

test("admin reset script: new code printed, old code, sessions and links all die", async () => {
  const { account, loginCode } = await registerAccount(pid("rs"), "ResetMe");
  const oldSession = issueSession(account);
  const oldLink = await createLoginLink(account);
  assert.ok(await verifySession(oldSession));
  const missing = runScript("scripts/reset-login-code.mjs", ["没有这个人"], scoresFile);
  assert.notEqual(missing.status, 0);
  const noArg = runScript("scripts/reset-login-code.mjs", [], scoresFile);
  assert.notEqual(noArg.status, 0);
  const run = runScript("scripts/reset-login-code.mjs", [" resetme "], scoresFile);
  assert.equal(run.status, 0, run.stderr);
  const newCode = run.stdout.match(/新登录码：([2-9A-HJKMNP-Z]{4}-[2-9A-HJKMNP-Z]{4}-[2-9A-HJKMNP-Z]{4})/)?.[1];
  assert.ok(newCode, run.stdout);
  assert.notEqual(newCode, loginCode);
  assert.equal(await loginWithCode("ResetMe", loginCode), null, "旧登录码失效");
  assert.equal((await loginWithCode("ResetMe", newCode))?.epoch, 2, "新登录码可用");
  assert.equal(await verifySession(oldSession), null, "旧会话失效");
  assert.equal(await consumeLoginLink(oldLink.token), null, "旧链接失效");
  assert.ok(await verifySession(issueSession({ ...account, epoch: 2 })), "新会话可用");
  // 新码只在终端：库里没有明文，脚本没有写文件
  const db = createClient({ url: `file:${scoresFile}` });
  const row = (await db.execute({ sql: "SELECT code_hash, code_reset_at FROM player_account WHERE player_id = ?", args: [account.playerId] })).rows[0];
  db.close();
  assert.ok(!String(row.code_hash).includes(newCode.replace(/-/g, "")));
  assert.ok(row.code_reset_at);
  // 没设管理变量时只动本地库：设了 URL 没设令牌会直接拒绝
  const refused = spawnSync("node", ["scripts/reset-login-code.mjs", "ResetMe"], {
    env: { ...process.env, SCORES_ADMIN_URL: "libsql://example.invalid", SCORES_ADMIN_TOKEN: "", SCORES_DB: scoresFile },
    cwd: process.cwd(), encoding: "utf8",
  });
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /SCORES_ADMIN_TOKEN/);
});

// ---------- 合并 ----------

test("merge rules: earlier submission wins per (game, mode); others move; nothing else changes", async () => {
  const account = (await registerAccount(pid("mg"), "MergeMe")).account;
  const anon = pid("mgold");
  const bystander = pid("mgby");
  const gA = fixtureGame("MRGAAA", series);
  const gB = fixtureGame("MRGBBB", series);
  const gC = fixtureGame("MRGCCC", series);
  const gD = fixtureGame("MRGDDD", series);
  const gE = fixtureGame("MRGEEE", series);
  // 账号：A 普通 t=2，B 普通 t=5，C 两融 t=1，E 普通 t=7
  await insertScore(account.playerId, "MergeMe", rec(gA, 100), at(2));
  await insertScore(account.playerId, "MergeMe", rec(gB, 100), at(5));
  await insertScore(account.playerId, "MergeMe", rec(gC, 100, "margin"), at(1));
  await insertScore(account.playerId, "MergeMe", rec(gE, 100), at(7));
  // 旧匿名：A 普通 t=9（更晚，丢弃）、B 普通 t=3（更早，替换）、C 普通 t=3（模式不同，并入）、D 普通 t=4（并入）、E 普通 t=7（同时，保留账号的）
  await insertScore(anon, "旧名", rec(gA, 500), at(9));
  await insertScore(anon, "旧名", rec(gB, 500), at(3));
  await insertScore(anon, "旧名", rec(gC, 500), at(3));
  await insertScore(anon, "旧名", rec(gD, 500), at(4));
  await insertScore(anon, "旧名", rec(gE, 500), at(7));
  await insertScore(bystander, "路人", rec(gA, 300), at(8));
  const mineA = rec(gA, 100).playerReturn;
  const oldB = rec(gB, 500).playerReturn;
  const bystanderBefore = await scoreRows(bystander);

  const preview = await mergePlayers(account, anon, true);
  assert.deepEqual(preview, { total: 5, moved: 2, replaced: 1, dropped: 2 });
  assert.equal((await scoreRows(anon)).length, 5, "预览不改数据");

  const done = await mergePlayers(account, anon, false);
  assert.deepEqual(done, { total: 5, moved: 2, replaced: 1, dropped: 2 });
  assert.equal((await scoreRows(anon)).length, 0, "旧身份名下不再有成绩");
  const rows = await scoreRows(account.playerId);
  assert.equal(rows.length, 6);
  assert.ok(rows.every((r) => r.nickname === "MergeMe"));
  const by = (g: string, m = "normal") => rows.find((r) => r.game === g && r.mode === m)!;
  assert.equal(by("MRGAAA").ret, mineA, "A：账号的更早，保留账号");
  assert.equal(by("MRGBBB").ret, oldB, "B：旧成绩更早，替换账号里那条");
  assert.equal(by("MRGBBB").at, at(3).toISOString());
  assert.ok(by("MRGCCC", "normal"), "C：模式不同并入");
  assert.ok(by("MRGCCC", "margin"));
  assert.ok(by("MRGDDD"));
  assert.equal(by("MRGEEE").at, at(7).toISOString());
  assert.equal(by("MRGEEE").ret, rec(gE, 100).playerReturn, "E：时间相同保留账号的");
  assert.deepEqual(await scoreRows(bystander), bystanderBefore, "不相干的玩家不受影响");
  // 再合一次没有东西了
  assert.deepEqual(await mergePlayers(account, anon, false), { total: 0, moved: 0, replaced: 0, dropped: 0 });
});

test("merge refuses a registered source and itself; planMerge is pure", async () => {
  const a = (await registerAccount(pid("mr1"), "MergeRef1")).account;
  const b = (await registerAccount(pid("mr2"), "MergeRef2")).account;
  await assert.rejects(() => mergePlayers(a, b.playerId, false), (e: unknown) => e instanceof AccountError && e.code === "FROM_REGISTERED");
  await assert.rejects(() => mergePlayers(a, a.playerId, false), (e: unknown) => e instanceof AccountError && e.code === "SAME_PLAYER");
  const { plan } = planMerge(
    [{ id: 1, gameId: "X", mode: "normal", createdAt: "2026-01-01T00:00:00Z" }],
    [{ id: 2, gameId: "X", mode: "normal", createdAt: "2026-01-02T00:00:00Z" }],
  );
  assert.deepEqual(plan, { total: 1, moved: 0, replaced: 1, dropped: 0 });
});

// ---------- 迁移 003 ----------

test("migration 003 only adds tables: challenge_score is untouched, safe to run twice", async () => {
  const file = path.join(dir, "mig3.sqlite");
  const db = createClient({ url: `file:${file}` });
  for (const name of ["001_challenge_score.sql", "002_challenge_score_mode.sql"]) {
    const statements = readFileSync(path.join(process.cwd(), "migrations", name), "utf8")
      .split("\n").filter((l) => !l.trim().startsWith("--")).join("\n").split(";").map((s) => s.trim()).filter(Boolean);
    await db.batch(statements, "write");
  }
  await db.execute({
    sql: `INSERT INTO challenge_score (game_id, player_id, mode, nickname, player_return, hold_return, bench_return, trade_count, start_date, code, stock_name, board, orders, created_at)
          VALUES ('MIG3AA','player-mig3mig3mig3mig3','normal','老玩家',0.05,0.04,0.01,2,'2015-02-09','600000','浦发银行','main','[]','2026-12-01T00:00:00Z')`,
    args: [],
  });
  const snapshot = async () =>
    (await db.execute("SELECT type, name, sql FROM sqlite_master WHERE tbl_name = 'challenge_score' ORDER BY name")).rows.map((r) => `${r.type}|${r.name}|${r.sql}`);
  const before = await snapshot();
  const rowsBefore = (await db.execute("SELECT * FROM challenge_score")).rows.map((r) => JSON.stringify(r));
  const first = runScript("scripts/migrate-scores.mjs", [], file);
  assert.equal(first.status, 0, first.stderr);
  const second = runScript("scripts/migrate-scores.mjs", [], file);
  assert.equal(second.status, 0, second.stderr);
  assert.deepEqual(await snapshot(), before, "challenge_score 的表结构和索引不变");
  assert.deepEqual((await db.execute("SELECT * FROM challenge_score")).rows.map((r) => JSON.stringify(r)), rowsBefore);
  const tables = (await db.execute("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'player_%' ORDER BY name")).rows.map((r) => r.name);
  assert.deepEqual(tables, ["player_account", "player_login_link", "player_ranking_opt_in"]);
  const sql = readFileSync(path.join(process.cwd(), "migrations", "003_player_account.sql"), "utf8");
  assert.ok(!/ALTER\s+TABLE|DROP\s+TABLE|DROP\s+INDEX/i.test(sql), "003 里没有改动或删除已有表的语句");
  assert.ok(!/(INSERT|UPDATE|DELETE)\s/i.test(sql.replace(/--.*$/gm, "")));
  db.close();
});

// ---------- 注册路由 ----------

test("register route: sets the session cookie, shows the code once, same device cannot register twice", async () => {
  const p = pid("rt");
  const response = await post(registerRoute, { playerId: p, name: "RouteReg" });
  assert.equal(response.status, 200);
  const body = (await response.json()) as { loginCode: string; name: string; playerId: string };
  assert.match(body.loginCode, /^[2-9A-HJKMNP-Z]{4}(-[2-9A-HJKMNP-Z]{4}){2}$/);
  assert.equal(body.playerId, p);
  assert.ok(await verifySession(decodeURIComponent(cookieOf(response).split("=").slice(1).join("="))));
  assert.equal((await accountByPlayer(p))?.name, "RouteReg");
  const again = await post(registerRoute, { playerId: p, name: "RouteReg2" });
  assert.equal(again.status, 409);
  assert.ok(!JSON.stringify(await again.json()).includes(body.loginCode), "登录码不会再出现");
  const taken = await post(registerRoute, { playerId: pid("rt2"), name: "routereg" });
  assert.equal(taken.status, 409);
  assert.equal(((await taken.json()) as { error: string }).error, "NAME_TAKEN");
  assert.equal((await post(registerRoute, { playerId: "bad", name: "X" })).status, 400);
});
