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
  /** 有其他对手参与（本局人数 ≥ 2）的局数 */
  rankedGames: number;
  /** 在有对手的局中拿到第 1 名的次数 */
  firstPlaces: number;
  /** 在有对手的局中平均跑赢对手占比，0..1；无对手局时为 null */
  avgBeatenPct: number | null;
  /** 跨局连乘累计收益率（从 1.0 本金起按时间先后滚存），没有局数时为 null */
  careerCumReturn: number | null;
  /** 跨局连乘累计净值的最大回撤（负数或 0），没有局数时为 null */
  careerMaxDrawdown: number | null;
};

export type CareerPoint = {
  /** 按游玩先后从 1 开始编号 */
  index: number;
  gameId: string;
  startDate: string;
  code: string;
  stockName: string;
  createdAt: string;
  playerReturn: number;
  holdReturn: number | null;
  benchReturn: number | null;
  rank: number;
  total: number;
  /** 截至本局的连乘累计收益率 */
  cumReturn: number;
  cumHoldReturn: number | null;
  cumBenchReturn: number | null;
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
  /** 按时间升序排列的全部历史局（供跨局历史曲线使用） */
  history: CareerPoint[];
  /** 是否披露战绩并参与总榜；缺表或缺行时为 false */
  rankingOptIn: boolean;
};

/** 总榜排序：平均超额（对买入持有）/ 跨局累计收益 / 沪深300超额 */
export type OverallSort = "avgExcessHold" | "careerCumReturn" | "avgExcessBench";

export type OverallBoardRow = {
  rank: number;
  playerId: string;
  /** 总榜专用唯一显示名（可能带全角括号序号） */
  displayName: string;
  games: number;
  avgExcessHold: number | null;
  careerCumReturn: number | null;
  /** 跨局连乘累计净值的最大回撤（负数或 0），与「我的战绩」同一口径 */
  careerMaxDrawdown: number | null;
  avgExcessBench: number | null;
  isMe: boolean;
};

export type OverallBoardView = {
  mode: ScoreMode;
  sort: OverallSort;
  /** 当前玩家是否已披露；未披露时接口会拒绝，正常回包里恒为 true */
  optIn: boolean;
  total: number;
  me: OverallBoardRow | null;
  rows: OverallBoardRow[];
};

export const NICKNAME_MAX = 12;
