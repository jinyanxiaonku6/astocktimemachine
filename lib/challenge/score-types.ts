// 成绩相关的回包类型。浏览器和服务器共用，不引用任何 node 模块。

export type BoardRow = {
  rank: number;
  nickname: string;
  playerReturn: number;
  holdReturn: number | null;
  tradeCount: number;
  isMe: boolean;
};

export type MyScore = {
  rank: number;
  total: number;
  /** 相对本局号其他玩家：收益比你低的占比；本局号只有你一个人时为 null */
  beatenPct: number | null;
  playerReturn: number;
  holdReturn: number | null;
  benchReturn: number | null;
  tradeCount: number;
  createdAt: string;
};

export type ScoreMode = "normal" | "margin";

export type BoardView = {
  game: string;
  mode?: ScoreMode;
  total: number;
  me: MyScore;
  top: BoardRow[];
  /** 提交成绩的回包里才有：true 表示这次写入了新成绩，false 表示本局号你已提交过，按第一次记 */
  inserted?: boolean;
};

export type RecordSummary = {
  games: number;
  /** 有买入持有对照的局数，以及其中跑赢的局数 */
  holdGames: number;
  beatHold: number;
  /** 跑赢买入持有的局数占比，0..1；没有局数时为 null */
  beatHoldPct: number | null;
  /** 平均超额收益（相对买入持有，小数） */
  avgExcessVsHold: number | null;
  avgReturn: number | null;
  beatBenchPct: number | null;
  avgExcessVsBench: number | null;
};

export type RecordItem = {
  gameId: string;
  startDate: string;
  code: string;
  stockName: string;
  board: string;
  playerReturn: number;
  holdReturn: number | null;
  benchReturn: number | null;
  tradeCount: number;
  createdAt: string;
  /** 本局号名次（并列同名次，和结算页一样：收益更高的人数 + 1） */
  rank: number;
  /** 本局号交过成绩的人数 */
  total: number;
};

export type MyRecordView = {
  nickname: string | null;
  mode?: ScoreMode;
  summary: RecordSummary;
  items: RecordItem[];
};

export const NICKNAME_MAX = 12;
