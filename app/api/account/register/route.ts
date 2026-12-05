import { clientIp, rateLimit } from "@/lib/challenge/ratelimit";
import { registerAccount } from "@/lib/challenge/account";
import { accountJson } from "@/lib/challenge/account-http";
import { failure, readJson, scoresOffResponse, tooMany } from "@/lib/challenge/api";
import { validatePlayerId } from "@/lib/challenge/nickname";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// POST { playerId, name }：注册。把当前 playerId 绑成新账号，战绩保留；回包里的 loginCode 只出现这一次。
// 限频：每个 IP 每小时 10 次，每个 playerId 每小时 5 次。
export async function POST(request: Request) {
  const body = await readJson(request);
  if (body instanceof Response) return body;
  const off = scoresOffResponse();
  if (off) return off;
  const playerId = validatePlayerId(body.playerId);
  if (!playerId) return Response.json({ error: "BAD_PLAYER", message: "玩家标识不对，刷新页面重试。" }, { status: 400 });
  const ip = rateLimit(`reg-ip:${clientIp(request)}`, 10, 60 * 60 * 1000);
  if (!ip.ok) return tooMany(ip.retryAfterSec);
  const player = rateLimit(`reg-player:${playerId}`, 5, 60 * 60 * 1000);
  if (!player.ok) return tooMany(player.retryAfterSec);
  try {
    const { account, loginCode } = await registerAccount(playerId, body.name);
    return accountJson({ playerId: account.playerId, name: account.name, loginCode }, request, { login: account });
  } catch (error) {
    return failure(error);
  }
}
