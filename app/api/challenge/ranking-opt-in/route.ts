import { clientIp, rateLimit } from "@/lib/challenge/ratelimit";
import { validatePlayerId } from "@/lib/challenge/scores";
import { getRankingOptIn, setRankingOptIn } from "@/lib/challenge/ranking";
import { NO_STORE, failure, readJson, scoresOffResponse, tooMany } from "@/lib/challenge/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// POST { playerId, optIn?: boolean }：读取或写入是否披露战绩并参与总榜。
// 不传 optIn 只查询；传 boolean 则写入后返回最新状态。默认未参与。
export async function POST(request: Request) {
  const body = await readJson(request);
  if (body instanceof Response) return body;
  const off = scoresOffResponse();
  if (off) return off;
  const playerId = validatePlayerId(body.playerId);
  if (!playerId) return Response.json({ error: "BAD_PLAYER", message: "玩家标识不对。" }, { status: 400 });
  const limited = rateLimit(`ranking-opt:${clientIp(request)}`, 60, 10 * 60 * 1000);
  if (!limited.ok) return tooMany(limited.retryAfterSec);
  try {
    if (typeof body.optIn === "boolean") {
      const optIn = await setRankingOptIn(playerId, body.optIn);
      return Response.json({ optIn }, { headers: NO_STORE });
    }
    return Response.json({ optIn: await getRankingOptIn(playerId) }, { headers: NO_STORE });
  } catch (error) {
    return failure(error);
  }
}
