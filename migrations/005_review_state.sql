-- 复盘页：已登录账号的云端标注、个股组合与图标题。只新增表，不改动 challenge_score / player_account / 任何已有表。
CREATE TABLE IF NOT EXISTS review_state (
  player_id  TEXT PRIMARY KEY,
  payload    TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
