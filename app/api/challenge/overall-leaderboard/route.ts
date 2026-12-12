import { clientIp, rateLimit } from "@/lib/challenge/ratelimit";
import { validatePlayerId } from "@/lib/challenge/scores";
import { getRankingOptIn, overallBoard, parseOverallSort } from "@/lib/challenge/ranking";
import { NO_STORE, failure, readJson, readMode, scoresOffResponse, tooMany } from "@/lib/challenge/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// POST { playerId, mode?, sort? }：总排行榜。只有已披露的玩家能看；未披露返回 403。
export async function POST(request: Request) {
  const body = await readJson(request);
  if (body instanceof Response) return body;
  const off = scoresOffResponse();
  if (off) return off;
  const playerId = validatePlayerId(body.playerId);
  if (!playerId) return Response.json({ error: "BAD_PLAYER", message: "玩家标识不对。" }, { status: 400 });
  const mode = readMode(body);
  if (mode instanceof Response) return mode;
  const sort = parseOverallSort(body.sort);
  const limited = rateLimit(`overall-board:${clientIp(request)}`, 60, 10 * 60 * 1000);
  if (!limited.ok) return tooMany(limited.retryAfterSec);
  try {
    const optIn = await getRankingOptIn(playerId);
    if (!optIn) {
      return Response.json(
        { error: "OPT_IN_REQUIRED", message: "披露战绩后才能查看总排行榜。" },
        { status: 403, headers: NO_STORE },
      );
    }
    return Response.json(await overallBoard(playerId, mode, sort), { headers: NO_STORE });
  } catch (error) {
    return failure(error);
  }
}
