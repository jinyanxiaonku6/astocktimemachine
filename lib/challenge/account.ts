// 账号：唯一 ID、登录码、会话、扫码登录链接、旧战绩绑定与合并。只用 player_account / player_login_link 两张新表，
// 以及 challenge_score 的 nickname（改名同步）和 player_id（合并）。
//
// 设计要点
// - 账号主键就是浏览器原来的匿名 player_id：注册 = 把当前 player_id 绑到新账号，已有战绩原样保留。
// - 对外 ID（name）全站唯一，不区分大小写（name_key = NFKC 规范化 + 去首尾空格 + 小写），1–12 个字。
// - 会话是签名 cookie：`玩家.epoch.过期时间.签名`。epoch 存在 player_account.session_epoch，重置登录码时加 1，旧会话和旧链接立刻失效。
// - 扫码登录链接：随机令牌，库里只存 SHA-256，5 分钟有效，用 `UPDATE … WHERE used_at IS NULL` 保证只能用一次。

import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { MarketError } from "@/lib/db";
import { getScoresDb, scoreMany } from "@/lib/challenge/scores-db";
import { validateNickname } from "@/lib/challenge/nickname";
import { burnLoginCodeTime, generateLoginCode, hashLoginCode, verifyLoginCode } from "@/lib/challenge/login-code.mjs";
import { secret } from "@/lib/challenge/secret";

export const SESSION_COOKIE = "hqtm_session";
export const SESSION_DAYS = 365;
export const LINK_TTL_MS = 5 * 60 * 1000;

export type Account = { playerId: string; name: string; epoch: number };

export class AccountError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly extra?: Record<string, unknown>,
  ) {
    super(message);
  }
}

// ---------- 名字 ----------

export function nameKeyOf(name: string): string {
  return name.normalize("NFKC").trim().toLowerCase();
}

function checkedName(raw: unknown): { name: string; key: string } {
  const result = validateNickname(raw);
  if (!result.ok) throw new AccountError(400, "BAD_NICKNAME", result.reason);
  return { name: result.value, key: nameKeyOf(result.value) };
}

function toAccount(row: Record<string, unknown> | undefined): Account | null {
  if (!row) return null;
  return { playerId: String(row.player_id), name: String(row.name), epoch: Number(row.session_epoch) };
}

export async function accountByPlayer(playerId: string): Promise<Account | null> {
  const rows = await scoreMany("SELECT player_id, name, session_epoch FROM player_account WHERE player_id = ?", playerId);
  return toAccount(rows[0]);
}

export async function accountByName(name: string): Promise<(Account & { codeHash: string }) | null> {
  const rows = await scoreMany(
    "SELECT player_id, name, session_epoch, code_hash FROM player_account WHERE name_key = ?",
    nameKeyOf(name),
  );
  const account = toAccount(rows[0]);
  return account && rows[0] ? { ...account, codeHash: String(rows[0].code_hash) } : null;
}

/** 这个名字是不是被别的账号占了（自己的账号不算）。 */
export async function nameTakenByOther(name: string, playerId: string): Promise<boolean> {
  const rows = await scoreMany("SELECT player_id FROM player_account WHERE name_key = ?", nameKeyOf(name));
  return rows.length > 0 && String(rows[0].player_id) !== playerId;
}

const NAME_TAKEN_MESSAGE = "这个 ID 已经被占用了，请换一个。";

function isUniqueViolation(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /UNIQUE|constraint/i.test(message);
}

function wrapMissingTable(error: unknown): never {
  const message = error instanceof Error ? error.message : String(error);
  if (/no such table/i.test(message)) {
    throw new MarketError(503, "SCORES_NOT_READY", "账号表还没建好，先跑 node scripts/migrate-scores.mjs。");
  }
  throw error;
}

// ---------- 注册 / 改名 ----------

