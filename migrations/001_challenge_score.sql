-- 时光盲盒成绩表。放在独立的成绩库里（推荐），不改动行情库的任何表。
-- 同一玩家同一局号只记第一次：UNIQUE (game_id, player_id)。
-- player_return / hold_return / bench_return 是小数（0.0123 = +1.23%），由服务器按局号和订单重算后写入。
CREATE TABLE IF NOT EXISTS challenge_score (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  game_id       TEXT    NOT NULL,           -- 6 位局号
  player_id     TEXT    NOT NULL,           -- 浏览器随机匿名 ID，不对外展示
  nickname      TEXT    NOT NULL,           -- 昵称（改名时会同步更新该玩家的全部行）
  player_return REAL    NOT NULL,           -- 玩家收益
  hold_return   REAL,                       -- 开局日收盘买入并持有 20 个交易日的收益
  bench_return  REAL,                       -- 同期沪深300全收益
  trade_count   INTEGER NOT NULL,           -- 买卖次数（不含分红送配）
  start_date    TEXT    NOT NULL,           -- 开局日 YYYY-MM-DD
  code          TEXT    NOT NULL,           -- 股票代码
  stock_name    TEXT    NOT NULL,           -- 当时简称
  board         TEXT    NOT NULL,           -- main / chinext / star / bse
  orders        TEXT    NOT NULL,           -- 已被服务器接受的订单 JSON，用于复盘
  created_at    TEXT    NOT NULL,           -- 提交时间，UTC ISO 8601
  UNIQUE (game_id, player_id)
);
CREATE INDEX IF NOT EXISTS idx_challenge_score_game   ON challenge_score (game_id, player_return DESC);
CREATE INDEX IF NOT EXISTS idx_challenge_score_player ON challenge_score (player_id, created_at DESC);
