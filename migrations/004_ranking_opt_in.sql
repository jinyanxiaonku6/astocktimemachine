-- 时光盲盒：总排行榜披露选择。只新增表，不改 challenge_score / player_account / 任何已有表或已有成绩行。
-- 按 player_id 保存：已登录和未登录都能设置；换设备登录同一账号后选择跟着该账号的 player_id。
-- opt_in = 1 表示愿意披露并参与总榜；缺行或缺表时一律视为未参与（不能看总榜，也不入榜）。
CREATE TABLE IF NOT EXISTS player_ranking_opt_in (
  player_id  TEXT    PRIMARY KEY,
  opt_in     INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT    NOT NULL
);
