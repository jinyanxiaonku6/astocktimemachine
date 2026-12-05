import { clientIp, rateLimit } from "@/lib/challenge/ratelimit";
import { myRecord, validatePlayerId } from "@/lib/challenge/scores";
import { NO_STORE, failure, readJson, readMode, scoresOffResponse, tooMany } from "@/lib/challenge/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// POST { playerId }：我的战绩汇总和最近 50 局。
export async function POST(request: Request) {
  const body = await readJson(request);
  if (body instanceof Response) return body;
  const off = scoresOffResponse();
  if (off) return off;
  const playerId = validatePlayerId(body.playerId);
  if (!playerId) return Response.json({ error: "BAD_PLAYER", message: "玩家标识不对。" }, { status: 400 });
  const mode = readMode(body);
  if (mode instanceof Response) return mode;
  const limited = rateLimit(`my-ip:${clientIp(request)}`, 120, 10 * 60 * 1000);
  if (!limited.ok) return tooMany(limited.retryAfterSec);
  try {
    return Response.json(await myRecord(playerId, mode), { headers: NO_STORE });
  } catch (error) {
    return failure(error);
  }
}
