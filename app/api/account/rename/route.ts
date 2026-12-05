import { clientIp, rateLimit } from "@/lib/challenge/ratelimit";
import { renameAccount } from "@/lib/challenge/account";
import { accountJson, requireSession } from "@/lib/challenge/account-http";
import { failure, readJson, scoresOffResponse, tooMany } from "@/lib/challenge/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// POST { name }：已登录账号改 ID。新名字没被占用才行；排行榜上的昵称同步成新名字。每个账号每小时 10 次。
export async function POST(request: Request) {
  const body = await readJson(request);
  if (body instanceof Response) return body;
  const off = scoresOffResponse();
  if (off) return off;
  try {
    const session = await requireSession(request);
    if (session instanceof Response) return session;
    const ip = rateLimit(`rename-ip:${clientIp(request)}`, 30, 60 * 60 * 1000);
    if (!ip.ok) return tooMany(ip.retryAfterSec);
    const limited = rateLimit(`rename-account:${session.playerId}`, 10, 60 * 60 * 1000);
    if (!limited.ok) return tooMany(limited.retryAfterSec);
    const account = await renameAccount(session.playerId, body.name);
    return accountJson({ playerId: account.playerId, name: account.name }, request);
  } catch (error) {
    return failure(error);
  }
}