/** 注册：把 playerId 绑成新账号，返回名字和只显示一次的登录码。已有战绩的昵称同步成新名字。 */
export async function registerAccount(playerId: string, rawName: unknown, now = new Date()): Promise<{ account: Account; loginCode: string }> {
  const { name, key } = checkedName(rawName);
  const existing = await accountByPlayer(playerId);
  if (existing) {
    throw new AccountError(409, "ALREADY_REGISTERED", `这台设备已经注册为「${existing.name}」，请用登录码登录。`, { name: existing.name });
  }
  if (await nameTakenByOther(name, playerId)) throw new AccountError(409, "NAME_TAKEN", NAME_TAKEN_MESSAGE);
  const loginCode = generateLoginCode();
  const codeHash = await hashLoginCode(loginCode);
  const stamp = now.toISOString();
  try {
    await getScoresDb().batch(
      [
        {
          sql: `INSERT INTO player_account (player_id, name, name_key, code_hash, session_epoch, created_at, updated_at)
                VALUES (?, ?, ?, ?, 1, ?, ?)`,
          args: [playerId, name, key, codeHash, stamp, stamp],
        },
        { sql: "UPDATE challenge_score SET nickname = ? WHERE player_id = ? AND nickname <> ?", args: [name, playerId, name] },
      ],
      "write",
    );
  } catch (error) {
    if (isUniqueViolation(error)) throw new AccountError(409, "NAME_TAKEN", NAME_TAKEN_MESSAGE);
    wrapMissingTable(error);
  }
  return { account: { playerId, name, epoch: 1 }, loginCode };
}

/** 已注册账号改名：新名字没被占就行；账号名和该玩家所有成绩行的昵称在同一个事务里一起改。 */
export async function renameAccount(playerId: string, rawName: unknown, now = new Date()): Promise<Account> {
  const { name, key } = checkedName(rawName);
  const account = await accountByPlayer(playerId);
  if (!account) throw new AccountError(404, "NOT_REGISTERED", "这个玩家还没有注册。");
  if (await nameTakenByOther(name, playerId)) throw new AccountError(409, "NAME_TAKEN", NAME_TAKEN_MESSAGE);
  try {
    await getScoresDb().batch(
      [
        { sql: "UPDATE player_account SET name = ?, name_key = ?, updated_at = ? WHERE player_id = ?", args: [name, key, now.toISOString(), playerId] },
        { sql: "UPDATE challenge_score SET nickname = ? WHERE player_id = ? AND nickname <> ?", args: [name, playerId, name] },
      ],
      "write",
    );
  } catch (error) {
    if (isUniqueViolation(error)) throw new AccountError(409, "NAME_TAKEN", NAME_TAKEN_MESSAGE);
    throw error;
  }
  return { ...account, name };
}

/**
 * 交成绩前决定用哪个昵称。
 * - 已注册玩家：一律用账号名（客户端传什么都不管）；
 * - 未注册玩家：昵称被注册用户占用就拒绝（要求换名字），没占用就照常；
 * - 账号表还没建（新代码先于迁移上线）：当作没有账号，成绩照常提交。
 */
export async function resolveScoreName(playerId: string, nickname: string): Promise<string> {
  try {
    const account = await accountByPlayer(playerId);
    if (account) return account.name;
    if (await nameTakenByOther(nickname, playerId)) {
      throw new AccountError(409, "NAME_TAKEN", "这个昵称已被注册用户占用，请换一个名字。");
    }
    return nickname;
  } catch (error) {
    if (error instanceof MarketError && error.code === "SCORES_NOT_READY") return nickname;
    throw error;
  }
}

/** 未注册玩家改昵称前的检查：已注册的要登录后改，名字被注册用户占用不行。账号表没建时放行。 */
export async function checkAnonymousRename(playerId: string, nickname: string): Promise<void> {
  try {
    if (await accountByPlayer(playerId)) {
      throw new AccountError(403, "ACCOUNT_REGISTERED", "这个玩家已注册，请登录后修改 ID。");
    }
    if (await nameTakenByOther(nickname, playerId)) {
      throw new AccountError(409, "NAME_TAKEN", "这个昵称已被注册用户占用，请换一个名字。");
    }
  } catch (error) {
    if (error instanceof MarketError && error.code === "SCORES_NOT_READY") return;
    throw error;
  }
}

// ---------- 登录码登录 ----------

/** 用 ID + 登录码登录。ID 不存在和登录码错误返回同样的结果、花同样的时间。 */
export async function loginWithCode(rawName: unknown, code: unknown): Promise<Account | null> {
  const checked = validateNickname(rawName);
  if (!checked.ok) {
    await burnLoginCodeTime();
    return null;
  }
  const account = await accountByName(checked.value);
  if (!account) {
    await burnLoginCodeTime();
    return null;
  }
  const ok = await verifyLoginCode(code, account.codeHash);
  return ok ? { playerId: account.playerId, name: account.name, epoch: account.epoch } : null;
}

