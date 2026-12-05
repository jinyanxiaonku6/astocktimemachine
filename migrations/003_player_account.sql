-- 时光盲盒：账号（唯一 ID + 登录码 + 跨设备登录）。只新增表，不改动 challenge_score 和任何已有表，所以新旧代码都能在这个库上运行。
-- 账号以浏览器原来的匿名 player_id 作为主键：注册时把当前 player_id 绑过来，challenge_score 里已有的战绩原样保留。
-- 对外 ID 就是 name；name_key 是 NFKC 规范化、去首尾空格、转小写后的值，UNIQUE 保证全站不区分大小写唯一。
-- challenge_score.nickname 仍是每行一份的拷贝（排行榜直接读它）：改名时在同一个事务里同时更新 player_account.name 和该玩家的 challenge_score.nickname。
-- code_hash 是加盐 scrypt（scrypt$N$r$p$盐$哈希），不存登录码明文。session_epoch 每次重置登录码加 1：会话和扫码登录链接里都带 epoch，对不上就作废。
CREATE TABLE IF NOT EXISTS player_account (
  player_id     TEXT    PRIMARY KEY,
  name          TEXT    NOT NULL,
  name_key      TEXT    NOT NULL UNIQUE,
  code_hash     TEXT    NOT NULL,
  session_epoch INTEGER NOT NULL DEFAULT 1,
  created_at    TEXT    NOT NULL,
  updated_at    TEXT    NOT NULL,
  code_reset_at TEXT
);
-- 「登录新设备」的一次性链接：只存令牌的 SHA-256；used_at 非空即已用；5 分钟过期。过期行不会被应用删除（应用没有删除权限），可由管理员定期清理。
CREATE TABLE IF NOT EXISTS player_login_link (
  token_hash    TEXT    PRIMARY KEY,
  player_id     TEXT    NOT NULL,
  session_epoch INTEGER NOT NULL,
  created_at    TEXT    NOT NULL,
  expires_at    TEXT    NOT NULL,
  used_at       TEXT
);
CREATE INDEX IF NOT EXISTS idx_player_login_link_player ON player_login_link (player_id, created_at DESC);
