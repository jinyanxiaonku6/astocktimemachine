import { normalizeGameId } from "@/lib/challenge/id";
import { HOLD_DAYS } from "@/lib/challenge/game";
import { issueProgress } from "@/lib/challenge/progress";
import { clientIp, rateLimit } from "@/lib/challenge/ratelimit";
import { storedOrders, validatePlayerId } from "@/lib/challenge/scores";
import { NO_STORE, failure, readJson, readMode, scoresOffResponse, tooMany } from "@/lib/challenge/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// POST { id, playerId }：复盘自己交过成绩的局。返回当时被接受的订单和走完 20 天的进度凭证，
// 之后用 /api/challenge 带 reveal 取完整复盘（含真实日期）。没交过成绩的局号不给。
export async function POST(request: Request) {
  const body = await readJson(request);
  if (body instanceof Response) return body;
  const off = scoresOffResponse();
  if (off) return off;
  const id = normalizeGameId(typeof body.id === "string" ? body.id : null);
  const playerId = validatePlayerId(body.playerId);
  if (!id || !playerId) return Response.json({ error: "BAD_REQUEST", message: "局号或玩家标识不对。" }, { status: 400 });
  const mode = readMode(body);
  if (mode instanceof Response) return mode;
  const limited = rateLimit(`replay-ip:${clientIp(request)}`, 120, 10 * 60 * 1000);
  if (!limited.ok) return tooMany(limited.retryAfterSec);
  try {
    const orders = await storedOrders(playerId, id, mode);
    if (!orders) return Response.json({ error: "NO_SCORE", message: "你还没有这个局号的成绩。" }, { status: 403 });
    return Response.json({ id, orders, token: issueProgress(id, HOLD_DAYS, orders, mode) }, { headers: NO_STORE });
  } catch (error) {
    return failure(error);
  }
}
