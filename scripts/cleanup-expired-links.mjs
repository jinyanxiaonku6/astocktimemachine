// 管理员清理过期的「登录新设备」一次性链接（严格保留 ranking-opt: 与 review-state: 保留行）：
//   node scripts/cleanup-expired-links.mjs [--dry-run]
//   SCORES_DB=data/scores-preview.sqlite node scripts/cleanup-expired-links.mjs
//
// 要对线上成绩库执行，必须显式设 SCORES_ADMIN_URL 和 SCORES_ADMIN_TOKEN
// （需要 player_login_link 的读和删权限；不要放进 Render 环境变量）。令牌不会被打印。
import { createClient } from "@libsql/client";
import path from "node:path";

const dryRun = process.argv.includes("--dry-run");
const remote = process.env.SCORES_ADMIN_URL?.trim();
let client;
let target;
if (remote) {
  const token = process.env.SCORES_ADMIN_TOKEN?.trim();
  if (!token) {
    console.error("线上清理需要 SCORES_ADMIN_TOKEN。");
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
  const now = new Date().toISOString();
  const countRes = await client.execute({
    sql: "SELECT COUNT(*) AS n FROM player_login_link WHERE expires_at < ? AND token_hash NOT LIKE 'ranking-opt:%' AND token_hash NOT LIKE 'review-state:%'",
    args: [now],
  });
  const count = Number(countRes.rows[0]?.n ?? 0);
  if (dryRun) {
    console.log(`[dry-run] 库：${target}，待清理过期链接：${count} 条`);
  } else {
    const del = await client.execute({
      sql: "DELETE FROM player_login_link WHERE expires_at < ? AND token_hash NOT LIKE 'ranking-opt:%' AND token_hash NOT LIKE 'review-state:%'",
      args: [now],
    });
    console.log(`库：${target}，已清理过期链接：${del.rowsAffected ?? 0} 条`);
  }
} finally {
  client.close();
}
