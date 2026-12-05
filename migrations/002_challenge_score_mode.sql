-- 时光盲盒：成绩表加 mode 列，区分「普通」和「两融」。
-- 唯一约束从 (game_id, player_id) 变成 (game_id, player_id, mode)：同一个人同一个局号，两种模式各记一次。
-- SQLite 不能直接改唯一约束，所以重建表：建新表 → 拷贝（已有成绩全部记为 'normal'）→ 删旧表 → 改名 → 重建索引。
-- 要在同一个事务里执行（scripts/migrate-scores.mjs 用 batch 保证）。只执行一次：脚本发现已有 mode 列就跳过。
CREATE TABLE challenge_score_v2 (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  game_id TEXT NOT NULL,
  player_id TEXT NOT NULL,
  mode TEXT NOT NULL DEFAULT 'normal',
  nickname TEXT NOT NULL,
  player_return REAL NOT NULL,
  hold_return REAL,
  bench_return REAL,
  trade_count INTEGER NOT NULL,
  start_date TEXT NOT NULL,
  code TEXT NOT NULL,
  stock_name TEXT NOT NULL,
  board TEXT NOT NULL,
  orders TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (game_id, player_id, mode)
);
INSERT INTO challenge_score_v2
  (id, game_id, player_id, mode, nickname, player_return, hold_return, bench_return, trade_count,
   start_date, code, stock_name, board, orders, created_at)
SELECT id, game_id, player_id, 'normal', nickname, player_return, hold_return, bench_return, trade_count,
       start_date, code, stock_name, board, orders, created_at
FROM challenge_score;
DROP TABLE challenge_score;
ALTER TABLE challenge_score_v2 RENAME TO challenge_score;
CREATE INDEX idx_challenge_score_game ON challenge_score (game_id, mode, player_return DESC);
CREATE INDEX idx_challenge_score_player ON challenge_score (player_id, mode, created_at DESC);
