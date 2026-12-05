// 建成绩表。默认只对本地 sqlite 文件执行：
//   node scripts/migrate-scores.mjs                      -> data/scores.sqlite
//   SCORES_DB=data/scores-preview.sqlite node scripts/migrate-scores.mjs
// 要对线上 Turso 成绩库执行，必须显式给出 SCORES_MIGRATE_URL（libsql://…）和 SCORES_MIGRATE_TOKEN
// （需要 schema_add 权限的令牌，只在执行迁移时临时使用，不要放进 Render 环境变量）。令牌不会被打印。
import { createClient } from "@libsql/client";
import { readFileSync } from "node:fs";
import path from "node:path";

const sql = readFileSync(path.join(process.cwd(), "migrations", "001_challenge_score.sql"), "utf8");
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
const statements = sql
  .split(/;\s*\n/)
  .map((part) => part.replace(/^\s*--.*$/gm, "").trim())
  .filter(Boolean);
for (const statement of statements) await client.execute(statement);
const rows = (await client.execute("SELECT name FROM sqlite_master WHERE name LIKE '%challenge_score%' ORDER BY name")).rows;
console.log(`迁移完成：${target}`);
console.log(rows.map((row) => `  ${row.name}`).join("\n"));
client.close();
