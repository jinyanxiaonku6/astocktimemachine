import { clientIp, rateLimit } from "@/lib/challenge/ratelimit";
import { mergePlayers } from "@/lib/challenge/account";
import { accountJson, requireSession } from "@/lib/challenge/account-http";
import { failure, readJson, scoresOffResponse, tooMany } from "@/lib/challenge/api";
import { validatePlayerId } from "@/lib/challenge/nickname";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// POST { fromPlayerId, dryRun? }：把这台设备原来未注册的玩家战绩并入当前账号（需要已登录）。
// dryRun 只返回会发生什么。规则见 lib/challenge/account.ts 的 planMerge。
export async function POST(request: Request) {
  const body = await readJson(request);
  if (body instanceof Response) return body;
  const off = scoresOffResponse();
  if (off) return off;
  const from = validatePlayerId(body.fromPlayerId);
  if (!from) return Response.json({ error: "BAD_PLAYER", message: "玩家标识不对。" }, { status: 400 });
  try {
    const session = await requireSession(request);
    if (session instanceof Response) return session;
    const ip = rateLimit(`merge-ip:${clientIp(request)}`, 60, 60 * 60 * 1000);
    if (!ip.ok) return tooMany(ip.retryAfterSec);
    const limited = rateLimit(`merge-account:${session.playerId}`, 30, 60 * 60 * 1000);
    if (!limited.ok) return tooMany(limited.retryAfterSec);
    const plan = await mergePlayers(session, from, body.dryRun === true);
    return accountJson({ plan, merged: body.dryRun !== true }, request);
  } catch (error) {
    return failure(error);
  }
}
