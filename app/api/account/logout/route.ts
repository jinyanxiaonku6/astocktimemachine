import { revokeAllSessions, sessionFromRequest } from "@/lib/challenge/account";
import { accountJson } from "@/lib/challenge/account-http";
import { failure } from "@/lib/challenge/api";
import { scoresEnabled } from "@/lib/challenge/scores-db";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// POST {} 或 { all: true }：
// - 默认只退出这台设备（清掉会话 cookie），其他设备不受影响。
// - all: true 时把 player_account.session_epoch 加 1，让所有设备的会话和未用扫码链接立刻失效（登录码不变）。
export async function POST(request: Request) {
  let all = false;
  try {
    const body = await request.json();
    if (body && typeof body === "object" && (body as { all?: unknown }).all === true) all = true;
  } catch {
    /* 空请求体按退出本机处理 */
  }
  try {
    let revokedAll = false;
    if (all && scoresEnabled()) {
      const session = await sessionFromRequest(request);
      if (session) revokedAll = await revokeAllSessions(session.playerId);
    }
    return accountJson({ ok: true, revokedAll }, request, { logout: true });
  } catch (error) {
    return failure(error);
  }
}
