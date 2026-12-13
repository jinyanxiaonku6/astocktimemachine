import { MarketError } from "@/lib/db";
import { errorResponse, logServerError } from "@/lib/http";
import { ChallengeError } from "@/lib/challenge/game";
import { parseMode, type ChallengeMode } from "@/lib/challenge/margin";
import { scoresEnabled } from "@/lib/challenge/scores-db";
import { AccountError } from "@/lib/challenge/account";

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
  if (error instanceof AccountError) {
    if (error.status >= 500) {
      logServerError(error, { scope: "account", status: error.status, code: error.code });
    }
    return Response.json({ error: error.code, message: error.message, ...(error.extra ?? {}) }, { status: error.status });
  }
  if (error instanceof ChallengeError) {
    if (error.status >= 500) {
      logServerError(error, { scope: "challenge", status: error.status, code: "CHALLENGE" });
    }
    return Response.json({ error: "CHALLENGE", message: error.message }, { status: error.status });
  }
  if (error instanceof MarketError) {
    if (error.status >= 500) {
      logServerError(error, { scope: "challenge", status: error.status, code: error.code });
    }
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

/** 请求里的 mode：没有就是普通；写错了返回 400。 */
export function readMode(body: Record<string, unknown>): ChallengeMode | Response {
  try {
    return parseMode(body.mode);
  } catch {
    return Response.json({ error: "BAD_MODE", message: "模式不对。" }, { status: 400 });
  }
}

export const NO_STORE = { "Cache-Control": "no-store" };
