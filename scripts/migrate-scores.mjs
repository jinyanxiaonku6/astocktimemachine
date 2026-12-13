// 建成绩表 / 升级成绩表。默认只对本地 sqlite 文件执行：
//   node scripts/migrate-scores.mjs                      -> data/scores.sqlite
//   SCORES_DB=data/scores-preview.sqlite node scripts/migrate-scores.mjs
// 要对线上 Turso 成绩库执行，必须显式给出 SCORES_MIGRATE_URL（libsql://…）和 SCORES_MIGRATE_TOKEN
// （需要 schema_add / schema_delete / data_delete 权限的临时令牌，只在执行迁移时使用，不要放进 Render 环境变量）。令牌不会被打印。
//
// 迁移文件按编号顺序执行：
//   001 建表（IF NOT EXISTS，可重复执行）
//   002 加 mode 列并重建表（一个事务；表里已有 mode 列时跳过，所以整个脚本可以重复执行）
//   003 新增账号表 player_account / player_login_link（IF NOT EXISTS，只新增表，不改任何已有表，可重复执行）
//   004 新增总榜披露表 player_ranking_opt_in（IF NOT EXISTS，只新增表，可重复执行）
//   005 新增复盘云同步表 review_state（IF NOT EXISTS，只新增表，可重复执行）
import { createClient } from "@libsql/client";
import { readFileSync } from "node:fs";
import path from "node:path";

const remote = process.env.SCORES_MIGRATE_URL?.trim();
let client;
let target;
if (remote) {
  const token = process.env.SCORES_MIGRATE_TOKEN?.trim();
  if (!token) throw new Error("线上迁移需要 SCORES_MIGRATE_TOKEN。");
  client = createClient({ url: remote, authToken: token });
  target = remote;
} else {
  const file = process.env.SCORES_DB || path.join(process.cwd(), "data", "scores.sqlite");
  client = createClient({ url: file.startsWith("file:") ? file : `file:${file}` });
  target = file;
}

function statementsOf(name) {
  const sql = readFileSync(path.join(process.cwd(), "migrations", name), "utf8");
  return sql
    .split(/;\s*\n/)
    .map((part) => part.replace(/^\s*--.*$/gm, "").trim())
    .filter(Boolean);
}

async function hasColumn(table, column) {
  const rows = (await client.execute(`PRAGMA table_info(${table})`)).rows;
  return rows.some((row) => row.name === column);
}

// 001
for (const statement of statementsOf("001_challenge_score.sql")) await client.execute(statement);

// 002
if (await hasColumn("challenge_score", "mode")) {
  console.log("002 已执行过，跳过");
} else {
  await client.batch(statementsOf("002_challenge_score_mode.sql"), "write");
  console.log("002 已执行：challenge_score 加了 mode 列");
}

// 003
await client.batch(statementsOf("003_player_account.sql"), "write");
console.log("003 已执行：账号表就绪（只新增表）");

// 004
await client.batch(statementsOf("004_ranking_opt_in.sql"), "write");
console.log("004 已执行：总榜披露表就绪（只新增表）");

// 005
await client.batch(statementsOf("005_review_state.sql"), "write");
console.log("005 已执行：复盘云同步表就绪（只新增表）");

const rows = (await client.execute("SELECT name FROM sqlite_master WHERE name LIKE '%challenge_score%' OR name LIKE 'player_%' OR name = 'review_state' ORDER BY name")).rows;
console.log(`迁移完成：${target}`);
console.log(rows.map((row) => `  ${row.name}`).join("\n"));
client.close();
