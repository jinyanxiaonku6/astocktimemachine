import { clientIp, rateLimit } from "@/lib/challenge/ratelimit";
import { renamePlayer, validateNickname, validatePlayerId } from "@/lib/challenge/scores";
import { checkAnonymousRename } from "@/lib/challenge/account";
import { NO_STORE, failure, readJson, scoresOffResponse, tooMany } from "@/lib/challenge/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// POST { playerId, nickname }：未注册玩家改昵称，同步更新这个玩家已有的成绩行。昵称被注册用户占用不行；已注册的玩家要登录后用 /api/account/rename。每个玩家每小时 10 次。
export async function POST(request: Request) {
  const body = await readJson(request);
  if (body instanceof Response) return body;
  const off = scoresOffResponse();
  if (off) return off;
  const playerId = validatePlayerId(body.playerId);
  if (!playerId) return Response.json({ error: "BAD_PLAYER", message: "玩家标识不对。" }, { status: 400 });
  const nickname = validateNickname(body.nickname);
  if (!nickname.ok) return Response.json({ error: "BAD_NICKNAME", message: nickname.reason }, { status: 400 });
  const ip = rateLimit(`nick-ip:${clientIp(request)}`, 30, 60 * 60 * 1000);
  if (!ip.ok) return tooMany(ip.retryAfterSec);
  const player = rateLimit(`nick-player:${playerId}`, 10, 60 * 60 * 1000);
  if (!player.ok) return tooMany(player.retryAfterSec);
  try {
    await checkAnonymousRename(playerId, nickname.value);
    const updated = await renamePlayer(playerId, nickname.value);
    return Response.json({ nickname: nickname.value, updated }, { headers: NO_STORE });
  } catch (error) {
    return failure(error);
  }
}
