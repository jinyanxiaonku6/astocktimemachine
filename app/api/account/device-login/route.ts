import { clientIp, rateLimit } from "@/lib/challenge/ratelimit";
import { consumeLoginLink } from "@/lib/challenge/account";
import { accountJson } from "@/lib/challenge/account-http";
import { failure, readJson, scoresOffResponse, tooMany } from "@/lib/challenge/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// POST { token }：新设备用扫码链接里的令牌登录。令牌 5 分钟有效、只能用一次。每个 IP 每 10 分钟 30 次。
// 用 POST（不是 GET）：链接预览、杀毒扫描只会 GET 页面，不会把一次性令牌用掉。
export async function POST(request: Request) {
  const body = await readJson(request);
  if (body instanceof Response) return body;
  const off = scoresOffResponse();
  if (off) return off;
  const ip = rateLimit(`devlogin-ip:${clientIp(request)}`, 30, 10 * 60 * 1000);
  if (!ip.ok) return tooMany(ip.retryAfterSec);
  try {
    const account = await consumeLoginLink(body.token);
    if (!account) {
      return Response.json({ error: "LINK_INVALID", message: "这个登录链接已经过期或用过了，请在已登录的设备上重新生成。" }, { status: 410 });
    }
    return accountJson({ playerId: account.playerId, name: account.name }, request, { login: account });
  } catch (error) {
    return failure(error);
  }
}
