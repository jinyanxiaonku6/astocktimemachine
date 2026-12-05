import { clientIp, rateLimit } from "@/lib/challenge/ratelimit";
import { createLoginLink } from "@/lib/challenge/account";
import { accountJson, requireSession } from "@/lib/challenge/account-http";
import { failure, scoresOffResponse, tooMany } from "@/lib/challenge/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// POST：已登录设备生成「登录新设备」的一次性令牌，5 分钟有效。每个账号每小时 20 次。
export async function POST(request: Request) {
  const off = scoresOffResponse();
  if (off) return off;
  try {
    const session = await requireSession(request);
    if (session instanceof Response) return session;
    const ip = rateLimit(`link-ip:${clientIp(request)}`, 60, 60 * 60 * 1000);
    if (!ip.ok) return tooMany(ip.retryAfterSec);
    const limited = rateLimit(`link-account:${session.playerId}`, 20, 60 * 60 * 1000);
    if (!limited.ok) return tooMany(limited.retryAfterSec);
    const link = await createLoginLink(session);
    return accountJson(link, request);
  } catch (error) {
    return failure(error);
  }
}
