import { normalizeGameId } from "@/lib/challenge/id";
import { getGame } from "@/lib/challenge/data";
import { HOLD_DAYS, parseOrders } from "@/lib/challenge/game";
import { verifyProgress } from "@/lib/challenge/progress";
import { clientIp, rateLimit } from "@/lib/challenge/ratelimit";
import { boardFor, buildScoreRecord, insertScore, validateNickname, validatePlayerId } from "@/lib/challenge/scores";
import { resolveScoreName } from "@/lib/challenge/account";
import { NO_STORE, failure, readJson, readMode, scoresOffResponse, tooMany } from "@/lib/challenge/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const WINDOW_MS = 10 * 60 * 1000;

// POST { id, orders, token, playerId, nickname }
// 结算后提交成绩。收益由服务器按局号和订单重算；必须带走完 20 天时拿到的进度凭证。
// 同一 playerId 同一局号只记第一次。限频：每个 IP 每 10 分钟 30 次，每个 playerId 每 10 分钟 20 次。
export async function POST(request: Request) {
  const body = await readJson(request);
  if (body instanceof Response) return body;
  const off = scoresOffResponse();
  if (off) return off;
  const id = normalizeGameId(typeof body.id === "string" ? body.id : null);
  if (!id) return Response.json({ error: "BAD_ID", message: "局号是 6 位字母数字。" }, { status: 400 });
  const playerId = validatePlayerId(body.playerId);
  if (!playerId) return Response.json({ error: "BAD_PLAYER", message: "玩家标识不对，刷新页面重试。" }, { status: 400 });
  const mode = readMode(body);
  if (mode instanceof Response) return mode;
  const nickname = validateNickname(body.nickname);
  if (!nickname.ok) return Response.json({ error: "BAD_NICKNAME", message: nickname.reason }, { status: 400 });

  const ip = rateLimit(`score-ip:${clientIp(request)}`, 30, WINDOW_MS);
  if (!ip.ok) return tooMany(ip.retryAfterSec);
  const player = rateLimit(`score-player:${playerId}`, 20, WINDOW_MS);
  if (!player.ok) return tooMany(player.retryAfterSec);

  try {
    const orders = parseOrders(body.orders ?? []);
    verifyProgress(id, HOLD_DAYS, orders, body.token, mode);
    const game = await getGame(id);
    const record = buildScoreRecord(game, orders, mode);
    const name = await resolveScoreName(playerId, nickname.value);
    const inserted = await insertScore(playerId, name, record);
    const board = await boardFor(id, playerId, mode);
    if (!board) return Response.json({ error: "SERVER", message: "成绩没有写进去，请稍后重试。" }, { status: 500 });
    return Response.json({ ...board, inserted }, { headers: NO_STORE });
  } catch (error) {
    return failure(error);
  }
}
