// 浏览器端：玩家标识、昵称，以及成绩接口的请求封装。不引用任何 node 模块。
import type { BoardView, MyRecordView, ScoreMode } from "@/lib/challenge/score-types";
import type { ChallengeOrder, ChallengeView } from "@/lib/challenge/game";

const PLAYER_KEY = "hqtm:challenge:player:v1";

export type Player = { playerId: string; nickname: string | null };

function randomPlayerId(): string {
  const bytes = new Uint8Array(18);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(36).padStart(2, "0")).join("").slice(0, 32);
}

/** 读取本机的匿名玩家标识（没有就生成并保存）和昵称。没有登录，换设备或清缓存就是新玩家。 */
export function loadPlayer(): Player {
  try {
    const raw = window.localStorage.getItem(PLAYER_KEY);
    if (raw) {
      const value = JSON.parse(raw) as Partial<Player>;
      if (typeof value.playerId === "string" && /^[A-Za-z0-9_-]{16,64}$/.test(value.playerId)) {
        return { playerId: value.playerId, nickname: typeof value.nickname === "string" && value.nickname ? value.nickname : null };
      }
    }
  } catch {
    /* 隐私模式等 */
  }
  const fresh: Player = { playerId: randomPlayerId(), nickname: null };
  savePlayer(fresh);
  return fresh;
}

export function savePlayer(player: Player) {
  try {
    window.localStorage.setItem(PLAYER_KEY, JSON.stringify(player));
  } catch {
    /* ignore */
  }
}

export class ScoreApiError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status: number,
  ) {
    super(message);
  }
}

async function post<T>(path: string, payload: unknown): Promise<T> {
  const response = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new ScoreApiError(body?.message ?? "请求失败。", body?.error ?? "ERROR", response.status);
  return body as T;
}

export const submitScore = (p: { id: string; orders: ChallengeOrder[]; token?: string; playerId: string; nickname: string; mode?: ScoreMode }) =>
  post<BoardView>("/api/challenge/score", p);
export const fetchBoard = (p: { id: string; playerId: string; mode?: ScoreMode }) => post<BoardView>("/api/challenge/leaderboard", p);
export const fetchMyRecord = (p: { playerId: string; mode?: ScoreMode }) => post<MyRecordView>("/api/challenge/my", p);
export const fetchReplay = (p: { id: string; playerId: string; mode?: ScoreMode }) =>
  post<{ id: string; orders: ChallengeOrder[]; token: string }>("/api/challenge/replay", p);
export const renameOnServer = (p: { playerId: string; nickname: string }) =>
  post<{ nickname: string; updated: number }>("/api/challenge/nickname", p);

export const fetchChallengeView = (p: {
  id: string;
  step: number;
  orders: ChallengeOrder[];
  token?: string;
  reveal?: boolean;
  mode?: ScoreMode;
}) => post<ChallengeView>("/api/challenge", p);
