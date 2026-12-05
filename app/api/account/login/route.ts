import { clientIp, rateLimit } from "@/lib/challenge/ratelimit";
import { loginWithCode, nameKeyOf } from "@/lib/challenge/account";
import { accountJson } from "@/lib/challenge/account-http";
import { failure, readJson, scoresOffResponse, tooMany } from "@/lib/challenge/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const WINDOW_MS = 10 * 60 * 1000;
const LOGIN_LIMIT_PER_IP = 20;
const LOGIN_LIMIT_PER_ID = 10;

// POST { name, code }：用 ID + 登录码登录。每次尝试都计数（不管对错）：每个 IP 每 10 分钟 20 次，每个 ID 每 10 分钟 10 次。
// ID 不存在和登录码错误是同一个回答。
export async function POST(request: Request) {
  const body = await readJson(request);
  if (body instanceof Response) return body;
  const off = scoresOffResponse();
  if (off) return off;
  const name = typeof body.name === "string" ? nameKeyOf(body.name).slice(0, 64) : "";
  const ip = rateLimit(`login-ip:${clientIp(request)}`, LOGIN_LIMIT_PER_IP, WINDOW_MS);
  if (!ip.ok) return tooMany(ip.retryAfterSec);
  const perId = rateLimit(`login-id:${name}`, LOGIN_LIMIT_PER_ID, WINDOW_MS);
  if (!perId.ok) return tooMany(perId.retryAfterSec);
  try {
    const account = await loginWithCode(body.name, body.code);
    if (!account) return Response.json({ error: "BAD_LOGIN", message: "ID 或登录码不对。" }, { status: 401 });
    return accountJson({ playerId: account.playerId, name: account.name }, request, { login: account });
  } catch (error) {
    return failure(error);
  }
}
