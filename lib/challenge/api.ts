import { MarketError } from "@/lib/db";
import { errorResponse } from "@/lib/http";
import { ChallengeError } from "@/lib/challenge/game";
import { scoresEnabled } from "@/lib/challenge/scores-db";

export async function readJson(request: Request): Promise<Record<string, unknown> | Response> {
  try {
    const body = await request.json();
    if (body && typeof body === "object" && !Array.isArray(body)) return body as Record<string, unknown>;
  } catch {
    /* fall through */
  }
  return Response.json({ error: "BAD_JSON", message: "请求格式不对。" }, { status: 400 });
}

export function failure(error: unknown): Response {
  if (error instanceof ChallengeError) {
    return Response.json({ error: "CHALLENGE", message: error.message }, { status: error.status });
  }
  if (error instanceof MarketError) {
    return Response.json({ error: error.code, message: error.message }, { status: error.status });
  }
  return errorResponse(error);
}

export function scoresOffResponse(): Response | null {
  if (scoresEnabled()) return null;
  return Response.json({ error: "SCORES_DISABLED", message: "成绩榜暂未开通。" }, { status: 503 });
}

export function tooMany(retryAfterSec: number): Response {
  return Response.json(
    { error: "RATE_LIMITED", message: `操作太频繁，请 ${retryAfterSec} 秒后再试。` },
    { status: 429, headers: { "Retry-After": String(retryAfterSec) } },
  );
}

export const NO_STORE = { "Cache-Control": "no-store" };
