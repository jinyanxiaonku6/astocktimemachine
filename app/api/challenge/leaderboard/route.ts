import { normalizeGameId } from "@/lib/challenge/id";
import { clientIp, rateLimit } from "@/lib/challenge/ratelimit";
import { boardFor, validatePlayerId } from "@/lib/challenge/scores";
import { NO_STORE, failure, readJson, readMode, scoresOffResponse, tooMany } from "@/lib/challenge/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// POST { id, playerId }：该局号的排名和前 10 名。只有在这个局号交过成绩的玩家才能看。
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
  const limited = rateLimit(`board-ip:${clientIp(request)}`, 120, 10 * 60 * 1000);
  if (!limited.ok) return tooMany(limited.retryAfterSec);
  try {
    const board = await boardFor(id, playerId, mode);
    if (!board) return Response.json({ error: "NO_SCORE", message: "走完这一局并提交成绩后才能看排名。" }, { status: 403 });
    return Response.json(board, { headers: NO_STORE });
  } catch (error) {
    return failure(error);
  }
}
