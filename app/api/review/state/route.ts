import { requireSession } from "@/lib/challenge/account-http";
import { NO_STORE, failure, readJson, scoresOffResponse, tooMany } from "@/lib/challenge/api";
import { rateLimit } from "@/lib/challenge/ratelimit";
import { getReviewState, parseReviewCloudState, saveReviewState } from "@/lib/review-cloud";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const WRITE_LIMIT_PER_MINUTE = 60;

// GET：读取当前已登录账号的云端复盘状态（未存过返回 state: null）。
export async function GET(request: Request) {
  const off = scoresOffResponse();
  if (off) return off;
  try {
    const session = await requireSession(request);
    if (session instanceof Response) return session;
    const found = await getReviewState(session.playerId);
    return Response.json(
      {
        state: found?.state ?? null,
        updatedAt: found?.updatedAt ?? null,
        account: { playerId: session.playerId, name: session.name },
      },
      { headers: NO_STORE },
    );
  } catch (error) {
    return failure(error);
  }
}

// PUT { title, annotations, portfolios }：保存当前已登录账号的云端复盘状态。
export async function PUT(request: Request) {
  const off = scoresOffResponse();
  if (off) return off;
  const body = await readJson(request);
  if (body instanceof Response) return body;
  try {
    const session = await requireSession(request);
    if (session instanceof Response) return session;
    const limited = rateLimit(`review-sync:${session.playerId}`, WRITE_LIMIT_PER_MINUTE, 60 * 1000);
    if (!limited.ok) return tooMany(limited.retryAfterSec);
    const state = parseReviewCloudState(body);
    const { updatedAt } = await saveReviewState(session.playerId, state);
    return Response.json({ ok: true, updatedAt }, { headers: NO_STORE });
  } catch (error) {
    return failure(error);
  }
}