// ---------- 会话 ----------

function sessionKey(): string {
  return createHmac("sha256", secret()).update("hqtm-session-v1").digest("hex");
}

function sessionSig(payload: string): string {
  return createHmac("sha256", sessionKey()).update(payload).digest("base64url");
}

/** 会话 cookie 的值：`玩家.epoch.过期秒.签名`。 */
export function issueSession(account: Account, now = Date.now()): string {
  const exp = Math.floor(now / 1000) + SESSION_DAYS * 86400;
  const payload = `${account.playerId}.${account.epoch}.${exp}`;
  return `${payload}.${sessionSig(payload)}`;
}

/** 校验签名和有效期，再核对库里的 epoch。通过返回账号，否则 null。 */
export async function verifySession(value: string | null | undefined, now = Date.now()): Promise<Account | null> {
  if (!value) return null;
  const parts = value.split(".");
  if (parts.length !== 4) return null;
  const [playerId, epochText, expText, sig] = parts;
  const payload = `${playerId}.${epochText}.${expText}`;
  const expected = Buffer.from(sessionSig(payload));
  const given = Buffer.from(sig);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  if (!(Number(expText) * 1000 > now)) return null;
  const account = await accountByPlayer(playerId);
  if (!account || account.epoch !== Number(epochText)) return null;
  return account;
}

export function readCookie(header: string | null, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    if (part.slice(0, index).trim() === name) return decodeURIComponent(part.slice(index + 1).trim());
  }
  return null;
}

export async function sessionFromRequest(request: Request): Promise<Account | null> {
  return verifySession(readCookie(request.headers.get("cookie"), SESSION_COOKIE));
}

/** 让该账号所有已登录设备的会话与未使用的扫码链接立刻失效（不改登录码）。 */
export async function revokeAllSessions(playerId: string, now = new Date()): Promise<boolean> {
  const result = await getScoresDb().execute({
    sql: "UPDATE player_account SET session_epoch = session_epoch + 1, updated_at = ? WHERE player_id = ?",
    args: [now.toISOString(), playerId],
  });
  return result.rowsAffected === 1;
}

export function sessionCookieHeader(value: string, secure: boolean): string {
  return `${SESSION_COOKIE}=${encodeURIComponent(value)}; Path=/; Max-Age=${SESSION_DAYS * 86400}; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`;
}

export function clearSessionCookieHeader(secure: boolean): string {
  return `${SESSION_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`;
}

export function isSecureRequest(request: Request): boolean {
  const proto = request.headers.get("x-forwarded-proto");
  if (proto) return proto.split(",")[0].trim() === "https";
  return new URL(request.url).protocol === "https:";
}

// ---------- 登录新设备（扫码 / 链接） ----------

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** 清理已过期的一次性登录链接（严格排除 ranking-opt: 与 review-state: 保留行）。 */
export async function cleanupExpiredLinks(now = new Date()): Promise<number> {
  const result = await getScoresDb().execute({
    sql: "DELETE FROM player_login_link WHERE expires_at < ? AND token_hash NOT LIKE 'ranking-opt:%' AND token_hash NOT LIKE 'review-state:%'",
    args: [now.toISOString()],
  });
  return result.rowsAffected ?? 0;
}

/** 已登录设备生成一次性登录链接令牌，5 分钟有效。顺手清理已过期行（若令牌无删表权限则静默跳过）。 */
export async function createLoginLink(account: Account, now = new Date()): Promise<{ token: string; expiresAt: string }> {
  await cleanupExpiredLinks(now).catch(() => {});
  const token = randomBytes(24).toString("base64url");
  const expiresAt = new Date(now.getTime() + LINK_TTL_MS).toISOString();
  await getScoresDb().execute({
    sql: "INSERT INTO player_login_link (token_hash, player_id, session_epoch, created_at, expires_at) VALUES (?, ?, ?, ?, ?)",
    args: [hashToken(token), account.playerId, account.epoch, now.toISOString(), expiresAt],
  });
  return { token, expiresAt };
}

