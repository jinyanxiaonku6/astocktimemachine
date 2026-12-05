// 管理员重置登录码：node scripts/reset-login-code.mjs <ID>
// 生成新登录码，替换旧码的哈希，并把 session_epoch 加 1：这个账号所有已登录的设备（会话）和还没用的「登录新设备」链接立刻失效。
// 新登录码只打印到终端，不写进任何文件或日志；请当面或通过可信渠道交给用户，用户登录后可以继续使用原 ID 和战绩。
//
// 默认只对本地库操作：
//   SCORES_DB=data/scores-preview.sqlite node scripts/reset-login-code.mjs 小明
//   不设 SCORES_DB 时用 data/scores.sqlite
// 要对线上成绩库执行，必须显式设 SCORES_ADMIN_URL 和 SCORES_ADMIN_TOKEN（令牌需要对 player_account 有读和改权限；用完即弃，不要放进 Render 环境变量）。
import { createClient } from "@libsql/client";
import path from "node:path";
import { generateLoginCode, hashLoginCode } from "../lib/challenge/login-code.mjs";

const input = process.argv[2];
if (!input) {
  console.error("用法：node scripts/reset-login-code.mjs <ID>");
  process.exit(2);
}
// 和服务器一致：NFKC 规范化、去首尾空格、小写
const key = input.normalize("NFKC").trim().toLowerCase();

const remote = process.env.SCORES_ADMIN_URL?.trim();
let client;
let target;
if (remote) {
  const token = process.env.SCORES_ADMIN_TOKEN?.trim();
  if (!token) {
    console.error("线上重置需要 SCORES_ADMIN_TOKEN。");
    process.exit(2);
  }
  client = createClient({ url: remote, authToken: token });
  target = remote;
} else {
  const file = process.env.SCORES_DB || path.join(process.cwd(), "data", "scores.sqlite");
  client = createClient({ url: file.startsWith("file:") ? file : `file:${file}` });
  target = file;
}

try {
  const found = (await client.execute({ sql: "SELECT player_id, name FROM player_account WHERE name_key = ?", args: [key] })).rows[0];
  if (!found) {
    console.error(`没有找到 ID「${input.trim()}」。（库：${target}）`);
    process.exit(1);
  }
  const code = generateLoginCode();
  const hash = await hashLoginCode(code);
  const now = new Date().toISOString();
  const result = await client.execute({
    sql: "UPDATE player_account SET code_hash = ?, session_epoch = session_epoch + 1, code_reset_at = ?, updated_at = ? WHERE name_key = ?",
    args: [hash, now, now, key],
  });
  if (result.rowsAffected !== 1) throw new Error("没有更新成功");
  console.log(`库：${target}`);
  console.log(`ID：${found.name}`);
  console.log(`新登录码：${code}`);
  console.log("旧登录码、已登录的会话和未使用的登录新设备链接均已失效。");
} finally {
  client.close();
}
