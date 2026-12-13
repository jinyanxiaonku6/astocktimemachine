import { checkLoginBackoff, clearLoginFailures, clientIp, rateLimit, recordLoginFailure } from "@/lib/challenge/ratelimit";
import { loginWithCode, nameKeyOf } from "@/lib/challenge/account";
import { accountJson } from "@/lib/challenge/account-http";
import { failure, readJson, scoresOffResponse, tooMany } from "@/lib/challenge/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const WINDOW_MS = 10 * 60 * 1000;
const LOGIN_LIMIT_PER_IP = 20;

// POST { name, code }：用 ID + 登录码登录。
// 每个 IP 每 10 分钟最多 20 次；每个 ID 失败采用渐进退避（前 5 次不锁，之后 30s → 60s → 120s → 300s），登录成功立即清零。
// ID 不存在和登录码错误返回同样结果。
export async function POST(request: Request) {
  const body = await readJson(request);
  if (body instanceof Response) return body;
  const off = scoresOffResponse();
  if (off) return off;
  const name = typeof body.name === "string" ? nameKeyOf(body.name).slice(0, 64) : "";
  const ip = rateLimit(`login-ip:${clientIp(request)}`, LOGIN_LIMIT_PER_IP, WINDOW_MS);
  if (!ip.ok) return tooMany(ip.retryAfterSec);
  const idKey = `login-id:${name}`;
  const backoff = checkLoginBackoff(idKey);
  if (!backoff.ok) return tooMany(backoff.retryAfterSec);
  try {
    const account = await loginWithCode(body.name, body.code);
    if (!account) {
      recordLoginFailure(idKey);
      return Response.json({ error: "BAD_LOGIN", message: "ID 或登录码不对。" }, { status: 401 });
    }
    clearLoginFailures(idKey);
    return accountJson({ playerId: account.playerId, name: account.name }, request, { login: account });
  } catch (error) {
    return failure(error);
  }
}