/** 新设备使用链接令牌：过期、已用、账号码已重置都返回 null；只有一次能成功。 */
export async function consumeLoginLink(token: unknown, now = new Date()): Promise<Account | null> {
  if (typeof token !== "string" || !/^[A-Za-z0-9_-]{20,64}$/.test(token)) return null;
  const hash = hashToken(token);
  const stamp = now.toISOString();
  const claimed = await getScoresDb().execute({
    sql: "UPDATE player_login_link SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?",
    args: [stamp, hash, stamp],
  });
  if (claimed.rowsAffected !== 1) return null;
  const rows = await scoreMany("SELECT player_id, session_epoch FROM player_login_link WHERE token_hash = ?", hash);
  if (!rows[0]) return null;
  const account = await accountByPlayer(String(rows[0].player_id));
  if (!account || account.epoch !== Number(rows[0].session_epoch)) return null;
  return account;
}

// ---------- 旧战绩合并 ----------

export type MergePlan = {
  /** 旧 ID 名下的成绩行数 */
  total: number;
  /** 账号名下没有同局号同模式成绩，直接并入的行数 */
  moved: number;
  /** 两边都有，旧 ID 的更早：账号里那条被替换 */
  replaced: number;
  /** 两边都有，账号里的更早或同时：旧 ID 那条丢弃 */
  dropped: number;
};

type Row = { id: number; gameId: string; mode: string; createdAt: string };

async function rowsOf(playerId: string): Promise<Row[]> {
  const rows = await scoreMany("SELECT id, game_id, mode, created_at FROM challenge_score WHERE player_id = ?", playerId);
  return rows.map((r) => ({ id: Number(r.id), gameId: String(r.game_id), mode: String(r.mode), createdAt: String(r.created_at) }));
}

/**
 * 合并规则：把旧 ID 的成绩并入账号。
 * - 同一局号、同一模式只有一边有：直接并入账号；
 * - 两边都有：保留提交时间较早的那一条（符合「每个局号只算第一次」），时间相同保留账号里原来的；
 * - 并入的成绩昵称改成账号名；旧 ID 名下不再留任何成绩。
 */
export function planMerge(from: Row[], to: Row[]): { plan: MergePlan; statements: { sql: string; args: (number | string)[] }[] } {
  const mine = new Map(to.map((row) => [`${row.gameId}|${row.mode}`, row]));
  const plan: MergePlan = { total: from.length, moved: 0, replaced: 0, dropped: 0 };
  const statements: { sql: string; args: (number | string)[] }[] = [];
  const moves: Row[] = [];
  for (const row of from) {
    const other = mine.get(`${row.gameId}|${row.mode}`);
    if (!other) {
      plan.moved += 1;
      moves.push(row);
    } else if (row.createdAt < other.createdAt) {
      plan.replaced += 1;
      statements.push({ sql: "DELETE FROM challenge_score WHERE id = ?", args: [other.id] });
      moves.push(row);
    } else {
      plan.dropped += 1;
      statements.push({ sql: "DELETE FROM challenge_score WHERE id = ?", args: [row.id] });
    }
  }
  return { plan, statements: [...statements, ...moves.map((row) => ({ sql: "UPDATE challenge_score SET player_id = ?, nickname = ? WHERE id = ?", args: [row.id] }))] };
}

export async function mergePlayers(account: Account, fromPlayerId: string, dryRun: boolean): Promise<MergePlan> {
  if (fromPlayerId === account.playerId) throw new AccountError(400, "SAME_PLAYER", "这已经是当前账号的战绩。");
  if (await accountByPlayer(fromPlayerId)) {
    throw new AccountError(409, "FROM_REGISTERED", "那个玩家已经注册了账号，不能合并，请直接用它登录。");
  }
  const [from, to] = await Promise.all([rowsOf(fromPlayerId), rowsOf(account.playerId)]);
  const { plan, statements } = planMerge(from, to);
  if (dryRun || plan.total === 0) return plan;
  const bound = statements.map((statement) =>
    statement.sql.startsWith("UPDATE") ? { sql: statement.sql, args: [account.playerId, account.name, statement.args[0]] } : statement,
  );
  try {
    await getScoresDb().batch(bound, "write");
  } catch (error) {
    if (isUniqueViolation(error)) throw new AccountError(409, "MERGE_CONFLICT", "合并时成绩有变化，请再试一次。");
    throw error;
  }
  return plan;
}
