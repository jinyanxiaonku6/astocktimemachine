import { NO_STORE, failure, scoresOffResponse } from "@/lib/challenge/api";
import { sessionFromRequest } from "@/lib/challenge/account";
import { MarketError } from "@/lib/db";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// GET：当前会话对应的账号；没登录或会话失效返回 account: null。账号表还没建好时也返回 null（旧库上不影响游戏）。
export async function GET(request: Request) {
  const off = scoresOffResponse();
  if (off) return Response.json({ account: null }, { headers: NO_STORE });
  try {
    const account = await sessionFromRequest(request);
    return Response.json({ account: account ? { playerId: account.playerId, name: account.name } : null }, { headers: NO_STORE });
  } catch (error) {
    if (error instanceof MarketError && error.code === "SCORES_NOT_READY") return Response.json({ account: null }, { headers: NO_STORE });
    return failure(error);
  }
}
