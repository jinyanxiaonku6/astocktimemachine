// 分享图和「用局号开局」的纯函数。浏览器和测试共用，不引用 node 模块。

import { normalizeGameId } from "@/lib/challenge/id";

/** 分享图上的公网地址。本地预览也写这个，朋友扫码才能打开。可用 NEXT_PUBLIC_SITE_ORIGIN 覆盖。 */
export const SITE_ORIGIN =
  (typeof process !== "undefined" && process.env.NEXT_PUBLIC_SITE_ORIGIN?.trim()) ||
  "https://astocktimemachine.onrender.com";

export type ShareMode = "normal" | "margin";

/** 普通模式的链接保持原样；两融局带 &mode=margin，朋友打开后直接是两融模式。 */
export function shareGameUrl(gameId: string, mode: ShareMode = "normal"): string {
  return `${SITE_ORIGIN}/challenge?id=${gameId}${mode === "margin" ? "&mode=margin" : ""}`;
}

export function shareHomeUrl(mode: ShareMode = "normal"): string {
  return `${SITE_ORIGIN}/challenge${mode === "margin" ? "?mode=margin" : ""}`;
}

export function shareGameCaption(gameId: string): string {
  return `用局号 ${gameId} 来挑战我`;
}

export function formatShareRank(rank: number, total: number): string {
  return `第 ${rank} / ${total}`;
}

export type ShareBar = { t: number; open: number; high: number; low: number; close: number };
export type ShareMark = { t: number; side: "buy" | "sell" | "liq" };

export type GameSharePayload = {
  gameId: string;
  mode?: ShareMode;
  name: string;
  code: string;
  startDate: string;
  endDate: string;
  playerReturn: number;
  holdReturn: number | null;
  benchReturn: number | null;
  rank: number | null;
  total: number | null;
  bars: ShareBar[];
  marks: ShareMark[];
};

export type SummarySharePayload = {
  nickname: string;
  mode?: ShareMode;
  games: number;
  beatHoldPct: number | null;
  avgExcessVsHold: number | null;
  best: { gameId: string; playerReturn: number; stockName?: string } | null;
};

/** 小 K 线只画开局日前 20 根到结算，买卖点更清楚。 */
export const SHARE_CHART_FROM_T = -20;

export function chartBarsForShare(bars: ShareBar[]): ShareBar[] {
  const sliced = bars.filter((bar) => bar.t >= SHARE_CHART_FROM_T);
  return sliced.length > 0 ? sliced : bars.slice(-40);
}

const MARK_SIDE: Record<string, ShareMark["side"]> = {
  buy: "buy",
  margin_buy: "buy",
  cover: "buy",
  sell: "sell",
  short: "sell",
  liq_sell: "liq",
  liq_cover: "liq",
};

export function marksFromLedger(ledger: { t: number; kind: string }[]): ShareMark[] {
  const seen = new Set<string>();
  const out: ShareMark[] = [];
  for (const item of ledger) {
    const side = MARK_SIDE[item.kind];
    if (!side) continue;
    const key = `${item.t}:${side}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ t: item.t, side });
  }
  return out;
}

export function pickBestGame<T extends { playerReturn: number; createdAt?: string; gameId: string }>(items: T[]): T | null {
  if (items.length === 0) return null;
  return items.reduce((best, item) => {
    if (item.playerReturn > best.playerReturn) return item;
    if (item.playerReturn === best.playerReturn && item.createdAt && best.createdAt && item.createdAt < best.createdAt) {
      return item;
    }
    return best;
  });
}

export type SavedHint = { id: string; revealed?: boolean; step: number; token?: string };

export function isInProgress(saved: SavedHint | null | undefined): boolean {
  return Boolean(saved) && saved!.revealed !== true;
}

export function isStaleSave(saved: SavedHint | null | undefined): boolean {
  return Boolean(saved && saved.step > 0 && !saved.token);
}

/** 地址栏的 mode 参数：只有 margin 有效，其余都是普通。 */
export function parseModeParam(search: string | URLSearchParams): ShareMode {
  const params =
    typeof search === "string"
      ? new URLSearchParams(search.startsWith("?") ? search.slice(1) : search)
      : search;
  return params.get("mode") === "margin" ? "margin" : "normal";
}

export function parseChallengeQuery(search: string | URLSearchParams): { replay: string | null; startId: string | null } {
  const params =
    typeof search === "string"
      ? new URLSearchParams(search.startsWith("?") ? search.slice(1) : search)
      : search;
  return {
    replay: normalizeGameId(params.get("replay")),
    startId: normalizeGameId(params.get("id")),
  };
}

export type BootDecision =
  | { action: "replay"; id: string }
  | { action: "start"; id: string }
  | { action: "confirm-start"; id: string; currentId: string }
  | { action: "clear-stale" }
  | { action: "resume" }
  | { action: "idle" };

/** 打开 /challenge 时怎么处理地址栏参数和本地存档。replay 优先于 id。 */
export function decideBoot(search: string | URLSearchParams, saved: SavedHint | null): BootDecision {
  const { replay, startId } = parseChallengeQuery(search);
  const usable = isStaleSave(saved) ? null : saved;
  if (replay) return { action: "replay", id: replay };
  if (startId) {
    if (isInProgress(usable)) return { action: "confirm-start", id: startId, currentId: usable!.id };
    return { action: "start", id: startId };
  }
  if (isStaleSave(saved)) return { action: "clear-stale" };
  if (saved) return { action: "resume" };
  return { action: "idle" };
}
